import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { createTRPCRouter, crmProcedure } from "../trpc";
import { evaluateConditions, type Condition } from "@/lib/conditions";

const entityTypeSchema = z.enum(["COMPANY", "PERSON", "DEAL"]);

export const smartViewRouter = createTRPCRouter({
  list: crmProcedure.query(({ ctx }) =>
    ctx.db.smartView.findMany({ orderBy: { createdAt: "desc" } })
  ),

  create: crmProcedure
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
      // The Power Dialer calls people; DEAL/COMPANY views cannot feed it.
      .refine((v) => !v.isPowerDialerList || v.entityType === "PERSON", {
        path: ["isPowerDialerList"],
        message: "ist nur für Smart Views auf Personen möglich",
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
   * Runs a SmartView's filterConfig against its entityType and returns the
   * matches in `people`, `deals` or `companies` (the other two are empty).
   * Unknown id → NOT_FOUND (P2025 via crmProcedure).
   *
   * Like before for people, rows are filtered in JS with the same
   * evaluateConditions as workflows/validation rules, so all three entity
   * types support exactly the same fields and operators.
   * TODO: translate conditions into a Prisma `where` once views get large.
   */
  getResults: crmProcedure.input(z.string()).query(async ({ ctx, input }) => {
    const view = await ctx.db.smartView.findUniqueOrThrow({ where: { id: input } });
    const conditions = (
      (view.filterConfig as { conditions?: Condition[] }).conditions ?? []
    ) as Condition[];
    const matches = <T>(rows: T[]) =>
      rows.filter((row) =>
        evaluateConditions(conditions, row as unknown as Record<string, unknown>)
      );

    const people =
      view.entityType === "PERSON"
        ? matches(await ctx.db.person.findMany({ include: { company: true } }))
        : [];
    const deals =
      view.entityType === "DEAL"
        ? matches(
            await ctx.db.deal.findMany({
              include: { company: true, person: true },
              orderBy: { createdAt: "desc" },
            })
          )
        : [];
    const companies =
      view.entityType === "COMPANY"
        ? matches(await ctx.db.company.findMany({ orderBy: { name: "asc" } }))
        : [];

    return { view, people, deals, companies };
  }),
});
