import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { TRPCError } from "@trpc/server";
import { adminProcedure, createTRPCRouter, protectedProcedure } from "../trpc";
import {
  assertSafeWebhookUrl,
  WebhookUrlError,
} from "@/server/workflow-engine/webhookUrl";

const conditionSchema = z.object({
  field: z.string().min(1),
  operator: z.enum(["equals", "notEquals", "greaterThan", "lessThan", "contains"]),
  value: z.union([z.string(), z.number(), z.boolean()]),
});

const actionSchema = z.object({
  type: z.string().min(1),
  config: z.record(z.string(), z.unknown()).default({}),
});

/**
 * Rejects sendWebhook actions whose URL targets an internal/private address
 * (SSRF, #22). The engine re-checks at runtime after DNS resolution.
 */
async function validateWebhookActions(actions: z.infer<typeof actionSchema>[]) {
  for (const [index, action] of actions.entries()) {
    if (action.type !== "sendWebhook") continue;
    const url = action.config.url;
    // No URL is allowed: the executor then only logs a warning.
    if (url === undefined || url === null || url === "") continue;
    const label = `Aktion ${index + 1} (sendWebhook)`;
    if (typeof url !== "string") {
      throw new TRPCError({ code: "BAD_REQUEST", message: `${label}: url muss ein String sein.` });
    }
    try {
      await assertSafeWebhookUrl(url);
    } catch (err) {
      if (err instanceof WebhookUrlError) {
        throw new TRPCError({ code: "BAD_REQUEST", message: `${label}: ${err.message}` });
      }
      throw err;
    }
  }
}

export const workflowRouter = createTRPCRouter({
  list: protectedProcedure.query(({ ctx }) =>
    ctx.db.workflowDefinition.findMany({ orderBy: { createdAt: "desc" } })
  ),

  /**
   * Creates a WorkflowDefinition. Note: this is a structured form matching
   * the schema (trigger + condition list + action list), NOT a visual
   * drag-and-drop builder — that is explicitly out of scope for this step
   * (see README "Noch nicht umgesetzt").
   *
   * Workflow mutations are ADMIN-only: actions run with server privileges
   * (e.g. outbound webhooks).
   */
  create: adminProcedure
    .input(
      z.object({
        name: z.string().min(1),
        triggerEntity: z.enum(["COMPANY", "PERSON", "DEAL"]),
        triggerEvent: z.string().min(1),
        conditions: z.array(conditionSchema),
        actions: z.array(actionSchema),
        isActive: z.boolean().default(true),
      })
    )
    .mutation(async ({ ctx, input }) => {
      await validateWebhookActions(input.actions);
      return ctx.db.workflowDefinition.create({
        data: {
          name: input.name,
          triggerEntity: input.triggerEntity,
          triggerEvent: input.triggerEvent,
          conditions: input.conditions as unknown as Prisma.InputJsonValue,
          actions: input.actions as unknown as Prisma.InputJsonValue,
          isActive: input.isActive,
          createdById: ctx.session.userId,
        },
      });
    }),

  toggleActive: adminProcedure
    .input(z.object({ id: z.string(), isActive: z.boolean() }))
    .mutation(({ ctx, input }) =>
      ctx.db.workflowDefinition.update({
        where: { id: input.id },
        data: { isActive: input.isActive },
      })
    ),
});
