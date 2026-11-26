import type { ActionExecutor } from "./types";
import { createRecord } from "./actions/createRecord";
import { assignTask } from "./actions/assignTask";
import { sendWebhook } from "./actions/sendWebhook";

/**
 * Small, extensible map of action-type -> executor. Add a new workflow
 * action by writing an `ActionExecutor` in ./actions and registering it
 * here — no changes needed to the engine itself.
 */
export const actionRegistry: Record<string, ActionExecutor> = {
  createRecord,
  assignTask,
  sendWebhook,
};
