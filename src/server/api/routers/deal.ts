import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { createTRPCRouter, crmProcedure } from "../trpc";
import {
  assertValid,
  buildEntityStateWithCustomFields,
  ValidationError,
} from "@/server/validation/engine";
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

const dealStageSchema = z.enum([
  "LEAD",
  "QUALIFIED",
  "PROPOSAL",
  "NEGOTIATION",
  "CLOSED_WON",
  "CLOSED_LOST",
]);

const customFieldsSchema = z
  .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
  .optional();

const dealFields = z.object({
  title: z.string().min(1),
  amount: z.number().nonnegative(),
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
  customFields: customFieldsSchema,
});

const dealInput = dealFields.extend({ stage: dealStageSchema.default("LEAD") });

// No default for `stage` here: zod 4 applies defaults even inside
// .partial(), which would move every deal updated without `stage` to LEAD.
const dealUpdateInput = dealFields.partial().extend({ id: z.string() });

async function runDealValidation(
  db: Parameters<typeof assertValid>[0],
  state: Record<string, unknown>,
  customFields: Record<string, unknown> | undefined,
  persistedCustomFields?: Record<string, unknown>
) {
  try {
    await assertValid(
      db,
      "DEAL",
      buildEntityStateWithCustomFields(state, customFields, persistedCustomFields)
    );
  } catch (err) {
    if (err instanceof ValidationError) {
      throw new TRPCError({ code: "BAD_REQUEST", message: err.message });
    }
    throw err;
  }
}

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

  create: crmProcedure.input(dealInput).mutation(async ({ ctx, input }) => {
    const { customFields, ...rest } = input;
    const core = {
      ...rest,
      companyId: clearable(rest.companyId),
      personId: clearable(rest.personId),
    };
    const resolvedCustomFields = await resolveCustomFieldValuesByKey(ctx.db, "DEAL", customFields ?? {});
    await runDealValidation(ctx.db, definedOnly(core), customFields);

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
      await runDealValidation(ctx.db, merged, customFields, persistedCustomFields);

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
