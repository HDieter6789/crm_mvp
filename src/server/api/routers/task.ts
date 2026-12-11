import { z } from "zod";
import type { CrmEntityType } from "@prisma/client";
import { createTRPCRouter, crmProcedure } from "../trpc";
import { sortTasks, taskListWhere, TASK_FILTERS } from "@/lib/tasks";

const entityTypeSchema = z.enum(["COMPANY", "PERSON", "DEAL"]);

/** Upper bound of the overview /tasks (#78). */
const TASK_LIST_LIMIT = 500;

export type TaskRelated = { type: CrmEntityType; id: string; name: string };

export const taskRouter = createTRPCRouter({
  /**
   * Task overview (#78). Like every CRM read, open to all roles; "mine" =
   * assigned to the logged-in user. Each task carries its resolved target
   * (person/company/deal with display name); tasks whose target no longer
   * exists are skipped, as in dashboard.stats (#77).
   */
  list: crmProcedure
    .input(
      z.object({
        filter: z.enum(TASK_FILTERS),
        includeDone: z.boolean().optional(),
      })
    )
    .query(async ({ ctx, input }) => {
      const tasks = await ctx.db.task.findMany({
        where: taskListWhere(input.filter, {
          userId: ctx.session.userId,
          includeDone: input.includeDone,
        }),
        orderBy: [
          { done: "asc" },
          { dueDate: { sort: "asc", nulls: "last" } },
          { createdAt: "asc" },
        ],
        take: TASK_LIST_LIMIT,
        include: { assignedTo: { select: { id: true, name: true } } },
      });

      const target = (t: (typeof tasks)[number]) =>
        t.relatedEntityType && t.relatedEntityId
          ? { type: t.relatedEntityType, id: t.relatedEntityId }
          : t.personId
            ? { type: "PERSON" as const, id: t.personId }
            : null;
      const idsOf = (type: CrmEntityType) => [
        ...new Set(tasks.map(target).filter((r) => r?.type === type).map((r) => r!.id)),
      ];
      const [people, companies, deals] = await Promise.all([
        ctx.db.person.findMany({
          where: { id: { in: idsOf("PERSON") } },
          select: { id: true, firstName: true, lastName: true },
        }),
        ctx.db.company.findMany({
          where: { id: { in: idsOf("COMPANY") } },
          select: { id: true, name: true },
        }),
        ctx.db.deal.findMany({
          where: { id: { in: idsOf("DEAL") } },
          select: { id: true, title: true },
        }),
      ]);
      const names = new Map<string, string>([
        ...people.map((p) => [`PERSON:${p.id}`, `${p.firstName} ${p.lastName}`] as const),
        ...companies.map((c) => [`COMPANY:${c.id}`, c.name] as const),
        ...deals.map((d) => [`DEAL:${d.id}`, d.title] as const),
      ]);

      const result = [];
      for (const task of tasks) {
        const ref = target(task);
        let related: TaskRelated | null = null;
        if (ref) {
          const name = names.get(`${ref.type}:${ref.id}`);
          if (name === undefined) continue; // orphaned (#77)
          related = { ...ref, name };
        }
        result.push({
          id: task.id,
          title: task.title,
          dueDate: task.dueDate,
          done: task.done,
          createdAt: task.createdAt,
          assignedTo: task.assignedTo,
          related,
        });
      }
      return sortTasks(result);
    }),

  listForEntity: crmProcedure
    .input(z.object({ entityType: entityTypeSchema, entityId: z.string() }))
    .query(({ ctx, input }) =>
      ctx.db.task.findMany({
        where: {
          OR: [
            { relatedEntityType: input.entityType, relatedEntityId: input.entityId },
            ...(input.entityType === "PERSON" ? [{ personId: input.entityId }] : []),
          ],
        },
        orderBy: [{ done: "asc" }, { dueDate: "asc" }],
      })
    ),

  create: crmProcedure
    .input(
      z.object({
        title: z.string().min(1),
        dueDate: z.date().optional(),
        assignedToId: z.string().optional(),
        relatedEntityType: entityTypeSchema.optional(),
        relatedEntityId: z.string().optional(),
        personId: z.string().optional(),
      })
    )
    .mutation(({ ctx, input }) => ctx.db.task.create({ data: input })),

  toggleDone: crmProcedure
    .input(z.object({ id: z.string(), done: z.boolean() }))
    .mutation(({ ctx, input }) =>
      ctx.db.task.update({ where: { id: input.id }, data: { done: input.done } })
    ),
});
