"use client";

import { NavLinks } from "./NavLinks";

export function Sidebar() {
  return (
    <aside className="hidden w-60 shrink-0 flex-col border-r bg-muted/20 md:flex">
      <div className="flex h-14 items-center border-b px-4">
        <span className="text-sm font-semibold tracking-tight">NextGen CRM</span>
      </div>
      <NavLinks />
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
