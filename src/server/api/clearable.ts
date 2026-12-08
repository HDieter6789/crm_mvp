/**
 * Update semantics for optional (nullable) columns:
 *   undefined        → undefined (field not sent: leave unchanged)
 *   null, "" or "  " → null      (clear the field)
 *   any other value  → unchanged
 * Prisma ignores `undefined` in `data`, so the result can be passed as-is.
 */
export function clearable<T>(value: T | null | undefined): T | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === "string" && value.trim() === "") return null;
  return value;
}

/** Drops keys whose value is `undefined`, e.g. before overlaying a stored row. */
export function definedOnly<T extends Record<string, unknown>>(obj: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(obj).filter(([, value]) => value !== undefined)
  ) as Partial<T>;
}
