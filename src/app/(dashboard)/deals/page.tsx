"use client";

import { useState } from "react";
import Link from "next/link";
import { trpc } from "@/lib/trpc/client";
import { Card, CardContent } from "@/components/ui/card";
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
import { StageSelect } from "@/components/deals/StageSelect";
import {
  STAGES,
  STAGE_ITEMS,
  STAGE_LABELS,
  formatCurrency,
} from "@/components/deals/stages";
import { DEAL_AMOUNT_MAX, DEAL_AMOUNT_MAX_LABEL } from "@/lib/dealAmount";

const NONE = "__none__";

function DealCreateDialog() {
  const utils = trpc.useUtils();
  const companies = trpc.company.list.useQuery();
  const people = trpc.person.list.useQuery();
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [amount, setAmount] = useState("");
  const [stage, setStage] = useState<(typeof STAGES)[number]>("LEAD");
  const [companyId, setCompanyId] = useState(NONE);
  const [personId, setPersonId] = useState(NONE);

  const companyItems = [
    { value: NONE, label: "Keine Firma" },
    ...(companies.data ?? []).map((c) => ({ value: c.id, label: c.name })),
  ];
  const personItems = [
    { value: NONE, label: "Keine Person" },
    ...(people.data ?? []).map((p) => ({ value: p.id, label: `${p.firstName} ${p.lastName}` })),
  ];

  const create = trpc.deal.create.useMutation({
    onSuccess: async () => {
      toast.success("Deal erstellt.");
      setOpen(false);
      setTitle("");
      setAmount("");
      setStage("LEAD");
      setCompanyId(NONE);
      setPersonId(NONE);
      await utils.deal.kanbanBoard.invalidate();
      await utils.deal.list.invalidate();
    },
    onError: (err) => toast.error(formatTrpcError(err)),
  });

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={<Button>Neuer Deal</Button>} />
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Neuer Deal</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="deal-title">Titel</Label>
            <Input id="deal-title" value={title} onChange={(e) => setTitle(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="deal-amount">Betrag (€)</Label>
            <Input
              id="deal-amount"
              type="number"
              min={0}
              max={DEAL_AMOUNT_MAX}
              step="any"
              aria-describedby="deal-amount-hint"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
            <p id="deal-amount-hint" className="text-xs text-muted-foreground">
              0 bis {DEAL_AMOUNT_MAX_LABEL} €
            </p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="deal-stage">Stage</Label>
            <Select
              items={STAGE_ITEMS}
              value={stage}
              onValueChange={(v) => setStage((v ?? "LEAD") as (typeof STAGES)[number])}
            >
              <SelectTrigger id="deal-stage" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {STAGE_ITEMS.map((s) => (
                  <SelectItem key={s.value} value={s.value}>
                    {s.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="deal-company">Firma</Label>
            <Select
              items={companyItems}
              value={companyId}
              onValueChange={(v) => setCompanyId(v ?? NONE)}
            >
              <SelectTrigger id="deal-company" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {companyItems.map((c) => (
                  <SelectItem key={c.value} value={c.value}>
                    {c.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="deal-person">Person</Label>
            <Select
              items={personItems}
              value={personId}
              onValueChange={(v) => setPersonId(v ?? NONE)}
            >
              <SelectTrigger id="deal-person" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {personItems.map((p) => (
                  <SelectItem key={p.value} value={p.value}>
                    {p.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <Button
            className="w-full"
            disabled={!title || !amount || create.isPending}
            onClick={() =>
              create.mutate({
                title,
                amount: Number(amount),
                stage,
                companyId: companyId === NONE ? null : companyId,
                personId: personId === NONE ? null : personId,
              })
            }
          >
            Erstellen
          </Button>
        </div>
      </DialogContent>
    </Dialog>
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
              // The title link is stretched over the whole card (after:inset-0);
              // the stage select sits above it (relative z-10) so it stays usable.
              <Card key={deal.id} className="relative transition-colors hover:bg-muted/40">
                <CardContent className="space-y-2 p-3">
                  <Link
                    href={`/deals/${deal.id}`}
                    className="block text-sm font-medium after:absolute after:inset-0 after:rounded-[inherit] focus-visible:outline-none focus-visible:after:ring-3 focus-visible:after:ring-inset focus-visible:after:ring-ring/50"
                  >
                    {deal.title}
                  </Link>
                  <p className="text-xs text-muted-foreground">
                    {formatCurrency(deal.amount)}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {deal.company?.name ?? deal.person?.firstName ?? "—"}
                  </p>
                  <div className="relative z-10">
                    <StageSelect dealId={deal.id} stage={deal.stage} />
                  </div>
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
            <TableCell>
              <Link href={`/deals/${deal.id}`} className="font-medium hover:underline">
                {deal.title}
              </Link>
            </TableCell>
            <TableCell>
              {deal.company ? (
                <Link href={`/companies/${deal.company.id}`} className="hover:underline">
                  {deal.company.name}
                </Link>
              ) : deal.person ? (
                <Link href={`/contacts/${deal.person.id}`} className="hover:underline">
                  {deal.person.firstName} {deal.person.lastName}
                </Link>
              ) : (
                "—"
              )}
            </TableCell>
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
