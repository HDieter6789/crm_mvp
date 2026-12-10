import type { PrismaClient } from "@prisma/client";
import { DEAL_AMOUNT_MAX } from "@/lib/dealAmount";
import { describeError } from "@/server/describeError";

export type WonDealsClient = { deal: Pick<PrismaClient["deal"], "aggregate" | "count"> };

export interface WonDealsStats {
  /** All CLOSED_WON deals, including those excluded from the sum. */
  count: number;
  /** Sum of the CLOSED_WON amounts within 0 … DEAL_AMOUNT_MAX; always finite. */
  amount: number;
  /** CLOSED_WON deals left out of the sum (legacy amount outside the limit). */
  excludedCount: number;
}

const WON = { stage: "CLOSED_WON" } as const;
// Postgres sorts NaN above every number, so `lte` also excludes NaN/Infinity.
const IN_RANGE = { amount: { gte: 0, lte: DEAL_AMOUNT_MAX } } as const;

/** A finite, non-negative sum; anything else (overflow, NaN, null) counts as 0. */
export function safeAmountSum(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * Won-deal count and sum for dashboard.stats (#89). Deal.amount is a float8
 * column that had no upper bound before #89, so rows above DEAL_AMOUNT_MAX
 * may still exist: they are left out of SUM() — which therefore can't
 * overflow — and only their number is logged (no titles, IDs or amounts).
 * Never throws for bad amounts: if the sum still fails it falls back to 0.
 */
export async function getWonDealsStats(db: WonDealsClient): Promise<WonDealsStats> {
  const [count, sum] = await Promise.all([
    db.deal.count({ where: WON }),
    db.deal
      .aggregate({ where: { ...WON, ...IN_RANGE }, _sum: { amount: true }, _count: true })
      .catch((err: unknown) => {
        console.error(`[dashboard] Sum of won deal amounts failed, showing 0: ${describeError(err)}`);
        return null;
      }),
  ]);

  const rawAmount = sum?._sum.amount ?? null;
  const amount = safeAmountSum(rawAmount);
  if (rawAmount !== null && amount !== rawAmount) {
    console.error("[dashboard] Sum of won deal amounts is not a finite non-negative number, showing 0.");
  }

  // Without a sum the in-range count is unknown: report nothing as excluded.
  const excludedCount = sum ? Math.max(0, count - sum._count) : 0;
  if (excludedCount > 0) {
    console.warn(
      `[dashboard] ${excludedCount} won deal(s) with an amount outside 0…${DEAL_AMOUNT_MAX} left out of the sum.`
    );
  }

  return { count, amount, excludedCount };
}
