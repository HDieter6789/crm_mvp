// Turns a tRPC client error into a readable German toast text (#25).
// Input-validation errors carry `data.zodError.issues` (see errorFormatter
// in src/server/api/trpc.ts); their `message` is only the raw JSON-encoded
// Zod issue array, which must never be shown to users.

export interface ZodIssueSummary {
  path: (string | number)[];
  message: string;
}

export interface TrpcErrorLike {
  message: string;
  data?: {
    zodError?: {
      issues?: ZodIssueSummary[];
      formErrors?: string[];
      fieldErrors?: Record<string, string[] | undefined>;
    } | null;
  } | null;
}

/** Display names for input keys. `""` hides a pure wrapper segment. */
const FIELD_LABELS: Record<string, string> = {
  name: "Name",
  title: "Titel",
  amount: "Betrag",
  stage: "Phase",
  firstName: "Vorname",
  lastName: "Nachname",
  email: "E-Mail",
  phone: "Telefon",
  jobTitle: "Position",
  companyId: "Firma",
  personId: "Person",
  dealId: "Deal",
  domain: "Domain",
  industry: "Branche",
  website: "Website",
  steps: "Schritt",
  dayOffset: "Tag",
  channel: "Kanal",
  content: "Inhalt",
  fieldKey: "Feld-Key",
  label: "Label",
  type: "Typ",
  appliesToEntity: "Gilt für",
  entityType: "Entität",
  isPowerDialerList: "Power-Dialer-Liste",
  filterConfig: "",
  conditions: "Bedingung",
  actions: "Aktion",
  field: "Feld",
  operator: "Operator",
  value: "Wert",
  config: "Konfiguration",
  model: "Modell",
  assignedToId: "Zuständig",
  triggerEntity: "Trigger-Entität",
  triggerEvent: "Trigger-Event",
  description: "Beschreibung",
  errorMessage: "Fehlermeldung",
  requiresField: "Pflichtfeld",
  filename: "Dateiname",
  externalUrl: "URL",
  url: "URL",
  dueDate: "Fällig am",
};

/** ["steps", 0, "dayOffset"] → "Schritt 1 – Tag" */
export function labelForPath(path: (string | number)[]): string {
  const parts: string[] = [];
  for (const segment of path) {
    if (typeof segment === "number") {
      // Array index: "Schritt" + 0 → "Schritt 1".
      if (parts.length > 0) parts[parts.length - 1] += ` ${segment + 1}`;
      else parts.push(`Eintrag ${segment + 1}`);
      continue;
    }
    const label = FIELD_LABELS[segment] ?? segment;
    if (label) parts.push(label);
  }
  return parts.join(" – ");
}

export function formatZodIssue(issue: ZodIssueSummary): string {
  const label = labelForPath(issue.path);
  const key = issue.path[issue.path.length - 1];
  // Schema messages that already name the field ("fieldKey muss …").
  if (!label || (typeof key === "string" && issue.message.startsWith(key))) {
    return issue.message;
  }
  return `${label}: ${issue.message}`;
}

/** Fallback: a JSON-encoded issue array in `message` (older servers). */
function issuesFromMessage(message: string): ZodIssueSummary[] | null {
  if (!message.trimStart().startsWith("[")) return null;
  try {
    const parsed: unknown = JSON.parse(message);
    if (!Array.isArray(parsed)) return null;
    const issues = parsed.filter(
      (i): i is ZodIssueSummary =>
        typeof i === "object" && i !== null && typeof i.message === "string" && Array.isArray(i.path)
    );
    return issues.length > 0 ? issues : null;
  } catch {
    return null;
  }
}

export function formatTrpcError(err: TrpcErrorLike): string {
  const zod = err.data?.zodError;
  const issues = zod?.issues?.length ? zod.issues : issuesFromMessage(err.message);
  if (issues) {
    return [...new Set(issues.map(formatZodIssue))].join("; ");
  }
  if (zod?.formErrors?.length) return zod.formErrors.join("; ");
  return err.message || "Unbekannter Fehler.";
}
