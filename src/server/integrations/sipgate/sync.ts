import type { PrismaClient } from "@prisma/client";
import { fetchSipgateHistory, type SipgateHistoryEntry } from "./client";

/** Country calling code assumed for national numbers ("030 …" → "+4930 …"). */
export const DEFAULT_COUNTRY_CODE = "49";

/**
 * Normalizes a phone number to E.164 for comparison purposes, without
 * libphonenumber:
 *  - "+49 30 1234567"  → "+49301234567" (leading "+": keep it, digits only)
 *  - "0049 30 1234567" → "+49301234567" (international "00" prefix → "+")
 *  - "030/123 4567"    → "+49301234567" (national trunk "0" → "+" + country code)
 *  - "+49 (0)30 123"   → "+4930123"     (the "(0)" trunk zero after the
 *    country code is dropped)
 *  - anything else ("12345" extensions, "anonymous", …) → just its digits,
 *    no country code is guessed
 *  - empty / no digits / null / undefined → ""
 * `countryCode` (default DEFAULT_COUNTRY_CODE) is the country assumed for
 * national numbers; non-digits in it ("+49") are ignored. It does not
 * validate number lengths or area codes.
 */
export function normalizePhoneNumber(
  raw: string | null | undefined,
  countryCode: string = DEFAULT_COUNTRY_CODE
): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  const digits = trimmed.replace(/\D/g, "");
  if (!digits) return "";

  // Digits of the international form with an optional "(0)" trunk zero removed.
  const international = () => trimmed.replace(/\(\s*0\s*\)/g, "").replace(/\D/g, "");

  if (trimmed.startsWith("+") || digits.startsWith("00")) {
    const rest = trimmed.startsWith("+") ? international() : international().slice(2);
    return rest ? "+" + rest : digits;
  }
  if (digits.startsWith("0")) {
    const rest = digits.slice(1);
    return rest ? "+" + countryCode.replace(/\D/g, "") + rest : digits;
  }
  return digits;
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
 *  - every call-type entry gets exactly one SipgateCallLog row, keyed by the
 *    unique sipgate `id`; entries that already have one are skipped and
 *    counted as `alreadySynced`, so re-running this is always safe
 *  - entries whose counterpart number matches an existing Person.phone also
 *    get a mirrored `Call` row created, which makes them show up for free in
 *    that Person's existing activity timeline (personRouter.getTimeline
 *    already reads the Call table directly)
 *  - entries with no matching Person are still logged (personId left null)
 *    so they're visible as "unzugeordnete Anrufe" instead of silently lost
 *
 * Concurrent runs are safe (#62): per entry, the log and its mirrored Call
 * are written in one interactive transaction, log first. The insert on the
 * unique sipgateId serializes racing runs; the loser gets P2002, which rolls
 * back its transaction (no Call is created) and counts as `alreadySynced`
 * instead of failing the sync. `matchedToPerson` / `unmatched` only count
 * entries this run actually wrote.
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

    try {
      await db.$transaction(async (tx) => {
        // Log first: its unique sipgateId is the lock. A concurrent sync that
        // got here for the same entry blocks on this insert until we commit,
        // then fails with P2002 — before it could create a Call.
        const log = await tx.sipgateCallLog.create({
          data: {
            sipgateId: entry.id,
            direction,
            counterpartRaw,
            counterpartE164,
            startedAt: new Date(entry.created),
            durationSeconds: entry.duration ?? 0,
            personId,
          },
        });
        if (!personId) return;
        const call = await tx.call.create({
          data: {
            personId,
            direction: incoming ? "INBOUND" : "OUTBOUND",
            durationSeconds: entry.duration ?? 0,
            voicemailLeft: false,
            createdAt: new Date(entry.created),
          },
        });
        await tx.sipgateCallLog.update({
          where: { id: log.id },
          data: { mirroredCallId: call.id },
        });
      });
    } catch (err) {
      if (isSipgateIdConflict(err)) {
        result.alreadySynced += 1;
        continue;
      }
      throw err;
    }

    if (personId) result.matchedToPerson += 1;
    else result.unmatched += 1;
  }

  return result;
}

/**
 * Prisma P2002 on SipgateCallLog.sipgateId, i.e. a concurrent sync already
 * wrote this entry. Duck-typed (like src/server/api/prismaErrors.ts) so it
 * works with the fake errors used in unit tests. `meta.target` is the field
 * list or, on some connectors, the constraint name.
 */
function isSipgateIdConflict(err: unknown): boolean {
  if (!(err instanceof Error) || (err as { code?: unknown }).code !== "P2002") return false;
  const target = (err as { meta?: { target?: unknown } }).meta?.target;
  const targets = Array.isArray(target) ? target : [target];
  return targets.some(
    (t) => typeof t === "string" && (t === "sipgateId" || t.endsWith("_sipgateId_key"))
  );
}
