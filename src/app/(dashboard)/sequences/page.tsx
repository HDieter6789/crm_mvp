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
import { Textarea } from "@/components/ui/textarea";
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

const CHANNELS = ["EMAIL", "LINKEDIN", "SMS", "CALL"] as const;

interface DraftStep {
  dayOffset: number;
  channel: (typeof CHANNELS)[number];
  content: string;
}

export default function SequencesPage() {
  const utils = trpc.useUtils();
  const sequences = trpc.sequence.list.useQuery();

  const [name, setName] = useState("");
  const [steps, setSteps] = useState<DraftStep[]>([
    { dayOffset: 0, channel: "EMAIL", content: "" },
  ]);

  const create = trpc.sequence.create.useMutation({
    onSuccess: async () => {
      toast.success("Sequenz erstellt.");
      setName("");
      setSteps([{ dayOffset: 0, channel: "EMAIL", content: "" }]);
      await utils.sequence.list.invalidate();
    },
    onError: (err) => toast.error(formatTrpcError(err)),
  });

  function updateStep(index: number, patch: Partial<DraftStep>) {
    setSteps((s) => s.map((step, i) => (i === index ? { ...step, ...patch } : step)));
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Sequenzen</h1>
        <p className="text-sm text-muted-foreground">
          Mehrstufige Outbound-Kadenzen (E-Mail, LinkedIn, SMS, Anruf). Das
          automatische Versenden/Pausieren bei Antwort ist noch nicht
          implementiert (siehe README) — hier wird nur die Definition verwaltet.
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Neue Sequenz</CardTitle>
          <CardDescription>Lege Name und Schritte fest.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="sequence-name">Name</Label>
            <Input id="sequence-name" value={name} onChange={(e) => setName(e.target.value)} />
          </div>

          <div className="space-y-3">
            {steps.map((step, i) => (
              <div key={i} className="grid grid-cols-1 gap-2 rounded-md border p-3 sm:grid-cols-[100px_140px_1fr_auto]">
                <div className="space-y-1">
                  <Label htmlFor={`sequence-step-${i}-day`} className="text-xs">Tag</Label>
                  <Input
                    id={`sequence-step-${i}-day`}
                    type="number"
                    value={step.dayOffset}
                    onChange={(e) => updateStep(i, { dayOffset: Number(e.target.value) })}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`sequence-step-${i}-channel`} className="text-xs">Kanal</Label>
                  <Select
                    value={step.channel}
                    onValueChange={(v) => updateStep(i, { channel: v as DraftStep["channel"] })}
                  >
                    <SelectTrigger id={`sequence-step-${i}-channel`}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {CHANNELS.map((c) => (
                        <SelectItem key={c} value={c}>
                          {c}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`sequence-step-${i}-content`} className="text-xs">Inhalt</Label>
                  <Textarea
                    id={`sequence-step-${i}-content`}
                    value={step.content}
                    onChange={(e) => updateStep(i, { content: e.target.value })}
                    rows={1}
                  />
                </div>
                <div className="flex items-end">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={`Schritt ${i + 1} entfernen`}
                    onClick={() => setSteps((s) => s.filter((_, idx) => idx !== i))}
                  >
                    <Trash2 className="size-4" />
                  </Button>
                </div>
              </div>
            ))}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() =>
                setSteps((s) => [...s, { dayOffset: 0, channel: "EMAIL", content: "" }])
              }
            >
              <Plus className="size-4" />
              Schritt hinzufügen
            </Button>
          </div>

          <Button
            disabled={!name || steps.some((s) => !s.content) || create.isPending}
            onClick={() => create.mutate({ name, steps })}
          >
            Sequenz erstellen
          </Button>
        </CardContent>
      </Card>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {(sequences.data ?? []).map((seq) => (
          <Card key={seq.id}>
            <CardHeader>
              <CardTitle className="text-base">{seq.name}</CardTitle>
              <CardDescription>{seq.steps.length} Schritte</CardDescription>
            </CardHeader>
            <CardContent className="space-y-1.5">
              {seq.steps.map((step) => (
                <div key={step.id} className="flex items-center gap-2 text-xs">
                  <Badge variant="outline">Tag {step.dayOffset}</Badge>
                  <Badge variant="secondary">{step.channel}</Badge>
                  <span className="truncate text-muted-foreground">{step.content}</span>
                </div>
              ))}
              <p className="pt-2 text-xs text-muted-foreground">
                {seq.enrollments.length} Kontakte eingeschrieben
              </p>
            </CardContent>
          </Card>
        ))}
      </div>
    </div>
  );
}
