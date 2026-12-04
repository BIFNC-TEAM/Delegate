import type { Prisma } from "@prisma/client";
import { serviceRequestVisitorLabel } from "@delegate/domain/service-request-content";

/** Called only after the application rows have been authorized. */
export async function serviceRequestVisitorNames(tx: Prisma.TransactionClient, contactIds: string[]) {
  const contacts = await tx.contact.findMany({ where: { id: { in: [...new Set(contactIds)] } }, select: {
    id: true, displayName: true,
    audienceIdentity: { select: { account: { select: { authIdentities: {
      where: { status: "ACTIVE", displayName: { not: null } }, orderBy: { lastAuthenticatedAt: "desc" }, take: 1, select: { displayName: true },
    } } } } },
  } });
  return new Map(contacts.map(contact => {
    const name = contact.displayName?.trim();
    return [contact.id, serviceRequestVisitorLabel(name && name !== "Web visitor" ? name : contact.audienceIdentity?.account?.authIdentities[0]?.displayName)];
  }));
}


/** Enrich authorized records with neutral party names, never relative pronouns. */
export async function withServiceRequestPartyNames<T extends { contactId: string; ownerId: string }>(tx: Prisma.TransactionClient, rows: T[]) {
  const [visitors, owners] = await Promise.all([
    serviceRequestVisitorNames(tx, rows.map(row => row.contactId)),
    tx.owner.findMany({ where: { id: { in: [...new Set(rows.map(row => row.ownerId))] } }, select: { id: true, displayName: true } }),
  ]);
  const ownerNames = new Map(owners.map(owner => [owner.id, serviceRequestVisitorLabel(owner.displayName || "owner")]));
  return rows.map(row => ({ ...row, visitorName: visitors.get(row.contactId) ?? "访客", ownerName: ownerNames.get(row.ownerId) ?? "owner" }));
}
