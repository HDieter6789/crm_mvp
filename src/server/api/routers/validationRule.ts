import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { createTRPCRouter, protectedProcedure, publicProcedure } from "../trpc";

const entityTypeSchema = z.enum(["COMPANY", "PERSON", "DEAL"]);
const conditionSchema = z.object({
  field: z.string().min(1),
  operator: z.enum(["equals", "notEquals", "greaterThan", "lessThan", "contains"]),
  value: z.union([z.string(), z.number(), z.boolean()]),
});

export const validationRuleRouter = createTRPCRouter({
  list: publicProcedure.query(({ ctx }) =>
    ctx.db.validationRule.findMany({ orderBy: { createdAt: "desc" } })
  ),

  create: protectedProcedure
    .input(
      z.object({
        entityType: entityTypeSchema,
        description: z.string().min(1),
        ruleExpression: z.array(conditionSchema),
        requiresField: z.string().optional(),
        errorMessage: z.string().min(1),
      })
    )
    .mutation(({ ctx, input }) =>
      ctx.db.validationRule.create({
        data: {
          entityType: input.entityType,
          description: input.description,
          ruleExpression: input.ruleExpression as unknown as Prisma.InputJsonValue,
          requiresField: input.requiresField,
          errorMessage: input.errorMessage,
        },
      })
    ),
});
