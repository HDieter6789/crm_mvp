import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

/**
 * SSRF guard for user-configurable outbound webhook URLs (workflow action
 * `sendWebhook`, see #22). Used twice:
 *  - when a workflow is created (tRPC → BAD_REQUEST with this message), and
 *  - again right before the fetch at runtime, after DNS resolution, so a
 *    hostname that later resolves to an internal address is still blocked.
 *
 * Rules: http/https only (https only when NODE_ENV=production), no
 * credentials in the URL, and every target address must be public — no
 * loopback, private, link-local (incl. 169.254.169.254), 0.0.0.0/8, CGNAT,
 * multicast/reserved, or their IPv6 equivalents (incl. IPv4-mapped).
 *
 * DNS rebinding (#39): validating the resolved addresses is not enough if
 * the later connection resolves the hostname again. resolveSafeWebhookTarget
 * therefore returns the validated addresses, and the caller must connect to
 * exactly those (see createPinnedLookup / sendWebhook).
 *
 * The only exception is WEBHOOK_ALLOWED_HOSTS: a comma-separated list of
 * `host` or `host:port` entries (e.g. `127.0.0.1:4999` for the local test
 * receiver) that skip the address blocklist and the production https rule
 * (`next start` always runs with NODE_ENV=production). http/https-only and
 * the no-credentials rule still apply to them.
 */

export class WebhookUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebhookUrlError";
  }
}

export type LookupFn = (
  hostname: string
) => Promise<Array<{ address: string; family: number }>>;

export interface WebhookUrlOptions {
  /** Defaults to process.env (NODE_ENV, WEBHOOK_ALLOWED_HOSTS). */
  env?: { NODE_ENV?: string; WEBHOOK_ALLOWED_HOSTS?: string };
  /** DNS resolver; injectable for tests. */
  lookup?: LookupFn;
}

const defaultLookup: LookupFn = (hostname) =>
  dnsLookup(hostname, { all: true, verbatim: true });

// [network, prefix length]
const BLOCKED_V4: Array<[string, number]> = [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, incl. cloud metadata 169.254.169.254
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved + broadcast
];

function ipv4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, part) => acc * 256 + Number(part), 0);
}

function isBlockedIpv4(ip: string): boolean {
  const value = ipv4ToInt(ip);
  return BLOCKED_V4.some(([net, bits]) => {
    const size = 2 ** (32 - bits);
    const start = ipv4ToInt(net);
    return value >= start && value < start + size;
  });
}

/** Expands an IPv6 address (any valid notation) into 8 16-bit groups. */
function ipv6ToGroups(ip: string): number[] {
  let addr = ip.split("%")[0]; // drop zone id
  // Trailing dotted IPv4 (e.g. ::ffff:1.2.3.4) → two hex groups.
  const v4 = addr.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    const n = ipv4ToInt(v4[1]);
    addr =
      addr.slice(0, -v4[1].length) +
      `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const [head, tail] = addr.split("::");
  const headGroups = head ? head.split(":") : [];
  const tailGroups = tail ? tail.split(":") : [];
  const fill =
    addr.includes("::") ? 8 - headGroups.length - tailGroups.length : 0;
  return [
    ...headGroups,
    ...Array<string>(fill).fill("0"),
    ...tailGroups,
  ].map((g) => parseInt(g, 16));
}

function isBlockedIpv6(ip: string): boolean {
  const g = ipv6ToGroups(ip);
  const embeddedV4 = () =>
    `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;

  if (g.slice(0, 7).every((x) => x === 0) && g[7] <= 1) return true; // :: and ::1
  // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96): judge the IPv4.
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) {
    return isBlockedIpv4(embeddedV4());
  }
  // NAT64 (64:ff9b::/96) embeds an IPv4 as well.
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) {
    return isBlockedIpv4(embeddedV4());
  }
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
  if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
  return false;
}

/** True if the literal IP address is not a public unicast address. */
export function isBlockedAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return isBlockedIpv4(ip);
  if (family === 6) return isBlockedIpv6(ip);
  return true; // not an IP at all → never treat as safe
}

function stripBrackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function normalizeHost(host: string): string {
  return stripBrackets(host.trim().toLowerCase()).replace(/\.$/, "");
}

interface AllowedHost {
  host: string;
  port: string | null;
}

export function parseAllowedHosts(raw: string | undefined): AllowedHost[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      // [v6]:port, [v6], host:port, host (a bare IPv6 has several colons).
      const bracketed = entry.match(/^\[([^\]]+)\](?::(\d+))?$/);
      if (bracketed) {
        return { host: normalizeHost(bracketed[1]), port: bracketed[2] ?? null };
      }
      const hostPort = entry.match(/^([^:]+):(\d+)$/);
      if (hostPort) return { host: normalizeHost(hostPort[1]), port: hostPort[2] };
      return { host: normalizeHost(entry), port: null };
    });
}

