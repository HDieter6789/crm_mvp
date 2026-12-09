import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  deleteEntityCascade,
  filterExistingRefs,
  type CascadeClient,
  type ExistenceClient,
} from "../../src/server/entities/deleteCascade";

// Run with: npm run test:unit

type Call = [model: string, op: string, args: unknown];

/** Records every delegate call in order; every op resolves to `{ count: 0 }`. */
function fakeTx() {
  const calls: Call[] = [];
  const tx = new Proxy(
    {},
    {
      get: (_, model: string) =>
        new Proxy(
          {},
          {
            get: (__, op: string) => async (args: unknown) => {
              calls.push([model, op, args]);
              return { count: 0 };
            },
          }
        ),
    }
  ) as unknown as CascadeClient;
  return { tx, calls };
}

const POLYMORPHIC = (entityType: string, id: string): Call[] => [
  ["activityEvent", "deleteMany", { where: { entityType, entityId: id } }],
  ["customFieldValue", "deleteMany", { where: { entityType, entityId: id } }],
  ["document", "deleteMany", { where: { entityType, entityId: id } }],
  ["task", "deleteMany", { where: { relatedEntityType: entityType, relatedEntityId: id } }],
];

describe("deleteEntityCascade (#77)", () => {
  it("PERSON: removes polymorphic rows, own FK children, detaches deals, deletes the person last", async () => {
    const { tx, calls } = fakeTx();
    await deleteEntityCascade(tx, "PERSON", "p1");
    assert.deepEqual(calls, [
      ...POLYMORPHIC("PERSON", "p1"),
      ["task", "deleteMany", { where: { personId: "p1" } }],
      ["pageView", "deleteMany", { where: { personId: "p1" } }],
      ["sequenceEnrollment", "deleteMany", { where: { personId: "p1" } }],
      [
        "sipgateCallLog",
        "updateMany",
        {
          where: { OR: [{ personId: "p1" }, { mirroredCall: { personId: "p1" } }] },
          data: { personId: null, mirroredCallId: null },
        },
      ],
      ["call", "deleteMany", { where: { personId: "p1" } }],
      ["deal", "updateMany", { where: { personId: "p1" }, data: { personId: null } }],
      ["person", "delete", { where: { id: "p1" } }],
    ]);
  });

  it("COMPANY: removes polymorphic rows, detaches people and deals, deletes the company last", async () => {
    const { tx, calls } = fakeTx();
    await deleteEntityCascade(tx, "COMPANY", "c1");
    assert.deepEqual(calls, [
      ...POLYMORPHIC("COMPANY", "c1"),
      ["person", "updateMany", { where: { companyId: "c1" }, data: { companyId: null } }],
      ["deal", "updateMany", { where: { companyId: "c1" }, data: { companyId: null } }],
      ["company", "delete", { where: { id: "c1" } }],
    ]);
  });

  it("DEAL: removes polymorphic rows, onboarding/ERP logs, detaches calls, deletes the deal last", async () => {
    const { tx, calls } = fakeTx();
    await deleteEntityCascade(tx, "DEAL", "d1");
    assert.deepEqual(calls, [
      ...POLYMORPHIC("DEAL", "d1"),
      ["call", "updateMany", { where: { dealId: "d1" }, data: { dealId: null } }],
      ["onboardingProject", "deleteMany", { where: { dealId: "d1" } }],
      ["erpExportLog", "deleteMany", { where: { dealId: "d1" } }],
      ["deal", "delete", { where: { id: "d1" } }],
    ]);
  });
});

describe("filterExistingRefs (#77)", () => {
  function fakeDb(existing: Record<"person" | "company" | "deal", string[]>) {
    const queries: string[] = [];
    const delegate = (model: keyof typeof existing) => ({
      findMany: async ({ where }: { where: { id: { in: string[] } } }) => {
        queries.push(model);
        return existing[model].filter((id) => where.id.in.includes(id)).map((id) => ({ id }));
      },
    });
    const db = {
      person: delegate("person"),
      company: delegate("company"),
      deal: delegate("deal"),
    } as unknown as ExistenceClient;
    return { db, queries };
  }

  it("drops refs whose entity is gone, keeps order and extra fields", async () => {
    const { db } = fakeDb({ person: ["p1"], company: ["c1"], deal: [] });
    const refs = [
      { id: "e1", entityType: "PERSON" as const, entityId: "p1" },
      { id: "e2", entityType: "PERSON" as const, entityId: "p-gone" },
      { id: "e3", entityType: "DEAL" as const, entityId: "d-gone" },
      { id: "e4", entityType: "COMPANY" as const, entityId: "c1" },
      // Same id, different type: must not count as existing.
      { id: "e5", entityType: "DEAL" as const, entityId: "p1" },
    ];
    const kept = await filterExistingRefs(db, refs);
    assert.deepEqual(
      kept.map((r) => r.id),
      ["e1", "e4"]
    );
  });

  it("queries only the entity types that occur", async () => {
    const { db, queries } = fakeDb({ person: ["p1"], company: [], deal: [] });
    await filterExistingRefs(db, [{ entityType: "PERSON", entityId: "p1" }]);
    assert.deepEqual(queries, ["person"]);
    assert.deepEqual(await filterExistingRefs(db, []), []);
  });
});
