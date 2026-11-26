import { z } from "zod";
import { createTRPCRouter, protectedProcedure, publicProcedure } from "../trpc";

export const callRouter = createTRPCRouter({
  listForPerson: publicProcedure.input(z.string()).query(({ ctx, input }) =>
    ctx.db.call.findMany({
      where: { personId: input },
      orderBy: { createdAt: "desc" },
    })
  ),

  /**
   * Logs an outbound (power dialer) or inbound call. Does NOT place a real
   * call — see src/components/dialer/PowerDialerBar.tsx `initiateTwilioCall()`
   * for the stubbed real-time call leg. This only records the outcome.
   */
  create: protectedProcedure
    .input(
      z.object({
        personId: z.string(),
        dealId: z.string().optional(),
        direction: z.enum(["INBOUND", "OUTBOUND"]),
        durationSeconds: z.number().int().min(0).default(0),
        voicemailLeft: z.boolean().default(false),
        summary: z.string().optional(),
      })
    )
    .mutation(({ ctx, input }) =>
      ctx.db.call.create({
        data: {
          ...input,
          madeById: ctx.session.userId,
        },
      })
    ),
});
