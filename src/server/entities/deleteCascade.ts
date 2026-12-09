import type { CrmEntityType, Prisma } from "@prisma/client";

/**
 * The delegates deleteEntityCascade touches; a Prisma transaction client
 * (`db.$transaction(tx => …)`) satisfies it.
 */
export type CascadeClient = Pick<
  Prisma.TransactionClient,
  | "activityEvent"
  | "customFieldValue"
  | "document"
  | "task"
  | "pageView"
  | "sequenceEnrollment"
  | "sipgateCallLog"
  | "call"
  | "deal"
  | "person"
  | "company"
  | "onboardingProject"
  | "erpExportLog"
>;

/**
 * Deletes a Company/Person/Deal together with everything that would
 * otherwise be left behind (#77). Must run inside a transaction:
 *
 *   await db.$transaction((tx) => deleteEntityCascade(tx, "PERSON", id));
 *
 * Polymorphic rows (entityType/entityId, no FK — see schema note 1) are
 * deleted: ActivityEvent, CustomFieldValue, Document and Tasks linked via
 * relatedEntityType/relatedEntityId. FK children are deleted when they
 * belong to the entity (a person's calls, page views, enrollments, tasks;
 * a deal's onboarding projects and ERP export logs) and detached when they
 * are entities of their own (deals/people keep existing without the
 * company/person; calls keep existing without the deal).
 */
export async function deleteEntityCascade(
  tx: CascadeClient,
  entityType: CrmEntityType,
  id: string
) {
  const polymorphic = { entityType, entityId: id };
  await tx.activityEvent.deleteMany({ where: polymorphic });
  await tx.customFieldValue.deleteMany({ where: polymorphic });
  await tx.document.deleteMany({ where: polymorphic });
  await tx.task.deleteMany({
    where: { relatedEntityType: entityType, relatedEntityId: id },
  });

  switch (entityType) {
    case "PERSON":
      await tx.task.deleteMany({ where: { personId: id } });
      await tx.pageView.deleteMany({ where: { personId: id } });
      await tx.sequenceEnrollment.deleteMany({ where: { personId: id } });
      // Synced sipgate entries stay (dedup by sipgateId), just unmatched.
      await tx.sipgateCallLog.updateMany({
        where: { OR: [{ personId: id }, { mirroredCall: { personId: id } }] },
        data: { personId: null, mirroredCallId: null },
      });
      await tx.call.deleteMany({ where: { personId: id } });
      await tx.deal.updateMany({ where: { personId: id }, data: { personId: null } });
      await tx.person.delete({ where: { id } });
      return;
    case "COMPANY":
      await tx.person.updateMany({ where: { companyId: id }, data: { companyId: null } });
      await tx.deal.updateMany({ where: { companyId: id }, data: { companyId: null } });
      await tx.company.delete({ where: { id } });
      return;
    case "DEAL":
      await tx.call.updateMany({ where: { dealId: id }, data: { dealId: null } });
      await tx.onboardingProject.deleteMany({ where: { dealId: id } });
      await tx.erpExportLog.deleteMany({ where: { dealId: id } });
      await tx.deal.delete({ where: { id } });
      return;
  }
}

export type EntityRef = { entityType: CrmEntityType; entityId: string };

export type ExistenceClient = Pick<Prisma.TransactionClient, "person" | "company" | "deal">;

const refKey = (ref: EntityRef) => `${ref.entityType}:${ref.entityId}`;

/**
 * Keeps only refs whose entity still exists — one query per entity type.
 * Polymorphic rows have no FK, so rows orphaned before #77 (or written by
 * a path that skips deleteEntityCascade) are filtered out at read time.
 */
export async function filterExistingRefs<T extends EntityRef>(
  db: ExistenceClient,
  refs: T[]
): Promise<T[]> {
  const idsOf = (type: CrmEntityType) => [
    ...new Set(refs.filter((r) => r.entityType === type).map((r) => r.entityId)),
  ];
  const lookup = (ids: string[], find: (ids: string[]) => Promise<{ id: string }[]>) =>
    ids.length > 0 ? find(ids) : Promise.resolve([]);
  const select = { id: true } as const;

  const [people, companies, deals] = await Promise.all([
    lookup(idsOf("PERSON"), (ids) => db.person.findMany({ where: { id: { in: ids } }, select })),
    lookup(idsOf("COMPANY"), (ids) => db.company.findMany({ where: { id: { in: ids } }, select })),
    lookup(idsOf("DEAL"), (ids) => db.deal.findMany({ where: { id: { in: ids } }, select })),
  ]);
  const existing = new Set([
    ...people.map((p) => `PERSON:${p.id}`),
    ...companies.map((c) => `COMPANY:${c.id}`),
    ...deals.map((d) => `DEAL:${d.id}`),
  ]);
  return refs.filter((r) => existing.has(refKey(r)));
}
