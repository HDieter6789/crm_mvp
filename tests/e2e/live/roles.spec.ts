import { randomBytes } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { expect, test, type APIRequestContext, type Browser } from "@playwright/test";
import { hashPassword } from "../../../src/server/auth/password";

// Role permissions against a running server (BASE_URL) backed by the LIVE
// database. beforeAll creates one SALES_REP and one SALES_MANAGER user
// (qa-sales-*@example.com, name prefix "QA-"); every record created here
// carries the per-run prefix QA-ROLES-<ts> and is removed again in afterAll —
// strictly by the IDs/prefix of this run, never anything else.
//
// Workflows created here are inactive, have no sendWebhook action and only
// match records titled with this run's prefix. sipgate.sync is never called.

const TS = Date.now();
const PREFIX = `QA-ROLES-${TS}`;
// fieldKey must match /^[a-zA-Z][a-zA-Z0-9_]*$/ — no dashes allowed.
const CF_PREFIX = `qaRoles_${TS}`;
const rand = () => randomBytes(6).toString("hex");

const adminEmail = process.env.QA_TEST_USER_EMAIL;
const adminPassword = process.env.QA_TEST_USER_PASSWORD;

const db = new PrismaClient();

type Role = "SALES_REP" | "SALES_MANAGER";
type QaUser = { id: string; email: string; password: string; role: Role };

const users: Partial<Record<Role, QaUser>> = {};
// IDs created in this run (afterAll also re-discovers by prefix).
const created = {
  userIds: new Set<string>(),
  workflowIds: new Set<string>(),
  customFieldIds: new Set<string>(),
  validationRuleIds: new Set<string>(),
};

// Pre-existing inactive workflow used as the toggleActive target.
let toggleWorkflowId = "";

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

type TrpcResult = { status: number; data: unknown; error: { message?: string; data?: { code?: string } } | null };

async function trpcQuery(api: APIRequestContext, path: string, input?: unknown): Promise<TrpcResult> {
  const url =
    input === undefined
      ? `/api/trpc/${path}`
      : `/api/trpc/${path}?input=${encodeURIComponent(JSON.stringify({ json: input }))}`;
  const res = await api.get(url, { maxRedirects: 0 });
  const body = await res.json();
  return { status: res.status(), data: body?.result?.data?.json, error: body?.error?.json ?? null };
}

async function trpcMutation(api: APIRequestContext, path: string, input: unknown): Promise<TrpcResult> {
  const res = await api.post(`/api/trpc/${path}`, { data: { json: input }, maxRedirects: 0 });
  const body = await res.json();
  return { status: res.status(), data: body?.result?.data?.json, error: body?.error?.json ?? null };
}

/** Fresh browser context logged in via auth.login (cookie lands in the context's jar). */
async function loginContext(browser: Browser, baseURL: string | undefined, email: string, password: string) {
  const context = await browser.newContext({ baseURL });
  const res = await trpcMutation(context.request, "auth.login", { email, password });
  expect(res.status, res.error?.message).toBe(200);
  return context;
}

function workflowInput(name: string) {
  return {
    name,
    triggerEntity: "DEAL",
    triggerEvent: "STATUS_CHANGED",
    conditions: [{ field: "title", operator: "equals", value: `${PREFIX}-never` }],
    actions: [{ type: "assignTask", config: { title: `${PREFIX} nie` } }],
    isActive: false,
  };
}

function expectForbidden(res: TrpcResult, path: string) {
  expect(res.status, `${path} should be 403`).toBe(403);
  expect(res.error?.data?.code, `${path} error code`).toBe("FORBIDDEN");
}

// ---------------------------------------------------------------------------
// setup / teardown
// ---------------------------------------------------------------------------

