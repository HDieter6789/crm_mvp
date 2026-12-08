import type { PrismaClient } from "@prisma/client";
import { evaluateConditions, type Condition } from "@/lib/conditions";
import { actionRegistry, type WorkflowActionType } from "./actionRegistry";
import { describeError } from "@/server/describeError";
import type { ActionExecutor, RunWorkflowsParams, WorkflowAction } from "./types";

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
 * Workflows are side effects of the triggering mutation, so this never
 * throws: every action runs in its own try/catch, and a failing action (or
 * a broken workflow definition) is logged with workflow id + action type +
 * error and skipped — the remaining actions, the other workflows and the
 * caller's mutation carry on.
 *
 * `params.before` is accepted (and passed through, unused by the two
 * built-in operators so far) so callers/future conditions can implement
 * "changed to X" semantics, e.g. a `changedTo` operator that compares
 * `before.stage !== after.stage && after.stage === value`.
 */
export async function runWorkflowsForEvent(
  db: PrismaClient,
  params: RunWorkflowsParams
): Promise<{ matchedWorkflows: number; executedActions: number; failedActions: number }> {
  let matchedWorkflows = 0;
  let executedActions = 0;
  let failedActions = 0;

  let workflows: Awaited<ReturnType<typeof db.workflowDefinition.findMany>>;
  try {
    workflows = await db.workflowDefinition.findMany({
      where: {
        triggerEntity: params.entity,
        triggerEvent: params.event,
        isActive: true,
      },
    });
  } catch (err) {
    console.error(
      `[workflow-engine] Loading workflows for ${params.entity}/${params.event} failed — none run: ${describeError(err)}`
    );
    return { matchedWorkflows, executedActions, failedActions };
  }

  for (const workflow of workflows) {
    let actions: WorkflowAction[];
    try {
      const conditions = (workflow.conditions ?? []) as unknown as Condition[];
      if (!evaluateConditions(conditions, params.after)) continue;
      actions = Array.isArray(workflow.actions)
        ? (workflow.actions as unknown as WorkflowAction[])
        : [];
    } catch (err) {
      console.error(
        `[workflow-engine] Workflow ${workflow.id}: evaluating conditions failed — skipped: ${describeError(err)}`
      );
      continue;
    }

    matchedWorkflows += 1;

    for (const action of actions) {
      const type = typeof action?.type === "string" ? action.type : String(action?.type);
      const executor: ActionExecutor | undefined = Object.hasOwn(actionRegistry, type)
        ? actionRegistry[type as WorkflowActionType]
        : undefined;
      if (!executor) {
        console.warn(
          `[workflow-engine] Workflow ${workflow.id} references unknown action type "${type}" — skipping.`
        );
        continue;
      }
      try {
        await executor(action.config ?? {}, {
          db,
          workflowId: workflow.id,
          entity: params.entity,
          entityId: params.after.id,
          after: params.after,
        });
        executedActions += 1;
      } catch (err) {
        failedActions += 1;
        console.error(
          `[workflow-engine] Workflow ${workflow.id} action "${type}" failed on ${params.entity} ${params.after.id}: ${describeError(err)}`
        );
      }
    }
  }

  return { matchedWorkflows, executedActions, failedActions };
}
