import { NextResponse, type NextRequest } from "next/server";
import { jwtVerify } from "jose";
import { SESSION_COOKIE_NAME } from "@/server/auth/jwt";

// Lightweight route protection: redirects to /login when there's no valid
// session cookie. Runs on the Edge runtime, so it re-verifies the JWT
// directly with `jose` rather than importing server/auth/session.ts (which
// pulls in Prisma/Node APIs not available on the Edge).
export async function middleware(req: NextRequest) {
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
    "/sequences/:path*",
    "/workflows/:path*",
    "/smart-views/:path*",
    "/settings/:path*",
  ],
};
