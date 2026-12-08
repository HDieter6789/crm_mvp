import { type SessionPayload, verifySessionToken } from "./jwt";

/** The one per-request lookup: `select id, role, tokenVersion from "User"`. */
export interface SessionUserLookup {
  user: {
    findUnique(args: {
      where: { id: string };
      select: { id: true; role: true; tokenVersion: true };
    }): Promise<{ id: string; role: string; tokenVersion: number } | null>;
  };
}

/**
 * Full session check for a raw cookie value (#50): valid signature/expiry,
 * the user still exists and the token's `tv` equals User.tokenVersion.
 * Anything else → null (treated as logged out). The role is taken from the
 * database, so a changed role applies immediately. No caching on purpose —
 * a revocation must take effect on the very next request.
 */
export async function resolveSession(
  token: string | undefined,
  db: SessionUserLookup
): Promise<SessionPayload | null> {
  if (!token) return null;
  const payload = await verifySessionToken(token);
  if (!payload) return null;

  const user = await db.user.findUnique({
    where: { id: payload.userId },
    select: { id: true, role: true, tokenVersion: true },
  });
  if (!user || user.tokenVersion !== payload.tokenVersion) return null;

  return { ...payload, role: user.role };
}
