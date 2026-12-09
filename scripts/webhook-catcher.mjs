#!/usr/bin/env node
// QA webhook catcher (#56): a tiny HTTP receiver for the live E2E tests
// (ERP dual-write / workflow "sendWebhook" targets like
// http://127.0.0.1:4999/qa-wf). Every request is appended as one line
//   <ISO time> <METHOD> <URL> <BODY>
// to the log file and answered with 200 "ok".
//
// Safety: binds to loopback only (anything else is refused), writes a PID
// file, and terminates itself after --ttl seconds (default 7200) or as soon as
// --parent-pid is gone, so it never lingers after a QA run.
//
// Usage:
//   npm run qa:catcher -- --ttl 3600 &      # start (default 127.0.0.1:4999)
//   npm run qa:catcher:stop                 # stop the catcher from the PID file
//
// Options (env fallback in parentheses):
//   --host <loopback>   (WEBHOOK_CATCHER_HOST, default 127.0.0.1)
//   --port <n>          (WEBHOOK_CATCHER_PORT, default 4999, 0 = random)
//   --log <path>        (WEBHOOK_CATCHER_LOG, default /tmp/webhook-catcher.log)
//   --pidfile <path>    (WEBHOOK_CATCHER_PIDFILE, default /tmp/webhook-catcher.pid)
//   --ttl <seconds>     (WEBHOOK_CATCHER_TTL, default 7200)
//   --parent-pid <pid>  exit once this process no longer exists

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import { parseArgs } from "node:util";

const MAX_BODY_BYTES = 1024 * 1024;
const PARENT_POLL_MS = 2000;
const SCRIPT_MARKER = "webhook-catcher.mjs";

function fail(message) {
  console.error(`webhook-catcher: ${message}`);
  process.exit(1);
}

let parsed;
try {
  parsed = parseArgs({
    allowPositionals: true,
    options: {
      host: { type: "string" },
      port: { type: "string" },
      log: { type: "string" },
      pidfile: { type: "string" },
      ttl: { type: "string" },
      "parent-pid": { type: "string" },
    },
  });
} catch (err) {
  fail(err.message);
}
const { values: opts, positionals } = parsed;
const env = process.env;

const pidfile = opts.pidfile ?? env.WEBHOOK_CATCHER_PIDFILE ?? "/tmp/webhook-catcher.pid";

function isLoopback(host) {
  const h = host.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  if (h === "localhost") return true;
  if (net.isIPv4(h)) return h.split(".")[0] === "127";
  if (net.isIPv6(h)) return new URL(`http://[${h}]/`).hostname === "[::1]";
  return false;
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

function commandLine(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
  } catch {
    try {
      return execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
    } catch {
      return "";
    }
  }
}

