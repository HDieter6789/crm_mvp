import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  assertSafeWebhookUrl,
  createPinnedLookup,
  resolveSafeWebhookTarget,
  isBlockedAddress,
  parseAllowedHosts,
  WebhookUrlError,
  type LookupFn,
} from "../../src/server/workflow-engine/webhookUrl";

// Run with: npm run test:unit
// DNS is always mocked — these tests never touch the network.

const dns = (map: Record<string, string[]>): LookupFn => async (hostname) => {
  const addrs = map[hostname];
  if (!addrs) throw Object.assign(new Error(`ENOTFOUND ${hostname}`), { code: "ENOTFOUND" });
  return addrs.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
};
const noDns: LookupFn = async (hostname) => {
  throw new Error(`unexpected DNS lookup for ${hostname}`);
};

const dev = { NODE_ENV: "development" };
const prod = { NODE_ENV: "production" };

async function rejects(url: string, opts: Parameters<typeof assertSafeWebhookUrl>[1], pattern: RegExp) {
  await assert.rejects(assertSafeWebhookUrl(url, opts), (err: unknown) => {
    assert.ok(err instanceof WebhookUrlError, `expected WebhookUrlError, got ${String(err)}`);
    assert.match(err.message, pattern);
    return true;
  });
}

describe("isBlockedAddress", () => {
  const blocked = [
    "127.0.0.1", "127.1.2.3", "10.0.0.1", "10.255.255.255", "172.16.0.1", "172.31.255.255",
    "192.168.1.1", "169.254.169.254", "169.254.0.1", "0.0.0.0", "0.1.2.3", "100.64.0.1",
    "100.127.255.255", "224.0.0.1", "239.255.255.250", "255.255.255.255",
    "::", "::1", "fc00::1", "fd12:3456::1", "fe80::1", "febf::1", "ff02::1",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:169.254.169.254", "::ffff:a00:1",
    "0:0:0:0:0:ffff:c0a8:0101", "64:ff9b::a9fe:a9fe", "fe80::1%eth0",
  ];
  const allowed = [
    "8.8.8.8", "1.1.1.1", "93.184.216.34", "172.15.255.255", "172.32.0.1", "100.63.255.255",
    "100.128.0.1", "169.253.255.255", "2606:4700:4700::1111", "2a00:1450:4001::200e",
    "::ffff:8.8.8.8",
  ];
  for (const ip of blocked) it(`blocks ${ip}`, () => assert.equal(isBlockedAddress(ip), true));
  for (const ip of allowed) it(`allows ${ip}`, () => assert.equal(isBlockedAddress(ip), false));
  it("treats non-IPs as blocked", () => assert.equal(isBlockedAddress("example.com"), true));
});

describe("parseAllowedHosts", () => {
  it("parses host, host:port and bracketed IPv6", () => {
    assert.deepEqual(parseAllowedHosts(" 127.0.0.1:4999, Hooks.Example.com ,[::1]:8080,[::1], "), [
      { host: "127.0.0.1", port: "4999" },
      { host: "hooks.example.com", port: null },
      { host: "::1", port: "8080" },
      { host: "::1", port: null },
    ]);
  });
  it("returns [] for empty/undefined", () => {
    assert.deepEqual(parseAllowedHosts(undefined), []);
    assert.deepEqual(parseAllowedHosts(""), []);
  });
});

