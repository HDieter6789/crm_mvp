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
import { Switch } from "@/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { formatTrpcError } from "@/lib/formatTrpcError";
import { parseConditionValue } from "@/lib/conditionValue";
import { ReadOnlyNotice, usePermissions } from "@/components/auth/PermissionsProvider";
import type { WorkflowActionType } from "@/server/workflow-engine/actionRegistry";

const ENTITIES = ["COMPANY", "PERSON", "DEAL"] as const;
const OPERATORS = ["equals", "notEquals", "greaterThan", "lessThan", "contains"] as const;
// Type-checked against the server's actionRegistry (type-only import, nothing
// server-side is bundled); the server rejects any other type (#27).
const ACTION_TYPES = ["createRecord", "assignTask", "sendWebhook"] as const satisfies readonly WorkflowActionType[];

interface DraftCondition {
  field: string;
  operator: (typeof OPERATORS)[number];
  value: string;
}
interface DraftAction {
  type: (typeof ACTION_TYPES)[number];
  configText: string;
}

/**
 * Structured form matching the WorkflowDefinition schema (trigger entity +
 * event, condition list, action list). This is NOT a visual drag-and-drop
 * builder — that is explicitly out of scope for this first step (see
 * README "Noch nicht umgesetzt").
 */
export default function WorkflowsPage() {
  const utils = trpc.useUtils();
  const { canManageConfig } = usePermissions();
  const workflows = trpc.workflow.list.useQuery();

  const [name, setName] = useState("");
  const [triggerEntity, setTriggerEntity] = useState<(typeof ENTITIES)[number]>("DEAL");
  const [triggerEvent, setTriggerEvent] = useState("STATUS_CHANGED");
  const [conditions, setConditions] = useState<DraftCondition[]>([
    { field: "stage", operator: "equals", value: "CLOSED_WON" },
  ]);
  const [actions, setActions] = useState<DraftAction[]>([
    { type: "assignTask", configText: '{"title":"Follow-up"}' },
  ]);

  const create = trpc.workflow.create.useMutation({
    onSuccess: async () => {
      toast.success("Workflow erstellt.");
      setName("");
      await utils.workflow.list.invalidate();
    },
    onError: (err) => toast.error(formatTrpcError(err)),
  });

  const toggleActive = trpc.workflow.toggleActive.useMutation({
    onSuccess: () => utils.workflow.list.invalidate(),
    onError: (err) => toast.error(formatTrpcError(err)),
  });

  function handleCreate() {
    let parsedActions;
    try {
      parsedActions = actions.map((a) => ({
        type: a.type,
        config: a.configText.trim() ? JSON.parse(a.configText) : {},
      }));
    } catch {
      toast.error("Action-Konfiguration ist kein gültiges JSON.");
      return;
    }

    create.mutate({
      name,
      triggerEntity,
      triggerEvent,
      conditions: conditions.map((c) => ({
        field: c.field,
        operator: c.operator,
        // Typed per field: numbers only for numeric columns (#26).
        value: parseConditionValue(triggerEntity, c.field, c.value),
      })),
      actions: parsedActions,
    });
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Workflows</h1>
        <p className="text-sm text-muted-foreground">
          Event-gesteuerte Automatisierungen. Beispiel: Deal wechselt auf
          &quot;Gewonnen&quot; mit Betrag &gt; 50.000 € → Onboarding-Projekt
          anlegen, Aufgabe zuweisen, Webhook senden.
        </p>
      </div>

      {canManageConfig ? (
          <Card>
            <CardHeader>
              <CardTitle>Neuer Workflow</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-3">
                <div className="space-y-1.5">
                  <Label htmlFor="workflow-name">Name</Label>
                  <Input id="workflow-name" value={name} onChange={(e) => setName(e.target.value)} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="workflow-entity">Trigger-Entität</Label>
                  <Select
                    value={triggerEntity}
                    onValueChange={(v) => setTriggerEntity(v as typeof triggerEntity)}
                  >
                    <SelectTrigger id="workflow-entity" className="w-full">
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
                <div className="space-y-1.5">
                  <Label htmlFor="workflow-event">Trigger-Event</Label>
                  <Input id="workflow-event" value={triggerEvent} onChange={(e) => setTriggerEvent(e.target.value)} />
                </div>
              </div>

              <div className="space-y-2">
                <Label>Bedingungen (alle müssen zutreffen)</Label>
                {conditions.map((c, i) => (
                  <div
                    key={i}
                    className="grid grid-cols-1 gap-2 rounded-md border p-3 *:min-w-0 lg:grid-cols-[1fr_160px_1fr_auto] lg:border-0 lg:p-0"
                  >
                    <Input
                      aria-label={`Bedingung ${i + 1}: Feld`}
                      placeholder="Feld (z. B. stage)"
                      value={c.field}
                      onChange={(e) =>
                        setConditions((cs) =>
                          cs.map((x, idx) => (idx === i ? { ...x, field: e.target.value } : x))
                        )
                      }
                    />
                    <Select
                      value={c.operator}
                      onValueChange={(v) =>
                        setConditions((cs) =>
                          cs.map((x, idx) =>
                            idx === i ? { ...x, operator: v as (typeof OPERATORS)[number] } : x
                          )
                        )
                      }
                    >
                      <SelectTrigger aria-label={`Bedingung ${i + 1}: Operator`} className="w-full">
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
                    <Input
                      aria-label={`Bedingung ${i + 1}: Wert`}
                      placeholder="Wert"
                      value={c.value}
                      onChange={(e) =>
                        setConditions((cs) =>
                          cs.map((x, idx) => (idx === i ? { ...x, value: e.target.value } : x))
                        )
                      }
                    />
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label="Bedingung entfernen"
                      className="justify-self-end"
                      onClick={() => setConditions((cs) => cs.filter((_, idx) => idx !== i))}
                    >
                      <Trash2 className="size-4" />
                    </Button>
                  </div>
                ))}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    setConditions((cs) => [...cs, { field: "", operator: "equals", value: "" }])
                  }
                >
                  <Plus className="size-4" />
                  Bedingung hinzufügen
                </Button>
              </div>

              <div className="space-y-2">
                <Label>Aktionen (werden in Reihenfolge ausgeführt)</Label>
                {actions.map((a, i) => (
                  <div
                    key={i}
                    className="grid grid-cols-1 gap-2 rounded-md border p-3 *:min-w-0 sm:grid-cols-[180px_1fr_auto] sm:border-0 sm:p-0"
                  >
                    <Select
                      value={a.type}
                      onValueChange={(v) =>
                        setActions((as_) =>
                          as_.map((x, idx) =>
                            idx === i ? { ...x, type: v as (typeof ACTION_TYPES)[number] } : x
                          )
                        )
                      }
                    >
                      <SelectTrigger aria-label={`Aktion ${i + 1}: Typ`} className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {ACTION_TYPES.map((t) => (
                          <SelectItem key={t} value={t}>
                            {t}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <Input
                      aria-label={`Aktion ${i + 1}: Config (JSON)`}
                      placeholder='Config als JSON, z. B. {"title":"..."}'
                      value={a.configText}
                      onChange={(e) =>
                        setActions((as_) =>
                          as_.map((x, idx) => (idx === i ? { ...x, configText: e.target.value } : x))
                        )
                      }
                    />
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label="Aktion entfernen"
                      className="justify-self-end"
                      onClick={() => setActions((as_) => as_.filter((_, idx) => idx !== i))}
                    >
                      <Trash2 className="size-4" />
                    </Button>
                  </div>
                ))}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    setActions((as_) => [...as_, { type: "assignTask", configText: "{}" }])
                  }
                >
                  <Plus className="size-4" />
                  Aktion hinzufügen
                </Button>
              </div>

              <Button disabled={!name || create.isPending} onClick={handleCreate}>
                Workflow erstellen
              </Button>
            </CardContent>
          </Card>
      ) : (
        <ReadOnlyNotice>
          Nur Administratoren können Workflows anlegen oder aktivieren. Die
          bestehenden Workflows siehst du unten.
        </ReadOnlyNotice>
      )}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {(workflows.data ?? []).map((wf) => (
          <Card key={wf.id}>
            <CardHeader>
              <div className="flex items-center justify-between">
                <CardTitle className="text-base">{wf.name}</CardTitle>
                <Switch
                  checked={wf.isActive}
                  disabled={!canManageConfig}
                  aria-label={`Workflow „${wf.name}“ aktiv`}
                  onCheckedChange={(checked) =>
                    toggleActive.mutate({ id: wf.id, isActive: checked })
                  }
                />
              </div>
              <CardDescription>
                {wf.triggerEntity} · {wf.triggerEvent}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-1">
              <Badge variant="outline">
                {(wf.conditions as unknown[]).length} Bedingung(en)
              </Badge>{" "}
              <Badge variant="outline">
                {(wf.actions as unknown[]).length} Aktion(en)
              </Badge>
            </CardContent>
          </Card>
        ))}
      </div>
    </div>
  );
}
