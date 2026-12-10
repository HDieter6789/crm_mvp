import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { PrismaClient } from "@prisma/client";
import type { SipgateHistoryEntry } from "../../src/server/integrations/sipgate/client";
import {
  DEFAULT_COUNTRY_CODE,
  normalizePhoneNumber,
  syncSipgateHistory,
  type SipgateSyncResult,
} from "../../src/server/integrations/sipgate/sync";

// Run with: npm run test:unit
// Fake Prisma client and stubbed global fetch — never touches the database
// or the real sipgate API. Covers #60: official upper-case enums
// (HistoryEntryResponse in https://api.sipgate.com/v2/swagger.json).

const KNOWN = "+4930999990001";
const OWN = "+4930999990000";

/** Shaped like Prisma's PrismaClientKnownRequestError for a unique violation. */
function uniqueViolation(field: string) {
  return Object.assign(new Error(`Unique constraint failed on the fields: (\`${field}\`)`), {
    name: "PrismaClientKnownRequestError",
    code: "P2002",
    meta: { modelName: "SipgateCallLog", target: [field] },
  });
}

/**
 * In-memory db. sipgateCallLog.create enforces the unique sipgateId like
 * Postgres (P2002), and $transaction rolls back the rows written inside a
 * failed transaction. `afterFindUnique` runs after each lookup so tests can
 * interleave concurrent syncs.
 */
function createMockDb(
  people: { id: string; phone: string }[],
  hooks: { afterFindUnique?: (sipgateId: string) => Promise<void> } = {}
) {
  const logs = new Map<string, Record<string, unknown>>();
  const calls: Record<string, unknown>[] = [];
  let nextId = 0;

  function client(written?: { logs: string[]; calls: Record<string, unknown>[] }) {
    return {
      person: { findMany: async () => people },
      sipgateCallLog: {
        findUnique: async (args: { where: { sipgateId: string } }) => {
          const row = logs.get(args.where.sipgateId) ?? null;
          await hooks.afterFindUnique?.(args.where.sipgateId);
          return row;
        },
        create: async (args: { data: Record<string, unknown> }) => {
          const sipgateId = args.data.sipgateId as string;
          if (logs.has(sipgateId)) throw uniqueViolation("sipgateId");
          const row = { id: `log-${nextId++}`, ...args.data };
          logs.set(sipgateId, row);
          written?.logs.push(sipgateId);
          return row;
        },
        update: async (args: { where: { id: string }; data: Record<string, unknown> }) => {
          const row = [...logs.values()].find((r) => r.id === args.where.id);
          if (!row) throw new Error(`mock: no SipgateCallLog ${args.where.id}`);
          return Object.assign(row, args.data);
        },
      },
      call: {
        create: async (args: { data: Record<string, unknown> }) => {
          const row = { id: `call-${nextId++}`, ...args.data };
          calls.push(row);
          written?.calls.push(row);
          return row;
        },
      },
    };
  }

  const db = {
    ...client(),
    $transaction: async <T>(fn: (tx: ReturnType<typeof client>) => Promise<T>) => {
      const written = { logs: [] as string[], calls: [] as Record<string, unknown>[] };
      try {
        return await fn(client(written));
      } catch (err) {
        for (const id of written.logs) logs.delete(id);
        for (const c of written.calls) calls.splice(calls.indexOf(c), 1);
        throw err;
      }
    },
  };
  return { db: db as unknown as PrismaClient, logs, calls };
}

let seq = 0;
function entry(over: Record<string, unknown>): SipgateHistoryEntry {
  seq += 1;
  return {
    id: `QA-sg-${seq}`,
    type: "CALL",
    direction: "INCOMING",
    incoming: true,
    status: "PICKUP",
    source: KNOWN,
    target: OWN,
    created: "2026-11-20T10:00:00Z",
    duration: 30,
    ...over,
  } as SipgateHistoryEntry;
}

let savedFetch: typeof fetch;
let savedId: string | undefined;
let savedToken: string | undefined;

beforeEach(() => {
  savedFetch = globalThis.fetch;
  savedId = process.env.SIPGATE_PAT_ID;
  savedToken = process.env.SIPGATE_PAT_TOKEN;
  process.env.SIPGATE_PAT_ID = "QA-dummy-id";
  process.env.SIPGATE_PAT_TOKEN = "QA-dummy-token";
});

afterEach(() => {
  globalThis.fetch = savedFetch;
  if (savedId === undefined) delete process.env.SIPGATE_PAT_ID;
  else process.env.SIPGATE_PAT_ID = savedId;
  if (savedToken === undefined) delete process.env.SIPGATE_PAT_TOKEN;
  else process.env.SIPGATE_PAT_TOKEN = savedToken;
});

