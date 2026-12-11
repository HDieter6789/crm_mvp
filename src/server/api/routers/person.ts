import { z } from "zod";
import { createTRPCRouter, crmProcedure } from "../trpc";
import { TRPCError } from "@trpc/server";
import { clearable, definedOnly } from "../clearable";
import { assertEntityValid, customFieldsInputSchema } from "../entityValidation";
import { loadCustomFieldValuesByKey } from "@/server/customFields/loadByKey";
import {
  resolveCustomFieldValuesByKey,
  writeCustomFieldValues,
} from "@/server/customFields/upsertByKey";
import { getEntityTimeline } from "@/server/timeline/entityTimeline";

const personInput = z.object({
  firstName: z.string().min(1),
  lastName: z.string().min(1),
  // Optional columns: undefined = unchanged, "" / null = clear (see clearable).
  email: z.string().email().or(z.literal("")).nullish(),
  phone: z.string().nullish(),
  jobTitle: z.string().nullish(),
  companyId: z.string().nullish(),
  // Custom field values keyed by fieldKey, validated together with the core
  // columns (same mechanism as deal.ts, #29).
  customFields: customFieldsInputSchema,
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
      include: {
        company: true,
        // Deals linked via Deal.personId (#107) – only what the detail page renders.
        deals: {
          select: { id: true, title: true, amount: true, stage: true, createdAt: true },
          orderBy: { createdAt: "desc" },
        },
      },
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
   * Unified, newest-first activity timeline (ActivityEvent + Call + Task,
   * see getEntityTimeline). Filtering by event type is done client-side (see
   * src/components/contacts/ActivityTimeline.tsx) since the dataset per
   * contact is small.
   */
  getTimeline: crmProcedure
    .input(z.string())
    .query(({ ctx, input }) => getEntityTimeline(ctx.db, "PERSON", input)),

  create: crmProcedure.input(personInput).mutation(async ({ ctx, input }) => {
    const data = toPersonData(input);
    const customFields = await resolveCustomFieldValuesByKey(ctx.db, "PERSON", input.customFields ?? {});
    await assertEntityValid(ctx.db, "PERSON", definedOnly(data), input.customFields);
    const person = await ctx.db.person.create({
      data: { ...data, firstName: input.firstName, lastName: input.lastName },
    });
    await writeCustomFieldValues(ctx.db, "PERSON", person.id, customFields);
    return person;
  }),

  /**
   * Validates the merged state: stored row + persisted custom field values
   * (#29 — a rule requiring a custom field could never be satisfied before),
   * overlaid with the request.
   */
  update: crmProcedure
    .input(personInput.partial().extend({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const existing = await ctx.db.person.findUniqueOrThrow({
        where: { id: input.id },
      });
      const data = toPersonData(input);
      const customFields = await resolveCustomFieldValuesByKey(ctx.db, "PERSON", input.customFields ?? {});
      const persistedCustomFields = await loadCustomFieldValuesByKey(ctx.db, "PERSON", input.id);
      await assertEntityValid(
        ctx.db,
        "PERSON",
        { ...existing, ...definedOnly(data) },
        input.customFields,
        persistedCustomFields
      );

      const person = await ctx.db.person.update({ where: { id: input.id }, data });
      await writeCustomFieldValues(ctx.db, "PERSON", person.id, customFields);
      return person;
    }),
});
