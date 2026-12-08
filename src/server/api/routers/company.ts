import { z } from "zod";
import { createTRPCRouter, crmProcedure } from "../trpc";
import { assertValid, ValidationError } from "@/server/validation/engine";
import { TRPCError } from "@trpc/server";
import { clearable, definedOnly } from "../clearable";

const companyInput = z.object({
  name: z.string().min(1),
  // Optional columns: undefined = unchanged, "" / null = clear (see clearable).
  domain: z.string().nullish(),
  industry: z.string().nullish(),
  website: z.string().nullish(),
  phone: z.string().nullish(),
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
      include: { people: true, deals: true },
    });
    if (!company) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Firma nicht gefunden." });
    }
    return company;
  }),

  create: crmProcedure.input(companyInput).mutation(async ({ ctx, input }) => {
    const data = { ...toCompanyData(input), name: input.name };
    try {
      await assertValid(ctx.db, "COMPANY", definedOnly(data));
    } catch (err) {
      if (err instanceof ValidationError) {
        throw new TRPCError({ code: "BAD_REQUEST", message: err.message });
      }
      throw err;
    }
    return ctx.db.company.create({ data });
  }),

  update: crmProcedure
    .input(companyInput.partial().extend({ id: z.string() }))
    .mutation(({ ctx, input }) => {
      return ctx.db.company.update({ where: { id: input.id }, data: toCompanyData(input) });
    }),
});
