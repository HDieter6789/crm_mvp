const MAX_ERROR_LENGTH = 300;

/**
 * One-line, bounded error description for logs. Prisma errors embed a code
 * frame (and sometimes the call's arguments) in `message`, so only the last
 * line is kept — it carries the actual cause, e.g. "Foreign key constraint
 * violated on the constraint: `Task_assignedToId_fkey`".
 */
export function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err).slice(0, MAX_ERROR_LENGTH);
  const code = (err as { code?: unknown }).code;
  const lines = err.message.split("\n").map((l) => l.trim()).filter(Boolean);
  const message = lines[lines.length - 1] ?? "";
  const prefix = typeof code === "string" ? `${err.name} ${code}` : err.name;
  return `${prefix}: ${message}`.slice(0, MAX_ERROR_LENGTH);
}
