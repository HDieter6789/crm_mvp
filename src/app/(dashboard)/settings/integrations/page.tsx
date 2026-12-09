"use client";

import { trpc } from "@/lib/trpc/client";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { toast } from "sonner";
import { formatTrpcError } from "@/lib/formatTrpcError";
import { ReadOnlyNotice, usePermissions } from "@/components/auth/PermissionsProvider";

function formatDateTime(value: string | Date | null) {
  if (!value) return "–";
  return new Date(value).toLocaleString("de-DE");
}

export default function IntegrationsSettingsPage() {
  const utils = trpc.useUtils();
  const { canManageConfig } = usePermissions();
  const stats = trpc.sipgate.stats.useQuery();
  const logs = trpc.sipgate.recentLogs.useQuery();

  const sync = trpc.sipgate.sync.useMutation({
    onSuccess: async (result) => {
      toast.success(
        `Synchronisiert: ${result.fetched} Einträge abgerufen, ${result.matchedToPerson} Kontakten zugeordnet, ${result.unmatched} ohne Zuordnung.`
      );
      await Promise.all([
        utils.sipgate.stats.invalidate(),
        utils.sipgate.recentLogs.invalidate(),
      ]);
    },
    onError: (err) => toast.error(formatTrpcError(err)),
  });

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Integrationen</h1>
        <p className="text-sm text-muted-foreground">
          Anruf-Historie aus sipgate (REST API v2, Personal Access Token) wird
          hier manuell synchronisiert. Treffer auf eine bekannte Telefonnummer
          landen automatisch in der Aktivitäts-Timeline des Kontakts. Eine
          automatische, zeitgesteuerte Synchronisation (BullMQ/Cron) ist noch
          nicht umgesetzt, siehe README.
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            sipgate Anruf-Historie
            {stats.data?.configured ? (
              <Badge variant="secondary">Konfiguriert</Badge>
            ) : (
              <Badge variant="destructive">Nicht konfiguriert</Badge>
            )}
          </CardTitle>
          <CardDescription>
            {stats.data?.configured
              ? "SIPGATE_PAT_ID und SIPGATE_PAT_TOKEN sind in .env gesetzt."
              : "SIPGATE_PAT_ID / SIPGATE_PAT_TOKEN fehlen in .env — siehe .env.example."}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex items-center gap-6 text-sm">
            <div>
              <div className="text-muted-foreground">Synchronisierte Anrufe</div>
              <div className="text-lg font-semibold">{stats.data?.total ?? "–"}</div>
            </div>
            <div>
              <div className="text-muted-foreground">Ohne Zuordnung</div>
              <div className="text-lg font-semibold">{stats.data?.unmatched ?? "–"}</div>
            </div>
            <div>
              <div className="text-muted-foreground">Letzte Synchronisation</div>
              <div className="text-lg font-semibold">
                {formatDateTime(stats.data?.lastSyncedAt ?? null)}
              </div>
            </div>
          </div>

          {canManageConfig ? (
            <Button onClick={() => sync.mutate()} disabled={sync.isPending}>
              {sync.isPending ? "Synchronisiere…" : "Jetzt synchronisieren"}
            </Button>
          ) : (
            <ReadOnlyNotice>
              Nur Administratoren können die Synchronisation starten.
            </ReadOnlyNotice>
          )}

          <div>
            <h3 className="mb-2 text-sm font-medium">Zuletzt synchronisierte Anrufe</h3>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Zeitpunkt</TableHead>
                  <TableHead>Richtung</TableHead>
                  <TableHead>Nummer</TableHead>
                  <TableHead>Dauer</TableHead>
                  <TableHead>Zugeordnet zu</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {logs.data?.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={5} className="text-center text-muted-foreground">
                      Noch keine synchronisierten Anrufe.
                    </TableCell>
                  </TableRow>
                )}
                {logs.data?.map((log) => (
                  <TableRow key={log.id}>
                    <TableCell>{formatDateTime(log.startedAt)}</TableCell>
                    <TableCell>{log.direction}</TableCell>
                    <TableCell>{log.counterpartRaw}</TableCell>
                    <TableCell>{log.durationSeconds}s</TableCell>
                    <TableCell>
                      {log.person
                        ? `${log.person.firstName} ${log.person.lastName}`
                        : <span className="text-muted-foreground">unbekannt</span>}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
