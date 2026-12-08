import type { Deal, PrismaClient } from "@prisma/client";
import { describeError } from "@/server/describeError";

const ERP_WEBHOOK_TIMEOUT_MS = 10_000;

/**
 * Dual-write pattern: when a Deal reaches CLOSED_WON, build a structured ERP
 * payload, log it to ErpExportLog, and attempt a webhook POST if
 * ERP_WEBHOOK_URL is configured. No real ERP system is ever called — this
 * is schema + plumbing for a future integration step.
 */
export function buildErpPayload(deal: Deal) {
  return {
    dealId: deal.id,
    title: deal.title,
    amount: deal.amount,
    stage: deal.stage,
    companyId: deal.companyId,
    personId: deal.personId,
    closedAt: deal.closedAt?.toISOString() ?? new Date().toISOString(),
  };
}

/**
 * Never throws: the export is a side effect of the deal update, so failures
 * are recorded on the ErpExportLog row (status FAILED) and logged, but never
 * propagate to the caller.
 *
 * Idempotent per deal: if an ErpExportLog that is SENT or still PENDING
 * (logged without ERP_WEBHOOK_URL, or in flight) exists, nothing is logged
 * or sent again — e.g. when a won deal is moved out of CLOSED_WON and back.
 * Only FAILED exports are retried.
 */
export async function exportDealToErp(
  db: PrismaClient,
  deal: Deal
): Promise<void> {
  const webhookUrl = process.env.ERP_WEBHOOK_URL?.trim();

  try {
    const previous = await db.erpExportLog.findFirst({
      where: { dealId: deal.id, status: { in: ["SENT", "PENDING"] } },
      select: { id: true, status: true },
    });
    if (previous) {
      console.info(
        `[erp-export] Deal ${deal.id} already exported (ErpExportLog ${previous.id}, ${previous.status}) — skipped.`
      );
      return;
    }
  } catch (err) {
    console.error(
      `[erp-export] Could not check previous exports for deal ${deal.id} — export skipped: ${describeError(err)}`
    );
    return;
  }

  let log: { id: string };
  let payload: ReturnType<typeof buildErpPayload>;
  try {
    payload = buildErpPayload(deal);
    log = await db.erpExportLog.create({
      data: {
        dealId: deal.id,
        payloadJson: payload,
        webhookUrl: webhookUrl || null,
        status: "PENDING",
      },
    });
  } catch (err) {
    console.error(
      `[erp-export] Could not create ErpExportLog for deal ${deal.id} — export skipped: ${describeError(err)}`
    );
    return;
  }

  if (!webhookUrl) {
    console.warn(
      `[erp-export] ERP_WEBHOOK_URL is not configured. Deal ${deal.id} CLOSED_WON ` +
        `payload was logged (ErpExportLog ${log.id}) but NOT sent anywhere. ` +
        `Set ERP_WEBHOOK_URL to enable the real webhook POST.`
    );
    return;
  }

  try {
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      // ERP_WEBHOOK_URL comes from env (trusted), so no SSRF blocklist here —
      // but a hanging endpoint must not stall the deal update.
      signal: AbortSignal.timeout(ERP_WEBHOOK_TIMEOUT_MS),
    });
    await db.erpExportLog.update({
      where: { id: log.id },
      data: {
        status: res.ok ? "SENT" : "FAILED",
        sentAt: new Date(),
        responseStatus: res.status,
      },
    });
  } catch (err) {
    console.warn(`[erp-export] Webhook POST for deal ${deal.id} failed: ${describeError(err)}`);
    try {
      await db.erpExportLog.update({
        where: { id: log.id },
        data: { status: "FAILED", sentAt: new Date() },
      });
    } catch (updateErr) {
      console.error(
        `[erp-export] Could not mark ErpExportLog ${log.id} as FAILED: ${describeError(updateErr)}`
      );
    }
  }
}
