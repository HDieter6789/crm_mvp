import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { DEAL_AMOUNT_MAX } from "../../src/lib/dealAmount";
import {
  getWonDealsStats,
  safeAmountSum,
  type WonDealsClient,
} from "../../src/server/deals/wonDealsStats";

// Run with: npm run test:unit
// #89: two won deals of 1e308 overflowed SUM(float8) → dashboard.stats 500.

type Call = [op: string, args: unknown];

/** Fake deal delegate: `aggregate` resolves to `sum` or throws it if it's an Error. */
function fakeDb(count: number, sum: { amount: number | null; count: number } | Error) {
  const calls: Call[] = [];
  const db = {
    deal: {
      count: async (args: unknown) => {
        calls.push(["count", args]);
        return count;
      },
      aggregate: async (args: unknown) => {
        calls.push(["aggregate", args]);
        if (sum instanceof Error) throw sum;
        return { _sum: { amount: sum.amount }, _count: sum.count };
      },
    },
  } as unknown as WonDealsClient;
  return { db, calls };
}

let logs: string[] = [];
const original = { warn: console.warn, error: console.error };

beforeEach(() => {
  logs = [];
  console.warn = (...args: unknown[]) => void logs.push(args.join(" "));
  console.error = (...args: unknown[]) => void logs.push(args.join(" "));
});

afterEach(() => {
  console.warn = original.warn;
  console.error = original.error;
});

describe("safeAmountSum", () => {
  it("keeps finite non-negative sums", () => {
    assert.equal(safeAmountSum(0), 0);
    assert.equal(safeAmountSum(1234.5), 1234.5);
    assert.equal(safeAmountSum(DEAL_AMOUNT_MAX * 3), DEAL_AMOUNT_MAX * 3);
  });

  it("turns null, NaN, ±Infinity and negative sums into 0", () => {
    for (const v of [null, undefined, NaN, Infinity, -Infinity, -1]) assert.equal(safeAmountSum(v), 0, String(v));
  });
});

describe("getWonDealsStats (#89)", () => {
  it("sums only CLOSED_WON amounts within 0…DEAL_AMOUNT_MAX, counts all won deals", async () => {
    const { db, calls } = fakeDb(3, { amount: 1500, count: 3 });
    assert.deepEqual(await getWonDealsStats(db), { count: 3, amount: 1500, excludedCount: 0 });
    assert.deepEqual(calls, [
      ["count", { where: { stage: "CLOSED_WON" } }],
      [
        "aggregate",
        {
          where: { stage: "CLOSED_WON", amount: { gte: 0, lte: DEAL_AMOUNT_MAX } },
          _sum: { amount: true },
          _count: true,
        },
      ],
    ]);
    assert.deepEqual(logs, []);
  });

  it("reports legacy rows outside the limit as excluded and logs only their number", async () => {
    // e.g. two legacy 1e308 deals next to one regular deal.
    const { db } = fakeDb(3, { amount: 500, count: 1 });
    assert.deepEqual(await getWonDealsStats(db), { count: 3, amount: 500, excludedCount: 2 });
    assert.equal(logs.length, 1);
    assert.match(logs[0], /^\[dashboard\] 2 won deal\(s\) with an amount outside 0…1000000000000 left out of the sum\.$/);
  });

  it("no won deals → sum 0 (Prisma returns null)", async () => {
    const { db } = fakeDb(0, { amount: null, count: 0 });
    assert.deepEqual(await getWonDealsStats(db), { count: 0, amount: 0, excludedCount: 0 });
    assert.deepEqual(logs, []);
  });

  it("a non-finite sum never reaches the client", async () => {
    const { db } = fakeDb(2, { amount: Infinity, count: 2 });
    assert.deepEqual(await getWonDealsStats(db), { count: 2, amount: 0, excludedCount: 0 });
    assert.equal(logs.length, 1);
    assert.match(logs[0], /not a finite non-negative number/);
  });

  it("an overflow in the database (22003) falls back to 0 instead of throwing", async () => {
    const overflow = Object.assign(
      new Error("Invalid `prisma.deal.aggregate()` invocation:\n\nvalue out of range: overflow"),
      { name: "PrismaClientUnknownRequestError", code: "22003" }
    );
    const { db } = fakeDb(2, overflow);
    assert.deepEqual(await getWonDealsStats(db), { count: 2, amount: 0, excludedCount: 0 });
    assert.equal(logs.length, 1);
    assert.match(logs[0], /^\[dashboard\] Sum of won deal amounts failed, showing 0: PrismaClientUnknownRequestError 22003: value out of range: overflow$/);
  });
});
