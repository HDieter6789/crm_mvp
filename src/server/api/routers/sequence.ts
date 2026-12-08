import { z } from "zod";
import { Prisma } from "@prisma/client";
import { TRPCError } from "@trpc/server";
import { createTRPCRouter, crmProcedure } from "../trpc";

export const sequenceRouter = createTRPCRouter({
  list: crmProcedure.query(({ ctx }) =>
    ctx.db.sequence.findMany({
      include: { steps: { orderBy: { dayOffset: "asc" } }, enrollments: true },
      orderBy: { createdAt: "desc" },
    })
  ),

  create: crmProcedure
    .input(
      z.object({
        name: z.string().min(1, "darf nicht leer sein"),
        steps: z.array(
          z.object({
            dayOffset: z
              .number("muss eine Zahl sein")
              .int("muss eine ganze Zahl sein")
              .min(0, "muss ≥ 0 sein"),
            channel: z.enum(["EMAIL", "LINKEDIN", "SMS", "CALL"], "muss E-Mail, LinkedIn, SMS oder Anruf sein"),
            content: z.string().min(1, "darf nicht leer sein"),
          })
        ),
      })
    )
    .mutation(({ ctx, input }) =>
      ctx.db.sequence.create({
        data: {
          name: input.name,
          steps: { create: input.steps },
        },
        include: { steps: true },
      })
    ),

  /**
   * Enrolls a person. A second enrollment of the same person violates
   * @@unique([sequenceId, personId]) → CONFLICT; an unknown sequence/person
   * violates the FK (P2003) → NOT_FOUND via crmProcedure.
   */
  enroll: crmProcedure
    .input(z.object({ sequenceId: z.string(), personId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      try {
        return await ctx.db.sequenceEnrollment.create({
          data: { sequenceId: input.sequenceId, personId: input.personId },
        });
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
          throw new TRPCError({
            code: "CONFLICT",
            message: "Person ist in dieser Sequenz bereits eingeschrieben.",
            cause: err,
          });
        }
        throw err;
      }
    }),
});
