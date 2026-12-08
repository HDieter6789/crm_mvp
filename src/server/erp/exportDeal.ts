import type { Deal, PrismaClient } from "@prisma/client";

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

export async function exportDealToErp(
  db: PrismaClient,
  deal: Deal
): Promise<void> {
  const webhookUrl = process.env.ERP_WEBHOOK_URL?.trim();
  const payload = buildErpPayload(deal);

  const log = await db.erpExportLog.create({
    data: {
      dealId: deal.id,
      payloadJson: payload,
      webhookUrl: webhookUrl || null,
      status: "PENDING",
    },
  });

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
    console.warn(`[erp-export] Webhook POST to ${webhookUrl} failed:`, err);
    await db.erpExportLog.update({
      where: { id: log.id },
      data: { status: "FAILED", sentAt: new Date() },
    });
  }
}
