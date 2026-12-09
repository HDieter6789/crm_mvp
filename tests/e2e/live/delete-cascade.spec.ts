import { expect, test, type APIRequestContext, type BrowserContext } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { deleteEntityCascade } from "../../../src/server/entities/deleteCascade";

// #77: deleting a Person/Company/Deal must not leave polymorphic rows
// (ActivityEvent, Task via relatedEntity*, CustomFieldValue) behind, and the
// dashboard ("Letzte Aktivitäten", "Offene Aufgaben") ignores rows whose
// entity no longer exists. Records carry the per-run prefix QA-DC-<ts>; the
// orphan rows point at a made-up entity id and are removed by id in afterAll.

const TS = Date.now();
const PREFIX = `QA-DC-${TS}`;
const rand = () => Math.random().toString(36).slice(2, 10);
const ORPHAN_ENTITY_ID = `qa-orphan-${TS}-${rand()}`;

const email = process.env.QA_TEST_USER_EMAIL;
const password = process.env.QA_TEST_USER_PASSWORD;

const db = new PrismaClient();
let context: BrowserContext;
let api: APIRequestContext;

const created = {
  personIds: new Set<string>(),
  companyIds: new Set<string>(),
  dealIds: new Set<string>(),
  eventIds: new Set<string>(),
  taskIds: new Set<string>(),
  fieldDefinitionIds: new Set<string>(),
};

async function trpc<T>(kind: "query" | "mutation", path: string, input?: unknown): Promise<T> {
  const res =
    kind === "query"
      ? await api.get(
          input === undefined
            ? `/api/trpc/${path}`
            : `/api/trpc/${path}?input=${encodeURIComponent(JSON.stringify({ json: input }))}`
        )
      : await api.post(`/api/trpc/${path}`, { data: { json: input } });
  expect(res.status(), `${path}: ${await res.text()}`).toBe(200);
  return (await res.json()).result.data.json as T;
}

type Stats = { openTasks: number };
type Event = { id: string; entityType: string; entityId: string };

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ browser }, testInfo) => {
  test.skip(!email || !password, "QA_TEST_USER_EMAIL / QA_TEST_USER_PASSWORD not set");
  context = await browser.newContext({ baseURL: testInfo.project.use.baseURL });
  const page = await context.newPage();
  api = context.request;
  await page.goto("/login");
  await page.locator("#email").fill(email!);
  await page.locator("#password").fill(password!);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await page.waitForURL((url) => url.pathname === "/dashboard", { timeout: 20_000 });
});

test.afterAll(async () => {
  await context?.close();
  const people = await db.person.findMany({
    where: { firstName: { startsWith: PREFIX } },
    select: { id: true },
  });
  people.forEach((p) => created.personIds.add(p.id));
  const entityIds = [
    ...created.personIds,
    ...created.companyIds,
    ...created.dealIds,
    ORPHAN_ENTITY_ID,
  ];

  // Entities still present (a test failed before deleting them) go through
  // the same cascade; the orphan rows are removed by id.
  for (const [type, ids] of [
    ["DEAL", created.dealIds],
    ["PERSON", created.personIds],
    ["COMPANY", created.companyIds],
  ] as const) {
    for (const id of ids) {
      const where = { where: { id }, select: { id: true } } as const;
      const exists =
        type === "DEAL"
          ? await db.deal.findUnique(where)
          : type === "PERSON"
            ? await db.person.findUnique(where)
            : await db.company.findUnique(where);
      if (exists) await db.$transaction((tx) => deleteEntityCascade(tx, type, id));
    }
  }
  await db.task.deleteMany({
    where: { OR: [{ id: { in: [...created.taskIds] } }, { relatedEntityId: ORPHAN_ENTITY_ID }] },
  });
  await db.activityEvent.deleteMany({
    where: { OR: [{ id: { in: [...created.eventIds] } }, { entityId: ORPHAN_ENTITY_ID }] },
  });
  await db.customFieldDefinition.deleteMany({ where: { id: { in: [...created.fieldDefinitionIds] } } });

  const leftovers = {
    persons: await db.person.count({ where: { firstName: { startsWith: PREFIX } } }),
    companies: await db.company.count({ where: { name: { startsWith: PREFIX } } }),
    deals: await db.deal.count({ where: { title: { startsWith: PREFIX } } }),
    activityEvents: await db.activityEvent.count({ where: { entityId: { in: entityIds } } }),
    tasks: await db.task.count({
      where: { OR: [{ relatedEntityId: { in: entityIds } }, { title: { startsWith: PREFIX } }] },
    }),
    customFieldValues: await db.customFieldValue.count({ where: { entityId: { in: entityIds } } }),
    customFields: await db.customFieldDefinition.count({ where: { label: { startsWith: PREFIX } } }),
  };
  await db.$disconnect();
  console.log(`[delete-cascade-cleanup] ${PREFIX}: leftovers=${JSON.stringify(leftovers)}`);
  expect(leftovers).toEqual({
    persons: 0,
    companies: 0,
    deals: 0,
    activityEvents: 0,
    tasks: 0,
    customFieldValues: 0,
    customFields: 0,
  });
});

