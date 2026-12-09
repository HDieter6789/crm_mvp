import { z } from "zod";
import { configProcedure, createTRPCRouter, crmProcedure } from "../trpc";
import { syncSipgateHistory } from "@/server/integrations/sipgate/sync";
import { SipgateConfigError } from "@/server/integrations/sipgate/client";
import { TRPCError } from "@trpc/server";

/**
 * Manual trigger only (no BullMQ/cron worker wired up yet, see README
 * "Noch nicht umgesetzt") — an admin clicks "Jetzt synchronisieren" on the
 * integrations settings page, which calls `sync` (configProcedure, #57).
 * The read endpoints stay open to every role (read-only page).
 */
export const sipgateRouter = createTRPCRouter({
  sync: configProcedure.mutation(async ({ ctx }) => {
    try {
      return await syncSipgateHistory(ctx.db);
    } catch (err) {
      if (err instanceof SipgateConfigError) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: err.message });
      }
      throw err;
    }
  }),

  /** Recent synced log rows, newest first, for the integrations settings page. */
  recentLogs: crmProcedure
    .input(z.object({ onlyUnmatched: z.boolean().optional() }).optional())
    .query(({ ctx, input }) =>
      ctx.db.sipgateCallLog.findMany({
        where: input?.onlyUnmatched ? { personId: null } : undefined,
        include: { person: { select: { id: true, firstName: true, lastName: true } } },
        orderBy: { startedAt: "desc" },
        take: 100,
      })
    ),

  stats: crmProcedure.query(async ({ ctx }) => {
    const [total, unmatched, lastSynced] = await Promise.all([
      ctx.db.sipgateCallLog.count(),
      ctx.db.sipgateCallLog.count({ where: { personId: null } }),
      ctx.db.sipgateCallLog.findFirst({ orderBy: { syncedAt: "desc" } }),
    ]);
    return {
      total,
      unmatched,
      lastSyncedAt: lastSynced?.syncedAt ?? null,
      configured: Boolean(process.env.SIPGATE_PAT_ID && process.env.SIPGATE_PAT_TOKEN),
    };
  }),
});
