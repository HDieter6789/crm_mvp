import { expect, test, type APIRequestContext } from "@playwright/test";

// Auth regression tests against a running server (BASE_URL). All requests
// here are reads or a login; nothing writes to the (live) database.

const SESSION_COOKIE_NAME = "nextgen_crm_session";
const DUMMY_ID = "qa-nonexistent-id";
const DUMMY_ENTITY = { entityType: "PERSON", entityId: DUMMY_ID };

// Every read procedure that must require a session. auth.me and auth.login
// are intentionally public. `input: undefined` means "no input".
const PROTECTED_QUERIES: { path: string; input?: unknown }[] = [
  { path: "activityEvent.listForEntity", input: DUMMY_ENTITY },
  { path: "calls.listForPerson", input: DUMMY_ID },
  { path: "company.list", input: {} },
  { path: "company.getById", input: DUMMY_ID },
  { path: "customField.listDefinitions", input: {} },
  { path: "customField.getValuesForEntity", input: DUMMY_ENTITY },
  { path: "dashboard.stats" },
  { path: "dashboard.recentActivity" },
  { path: "deal.list" },
  { path: "deal.kanbanBoard" },
  { path: "deal.getById", input: DUMMY_ID },
  { path: "document.listForEntity", input: DUMMY_ENTITY },
  { path: "person.list", input: {} },
  { path: "person.getById", input: DUMMY_ID },
  { path: "person.getTimeline", input: DUMMY_ID },
  { path: "sequence.list" },
  { path: "smartView.list" },
  { path: "smartView.getResults", input: DUMMY_ID },
  { path: "task.listForEntity", input: DUMMY_ENTITY },
  { path: "task.list", input: { filter: "all" } },
  { path: "validationRule.list" },
  { path: "workflow.list" },
];

const APP_PAGES = [
  "/dashboard",
  "/contacts",
  "/deals",
  "/tasks",
  "/sequences",
  "/workflows",
  "/smart-views",
  "/settings/integrations",
  "/settings/data-model",
];

function trpcUrl(path: string, input?: unknown) {
  if (input === undefined) return `/api/trpc/${path}`;
  return `/api/trpc/${path}?input=${encodeURIComponent(JSON.stringify({ json: input }))}`;
}

function base64url(value: string) {
  return Buffer.from(value).toString("base64url");
}

function forgedToken(header: object, signature: string) {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    userId: "qa-forged-user",
    email: "forged@example.invalid",
    name: "Forged",
    role: "ADMIN",
    iat: now,
    exp: now + 3600,
  };
  return `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}.${signature}`;
}

const FORGED_TOKENS = {
  "HS256 with wrong signature": forgedToken(
    { alg: "HS256", typ: "JWT" },
    base64url("definitely-not-the-real-signature-0123456789")
  ),
  'alg "none"': forgedToken({ alg: "none", typ: "JWT" }, ""),
};

async function expectUnauthorized(
  request: APIRequestContext,
  path: string,
  input: unknown,
  headers?: Record<string, string>
) {
  const res = await request.get(trpcUrl(path, input), { headers, maxRedirects: 0 });
  expect(res.status(), `${path} should be 401`).toBe(401);
  const body = await res.json();
  expect(body?.error?.json?.data?.code, `${path} error code`).toBe("UNAUTHORIZED");
}

async function expectLoginRedirect(
  request: APIRequestContext,
  pagePath: string,
  headers?: Record<string, string>
) {
  const res = await request.get(pagePath, { headers, maxRedirects: 0 });
  expect(res.status(), `${pagePath} should redirect`).toBe(307);
  const location = new URL(res.headers()["location"] ?? "", "http://placeholder");
  expect(location.pathname).toBe("/login");
  expect(location.searchParams.get("from")).toBe(pagePath);
}

test.describe("tRPC read procedures without session", () => {
  for (const { path, input } of PROTECTED_QUERIES) {
    test(`${path} → 401`, async ({ request }) => {
      await expectUnauthorized(request, path, input);
    });
  }
});

test.describe("app pages without session", () => {
  for (const pagePath of APP_PAGES) {
    test(`${pagePath} → /login?from=`, async ({ request }) => {
      await expectLoginRedirect(request, pagePath);
    });
  }
});

test.describe("forged session cookie", () => {
  for (const [label, token] of Object.entries(FORGED_TOKENS)) {
    const headers = { cookie: `${SESSION_COOKIE_NAME}=${token}` };

    test(`${label}: tRPC read procedures → 401`, async ({ request }) => {
      for (const { path, input } of PROTECTED_QUERIES) {
        await expectUnauthorized(request, path, input, headers);
      }
    });

    test(`${label}: auth.me returns no session`, async ({ request }) => {
      const res = await request.get(trpcUrl("auth.me"), { headers });
      expect(res.status()).toBe(200);
      expect((await res.json())?.result?.data?.json ?? null).toBeNull();
    });

    test(`${label}: app pages → /login`, async ({ request }) => {
      for (const pagePath of APP_PAGES) {
        await expectLoginRedirect(request, pagePath, headers);
      }
    });
  }
});

test.describe("login open redirect", () => {
  const email = process.env.QA_TEST_USER_EMAIL;
  const password = process.env.QA_TEST_USER_PASSWORD;

  const MALICIOUS_FROM = [
    "//evil.example",
    "https://evil.example",
    "/\\evil.example",
    "/\t/evil.example",
  ];

  for (const from of MALICIOUS_FROM) {
    test(`from=${JSON.stringify(from)} stays on own origin after login`, async ({ page, baseURL }) => {
      test.skip(!email || !password, "QA_TEST_USER_EMAIL / QA_TEST_USER_PASSWORD not set");

      const ownOrigin = new URL(baseURL!).origin;
      const foreignRequests: string[] = [];
      // Never actually contact a foreign host: record and stub instead.
      await page.context().route("**/*", (route) => {
        const url = route.request().url();
        if (new URL(url).origin !== ownOrigin) {
          foreignRequests.push(url);
          return route.fulfill({ status: 200, contentType: "text/html", body: "foreign" });
        }
        return route.continue();
      });

      await page.goto(`/login?from=${encodeURIComponent(from)}`);
      await page.locator("#email").fill(email!);
      await page.locator("#password").fill(password!);
      await page.getByRole("button", { name: "Anmelden" }).click();

      await page.waitForURL(
        (url) => url.origin !== ownOrigin || url.pathname !== "/login",
        { timeout: 20_000 }
      );

      expect(new URL(page.url()).origin).toBe(ownOrigin);
      expect(foreignRequests).toEqual([]);
      expect(new URL(page.url()).pathname).toBe("/dashboard");
      // Dashboard is a Server Component using the protected server-side
      // caller (dashboard.stats) — it must render with a real session.
      await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
    });
  }
});