test("Dashboard: verwaiste Events/Aufgaben erscheinen nicht, gültige schon", async () => {
  // Control: an event of an existing person must still be listed.
  const person = await trpc<{ id: string }>("mutation", "person.create", {
    firstName: `${PREFIX}-Dash`,
    lastName: "Kontrolle",
  });
  created.personIds.add(person.id);
  const valid = await trpc<{ id: string }>("mutation", "activityEvent.create", {
    type: "NOTE",
    entityType: "PERSON",
    entityId: person.id,
    payload: { note: `${PREFIX} gültig` },
  });
  created.eventIds.add(valid.id);

  const openBefore = (await trpc<Stats>("query", "dashboard.stats")).openTasks;

  // Orphans as left behind before #77: no entity with this id exists.
  const orphanEvent = await db.activityEvent.create({
    data: {
      type: "NOTE",
      entityType: "PERSON",
      entityId: ORPHAN_ENTITY_ID,
      payload: { note: `${PREFIX} verwaist` },
    },
  });
  created.eventIds.add(orphanEvent.id);
  const orphanTask = await db.task.create({
    data: {
      title: `${PREFIX} verwaiste Aufgabe`,
      relatedEntityType: "PERSON",
      relatedEntityId: ORPHAN_ENTITY_ID,
    },
  });
  created.taskIds.add(orphanTask.id);

  const recent = await trpc<Event[]>("query", "dashboard.recentActivity");
  const ids = recent.map((e) => e.id);
  expect(ids).not.toContain(orphanEvent.id);
  expect(ids).toContain(valid.id);
  expect(recent.length).toBeLessThanOrEqual(20);

  // Note: live DB — a task created/closed by someone else in between would
  // shift this count; the run is short and QA-only.
  expect((await trpc<Stats>("query", "dashboard.stats")).openTasks).toBe(openBefore);
});

test("deleteEntityCascade: Person/Firma/Deal ohne Events, Aufgaben, Feldwerte zurück", async () => {
  const company = await trpc<{ id: string }>("mutation", "company.create", { name: `${PREFIX} Firma` });
  created.companyIds.add(company.id);
  const person = await trpc<{ id: string }>("mutation", "person.create", {
    firstName: `${PREFIX}-Del`,
    lastName: "Kontakt",
    email: `qa+${rand()}@example.com`,
    companyId: company.id,
  });
  created.personIds.add(person.id);
  const deal = await trpc<{ id: string }>("mutation", "deal.create", {
    title: `${PREFIX} Deal`,
    amount: 10,
    companyId: company.id,
    personId: person.id,
  });
  created.dealIds.add(deal.id);

  const field = await db.customFieldDefinition.create({
    data: { fieldKey: `qaDc${TS}`, label: `${PREFIX} Feld`, type: "TEXT", appliesToEntity: "PERSON" },
  });
  created.fieldDefinitionIds.add(field.id);
  await db.customFieldValue.create({
    data: { fieldDefinitionId: field.id, entityType: "PERSON", entityId: person.id, valueText: "x" },
  });

  const entities = [
    ["PERSON", person.id],
    ["COMPANY", company.id],
    ["DEAL", deal.id],
  ] as const;
  for (const [entityType, entityId] of entities) {
    const event = await trpc<{ id: string }>("mutation", "activityEvent.create", {
      type: "NOTE",
      entityType,
      entityId,
      payload: { note: `${PREFIX} ${entityType}` },
    });
    created.eventIds.add(event.id);
    const task = await trpc<{ id: string }>("mutation", "task.create", {
      title: `${PREFIX} Aufgabe ${entityType}`,
      relatedEntityType: entityType,
      relatedEntityId: entityId,
    });
    created.taskIds.add(task.id);
  }
  const personTask = await trpc<{ id: string }>("mutation", "task.create", {
    title: `${PREFIX} Aufgabe personId`,
    personId: person.id,
  });
  created.taskIds.add(personTask.id);

  const ids = entities.map(([, id]) => id);
  const dependents = async () => ({
    activityEvents: await db.activityEvent.count({ where: { entityId: { in: ids } } }),
    tasks: await db.task.count({
      where: { OR: [{ relatedEntityId: { in: ids } }, { personId: person.id }] },
    }),
    customFieldValues: await db.customFieldValue.count({ where: { entityId: { in: ids } } }),
  });
  expect(await dependents()).toEqual({ activityEvents: 3, tasks: 4, customFieldValues: 1 });

  // Person first: the deal and company still reference it / are referenced.
  await db.$transaction((tx) => deleteEntityCascade(tx, "PERSON", person.id));
  expect((await db.deal.findUniqueOrThrow({ where: { id: deal.id } })).personId).toBeNull();
  await db.$transaction((tx) => deleteEntityCascade(tx, "COMPANY", company.id));
  expect((await db.deal.findUniqueOrThrow({ where: { id: deal.id } })).companyId).toBeNull();
  await db.$transaction((tx) => deleteEntityCascade(tx, "DEAL", deal.id));

  expect(await dependents()).toEqual({ activityEvents: 0, tasks: 0, customFieldValues: 0 });
  expect(await db.person.count({ where: { id: person.id } })).toBe(0);
  expect(await db.company.count({ where: { id: company.id } })).toBe(0);
  expect(await db.deal.count({ where: { id: deal.id } })).toBe(0);

  const recent = await trpc<Event[]>("query", "dashboard.recentActivity");
  expect(recent.filter((e) => ids.includes(e.entityId))).toEqual([]);
});
