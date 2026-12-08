"use client";

import { useState } from "react";
import { trpc } from "@/lib/trpc/client";
import { useDialer } from "@/components/dialer/DialerContext";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Phone } from "lucide-react";
import { toast } from "sonner";
import { formatTrpcError } from "@/lib/formatTrpcError";

const OPERATORS = ["equals", "notEquals", "greaterThan", "lessThan", "contains"] as const;

export default function SmartViewsPage() {
  const utils = trpc.useUtils();
  const views = trpc.smartView.list.useQuery();
  const { startSession } = useDialer();

  const [name, setName] = useState("");
  const [field, setField] = useState("leadScore");
  const [operator, setOperator] = useState<(typeof OPERATORS)[number]>("greaterThan");
  const [value, setValue] = useState("0");
  const [isPowerDialerList, setIsPowerDialerList] = useState(false);

  const create = trpc.smartView.create.useMutation({
    onSuccess: async () => {
      toast.success("Smart View erstellt.");
      setName("");
      await utils.smartView.list.invalidate();
    },
    onError: (err) => toast.error(formatTrpcError(err)),
  });

  function handleCreate() {
    const numericValue = Number(value);
    create.mutate({
      name,
      entityType: "PERSON",
      filterConfig: {
        conditions: [
          {
            field,
            operator,
            value: Number.isNaN(numericValue) ? value : numericValue,
          },
        ],
      },
      isPowerDialerList,
    });
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Smart Views</h1>
        <p className="text-sm text-muted-foreground">
          Gespeicherte Filter auf Personen. Als Power-Dialer-Liste markierte Views
          können direkt in den Dialer-Modus gestartet werden.
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Neue Smart View</CardTitle>
          <CardDescription>
            Aktuell wird eine einzelne Bedingung auf Personen unterstützt (z. B.
            leadScore &gt; 50).
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
          <div className="space-y-1.5">
            <Label>Name</Label>
            <Input value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label>Feld</Label>
            <Input value={field} onChange={(e) => setField(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label>Operator</Label>
            <Select value={operator} onValueChange={(v) => setOperator(v as typeof operator)}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {OPERATORS.map((op) => (
                  <SelectItem key={op} value={op}>
                    {op}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label>Wert</Label>
            <Input value={value} onChange={(e) => setValue(e.target.value)} />
          </div>
          <div className="flex items-end gap-2">
            <div className="flex items-center gap-2">
              <Switch checked={isPowerDialerList} onCheckedChange={setIsPowerDialerList} />
              <Label>Power-Dialer-Liste</Label>
            </div>
          </div>
          <div className="sm:col-span-2 lg:col-span-5">
            <Button onClick={handleCreate} disabled={!name || create.isPending}>
              Smart View erstellen
            </Button>
          </div>
        </CardContent>
      </Card>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {(views.data ?? []).map((view) => (
          <Card key={view.id}>
            <CardHeader>
              <div className="flex items-center justify-between">
                <CardTitle className="text-base">{view.name}</CardTitle>
                {view.isPowerDialerList && <Badge>Power Dialer</Badge>}
              </div>
              <CardDescription>{view.entityType}</CardDescription>
            </CardHeader>
            <CardContent>
              {view.isPowerDialerList && (
                <Button size="sm" onClick={() => startSession(view.id)}>
                  <Phone className="size-4" />
                  Dialer starten
                </Button>
              )}
            </CardContent>
          </Card>
        ))}
        {views.data?.length === 0 && (
          <p className="text-sm text-muted-foreground">Noch keine Smart Views.</p>
        )}
      </div>
    </div>
  );
}
