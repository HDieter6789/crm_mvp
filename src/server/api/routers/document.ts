import { z } from "zod";
import { createTRPCRouter, protectedProcedure, publicProcedure } from "../trpc";

const entityTypeSchema = z.enum(["COMPANY", "PERSON", "DEAL"]);

/**
 * Document metadata only — `externalUrl` is expected to already point at a
 * file in S3/SharePoint/etc. The actual upload flow (presigned URLs /
 * Microsoft Graph API) is NOT implemented here.
 * TODO(next step): add a real upload endpoint, e.g. app/api/uploads/route.ts
 * that mints a presigned S3 PUT URL (needs AWS_* env vars + @aws-sdk/client-s3,
 * or a SharePoint/Graph API equivalent) — this router only persists the
 * resulting link.
 */
export const documentRouter = createTRPCRouter({
  listForEntity: publicProcedure
    .input(z.object({ entityType: entityTypeSchema, entityId: z.string() }))
    .query(({ ctx, input }) =>
      ctx.db.document.findMany({
        where: { entityType: input.entityType, entityId: input.entityId },
        orderBy: { createdAt: "desc" },
      })
    ),

  create: protectedProcedure
    .input(
      z.object({
        filename: z.string().min(1),
        externalUrl: z.string().url(),
        entityType: entityTypeSchema,
        entityId: z.string(),
      })
    )
    .mutation(({ ctx, input }) =>
      ctx.db.document.create({
        data: { ...input, uploadedById: ctx.session.userId },
      })
    ),
});
