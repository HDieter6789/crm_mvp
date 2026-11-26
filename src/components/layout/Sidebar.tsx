"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  LayoutDashboard,
  Eye,
  Users,
  KanbanSquare,
  Repeat,
  Workflow,
  Settings,
  Phone,
} from "lucide-react";
import { cn } from "@/lib/utils";

const navItems = [
  { href: "/dashboard", label: "Dashboard", icon: LayoutDashboard },
  { href: "/smart-views", label: "Smart Views", icon: Eye },
  { href: "/contacts", label: "Kontakte", icon: Users },
  { href: "/deals", label: "Deals", icon: KanbanSquare },
  { href: "/sequences", label: "Sequenzen", icon: Repeat },
  { href: "/workflows", label: "Workflows", icon: Workflow },
  { href: "/settings/data-model", label: "Datenmodell", icon: Settings },
  { href: "/settings/integrations", label: "Integrationen", icon: Phone },
];

export function Sidebar() {
  const pathname = usePathname();

  return (
    <aside className="hidden w-60 shrink-0 flex-col border-r bg-muted/20 md:flex">
      <div className="flex h-14 items-center border-b px-4">
        <span className="text-sm font-semibold tracking-tight">NextGen CRM</span>
      </div>
      <nav className="flex-1 space-y-1 p-3">
        {navItems.map((item) => {
          const active =
            pathname === item.href || pathname.startsWith(item.href + "/");
          const Icon = item.icon;
          return (
            <Link
              key={item.href}
              href={item.href}
              className={cn(
                "flex items-center gap-2.5 rounded-md px-3 py-2 text-sm font-medium transition-colors",
                active
                  ? "bg-secondary text-secondary-foreground"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground"
              )}
            >
              <Icon className="size-4" />
              {item.label}
            </Link>
          );
        })}
      </nav>
      <div className="border-t p-3 text-xs text-muted-foreground">
        <kbd className="rounded border bg-background px-1.5 py-0.5 font-mono">
          Strg
        </kbd>{" "}
        +{" "}
        <kbd className="rounded border bg-background px-1.5 py-0.5 font-mono">
          K
        </kbd>{" "}
        für die Befehlspalette
      </div>
    </aside>
  );
}
