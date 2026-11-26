import type { ActionExecutor } from "../types";

/**
 * Creates a Task linked (polymorphically) to the entity that triggered the
 * workflow, e.g. "Kickoff-Call mit Kunde planen" when a Deal closes won.
 */
export const assignTask: ActionExecutor = async (config, ctx) => {
  const title =
    typeof config.title === "string" ? config.title : "Follow-up erforderlich";
  const assignedToId =
    typeof config.assignedToId === "string" ? config.assignedToId : undefined;

  await ctx.db.task.create({
    data: {
      title,
      assignedToId,
      relatedEntityType: ctx.entity,
      relatedEntityId: ctx.entityId,
      // If the triggering entity is a Person, also populate the convenience
      // `personId` relation used by the contact detail view's task list.
      personId: ctx.entity === "PERSON" ? ctx.entityId : undefined,
    },
  });
};
