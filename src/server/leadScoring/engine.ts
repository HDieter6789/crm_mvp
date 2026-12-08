import type { PrismaClient, Prisma, ActivityEventType } from "@prisma/client";

export interface ScorableEvent {
  type: ActivityEventType;
}

export interface ScoreRule {
  eventType: ActivityEventType;
  points: number;
}

/**
 * Pure function: given a person's activity events and the active lead score
 * rules, returns the recalculated total score. Deliberately takes plain
 * data (no Prisma types beyond the enum) so it is trivial to unit test with
 * in-memory mocks.
 */
export function computeLeadScore(
  events: ScorableEvent[],
  rules: ScoreRule[]
): number {
  const pointsByEventType = new Map<ActivityEventType, number>();
  for (const rule of rules) {
    pointsByEventType.set(
      rule.eventType,
      (pointsByEventType.get(rule.eventType) ?? 0) + rule.points
    );
  }

  return events.reduce((total, event) => {
    return total + (pointsByEventType.get(event.type) ?? 0);
  }, 0);
}

/**
 * Database-backed wrapper: loads a person's ActivityEvents and the active
 * LeadScoreRules, recomputes the score with `computeLeadScore`, and
 * persists it onto Person.leadScore. Called after new activity is recorded
 * for a person (see src/server/api/routers/activityEvent.ts). Accepts a
 * transaction client so the caller can make event + score atomic.
 */
export async function recalculatePersonLeadScore(
  db: PrismaClient | Prisma.TransactionClient,
  personId: string
): Promise<number> {
  const [events, rules] = await Promise.all([
    db.activityEvent.findMany({
      where: { entityType: "PERSON", entityId: personId },
      select: { type: true },
    }),
    db.leadScoreRule.findMany({
      where: { isActive: true },
      select: { eventType: true, points: true },
    }),
  ]);

  const score = computeLeadScore(events, rules);

  await db.person.update({
    where: { id: personId },
    data: { leadScore: score },
  });

  return score;
}
