import type { ActionExecutor } from "../types";
import { assertSafeWebhookUrl } from "../webhookUrl";

const WEBHOOK_TIMEOUT_MS = 10_000;

/**
 * Fires a real HTTP POST to the URL configured on the workflow action, with
 * a JSON payload describing the triggering entity. If no URL is configured
 * (the common case in this environment, since there is no real downstream
 * system to call), this logs a clear warning instead of silently no-op-ing.
 *
 * This is the generic workflow version of the "sendWebhook" action type. It
 * is distinct from (but conceptually similar to) the dedicated ERP
 * dual-write path in src/server/erp/exportDeal.ts, which also logs to the
 * ErpExportLog table.
 */
export const sendWebhook: ActionExecutor = async (config, ctx) => {
  const url = typeof config.url === "string" ? config.url.trim() : "";

  const payload = {
    entity: ctx.entity,
    entityId: ctx.entityId,
    after: ctx.after,
    firedAt: new Date().toISOString(),
  };

  if (!url) {
    console.warn(
      `[workflow-engine] sendWebhook action has no configured URL — skipping real HTTP call. ` +
        `Would have sent: ${JSON.stringify(payload)}`
    );
    return;
  }

  // Re-validated at runtime (after DNS resolution), not only on create: the
  // stored URL may predate the check or its hostname may now resolve to an
  // internal address. A blocked target is logged and skipped, never thrown,
  // so the triggering mutation is not failed by it.
  try {
    await assertSafeWebhookUrl(url);
  } catch (err) {
    console.warn(
      `[workflow-engine] sendWebhook to ${url} blocked: ${err instanceof Error ? err.message : String(err)}`
    );
    return;
  }

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      // Redirect targets are not re-validated, so they are never followed.
      redirect: "manual",
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    if (res.status >= 300 && res.status < 400) {
      console.warn(
        `[workflow-engine] sendWebhook to ${url} responded with redirect ${res.status} — not followed`
      );
    } else if (!res.ok) {
      console.warn(
        `[workflow-engine] sendWebhook to ${url} responded with status ${res.status}`
      );
    }
  } catch (err) {
    console.warn(`[workflow-engine] sendWebhook to ${url} failed:`, err);
  }
};
