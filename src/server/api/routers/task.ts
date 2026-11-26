import { z } from "zod";
import { createTRPCRouter, protectedProcedure, publicProcedure } from "../trpc";

const entityTypeSchema = z.enum(["COMPANY", "PERSON", "DEAL"]);

export const taskRouter = createTRPCRouter({
  listForEntity: publicProcedure
    .input(z.object({ entityType: entityTypeSchema, entityId: z.string() }))
    .query(({ ctx, input }) =>
      ctx.db.task.findMany({
        where: {
          OR: [
            { relatedEntityType: input.entityType, relatedEntityId: input.entityId },
            ...(input.entityType === "PERSON" ? [{ personId: input.entityId }] : []),
          ],
        },
        orderBy: [{ done: "asc" }, { dueDate: "asc" }],
      })
    ),

  create: protectedProcedure
    .input(
      z.object({
        title: z.string().min(1),
        dueDate: z.date().optional(),
        assignedToId: z.string().optional(),
        relatedEntityType: entityTypeSchema.optional(),
        relatedEntityId: z.string().optional(),
        personId: z.string().optional(),
      })
    )
    .mutation(({ ctx, input }) => ctx.db.task.create({ data: input })),

  toggleDone: protectedProcedure
    .input(z.object({ id: z.string(), done: z.boolean() }))
    .mutation(({ ctx, input }) =>
      ctx.db.task.update({ where: { id: input.id }, data: { done: input.done } })
    ),
});
