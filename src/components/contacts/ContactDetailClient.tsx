"use client";

import { trpc } from "@/lib/trpc/client";
import { formatTrpcError } from "@/lib/formatTrpcError";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from "@/components/ui/card";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Badge } from "@/components/ui/badge";
import { CustomFieldsPanel } from "./CustomFieldsPanel";
import { TasksList } from "./TasksList";
import { ActivityTimeline } from "./ActivityTimeline";

export function ContactDetailClient({ personId }: { personId: string }) {
  const person = trpc.person.getById.useQuery(personId);

  if (person.isLoading) {
    return <p className="text-sm text-muted-foreground">Lade Kontakt…</p>;
  }
  if (person.error || !person.data) {
    return (
      <p className="text-sm text-destructive">
        Kontakt konnte nicht geladen werden: {person.error ? formatTrpcError(person.error) : null}
      </p>
    );
  }

  const p = person.data;

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[380px_1fr]">
      {/* Left pane: core fields, custom fields, open tasks */}
      <div className="space-y-4">
        <Card>
          <CardHeader>
            <CardTitle>
              {p.firstName} {p.lastName}
            </CardTitle>
            <CardDescription>{p.jobTitle ?? "Keine Position angegeben"}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            <div className="flex justify-between">
              <span className="text-muted-foreground">E-Mail</span>
              <span>{p.email ?? "—"}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">Telefon</span>
              <span>{p.phone ?? "—"}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">Firma</span>
              <span>{p.company?.name ?? "—"}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">Lead Score</span>
              <Badge variant="secondary">{p.leadScore}</Badge>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Benutzerdefinierte Felder</CardTitle>
          </CardHeader>
          <CardContent>
            <CustomFieldsPanel entityType="PERSON" entityId={p.id} />
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Offene Aufgaben</CardTitle>
          </CardHeader>
          <CardContent>
            <TasksList personId={p.id} />
          </CardContent>
        </Card>
      </div>

      {/* Right pane: chronological, filterable activity timeline */}
      <Card className="flex min-h-[70vh] flex-col">
        <CardContent className="flex-1 pt-6">
          <ScrollArea className="h-[70vh] pr-4">
            <ActivityTimeline personId={p.id} />
          </ScrollArea>
        </CardContent>
      </Card>
    </div>
  );
}
