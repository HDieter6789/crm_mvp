import type { Deal, DealStage, PrismaClient } from "@prisma/client";
import { runWorkflowsForEvent } from "@/server/workflow-engine/engine";
import { exportDealToErp } from "@/server/erp/exportDeal";
import { hasBeenClosedWon } from "@/server/deals/closedWon";
import { describeError } from "@/server/describeError";

export function isClosedStage(stage: DealStage): boolean {
  return stage === "CLOSED_WON" || stage === "CLOSED_LOST";
}

/**
 * closedAt to write together with `stage`: now for a closing stage, null for
 * an open one, undefined (column unchanged) when the stage isn't written.
 */
export function closedAtForStage(stage: DealStage | undefined): Date | null | undefined {
  if (stage === undefined) return undefined;
  return isClosedStage(stage) ? new Date() : null;
}

/** Injectable for unit tests; production code uses the defaults. */
export type StageTransitionDeps = {
  runWorkflowsForEvent: typeof runWorkflowsForEvent;
  exportDealToErp: typeof exportDealToErp;
  hasBeenClosedWon: typeof hasBeenClosedWon;
};

const defaultDeps: StageTransitionDeps = { runWorkflowsForEvent, exportDealToErp, hasBeenClosedWon };

/**
 * Side effects of a deal reaching its stage, shared by deal.create and
 * deal.update (#106). Call after the deal (incl. closedAt from
 * closedAtForStage) is persisted:
 *  1. Fires `runWorkflowsForEvent` with event "STATUS_CHANGED" so active
 *     WorkflowDefinitions can react (see src/server/workflow-engine).
 *  2. If the stage is CLOSED_WON, triggers the ERP dual-write log
 *     (src/server/erp/exportDeal.ts).
 * A deal that was won before and re-enters CLOSED_WON (won → NEGOTIATION
 * → won) is not a new win: step 1 is skipped so the win workflows
 * (onboarding project, kickoff task, webhook) don't run twice, and step 2
 * only retries a FAILED export (#9).
 *
 * `before` is the stored row for an update and null for a create. An update
 * without a stage change does nothing. A create counts as a stage change only
 * for a closing stage: there is no CREATED trigger event, and a deal created
 * as won/lost has to behave like one moved there, whereas creating an open
 * deal never fired workflows and still doesn't.
 *
 * Never throws: the deal is persisted at this point, so workflows and the ERP
 * export must not fail the mutation or each other (#23). Both log their own
 * errors (ERP failures land in ErpExportLog as FAILED); the try/catch here
 * only guards that contract.
 */
export async function runDealStageSideEffects(
  db: PrismaClient,
  params: { before: Deal | null; after: Deal; source: string },
  deps: StageTransitionDeps = defaultDeps
): Promise<void> {
  const { before, after, source } = params;
  if (before ? before.stage === after.stage : !isClosedStage(after.stage)) return;

  let wonBefore = false;
  if (after.stage === "CLOSED_WON") {
    try {
      wonBefore = await deps.hasBeenClosedWon(db, after.id);
    } catch (err) {
      console.error(`[${source}] Win check for deal ${after.id} failed: ${describeError(err)}`);
    }
  }

  if (wonBefore) {
    console.info(
      `[${source}] Deal ${after.id} re-entered CLOSED_WON — workflows skipped (already won before).`
    );
  } else {
    try {
      await deps.runWorkflowsForEvent(db, {
        entity: "DEAL",
        event: "STATUS_CHANGED",
        before: (before ?? undefined) as unknown as Record<string, unknown> | undefined,
        after: after as unknown as Record<string, unknown> & { id: string },
      });
    } catch (err) {
      console.error(`[${source}] Workflows for deal ${after.id} failed: ${describeError(err)}`);
    }
  }

  if (after.stage === "CLOSED_WON") {
    try {
      await deps.exportDealToErp(db, after);
    } catch (err) {
      console.error(`[${source}] ERP export for deal ${after.id} failed: ${describeError(err)}`);
    }
  }
}
