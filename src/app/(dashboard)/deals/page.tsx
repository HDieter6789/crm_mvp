"use client";

import { useState } from "react";
import { trpc } from "@/lib/trpc/client";
import {
  Card,
  CardContent,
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
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { toast } from "sonner";
import { formatTrpcError } from "@/lib/formatTrpcError";

const STAGES = [
  "LEAD",
  "QUALIFIED",
  "PROPOSAL",
  "NEGOTIATION",
  "CLOSED_WON",
  "CLOSED_LOST",
] as const;

const STAGE_LABELS: Record<(typeof STAGES)[number], string> = {
  LEAD: "Lead",
  QUALIFIED: "Qualifiziert",
  PROPOSAL: "Angebot",
  NEGOTIATION: "Verhandlung",
  CLOSED_WON: "Gewonnen",
  CLOSED_LOST: "Verloren",
};

function formatCurrency(amount: number) {
  return new Intl.NumberFormat("de-DE", { style: "currency", currency: "EUR" }).format(
    amount
  );
}

function DealCreateDialog() {
  const utils = trpc.useUtils();
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [amount, setAmount] = useState("");

  const create = trpc.deal.create.useMutation({
    onSuccess: async () => {
      toast.success("Deal erstellt.");
      setOpen(false);
      setTitle("");
      setAmount("");
      await utils.deal.kanbanBoard.invalidate();
      await utils.deal.list.invalidate();
    },
    onError: (err) => toast.error(formatTrpcError(err)),
  });

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={<Button>Neuer Deal</Button>} />
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Neuer Deal</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label>Titel</Label>
            <Input value={title} onChange={(e) => setTitle(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label>Betrag (€)</Label>
            <Input type="number" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </div>
          <Button
            className="w-full"
            disabled={!title || !amount || create.isPending}
            onClick={() => create.mutate({ title, amount: Number(amount) })}
          >
            Erstellen
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function StageSelect({ dealId, stage }: { dealId: string; stage: string }) {
  const utils = trpc.useUtils();
  const update = trpc.deal.update.useMutation({
    onSuccess: async () => {
      toast.success("Stage aktualisiert.");
      await utils.deal.kanbanBoard.invalidate();
      await utils.deal.list.invalidate();
    },
    onError: (err) => toast.error(formatTrpcError(err)),
  });

  return (
    <Select
      value={stage}
      onValueChange={(value) =>
        update.mutate({ id: dealId, stage: value as (typeof STAGES)[number] })
      }
    >
      <SelectTrigger className="h-7 w-full text-xs">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {STAGES.map((s) => (
          <SelectItem key={s} value={s}>
            {STAGE_LABELS[s]}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function KanbanBoard() {
  const board = trpc.deal.kanbanBoard.useQuery();

  return (
    <div className="grid grid-cols-1 gap-4 overflow-x-auto sm:grid-cols-2 lg:grid-cols-6">
      {(board.data ?? []).map((column) => (
        <div key={column.stage} className="min-w-[220px] space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold">{STAGE_LABELS[column.stage]}</h3>
            <Badge variant="secondary">{column.deals.length}</Badge>
          </div>
          <div className="space-y-2">
            {column.deals.map((deal) => (
              <Card key={deal.id}>
                <CardContent className="space-y-2 p-3">
                  <p className="text-sm font-medium">{deal.title}</p>
                  <p className="text-xs text-muted-foreground">
                    {formatCurrency(deal.amount)}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {deal.company?.name ?? deal.person?.firstName ?? "—"}
                  </p>
                  <StageSelect dealId={deal.id} stage={deal.stage} />
                </CardContent>
              </Card>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function DealsTable() {
  const deals = trpc.deal.list.useQuery();
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Titel</TableHead>
          <TableHead>Firma/Person</TableHead>
          <TableHead>Betrag</TableHead>
          <TableHead>Stage</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {(deals.data ?? []).map((deal) => (
          <TableRow key={deal.id}>
            <TableCell className="font-medium">{deal.title}</TableCell>
            <TableCell>{deal.company?.name ?? deal.person?.firstName ?? "—"}</TableCell>
            <TableCell>{formatCurrency(deal.amount)}</TableCell>
            <TableCell>
              <Badge variant="outline">{STAGE_LABELS[deal.stage]}</Badge>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

export default function DealsPage() {
  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Deals</h1>
          <p className="text-sm text-muted-foreground">
            Pipeline nach Stage. Ein Statuswechsel löst aktive Workflows aus
            (z. B. Onboarding-Projekt bei &quot;Gewonnen&quot;).
          </p>
        </div>
        <DealCreateDialog />
      </div>
      <Tabs defaultValue="kanban">
        <TabsList>
          <TabsTrigger value="kanban">Kanban</TabsTrigger>
          <TabsTrigger value="table">Tabelle</TabsTrigger>
        </TabsList>
        <TabsContent value="kanban">
          <KanbanBoard />
        </TabsContent>
        <TabsContent value="table">
          <DealsTable />
        </TabsContent>
      </Tabs>
    </div>
  );
}
