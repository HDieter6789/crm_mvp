import { SignJWT, jwtVerify } from "jose";

// Minimal, dependency-light auth: a signed JWT stored in an httpOnly cookie.
//
// Why not NextAuth/Auth.js here: this project pins Next.js 16 / React 19,
// which are very recent, and a hand-rolled `jose`-based session is a small,
// fully-understood surface (sign + verify) that has no version-compatibility
// risk with those. It is deliberately simple (no refresh tokens, no OAuth
// providers, no email flows) — see README.md "Auth-Ansatz" for the rationale
// and what a production setup would add (short-lived access token + refresh
// token rotation, or swapping this module for NextAuth/Auth.js once it has
// stable Next 16 support).

export const SESSION_COOKIE_NAME = "nextgen_crm_session";
const SESSION_DURATION_SECONDS = 60 * 60 * 24 * 7; // 7 days

function getSecretKey() {
  const secret = process.env.AUTH_SECRET;
  if (!secret) {
    throw new Error(
      "AUTH_SECRET environment variable is not set. See .env.example."
    );
  }
  return new TextEncoder().encode(secret);
}

export interface SessionPayload {
  userId: string;
  email: string;
  name: string;
  role: string;
  /**
   * User.tokenVersion at login, signed as the `tv` claim. A token whose `tv`
   * no longer matches the database (logout bumps it) is rejected, see
   * ./verify.ts (#50). Tokens without `tv` (issued before #50) are invalid.
   */
  tokenVersion: number;
}

export async function signSessionToken(
  payload: SessionPayload
): Promise<string> {
  const { tokenVersion, ...claims } = payload;
  return new SignJWT({ ...claims, tv: tokenVersion })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime(`${SESSION_DURATION_SECONDS}s`)
    .sign(getSecretKey());
}

/**
 * Checks signature, expiry and claim shape only — NOT revocation. Use
 * `getSession()` (./session.ts), which also checks `tv` against the DB.
 */
export async function verifySessionToken(
  token: string
): Promise<SessionPayload | null> {
  try {
    const { payload } = await jwtVerify(token, getSecretKey());
    if (
      typeof payload.userId === "string" &&
      typeof payload.email === "string" &&
      typeof payload.name === "string" &&
      typeof payload.role === "string" &&
      Number.isInteger(payload.tv)
    ) {
      return {
        userId: payload.userId,
        email: payload.email,
        name: payload.name,
        role: payload.role,
        tokenVersion: payload.tv as number,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export const SESSION_MAX_AGE_SECONDS = SESSION_DURATION_SECONDS;
