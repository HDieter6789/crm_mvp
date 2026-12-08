import type { CustomFieldType } from "@prisma/client";

/** The typed value columns of a CustomFieldValue row. */
export interface CustomFieldColumns {
  valueText: string | null;
  valueNumber: number | null;
  valueDate: Date | null;
  valueBoolean: boolean | null;
}

/** An input value that does not fit the field's type (→ BAD_REQUEST). */
export class CustomFieldValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CustomFieldValueError";
  }
}

const EMPTY: CustomFieldColumns = {
  valueText: null,
  valueNumber: null,
  valueDate: null,
  valueBoolean: null,
};

const TRUE_STRINGS = new Set(["true", "1", "ja", "yes", "on"]);
const FALSE_STRINGS = new Set(["false", "0", "nein", "no", "off"]);

// "42", "-1.5", "42,5", "1e3" — no hex/binary, no blanks, no "Infinity".
const NUMBER_PATTERN = /^[+-]?(\d+([.,]\d*)?|[.,]\d+)(e[+-]?\d+)?$/i;

// "2026-12-24" or an ISO timestamp such as "2026-12-24T10:00:00.000Z".
const DATE_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

function quote(raw: unknown): string {
  return typeof raw === "string" ? `„${raw}“` : String(raw);
}

function toNumber(raw: unknown, label: string): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && NUMBER_PATTERN.test(raw.trim())) {
    const n = Number(raw.trim().replace(",", "."));
    if (Number.isFinite(n)) return n;
  }
  throw new CustomFieldValueError(`${label}: ${quote(raw)} ist keine gültige Zahl.`);
}

function toDate(raw: unknown, label: string): Date {
  const text = typeof raw === "string" ? raw.trim() : "";
  const match = DATE_PATTERN.exec(text);
  if (match) {
    const date = new Date(text);
    const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
    // new Date() rolls impossible days over ("2026-02-31" → 3 March); a
    // calendar day that doesn't survive a round trip is rejected instead.
    const calendarDay = new Date(Date.UTC(year, month - 1, day));
    if (
      !Number.isNaN(date.getTime()) &&
      calendarDay.getUTCFullYear() === year &&
      calendarDay.getUTCMonth() === month - 1 &&
      calendarDay.getUTCDate() === day
    ) {
      return date;
    }
  }
  throw new CustomFieldValueError(
    `${label}: ${quote(raw)} ist kein gültiges Datum (erwartet JJJJ-MM-TT).`
  );
}

function toBoolean(raw: unknown, label: string): boolean {
  if (typeof raw === "boolean") return raw;
  if (raw === 1 || raw === 0) return raw === 1;
  if (typeof raw === "string") {
    const text = raw.trim().toLowerCase();
    if (TRUE_STRINGS.has(text)) return true;
    if (FALSE_STRINGS.has(text)) return false;
  }
  throw new CustomFieldValueError(
    `${label}: ${quote(raw)} ist kein gültiger Ja/Nein-Wert (erwartet true oder false).`
  );
}

/**
 * Converts a raw input value into the CustomFieldValue column matching the
 * field type (#28). `null`/`undefined` clear the value; so does an empty
 * string for every non-text type. Values that don't fit the type throw a
 * CustomFieldValueError with a readable message prefixed by `label` —
 * previously "abc" became NaN, "false" became true and an invalid date
 * crashed Prisma (HTTP 500).
 */
export function toCustomFieldColumns(
  type: CustomFieldType,
  raw: unknown,
  label: string
): CustomFieldColumns {
  if (raw === null || raw === undefined) return { ...EMPTY };
  const blank = typeof raw === "string" && raw.trim() === "";

  switch (type) {
    case "TEXT":
    case "RELATION":
    case "FORMULA":
      if (typeof raw !== "string" && typeof raw !== "number" && typeof raw !== "boolean") {
        throw new CustomFieldValueError(`${label}: muss ein Text sein.`);
      }
      return { ...EMPTY, valueText: String(raw) };
    case "NUMBER":
      return blank ? { ...EMPTY } : { ...EMPTY, valueNumber: toNumber(raw, label) };
    case "DATE":
      return blank ? { ...EMPTY } : { ...EMPTY, valueDate: toDate(raw, label) };
    case "BOOLEAN":
      return blank ? { ...EMPTY } : { ...EMPTY, valueBoolean: toBoolean(raw, label) };
  }
}
