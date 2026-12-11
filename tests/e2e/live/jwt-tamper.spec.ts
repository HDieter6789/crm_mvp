import { readFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import { expect, test, type APIRequestContext, type Browser } from "@playwright/test";
import { SignJWT, decodeJwt } from "jose";
import { SESSION_COOKIE_NAME } from "../../../src/server/auth/jwt";

// Querschnitt D: manipulated session JWTs (Nightly 2026-12-11).
// auth.spec.ts already covers a fully forged token (wrong signature, alg
// "none"). This spec starts from a REAL session token of the QA admin and
// tampers with it, and signs tokens with the real AUTH_SECRET whose claims do
// not match the database (#50: user must exist, `tv` must match, role comes
// from the DB). Only one UI login + reads; no logout (would revoke the shared
// admin's JWTs, #71), nothing is written to the live database.

const email = process.env.QA_TEST_USER_EMAIL;
const password = process.env.QA_TEST_USER_PASSWORD;
const PROBE_QUERY = "/api/trpc/dashboard.stats";

// AUTH_SECRET from the environment or the worktree's .env. Never print it.
function loadAuthSecret(): string | undefined {
  if (process.env.AUTH_SECRET) return process.env.AUTH_SECRET;
  try {
    return parseEnv(readFileSync(path.resolve(process.cwd(), ".env"), "utf8")).AUTH_SECRET || undefined;
  } catch {
    return undefined;
  }
}

const b64url = (s: string) => Buffer.from(s).toString("base64url");
const fromB64url = (s: string) => Buffer.from(s, "base64url").toString("utf8");

const cookieHeader = (token: string) => ({ cookie: `${SESSION_COOKIE_NAME}=${token}` });

async function expectUnauthorized(request: APIRequestContext, token: string, label: string) {
  const res = await request.get(PROBE_QUERY, { headers: cookieHeader(token), maxRedirects: 0 });
  expect(res.status(), `${label}: dashboard.stats → 401`).toBe(401);
  expect((await res.json())?.error?.json?.data?.code, `${label}: error code`).toBe("UNAUTHORIZED");

  const me = await request.get("/api/trpc/auth.me", { headers: cookieHeader(token), maxRedirects: 0 });
  expect(me.status(), `${label}: auth.me → 200`).toBe(200);
  expect((await me.json())?.result?.data?.json ?? null, `${label}: auth.me → keine Session`).toBeNull();
}

async function expectDashboardRedirectsToLogin(browser: Browser, baseURL: string, token: string, label: string) {
  const context = await browser.newContext({ baseURL });
  try {
    if (token) {
      await context.addCookies([
        { name: SESSION_COOKIE_NAME, value: token, url: baseURL, httpOnly: true, sameSite: "Lax" },
      ]);
    }
    const page = await context.newPage();
    const serverErrors: string[] = [];
    page.on("response", (r) => {
      if (r.status() >= 500) serverErrors.push(`${r.status()} ${r.url()}`);
    });
    await page.goto("/dashboard");
    await page.waitForURL((url) => url.pathname === "/login", { timeout: 20_000 });
    expect(new URL(page.url()).pathname, `${label}: /dashboard → /login`).toBe("/login");
    expect(serverErrors, `${label}: keine 5xx`).toEqual([]);
  } finally {
    await context.close();
  }
}

let realToken = "";

test.describe("manipulated session JWT", () => {
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async ({ browser, baseURL }) => {
    if (!email || !password) return;
    const context = await browser.newContext({ baseURL });
    try {
      const page = await context.newPage();
      await page.goto("/login");
      await page.locator("#email").fill(email);
      await page.locator("#password").fill(password);
      await page.getByRole("button", { name: "Anmelden" }).click();
      await page.waitForURL((url) => url.pathname === "/dashboard", { timeout: 20_000 });
      realToken = (await context.cookies()).find((c) => c.name === SESSION_COOKIE_NAME)?.value ?? "";
    } finally {
      await context.close();
    }
  });

  test.beforeEach(() => {
    test.skip(!email || !password, "QA_TEST_USER_EMAIL / QA_TEST_USER_PASSWORD not set");
    expect(realToken, "Login lieferte kein Session-Cookie").not.toBe("");
  });

  test("Positivkontrolle: unverändertes Login-Token → 200", async ({ request }) => {
    const res = await request.get(PROBE_QUERY, { headers: cookieHeader(realToken), maxRedirects: 0 });
    expect(res.status()).toBe(200);
  });

  test("Payload verändert (userId/tv/exp), Original-Signatur behalten → 401 + /login", async ({ request, browser, baseURL }) => {
    const [header, payload, signature] = realToken.split(".");
    const claims = JSON.parse(fromB64url(payload));
    const variants: Record<string, Record<string, unknown>> = {
      "role geändert": { ...claims, role: claims.role === "ADMIN" ? "SALES_REP" : "ADMIN" },
      "userId geändert": { ...claims, userId: `${claims.userId}x` },
      "tv erhöht": { ...claims, tv: Number(claims.tv) + 1 },
      "exp +10 Jahre": { ...claims, exp: Number(claims.exp) + 10 * 365 * 24 * 3600 },
    };
    for (const [label, tampered] of Object.entries(variants)) {
      const token = `${header}.${b64url(JSON.stringify(tampered))}.${signature}`;
      await expectUnauthorized(request, token, label);
    }
    await expectDashboardRedirectsToLogin(
      browser,
      baseURL!,
      `${header}.${b64url(JSON.stringify(variants["userId geändert"]))}.${signature}`,
      "userId geändert"
    );
  });

  test("Signatur beschädigt / abgeschnitten / Header-Austausch → 401", async ({ request }) => {
    const [header, payload, signature] = realToken.split(".");
    const flipped = signature.slice(0, -2) + (signature.at(-2) === "A" ? "B" : "A") + signature.at(-1);
    const variants: Record<string, string> = {
      "Signatur 1 Zeichen geändert": `${header}.${payload}.${flipped}`,
      "Signatur halbiert": `${header}.${payload}.${signature.slice(0, Math.floor(signature.length / 2))}`,
      "Signatur fehlt": `${header}.${payload}.`,
      "nur Header.Payload": `${header}.${payload}`,
      "alg none + echter Payload": `${b64url(JSON.stringify({ alg: "none", typ: "JWT" }))}.${payload}.`,
      "alg HS512-Header + HS256-Signatur": `${b64url(JSON.stringify({ alg: "HS512" }))}.${payload}.${signature}`,
    };
    for (const [label, token] of Object.entries(variants)) {
      await expectUnauthorized(request, token, label);
    }
  });

  test("Müll im Cookie (leer, 'abc', 'a.b.c', 10.000 Zeichen, Sonderzeichen) → 401/kein 5xx", async ({ request, browser, baseURL }) => {
    const variants: Record<string, string> = {
      abc: "abc",
      "a.b.c": "a.b.c",
      "10.000 Zeichen": "x".repeat(10_000),
      "10.000 Zeichen dreiteilig": `${"a".repeat(3000)}.${"b".repeat(4000)}.${"c".repeat(3000)}`,
      "JSON statt JWT": encodeURIComponent('{"userId":"x","role":"ADMIN"}'),
      "Prozent-Müll": "%E0%A4%A",
    };
    for (const [label, token] of Object.entries(variants)) {
      await expectUnauthorized(request, token, label);
    }
    // Empty cookie value: no session at all.
    const res = await request.get(PROBE_QUERY, { headers: { cookie: `${SESSION_COOKIE_NAME}=` }, maxRedirects: 0 });
    expect(res.status(), "leerer Cookie → 401").toBe(401);
    // Browsers cap a cookie at 4096 bytes, so the page check uses ~4 KB garbage.
    await expectDashboardRedirectsToLogin(browser, baseURL!, "x".repeat(4000), "4.000 Zeichen");
  });

  test.describe("mit echtem AUTH_SECRET signiert, Claims passen nicht zur DB (#50)", () => {
    let key: Uint8Array;
    let claims: Record<string, unknown>;
    const sign = (c: Record<string, unknown>, alg = "HS256") =>
      new SignJWT({ ...c }).setProtectedHeader({ alg }).setIssuedAt().setExpirationTime("5m").sign(key);

    test.beforeEach(async ({ request }) => {
      const secret = loadAuthSecret();
      test.skip(!secret, "AUTH_SECRET weder in process.env noch in .env verfügbar");
      key = new TextEncoder().encode(secret!);
      const { userId, email: claimEmail, name, role, tv } = decodeJwt(realToken);
      claims = { userId, email: claimEmail, name, role, tv };
      // Positive control: otherwise the server uses another secret and every 401 below is meaningless.
      const control = await request.get(PROBE_QUERY, { headers: cookieHeader(await sign(claims)), maxRedirects: 0 });
      test.skip(control.status() !== 200, "AUTH_SECRET der Test-Umgebung passt nicht zum laufenden Server");
    });

    test("nicht existierende userId → 401 + /login", async ({ request, browser, baseURL }) => {
      const token = await sign({ ...claims, userId: "qa-nonexistent-user-000000000000" });
      await expectUnauthorized(request, token, "unbekannte userId");
      await expectDashboardRedirectsToLogin(browser, baseURL!, token, "unbekannte userId");
    });

    test("falsche tokenVersion (tv) bzw. tv fehlt → 401", async ({ request }) => {
      await expectUnauthorized(request, await sign({ ...claims, tv: Number(claims.tv) + 1 }), "tv+1");
      await expectUnauthorized(request, await sign({ ...claims, tv: -1 }), "tv -1");
      const { tv: _tv, ...withoutTv } = claims;
      void _tv;
      await expectUnauthorized(request, await sign(withoutTv), "ohne tv");
      await expectUnauthorized(request, await sign({ ...claims, tv: String(claims.tv) }), "tv als String");
    });

    test("role-Claim manipuliert → Rolle kommt aus der DB, nicht aus dem Token", async ({ request }) => {
      const fakeRole = claims.role === "ADMIN" ? "SALES_REP" : "ADMIN";
      const token = await sign({ ...claims, role: fakeRole });
      const me = await request.get("/api/trpc/auth.me", { headers: cookieHeader(token), maxRedirects: 0 });
      expect(me.status()).toBe(200);
      const user = (await me.json())?.result?.data?.json;
      expect(user, "Session gültig (Signatur + tv stimmen)").not.toBeNull();
      expect(user.role, "auth.me liefert DB-Rolle").toBe(claims.role);
    });
  });
});