function readPid() {
  let raw;
  try {
    raw = fs.readFileSync(pidfile, "utf8").trim();
  } catch {
    return null;
  }
  const pid = Number(raw);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

function isCatcher(pid) {
  return isAlive(pid) && commandLine(pid).includes(SCRIPT_MARKER);
}

async function stop() {
  const pid = readPid();
  if (pid === null) {
    console.log(`no webhook-catcher running (no PID file at ${pidfile})`);
    return;
  }
  if (!isAlive(pid)) {
    fs.rmSync(pidfile, { force: true });
    console.log(`no webhook-catcher running (removed stale PID file for pid ${pid})`);
    return;
  }
  if (!commandLine(pid).includes(SCRIPT_MARKER)) {
    fail(`pid ${pid} from ${pidfile} is not a webhook-catcher — not killing it`);
  }
  process.kill(pid, "SIGTERM");
  for (let i = 0; i < 50 && isAlive(pid); i++) await new Promise((r) => setTimeout(r, 100));
  if (isAlive(pid)) fail(`sent SIGTERM to pid ${pid}, but it is still running`);
  console.log(`webhook-catcher stopped (pid ${pid})`);
}

function serve() {
  const host = opts.host ?? env.WEBHOOK_CATCHER_HOST ?? "127.0.0.1";
  const portRaw = opts.port ?? env.WEBHOOK_CATCHER_PORT ?? "4999";
  const logFile = opts.log ?? env.WEBHOOK_CATCHER_LOG ?? "/tmp/webhook-catcher.log";
  const ttlRaw = opts.ttl ?? env.WEBHOOK_CATCHER_TTL ?? "7200";
  const parentRaw = opts["parent-pid"];

  if (!isLoopback(host)) {
    fail(`refusing to bind to non-loopback host "${host}" (allowed: 127.0.0.0/8, ::1, localhost)`);
  }
  const port = Number(portRaw);
  if (!/^\d+$/.test(portRaw) || port > 65535) fail(`invalid port "${portRaw}"`);
  const ttl = Number(ttlRaw);
  // setTimeout overflows above 2^31-1 ms (~24.8 days).
  if (!Number.isFinite(ttl) || ttl <= 0 || ttl * 1000 > 2 ** 31 - 1) fail(`invalid ttl "${ttlRaw}" (seconds, 1..2147483)`);
  const parentPid = parentRaw === undefined ? null : Number(parentRaw);
  if (parentPid !== null && (!Number.isInteger(parentPid) || parentPid <= 0)) {
    fail(`invalid parent pid "${parentRaw}"`);
  }

  const existing = readPid();
  if (existing !== null && existing !== process.pid && isCatcher(existing)) {
    fail(`already running (pid ${existing}, ${pidfile}) — stop it with: npm run qa:catcher:stop`);
  }

  const server = http.createServer((req, res) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk);
    });
    req.on("end", () => {
      const tooLarge = size > MAX_BODY_BYTES;
      const body = tooLarge ? `<body too large: ${size} bytes>` : Buffer.concat(chunks).toString("utf8");
      try {
        fs.appendFileSync(logFile, `${new Date().toISOString()} ${req.method} ${req.url} ${body}\n`, { mode: 0o600 });
      } catch (err) {
        console.error(`webhook-catcher: cannot write log ${logFile}: ${err.message}`);
      }
      res.writeHead(tooLarge ? 413 : 200, { "content-type": "text/plain" });
      res.end(tooLarge ? "payload too large" : "ok");
    });
  });

  let stopping = false;
  function shutdown(reason) {
    if (stopping) return;
    stopping = true;
    console.log(`webhook-catcher stopping (${reason})`);
    server.close();
    server.closeAllConnections();
    process.exit(0);
  }

  server.on("error", (err) => {
    if (err.code === "EADDRINUSE") fail(`port ${port} on ${host} is already in use`);
    fail(`cannot listen on ${host}:${port}: ${err.message}`);
  });

  server.listen(port, host, () => {
    const addr = server.address();
    const shownHost = addr.family === "IPv6" ? `[${addr.address}]` : addr.address;

    fs.writeFileSync(pidfile, `${process.pid}\n`);
    process.on("exit", () => {
      if (readPid() === process.pid) fs.rmSync(pidfile, { force: true });
    });
    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGTERM", () => shutdown("SIGTERM"));
    process.on("SIGHUP", () => shutdown("SIGHUP"));

    setTimeout(() => shutdown(`ttl ${ttl}s expired`), ttl * 1000);
    if (parentPid !== null) {
      setInterval(() => {
        if (!isAlive(parentPid)) shutdown(`parent pid ${parentPid} is gone`);
      }, PARENT_POLL_MS);
    }

    console.log(`webhook-catcher listening on http://${shownHost}:${addr.port} (pid ${process.pid}, ttl ${ttl}s)`);
  });
}

const [command] = positionals;
if (command === "stop") {
  await stop();
} else if (command === undefined) {
  serve();
} else {
  fail(`unknown command "${command}" (use no command to start, or "stop")`);
}
