import { z } from "zod";
import { createTRPCRouter, protectedProcedure, publicProcedure } from "../trpc";
import { assertValid, ValidationError } from "@/server/validation/engine";
import { TRPCError } from "@trpc/server";

const companyInput = z.object({
  name: z.string().min(1),
  domain: z.string().optional(),
  industry: z.string().optional(),
  website: z.string().optional(),
  phone: z.string().optional(),
});

export const companyRouter = createTRPCRouter({
  list: publicProcedure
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

  getById: publicProcedure.input(z.string()).query(({ ctx, input }) =>
    ctx.db.company.findUniqueOrThrow({
      where: { id: input },
      include: { people: true, deals: true },
    })
  ),

  create: protectedProcedure.input(companyInput).mutation(async ({ ctx, input }) => {
    try {
      await assertValid(ctx.db, "COMPANY", { ...input });
    } catch (err) {
      if (err instanceof ValidationError) {
        throw new TRPCError({ code: "BAD_REQUEST", message: err.message });
      }
      throw err;
    }
    return ctx.db.company.create({ data: input });
  }),

  update: protectedProcedure
    .input(companyInput.partial().extend({ id: z.string() }))
    .mutation(({ ctx, input }) => {
      const { id, ...data } = input;
      return ctx.db.company.update({ where: { id }, data });
    }),
});
