"use client";

import { useMemo, useState } from "react";
import { trpc } from "@/lib/trpc/client";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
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

export function ActivityTimeline({ personId }: { personId: string }) {
  const [filter, setFilter] = useState<string>("ALL");
  const timeline = trpc.person.getTimeline.useQuery(personId);

  const filtered = useMemo(() => {
    const data = timeline.data ?? [];
    if (filter === "ALL") return data;
    if (filter === "TASK") return data.filter((e) => e.kind === "TASK");
    return data.filter((e) => e.kind === "ACTIVITY" && e.type === filter);
  }, [timeline.data, filter]);

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold">Aktivitäts-Timeline</h3>
        <Select value={filter} onValueChange={(v) => setFilter(v ?? "ALL")}>
          <SelectTrigger className="w-44">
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

      <ol className="space-y-4">
        {filtered.map((entry) => {
          const Icon = iconFor(entry.kind === "CALL" ? "CALL" : entry.type);
          return (
            <li key={`${entry.kind}-${entry.id}`} className="flex gap-3">
              <div className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full bg-muted">
                <Icon className="size-3.5 text-muted-foreground" />
              </div>
              <div className="flex-1">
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
        {filtered.length === 0 && (
          <p className="text-sm text-muted-foreground">Keine Einträge für diesen Filter.</p>
        )}
      </ol>
    </div>
  );
}
