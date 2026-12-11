"use client";

import { useState } from "react";
import { trpc } from "@/lib/trpc/client";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Plus } from "lucide-react";
import { TaskDue } from "@/components/tasks/TaskDue";
import type { CrmEntityType } from "@prisma/client";

/**
 * Tasks of a Person, Company or Deal: create + mark as done. Person tasks
 * are linked via `personId` (as before), Company/Deal tasks via the
 * polymorphic relatedEntityType/relatedEntityId pair.
 */
export function TasksList({
  entityType,
  entityId,
}: {
  entityType: CrmEntityType;
  entityId: string;
}) {
  const utils = trpc.useUtils();
  const tasks = trpc.task.listForEntity.useQuery({ entityType, entityId });
  const [title, setTitle] = useState("");

  const refresh = () =>
    Promise.all([
      utils.task.listForEntity.invalidate({ entityType, entityId }),
      utils.task.list.invalidate(),
      entityType === "PERSON"
        ? utils.person.getTimeline.invalidate(entityId)
        : entityType === "COMPANY"
          ? utils.company.getTimeline.invalidate(entityId)
          : utils.deal.getTimeline.invalidate(entityId),
    ]);

  const create = trpc.task.create.useMutation({
    onSuccess: async () => {
      setTitle("");
      await refresh();
    },
  });
  const toggle = trpc.task.toggleDone.useMutation({ onSuccess: refresh });

  const openTasks = (tasks.data ?? []).filter((t) => !t.done);
  const doneTasks = (tasks.data ?? []).filter((t) => t.done);

  return (
    <div className="space-y-3">
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!title.trim()) return;
          create.mutate(
            entityType === "PERSON"
              ? { title, personId: entityId }
              : { title, relatedEntityType: entityType, relatedEntityId: entityId }
          );
        }}
      >
        <Input
          placeholder="Neue Aufgabe…"
          aria-label="Neue Aufgabe"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
        <Button
          type="submit"
          size="icon"
          aria-label="Aufgabe hinzufügen"
          disabled={create.isPending}
        >
          <Plus className="size-4" />
        </Button>
      </form>

      {tasks.isLoading ? (
        <div className="space-y-2">
          <Skeleton className="h-4 w-3/4" />
          <Skeleton className="h-4 w-1/2" />
        </div>
      ) : openTasks.length === 0 ? (
        <p className="text-sm text-muted-foreground">Keine offenen Aufgaben.</p>
      ) : (
        <ul className="space-y-1.5">
          {openTasks.map((task) => (
            <li key={task.id} className="flex items-start gap-2 text-sm">
              <Checkbox
                className="mt-0.5"
                checked={task.done}
                aria-label={`„${task.title}“ erledigt`}
                onCheckedChange={(checked) =>
                  toggle.mutate({ id: task.id, done: Boolean(checked) })
                }
              />
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                <span className="min-w-0 break-words">{task.title}</span>
                <TaskDue task={task} />
              </div>
            </li>
          ))}
        </ul>
      )}

      {doneTasks.length > 0 && (
        <details className="text-sm text-muted-foreground">
          <summary className="cursor-pointer">{doneTasks.length} erledigt</summary>
          <ul className="mt-2 space-y-1.5">
            {doneTasks.map((task) => (
              <li key={task.id} className="flex items-center gap-2 line-through">
                <Checkbox
                  checked={task.done}
                  aria-label={`„${task.title}“ erledigt`}
                  onCheckedChange={(checked) =>
                    toggle.mutate({ id: task.id, done: Boolean(checked) })
                  }
                />
                <span className="min-w-0 break-words">{task.title}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
