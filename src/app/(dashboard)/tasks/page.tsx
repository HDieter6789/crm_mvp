"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import type { CrmEntityType } from "@prisma/client";
import { trpc } from "@/lib/trpc/client";
import { Card, CardContent } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { toast } from "sonner";
import { formatTrpcError } from "@/lib/formatTrpcError";
import { TaskDue } from "@/components/tasks/TaskDue";
import {
  DEFAULT_TASK_FILTER,
  TASK_FILTERS,
  TASK_FILTER_LABELS,
  parseTaskFilter,
  type TaskFilter,
} from "@/lib/tasks";

const RELATED_HREF: Record<CrmEntityType, string> = {
  PERSON: "/contacts",
  COMPANY: "/companies",
  DEAL: "/deals",
};

const RELATED_LABEL: Record<CrmEntityType, string> = {
  PERSON: "Person",
  COMPANY: "Firma",
  DEAL: "Deal",
};

const EMPTY_TEXT: Record<TaskFilter, string> = {
  mine: "Dir sind keine offenen Aufgaben zugewiesen.",
  all: "Keine offenen Aufgaben.",
  overdue: "Keine überfälligen Aufgaben.",
};

export default function TasksPage() {
  // Filter and "erledigte anzeigen" live in the URL (?filter=, ?done=1) so
  // a view can be bookmarked and survives a reload.
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const filter = parseTaskFilter(searchParams.get("filter"));
  const includeDone = searchParams.get("done") === "1" && filter !== "overdue";

  const utils = trpc.useUtils();
  const tasks = trpc.task.list.useQuery({ filter, includeDone });
  const toggle = trpc.task.toggleDone.useMutation({
    onSuccess: () =>
      Promise.all([utils.task.list.invalidate(), utils.task.listForEntity.invalidate()]),
    onError: (err) => toast.error(formatTrpcError(err)),
  });

  function navigate(next: { filter?: TaskFilter; done?: boolean }) {
    const params = new URLSearchParams();
    const f = next.filter ?? filter;
    if (f !== DEFAULT_TASK_FILTER) params.set("filter", f);
    if (next.done ?? includeDone) params.set("done", "1");
    const query = params.toString();
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Aufgaben</h1>
        <p className="text-sm text-muted-foreground">
          Offene Aufgaben über alle Personen, Firmen und Deals – überfällige und
          früh fällige zuerst.
        </p>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs
          value={filter}
          onValueChange={(value) => {
            if (TASK_FILTERS.includes(value as TaskFilter)) navigate({ filter: value as TaskFilter });
          }}
        >
          <TabsList aria-label="Aufgaben filtern">
            {TASK_FILTERS.map((f) => (
              <TabsTrigger key={f} value={f}>
                {TASK_FILTER_LABELS[f]}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <div className="flex items-center gap-2">
          <Switch
            id="tasks-include-done"
            aria-label="Erledigte anzeigen"
            checked={includeDone}
            disabled={filter === "overdue"}
            onCheckedChange={(checked) => navigate({ done: checked })}
          />
          <Label htmlFor="tasks-include-done">Erledigte anzeigen</Label>
        </div>
      </div>

      <Card>
        <CardContent>
          {tasks.isLoading ? (
            <div className="space-y-2">
              <Skeleton className="h-4 w-3/4" />
              <Skeleton className="h-4 w-1/2" />
            </div>
          ) : tasks.error ? (
            <p className="text-sm text-destructive">{formatTrpcError(tasks.error)}</p>
          ) : (tasks.data ?? []).length === 0 ? (
            <p className="text-sm text-muted-foreground">{EMPTY_TEXT[filter]}</p>
          ) : (
            <ul className="divide-y" aria-label="Aufgaben">
              {(tasks.data ?? []).map((task) => (
                <li key={task.id} className="flex items-start gap-3 py-2.5 text-sm first:pt-0 last:pb-0">
                  <Checkbox
                    className="mt-0.5"
                    checked={task.done}
                    aria-label={`„${task.title}“ erledigt`}
                    disabled={toggle.isPending && toggle.variables?.id === task.id}
                    onCheckedChange={(checked) =>
                      toggle.mutate({ id: task.id, done: Boolean(checked) })
                    }
                  />
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <span
                        className={
                          task.done
                            ? "min-w-0 break-words text-muted-foreground line-through"
                            : "min-w-0 break-words font-medium"
                        }
                      >
                        {task.title}
                      </span>
                      <TaskDue task={task} />
                    </div>
                    <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                      {task.related && (
                        <span className="min-w-0 break-words">
                          {RELATED_LABEL[task.related.type]}:{" "}
                          <Link
                            href={`${RELATED_HREF[task.related.type]}/${task.related.id}`}
                            className="text-foreground hover:underline"
                          >
                            {task.related.name}
                          </Link>
                        </span>
                      )}
                      {task.assignedTo && (
                        <span className="min-w-0 break-words">Zuständig: {task.assignedTo.name}</span>
                      )}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
