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

/**
 * Readable names for the target of a foreign-key column, used in the
 * NOT_FOUND message for Prisma P2003 ("Person nicht gefunden.").
 */
const FOREIGN_KEY_LABELS: Record<string, string> = {
  personId: "Person",
  companyId: "Firma",
  dealId: "Deal",
  sequenceId: "Sequenz",
  ownerId: "Benutzer",
  assigneeId: "Benutzer",
  userId: "Benutzer",
  fieldDefinitionId: "Feld",
  customObjectId: "Objekt",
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
 * P2003 reports the violated constraint, e.g.
 * `{ modelName: "SequenceEnrollment", constraint: "SequenceEnrollment_personId_fkey" }`
 * (older engines: `field_name: "SequenceEnrollment_personId_fkey (index)"`).
 */
function foreignKeyConstraint(meta: Record<string, unknown> | undefined) {
  const raw = meta?.constraint ?? meta?.field_name;
  if (typeof raw !== "string") return null;
  const match = /^(\w+?)_(\w+)_fkey\b/.exec(raw);
  return match ? { model: match[1], column: match[2] } : null;
}

/**
 * Maps Prisma errors that are client errors to a TRPCError:
 *  - P2002 (unique constraint) → CONFLICT, e.g. "E-Mail existiert bereits."
 *  - P2025 (record not found, e.g. findUniqueOrThrow/update) → NOT_FOUND
 *  - P2003 (foreign key) → NOT_FOUND when the referenced record is missing
 *    on create/update ("Person nicht gefunden."), BAD_REQUEST when a record
 *    cannot be deleted because others still reference it. Prisma reports the
 *    model of the failing query: if it owns the FK, the target is missing.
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

  if (err.code === "P2003") {
    const fk = foreignKeyConstraint(err.meta);
    const modelName = typeof err.meta?.modelName === "string" ? err.meta.modelName : undefined;
    if (fk && modelName && fk.model !== modelName) {
      return new TRPCError({
        code: "BAD_REQUEST",
        message: "Datensatz wird noch verwendet und kann nicht gelöscht werden.",
        cause: err,
      });
    }
    const label = fk && FOREIGN_KEY_LABELS[fk.column];
    return new TRPCError({
      code: "NOT_FOUND",
      message: label ? `${label} nicht gefunden.` : "Verknüpfter Datensatz nicht gefunden.",
      cause: err,
    });
  }

  return null;
}
