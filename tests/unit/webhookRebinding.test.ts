import assert from "node:assert/strict";
import dns from "node:dns";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { after, afterEach, before, describe, it, mock } from "node:test";
import { sendWebhook } from "../../src/server/workflow-engine/actions/sendWebhook";
import type { ActionExecutionContext } from "../../src/server/workflow-engine/types";

// Run with: npm run test:unit
// DNS rebinding (#39): the hostname resolves to a public address when the URL
// is validated and to a private one on every later lookup. The connection must
// go to the validated address only.
//
// Nothing leaves the machine: DNS is mocked, and net.connect is wrapped so it
// records the address the socket *would* connect to (resolved exactly like
// net does — options.lookup, else dns.lookup) and then connects to a local
// sink server instead.

const HOST = "rebind.qa-test.example";
const PUBLIC_IP = "93.184.216.34";
const PRIVATE_IP = "10.0.0.5";

type Addr = { address: string; family: number };

let sink: http.Server;
let sinkPort: number;
let lookups = 0;
let connectedTo: string[] = [];
let received = 0;

function rebindingAnswer(hostname: string): Addr[] {
  assert.equal(hostname, HOST, `unexpected DNS lookup for ${hostname}`);
  lookups += 1;
  return [{ address: lookups === 1 ? PUBLIC_IP : PRIVATE_IP, family: 4 }];
}

type LookupCb = (err: Error | null, address: string | Addr[], family?: number) => void;

function callbackLookup(hostname: string, options: unknown, cb?: LookupCb) {
  const callback = (typeof options === "function" ? options : cb) as LookupCb;
  const all = typeof options === "object" && options !== null && (options as { all?: boolean }).all;
  const addrs = rebindingAnswer(hostname);
  process.nextTick(() =>
    all ? callback(null, addrs) : callback(null, addrs[0].address, addrs[0].family)
  );
}

before(async () => {
  sink = http.createServer((req, res) => {
    received += 1;
    req.resume();
    req.on("end", () => res.end("ok"));
  });
  await new Promise<void>((resolve) => sink.listen(0, "127.0.0.1", resolve));
  sinkPort = (sink.address() as AddressInfo).port;
});

after(async () => {
  await new Promise<void>((resolve) => sink.close(() => resolve()));
});

afterEach(() => {
  mock.restoreAll();
});

function installFakeNetwork() {
  lookups = 0;
  connectedTo = [];
  received = 0;
  mock.method(dns.promises, "lookup", async (hostname: string) => rebindingAnswer(hostname));
  mock.method(dns, "lookup", callbackLookup);

  const realConnect = net.connect;
  mock.method(net, "connect", (...args: unknown[]) => {
    const opts = { ...(args[0] as net.NetConnectOpts & { lookup?: typeof dns.lookup }) };
    const host = (opts as { host?: string }).host ?? "";
    const socket = realConnect({ port: sinkPort, host: "127.0.0.1" });
    if (net.isIP(host)) {
      connectedTo.push(host);
      return socket;
    }
    // Resolve like net.connect would, but only record the result.
    const lookup = opts.lookup ?? dns.lookup;
    lookup(host, { all: true }, (err: Error | null, addrs: unknown) => {
      if (err) {
        connectedTo.push(`error:${err.message}`);
        return;
      }
      for (const a of addrs as Addr[]) connectedTo.push(a.address);
    });
    return socket;
  });
}

const ctx: ActionExecutionContext = {
  db: undefined as unknown as ActionExecutionContext["db"],
  workflowId: "QA-rebind",
  entity: "PERSON",
  entityId: "QA-contact",
  after: { id: "QA-contact" },
};

describe("sendWebhook DNS rebinding (#39)", () => {
  it("connects only to the address that passed validation", async () => {
    installFakeNetwork();
    const env = { NODE_ENV: process.env.NODE_ENV, WEBHOOK_ALLOWED_HOSTS: process.env.WEBHOOK_ALLOWED_HOSTS };
    // http target outside production, no allowlist: the plain SSRF path.
    (process.env as Record<string, string | undefined>).NODE_ENV = "development";
    delete process.env.WEBHOOK_ALLOWED_HOSTS;
    mock.method(console, "warn", () => {});
    try {
      await sendWebhook({ url: `http://${HOST}:${sinkPort}/qa-hook` }, ctx);
    } finally {
      Object.assign(process.env, env);
      if (env.WEBHOOK_ALLOWED_HOSTS === undefined) delete process.env.WEBHOOK_ALLOWED_HOSTS;
    }

    assert.ok(connectedTo.length > 0, "a connection was attempted");
    assert.ok(
      !connectedTo.includes(PRIVATE_IP),
      `connection went to the rebound private address: ${connectedTo.join(", ")}`
    );
    assert.deepEqual([...new Set(connectedTo)], [PUBLIC_IP]);
    assert.equal(received, 1, "the request reached the (fake) public target");
    assert.equal(lookups, 1, "DNS is asked once (validation); the connection reuses that answer");
  });
});
