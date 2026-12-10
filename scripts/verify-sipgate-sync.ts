/**
 * Standalone verification script for the sipgate sync logic.
 * Run with: `npx tsx scripts/verify-sipgate-sync.ts`
 *
 * Two parts, same split as scripts/verify-workflow-engine.ts:
 *   1. `normalizePhoneNumber` — pure function, hand-built cases.
 *   2. `syncSipgateHistory` end to end, but with:
 *      - `db` replaced by an in-memory mock (no real Postgres touched)
 *      - the real `fetchSipgateHistory` HTTP call replaced by a fixture of
 *        hand-built entries (matched, unmatched, and an already-synced
 *        duplicate), via Node's module mocking — proves the matching +
 *        idempotency logic, NOT sipgate's actual response shape.
 *   3. One REAL live call to the actual sipgate API (requires
 *      SIPGATE_PAT_ID/SIPGATE_PAT_TOKEN in the environment) proving the
 *      HTTP client authenticates correctly end-to-end — separate from the
 *      mocked logic test above, and skipped with a clear message if the
 *      credentials aren't set.
 *
 * What this does NOT prove (needs a real database + real call history):
 *   - That SipgateCallLog/Call rows round-trip through Postgres correctly.
 *   - The exact shape of a real (non-empty) sipgate history response — this
 *     account's history was empty (totalCount: 0) when this was written.
 */
import "dotenv/config";
import { normalizePhoneNumber } from "../src/server/integrations/sipgate/sync";
import { fetchSipgateHistory } from "../src/server/integrations/sipgate/client";
import type { SipgateHistoryEntry } from "../src/server/integrations/sipgate/client";

let passed = 0;
let failed = 0;
function assert(description: string, condition: boolean) {
  if (condition) {
    passed++;
    console.log(`  PASS: ${description}`);
  } else {
    failed++;
    console.error(`  FAIL: ${description}`);
  }
}

function testNormalizePhoneNumber() {
  console.log("\n[1] normalizePhoneNumber — pure logic");
  assert(
    "strips spaces",
    normalizePhoneNumber("+49 30 1234567") === "+49301234567"
  );
  assert(
    "strips dashes and parens",
    normalizePhoneNumber("(030) 123-4567") === "+49301234567"
  );
  assert("keeps leading plus only", normalizePhoneNumber("+4930 1234567") === "+49301234567");
  assert("00 prefix → +", normalizePhoneNumber("0049 30 1234567") === "+49301234567");
  assert("drops (0) trunk zero", normalizePhoneNumber("+49 (0)30 1234567") === "+49301234567");
  assert("extension left as digits", normalizePhoneNumber("12345") === "12345");
  assert("empty stays empty", normalizePhoneNumber("") === "");
}

// --- Mock db, same style as scripts/verify-workflow-engine.ts -------------
function createMockDb(seedPeople: { id: string; phone: string }[]) {
  const sipgateCallLogs = new Map<string, Record<string, unknown>>();
  const calls: Record<string, unknown>[] = [];
  let callIdCounter = 0;

  const db = {
    person: {
      findMany: async () =>
        seedPeople.map((p) => ({ id: p.id, phone: p.phone })),
    },
    sipgateCallLog: {
      findUnique: async (args: { where: { sipgateId: string } }) =>
        sipgateCallLogs.get(args.where.sipgateId) ?? null,
      create: async (args: { data: Record<string, unknown> }) => {
        const row = { id: `log-${sipgateCallLogs.size}`, ...args.data };
        sipgateCallLogs.set(args.data.sipgateId as string, row);
        return row;
      },
      update: async (args: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = [...sipgateCallLogs.values()].find((r) => r.id === args.where.id);
        if (!row) throw new Error(`mock: no SipgateCallLog ${args.where.id}`);
        return Object.assign(row, args.data);
      },
    },
    call: {
      create: async (args: { data: Record<string, unknown> }) => {
        const row = { id: `call-${callIdCounter++}`, ...args.data };
        calls.push(row);
        return row;
      },
    },
    // No rollback needed here: these fixtures never make a transaction fail.
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(db),
  };

  return { db, sipgateCallLogs, calls };
}

