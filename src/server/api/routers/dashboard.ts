import { createTRPCRouter, crmProcedure, type TRPCContext } from "../trpc";
import { filterExistingRefs } from "@/server/entities/deleteCascade";
import { getWonDealsStats } from "@/server/deals/wonDealsStats";

const RECENT_ACTIVITY_LIMIT = 20;
// Orphaned events (entity deleted, #77) are skipped, so read in pages until
// the limit is filled; capped so a large backlog of orphans can't loop long.
const RECENT_ACTIVITY_PAGE = 50;
const RECENT_ACTIVITY_MAX_PAGES = 10;

export const dashboardRouter = createTRPCRouter({
  stats: crmProcedure.query(async ({ ctx }) => {
    const [peopleCount, companyCount, openDealsCount, wonDeals, openTasks] =
      await Promise.all([
        ctx.db.person.count(),
        ctx.db.company.count(),
        ctx.db.deal.count({
          where: { stage: { notIn: ["CLOSED_WON", "CLOSED_LOST"] } },
        }),
        // Overflow-safe (#89): amounts outside 0…DEAL_AMOUNT_MAX are skipped.
        getWonDealsStats(ctx.db),
        countOpenTasks(ctx.db),
      ]);

    return {
      peopleCount,
      companyCount,
      openDealsCount,
      wonDealsCount: wonDeals.count,
      wonDealsAmount: wonDeals.amount,
      wonDealsExcludedCount: wonDeals.excludedCount,
      openTasks,
    };
  }),

  recentActivity: crmProcedure.query(async ({ ctx }) => {
    const recent = [];
    for (let page = 0; page < RECENT_ACTIVITY_MAX_PAGES; page++) {
      const events = await ctx.db.activityEvent.findMany({
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: page * RECENT_ACTIVITY_PAGE,
        take: RECENT_ACTIVITY_PAGE,
      });
      recent.push(...(await filterExistingRefs(ctx.db, events)));
      if (recent.length >= RECENT_ACTIVITY_LIMIT || events.length < RECENT_ACTIVITY_PAGE) break;
    }
    return recent.slice(0, RECENT_ACTIVITY_LIMIT);
  }),
});

/** Open tasks, minus those linked to an entity that no longer exists (#77). */
async function countOpenTasks(db: TRPCContext["db"]) {
  const [total, linked] = await Promise.all([
    db.task.count({ where: { done: false } }),
    db.task.findMany({
      where: { done: false, relatedEntityType: { not: null }, relatedEntityId: { not: null } },
      select: { relatedEntityType: true, relatedEntityId: true },
    }),
  ]);
  const refs = linked.map((t) => ({ entityType: t.relatedEntityType!, entityId: t.relatedEntityId! }));
  const existing = await filterExistingRefs(db, refs);
  return total - (refs.length - existing.length);
}
