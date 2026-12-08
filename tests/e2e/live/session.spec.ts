import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test, type APIRequestContext, type BrowserContext, type Page } from "@playwright/test";
import { parseEnv } from "node:util";
import { SignJWT, decodeJwt } from "jose";
import { SESSION_COOKIE_NAME, SESSION_MAX_AGE_SECONDS } from "../../../src/server/auth/jwt";

// Session lifecycle against a running server (BASE_URL): login cookie
// attributes, UI logout, expired JWT, reuse of a token after logout.
// Only logins/logouts and reads — nothing is written to the database.

const email = process.env.QA_TEST_USER_EMAIL;
const password = process.env.QA_TEST_USER_PASSWORD;

// Protected read procedure (see auth.spec.ts) used as the session probe.
const PROBE_QUERY = "/api/trpc/dashboard.stats";
// Clock skew / request latency allowed when comparing cookie expiry.
const EXPIRY_TOLERANCE_SECONDS = 60;

// AUTH_SECRET from the environment or the worktree's .env. Never print it.
function loadAuthSecret(): string | undefined {
  if (process.env.AUTH_SECRET) return process.env.AUTH_SECRET;
  try {
    return parseEnv(readFileSync(path.resolve(process.cwd(), ".env"), "utf8")).AUTH_SECRET || undefined;
  } catch {
    return undefined;
  }
}

async function loginViaUi(page: Page) {
  await page.goto("/login");
  await page.locator("#email").fill(email!);
  await page.locator("#password").fill(password!);
  await page.getByRole("button", { name: "Anmelden" }).click();
  await page.waitForURL((url) => url.pathname === "/dashboard", { timeout: 20_000 });
}

async function sessionCookie(context: BrowserContext) {
  return (await context.cookies()).find((c) => c.name === SESSION_COOKIE_NAME);
}

function cookieHeader(token: string) {
  return { cookie: `${SESSION_COOKIE_NAME}=${token}` };
}

function probe(request: APIRequestContext, token: string) {
  return request.get(PROBE_QUERY, { headers: cookieHeader(token), maxRedirects: 0 });
}

async function expectUnauthorized(request: APIRequestContext, token?: string) {
  const res = await request.get(PROBE_QUERY, {
    headers: token ? cookieHeader(token) : undefined,
    maxRedirects: 0,
  });
  expect(res.status(), "dashboard.stats should be 401").toBe(401);
  expect((await res.json())?.error?.json?.data?.code).toBe("UNAUTHORIZED");
}

async function expectDashboardRedirectsToLogin(page: Page) {
  await page.goto("/dashboard");
  await page.waitForURL((url) => url.pathname === "/login", { timeout: 20_000 });
  expect(new URL(page.url()).pathname).toBe("/login");
}

test.describe("session lifecycle", () => {
  test.beforeEach(() => {
    test.skip(!email || !password, "QA_TEST_USER_EMAIL / QA_TEST_USER_PASSWORD not set");
  });

  test("login sets httpOnly / SameSite=Lax / Path=/ cookie with bounded expiry", async ({ page }) => {
    const before = Math.floor(Date.now() / 1000);
    await loginViaUi(page);
    const after = Math.ceil(Date.now() / 1000);

    const cookie = await sessionCookie(page.context());
    expect(cookie, "session cookie present").toBeDefined();
    expect(cookie!.httpOnly).toBe(true);
    expect(cookie!.sameSite).toBe("Lax");
    expect(cookie!.path).toBe("/");
    // Persistent cookie (maxAge), not a session-only cookie (-1).
    expect(cookie!.expires).toBeGreaterThan(after);
    expect(cookie!.expires).toBeGreaterThanOrEqual(before + SESSION_MAX_AGE_SECONDS - EXPIRY_TOLERANCE_SECONDS);
    expect(cookie!.expires).toBeLessThanOrEqual(after + SESSION_MAX_AGE_SECONDS + EXPIRY_TOLERANCE_SECONDS);

    // The JWT inside must not outlive the cookie either.
    const { exp } = decodeJwt(cookie!.value);
    expect(exp).toBeDefined();
    expect(exp!).toBeLessThanOrEqual(after + SESSION_MAX_AGE_SECONDS + EXPIRY_TOLERANCE_SECONDS);
  });

  test("logout via TopBar clears cookie, /dashboard → /login, tRPC → 401", async ({ page }) => {
    await loginViaUi(page);
    expect(await sessionCookie(page.context()), "logged in").toBeDefined();

    await page.getByRole("button", { name: "Abmelden" }).click();
    await page.waitForURL((url) => url.pathname === "/login", { timeout: 20_000 });

    expect(await sessionCookie(page.context()), "cookie deleted").toBeUndefined();
    await expectDashboardRedirectsToLogin(page);
    // page.request shares the browser context's (now empty) cookie jar.
    await expectUnauthorized(page.request);
  });

  test("expired JWT signed with the real secret → 401 and /login", async ({ browser, page, request, baseURL }) => {
    const secret = loadAuthSecret();
    test.skip(!secret, "AUTH_SECRET weder in process.env noch in .env verfügbar – Token kann nicht signiert werden");
    const key = new TextEncoder().encode(secret!);

    // Take the claim structure from a real session (userId/email/name/role
    // and tv = User.tokenVersion, without which a token is rejected, #50).
    await loginViaUi(page);
    const realToken = (await sessionCookie(page.context()))!.value;
    const { userId, email: claimEmail, name, role, tv } = decodeJwt(realToken);
    const claims = { userId, email: claimEmail, name, role, tv };

    const now = Math.floor(Date.now() / 1000);
    const sign = (iat: number, exp: number) =>
      new SignJWT({ ...claims }).setProtectedHeader({ alg: "HS256" }).setIssuedAt(iat).setExpirationTime(exp).sign(key);

    // Positive control: a valid token with the same secret must be accepted,
    // otherwise the server uses a different secret and the 401 below is meaningless.
    const control = await probe(request, await sign(now, now + 300));
    test.skip(control.status() !== 200, "AUTH_SECRET aus Test-Umgebung passt nicht zum laufenden Server");

    const expired = await sign(now - 2 * SESSION_MAX_AGE_SECONDS, now - 3600);
    await expectUnauthorized(request, expired);

    const context = await browser.newContext({ baseURL });
    try {
      await context.addCookies([
        { name: SESSION_COOKIE_NAME, value: expired, url: baseURL!, httpOnly: true, sameSite: "Lax" },
      ]);
      await expectDashboardRedirectsToLogin(await context.newPage());
    } finally {
      await context.close();
    }
  });

  test("old cookie value is rejected after logout", async ({ page, request }) => {
    // #50 (JWT-Widerruf): logout bumps User.tokenVersion, so the old token's
    // `tv` claim no longer matches and the server rejects it.
    await loginViaUi(page);
    const oldToken = (await sessionCookie(page.context()))!.value;

    await page.getByRole("button", { name: "Abmelden" }).click();
    await page.waitForURL((url) => url.pathname === "/login", { timeout: 20_000 });
    expect(await sessionCookie(page.context()), "cookie deleted").toBeUndefined();

    await expectUnauthorized(request, oldToken);
  });
});
