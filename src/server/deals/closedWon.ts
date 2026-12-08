import type { PrismaClient } from "@prisma/client";

/**
 * Whether a deal has reached CLOSED_WON before. There is no dedicated column,
 * so the side effects of an earlier win are the evidence: every CLOSED_WON
 * transition writes an ErpExportLog (whatever its status), and the
 * "Großdeal" workflow creates an OnboardingProject.
 *
 * Must be called before this transition's own side effects run.
 */
export async function hasBeenClosedWon(db: PrismaClient, dealId: string): Promise<boolean> {
  const [exports, projects] = await Promise.all([
    db.erpExportLog.count({ where: { dealId } }),
    db.onboardingProject.count({ where: { dealId } }),
  ]);
  return exports > 0 || projects > 0;
}
