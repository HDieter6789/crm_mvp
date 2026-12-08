import type { ActionExecutor } from "./types";
import { createRecord } from "./actions/createRecord";
import { assignTask } from "./actions/assignTask";
import { sendWebhook } from "./actions/sendWebhook";

/**
 * Small, extensible map of action-type -> executor. Add a new workflow
 * action by writing an `ActionExecutor` in ./actions and registering it
 * here — no changes needed to the engine itself. The workflow router derives
 * the accepted action types from this map (#27) and requires a config schema
 * per type, so a new entry fails type-checking until it has one.
 */
export const actionRegistry = {
  createRecord,
  assignTask,
  sendWebhook,
} satisfies Record<string, ActionExecutor>;

export type WorkflowActionType = keyof typeof actionRegistry;

export const WORKFLOW_ACTION_TYPES = Object.keys(actionRegistry) as [
  WorkflowActionType,
  ...WorkflowActionType[],
];
