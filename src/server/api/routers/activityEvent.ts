import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { createTRPCRouter, protectedProcedure, publicProcedure } from "../trpc";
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
  listForEntity: publicProcedure
    .input(z.object({ entityType: entityTypeSchema, entityId: z.string() }))
    .query(({ ctx, input }) =>
      ctx.db.activityEvent.findMany({
        where: { entityType: input.entityType, entityId: input.entityId },
        orderBy: { createdAt: "desc" },
      })
    ),

  create: protectedProcedure
    .input(
      z.object({
        type: eventTypeSchema,
        entityType: entityTypeSchema,
        entityId: z.string(),
        payload: z.record(z.string(), z.unknown()),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const event = await ctx.db.activityEvent.create({
        data: {
          type: input.type,
          entityType: input.entityType,
          entityId: input.entityId,
          payload: input.payload as unknown as Prisma.InputJsonValue,
        },
      });

      // Lead score only applies to Person; recompute it on new activity.
      if (input.entityType === "PERSON") {
        await recalculatePersonLeadScore(ctx.db, input.entityId);
      }

      return event;
    }),
});
