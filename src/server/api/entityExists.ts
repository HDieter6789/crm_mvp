import type { CrmEntityType } from "@prisma/client";
import { TRPCError } from "@trpc/server";
import type { TRPCContext } from "./trpc";

export const ENTITY_LABELS: Record<CrmEntityType, string> = {
  PERSON: "Person",
  COMPANY: "Firma",
  DEAL: "Deal",
};

/**
 * Polymorphic links (entityType + entityId, no FK — e.g. ActivityEvent,
 * CustomFieldValue, Document) can't rely on the database for integrity, so
 * it is enforced here: a missing target entity is NOT_FOUND.
 */
export async function assertEntityExists(
  db: TRPCContext["db"],
  entityType: CrmEntityType,
  entityId: string
) {
  const where = { where: { id: entityId }, select: { id: true } } as const;
  const found =
    entityType === "PERSON"
      ? await db.person.findUnique(where)
      : entityType === "COMPANY"
        ? await db.company.findUnique(where)
        : await db.deal.findUnique(where);
  if (!found) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: `${ENTITY_LABELS[entityType]} nicht gefunden.`,
    });
  }
}
