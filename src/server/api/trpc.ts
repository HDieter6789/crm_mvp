import { initTRPC, TRPCError } from "@trpc/server";
import superjson from "superjson";
import { z, ZodError } from "zod";
import { db } from "@/server/db";
import { getSession } from "@/server/auth/session";
import { mapPrismaError } from "./prismaErrors";
import { CustomFieldValueError } from "@/server/customFields/values";
import { germanZodErrorMap } from "@/lib/zodGerman";
import { canManageConfig, CONFIG_FORBIDDEN_MESSAGE } from "@/lib/permissions";

// German default messages for every input schema (#25).
z.config({ customError: germanZodErrorMap });

/**
 * Per-request context: the Prisma client plus the (possibly null) logged-in
 * user, derived from the session cookie. Used by both the fetch adapter
 * (real HTTP requests from the browser) and the server-side caller used by
 * React Server Components (see src/lib/trpc/server.ts).
 */
export async function createTRPCContext() {
  const session = await getSession();
  return {
    db,
    session,
  };
}

export type TRPCContext = Awaited<ReturnType<typeof createTRPCContext>>;

/**
 * Input-validation errors additionally carry `data.zodError`: the flattened
 * error plus every issue with its full path (nested fields such as
 * `steps.0.dayOffset` are lost in `fieldErrors`). The client turns this into
 * a readable message via `formatTrpcError` (src/lib/formatTrpcError.ts).
 */
const t = initTRPC.context<TRPCContext>().create({
  transformer: superjson,
  errorFormatter({ shape, error }) {
    const zodError =
      error.cause instanceof ZodError
        ? {
            ...z.flattenError(error.cause),
            issues: error.cause.issues.map((issue) => ({
              path: issue.path.map((p) => (typeof p === "number" ? p : String(p))),
              message: issue.message,
            })),
          }
        : null;
    return { ...shape, data: { ...shape.data, zodError } };
  },
});

export const createTRPCRouter = t.router;
export const publicProcedure = t.procedure;

/** Requires a logged-in user; exposes `ctx.session` as non-null. */
export const protectedProcedure = t.procedure.use(({ ctx, next }) => {
  if (!ctx.session) {
    throw new TRPCError({ code: "UNAUTHORIZED" });
  }
  return next({
    ctx: {
      ...ctx,
      session: ctx.session,
    },
  });
});

/**
 * Like `protectedProcedure`, but maps Prisma client errors to tRPC codes
 * (P2002 → CONFLICT, P2025 → NOT_FOUND, P2003 → NOT_FOUND/BAD_REQUEST, see
 * ./prismaErrors.ts) instead of letting them surface as HTTP 500, and a
 * custom field value that doesn't fit its field type (CustomFieldValueError,
 * #28) to BAD_REQUEST. Errors a resolver already turned into a TRPCError keep
 * their code and message; everything else passes through unchanged. Used by
 * all CRM routers.
 */
export const crmProcedure = protectedProcedure.use(async ({ next }) => {
  const result = await next();
  if (!result.ok && result.error.code === "INTERNAL_SERVER_ERROR") {
    const cause = result.error.cause;
    if (cause instanceof CustomFieldValueError) {
      throw new TRPCError({ code: "BAD_REQUEST", message: cause.message, cause });
    }
    const mapped = mapPrismaError(cause);
    if (mapped) throw mapped;
  }
  return result;
});

/** Like `crmProcedure`, but additionally requires role ADMIN. */
export const adminProcedure = crmProcedure.use(({ ctx, next }) => {
  if (ctx.session.role !== "ADMIN") {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Nur Administratoren dürfen diese Aktion ausführen.",
    });
  }
  return next();
});

/**
 * Configuration mutations (data model, validation rules, workflows,
 * integrations, #57). Which roles may configure is defined in one place:
 * `CONFIG_ROLES` in src/lib/permissions.ts (currently ADMIN only).
 */
export const configProcedure = crmProcedure.use(({ ctx, next }) => {
  if (!canManageConfig(ctx.session.role)) {
    throw new TRPCError({ code: "FORBIDDEN", message: CONFIG_FORBIDDEN_MESSAGE });
  }
  return next();
});
