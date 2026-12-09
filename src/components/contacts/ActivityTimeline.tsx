"use client";

import { useMemo, useState } from "react";
import { trpc } from "@/lib/trpc/client";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import type { CrmEntityType } from "@prisma/client";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Eye, Mail, Phone, StickyNote, DollarSign, FileCheck2, CheckSquare } from "lucide-react";

const FILTERS = [
  { value: "ALL", label: "Alle" },
  { value: "PAGE_VIEW", label: "Seitenaufrufe" },
  { value: "EMAIL", label: "E-Mails" },
  { value: "CALL", label: "Anrufe" },
  { value: "NOTE", label: "Notizen" },
  { value: "DEAL_UPDATE", label: "Deal-Updates" },
  { value: "FORM_SUBMIT", label: "Formulare" },
  { value: "TASK", label: "Aufgaben" },
] as const;

function iconFor(type: string) {
  switch (type) {
    case "PAGE_VIEW":
      return Eye;
    case "EMAIL":
      return Mail;
    case "CALL":
      return Phone;
    case "NOTE":
      return StickyNote;
    case "DEAL_UPDATE":
      return DollarSign;
    case "FORM_SUBMIT":
      return FileCheck2;
    case "TASK":
      return CheckSquare;
    default:
      return StickyNote;
  }
}

type TimelineEntry = {
  id: string;
  kind: "ACTIVITY" | "CALL" | "TASK";
  type: string;
  createdAt: string | Date;
  payload: unknown;
};

function TimelineItemContent({ entry }: { entry: TimelineEntry }) {
  if (entry.kind === "CALL") {
    const call = entry.payload as {
      direction: string;
      durationSeconds: number;
      summary: string | null;
      voicemailLeft: boolean;
    };
    return (
      <div>
        <p className="text-sm font-medium">
          {call.direction === "OUTBOUND" ? "Ausgehender" : "Eingehender"} Anruf
          {call.voicemailLeft ? " (Voicemail hinterlassen)" : ""}
        </p>
        <p className="text-xs text-muted-foreground">
          Dauer: {call.durationSeconds}s
          {call.summary ? ` · ${call.summary}` : ""}
        </p>
      </div>
    );
  }

  if (entry.kind === "TASK") {
    const task = entry.payload as { title: string; done: boolean };
    return (
      <div>
        <p className="text-sm font-medium">
          Aufgabe: {task.title} {task.done ? "(erledigt)" : ""}
        </p>
      </div>
    );
  }

  // ACTIVITY
  const payload = entry.payload as Record<string, unknown>;
  switch (entry.type) {
    case "PAGE_VIEW":
      return (
        <p className="text-sm">
          Seite besucht: <span className="font-medium">{String(payload.url ?? "")}</span>
        </p>
      );
    case "EMAIL":
      return (
        <p className="text-sm">
          E-Mail: <span className="font-medium">{String(payload.subject ?? "")}</span>
        </p>
      );
    case "DEAL_UPDATE":
      return (
        <p className="text-sm">
          Deal aktualisiert: <span className="font-medium">{String(payload.summary ?? "")}</span>
        </p>
      );
    case "FORM_SUBMIT":
      return (
        <p className="text-sm">
          Formular abgeschickt: <span className="font-medium">{String(payload.formName ?? "")}</span>
        </p>
      );
    case "NOTE":
    default:
      return <p className="text-sm">{String(payload.text ?? JSON.stringify(payload))}</p>;
  }
}

/** The entity's getTimeline query; only the matching one is enabled. */
function useEntityTimeline(entityType: CrmEntityType, entityId: string) {
  const person = trpc.person.getTimeline.useQuery(entityId, { enabled: entityType === "PERSON" });
  const company = trpc.company.getTimeline.useQuery(entityId, { enabled: entityType === "COMPANY" });
  const deal = trpc.deal.getTimeline.useQuery(entityId, { enabled: entityType === "DEAL" });
  return entityType === "PERSON" ? person : entityType === "COMPANY" ? company : deal;
}

export function ActivityTimeline({
  entityType,
  entityId,
}: {
  entityType: CrmEntityType;
  entityId: string;
}) {
  const [filter, setFilter] = useState<string>("ALL");
  const timeline = useEntityTimeline(entityType, entityId);

  const filtered = useMemo(() => {
    const data = timeline.data ?? [];
    if (filter === "ALL") return data;
    if (filter === "TASK") return data.filter((e) => e.kind === "TASK");
    return data.filter((e) => e.kind === "ACTIVITY" && e.type === filter);
  }, [timeline.data, filter]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Aktivitäts-Timeline</h2>
        <Select items={FILTERS} value={filter} onValueChange={(v) => setFilter(v ?? "ALL")}>
          <SelectTrigger aria-label="Timeline filtern" className="w-44">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {FILTERS.map((f) => (
              <SelectItem key={f.value} value={f.value}>
                {f.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <Separator />

      {timeline.isLoading && (
        <div className="space-y-4">
          {[0, 1, 2].map((i) => (
            <div key={i} className="flex gap-3">
              <Skeleton className="size-7 shrink-0 rounded-full" />
              <div className="flex-1 space-y-1.5">
                <Skeleton className="h-4 w-2/3" />
                <Skeleton className="h-3 w-1/3" />
              </div>
            </div>
          ))}
        </div>
      )}

      <ol className="space-y-4">
        {filtered.map((entry) => {
          const Icon = iconFor(entry.kind === "CALL" ? "CALL" : entry.type);
          return (
            <li key={`${entry.kind}-${entry.id}`} className="flex gap-3">
              <div className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full bg-muted">
                <Icon className="size-3.5 text-muted-foreground" />
              </div>
              <div className="min-w-0 flex-1 break-words">
                <TimelineItemContent entry={entry} />
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {new Date(entry.createdAt).toLocaleString("de-DE")}
                </p>
              </div>
              <Badge variant="outline" className="h-fit shrink-0">
                {entry.kind === "CALL" ? "Anruf" : entry.kind === "TASK" ? "Aufgabe" : entry.type}
              </Badge>
            </li>
          );
        })}
      </ol>
      {!timeline.isLoading && filtered.length === 0 && (
        <p className="text-sm text-muted-foreground">Keine Einträge für diesen Filter.</p>
      )}
    </div>
  );
}
