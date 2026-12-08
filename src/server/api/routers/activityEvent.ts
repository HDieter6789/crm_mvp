import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { TRPCError } from "@trpc/server";
import { createTRPCRouter, crmProcedure, type TRPCContext } from "../trpc";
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

const ENTITY_LABELS: Record<z.infer<typeof entityTypeSchema>, string> = {
  PERSON: "Person",
  COMPANY: "Firma",
  DEAL: "Deal",
};

/**
 * ActivityEvent links to its entity polymorphically (no FK), so integrity
 * has to be enforced here: an event for a missing entity is NOT_FOUND.
 */
async function assertEntityExists(
  db: TRPCContext["db"],
  entityType: z.infer<typeof entityTypeSchema>,
  entityId: string
) {
  const where = { where: { id: entityId }, select: { id: true } } as const;
  const found =
    entityType === "PERSON"
      ? await db.person.findUnique(where)
      : entityType === "COMPANY"
        ? await db.company.findUnique(where)
        : await db.deal.findUnique(where);
  if (!found) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: `${ENTITY_LABELS[entityType]} nicht gefunden.`,
    });
  }
}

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
