import { createTRPCRouter, protectedProcedure } from "../trpc";

export const dashboardRouter = createTRPCRouter({
  stats: protectedProcedure.query(async ({ ctx }) => {
    const [peopleCount, companyCount, openDealsCount, wonDealsAgg, openTasks] =
      await Promise.all([
        ctx.db.person.count(),
        ctx.db.company.count(),
        ctx.db.deal.count({
          where: { stage: { notIn: ["CLOSED_WON", "CLOSED_LOST"] } },
        }),
        ctx.db.deal.aggregate({
          where: { stage: "CLOSED_WON" },
          _sum: { amount: true },
          _count: true,
        }),
        ctx.db.task.count({ where: { done: false } }),
      ]);

    return {
      peopleCount,
      companyCount,
      openDealsCount,
      wonDealsCount: wonDealsAgg._count,
      wonDealsAmount: wonDealsAgg._sum.amount ?? 0,
      openTasks,
    };
  }),

  recentActivity: protectedProcedure.query(({ ctx }) =>
    ctx.db.activityEvent.findMany({
      orderBy: { createdAt: "desc" },
      take: 20,
    })
  ),
});
