import type { CrmEntityType, PrismaClient } from "@prisma/client";

/**
 * Upserts a set of custom field values addressed by `fieldKey` (rather than
 * `fieldDefinitionId`, which the generic customField.upsertValue tRPC
 * procedure uses). Used by entity routers (e.g. deal.ts) to let a
 * create/update payload set custom fields (such as "decisionMaker") in the
 * same request used for validation — see
 * src/server/validation/engine.ts `buildEntityStateWithCustomFields`.
 *
 * Silently skips keys that don't match a CustomFieldDefinition for this
 * entity type, logging a warning, rather than throwing (a typo in a custom
 * field key shouldn't block saving the core record).
 */
export async function upsertCustomFieldValuesByKey(
  db: PrismaClient,
  entityType: CrmEntityType,
  entityId: string,
  values: Record<string, unknown>
): Promise<void> {
  const keys = Object.keys(values);
  if (keys.length === 0) return;

  const definitions = await db.customFieldDefinition.findMany({
    where: { appliesToEntity: entityType, fieldKey: { in: keys } },
  });
  const definitionByKey = new Map(definitions.map((d) => [d.fieldKey, d]));

  for (const key of keys) {
    const definition = definitionByKey.get(key);
    if (!definition) {
      console.warn(
        `[customFields] No CustomFieldDefinition for fieldKey "${key}" on ${entityType} — value ignored.`
      );
      continue;
    }

    const raw = values[key];
    const data: {
      valueText: string | null;
      valueNumber: number | null;
      valueDate: Date | null;
      valueBoolean: boolean | null;
    } = { valueText: null, valueNumber: null, valueDate: null, valueBoolean: null };

    switch (definition.type) {
      case "TEXT":
      case "RELATION":
      case "FORMULA":
        data.valueText = raw === null || raw === undefined ? null : String(raw);
        break;
      case "NUMBER":
        data.valueNumber = raw === null || raw === undefined ? null : Number(raw);
        break;
      case "DATE":
        data.valueDate = raw === null || raw === undefined ? null : new Date(String(raw));
        break;
      case "BOOLEAN":
        data.valueBoolean = raw === null || raw === undefined ? null : Boolean(raw);
        break;
    }

    await db.customFieldValue.upsert({
      where: {
        fieldDefinitionId_entityType_entityId: {
          fieldDefinitionId: definition.id,
          entityType,
          entityId,
        },
      },
      create: { fieldDefinitionId: definition.id, entityType, entityId, ...data },
      update: data,
    });
  }
}
