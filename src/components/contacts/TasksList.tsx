"use client";

import { useState } from "react";
import { trpc } from "@/lib/trpc/client";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Plus } from "lucide-react";

export function TasksList({ personId }: { personId: string }) {
  const utils = trpc.useUtils();
  const tasks = trpc.task.listForEntity.useQuery({ entityType: "PERSON", entityId: personId });
  const [title, setTitle] = useState("");

  const create = trpc.task.create.useMutation({
    onSuccess: async () => {
      setTitle("");
      await utils.task.listForEntity.invalidate({ entityType: "PERSON", entityId: personId });
    },
  });
  const toggle = trpc.task.toggleDone.useMutation({
    onSuccess: () =>
      utils.task.listForEntity.invalidate({ entityType: "PERSON", entityId: personId }),
  });

  const openTasks = (tasks.data ?? []).filter((t) => !t.done);
  const doneTasks = (tasks.data ?? []).filter((t) => t.done);

  return (
    <div className="space-y-3">
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!title.trim()) return;
          create.mutate({ title, personId });
        }}
      >
        <Input
          placeholder="Neue Aufgabe…"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
        <Button type="submit" size="icon" disabled={create.isPending}>
          <Plus className="size-4" />
        </Button>
      </form>

      <ul className="space-y-1.5">
        {openTasks.map((task) => (
          <li key={task.id} className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={task.done}
              onCheckedChange={(checked) =>
                toggle.mutate({ id: task.id, done: Boolean(checked) })
              }
            />
            <span>{task.title}</span>
          </li>
        ))}
        {openTasks.length === 0 && (
          <p className="text-sm text-muted-foreground">Keine offenen Aufgaben.</p>
        )}
      </ul>

      {doneTasks.length > 0 && (
        <details className="text-sm text-muted-foreground">
          <summary className="cursor-pointer">{doneTasks.length} erledigt</summary>
          <ul className="mt-2 space-y-1.5">
            {doneTasks.map((task) => (
              <li key={task.id} className="flex items-center gap-2 line-through">
                <Checkbox
                  checked={task.done}
                  onCheckedChange={(checked) =>
                    toggle.mutate({ id: task.id, done: Boolean(checked) })
                  }
                />
                <span>{task.title}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
