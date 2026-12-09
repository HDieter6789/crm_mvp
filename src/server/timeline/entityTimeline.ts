import type { CrmEntityType, Prisma, PrismaClient } from "@prisma/client";

export type TimelineItem = {
  id: string;
  kind: "ACTIVITY" | "CALL" | "TASK";
  type: string;
  createdAt: Date;
  payload: unknown;
};

/**
 * Unified, newest-first activity timeline combining ActivityEvent + Call +
 * Task for a Person, Company or Deal, normalized into one shape the UI can
 * render type-specifically (src/components/contacts/ActivityTimeline.tsx).
 *
 * - Events: polymorphic entityType/entityId.
 * - Tasks: relatedEntityType/relatedEntityId, for a person also personId.
 * - Calls: a person's calls (personId) or a deal's calls (dealId); companies
 *   have no calls of their own.
 */
export async function getEntityTimeline(
  db: Pick<PrismaClient, "activityEvent" | "call" | "task">,
  entityType: CrmEntityType,
  entityId: string
): Promise<TimelineItem[]> {
  const callWhere: Prisma.CallWhereInput | null =
    entityType === "PERSON"
      ? { personId: entityId }
      : entityType === "DEAL"
        ? { dealId: entityId }
        : null;

  const [events, calls, tasks] = await Promise.all([
    db.activityEvent.findMany({
      where: { entityType, entityId },
      orderBy: { createdAt: "desc" },
    }),
    callWhere
      ? db.call.findMany({ where: callWhere, orderBy: { createdAt: "desc" } })
      : Promise.resolve([]),
    db.task.findMany({
      where: {
        OR: [
          { relatedEntityType: entityType, relatedEntityId: entityId },
          ...(entityType === "PERSON" ? [{ personId: entityId }] : []),
        ],
      },
      orderBy: { createdAt: "desc" },
    }),
  ]);

  // call.create also writes a CALL ActivityEvent (for lead scoring) that
  // points back via payload.callId — the Call row is the richer entry.
  const callIds = new Set(calls.map((c) => c.id));
  const isCallEcho = (payload: unknown) => {
    const callId = (payload as { callId?: unknown } | null)?.callId;
    return typeof callId === "string" && callIds.has(callId);
  };

  const timeline: TimelineItem[] = [
    ...events
      .filter((e) => !(e.type === "CALL" && isCallEcho(e.payload)))
      .map((e) => ({
        id: e.id,
        kind: "ACTIVITY" as const,
        type: e.type,
        createdAt: e.createdAt,
        payload: e.payload,
      })),
    ...calls.map((c) => ({
      id: c.id,
      kind: "CALL" as const,
      type: "CALL",
      createdAt: c.createdAt,
      payload: c,
    })),
    ...tasks.map((t) => ({
      id: t.id,
      kind: "TASK" as const,
      type: "TASK",
      createdAt: t.createdAt,
      payload: t,
    })),
  ];

  timeline.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  return timeline;
}
