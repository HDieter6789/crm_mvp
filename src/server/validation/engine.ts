import type { PrismaClient, CrmEntityType } from "@prisma/client";
import { evaluateConditions, type Condition } from "@/lib/conditions";

/**
 * Builds the flat entity state used for validation, keyed by column name /
 * `fieldKey`, so ValidationRule.requiresField (and conditions) can reference
 * either a core column (e.g. "amount") or a custom field (e.g.
 * "decisionMaker") by the same name.
 *
 * Precedence (later wins):
 *   1. `persistedCustomFields` — already-stored CustomFieldValue rows (see
 *      src/server/customFields/loadByKey.ts). Only passed on update; create
 *      has none, so a new record is validated purely on its request payload.
 *   2. `customFields` from the request — overrides persisted values,
 *      including explicit `null` / `""`, which clears the field (so a
 *      "requires field" rule fires again).
 *   3. `base` — the core model columns (e.g. the merged Deal row). Core
 *      columns always win: a custom field sharing a core column's name must
 *      not mask the value that is actually written (e.g. a custom "amount"
 *      bypassing the "amount > 50000" rule).
 */
export function buildEntityStateWithCustomFields(
  base: Record<string, unknown>,
  customFields?: Record<string, unknown>,
  persistedCustomFields?: Record<string, unknown>
): Record<string, unknown> {
  return { ...(persistedCustomFields ?? {}), ...(customFields ?? {}), ...base };
}

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

/**
 * Loads active ValidationRules for `entityType` and throws a ValidationError
 * for the first one that is violated.
 *
 * A rule is considered VIOLATED when:
 *   1. every condition in `ruleExpression` matches `entityState`, AND
 *   2. if `requiresField` is set, `entityState[requiresField]` is empty
 *      (undefined, null, or an empty string).
 *
 * Example matching the brief: "Deal > 50000 requires Entscheider filled" is
 * modeled as a ValidationRule with
 *   ruleExpression = [{ field: "amount", operator: "greaterThan", value: 50000 }]
 *   requiresField  = "decisionMaker"
 *   errorMessage   = "Bei einem Dealwert > 50.000€ muss der Entscheider angegeben werden."
 *
 * Call this from a tRPC mutation BEFORE writing the record, with the
 * merged (existing + incoming) field values as `entityState`.
 */
export async function assertValid(
  db: PrismaClient,
  entityType: CrmEntityType,
  entityState: Record<string, unknown>
): Promise<void> {
  const rules = await db.validationRule.findMany({
    where: { entityType, isActive: true },
  });

  for (const rule of rules) {
    const conditions = rule.ruleExpression as unknown as Condition[];
    const matches = evaluateConditions(conditions, entityState);
    if (!matches) continue;

    if (rule.requiresField) {
      const value = entityState[rule.requiresField];
      const isEmpty =
        value === undefined ||
        value === null ||
        (typeof value === "string" && value.trim() === "");
      if (isEmpty) {
        throw new ValidationError(rule.errorMessage);
      }
    } else {
      // No requiresField: the rule's conditions matching is itself the
      // violation (e.g. "stage must never be X without Y" style rules).
      throw new ValidationError(rule.errorMessage);
    }
  }
}
