// Typed values for smart-view/workflow conditions (#26). The forms only have
// a free text input; a value is stored as a number only if the field is a
// numeric column of the chosen entity. Every other field (jobTitle, phone,
// custom fields …) keeps the text as typed, so `jobTitle equals "4711"`
// stays a string and can match.

export type ConditionEntity = "PERSON" | "COMPANY" | "DEAL";

/** Numeric columns per entity (see prisma/schema.prisma). */
const NUMERIC_FIELDS: Record<ConditionEntity, readonly string[]> = {
  PERSON: ["leadScore"],
  DEAL: ["amount"],
  COMPANY: [],
};

export function isNumericField(entity: ConditionEntity, field: string): boolean {
  return NUMERIC_FIELDS[entity].includes(field.trim());
}

/** Parses "1.5" / "1,5" / " 42 "; returns null for anything else. */
export function parseNumber(raw: string): number | null {
  const text = raw.trim().replace(",", ".");
  if (text === "") return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

export function parseConditionValue(entity: ConditionEntity, field: string, raw: string): string | number {
  if (!isNumericField(entity, field)) return raw;
  return parseNumber(raw) ?? raw;
}