async function testSyncLogicWithFixtures() {
  console.log("\n[2] syncSipgateHistory — matching + idempotency (mocked db AND mocked HTTP fetch)");

  const fixtureEntries: SipgateHistoryEntry[] = [
    {
      id: "sg-1",
      type: "CALL",
      direction: "INCOMING",
      incoming: true,
      status: "PICKUP",
      source: "+49 160 1112222",
      target: "+4930123456",
      created: "2026-11-20T10:00:00.000Z",
      duration: 120,
    },
    {
      id: "sg-2",
      type: "CALL",
      direction: "MISSED_INCOMING",
      incoming: true,
      status: "NOPICKUP",
      source: "+49 160 9998888", // not a known person
      target: "+4930123456",
      created: "2026-11-20T11:00:00.000Z",
      duration: 0,
    },
    {
      id: "sg-3",
      type: "VOICEMAIL", // non-call, must be skipped
      direction: "INCOMING",
      incoming: true,
      source: "+49 160 1112222",
      target: "+4930123456",
      created: "2026-11-20T11:05:00.000Z",
    },
  ];

  // Monkey-patch global fetch so fetchSipgateHistory (unmodified, real code)
  // returns our fixture instead of hitting the real sipgate API.
  const realFetch = global.fetch;
  global.fetch = (async () =>
    new Response(
      JSON.stringify({ items: fixtureEntries, totalCount: fixtureEntries.length }),
      { status: 200, headers: { "content-type": "application/json" } }
    )) as typeof fetch;

  process.env.SIPGATE_PAT_ID = "test-id";
  process.env.SIPGATE_PAT_TOKEN = "test-token";

  const { syncSipgateHistory } = await import("../src/server/integrations/sipgate/sync");

  const { db, sipgateCallLogs, calls } = createMockDb([
    { id: "person-1", phone: "+49 160 111 2222" }, // normalizes to match sg-1/sg-3's source
  ]);

  const firstRun = await syncSipgateHistory(db as never);
  assert("fetched both call entries (voicemail counted separately)", firstRun.fetched === 3);
  assert("one non-call entry skipped", firstRun.skippedNonCall === 1);
  assert("one call matched to the known person", firstRun.matchedToPerson === 1);
  assert("one call left unmatched", firstRun.unmatched === 1);
  assert("a mirrored Call row was created for the matched entry", calls.length === 1);
  assert("mirrored Call uses the matched personId", calls[0]?.personId === "person-1");
  assert("two SipgateCallLog rows exist (one per call entry)", sipgateCallLogs.size === 2);
  assert(
    "unmatched log row has personId null",
    sipgateCallLogs.get("sg-2")?.personId === null
  );
  assert("CALL/INCOMING/PICKUP logged as INCOMING", sipgateCallLogs.get("sg-1")?.direction === "INCOMING");
  assert("CALL/MISSED_INCOMING/NOPICKUP logged as MISSED", sipgateCallLogs.get("sg-2")?.direction === "MISSED");

  // Re-run against the SAME fixture: must be idempotent (no duplicate Call rows).
  const secondRun = await syncSipgateHistory(db as never);
  assert("second run finds both call entries already synced", secondRun.alreadySynced === 2);
  assert("second run creates zero new mirrored calls", calls.length === 1);

  global.fetch = realFetch;
}

async function testRealLiveApiCall() {
  console.log("\n[3] fetchSipgateHistory — REAL live call against api.sipgate.com");
  // Re-read real credentials from .env (part 2 above overwrote them with fakes).
  delete process.env.SIPGATE_PAT_ID;
  delete process.env.SIPGATE_PAT_TOKEN;
  const dotenv = await import("dotenv");
  dotenv.config({ override: true });

  if (!process.env.SIPGATE_PAT_ID || !process.env.SIPGATE_PAT_TOKEN) {
    console.log("  SKIPPED: SIPGATE_PAT_ID/SIPGATE_PAT_TOKEN not set in environment.");
    return;
  }

  try {
    const entries = await fetchSipgateHistory(5);
    assert("real API call succeeded without throwing", true);
    console.log(`  INFO: live account currently has ${entries.length} history entr${entries.length === 1 ? "y" : "ies"} (expected 0 on a fresh/unused account).`);
  } catch (err) {
    assert(`real API call failed: ${(err as Error).message}`, false);
  }
}

async function main() {
  testNormalizePhoneNumber();
  await testSyncLogicWithFixtures();
  await testRealLiveApiCall();

  console.log(`\n${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

main();
