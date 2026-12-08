import { z } from "zod";
import type { CrmEntityType } from "@prisma/client";
import { TRPCError } from "@trpc/server";
import {
  assertValid,
  buildEntityStateWithCustomFields,
  ValidationError,
} from "@/server/validation/engine";

/**
 * Optional custom field values submitted alongside a core record, keyed by
 * fieldKey, e.g. `{ decisionMaker: "Jane Doe" }`. Validated together with
 * the core fields and persisted via writeCustomFieldValues after the record
 * is saved (see src/server/customFields/upsertByKey.ts).
 */
export const customFieldsInputSchema = z
  .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
  .optional();

/**
 * Runs the active ValidationRules for `entityType` against the core columns
 * plus custom field values (request overrides persisted, see
 * buildEntityStateWithCustomFields), so a rule's `requiresField` may name a
 * custom field (#16 for deals, #29 for persons/companies). A violated rule
 * becomes BAD_REQUEST with the rule's errorMessage.
 */
export async function assertEntityValid(
  db: Parameters<typeof assertValid>[0],
  entityType: CrmEntityType,
  state: Record<string, unknown>,
  customFields?: Record<string, unknown>,
  persistedCustomFields?: Record<string, unknown>
) {
  try {
    await assertValid(
      db,
      entityType,
      buildEntityStateWithCustomFields(state, customFields, persistedCustomFields)
    );
  } catch (err) {
    if (err instanceof ValidationError) {
      throw new TRPCError({ code: "BAD_REQUEST", message: err.message });
    }
    throw err;
  }
}
