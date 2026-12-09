"use client";

import { useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { toast } from "sonner";
import { formatTrpcError } from "@/lib/formatTrpcError";

const NO_COMPANY = "__none__";

function PersonCreateDialog() {
  const utils = trpc.useUtils();
  const companies = trpc.company.list.useQuery();
  const [open, setOpen] = useState(false);
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [jobTitle, setJobTitle] = useState("");
  const [companyId, setCompanyId] = useState(NO_COMPANY);

  const companyItems = [
    { value: NO_COMPANY, label: "Keine Firma" },
    ...(companies.data ?? []).map((c) => ({ value: c.id, label: c.name })),
  ];

  const create = trpc.person.create.useMutation({
    onSuccess: async () => {
      toast.success("Kontakt erstellt.");
      setOpen(false);
      setFirstName("");
      setLastName("");
      setEmail("");
      setPhone("");
      setJobTitle("");
      setCompanyId(NO_COMPANY);
      await utils.person.list.invalidate();
    },
    onError: (err) => toast.error(formatTrpcError(err)),
  });

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={<Button>Neuer Kontakt</Button>} />
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Neuer Kontakt</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="person-first-name">Vorname</Label>
            <Input
              id="person-first-name"
              value={firstName}
              onChange={(e) => setFirstName(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="person-last-name">Nachname</Label>
            <Input
              id="person-last-name"
              value={lastName}
              onChange={(e) => setLastName(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="person-email">E-Mail</Label>
            <Input
              id="person-email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="person-phone">Telefon</Label>
            <Input
              id="person-phone"
              type="tel"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="person-job-title">Position</Label>
            <Input
              id="person-job-title"
              value={jobTitle}
              onChange={(e) => setJobTitle(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="person-company">Firma</Label>
            <Select
              items={companyItems}
              value={companyId}
              onValueChange={(v) => setCompanyId(v ?? NO_COMPANY)}
            >
              <SelectTrigger id="person-company" className="w-full">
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
          <Button
            className="w-full"
            disabled={!firstName || !lastName || create.isPending}
            onClick={() =>
              create.mutate({
                firstName,
                lastName,
                email,
                phone,
                jobTitle,
                companyId: companyId === NO_COMPANY ? null : companyId,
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
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Neue Firma</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="company-name">Name</Label>
            <Input id="company-name" value={name} onChange={(e) => setName(e.target.value)} />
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
            <TableHead>Telefon</TableHead>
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
              <TableCell>
                {p.company ? (
                  <Link href={`/companies/${p.company.id}`} className="hover:underline">
                    {p.company.name}
                  </Link>
                ) : (
                  "—"
                )}
              </TableCell>
              <TableCell>{p.email ?? "—"}</TableCell>
              <TableCell>{p.phone ?? "—"}</TableCell>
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
            <TableRow key={c.id} className="cursor-pointer">
              <TableCell>
                <Link href={`/companies/${c.id}`} className="font-medium hover:underline">
                  {c.name}
                </Link>
              </TableCell>
              <TableCell>{c.industry ?? "—"}</TableCell>
              <TableCell>{c.website ?? "—"}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

const TABS = ["people", "companies"] as const;

export default function ContactsPage() {
  // The active tab lives in ?tab= so the company breadcrumb ("Firmen") and
  // the back button land on the companies tab.
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const tab = searchParams.get("tab") === "companies" ? "companies" : "people";

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Kontakte</h1>
        <p className="text-sm text-muted-foreground">
          Personen und Firmen – klicke auf einen Namen für die Detailansicht.
        </p>
      </div>
      <Tabs
        value={tab}
        onValueChange={(value) => {
          if (!TABS.includes(value as (typeof TABS)[number])) return;
          router.replace(value === "people" ? pathname : `${pathname}?tab=${value}`, {
            scroll: false,
          });
        }}
      >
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
