/**
 * Role model for configuration (#57): data model (custom fields/objects),
 * validation rules, workflows and integrations. Single source for the server
 * gate (`configProcedure` in src/server/api/trpc.ts) and the UI (nav, settings
 * pages) — to let e.g. SALES_MANAGER configure too, add the role here.
 *
 * SALES_MANAGER is deliberately not included until the founders confirm it.
 * Client-safe: no server imports.
 */
export const CONFIG_ROLES: readonly string[] = ["ADMIN"];

export function canManageConfig(role: string | null | undefined): boolean {
  return role != null && CONFIG_ROLES.includes(role);
}

export const CONFIG_FORBIDDEN_MESSAGE =
  "Nur Administratoren dürfen die Konfiguration ändern.";
