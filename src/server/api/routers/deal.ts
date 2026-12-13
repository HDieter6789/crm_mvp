import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { createTRPCRouter, crmProcedure } from "../trpc";
import { assertEntityValid, customFieldsInputSchema } from "../entityValidation";
import { closedAtForStage, runDealStageSideEffects } from "@/server/deals/stageTransition";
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

    const deal = await ctx.db.deal.create({
      data: { ...core, closedAt: closedAtForStage(core.stage) },
    });
    await writeCustomFieldValues(ctx.db, "DEAL", deal.id, resolvedCustomFields);

    // Created directly as won/lost (stage select in "Neuer Deal"): same close
    // handling as a stage change via update (#106).
    await runDealStageSideEffects(ctx.db, { before: null, after: deal, source: "deal.create" });

    return deal;
  }),

  /**
   * Updates a deal. When `stage` changes, this:
   *  1. Re-runs ValidationRules against the merged state — stored row +
   *     persisted custom field values, overlaid with the request (e.g. "Deal
   *     > 50000 requires decision maker"; a kanban move sending only
   *     {id, stage} still sees the stored decisionMaker).
   *  2. Sets closedAt (now for CLOSED_WON/CLOSED_LOST, null for an open
   *     stage) and runs the stage side effects — STATUS_CHANGED workflows,
   *     ERP export on a win, re-win idempotency — via
   *     runDealStageSideEffects (src/server/deals/stageTransition.ts), which
   *     deal.create shares.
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
          closedAt: closedAtForStage(core.stage),
        },
      });

      await writeCustomFieldValues(ctx.db, "DEAL", after.id, resolvedCustomFields);

      if (core.stage) {
        await runDealStageSideEffects(ctx.db, { before, after, source: "deal.update" });
      }

      return after;
    }),
});
