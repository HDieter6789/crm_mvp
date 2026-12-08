import { z } from "zod";
import { createTRPCRouter, crmProcedure } from "../trpc";
import { assertValid, ValidationError } from "@/server/validation/engine";
import { TRPCError } from "@trpc/server";
import { clearable, definedOnly } from "../clearable";

const personInput = z.object({
  firstName: z.string().min(1),
  lastName: z.string().min(1),
  // Optional columns: undefined = unchanged, "" / null = clear (see clearable).
  email: z.string().email().or(z.literal("")).nullish(),
  phone: z.string().nullish(),
  jobTitle: z.string().nullish(),
  companyId: z.string().nullish(),
});

type PersonInput = Partial<z.infer<typeof personInput>>;

function toPersonData(input: PersonInput) {
  return {
    firstName: input.firstName,
    lastName: input.lastName,
    email: clearable(input.email),
    phone: clearable(input.phone),
    jobTitle: clearable(input.jobTitle),
    companyId: clearable(input.companyId),
  };
}

async function runValidation(
  db: Parameters<typeof assertValid>[0],
  state: Record<string, unknown>
) {
  try {
    await assertValid(db, "PERSON", state);
  } catch (err) {
    if (err instanceof ValidationError) {
      throw new TRPCError({ code: "BAD_REQUEST", message: err.message });
    }
    throw err;
  }
}

export const personRouter = createTRPCRouter({
  list: crmProcedure
    .input(z.object({ search: z.string().optional() }).optional())
    .query(({ ctx, input }) =>
      ctx.db.person.findMany({
        where: input?.search
          ? {
              OR: [
                { firstName: { contains: input.search, mode: "insensitive" } },
                { lastName: { contains: input.search, mode: "insensitive" } },
                { email: { contains: input.search, mode: "insensitive" } },
              ],
            }
          : undefined,
        include: { company: true },
        orderBy: { createdAt: "desc" },
        take: 200,
      })
    ),

  getById: crmProcedure.input(z.string()).query(async ({ ctx, input }) => {
    const person = await ctx.db.person.findUnique({
      where: { id: input },
      include: { company: true },
    });
    if (!person) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Kontakt nicht gefunden." });
    }
    const tasks = await ctx.db.task.findMany({
      where: {
        OR: [
          { personId: input },
          { relatedEntityType: "PERSON", relatedEntityId: input },
        ],
      },
      orderBy: [{ done: "asc" }, { dueDate: "asc" }],
    });
    return { ...person, tasks };
  }),

  /**
   * Unified, newest-first activity timeline combining ActivityEvent + Call +
   * Task for a person, normalized into one shape the UI can render
   * type-specifically. Filtering by event type is done client-side (see
   * src/components/contacts/ActivityTimeline.tsx) since the dataset per
   * contact is small.
   */
  getTimeline: crmProcedure.input(z.string()).query(async ({ ctx, input }) => {
    const [events, calls, tasks] = await Promise.all([
      ctx.db.activityEvent.findMany({
        where: { entityType: "PERSON", entityId: input },
        orderBy: { createdAt: "desc" },
      }),
      ctx.db.call.findMany({
        where: { personId: input },
        orderBy: { createdAt: "desc" },
      }),
      ctx.db.task.findMany({
        where: {
          OR: [
            { personId: input },
            { relatedEntityType: "PERSON", relatedEntityId: input },
          ],
        },
        orderBy: { createdAt: "desc" },
      }),
    ]);

    type TimelineItem = {
      id: string;
      kind: "ACTIVITY" | "CALL" | "TASK";
      type: string;
      createdAt: Date;
      payload: unknown;
    };

    const timeline: TimelineItem[] = [
      ...events.map((e) => ({
        id: e.id,
        kind: "ACTIVITY" as const,
        type: e.type,
        createdAt: e.createdAt,
        payload: e.payload,
      })),
      ...calls.map((c) => ({
        id: c.id,
        kind: "CALL" as const,
        type: "CALL",
        createdAt: c.createdAt,
        payload: c,
      })),
      ...tasks.map((t) => ({
        id: t.id,
        kind: "TASK" as const,
        type: "TASK",
        createdAt: t.createdAt,
        payload: t,
      })),
    ];

    timeline.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return timeline;
  }),

  create: crmProcedure.input(personInput).mutation(async ({ ctx, input }) => {
    const data = toPersonData(input);
    await runValidation(ctx.db, definedOnly(data));
    return ctx.db.person.create({
      data: { ...data, firstName: input.firstName, lastName: input.lastName },
    });
  }),

  update: crmProcedure
    .input(personInput.partial().extend({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const existing = await ctx.db.person.findUniqueOrThrow({
        where: { id: input.id },
      });
      const data = toPersonData(input);
      await runValidation(ctx.db, { ...existing, ...definedOnly(data) });

      return ctx.db.person.update({ where: { id: input.id }, data });
    }),
});
