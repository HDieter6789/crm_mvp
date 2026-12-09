import type { PrismaClient } from "@prisma/client";
import { fetchSipgateHistory, type SipgateHistoryEntry } from "./client";

/**
 * Normalizes a phone number for comparison purposes: keeps a leading "+"
 * and strips everything that isn't a digit. This is intentionally simple
 * (no libphonenumber) — good enough to match "+49 30 1234567",
 * "0049301234567" and "030 1234567"-style variants that share the same
 * digit tail, but it is NOT full E.164 normalization. Documented limitation,
 * not a hidden one: numbers without a country code won't match a
 * stored number that has one, and vice versa, unless their digit tails
 * happen to align.
 */
export function normalizePhoneNumber(raw: string): string {
  const trimmed = raw.trim();
  const hasPlus = trimmed.startsWith("+");
  const digits = trimmed.replace(/\D/g, "");
  return (hasPlus ? "+" : "") + digits;
}

/** Upper-cases an enum value from sipgate; official values are upper-case, legacy fixtures lower-case. */
function upper(value: unknown): string {
  return typeof value === "string" ? value.toUpperCase() : "";
}

function isCall(entry: SipgateHistoryEntry): boolean {
  return upper(entry.type) === "CALL";
}

/**
 * Incoming vs outgoing, from the official `direction` enum
 * (INCOMING | MISSED_INCOMING → incoming, OUTGOING | MISSED_OUTGOING →
 * outgoing). Falls back to the boolean `incoming` for unknown values.
 */
function isIncoming(entry: SipgateHistoryEntry): boolean {
  const d = upper(entry.direction);
  if (d === "INCOMING" || d === "MISSED_INCOMING") return true;
  if (d === "OUTGOING" || d === "MISSED_OUTGOING") return false;
  return entry.incoming;
}

/**
 * "Was this call missed". Per the official API (see client.ts) a missed
 * call has a MISSED_* `direction` or a NOPICKUP/BUSY `status`; the legacy
 * MISSED/NOANSWER status values are still honoured. Only when neither field
 * is conclusive (no MISSED_* direction, status absent or unrecognized) does
 * this fall back to the incoming-with-duration-0 heuristic.
 */
function wasMissed(entry: SipgateHistoryEntry): boolean {
  if (upper(entry.direction).startsWith("MISSED_")) return true;
  const s = upper(entry.status);
  if (s === "NOPICKUP" || s === "BUSY" || s.includes("MISS") || s.includes("NOANSWER")) {
    return true;
  }
  if (s === "PICKUP" || s === "FORWARD" || s.includes("ANSWER")) return false;
  return isIncoming(entry) && (entry.duration ?? 0) === 0;
}

export interface SipgateSyncResult {
  fetched: number;
  skippedNonCall: number;
  alreadySynced: number;
  matchedToPerson: number;
  unmatched: number;
}

/**
 * Pulls recent sipgate call history and mirrors it into the CRM:
 *  - every call-type entry gets an idempotent SipgateCallLog row (upsert on
 *    the unique sipgate `id`, so re-running this is always safe)
 *  - entries whose counterpart number matches an existing Person.phone also
 *    get a mirrored `Call` row created, which makes them show up for free in
 *    that Person's existing activity timeline (personRouter.getTimeline
 *    already reads the Call table directly)
 *  - entries with no matching Person are still logged (personId left null)
 *    so they're visible as "unzugeordnete Anrufe" instead of silently lost
 *
 * `db` is typed as PrismaClient but accepts a structurally-compatible mock
 * in tests, matching the convention already used by
 * src/server/workflow-engine/engine.ts.
 */
export async function syncSipgateHistory(
  db: PrismaClient,
  options: { maxItems?: number } = {}
): Promise<SipgateSyncResult> {
  const entries = await fetchSipgateHistory(options.maxItems ?? 500);

  const result: SipgateSyncResult = {
    fetched: entries.length,
    skippedNonCall: 0,
    alreadySynced: 0,
    matchedToPerson: 0,
    unmatched: 0,
  };

  // Load every Person with a phone number once, normalize, and build a
  // lookup map — cheap at CRM scale and avoids N+1 queries per history item.
  const peopleWithPhone = await db.person.findMany({
    where: { phone: { not: null } },
    select: { id: true, phone: true },
  });
  const personByNormalizedPhone = new Map<string, string>();
  for (const p of peopleWithPhone) {
    if (p.phone) personByNormalizedPhone.set(normalizePhoneNumber(p.phone), p.id);
  }

  for (const entry of entries) {
    if (!isCall(entry)) {
      result.skippedNonCall += 1;
      continue;
    }

    const existing = await db.sipgateCallLog.findUnique({
      where: { sipgateId: entry.id },
    });
    if (existing) {
      result.alreadySynced += 1;
      continue;
    }

    const incoming = isIncoming(entry);
    const counterpartRaw = incoming ? entry.source : entry.target;
    const counterpartE164 = normalizePhoneNumber(counterpartRaw);
    const personId = personByNormalizedPhone.get(counterpartE164) ?? null;
    const direction = wasMissed(entry)
      ? "MISSED"
      : incoming
        ? "INCOMING"
        : "OUTGOING";

    let mirroredCallId: string | null = null;
    if (personId) {
      const call = await db.call.create({
        data: {
          personId,
          direction: incoming ? "INBOUND" : "OUTBOUND",
          durationSeconds: entry.duration ?? 0,
          voicemailLeft: false,
          createdAt: new Date(entry.created),
        },
      });
      mirroredCallId = call.id;
      result.matchedToPerson += 1;
    } else {
      result.unmatched += 1;
    }

    await db.sipgateCallLog.create({
      data: {
        sipgateId: entry.id,
        direction,
        counterpartRaw,
        counterpartE164,
        startedAt: new Date(entry.created),
        durationSeconds: entry.duration ?? 0,
        personId,
        mirroredCallId,
      },
    });
  }

  return result;
}
