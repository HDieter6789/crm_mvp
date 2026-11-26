// Shared, pure condition-evaluation logic used by both the workflow engine
// (src/server/workflow-engine/engine.ts) and the validation engine
// (src/server/validation/engine.ts). Kept dependency-free and side-effect
// free so it can be unit-tested/exercised without a database (see
// scripts/verify-workflow-engine.ts).

export type ConditionOperator =
  | "equals"
  | "notEquals"
  | "greaterThan"
  | "lessThan"
  | "contains";

export interface Condition {
  field: string;
  operator: ConditionOperator;
  value: unknown;
}

/**
 * Evaluates a single condition against a flat entity-state record.
 * `entityState` is expected to be a plain object such as a Prisma model
 * shape, e.g. `{ stage: "CLOSED_WON", amount: 75000 }`.
 */
export function evaluateCondition(
  condition: Condition,
  entityState: Record<string, unknown>
): boolean {
  const actual = entityState[condition.field];
  const expected = condition.value;

  switch (condition.operator) {
    case "equals":
      return actual === expected;
    case "notEquals":
      return actual !== expected;
    case "greaterThan":
      return (
        typeof actual === "number" &&
        typeof expected === "number" &&
        actual > expected
      );
    case "lessThan":
      return (
        typeof actual === "number" &&
        typeof expected === "number" &&
        actual < expected
      );
    case "contains":
      if (typeof actual === "string" && typeof expected === "string") {
        return actual.toLowerCase().includes(expected.toLowerCase());
      }
      if (Array.isArray(actual)) {
        return actual.includes(expected);
      }
      return false;
    default:
      return false;
  }
}

/**
 * Evaluates a list of conditions against an entity state. All conditions
 * must pass (logical AND) for the overall result to be `true`. An empty
 * condition list is treated as "always true" (unconditional workflow/rule).
 */
export function evaluateConditions(
  conditions: Condition[],
  entityState: Record<string, unknown>
): boolean {
  return conditions.every((condition) =>
    evaluateCondition(condition, entityState)
  );
}
