import { Badge } from "@/components/ui/badge";
import { formatDueDate, isOverdue } from "@/lib/tasks";

/**
 * Due date of a task as dd.mm.yyyy plus an "überfällig" badge when it's
 * past due and still open (#78). Renders nothing without a due date.
 */
export function TaskDue({ task }: { task: { dueDate: Date | string | null; done: boolean } }) {
  if (!task.dueDate) return null;
  const overdue = isOverdue(task);
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 text-xs">
      <span className={overdue ? "font-medium text-destructive" : "text-muted-foreground"}>
        fällig {formatDueDate(task.dueDate)}
      </span>
      {overdue && <Badge variant="destructive">überfällig</Badge>}
    </span>
  );
}
