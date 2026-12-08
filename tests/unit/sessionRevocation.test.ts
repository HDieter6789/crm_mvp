import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { SignJWT } from "jose";
import { signSessionToken, verifySessionToken } from "../../src/server/auth/jwt";
import { resolveSession, type SessionUserLookup } from "../../src/server/auth/verify";

// Run with: npm run test:unit
// #50: a JWT is only accepted while its `tv` claim equals User.tokenVersion;
// logout bumps the version, so old cookie values stop working. DB is mocked.

const TEST_SECRET = "unit-test-secret-not-used-anywhere-else-0123456789";
const claims = { userId: "user-50", email: "qa@example.com", name: "QA", role: "SALES_REP" };

before(() => {
  process.env.AUTH_SECRET = TEST_SECRET;
});

type Row = { id: string; role: string; tokenVersion: number } | null;

function mockDb(row: Row) {
  const calls: unknown[] = [];
  const db: SessionUserLookup = {
    user: {
      findUnique: async (args) => {
        calls.push(args);
        return row;
      },
    },
  };
  return { db, calls };
}

describe("resolveSession (#50)", () => {
  it("accepts a token whose tv matches User.tokenVersion, with a single small lookup", async () => {
    const token = await signSessionToken({ ...claims, tokenVersion: 3 });
    const { db, calls } = mockDb({ id: "user-50", role: "SALES_REP", tokenVersion: 3 });

    const session = await resolveSession(token, db);

    assert.deepEqual(session, { ...claims, tokenVersion: 3 });
    assert.deepEqual(calls, [
      { where: { id: "user-50" }, select: { id: true, role: true, tokenVersion: true } },
    ]);
  });

  it("rejects a token with an outdated tv (after logout)", async () => {
    const token = await signSessionToken({ ...claims, tokenVersion: 3 });
    const { db } = mockDb({ id: "user-50", role: "SALES_REP", tokenVersion: 4 });
    assert.equal(await resolveSession(token, db), null);
  });

  it("rejects a token without tv (issued before #50) without querying the DB", async () => {
    const legacy = await new SignJWT({ ...claims })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode(TEST_SECRET));
    const { db, calls } = mockDb({ id: "user-50", role: "SALES_REP", tokenVersion: 0 });

    assert.equal(await verifySessionToken(legacy), null);
    assert.equal(await resolveSession(legacy, db), null);
    assert.equal(calls.length, 0);
  });

  it("rejects a token whose user was deleted", async () => {
    const token = await signSessionToken({ ...claims, tokenVersion: 0 });
    const { db } = mockDb(null);
    assert.equal(await resolveSession(token, db), null);
  });

  it("rejects missing and badly signed tokens without querying the DB", async () => {
    const forged = await new SignJWT({ ...claims, tv: 0 })
      .setProtectedHeader({ alg: "HS256" })
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode("some-other-secret-0123456789abcdef"));
    const { db, calls } = mockDb({ id: "user-50", role: "SALES_REP", tokenVersion: 0 });

    assert.equal(await resolveSession(undefined, db), null);
    assert.equal(await resolveSession(forged, db), null);
    assert.equal(calls.length, 0);
  });

  it("takes the role from the database, not from the token", async () => {
    const token = await signSessionToken({ ...claims, role: "ADMIN", tokenVersion: 1 });
    const { db } = mockDb({ id: "user-50", role: "SALES_REP", tokenVersion: 1 });
    assert.equal((await resolveSession(token, db))?.role, "SALES_REP");
  });

  it("signs tokenVersion as the `tv` claim", async () => {
    const token = await signSessionToken({ ...claims, tokenVersion: 7 });
    const body = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
    assert.equal(body.tv, 7);
    assert.equal(body.tokenVersion, undefined);
  });
});
