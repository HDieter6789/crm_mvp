import { z } from "zod";
import { createTRPCRouter, protectedProcedure, publicProcedure } from "../trpc";

export const sequenceRouter = createTRPCRouter({
  list: publicProcedure.query(({ ctx }) =>
    ctx.db.sequence.findMany({
      include: { steps: { orderBy: { dayOffset: "asc" } }, enrollments: true },
      orderBy: { createdAt: "desc" },
    })
  ),

  create: protectedProcedure
    .input(
      z.object({
        name: z.string().min(1),
        steps: z.array(
          z.object({
            dayOffset: z.number().int().min(0),
            channel: z.enum(["EMAIL", "LINKEDIN", "SMS", "CALL"]),
            content: z.string().min(1),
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

  enroll: protectedProcedure
    .input(z.object({ sequenceId: z.string(), personId: z.string() }))
    .mutation(({ ctx, input }) =>
      ctx.db.sequenceEnrollment.create({
        data: { sequenceId: input.sequenceId, personId: input.personId },
      })
    ),
});
