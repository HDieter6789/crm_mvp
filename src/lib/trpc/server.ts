import "server-only";
import { cache } from "react";
import { redirect } from "next/navigation";
import { appRouter } from "@/server/api/root";
import { createTRPCContext } from "@/server/api/trpc";

/**
 * Server-side tRPC caller for use directly inside React Server Components,
 * avoiding an extra HTTP round-trip to /api/trpc for the initial render.
 * `cache()` de-dupes context creation (one session lookup) per request.
 * Only used by protected pages: a missing or revoked session (#50 — the
 * middleware only checks the JWT signature) redirects to /login instead of
 * failing the render with UNAUTHORIZED.
 *
 * Usage in a Server Component:
 *   const api = await getServerApi();
 *   const people = await api.person.list();
 */
export const getServerApi = cache(async () => {
  const ctx = await createTRPCContext();
  if (!ctx.session) redirect("/login");
  return appRouter.createCaller(ctx);
});
