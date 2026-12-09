import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { TRPCError } from "@trpc/server";
import { configProcedure, createTRPCRouter, crmProcedure } from "../trpc";
import { assertEntityExists, ENTITY_LABELS } from "../entityExists";
import { toCustomFieldColumns } from "@/server/customFields/values";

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

  createDefinition: configProcedure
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
    .mutation(async ({ ctx, input }) => {
      // @@unique([fieldKey, appliesToEntity, customObjectId]) never fires for
      // built-in entities: customObjectId is NULL there and Postgres treats
      // NULLs as distinct (#28). Until a partial unique index exists, the
      // duplicate check lives here (a concurrent double-submit can still
      // slip through).
      const duplicate = await ctx.db.customFieldDefinition.findFirst({
        where: {
          fieldKey: input.fieldKey,
          appliesToEntity: input.appliesToEntity,
          customObjectId: null,
        },
        select: { id: true },
      });
      if (duplicate) {
        throw new TRPCError({
          code: "CONFLICT",
          message: `Feld-Key existiert bereits: „${input.fieldKey}“ ist für ${ENTITY_LABELS[input.appliesToEntity]} schon vergeben.`,
        });
      }
      return ctx.db.customFieldDefinition.create({
        data: {
          fieldKey: input.fieldKey,
          label: input.label,
          type: input.type,
          appliesToEntity: input.appliesToEntity,
          formulaExpression: input.formulaExpression,
          config: input.config as unknown as Prisma.InputJsonValue | undefined,
        },
      });
    }),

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

      if (definition.appliesToEntity !== input.entityType) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Feld „${definition.label}“ gilt nicht für ${ENTITY_LABELS[input.entityType]}.`,
        });
      }
      await assertEntityExists(ctx.db, input.entityType, input.entityId);

      // Throws CustomFieldValueError → BAD_REQUEST (see crmProcedure) for
      // values that don't fit the field type, e.g. "abc" for NUMBER (#28).
      const data = toCustomFieldColumns(definition.type, input.value, definition.label);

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
