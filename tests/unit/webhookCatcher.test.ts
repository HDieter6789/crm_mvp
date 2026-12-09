import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, afterEach, describe, it } from "node:test";

// Run with: npm run test:unit
// QA webhook catcher (#56): scripts/webhook-catcher.mjs must bind to loopback
// only, log every request, clean up its PID file and never outlive a QA run.
// Every catcher here uses port 0 and its own temp log/PID file — port 4999 and
// /tmp/webhook-catcher.* may belong to a real catcher and are never touched.

const SCRIPT = path.resolve(__dirname, "../../scripts/webhook-catcher.mjs");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "webhook-catcher-test-"));
const children = new Set<ChildProcess>();

type Catcher = { child: ChildProcess; host: string; port: number; log: string; pidfile: string };

function tmpPaths() {
  const dir = fs.mkdtempSync(path.join(tmpRoot, "run-"));
  return { log: path.join(dir, "catcher.log"), pidfile: path.join(dir, "catcher.pid") };
}

function run(args: string[]): ChildProcess {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("WEBHOOK_CATCHER_")) delete env[k];
  const child = spawn(process.execPath, [SCRIPT, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
  children.add(child);
  child.on("exit", () => children.delete(child));
  return child;
}

function exited(child: ChildProcess, timeoutMs = 5000): Promise<{ code: number | null; out: string }> {
  let out = "";
  child.stdout?.on("data", (d) => (out += d));
  child.stderr?.on("data", (d) => (out += d));
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null) return resolve({ code: child.exitCode, out });
    const t = setTimeout(() => reject(new Error(`process did not exit within ${timeoutMs} ms: ${out}`)), timeoutMs);
    child.on("exit", (code) => {
      clearTimeout(t);
      resolve({ code, out });
    });
  });
}

function start(extra: string[] = []): Promise<Catcher> {
  const { log, pidfile } = tmpPaths();
  const child = run(["--port", "0", "--log", log, "--pidfile", pidfile, ...extra]);
  return new Promise((resolve, reject) => {
    let out = "";
    const t = setTimeout(() => reject(new Error(`catcher did not start: ${out}`)), 5000);
    const onData = (d: Buffer) => {
      out += d;
      const m = /listening on http:\/\/([^\s/]+):(\d+)/.exec(out);
      if (m) {
        clearTimeout(t);
        resolve({ child, host: m[1], port: Number(m[2]), log, pidfile });
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", (d) => (out += d));
    child.on("exit", (code) => {
      clearTimeout(t);
      reject(new Error(`catcher exited with ${code}: ${out}`));
    });
  });
}

function connects(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host, port, timeout: 1000 });
    s.once("connect", () => (s.destroy(), resolve(true)));
    s.once("timeout", () => (s.destroy(), resolve(false)));
    s.once("error", () => resolve(false));
  });
}

function post(port: number, urlPath: string, body: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: urlPath, method: "POST" }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

function externalIPv4(): string | undefined {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) if (a.family === "IPv4" && !a.internal) return a.address;
  }
  return undefined;
}

afterEach(() => {
  for (const c of children) c.kill("SIGKILL");
});

after(() => {
  for (const c of children) c.kill("SIGKILL");
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("webhook-catcher", () => {
  it("binds to 127.0.0.1 only and writes a PID file", async (t) => {
    const c = await start();
    assert.equal(c.host, "127.0.0.1");
    assert.notEqual(c.port, 4999);
    assert.equal(fs.readFileSync(c.pidfile, "utf8").trim(), String(c.child.pid));
    assert.equal(await connects("127.0.0.1", c.port), true);
    const ext = externalIPv4();
    if (!ext) return t.skip("no non-loopback IPv4 interface on this host");
    assert.equal(await connects(ext, c.port), false, `catcher reachable via ${ext}`);
  });

  it("logs method, URL and body of a POST and answers 200 ok", async () => {
    const c = await start();
    const body = JSON.stringify({ dealId: "qa-deal-1", amount: 42 });
    const res = await post(c.port, "/qa-wf?x=1", body);
    assert.equal(res.status, 200);
    assert.equal(res.text, "ok");
    const lines = fs.readFileSync(c.log, "utf8").trim().split("\n");
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^\d{4}-\d{2}-\d{2}T\S+Z POST \/qa-wf\?x=1 /);
    assert.ok(lines[0].endsWith(` ${body}`), lines[0]);
  });

  it("rejects bodies over 1 MB with 413", async () => {
    const c = await start();
    const res = await post(c.port, "/big", "x".repeat(1024 * 1024 + 1));
    assert.equal(res.status, 413);
  });

  for (const host of ["0.0.0.0", "::", "192.168.1.10"]) {
    it(`refuses non-loopback host ${host}`, async () => {
      const { log, pidfile } = tmpPaths();
      const { code, out } = await exited(run(["--host", host, "--port", "0", "--log", log, "--pidfile", pidfile]));
      assert.notEqual(code, 0);
      assert.doesNotMatch(out, /listening on/);
      assert.equal(fs.existsSync(pidfile), false);
    });
  }

  it("terminates itself after --ttl and removes the PID file", async () => {
    const c = await start(["--ttl", "1"]);
    assert.equal(fs.existsSync(c.pidfile), true);
    const { code } = await exited(c.child, 5000);
    assert.equal(code, 0);
    assert.equal(fs.existsSync(c.pidfile), false);
  });

  it("terminates when --parent-pid is gone", async () => {
    const parent = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    children.add(parent);
    const c = await start(["--parent-pid", String(parent.pid)]);
    parent.kill("SIGKILL");
    const { code } = await exited(c.child, 10000);
    assert.equal(code, 0);
    assert.equal(fs.existsSync(c.pidfile), false);
  });

  it("stop terminates a running catcher and removes the PID file", async () => {
    const c = await start();
    const done = exited(c.child, 5000);
    const stop = await exited(run(["stop", "--pidfile", c.pidfile]));
    assert.equal(stop.code, 0, stop.out);
    await done;
    assert.equal(fs.existsSync(c.pidfile), false);
  });

  it("stop reports cleanly when nothing is running", async () => {
    const { pidfile } = tmpPaths();
    const stop = await exited(run(["stop", "--pidfile", pidfile]));
    assert.equal(stop.code, 0, stop.out);
    assert.match(stop.out, /no webhook-catcher running/i);
  });

  it("stop refuses to kill a PID that is not a webhook-catcher", async () => {
    const { pidfile } = tmpPaths();
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    children.add(other);
    fs.writeFileSync(pidfile, `${other.pid}\n`);
    const stop = await exited(run(["stop", "--pidfile", pidfile]));
    assert.notEqual(stop.code, 0);
    assert.equal(other.exitCode, null);
    assert.equal(other.signalCode, null);
  });

  it("fails clearly when the port is already in use", async () => {
    const c = await start();
    const { log, pidfile } = tmpPaths();
    const { code, out } = await exited(run(["--port", String(c.port), "--log", log, "--pidfile", pidfile]));
    assert.notEqual(code, 0);
    assert.match(out, /already in use/i);
    assert.equal(fs.existsSync(pidfile), false);
  });
});
