"use client";

import { useRouter } from "next/navigation";
import { LogOut, Search } from "lucide-react";
import { trpc } from "@/lib/trpc/client";
import { Button } from "@/components/ui/button";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";

export function TopBar() {
  const router = useRouter();
  const me = trpc.auth.me.useQuery();
  const utils = trpc.useUtils();

  const logout = trpc.auth.logout.useMutation({
    onSuccess: async () => {
      await utils.auth.me.invalidate();
      router.push("/login");
      router.refresh();
    },
  });

  const initials = me.data?.name
    ? me.data.name
        .split(" ")
        .map((p) => p[0])
        .join("")
        .slice(0, 2)
        .toUpperCase()
    : "?";

  return (
    <header className="flex h-14 items-center justify-between border-b bg-background px-6">
      <button
        type="button"
        onClick={() =>
          document.dispatchEvent(
            new KeyboardEvent("keydown", { key: "k", ctrlKey: true })
          )
        }
        className="flex items-center gap-2 rounded-md border bg-muted/40 px-3 py-1.5 text-sm text-muted-foreground hover:bg-muted"
      >
        <Search className="size-3.5" />
        Suchen…
        <kbd className="ml-4 rounded border bg-background px-1 font-mono text-[10px]">
          Strg K
        </kbd>
      </button>

      <div className="flex items-center gap-3">
        {me.data && (
          <span className="text-sm text-muted-foreground">{me.data.name}</span>
        )}
        <Avatar className="size-7">
          <AvatarFallback className="text-xs">{initials}</AvatarFallback>
        </Avatar>
        <Button
          variant="ghost"
          size="icon"
          title="Abmelden"
          onClick={() => logout.mutate()}
        >
          <LogOut className="size-4" />
        </Button>
      </div>
    </header>
  );
}
