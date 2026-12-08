import type { CrmEntityType, PrismaClient } from "@prisma/client";

/**
 * Loads the persisted custom field values of one record, keyed by
 * `fieldKey` — the read counterpart of resolveCustomFieldValuesByKey
 * (./upsertByKey.ts). Only definitions attached to the built-in
 * `entityType` (appliesToEntity) are considered. The value is taken from the
 * column matching the definition's type; an empty column yields `null`.
 *
 * Used by deal.update so validation sees already-stored custom fields (e.g.
 * "decisionMaker") even when the request only changes the stage.
 */
export async function loadCustomFieldValuesByKey(
  db: PrismaClient,
  entityType: CrmEntityType,
  entityId: string
): Promise<Record<string, unknown>> {
  const rows = await db.customFieldValue.findMany({
    where: { entityType, entityId, fieldDefinition: { appliesToEntity: entityType } },
    include: { fieldDefinition: true },
  });

  const values: Record<string, unknown> = {};
  for (const row of rows) {
    const { fieldKey, type } = row.fieldDefinition;
    switch (type) {
      case "TEXT":
      case "RELATION":
      case "FORMULA":
        values[fieldKey] = row.valueText;
        break;
      case "NUMBER":
        values[fieldKey] = row.valueNumber;
        break;
      case "DATE":
        values[fieldKey] = row.valueDate;
        break;
      case "BOOLEAN":
        values[fieldKey] = row.valueBoolean;
        break;
    }
  }
  return values;
}
