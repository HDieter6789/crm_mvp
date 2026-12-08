import { z } from "zod";
import { createTRPCRouter, crmProcedure } from "../trpc";
import { assertEntityExists } from "../entityExists";
import { isHttpUrl } from "@/lib/safeUrl";

const entityTypeSchema = z.enum(["COMPANY", "PERSON", "DEAL"]);

/**
 * Document metadata only — `externalUrl` is expected to already point at a
 * file in S3/SharePoint/etc. The actual upload flow (presigned URLs /
 * Microsoft Graph API) is NOT implemented here.
 * TODO(next step): add a real upload endpoint, e.g. app/api/uploads/route.ts
 * that mints a presigned S3 PUT URL (needs AWS_* env vars + @aws-sdk/client-s3,
 * or a SharePoint/Graph API equivalent) — this router only persists the
 * resulting link.
 *
 * Only http(s) links are stored (#32: "javascript:…" was accepted — stored
 * XSS once rendered as href); render them via safeExternalHref
 * (src/lib/safeUrl.ts). The polymorphic target must exist (no FK).
 */
export const documentRouter = createTRPCRouter({
  listForEntity: crmProcedure
    .input(z.object({ entityType: entityTypeSchema, entityId: z.string() }))
    .query(({ ctx, input }) =>
      ctx.db.document.findMany({
        where: { entityType: input.entityType, entityId: input.entityId },
        orderBy: { createdAt: "desc" },
      })
    ),

  create: crmProcedure
    .input(
      z.object({
        filename: z.string().min(1),
        externalUrl: z
          .string()
          .trim()
          .refine(isHttpUrl, "muss ein gültiger http- oder https-Link sein"),
        entityType: entityTypeSchema,
        entityId: z.string(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      await assertEntityExists(ctx.db, input.entityType, input.entityId);
      return ctx.db.document.create({
        data: { ...input, uploadedById: ctx.session.userId },
      });
    }),
});
