import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { createTRPCRouter, crmProcedure } from "../trpc";
import { assertEntityValid, customFieldsInputSchema } from "../entityValidation";
import { runWorkflowsForEvent } from "@/server/workflow-engine/engine";
import { exportDealToErp } from "@/server/erp/exportDeal";
import { hasBeenClosedWon } from "@/server/deals/closedWon";
import { describeError } from "@/server/describeError";
import {
  resolveCustomFieldValuesByKey,
  writeCustomFieldValues,
} from "@/server/customFields/upsertByKey";
import { loadCustomFieldValuesByKey } from "@/server/customFields/loadByKey";
import { clearable, definedOnly } from "../clearable";
import { getEntityTimeline } from "@/server/timeline/entityTimeline";
import { DEAL_AMOUNT_MAX } from "@/lib/dealAmount";

const dealStageSchema = z.enum([
  "LEAD",
  "QUALIFIED",
  "PROPOSAL",
  "NEGOTIATION",
  "CLOSED_WON",
  "CLOSED_LOST",
]);

const dealFields = z.object({
  title: z.string().min(1),
  // Upper bound so SUM(amount) can't overflow float8 (#89); message from the
  // German error map: "Betrag: muss ≤ 1.000.000.000.000 sein".
  amount: z.number().nonnegative().max(DEAL_AMOUNT_MAX),
  stage: dealStageSchema,
  // Optional relations: undefined = unchanged, "" / null = clear (see clearable).
  companyId: z.string().nullish(),
  personId: z.string().nullish(),
  /**
   * Optional custom field values submitted alongside the core deal, keyed
   * by fieldKey, e.g. `{ decisionMaker: "Jane Doe" }`. Validated together
   * with the core fields (see ValidationRule example: "Deal > 50000
   * requires decisionMaker filled") and persisted via
   * writeCustomFieldValues after the deal is saved (values are type-checked
   * before anything is written).
   */
  customFields: customFieldsInputSchema,
});

const dealInput = dealFields.extend({ stage: dealStageSchema.default("LEAD") });

// No default for `stage` here: zod 4 applies defaults even inside
// .partial(), which would move every deal updated without `stage` to LEAD.
const dealUpdateInput = dealFields.partial().extend({ id: z.string() });

