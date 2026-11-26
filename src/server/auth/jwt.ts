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
}

export async function signSessionToken(
  payload: SessionPayload
): Promise<string> {
  return new SignJWT({ ...payload })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime(`${SESSION_DURATION_SECONDS}s`)
    .sign(getSecretKey());
}

export async function verifySessionToken(
  token: string
): Promise<SessionPayload | null> {
  try {
    const { payload } = await jwtVerify(token, getSecretKey());
    if (
      typeof payload.userId === "string" &&
      typeof payload.email === "string" &&
      typeof payload.name === "string" &&
      typeof payload.role === "string"
    ) {
      return {
        userId: payload.userId,
        email: payload.email,
        name: payload.name,
        role: payload.role,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export const SESSION_MAX_AGE_SECONDS = SESSION_DURATION_SECONDS;
