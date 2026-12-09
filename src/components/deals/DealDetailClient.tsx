"use client";

import Link from "next/link";
import { trpc } from "@/lib/trpc/client";
import { formatTrpcError } from "@/lib/formatTrpcError";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Label } from "@/components/ui/label";
import { DetailBreadcrumb } from "@/components/detail/DetailBreadcrumb";
import { DetailSkeleton } from "@/components/detail/DetailSkeleton";
import { InfoRow } from "@/components/detail/InfoRow";
import { CustomFieldsPanel } from "@/components/contacts/CustomFieldsPanel";
import { TasksList } from "@/components/contacts/TasksList";
import { ActivityTimeline } from "@/components/contacts/ActivityTimeline";
import { StageSelect } from "./StageSelect";
import { formatCurrency } from "./stages";

const linkClass = "font-medium underline-offset-4 hover:underline";

export function DealDetailClient({ dealId }: { dealId: string }) {
  const deal = trpc.deal.getById.useQuery(dealId);

  if (deal.isLoading) {
    return <DetailSkeleton label="Lade Deal…" />;
  }
  if (deal.error || !deal.data) {
    return (
      <p className="text-sm text-destructive">
        Deal konnte nicht geladen werden: {deal.error ? formatTrpcError(deal.error) : null}
      </p>
    );
  }

  const d = deal.data;

  return (
    <div>
      <DetailBreadcrumb parents={[{ label: "Deals", href: "/deals" }]} current={d.title} />
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[380px_1fr]">
        {/* Left pane: core data with stage switch, custom fields, tasks */}
        <div className="min-w-0 space-y-4">
          <Card>
            <CardHeader>
              <CardTitle>
                <h1 className="text-lg font-semibold break-words">{d.title}</h1>
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3 text-sm">
              <div className="space-y-1.5">
                <Label htmlFor="deal-detail-stage" className="font-normal text-muted-foreground">
                  Stage
                </Label>
                <StageSelect
                  id="deal-detail-stage"
                  dealId={d.id}
                  stage={d.stage}
                  className="h-8 text-sm"
                />
              </div>
              <InfoRow label="Betrag">{formatCurrency(d.amount)}</InfoRow>
              <InfoRow label="Firma">
                {d.company ? (
                  <Link href={`/companies/${d.company.id}`} className={linkClass}>
                    {d.company.name}
                  </Link>
                ) : (
                  "—"
                )}
              </InfoRow>
              <InfoRow label="Person">
                {d.person ? (
                  <Link href={`/contacts/${d.person.id}`} className={linkClass}>
                    {d.person.firstName} {d.person.lastName}
                  </Link>
                ) : (
                  "—"
                )}
              </InfoRow>
              <InfoRow label="Abgeschlossen am">
                {d.closedAt ? new Date(d.closedAt).toLocaleDateString("de-DE") : "—"}
              </InfoRow>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Benutzerdefinierte Felder</CardTitle>
            </CardHeader>
            <CardContent>
              <CustomFieldsPanel entityType="DEAL" entityId={d.id} />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Offene Aufgaben</CardTitle>
            </CardHeader>
            <CardContent>
              <TasksList entityType="DEAL" entityId={d.id} />
            </CardContent>
          </Card>
        </div>

        {/* Right pane: chronological, filterable activity timeline */}
        <Card className="flex min-h-[70vh] min-w-0 flex-col">
          <CardContent className="flex-1 pt-6">
            <ScrollArea className="h-[70vh] pr-4">
              <ActivityTimeline entityType="DEAL" entityId={d.id} />
            </ScrollArea>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
