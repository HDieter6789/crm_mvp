"use client";

import Link from "next/link";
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
import { DetailBreadcrumb } from "@/components/detail/DetailBreadcrumb";
import { DetailSkeleton } from "@/components/detail/DetailSkeleton";
import { InfoRow } from "@/components/detail/InfoRow";
import { CustomFieldsPanel } from "./CustomFieldsPanel";
import { TasksList } from "./TasksList";
import { ActivityTimeline } from "./ActivityTimeline";

export function ContactDetailClient({ personId }: { personId: string }) {
  const person = trpc.person.getById.useQuery(personId);

  if (person.isLoading) {
    return <DetailSkeleton label="Lade Kontakt…" />;
  }
  if (person.error || !person.data) {
    return (
      <p className="text-sm text-destructive">
        Kontakt konnte nicht geladen werden: {person.error ? formatTrpcError(person.error) : null}
      </p>
    );
  }

  const p = person.data;
  const name = `${p.firstName} ${p.lastName}`;

  return (
    <div>
      <DetailBreadcrumb parents={[{ label: "Kontakte", href: "/contacts" }]} current={name} />
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[380px_1fr]">
        {/* Left pane: core fields, custom fields, open tasks */}
        <div className="min-w-0 space-y-4">
          <Card>
            <CardHeader>
              <CardTitle>
                <h1 className="text-lg font-semibold break-words">{name}</h1>
              </CardTitle>
              <CardDescription>{p.jobTitle ?? "Keine Position angegeben"}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3 text-sm">
              <InfoRow label="E-Mail">{p.email ?? "—"}</InfoRow>
              <InfoRow label="Telefon">{p.phone ?? "—"}</InfoRow>
              <InfoRow label="Firma">
                {p.company ? (
                  <Link
                    href={`/companies/${p.company.id}`}
                    className="font-medium underline-offset-4 hover:underline"
                  >
                    {p.company.name}
                  </Link>
                ) : (
                  "—"
                )}
              </InfoRow>
              <InfoRow label="Lead Score">
                <Badge variant="secondary">{p.leadScore}</Badge>
              </InfoRow>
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
              <TasksList entityType="PERSON" entityId={p.id} />
            </CardContent>
          </Card>
        </div>

        {/* Right pane: chronological, filterable activity timeline */}
        <Card className="flex min-h-[70vh] min-w-0 flex-col">
          <CardContent className="flex-1 pt-6">
            <ScrollArea className="h-[70vh] pr-4">
              <ActivityTimeline entityType="PERSON" entityId={p.id} />
            </ScrollArea>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
