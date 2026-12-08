import type { CrmEntityType, PrismaClient } from "@prisma/client";
import { toCustomFieldColumns, type CustomFieldColumns } from "./values";

export interface ResolvedCustomFieldValue {
  fieldDefinitionId: string;
  data: CustomFieldColumns;
}

/**
 * Resolves a set of custom field values addressed by `fieldKey` (rather than
 * `fieldDefinitionId`, which the generic customField.upsertValue tRPC
 * procedure uses) to their definitions and typed columns. Used by entity
 * routers (e.g. deal.ts) to let a create/update payload set custom fields
 * (such as "decisionMaker") in the same request used for validation — see
 * src/server/validation/engine.ts `buildEntityStateWithCustomFields`.
 *
 * Call this BEFORE writing the core record: a value that doesn't fit its
 * field type throws a CustomFieldValueError (./values.ts), so nothing is
 * saved half-way.
 *
 * Silently skips keys that don't match a CustomFieldDefinition for this
 * entity type, logging a warning, rather than throwing (a typo in a custom
 * field key shouldn't block saving the core record).
 */
export async function resolveCustomFieldValuesByKey(
  db: PrismaClient,
  entityType: CrmEntityType,
  values: Record<string, unknown>
): Promise<ResolvedCustomFieldValue[]> {
  const keys = Object.keys(values);
  if (keys.length === 0) return [];

  const definitions = await db.customFieldDefinition.findMany({
    where: { appliesToEntity: entityType, fieldKey: { in: keys } },
  });
  const definitionByKey = new Map(definitions.map((d) => [d.fieldKey, d]));

  const resolved: ResolvedCustomFieldValue[] = [];
  for (const key of keys) {
    const definition = definitionByKey.get(key);
    if (!definition) {
      console.warn(
        `[customFields] No CustomFieldDefinition for fieldKey "${key}" on ${entityType} — value ignored.`
      );
      continue;
    }
    resolved.push({
      fieldDefinitionId: definition.id,
      data: toCustomFieldColumns(definition.type, values[key], definition.label),
    });
  }
  return resolved;
}

/** Persists values returned by resolveCustomFieldValuesByKey for one record. */
export async function writeCustomFieldValues(
  db: PrismaClient,
  entityType: CrmEntityType,
  entityId: string,
  resolved: ResolvedCustomFieldValue[]
): Promise<void> {
  for (const { fieldDefinitionId, data } of resolved) {
    await db.customFieldValue.upsert({
      where: {
        fieldDefinitionId_entityType_entityId: { fieldDefinitionId, entityType, entityId },
      },
      create: { fieldDefinitionId, entityType, entityId, ...data },
      update: data,
    });
  }
}
