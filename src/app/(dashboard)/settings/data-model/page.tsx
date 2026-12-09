"use client";

import { useState } from "react";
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { toast } from "sonner";
import { formatTrpcError } from "@/lib/formatTrpcError";
import { ReadOnlyNotice, usePermissions } from "@/components/auth/PermissionsProvider";

const ENTITIES = ["COMPANY", "PERSON", "DEAL"] as const;
const FIELD_TYPES = ["TEXT", "NUMBER", "DATE", "BOOLEAN", "RELATION", "FORMULA"] as const;

export default function DataModelSettingsPage() {
  const utils = trpc.useUtils();
  const { canManageConfig } = usePermissions();
  const definitions = trpc.customField.listDefinitions.useQuery();

  const [fieldKey, setFieldKey] = useState("");
  const [label, setLabel] = useState("");
  const [type, setType] = useState<(typeof FIELD_TYPES)[number]>("TEXT");
  const [appliesToEntity, setAppliesToEntity] = useState<(typeof ENTITIES)[number]>("PERSON");

  const create = trpc.customField.createDefinition.useMutation({
    onSuccess: async () => {
      toast.success("Feld erstellt.");
      setFieldKey("");
      setLabel("");
      await utils.customField.listDefinitions.invalidate();
    },
    onError: (err) => toast.error(formatTrpcError(err)),
  });

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Datenmodell</h1>
        <p className="text-sm text-muted-foreground">
          Benutzerdefinierte Felder für Personen, Firmen und Deals verwalten.
          Das Anlegen vollständig benutzerdefinierter Objekttypen (über reine
          Felder hinaus) ist schema-seitig vorbereitet (
          <code>CustomObjectDefinition</code>), aber ohne eigene UI in diesem
          Schritt.
        </p>
      </div>

      {canManageConfig ? (
          <Card>
            <CardHeader>
              <CardTitle>Neues Feld</CardTitle>
              <CardDescription>
                Erscheint danach automatisch in der jeweiligen Detailansicht (z. B.
                im linken Bereich der Kontakt-Detailseite für PERSON-Felder).
              </CardDescription>
            </CardHeader>
            <CardContent className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <div className="space-y-1.5">
                <Label>Feldschlüssel (fieldKey)</Label>
                <Input
                  value={fieldKey}
                  onChange={(e) => setFieldKey(e.target.value)}
                  placeholder="z. B. decisionMaker"
                />
              </div>
              <div className="space-y-1.5">
                <Label>Label</Label>
                <Input
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  placeholder="z. B. Entscheider"
                />
              </div>
              <div className="space-y-1.5">
                <Label>Typ</Label>
                <Select value={type} onValueChange={(v) => setType(v as typeof type)}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {FIELD_TYPES.map((t) => (
                      <SelectItem key={t} value={t}>
                        {t}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label>Gilt für</Label>
                <Select
                  value={appliesToEntity}
                  onValueChange={(v) => setAppliesToEntity(v as typeof appliesToEntity)}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {ENTITIES.map((e) => (
                      <SelectItem key={e} value={e}>
                        {e}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="sm:col-span-2 lg:col-span-4">
                <Button
                  disabled={!fieldKey || !label || create.isPending}
                  onClick={() => create.mutate({ fieldKey, label, type, appliesToEntity })}
                >
                  Feld erstellen
                </Button>
              </div>
            </CardContent>
          </Card>
      ) : (
        <ReadOnlyNotice>
          Nur Administratoren können Felder anlegen oder ändern. Die
          bestehenden Felder siehst du unten.
        </ReadOnlyNotice>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Bestehende Felder</CardTitle>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Label</TableHead>
                <TableHead>fieldKey</TableHead>
                <TableHead>Typ</TableHead>
                <TableHead>Gilt für</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {(definitions.data ?? []).map((def) => (
                <TableRow key={def.id}>
                  <TableCell className="font-medium">{def.label}</TableCell>
                  <TableCell>
                    <code className="text-xs">{def.fieldKey}</code>
                  </TableCell>
                  <TableCell>
                    <Badge variant="outline">{def.type}</Badge>
                  </TableCell>
                  <TableCell>{def.appliesToEntity}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}
