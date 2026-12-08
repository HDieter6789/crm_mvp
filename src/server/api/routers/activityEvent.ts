import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { createTRPCRouter, crmProcedure } from "../trpc";
import { assertEntityExists } from "../entityExists";
import { recalculatePersonLeadScore } from "@/server/leadScoring/engine";

const entityTypeSchema = z.enum(["COMPANY", "PERSON", "DEAL"]);
const eventTypeSchema = z.enum([
  "PAGE_VIEW",
  "EMAIL",
  "CALL",
  "NOTE",
  "DEAL_UPDATE",
  "FORM_SUBMIT",
]);

export const activityEventRouter = createTRPCRouter({
  listForEntity: crmProcedure
    .input(z.object({ entityType: entityTypeSchema, entityId: z.string() }))
    .query(({ ctx, input }) =>
      ctx.db.activityEvent.findMany({
        where: { entityType: input.entityType, entityId: input.entityId },
        orderBy: { createdAt: "desc" },
      })
    ),

  create: crmProcedure
    .input(
      z.object({
        type: eventTypeSchema,
        entityType: entityTypeSchema,
        entityId: z.string(),
        payload: z.record(z.string(), z.unknown()),
      })
    )
    .mutation(async ({ ctx, input }) => {
      await assertEntityExists(ctx.db, input.entityType, input.entityId);

      // One transaction: if the score update fails (e.g. the person was
      // deleted in the meantime → P2025 → NOT_FOUND), no orphaned event stays.
      return ctx.db.$transaction(async (tx) => {
        const event = await tx.activityEvent.create({
          data: {
            type: input.type,
            entityType: input.entityType,
            entityId: input.entityId,
            payload: input.payload as unknown as Prisma.InputJsonValue,
          },
        });

        // Lead score only applies to Person; recompute it on new activity.
        if (input.entityType === "PERSON") {
          await recalculatePersonLeadScore(tx, input.entityId);
        }

        return event;
      });
    }),
});
