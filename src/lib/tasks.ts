/**
 * Filter, sort and due-date rules of the task overview /tasks and the
 * per-entity task lists (#78). Pure functions — shared by the tRPC router
 * (src/server/api/routers/task.ts) and the UI, covered by
 * tests/unit/tasks.test.ts. Client-safe: no server imports.
 */

export const TASK_FILTERS = ["mine", "all", "overdue"] as const;
export type TaskFilter = (typeof TASK_FILTERS)[number];

export const TASK_FILTER_LABELS: Record<TaskFilter, string> = {
  mine: "Meine",
  all: "Alle",
  overdue: "Überfällig",
};

/** Default of the overview: all open tasks. */
export const DEFAULT_TASK_FILTER: TaskFilter = "all";

/** Parses ?filter= — unknown or missing values fall back to the default. */
export function parseTaskFilter(value: string | null | undefined): TaskFilter {
  return TASK_FILTERS.includes(value as TaskFilter) ? (value as TaskFilter) : DEFAULT_TASK_FILTER;
}

type DueTask = { dueDate: Date | string | null; done: boolean };

const toDate = (value: Date | string) => (value instanceof Date ? value : new Date(value));

/** Overdue = has a due date before `now` and is not done yet. */
export function isOverdue(task: DueTask, now: Date = new Date()): boolean {
  return !task.done && task.dueDate != null && toDate(task.dueDate).getTime() < now.getTime();
}

/**
 * Prisma `where` of task.list: "mine" = assigned to the logged-in user,
 * "overdue" = open with a due date in the past (done tasks are never
 * overdue, so includeDone has no effect there).
 */
export function taskListWhere(
  filter: TaskFilter,
  { userId, includeDone = false, now = new Date() }: { userId: string; includeDone?: boolean; now?: Date }
) {
  const doneWhere = includeDone ? {} : { done: false };
  switch (filter) {
    case "mine":
      return { ...doneWhere, assignedToId: userId };
    case "overdue":
      return { done: false, dueDate: { lt: now } };
    case "all":
      return doneWhere;
  }
}

/**
 * Open tasks before done ones; within each group the earliest due date
 * first (so overdue tasks lead), tasks without a due date last; ties by
 * creation time. Returns a new array.
 */
export function sortTasks<T extends DueTask & { createdAt?: Date | string }>(tasks: T[]): T[] {
  const time = (value: Date | string | null | undefined) =>
    value == null ? Number.POSITIVE_INFINITY : toDate(value).getTime();
  return [...tasks].sort(
    (a, b) =>
      Number(a.done) - Number(b.done) ||
      compareNumbers(time(a.dueDate), time(b.dueDate)) ||
      compareNumbers(time(a.createdAt), time(b.createdAt))
  );
}

function compareNumbers(a: number, b: number) {
  return a === b ? 0 : a < b ? -1 : 1;
}

const dueDateFormat = new Intl.DateTimeFormat("de-DE", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  timeZone: "Europe/Berlin",
});

/** German due date, dd.mm.yyyy (Berlin time). */
export function formatDueDate(value: Date | string): string {
  return dueDateFormat.format(toDate(value));
}
