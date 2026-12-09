"use client";

import Link from "next/link";
import { trpc } from "@/lib/trpc/client";
import { formatTrpcError } from "@/lib/formatTrpcError";
import { EXTERNAL_LINK_REL, safeExternalHref } from "@/lib/safeUrl";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { ScrollArea } from "@/components/ui/scroll-area";
import { DetailBreadcrumb } from "@/components/detail/DetailBreadcrumb";
import { DetailSkeleton } from "@/components/detail/DetailSkeleton";
import { InfoRow } from "@/components/detail/InfoRow";
import { CustomFieldsPanel } from "@/components/contacts/CustomFieldsPanel";
import { TasksList } from "@/components/contacts/TasksList";
import { ActivityTimeline } from "@/components/contacts/ActivityTimeline";
import { STAGE_LABELS, formatCurrency } from "@/components/deals/stages";

export function CompanyDetailClient({ companyId }: { companyId: string }) {
  const company = trpc.company.getById.useQuery(companyId);

  if (company.isLoading) {
    return <DetailSkeleton label="Lade Firma…" />;
  }
  if (company.error || !company.data) {
    return (
      <p className="text-sm text-destructive">
        Firma konnte nicht geladen werden: {company.error ? formatTrpcError(company.error) : null}
      </p>
    );
  }

  const c = company.data;
  const website = safeExternalHref(c.website);

  return (
    <div>
      <DetailBreadcrumb
        parents={[
          { label: "Kontakte", href: "/contacts" },
          { label: "Firmen", href: "/contacts?tab=companies" },
        ]}
        current={c.name}
      />
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[380px_1fr]">
        {/* Left pane: core data, people, deals, custom fields, tasks */}
        <div className="min-w-0 space-y-4">
          <Card>
            <CardHeader>
              <CardTitle>
                <h1 className="text-lg font-semibold break-words">{c.name}</h1>
              </CardTitle>
              <CardDescription>{c.industry ?? "Keine Branche angegeben"}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3 text-sm">
              <InfoRow label="Domain">{c.domain ?? "—"}</InfoRow>
              <InfoRow label="Website">
                {website ? (
                  <a
                    href={website}
                    target="_blank"
                    rel={EXTERNAL_LINK_REL}
                    className="underline-offset-4 hover:underline"
                  >
                    {c.website}
                  </a>
                ) : (
                  (c.website ?? "—")
                )}
              </InfoRow>
              <InfoRow label="Telefon">{c.phone ?? "—"}</InfoRow>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Personen ({c.people.length})</CardTitle>
            </CardHeader>
            <CardContent>
              {c.people.length === 0 ? (
                <p className="text-sm text-muted-foreground">Keine Personen zugeordnet.</p>
              ) : (
                <ul className="space-y-2 text-sm">
                  {c.people.map((p) => (
                    <li key={p.id} className="flex min-w-0 flex-wrap justify-between gap-x-4">
                      <Link
                        href={`/contacts/${p.id}`}
                        className="min-w-0 font-medium break-words underline-offset-4 hover:underline"
                      >
                        {p.firstName} {p.lastName}
                      </Link>
                      {p.jobTitle && (
                        <span className="min-w-0 break-words text-muted-foreground">{p.jobTitle}</span>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Deals ({c.deals.length})</CardTitle>
            </CardHeader>
            <CardContent>
              {c.deals.length === 0 ? (
                <p className="text-sm text-muted-foreground">Keine Deals.</p>
              ) : (
                <ul className="space-y-2 text-sm">
                  {c.deals.map((d) => (
                    <li key={d.id} className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-1">
                      <Link
                        href={`/deals/${d.id}`}
                        className="min-w-0 font-medium break-words underline-offset-4 hover:underline"
                      >
                        {d.title}
                      </Link>
                      <span className="flex items-center gap-2 text-muted-foreground">
                        {formatCurrency(d.amount)}
                        <Badge variant="outline">{STAGE_LABELS[d.stage]}</Badge>
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Benutzerdefinierte Felder</CardTitle>
            </CardHeader>
            <CardContent>
              <CustomFieldsPanel entityType="COMPANY" entityId={c.id} />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Offene Aufgaben</CardTitle>
            </CardHeader>
            <CardContent>
              <TasksList entityType="COMPANY" entityId={c.id} />
            </CardContent>
          </Card>
        </div>

        {/* Right pane: chronological, filterable activity timeline */}
        <Card className="flex min-h-[70vh] min-w-0 flex-col">
          <CardContent className="flex-1 pt-6">
            <ScrollArea className="h-[70vh] pr-4">
              <ActivityTimeline entityType="COMPANY" entityId={c.id} />
            </ScrollArea>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