function effectivePort(url: URL): string {
  if (url.port) return url.port;
  return url.protocol === "https:" ? "443" : "80";
}

function isAllowlisted(url: URL, allowed: AllowedHost[]): boolean {
  const host = normalizeHost(url.hostname);
  const port = effectivePort(url);
  return allowed.some((a) => a.host === host && (a.port === null || a.port === port));
}

export interface SafeWebhookTarget {
  url: URL;
  /**
   * The validated, public addresses of `url.hostname`; the connection must be
   * pinned to these. null when no DNS lookup is involved (IP literal) or the
   * host is explicitly trusted via WEBHOOK_ALLOWED_HOSTS.
   */
  addresses: Array<{ address: string; family: number }> | null;
}

/**
 * Validates `raw` and resolves its hostname; throws WebhookUrlError with a
 * human-readable (German, UI-facing) message if the target is not allowed.
 * Returns the parsed URL on success.
 */
export async function assertSafeWebhookUrl(
  raw: string,
  options: WebhookUrlOptions = {}
): Promise<URL> {
  return (await resolveSafeWebhookTarget(raw, options)).url;
}

/** Like assertSafeWebhookUrl, but also returns the addresses to pin to. */
export async function resolveSafeWebhookTarget(
  raw: string,
  options: WebhookUrlOptions = {}
): Promise<SafeWebhookTarget> {
  const env = options.env ?? process.env;
  const lookup = options.lookup ?? defaultLookup;

  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new WebhookUrlError("Webhook-URL ist keine gültige URL.");
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new WebhookUrlError("Webhook-URL muss mit http:// oder https:// beginnen.");
  }
  if (url.username || url.password) {
    throw new WebhookUrlError("Webhook-URL darf keine Zugangsdaten enthalten.");
  }

  if (isAllowlisted(url, parseAllowedHosts(env.WEBHOOK_ALLOWED_HOSTS))) {
    return { url, addresses: null };
  }

  if (env.NODE_ENV === "production" && url.protocol !== "https:") {
    throw new WebhookUrlError("Webhook-URL muss in Produktion https:// verwenden.");
  }

  const host = normalizeHost(url.hostname);
  const blocked = new WebhookUrlError(
    `Webhook-Ziel „${host}“ ist nicht erlaubt (interne, private oder reservierte Adresse).`
  );

  if (isIP(host)) {
    if (isBlockedAddress(host)) throw blocked;
    return { url, addresses: null };
  }
  if (host === "localhost" || host.endsWith(".localhost")) throw blocked;

  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await lookup(host);
  } catch {
    throw new WebhookUrlError(`Webhook-Host „${host}“ konnte nicht aufgelöst werden.`);
  }
  if (addresses.length === 0) {
    throw new WebhookUrlError(`Webhook-Host „${host}“ konnte nicht aufgelöst werden.`);
  }
  // Every resolved address must be public, otherwise a mixed answer could
  // still route the request internally.
  if (addresses.some((a) => isBlockedAddress(a.address))) throw blocked;

  return {
    url,
    addresses: addresses.map(({ address, family }) => ({ address, family })),
  };
}

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | Array<{ address: string; family: number }>,
  family?: number
) => void;

/**
 * A `lookup` for net/tls.connect (via undici's `connect.lookup`) that never
 * asks DNS: it answers only with the pre-validated `addresses`, and checks
 * each against the blocklist once more before handing it out. Hostname, SNI
 * and Host header stay untouched, so TLS verification and virtual hosts work.
 */
export function createPinnedLookup(
  hostname: string,
  addresses: Array<{ address: string; family: number }>
) {
  const expected = normalizeHost(hostname);
  return (
    host: string,
    options: { all?: boolean; family?: number | string } | LookupCallback,
    cb?: LookupCallback
  ): void => {
    const callback = (typeof options === "function" ? options : cb) as LookupCallback;
    const opts = typeof options === "object" && options !== null ? options : {};
    const family = opts.family === "IPv4" ? 4 : opts.family === "IPv6" ? 6 : Number(opts.family ?? 0);

    const fail = (message: string) =>
      process.nextTick(() =>
        callback(Object.assign(new Error(message), { code: "ENOTFOUND" }), "")
      );

    if (normalizeHost(host) !== expected) {
      return fail(`Pinned lookup: unerwarteter Host „${host}“.`);
    }
    const usable = addresses.filter(
      (a) => !isBlockedAddress(a.address) && (family === 0 || a.family === family)
    );
    if (usable.length === 0) {
      return fail(`Pinned lookup: keine erlaubte Adresse für „${host}“.`);
    }
    process.nextTick(() =>
      opts.all ? callback(null, usable) : callback(null, usable[0].address, usable[0].family)
    );
  };
}