export const dealRouter = createTRPCRouter({
  list: crmProcedure.query(({ ctx }) =>
    ctx.db.deal.findMany({
      include: { company: true, person: true },
      orderBy: { createdAt: "desc" },
    })
  ),

  /** Deals grouped by stage, shaped for the kanban board. */
  kanbanBoard: crmProcedure.query(async ({ ctx }) => {
    const deals = await ctx.db.deal.findMany({
      include: { company: true, person: true },
      orderBy: { updatedAt: "desc" },
    });
    const stages = [
      "LEAD",
      "QUALIFIED",
      "PROPOSAL",
      "NEGOTIATION",
      "CLOSED_WON",
      "CLOSED_LOST",
    ] as const;
    return stages.map((stage) => ({
      stage,
      deals: deals.filter((d) => d.stage === stage),
    }));
  }),

  getById: crmProcedure.input(z.string()).query(async ({ ctx, input }) => {
    const deal = await ctx.db.deal.findUnique({
      where: { id: input },
      include: { company: true, person: true },
    });
    if (!deal) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Deal nicht gefunden." });
    }
    return deal;
  }),

  /** Events, tasks and calls linked to the deal, newest first (see getEntityTimeline). */
  getTimeline: crmProcedure
    .input(z.string())
    .query(({ ctx, input }) => getEntityTimeline(ctx.db, "DEAL", input)),

  create: crmProcedure.input(dealInput).mutation(async ({ ctx, input }) => {
    const { customFields, ...rest } = input;
    const core = {
      ...rest,
      companyId: clearable(rest.companyId),
      personId: clearable(rest.personId),
    };
    const resolvedCustomFields = await resolveCustomFieldValuesByKey(ctx.db, "DEAL", customFields ?? {});
    await assertEntityValid(ctx.db, "DEAL", definedOnly(core), customFields);

    const deal = await ctx.db.deal.create({ data: core });
    await writeCustomFieldValues(ctx.db, "DEAL", deal.id, resolvedCustomFields);

    return deal;
  }),

  /**
   * Updates a deal. When `stage` changes, this:
   *  1. Re-runs ValidationRules against the merged state — stored row +
   *     persisted custom field values, overlaid with the request (e.g. "Deal
   *     > 50000 requires decision maker"; a kanban move sending only
   *     {id, stage} still sees the stored decisionMaker).
   *  2. Fires `runWorkflowsForEvent` with event "STATUS_CHANGED" so active
   *     WorkflowDefinitions can react (see src/server/workflow-engine).
   *  3. If the new stage is CLOSED_WON, triggers the ERP dual-write log
   *     (src/server/erp/exportDeal.ts).
   * A deal that was won before and re-enters CLOSED_WON (won → NEGOTIATION
   * → won) is not a new win: step 2 is skipped so the win workflows
   * (onboarding project, kickoff task, webhook) don't run twice, and step 3
   * only retries a FAILED export.
   */
  update: crmProcedure
    .input(dealUpdateInput)
    .mutation(async ({ ctx, input }) => {
      const { customFields, ...rest } = input;
      const core = {
        ...rest,
        companyId: clearable(rest.companyId),
        personId: clearable(rest.personId),
      };
      const before = await ctx.db.deal.findUniqueOrThrow({
        where: { id: input.id },
      });

      const resolvedCustomFields = await resolveCustomFieldValuesByKey(ctx.db, "DEAL", customFields ?? {});
      const persistedCustomFields = await loadCustomFieldValuesByKey(ctx.db, "DEAL", input.id);

      const merged = { ...before, ...definedOnly(core) };
      await assertEntityValid(ctx.db, "DEAL", merged, customFields, persistedCustomFields);

      const after = await ctx.db.deal.update({
        where: { id: input.id },
        data: {
          title: core.title,
          amount: core.amount,
          stage: core.stage,
          companyId: core.companyId,
          personId: core.personId,
          closedAt:
            core.stage === "CLOSED_WON" || core.stage === "CLOSED_LOST"
              ? new Date()
              : core.stage
                ? null
                : undefined,
        },
      });

      await writeCustomFieldValues(ctx.db, "DEAL", after.id, resolvedCustomFields);

      // The deal is persisted at this point, so workflows and the ERP export
      // are side effects that must not fail the mutation or each other. Both
      // functions log their own errors and never throw (ERP failures land in
      // ErpExportLog as FAILED); the try/catch here only guards that contract.
      if (core.stage && core.stage !== before.stage) {
        let wonBefore = false;
        if (after.stage === "CLOSED_WON") {
          try {
            wonBefore = await hasBeenClosedWon(ctx.db, after.id);
          } catch (err) {
            console.error(`[deal.update] Win check for deal ${after.id} failed: ${describeError(err)}`);
          }
        }

        if (wonBefore) {
          console.info(
            `[deal.update] Deal ${after.id} re-entered CLOSED_WON — workflows skipped (already won before).`
          );
        } else {
          try {
            await runWorkflowsForEvent(ctx.db, {
              entity: "DEAL",
              event: "STATUS_CHANGED",
              before: before as unknown as Record<string, unknown>,
              after: after as unknown as Record<string, unknown> & { id: string },
            });
          } catch (err) {
            console.error(`[deal.update] Workflows for deal ${after.id} failed: ${describeError(err)}`);
          }
        }

        if (after.stage === "CLOSED_WON") {
          try {
            await exportDealToErp(ctx.db, after);
          } catch (err) {
            console.error(`[deal.update] ERP export for deal ${after.id} failed: ${describeError(err)}`);
          }
        }
      }

      return after;
    }),
});
