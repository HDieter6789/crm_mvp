import type { ActionExecutor } from "../types";

/** Models createRecord can create; workflow.create rejects any other (#27). */
export const CREATE_RECORD_MODELS = ["OnboardingProject"] as const;

/**
 * Creates a record as a side effect of a workflow. Only `OnboardingProject`
 * is implemented for real right now (the brief's example: Deal closes won
 * -> create an onboarding project). The registry pattern (see
 * actionRegistry.ts) makes adding further models straightforward later.
 */
export const createRecord: ActionExecutor = async (config, ctx) => {
  const model = typeof config.model === "string" ? config.model : undefined;

  if (model === "OnboardingProject") {
    if (ctx.entity !== "DEAL") {
      console.warn(
        `[workflow-engine] createRecord(OnboardingProject) triggered for a non-Deal entity (${ctx.entity}) — skipping.`
      );
      return;
    }
    // One onboarding project per deal, even if the workflow fires again.
    const existing = await ctx.db.onboardingProject.findFirst({
      where: { dealId: ctx.entityId },
      select: { id: true },
    });
    if (existing) {
      console.info(
        `[workflow-engine] OnboardingProject ${existing.id} already exists for deal ${ctx.entityId} — skipping.`
      );
      return;
    }
    const dealTitle =
      typeof ctx.after.title === "string" ? ctx.after.title : ctx.entityId;
    await ctx.db.onboardingProject.create({
      data: {
        name: `Onboarding: ${dealTitle}`,
        dealId: ctx.entityId,
        status: "NOT_STARTED",
      },
    });
    return;
  }

  console.warn(
    `[workflow-engine] createRecord action configured with unsupported model "${model}" — nothing created.`
  );
};
