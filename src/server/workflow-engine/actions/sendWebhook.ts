import type { LookupFunction } from "node:net";
import { Agent, fetch } from "undici";
import { describeError } from "@/server/describeError";
import type { ActionExecutor } from "../types";
import { createPinnedLookup, resolveSafeWebhookTarget } from "../webhookUrl";

const WEBHOOK_TIMEOUT_MS = 10_000;

/**
 * Fires a real HTTP POST to the URL configured on the workflow action, with
 * a JSON payload describing the triggering entity. If no URL is configured
 * (the common case in this environment, since there is no real downstream
 * system to call), this logs a clear warning instead of silently no-op-ing.
 *
 * Log lines carry only the workflow id, the entity id and the target host —
 * never the payload (it holds the full record, i.e. personal data, #41) nor
 * the full URL (path/query may contain tokens).
 *
 * This is the generic workflow version of the "sendWebhook" action type. It
 * is distinct from (but conceptually similar to) the dedicated ERP
 * dual-write path in src/server/erp/exportDeal.ts, which also logs to the
 * ErpExportLog table.
 */
export const sendWebhook: ActionExecutor = async (config, ctx) => {
  const url = typeof config.url === "string" ? config.url.trim() : "";
  const where = `Workflow ${ctx.workflowId ?? "<unbekannt>"} sendWebhook (${ctx.entity} ${ctx.entityId})`;

  const payload = {
    entity: ctx.entity,
    entityId: ctx.entityId,
    after: ctx.after,
    firedAt: new Date().toISOString(),
  };

  if (!url) {
    console.warn(
      `[workflow-engine] ${where}: keine URL konfiguriert — kein HTTP-Aufruf.`
    );
    return;
  }

  // Re-validated at runtime (after DNS resolution), not only on create: the
  // stored URL may predate the check or its hostname may now resolve to an
  // internal address. A blocked target is logged and skipped, never thrown,
  // so the triggering mutation is not failed by it.
  let target: string;
  let dispatcher: Agent | undefined;
  try {
    const resolved = await resolveSafeWebhookTarget(url);
    target = resolved.url.host;
    // DNS-rebinding guard (#39): connect only to the addresses validated
    // above instead of letting the socket resolve the hostname again. The
    // URL keeps its hostname, so Host header and TLS SNI/cert check are
    // unchanged.
    if (resolved.addresses) {
      dispatcher = new Agent({
        connect: {
          lookup: createPinnedLookup(
            resolved.url.hostname,
            resolved.addresses
          ) as unknown as LookupFunction,
        },
      });
    }
  } catch (err) {
    console.warn(`[workflow-engine] ${where}: Ziel blockiert: ${describeError(err)}`);
    return;
  }

  try {
    // undici's fetch (not the global one) so the pinned dispatcher is
    // honoured regardless of how the runtime patches globalThis.fetch.
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      // Redirect targets are not re-validated, so they are never followed.
      redirect: "manual",
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      dispatcher,
    });
    await res.body?.cancel();
    if (res.status >= 300 && res.status < 400) {
      console.warn(
        `[workflow-engine] ${where} to ${target} responded with redirect ${res.status} — not followed`
      );
    } else if (!res.ok) {
      console.warn(
        `[workflow-engine] ${where} to ${target} responded with status ${res.status}`
      );
    }
  } catch (err) {
    console.warn(`[workflow-engine] ${where} to ${target} failed: ${describeError(err)}`);
  } finally {
    await dispatcher?.destroy().catch(() => {});
  }
};
