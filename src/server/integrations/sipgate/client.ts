/**
 * Minimal client for sipgate's REST API v2 call history endpoint, using
 * Personal Access Token (Basic Auth) credentials.
 *
 * Note on versioning: sipgate's own documentation points at a v3 base URL
 * (https://api.sipgate.com/v3) for newer "Neo" accounts, but that path
 * returned 404 ("URL_NOT_FOUND") when probed directly against this account.
 * `GET https://api.sipgate.com/v2/history` is the endpoint that actually
 * works here (verified with curl against the real account before writing
 * this file). If sipgate migrates this account to v3 later, only this file
 * needs to change.
 *
 * The underlying MCP server sipgate also offers at https://api.sipgate.com/mcp
 * (their "Conversation Intelligence" product) is unrelated to this REST
 * client and is not used here — see README "sipgate-Integration" for why.
 */

const SIPGATE_BASE_URL = "https://api.sipgate.com/v2";
const SIPGATE_TIMEOUT_MS = 10_000;

/**
 * Official enums from sipgate's API v2 (HistoryEntryResponse in
 * https://api.sipgate.com/v2/swagger.json). The lower-case variants are
 * legacy/fallback values this client originally assumed; they are kept so
 * older fixtures and any non-standard payloads still parse. Compare these
 * case-insensitively (see sync.ts), never with `===` against one spelling.
 */
export type SipgateHistoryType =
  | "CALL"
  | "VOICEMAIL"
  | "SMS"
  | "FAX"
  /** legacy/fallback */
  | "call"
  | "voicemail"
  | "sms"
  | "fax";

export type SipgateHistoryDirection =
  | "INCOMING"
  | "OUTGOING"
  | "MISSED_INCOMING"
  | "MISSED_OUTGOING"
  /** legacy/fallback */
  | "incoming"
  | "outgoing";

export type SipgateHistoryStatus =
  | "NOPICKUP"
  | "BUSY"
  | "PICKUP"
  | "FORWARD"
  /** legacy/fallback values the first version of wasMissed() assumed; not in the swagger */
  | "ANSWERED"
  | "MISSED"
  | "NOANSWER";

/**
 * Field names and the `type`/`direction`/`status` enums follow sipgate's
 * official API v2 swagger (HistoryEntryResponse) and the official Node.js
 * client library (sipgate-io/sipgateio-node): id, source, target, type,
 * direction, incoming, status, duration, created.
 *
 * CAVEAT: this account's history was empty (totalCount: 0) when this was
 * written, so the shapes are checked against the swagger, not against a real
 * response. `duration` is only documented by the node lib (unit undocumented,
 * treated as seconds). Missed calls are signalled by a MISSED_* `direction`
 * or a NOPICKUP/BUSY `status`; the duration heuristic in sync.ts is only a
 * fallback for entries where neither field is conclusive.
 */
export interface SipgateHistoryEntry {
  id: string;
  type: SipgateHistoryType;
  direction: SipgateHistoryDirection;
  incoming: boolean;
  status?: SipgateHistoryStatus | (string & {});
  /** E.164-ish number of the other party, as sipgate reports it. */
  source: string;
  target: string;
  /** ISO 8601 timestamp of when the event happened. */
  created: string;
  /** Duration in seconds; 0 for missed calls. */
  duration?: number;
}

interface SipgateHistoryResponse {
  items: SipgateHistoryEntry[];
  totalCount: number;
}

export class SipgateConfigError extends Error {}
export class SipgateApiError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
  }
}

function getCredentials(): { id: string; token: string } {
  const id = process.env.SIPGATE_PAT_ID;
  const token = process.env.SIPGATE_PAT_TOKEN;
  if (!id || !token) {
    throw new SipgateConfigError(
      "SIPGATE_PAT_ID / SIPGATE_PAT_TOKEN are not set. Generate a Personal " +
        "Access Token in the sipgate account under 'Persönliche Zugänge' " +
        "and add both values to .env (see .env.example)."
    );
  }
  return { id, token };
}

function authHeader(): string {
  const { id, token } = getCredentials();
  const encoded = Buffer.from(`${id}:${token}`).toString("base64");
  return `Basic ${encoded}`;
}

/**
 * Fetches one page of call history. sipgate's `/v2/history` endpoint only
 * returns call-type entries relevant to us; we filter defensively anyway
 * since the endpoint is shared with voicemail/fax/sms events.
 */
export async function fetchSipgateHistoryPage(params: {
  limit?: number;
  offset?: number;
}): Promise<SipgateHistoryResponse> {
  const limit = params.limit ?? 50;
  const offset = params.offset ?? 0;
  const url = `${SIPGATE_BASE_URL}/history?limit=${limit}&offset=${offset}`;

  const res = await fetch(url, {
    headers: { Authorization: authHeader() },
    // sipgate's history is append-mostly; never cache a live sync call.
    cache: "no-store",
    signal: AbortSignal.timeout(SIPGATE_TIMEOUT_MS),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new SipgateApiError(
      `sipgate history request failed: ${res.status} ${res.statusText} ${body}`.trim(),
      res.status
    );
  }

  return (await res.json()) as SipgateHistoryResponse;
}

/**
 * Fetches up to `maxItems` history entries across as many pages as needed
 * (sipgate paginates with limit/offset). Defensive cap so a misbehaving
 * account/API can't make a manual sync run forever.
 */
export async function fetchSipgateHistory(
  maxItems = 500
): Promise<SipgateHistoryEntry[]> {
  const pageSize = 50;
  const all: SipgateHistoryEntry[] = [];
  let offset = 0;

  while (all.length < maxItems) {
    const page = await fetchSipgateHistoryPage({ limit: pageSize, offset });
    all.push(...page.items);
    offset += pageSize;
    if (page.items.length < pageSize || offset >= page.totalCount) break;
  }

  return all.slice(0, maxItems);
}
