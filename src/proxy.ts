import { NextResponse, type NextRequest } from "next/server";
import { jwtVerify } from "jose";
import { SESSION_COOKIE_NAME } from "@/server/auth/jwt";

// Lightweight route protection (Next.js 16 Proxy, formerly middleware.ts):
// redirects to /login when there's no valid session cookie. It only checks
// the JWT signature with `jose` and deliberately does not import
// server/auth/session.ts: Proxy should stay a fast, DB-free optimistic check.
// The revocation check (User.tokenVersion, #50) happens in the dashboard
// layout and in every tRPC procedure.
export async function proxy(req: NextRequest) {
  const token = req.cookies.get(SESSION_COOKIE_NAME)?.value;
  const secret = process.env.AUTH_SECRET;

  let authenticated = false;
  if (token && secret) {
    try {
      await jwtVerify(token, new TextEncoder().encode(secret));
      authenticated = true;
    } catch {
      authenticated = false;
    }
  }

  if (!authenticated) {
    const loginUrl = new URL("/login", req.url);
    loginUrl.searchParams.set("from", req.nextUrl.pathname);
    return NextResponse.redirect(loginUrl);
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    "/dashboard/:path*",
    "/contacts/:path*",
    "/deals/:path*",
    "/tasks/:path*",
    "/sequences/:path*",
    "/workflows/:path*",
    "/smart-views/:path*",
    "/settings/:path*",
  ],
};
