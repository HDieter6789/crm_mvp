import type { Condition } from "@/lib/conditions";
import type { PrismaClient, CrmEntityType } from "@prisma/client";

export type { Condition };

export interface WorkflowAction {
  type: string;
  config: Record<string, unknown>;
}

export interface ActionExecutionContext {
  db: PrismaClient;
  /** Id of the workflow whose action runs — for log lines (never log `after`). */
  workflowId?: string;
  entity: CrmEntityType;
  entityId: string;
  after: Record<string, unknown>;
}

export type ActionExecutor = (
  config: Record<string, unknown>,
  ctx: ActionExecutionContext
) => Promise<void>;

export interface RunWorkflowsParams {
  entity: CrmEntityType;
  /** e.g. "STATUS_CHANGED" */
  event: string;
  before?: Record<string, unknown>;
  after: Record<string, unknown> & { id: string };
}
