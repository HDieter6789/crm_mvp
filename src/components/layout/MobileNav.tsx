"use client";

import { useState } from "react";
import { usePathname } from "next/navigation";
import { Menu } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { NavLinks } from "./NavLinks";

/**
 * Burger menu for viewports below md, where the Sidebar is hidden (#51).
 * Base UI's dialog provides the focus trap, Escape / outside-click closing and
 * returns focus to the trigger.
 */
export function MobileNav() {
  const pathname = usePathname();
  // Remember on which path the sheet was opened: any route change (link
  // click, back button) closes it without an effect.
  const [openOn, setOpenOn] = useState<string | null>(null);
  const open = openOn === pathname;

  return (
    <Sheet
      open={open}
      onOpenChange={(next) => setOpenOn(next ? pathname : null)}
    >
      <SheetTrigger
        render={
          <Button
            variant="ghost"
            size="icon"
            className="md:hidden"
            aria-label="Navigation öffnen"
          />
        }
      >
        <Menu className="size-5" />
      </SheetTrigger>
      <SheetContent side="left" className="w-64 gap-0 p-0">
        <SheetHeader className="h-14 justify-center border-b">
          <span className="text-sm font-semibold tracking-tight">
            NextGen CRM
          </span>
          <SheetTitle className="sr-only">Navigation</SheetTitle>
        </SheetHeader>
        <NavLinks onNavigate={() => setOpenOn(null)} />
      </SheetContent>
    </Sheet>
  );
}
