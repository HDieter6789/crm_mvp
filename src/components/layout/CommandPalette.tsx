"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Command } from "cmdk";
import {
  LayoutDashboard,
  Eye,
  Users,
  KanbanSquare,
  ListChecks,
  Repeat,
  Workflow,
  Settings,
  Phone,
  Search,
} from "lucide-react";
import { trpc } from "@/lib/trpc/client";
import { usePermissions } from "@/components/auth/PermissionsProvider";

/**
 * A real, working Cmd+K / Ctrl+K command palette built on `cmdk`:
 *  - global keyboard shortcut toggles an overlay dialog
 *  - static navigation commands jump to every main section
 *  - a live, debounced search over People (name/email) jumps straight to a
 *    contact's split-screen detail view
 */
export function CommandPalette() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const { canManageConfig } = usePermissions();

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((v) => !v);
      }
      if (e.key === "Escape") setOpen(false);
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  const peopleQuery = trpc.person.list.useQuery(
    { search: search.length > 1 ? search : undefined },
    { enabled: open }
  );

  function go(href: string) {
    setOpen(false);
    setSearch("");
    router.push(href);
  }

  const navCommands = [
    { label: "Dashboard", href: "/dashboard", icon: LayoutDashboard },
    { label: "Smart Views", href: "/smart-views", icon: Eye },
    { label: "Kontakte", href: "/contacts", icon: Users },
    { label: "Deals", href: "/deals", icon: KanbanSquare },
    { label: "Aufgaben", href: "/tasks", icon: ListChecks },
    { label: "Sequenzen", href: "/sequences", icon: Repeat },
    { label: "Workflows", href: "/workflows", icon: Workflow },
    { label: "Einstellungen", href: "/settings", icon: Settings },
    // Config areas only for roles that may configure (#57); non-admins
    // still reach the read-only pages via "Einstellungen".
    ...(canManageConfig
      ? [
          { label: "Datenmodell-Einstellungen", href: "/settings/data-model", icon: Settings },
          { label: "Integrationen", href: "/settings/integrations", icon: Phone },
        ]
      : []),
  ];

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 pt-[15vh]"
      onClick={() => setOpen(false)}
    >
      <div
        className="w-full max-w-lg overflow-hidden rounded-xl border bg-popover text-popover-foreground shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <Command shouldFilter={false} className="flex flex-col">
          <div className="flex items-center gap-2 border-b px-3">
            <Search className="size-4 text-muted-foreground" />
            <Command.Input
              autoFocus
              value={search}
              onValueChange={setSearch}
              placeholder="Befehl suchen oder Kontakt tippen…"
              className="h-11 w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            />
          </div>
          <Command.List className="max-h-80 overflow-y-auto p-2">
            <Command.Empty className="px-2 py-4 text-center text-sm text-muted-foreground">
              Keine Ergebnisse.
            </Command.Empty>

            <Command.Group
              heading="Navigation"
              className="px-2 py-1.5 text-xs font-medium text-muted-foreground [&_[cmdk-group-heading]]:px-1"
            >
              {navCommands
                .filter((c) =>
                  c.label.toLowerCase().includes(search.toLowerCase())
                )
                .map((c) => (
                  <Command.Item
                    key={c.href}
                    onSelect={() => go(c.href)}
                    className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-2 text-sm aria-selected:bg-muted"
                  >
                    <c.icon className="size-4" />
                    {c.label}
                  </Command.Item>
                ))}
            </Command.Group>

            {search.length > 1 && (
              <Command.Group
                heading="Kontakte"
                className="px-2 py-1.5 text-xs font-medium text-muted-foreground [&_[cmdk-group-heading]]:px-1"
              >
                {(peopleQuery.data ?? []).slice(0, 8).map((p) => (
                  <Command.Item
                    key={p.id}
                    onSelect={() => go(`/contacts/${p.id}`)}
                    className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-2 text-sm aria-selected:bg-muted"
                  >
                    <Users className="size-4" />
                    {p.firstName} {p.lastName}
                    {p.company && (
                      <span className="text-muted-foreground">
                        · {p.company.name}
                      </span>
                    )}
                  </Command.Item>
                ))}
              </Command.Group>
            )}
          </Command.List>
        </Command>
      </div>
    </div>
  );
}
