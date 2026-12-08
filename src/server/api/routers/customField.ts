import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { createTRPCRouter, crmProcedure } from "../trpc";

const entityTypeSchema = z.enum(["COMPANY", "PERSON", "DEAL"]);
const fieldTypeSchema = z.enum([
  "TEXT",
  "NUMBER",
  "DATE",
  "BOOLEAN",
  "RELATION",
  "FORMULA",
]);

export const customFieldRouter = createTRPCRouter({
  listDefinitions: crmProcedure
    .input(z.object({ appliesToEntity: entityTypeSchema.optional() }).optional())
    .query(({ ctx, input }) =>
      ctx.db.customFieldDefinition.findMany({
        where: input?.appliesToEntity
          ? { appliesToEntity: input.appliesToEntity }
          : undefined,
        orderBy: { createdAt: "asc" },
      })
    ),

  createDefinition: crmProcedure
    .input(
      z.object({
        fieldKey: z
          .string()
          .min(1, "fieldKey darf nicht leer sein.")
          .regex(/^[a-zA-Z][a-zA-Z0-9_]*$/, {
            message:
              "fieldKey muss mit einem Buchstaben beginnen und darf nur Buchstaben, Zahlen und _ enthalten.",
          }),
        label: z.string().min(1, "darf nicht leer sein"),
        type: fieldTypeSchema,
        appliesToEntity: entityTypeSchema,
        formulaExpression: z.string().optional(),
        config: z.record(z.string(), z.unknown()).optional(),
      })
    )
    .mutation(({ ctx, input }) =>
      ctx.db.customFieldDefinition.create({
        data: {
          fieldKey: input.fieldKey,
          label: input.label,
          type: input.type,
          appliesToEntity: input.appliesToEntity,
          formulaExpression: input.formulaExpression,
          config: input.config as unknown as Prisma.InputJsonValue | undefined,
        },
      })
    ),

  getValuesForEntity: crmProcedure
    .input(z.object({ entityType: entityTypeSchema, entityId: z.string() }))
    .query(async ({ ctx, input }) => {
      const [definitions, values] = await Promise.all([
        ctx.db.customFieldDefinition.findMany({
          where: { appliesToEntity: input.entityType },
          orderBy: { createdAt: "asc" },
        }),
        ctx.db.customFieldValue.findMany({
          where: { entityType: input.entityType, entityId: input.entityId },
        }),
      ]);

      const valueByFieldId = new Map(values.map((v) => [v.fieldDefinitionId, v]));

      return definitions.map((def) => {
        const value = valueByFieldId.get(def.id);
        return {
          definition: def,
          value: value
            ? {
                valueText: value.valueText,
                valueNumber: value.valueNumber,
                valueDate: value.valueDate,
                valueBoolean: value.valueBoolean,
                valueJson: value.valueJson,
              }
            : null,
        };
      });
    }),

  upsertValue: crmProcedure
    .input(
      z.object({
        fieldDefinitionId: z.string(),
        entityType: entityTypeSchema,
        entityId: z.string(),
        value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const definition = await ctx.db.customFieldDefinition.findUniqueOrThrow({
        where: { id: input.fieldDefinitionId },
      });

      const data: {
        valueText: string | null;
        valueNumber: number | null;
        valueDate: Date | null;
        valueBoolean: boolean | null;
      } = {
        valueText: null,
        valueNumber: null,
        valueDate: null,
        valueBoolean: null,
      };

      switch (definition.type) {
        case "TEXT":
        case "RELATION":
        case "FORMULA":
          data.valueText = input.value === null ? null : String(input.value);
          break;
        case "NUMBER":
          data.valueNumber = input.value === null ? null : Number(input.value);
          break;
        case "DATE":
          data.valueDate =
            input.value === null ? null : new Date(String(input.value));
          break;
        case "BOOLEAN":
          data.valueBoolean = input.value === null ? null : Boolean(input.value);
          break;
      }

      return ctx.db.customFieldValue.upsert({
        where: {
          fieldDefinitionId_entityType_entityId: {
            fieldDefinitionId: input.fieldDefinitionId,
            entityType: input.entityType,
            entityId: input.entityId,
          },
        },
        create: {
          fieldDefinitionId: input.fieldDefinitionId,
          entityType: input.entityType,
          entityId: input.entityId,
          ...data,
        },
        update: data,
      });
    }),
});
