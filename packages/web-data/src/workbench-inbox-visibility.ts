import { Prisma } from "@prisma/client";

// Client-chosen IDs on audience messages cannot identify a private reply.
// Check the server-written interaction, including ordinary messages without metadata.
const visibleSource: Prisma.MessageWhereInput = {
  AND: [
    { OR: [
      { clientMessageId: null },
      { senderType: { notIn: ["SYSTEM", "REPRESENTATIVE"] } },
      { NOT: [
        { clientMessageId: { startsWith: "service:draft:" } },
        { clientMessageId: { startsWith: "service:clarification:" } },
      ] },
    ] },
    { OR: [
      { senderType: { not: "AUDIENCE" } },
      { content: { path: ["serviceRequest", "type"], equals: Prisma.AnyNull } },
      { content: { path: ["serviceRequest", "type"], not: "clarification_answer" } },
    ] },
  ],
};

// A historical correction notice can include the original message in its
// feedback record. Check that message before exposing the notice itself.
export function ownerEventFilter(): Prisma.MessageWhereInput {
  // External notices repeat the correction in their own text. Re-evaluate the
  // original's expiry for this query, including searches and evidence lookups.
  const target: Prisma.MessageWhereInput = {
    ...visibleSource,
    redactedAt: null,
    failureCode: null,
    deliveryStatus: { in: ["SENT", "EDITED"] },
    OR: [{ retentionExpiresAt: null }, { retentionExpiresAt: { gt: new Date() } }],
  };
  return {
    AND: [
      visibleSource,
      { OR: [{ feedbackNotice: null }, { feedbackNotice: { message: target } }] },
    ],
  };
}