describe("assertSafeWebhookUrl", () => {
  it("allows a public https host after DNS resolution", async () => {
    const url = await assertSafeWebhookUrl("https://hooks.example.com/x", {
      env: prod,
      lookup: dns({ "hooks.example.com": ["93.184.216.34", "2606:2800:220:1::1"] }),
    });
    assert.equal(url.hostname, "hooks.example.com");
  });

  it("allows public http outside production", async () => {
    await assertSafeWebhookUrl("http://hooks.example.com/x", {
      env: dev,
      lookup: dns({ "hooks.example.com": ["93.184.216.34"] }),
    });
  });

  it("rejects http in production", async () => {
    await rejects("http://hooks.example.com/x", { env: prod, lookup: noDns }, /https/);
  });

  it("rejects non-http schemes and garbage", async () => {
    await rejects("ftp://example.com/", { env: dev, lookup: noDns }, /http:\/\/ oder https:\/\//);
    await rejects("file:///etc/passwd", { env: dev, lookup: noDns }, /http:\/\/ oder https:\/\//);
    await rejects("gopher://127.0.0.1:6379/", { env: dev, lookup: noDns }, /http:\/\/ oder https:\/\//);
    await rejects("not a url", { env: dev, lookup: noDns }, /keine gültige URL/);
  });

  it("rejects credentials in the URL", async () => {
    await rejects("https://user:pw@hooks.example.com/", { env: dev, lookup: noDns }, /Zugangsdaten/);
    await rejects("https://user@hooks.example.com/", { env: dev, lookup: noDns }, /Zugangsdaten/);
  });

  it("rejects literal internal IPs without DNS", async () => {
    for (const url of [
      "http://127.0.0.1:5432/",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.5/",
      "http://192.168.0.1/",
      "http://172.20.0.1/",
      "http://100.64.1.1/",
      "http://0.0.0.0:3157/",
      "http://[::1]/",
      "http://[fd00::1]/",
      "http://[fe80::1]/",
      "http://[::ffff:127.0.0.1]/",
      "http://[::ffff:169.254.169.254]/",
      // Alternative IPv4 notations are normalised by the URL parser.
      "http://2130706433/",
      "http://0x7f.1/",
      "http://017700000001/",
    ]) {
      await rejects(url, { env: dev, lookup: noDns }, /nicht erlaubt/);
    }
  });

  it("rejects localhost names without DNS", async () => {
    await rejects("http://localhost:4999/", { env: dev, lookup: noDns }, /nicht erlaubt/);
    await rejects("http://api.localhost./", { env: dev, lookup: noDns }, /nicht erlaubt/);
  });

  it("rejects a hostname that resolves to a private IP (mocked DNS)", async () => {
    await rejects(
      "https://internal.example.com/hook",
      { env: prod, lookup: dns({ "internal.example.com": ["10.1.2.3"] }) },
      /internal\.example\.com.*nicht erlaubt/
    );
    await rejects(
      "https://metadata.example.com/",
      { env: prod, lookup: dns({ "metadata.example.com": ["169.254.169.254"] }) },
      /nicht erlaubt/
    );
    await rejects(
      "https://v6.example.com/",
      { env: prod, lookup: dns({ "v6.example.com": ["::ffff:192.168.1.10"] }) },
      /nicht erlaubt/
    );
  });

  it("rejects if any resolved address is private", async () => {
    await rejects(
      "https://mixed.example.com/",
      { env: prod, lookup: dns({ "mixed.example.com": ["93.184.216.34", "127.0.0.1"] }) },
      /nicht erlaubt/
    );
  });

  it("rejects unresolvable hosts", async () => {
    await rejects("https://nx.example.com/", { env: prod, lookup: dns({}) }, /nicht aufgelöst/);
    await rejects(
      "https://empty.example.com/",
      { env: prod, lookup: dns({ "empty.example.com": [] }) },
      /nicht aufgelöst/
    );
  });

  it("WEBHOOK_ALLOWED_HOSTS host:port allows exactly that port", async () => {
    const env = { ...dev, WEBHOOK_ALLOWED_HOSTS: "127.0.0.1:4999" };
    const url = await assertSafeWebhookUrl("http://127.0.0.1:4999/qa-wf", { env, lookup: noDns });
    assert.equal(url.port, "4999");
    await rejects("http://127.0.0.1:5432/", { env, lookup: noDns }, /nicht erlaubt/);
    await rejects("http://127.0.0.1/", { env, lookup: noDns }, /nicht erlaubt/);
  });

  it("WEBHOOK_ALLOWED_HOSTS host allows any port, default ports match host:port", async () => {
    const env = { ...dev, WEBHOOK_ALLOWED_HOSTS: "erp.internal, [::1]:443" };
    await assertSafeWebhookUrl("http://ERP.internal:8080/x", { env, lookup: noDns });
    await assertSafeWebhookUrl("https://[::1]/x", { env, lookup: noDns });
    await rejects("http://[::1]/x", { env, lookup: noDns }, /nicht erlaubt/);
  });

  it("WEBHOOK_ALLOWED_HOSTS also permits http in production (next start), only for that entry", async () => {
    const env = { ...prod, WEBHOOK_ALLOWED_HOSTS: "127.0.0.1:4999" };
    await assertSafeWebhookUrl("http://127.0.0.1:4999/qa-wf", { env, lookup: noDns });
    await rejects(
      "http://hooks.example.com/",
      { env, lookup: dns({ "hooks.example.com": ["93.184.216.34"] }) },
      /https/
    );
  });

  it("WEBHOOK_ALLOWED_HOSTS does not bypass the scheme or credential rules", async () => {
    const env = { ...prod, WEBHOOK_ALLOWED_HOSTS: "127.0.0.1:4999" };
    await rejects("ftp://127.0.0.1:4999/", { env, lookup: noDns }, /http:\/\/ oder https:\/\//);
    await rejects("https://a:b@127.0.0.1:4999/", { env, lookup: noDns }, /Zugangsdaten/);
  });
});

describe("resolveSafeWebhookTarget", () => {
  it("returns the validated addresses for DNS hosts", async () => {
    const t = await resolveSafeWebhookTarget("https://hooks.example.com/x", {
      env: prod,
      lookup: dns({ "hooks.example.com": ["93.184.216.34", "2606:2800:220:1::1"] }),
    });
    assert.deepEqual(t.addresses, [
      { address: "93.184.216.34", family: 4 },
      { address: "2606:2800:220:1::1", family: 6 },
    ]);
  });
  it("does not pin IP literals or allowlisted hosts", async () => {
    const env = { ...prod, WEBHOOK_ALLOWED_HOSTS: "127.0.0.1:4999" };
    assert.equal((await resolveSafeWebhookTarget("https://8.8.8.8/", { env, lookup: noDns })).addresses, null);
    assert.equal((await resolveSafeWebhookTarget("http://127.0.0.1:4999/x", { env, lookup: noDns })).addresses, null);
  });
});

describe("createPinnedLookup", () => {
  type Res = { err: NodeJS.ErrnoException | null; address: unknown; family?: number };
  const call = (fn: ReturnType<typeof createPinnedLookup>, host: string, opts: object) =>
    new Promise<Res>((resolve) => fn(host, opts, (err, address, family) => resolve({ err, address, family })));
  const pinned = [
    { address: "93.184.216.34", family: 4 },
    { address: "2606:2800:220:1::1", family: 6 },
  ];

  it("answers only with the pinned addresses (all and single form)", async () => {
    const fn = createPinnedLookup("Hooks.Example.com", pinned);
    assert.deepEqual((await call(fn, "hooks.example.com", { all: true })).address, pinned);
    const single = await call(fn, "hooks.example.com", {});
    assert.equal(single.address, "93.184.216.34");
    assert.equal(single.family, 4);
    assert.equal((await call(fn, "hooks.example.com", { family: 6 })).address, "2606:2800:220:1::1");
  });
  it("re-checks every address against the blocklist", async () => {
    const fn = createPinnedLookup("hooks.example.com", [
      { address: "10.0.0.5", family: 4 },
      { address: "93.184.216.34", family: 4 },
    ]);
    assert.deepEqual((await call(fn, "hooks.example.com", { all: true })).address, [
      { address: "93.184.216.34", family: 4 },
    ]);
    const onlyPrivate = createPinnedLookup("hooks.example.com", [{ address: "169.254.169.254", family: 4 }]);
    assert.match((await call(onlyPrivate, "hooks.example.com", { all: true })).err?.message ?? "", /keine erlaubte Adresse/);
  });
  it("refuses other hostnames", async () => {
    const fn = createPinnedLookup("hooks.example.com", pinned);
    assert.match((await call(fn, "evil.example.com", { all: true })).err?.message ?? "", /unerwarteter Host/);
  });
});