test.beforeAll(async () => {
  for (const [role, slug] of [
    ["SALES_REP", "rep"],
    ["SALES_MANAGER", "manager"],
  ] as const) {
    const email = `qa-sales-${slug}-${rand()}@example.com`;
    const password = randomBytes(18).toString("base64url");
    const user = await db.user.create({
      data: { email, name: `${PREFIX} ${role}`, role, passwordHash: await hashPassword(password) },
      select: { id: true },
    });
    created.userIds.add(user.id);
    users[role] = { id: user.id, email, password, role };
  }

  const wf = await db.workflowDefinition.create({
    data: { ...workflowInput(`${PREFIX} WF Toggle-Ziel`), triggerEntity: "DEAL" },
    select: { id: true },
  });
  created.workflowIds.add(wf.id);
  toggleWorkflowId = wf.id;
});

test.afterAll(async () => {
  const userIds = [...created.userIds];
  const where = {
    workflows: {
      OR: [
        { id: { in: [...created.workflowIds] } },
        { name: { startsWith: PREFIX } },
        { createdById: { in: userIds } },
      ],
    },
    validationRules: {
      OR: [{ id: { in: [...created.validationRuleIds] } }, { description: { startsWith: PREFIX } }],
    },
    customFields: {
      OR: [
        { id: { in: [...created.customFieldIds] } },
        { label: { startsWith: PREFIX } },
        { fieldKey: { startsWith: CF_PREFIX } },
      ],
    },
    users: { id: { in: userIds } },
  };

  // Children before parents: workflows reference users via createdById.
  try {
    await db.workflowDefinition.deleteMany({ where: where.workflows });
    await db.validationRule.deleteMany({ where: where.validationRules });
    await db.customFieldDefinition.deleteMany({ where: where.customFields });
    await db.user.deleteMany({ where: where.users });

    const leftovers = {
      workflows: await db.workflowDefinition.count({ where: where.workflows }),
      validationRules: await db.validationRule.count({ where: where.validationRules }),
      customFields: await db.customFieldDefinition.count({ where: where.customFields }),
      users: await db.user.count({ where: where.users }),
    };
    console.log(`[roles-cleanup] ${PREFIX}: users=${userIds.length} leftovers=${JSON.stringify(leftovers)}`);
  } finally {
    await db.$disconnect();
  }
});

// ---------------------------------------------------------------------------
// non-admin roles
// ---------------------------------------------------------------------------

for (const role of ["SALES_REP", "SALES_MANAGER"] as const) {
  test.describe(`role ${role}`, () => {
    test("login, auth.me liefert Rolle, /dashboard lädt", async ({ browser, baseURL }) => {
      const user = users[role]!;
      const context = await loginContext(browser, baseURL, user.email, user.password);
      try {
        const me = await trpcQuery(context.request, "auth.me");
        expect(me.status).toBe(200);
        expect(me.data).toMatchObject({ userId: user.id, email: user.email, role });

        const page = await context.newPage();
        await page.goto("/dashboard");
        expect(new URL(page.url()).pathname).toBe("/dashboard");
        await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
      } finally {
        await context.close();
      }
    });

    test("workflow.create → 403, kein Datensatz", async ({ browser, baseURL }) => {
      const user = users[role]!;
      const name = `${PREFIX} WF ${role}`;
      const context = await loginContext(browser, baseURL, user.email, user.password);
      try {
        const res = await trpcMutation(context.request, "workflow.create", workflowInput(name));
        if (res.status === 200) created.workflowIds.add((res.data as { id: string }).id);
        expectForbidden(res, "workflow.create");
        expect(await db.workflowDefinition.count({ where: { name } })).toBe(0);
      } finally {
        await context.close();
      }
    });

    test("workflow.toggleActive → 403, isActive unverändert", async ({ browser, baseURL }) => {
      const user = users[role]!;
      const context = await loginContext(browser, baseURL, user.email, user.password);
      try {
        const res = await trpcMutation(context.request, "workflow.toggleActive", {
          id: toggleWorkflowId,
          isActive: true,
        });
        expectForbidden(res, "workflow.toggleActive");
        const wf = await db.workflowDefinition.findUnique({ where: { id: toggleWorkflowId } });
        expect(wf?.isActive).toBe(false);
      } finally {
        // Defensive: never leave the target active, even if the call went through.
        await db.workflowDefinition.updateMany({ where: { id: toggleWorkflowId }, data: { isActive: false } });
        await context.close();
      }
    });

    test("lesende CRM-Prozeduren → 200", async ({ browser, baseURL }) => {
      const user = users[role]!;
      const context = await loginContext(browser, baseURL, user.email, user.password);
      try {
        const reads: [string, unknown?][] = [
          ["person.list", {}],
          ["deal.list"],
          ["company.list", {}],
          ["dashboard.stats"],
          ["workflow.list"],
          ["customField.listDefinitions", {}],
          ["validationRule.list"],
        ];
        for (const [path, input] of reads) {
          const res = await trpcQuery(context.request, path, input);
          expect(res.status, `${path}: ${res.error?.message ?? ""}`).toBe(200);
        }
      } finally {
        await context.close();
      }
    });
  });
}

