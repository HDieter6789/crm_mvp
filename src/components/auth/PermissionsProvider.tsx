"use client";

import { createContext, useContext } from "react";
import { Lock } from "lucide-react";
import { canManageConfig } from "@/lib/permissions";

interface Permissions {
  /** May change configuration: data model, workflows, integrations (#57). */
  canManageConfig: boolean;
}

const PermissionsContext = createContext<Permissions>({ canManageConfig: false });

/**
 * Hands the session role (resolved server-side in the dashboard layout) to
 * client components. UI hint only — the server enforces it via
 * `configProcedure`.
 */
export function PermissionsProvider({
  role,
  children,
}: {
  role: string;
  children: React.ReactNode;
}) {
  return (
    <PermissionsContext.Provider value={{ canManageConfig: canManageConfig(role) }}>
      {children}
    </PermissionsContext.Provider>
  );
}

export function usePermissions() {
  return useContext(PermissionsContext);
}

/** Shown instead of create/sync controls on config pages for non-admins. */
export function ReadOnlyNotice({ children }: { children: React.ReactNode }) {
  return (
    <div
      role="note"
      className="flex items-start gap-2 rounded-md border bg-muted/40 px-3 py-2 text-sm text-muted-foreground"
    >
      <Lock className="mt-0.5 size-4 shrink-0" />
      <span>{children}</span>
    </div>
  );
}
