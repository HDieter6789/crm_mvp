import { TRPCError } from "@trpc/server";

/**
 * Readable names for unique columns, used in the CONFLICT message for
 * Prisma P2002 ("Unique constraint failed on the fields: (`email`)").
 */
const UNIQUE_FIELD_LABELS: Record<string, string> = {
  email: "E-Mail",
  domain: "Domain",
  name: "Name",
};

type PrismaKnownError = Error & { code: string; meta?: Record<string, unknown> };

/**
 * Duck-typed rather than `instanceof Prisma.PrismaClientKnownRequestError`
 * so it works across bundles and with the fake errors used in unit tests.
 */
function isPrismaKnownError(err: unknown): err is PrismaKnownError {
  return (
    err instanceof Error &&
    err.name === "PrismaClientKnownRequestError" &&
    typeof (err as { code?: unknown }).code === "string"
  );
}

function uniqueTargets(meta: Record<string, unknown> | undefined): string[] {
  const target = meta?.target;
  if (Array.isArray(target)) return target.filter((t): t is string => typeof t === "string");
  // Some connectors report the constraint name, e.g. "Person_email_key".
  if (typeof target === "string") return [target];
  return [];
}

/**
 * Maps Prisma errors that are client errors to a TRPCError:
 *  - P2002 (unique constraint) → CONFLICT, e.g. "E-Mail existiert bereits."
 *  - P2025 (record not found, e.g. findUniqueOrThrow/update) → NOT_FOUND
 * Returns `null` for everything else, which callers must pass through
 * unchanged.
 */
export function mapPrismaError(err: unknown): TRPCError | null {
  if (!isPrismaKnownError(err)) return null;

  if (err.code === "P2002") {
    const targets = uniqueTargets(err.meta);
    const field = Object.keys(UNIQUE_FIELD_LABELS).find((key) =>
      targets.some((t) => t === key || t.endsWith(`_${key}_key`))
    );
    return new TRPCError({
      code: "CONFLICT",
      message: field
        ? `${UNIQUE_FIELD_LABELS[field]} existiert bereits.`
        : "Ein Datensatz mit diesen Werten existiert bereits.",
      cause: err,
    });
  }

  if (err.code === "P2025") {
    return new TRPCError({
      code: "NOT_FOUND",
      message: "Datensatz nicht gefunden.",
      cause: err,
    });
  }

  return null;
}
