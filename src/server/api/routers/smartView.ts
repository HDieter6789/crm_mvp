import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { createTRPCRouter, protectedProcedure, publicProcedure } from "../trpc";
import { evaluateConditions, type Condition } from "@/lib/conditions";

const entityTypeSchema = z.enum(["COMPANY", "PERSON", "DEAL"]);

export const smartViewRouter = createTRPCRouter({
  list: publicProcedure.query(({ ctx }) =>
    ctx.db.smartView.findMany({ orderBy: { createdAt: "desc" } })
  ),

  create: protectedProcedure
    .input(
      z.object({
        name: z.string().min(1),
        entityType: entityTypeSchema,
        filterConfig: z.object({
          conditions: z.array(
            z.object({
              field: z.string(),
              operator: z.enum([
                "equals",
                "notEquals",
                "greaterThan",
                "lessThan",
                "contains",
              ]),
              value: z.union([z.string(), z.number(), z.boolean()]),
            })
          ),
        }),
        isPowerDialerList: z.boolean().default(false),
      })
    )
    .mutation(({ ctx, input }) =>
      ctx.db.smartView.create({
        data: {
          name: input.name,
          entityType: input.entityType,
          filterConfig: input.filterConfig as unknown as Prisma.InputJsonValue,
          isPowerDialerList: input.isPowerDialerList,
          ownerId: ctx.session.userId,
        },
      })
    ),

  /**
   * Runs a SmartView's filterConfig against its entityType. Only Person is
   * fully supported (needed for the Power Dialer); Company/Deal smart views
   * currently return the unfiltered list as a simple fallback.
   */
  getResults: publicProcedure.input(z.string()).query(async ({ ctx, input }) => {
    const view = await ctx.db.smartView.findUniqueOrThrow({ where: { id: input } });
    const conditions = (
      (view.filterConfig as { conditions?: Condition[] }).conditions ?? []
    ) as Condition[];

    const people = await ctx.db.person.findMany({ include: { company: true } });

    if (view.entityType !== "PERSON") {
      return { view, people: [] as typeof people };
    }

    const filtered = people.filter((p) =>
      evaluateConditions(conditions, p as unknown as Record<string, unknown>)
    );
    return { view, people: filtered };
  }),
});
