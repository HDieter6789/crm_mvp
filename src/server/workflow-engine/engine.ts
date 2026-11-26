import type { PrismaClient } from "@prisma/client";
import { evaluateConditions, type Condition } from "@/lib/conditions";
import { actionRegistry } from "./actionRegistry";
import type { RunWorkflowsParams, WorkflowAction } from "./types";

// Re-exported so callers (and the standalone verification script) can
// import both the pure condition logic and the DB-backed dispatcher from a
// single module, as requested in the brief.
export { evaluateConditions };
export type { Condition };

/**
 * Loads active WorkflowDefinitions matching `params.entity` + `params.event`,
 * evaluates each one's conditions against `params.after`, and for every
 * match, runs its actions in order through the action registry.
 *
 * `params.before` is accepted (and passed through, unused by the two
 * built-in operators so far) so callers/future conditions can implement
 * "changed to X" semantics, e.g. a `changedTo` operator that compares
 * `before.stage !== after.stage && after.stage === value`.
 */
export async function runWorkflowsForEvent(
  db: PrismaClient,
  params: RunWorkflowsParams
): Promise<{ matchedWorkflows: number; executedActions: number }> {
  const workflows = await db.workflowDefinition.findMany({
    where: {
      triggerEntity: params.entity,
      triggerEvent: params.event,
      isActive: true,
    },
  });

  let matchedWorkflows = 0;
  let executedActions = 0;

  for (const workflow of workflows) {
    const conditions = (workflow.conditions ?? []) as unknown as Condition[];
    const matches = evaluateConditions(conditions, params.after);
    if (!matches) continue;

    matchedWorkflows += 1;
    const actions = (workflow.actions ?? []) as unknown as WorkflowAction[];

    for (const action of actions) {
      const executor = actionRegistry[action.type];
      if (!executor) {
        console.warn(
          `[workflow-engine] Workflow "${workflow.name}" references unknown action type "${action.type}" — skipping.`
        );
        continue;
      }
      await executor(action.config ?? {}, {
        db,
        entity: params.entity,
        entityId: params.after.id,
        after: params.after,
      });
      executedActions += 1;
    }
  }

  return { matchedWorkflows, executedActions };
}
