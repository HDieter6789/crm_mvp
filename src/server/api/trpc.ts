import { initTRPC, TRPCError } from "@trpc/server";
import superjson from "superjson";
import { ZodError } from "zod";
import { db } from "@/server/db";
import { getSession } from "@/server/auth/session";
import { mapPrismaError } from "./prismaErrors";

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

const t = initTRPC.context<TRPCContext>().create({
  transformer: superjson,
  errorFormatter({ shape, error }) {
    return {
      ...shape,
      data: {
        ...shape.data,
        zodError:
          error.cause instanceof ZodError ? error.cause.flatten() : null,
      },
    };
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
 * ./prismaErrors.ts) instead of letting them surface as HTTP 500. Errors a
 * resolver already turned into a TRPCError keep their code and message;
 * everything else passes through unchanged. Used by all CRM routers.
 */
export const crmProcedure = protectedProcedure.use(async ({ next }) => {
  const result = await next();
  if (!result.ok && result.error.code === "INTERNAL_SERVER_ERROR") {
    const mapped = mapPrismaError(result.error.cause);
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