function stubHistory(items: SipgateHistoryEntry[]) {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    assert.ok(url.startsWith("https://api.sipgate.com/v2/history"), url);
    return Response.json({ items, totalCount: items.length });
  }) as typeof fetch;
}

async function sync(
  items: SipgateHistoryEntry[],
  people: { id: string; phone: string }[] = [{ id: "person-1", phone: "+49 30 99999 0001" }]
) {
  stubHistory(items);
  const mock = createMockDb(people);
  const result = await syncSipgateHistory(mock.db);
  return { result, ...mock };
}

describe("syncSipgateHistory — official sipgate enums (#60)", () => {
  it("syncs CALL/INCOMING and CALL/MISSED_INCOMING, the second as MISSED", async () => {
    const answered = entry({ direction: "INCOMING", status: "PICKUP", duration: 30 });
    const missed = entry({ direction: "MISSED_INCOMING", status: "NOPICKUP", duration: 0 });
    const { result, logs, calls } = await sync([answered, missed]);

    assert.equal(result.skippedNonCall, 0);
    assert.equal(logs.size, 2);
    assert.equal(logs.get(answered.id)?.direction, "INCOMING");
    assert.equal(logs.get(missed.id)?.direction, "MISSED");
    assert.equal(logs.get(missed.id)?.counterpartRaw, KNOWN);
    assert.equal(calls.length, 2);
    assert.ok(calls.every((c) => c.direction === "INBOUND"));
  });

  it("MISSED_OUTGOING → MISSED, counterpart is target, mirrored Call OUTBOUND", async () => {
    // `incoming` deliberately contradicts `direction`: direction wins.
    const e = entry({
      direction: "MISSED_OUTGOING",
      status: "NOPICKUP",
      incoming: true,
      source: OWN,
      target: KNOWN,
      duration: 0,
    });
    const { result, logs, calls } = await sync([e]);

    assert.equal(result.matchedToPerson, 1);
    assert.equal(logs.get(e.id)?.direction, "MISSED");
    assert.equal(logs.get(e.id)?.counterpartRaw, KNOWN);
    assert.equal(logs.get(e.id)?.personId, "person-1");
    assert.equal(calls[0]?.direction, "OUTBOUND");
  });

  it("OUTGOING/PICKUP → OUTGOING; status BUSY → MISSED", async () => {
    const out = entry({ direction: "OUTGOING", status: "PICKUP", incoming: false, source: OWN, target: KNOWN });
    const busy = entry({ direction: "INCOMING", status: "BUSY", duration: 0 });
    const { logs } = await sync([out, busy]);

    assert.equal(logs.get(out.id)?.direction, "OUTGOING");
    assert.equal(logs.get(out.id)?.counterpartRaw, KNOWN);
    assert.equal(logs.get(busy.id)?.direction, "MISSED");
  });

  it("VOICEMAIL (and other non-call types) → skippedNonCall", async () => {
    const vm = entry({ type: "VOICEMAIL", status: undefined, duration: 9 });
    const sms = entry({ type: "SMS", status: undefined });
    const { result, logs } = await sync([vm, sms]);

    assert.equal(result.skippedNonCall, 2);
    assert.equal(logs.size, 0);
  });

  it("legacy lower-case entries still work", async () => {
    const answered = entry({ type: "call", direction: "incoming", status: "ANSWERED", duration: 42 });
    const missed = entry({ type: "call", direction: "incoming", status: "MISSED", duration: 0 });
    const noAnswer = entry({ type: "call", direction: "incoming", status: "NOANSWER", duration: 0 });
    const heuristic = entry({ type: "call", direction: "incoming", status: undefined, duration: 0 });
    const outgoing = entry({
      type: "call",
      direction: "outgoing",
      incoming: false,
      status: "ANSWERED",
      source: OWN,
      target: KNOWN,
    });
    const vm = entry({ type: "voicemail", status: undefined });
    const { result, logs, calls } = await sync([answered, missed, noAnswer, heuristic, outgoing, vm]);

    assert.equal(result.skippedNonCall, 1);
    assert.equal(logs.size, 5);
    assert.equal(logs.get(answered.id)?.direction, "INCOMING");
    assert.equal(logs.get(missed.id)?.direction, "MISSED");
    assert.equal(logs.get(noAnswer.id)?.direction, "MISSED");
    assert.equal(logs.get(heuristic.id)?.direction, "MISSED");
    assert.equal(logs.get(outgoing.id)?.direction, "OUTGOING");
    assert.equal(logs.get(outgoing.id)?.counterpartRaw, KNOWN);
    assert.equal(calls.at(-1)?.direction, "OUTBOUND");
  });
});

