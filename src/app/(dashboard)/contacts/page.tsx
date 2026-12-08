"use client";

import { useState } from "react";
import Link from "next/link";
import { trpc } from "@/lib/trpc/client";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { toast } from "sonner";
import { formatTrpcError } from "@/lib/formatTrpcError";

function PersonCreateDialog() {
  const utils = trpc.useUtils();
  const [open, setOpen] = useState(false);
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [email, setEmail] = useState("");

  const create = trpc.person.create.useMutation({
    onSuccess: async () => {
      toast.success("Kontakt erstellt.");
      setOpen(false);
      setFirstName("");
      setLastName("");
      setEmail("");
      await utils.person.list.invalidate();
    },
    onError: (err) => toast.error(formatTrpcError(err)),
  });

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={<Button>Neuer Kontakt</Button>} />
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Neuer Kontakt</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label>Vorname</Label>
            <Input value={firstName} onChange={(e) => setFirstName(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label>Nachname</Label>
            <Input value={lastName} onChange={(e) => setLastName(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label>E-Mail</Label>
            <Input value={email} onChange={(e) => setEmail(e.target.value)} />
          </div>
          <Button
            className="w-full"
            disabled={!firstName || !lastName || create.isPending}
            onClick={() => create.mutate({ firstName, lastName, email })}
          >
            Erstellen
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function CompanyCreateDialog() {
  const utils = trpc.useUtils();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");

  const create = trpc.company.create.useMutation({
    onSuccess: async () => {
      toast.success("Firma erstellt.");
      setOpen(false);
      setName("");
      await utils.company.list.invalidate();
    },
    onError: (err) => toast.error(formatTrpcError(err)),
  });

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={<Button variant="outline">Neue Firma</Button>} />
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Neue Firma</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label>Name</Label>
            <Input value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <Button
            className="w-full"
            disabled={!name || create.isPending}
            onClick={() => create.mutate({ name })}
          >
            Erstellen
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function PeopleTable() {
  const [search, setSearch] = useState("");
  const people = trpc.person.list.useQuery({ search: search || undefined });

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <Input
          placeholder="Suche nach Name oder E-Mail…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="max-w-sm"
        />
        <PersonCreateDialog />
      </div>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Name</TableHead>
            <TableHead>Firma</TableHead>
            <TableHead>E-Mail</TableHead>
            <TableHead>Lead Score</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {(people.data ?? []).map((p) => (
            <TableRow key={p.id} className="cursor-pointer">
              <TableCell>
                <Link href={`/contacts/${p.id}`} className="font-medium hover:underline">
                  {p.firstName} {p.lastName}
                </Link>
              </TableCell>
              <TableCell>{p.company?.name ?? "—"}</TableCell>
              <TableCell>{p.email ?? "—"}</TableCell>
              <TableCell>
                <Badge variant="secondary">{p.leadScore}</Badge>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

function CompaniesTable() {
  const companies = trpc.company.list.useQuery();

  return (
    <div className="space-y-4">
      <div className="flex justify-end">
        <CompanyCreateDialog />
      </div>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Name</TableHead>
            <TableHead>Branche</TableHead>
            <TableHead>Website</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {(companies.data ?? []).map((c) => (
            <TableRow key={c.id}>
              <TableCell className="font-medium">{c.name}</TableCell>
              <TableCell>{c.industry ?? "—"}</TableCell>
              <TableCell>{c.website ?? "—"}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

export default function ContactsPage() {
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Kontakte</h1>
        <p className="text-sm text-muted-foreground">
          Personen und Firmen – klicke auf eine Person für die Detailansicht.
        </p>
      </div>
      <Tabs defaultValue="people">
        <TabsList>
          <TabsTrigger value="people">Personen</TabsTrigger>
          <TabsTrigger value="companies">Firmen</TabsTrigger>
        </TabsList>
        <TabsContent value="people">
          <PeopleTable />
        </TabsContent>
        <TabsContent value="companies">
          <CompaniesTable />
        </TabsContent>
      </Tabs>
    </div>
  );
}
