import { z } from "zod";
import { WORKFLOW_ACTION_TYPES, type WorkflowActionType } from "./actionRegistry";
import { CREATE_RECORD_MODELS } from "./actions/createRecord";

/**
 * Config contract per action type, mirroring what the executors in
 * src/server/workflow-engine/actions read. Keyed by WorkflowActionType, so
 * registering a new action without a schema fails type-checking. Unknown
 * keys are tolerated (and stored as sent); only the known ones are checked.
 */
export const actionConfigSchemas: Record<WorkflowActionType, z.ZodType> = {
  // Both optional: the executor falls back to "Follow-up erforderlich" and
  // an unassigned task (seed + UI default rely on that).
  assignTask: z.looseObject({
    title: z.string().trim().min(1, "darf nicht leer sein").optional(),
    assignedToId: z.string().min(1, "darf nicht leer sein").optional(),
  }),
  createRecord: z.looseObject({
    model: z.enum(CREATE_RECORD_MODELS, {
      error: (issue) =>
        issue.input === undefined
          ? "ist erforderlich"
          : `„${String(issue.input)}“ wird nicht unterstützt (erlaubt: ${CREATE_RECORD_MODELS.join(", ")})`,
    }),
  }),
  // No URL is allowed (the executor then only logs a warning); a given URL
  // is checked against SSRF targets in validateWebhookActions.
  sendWebhook: z.looseObject({ url: z.string().nullish() }),
};

export const actionSchema = z
  .object({
    // Derived from the actionRegistry (#27): unknown types used to be stored
    // and then silently skipped at runtime.
    type: z.enum(WORKFLOW_ACTION_TYPES, {
      error: (issue) =>
        issue.input === undefined
          ? "ist erforderlich"
          : `unbekannter Aktionstyp „${String(issue.input)}“ (erlaubt: ${WORKFLOW_ACTION_TYPES.join(", ")})`,
    }),
    config: z.record(z.string(), z.unknown()).default({}),
  })
  .superRefine((action, ctx) => {
    if (!Object.hasOwn(actionConfigSchemas, action.type)) return;
    const result = actionConfigSchemas[action.type].safeParse(action.config);
    if (result.success) return;
    for (const issue of result.error.issues) {
      ctx.addIssue({ code: "custom", message: issue.message, path: ["config", ...issue.path] });
    }
  });