// ---------------------------------------------------------------------------
// known gaps (Issue #57): data-model mutations are not admin-only yet
// ---------------------------------------------------------------------------

test.describe("SALES_REP: Datenmodell-Mutationen (Issue #57)", () => {
  test("customField.createDefinition → 403", async ({ browser, baseURL }) => {
    // Issue #57: createDefinition is a crmProcedure, not adminProcedure.
    test.fail(true, "Issue #57");
    const user = users.SALES_REP!;
    const context = await loginContext(browser, baseURL, user.email, user.password);
    let id: string | undefined;
    try {
      const res = await trpcMutation(context.request, "customField.createDefinition", {
        fieldKey: `${CF_PREFIX}_rep`,
        label: `${PREFIX} CF Rep`,
        type: "TEXT",
        appliesToEntity: "PERSON",
      });
      if (res.status === 200) {
        id = (res.data as { id: string }).id;
        created.customFieldIds.add(id);
      }
      expectForbidden(res, "customField.createDefinition");
    } finally {
      // Remove right away — the definition would show up for every user.
      if (id) await db.customFieldDefinition.deleteMany({ where: { id } });
      await context.close();
    }
  });

  test("validationRule.create → 403", async ({ browser, baseURL }) => {
    // Issue #57: validationRule.create is a crmProcedure, not adminProcedure.
    test.fail(true, "Issue #57");
    const user = users.SALES_REP!;
    const context = await loginContext(browser, baseURL, user.email, user.password);
    let id: string | undefined;
    try {
      // Only matches persons named with this run's prefix (there are none).
      const res = await trpcMutation(context.request, "validationRule.create", {
        entityType: "PERSON",
        description: `${PREFIX} Regel Rep`,
        ruleExpression: [{ field: "firstName", operator: "equals", value: `${PREFIX}-never` }],
        errorMessage: "QA: Regel aus roles.spec.ts",
      });
      if (res.status === 200) {
        id = (res.data as { id: string }).id;
        created.validationRuleIds.add(id);
      }
      expectForbidden(res, "validationRule.create");
    } finally {
      if (id) await db.validationRule.deleteMany({ where: { id } });
      await context.close();
    }
  });
});

// ---------------------------------------------------------------------------
// counter-check: ADMIN
// ---------------------------------------------------------------------------

test.describe("ADMIN", () => {
  test("workflow.create → kein 403", async ({ browser, baseURL }) => {
    test.skip(!adminEmail || !adminPassword, "QA_TEST_USER_EMAIL / QA_TEST_USER_PASSWORD not set");
    const context = await loginContext(browser, baseURL, adminEmail!, adminPassword!);
    let id: string | undefined;
    try {
      const res = await trpcMutation(context.request, "workflow.create", workflowInput(`${PREFIX} WF Admin`));
      if (res.status === 200) {
        id = (res.data as { id: string }).id;
        created.workflowIds.add(id);
      }
      expect(res.status, res.error?.message).not.toBe(403);
      expect(res.status, res.error?.message).toBe(200);
      expect((res.data as { isActive: boolean }).isActive).toBe(false);
    } finally {
      if (id) await db.workflowDefinition.deleteMany({ where: { id } });
      await context.close();
    }
  });
});
