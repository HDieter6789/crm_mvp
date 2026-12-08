import { cache } from "react";
import { cookies } from "next/headers";
import { db } from "@/server/db";
import { SESSION_COOKIE_NAME, type SessionPayload } from "./jwt";
import { resolveSession } from "./verify";

/**
 * Reads the session cookie for the current request and verifies it,
 * including the revocation check against User.tokenVersion (#50). Safe to
 * call from Server Components, Route Handlers, and tRPC context creation.
 * This (not middleware.ts, which only checks the signature) is the
 * authoritative check — every data access must go through it.
 *
 * `cache()` only de-dupes within one React render pass (layout + page share
 * one lookup); Route Handlers and later requests always hit the database,
 * so a revocation applies on the next request.
 */
export const getSession = cache(async (): Promise<SessionPayload | null> => {
  const cookieStore = await cookies();
  return resolveSession(cookieStore.get(SESSION_COOKIE_NAME)?.value, db);
});
