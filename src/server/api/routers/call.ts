import { z } from "zod";
import { createTRPCRouter, crmProcedure } from "../trpc";
import { assertEntityExists } from "../entityExists";
import { recalculatePersonLeadScore } from "@/server/leadScoring/engine";

export const callRouter = createTRPCRouter({
  listForPerson: crmProcedure.input(z.string()).query(({ ctx, input }) =>
    ctx.db.call.findMany({
      where: { personId: input },
      orderBy: { createdAt: "desc" },
    })
  ),

  /**
   * Logs an outbound (power dialer) or inbound call. Does NOT place a real
   * call — see src/components/dialer/PowerDialerBar.tsx `initiateTwilioCall()`
   * for the stubbed real-time call leg. This only records the outcome.
   *
   * Lead scoring works on ActivityEvents, so the call also writes exactly one
   * CALL event (payload.callId links it back; the timeline hides it next to
   * the Call row) and recomputes the score — one transaction, so neither a
   * Call without its event nor a double-counted event can remain (#30).
   */
  create: crmProcedure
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
    .mutation(async ({ ctx, input }) => {
      await assertEntityExists(ctx.db, "PERSON", input.personId);
      if (input.dealId) await assertEntityExists(ctx.db, "DEAL", input.dealId);

      return ctx.db.$transaction(async (tx) => {
        const call = await tx.call.create({
          data: {
            ...input,
            madeById: ctx.session.userId,
          },
        });
        await tx.activityEvent.create({
          data: {
            type: "CALL",
            entityType: "PERSON",
            entityId: input.personId,
            payload: {
              callId: call.id,
              direction: call.direction,
              durationSeconds: call.durationSeconds,
              voicemailLeft: call.voicemailLeft,
            },
          },
        });
        await recalculatePersonLeadScore(tx, input.personId);
        return call;
      });
    }),
});
