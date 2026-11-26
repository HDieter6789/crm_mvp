import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { createTRPCRouter, protectedProcedure, publicProcedure } from "../trpc";

const conditionSchema = z.object({
  field: z.string().min(1),
  operator: z.enum(["equals", "notEquals", "greaterThan", "lessThan", "contains"]),
  value: z.union([z.string(), z.number(), z.boolean()]),
});

const actionSchema = z.object({
  type: z.string().min(1),
  config: z.record(z.string(), z.unknown()).default({}),
});

export const workflowRouter = createTRPCRouter({
  list: publicProcedure.query(({ ctx }) =>
    ctx.db.workflowDefinition.findMany({ orderBy: { createdAt: "desc" } })
  ),

  /**
   * Creates a WorkflowDefinition. Note: this is a structured form matching
   * the schema (trigger + condition list + action list), NOT a visual
   * drag-and-drop builder — that is explicitly out of scope for this step
   * (see README "Noch nicht umgesetzt").
   */
  create: protectedProcedure
    .input(
      z.object({
        name: z.string().min(1),
        triggerEntity: z.enum(["COMPANY", "PERSON", "DEAL"]),
        triggerEvent: z.string().min(1),
        conditions: z.array(conditionSchema),
        actions: z.array(actionSchema),
        isActive: z.boolean().default(true),
      })
    )
    .mutation(({ ctx, input }) =>
      ctx.db.workflowDefinition.create({
        data: {
          name: input.name,
          triggerEntity: input.triggerEntity,
          triggerEvent: input.triggerEvent,
          conditions: input.conditions as unknown as Prisma.InputJsonValue,
          actions: input.actions as unknown as Prisma.InputJsonValue,
          isActive: input.isActive,
          createdById: ctx.session.userId,
        },
      })
    ),

  toggleActive: protectedProcedure
    .input(z.object({ id: z.string(), isActive: z.boolean() }))
    .mutation(({ ctx, input }) =>
      ctx.db.workflowDefinition.update({
        where: { id: input.id },
        data: { isActive: input.isActive },
      })
    ),
});