describe("normalizePhoneNumber — E.164 for German numbers (#61)", () => {
  const cases: [string, string][] = [
    ["+49 30 99999 0002", "+4930999990002"],
    ["030/99999 0002", "+4930999990002"],
    ["(030) 123-4567", "+49301234567"],
    ["0049 (30) 99999-0003", "+4930999990003"],
    ["+49 (0)30 123", "+4930123"],
    ["0049 (0)30 123", "+4930123"],
    ["  +49-171-1234567  ", "+491711234567"],
    ["12345", "12345"],
    ["", ""],
    ["   ", ""],
    ["anonymous", ""],
  ];
  for (const [raw, expected] of cases) {
    it(`${JSON.stringify(raw)} → ${JSON.stringify(expected)}`, () => {
      assert.equal(normalizePhoneNumber(raw), expected);
    });
  }

  it("null / undefined → empty string, no crash", () => {
    assert.equal(normalizePhoneNumber(null), "");
    assert.equal(normalizePhoneNumber(undefined), "");
  });

  it("national numbers use DEFAULT_COUNTRY_CODE or the given country", () => {
    assert.equal(DEFAULT_COUNTRY_CODE, "49");
    assert.equal(normalizePhoneNumber("01 234 5678", "43"), "+4312345678");
    assert.equal(normalizePhoneNumber("01 234 5678", "+43"), "+4312345678");
    // International numbers ignore the country parameter.
    assert.equal(normalizePhoneNumber("+49 30 123", "43"), "+4930123");
  });
});

describe("syncSipgateHistory — national / 00 formats match E.164 sources (#61)", () => {
  it('"030/…" and "0049 (30) …" persons match "+4930…" sipgate sources', async () => {
    const zero = entry({ source: "+4930999990002" });
    const doubleZero = entry({ source: "+4930999990003" });
    const { result, logs, calls } = await sync(
      [zero, doubleZero],
      [
        { id: "person-zero", phone: "030/99999 0002" },
        { id: "person-double-zero", phone: "0049 (30) 99999-0003" },
      ]
    );

    assert.equal(result.matchedToPerson, 2);
    assert.equal(result.unmatched, 0);
    assert.equal(logs.get(zero.id)?.personId, "person-zero");
    assert.equal(logs.get(zero.id)?.counterpartE164, "+4930999990002");
    assert.equal(logs.get(doubleZero.id)?.personId, "person-double-zero");
    assert.equal(calls.length, 2);
  });
});

describe("syncSipgateHistory — parallel syncs (#62)", () => {
  it("two concurrent runs: no error, one log and one Call per entry, correct counters", async () => {
    const items = [
      entry({}),
      entry({}),
      entry({ source: "+4930999990099" }), // no matching Person
    ];
    stubHistory(items);

    // Both runs must finish the "already synced?" lookup of the first entry
    // before either may write — the interleaving that triggers the race.
    let arrived = 0;
    let release!: () => void;
    const barrier = new Promise<void>((r) => (release = r));
    const { db, logs, calls } = createMockDb([{ id: "person-1", phone: KNOWN }], {
      afterFindUnique: async (sipgateId) => {
        if (sipgateId !== items[0].id) return;
        arrived += 1;
        if (arrived >= 2) release();
        await barrier;
      },
    });

    const outcome = await Promise.allSettled([syncSipgateHistory(db), syncSipgateHistory(db)]);

    const errors = outcome.filter((o) => o.status === "rejected").map((o) => String(o.reason));
    assert.deepEqual(errors, [], "no sync run may fail");
    assert.equal(arrived, 2);
    assert.equal(logs.size, 3);
    assert.equal(calls.length, 2, "one mirrored Call per matched entry, no orphans");
    const mirrored = [...logs.values()].map((l) => l.mirroredCallId).filter(Boolean);
    assert.deepEqual(
      mirrored.sort(),
      calls.map((c) => c.id).sort(),
      "every Call is referenced by exactly one log"
    );
    assert.equal(logs.get(items[2].id)?.mirroredCallId ?? null, null);

    const results = outcome.map((o) => (o as PromiseFulfilledResult<SipgateSyncResult>).value);
    const total = (key: keyof SipgateSyncResult) => results.reduce((n, r) => n + r[key], 0);
    assert.equal(total("matchedToPerson"), 2);
    assert.equal(total("unmatched"), 1);
    assert.equal(total("alreadySynced"), 3);
  });
});
