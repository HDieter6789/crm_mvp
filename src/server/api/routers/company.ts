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

const companyInput = z.object({
  name: z.string().min(1),
  // Optional columns: undefined = unchanged, "" / null = clear (see clearable).
  domain: z.string().nullish(),
  industry: z.string().nullish(),
  website: z.string().nullish(),
  phone: z.string().nullish(),
  // Custom field values keyed by fieldKey (same mechanism as deal.ts, #29).
  customFields: customFieldsInputSchema,
});

function toCompanyData(input: Partial<z.infer<typeof companyInput>>) {
  return {
    name: input.name,
    domain: clearable(input.domain),
    industry: clearable(input.industry),
    website: clearable(input.website),
    phone: clearable(input.phone),
  };
}

export const companyRouter = createTRPCRouter({
  list: crmProcedure
    .input(z.object({ search: z.string().optional() }).optional())
    .query(({ ctx, input }) =>
      ctx.db.company.findMany({
        where: input?.search
          ? { name: { contains: input.search, mode: "insensitive" } }
          : undefined,
        orderBy: { createdAt: "desc" },
        take: 200,
      })
    ),

  getById: crmProcedure.input(z.string()).query(async ({ ctx, input }) => {
    const company = await ctx.db.company.findUnique({
      where: { id: input },
      include: {
        people: { orderBy: [{ lastName: "asc" }, { firstName: "asc" }] },
        deals: { orderBy: { updatedAt: "desc" } },
      },
    });
    if (!company) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Firma nicht gefunden." });
    }
    return company;
  }),

  /** Events + tasks linked to the company, newest first (see getEntityTimeline). */
  getTimeline: crmProcedure
    .input(z.string())
    .query(({ ctx, input }) => getEntityTimeline(ctx.db, "COMPANY", input)),

  create: crmProcedure.input(companyInput).mutation(async ({ ctx, input }) => {
    const data = { ...toCompanyData(input), name: input.name };
    const customFields = await resolveCustomFieldValuesByKey(ctx.db, "COMPANY", input.customFields ?? {});
    await assertEntityValid(ctx.db, "COMPANY", definedOnly(data), input.customFields);
    const company = await ctx.db.company.create({ data });
    await writeCustomFieldValues(ctx.db, "COMPANY", company.id, customFields);
    return company;
  }),

  /**
   * Validates the merged state (stored row + persisted custom field values,
   * overlaid with the request) — update used to skip ValidationRules
   * entirely (#29).
   */
  update: crmProcedure
    .input(companyInput.partial().extend({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const existing = await ctx.db.company.findUniqueOrThrow({
        where: { id: input.id },
      });
      const data = toCompanyData(input);
      const customFields = await resolveCustomFieldValuesByKey(ctx.db, "COMPANY", input.customFields ?? {});
      const persistedCustomFields = await loadCustomFieldValuesByKey(ctx.db, "COMPANY", input.id);
      await assertEntityValid(
        ctx.db,
        "COMPANY",
        { ...existing, ...definedOnly(data) },
        input.customFields,
        persistedCustomFields
      );

      const company = await ctx.db.company.update({ where: { id: input.id }, data });
      await writeCustomFieldValues(ctx.db, "COMPANY", company.id, customFields);
      return company;
    }),
});
