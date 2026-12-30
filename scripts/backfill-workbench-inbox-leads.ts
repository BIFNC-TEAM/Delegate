import { prisma } from "../packages/web-data/src/prisma";
import {
  commercialIntent,
  readableMessage,
  recordCommercialLead,
} from "../packages/web-data/src/workbench-inbox-actions";

// The same evidence key and recognition rules are used on live message ingestion.
async function main() {
  const startedAt = new Date();
  let cursor = "",
    scanned = 0,
    matched = 0;
  for (;;) {
    const messages = await prisma.message.findMany({
      where: {
        id: { gt: cursor },
        createdAt: { lte: startedAt },
        senderType: "AUDIENCE",
        text: { not: null },
        redactedAt: null,
        identifiedLead: null,
        conversation: { representativeId: { startsWith: "onboarding-" } },
        OR: [
          { retentionExpiresAt: null },
          { retentionExpiresAt: { gt: new Date() } },
        ],
      },
      select: { id: true, text: true, conversationId: true },
      orderBy: { id: "asc" },
      take: 200,
    });
    if (!messages.length) break;
    for (const candidate of messages) {
      if (!candidate.text || !commercialIntent(candidate.text)) continue;
      const saved = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${candidate.conversationId}))`;
        const m = await tx.message.findUnique({
          where: { id: candidate.id },
          include: {
            conversation: {
              select: { representativeId: true, contactId: true },
            },
          },
        });
        if (!m?.text || !readableMessage(m) || !commercialIntent(m.text))
          return false;
        await recordCommercialLead(tx, {
          ...m.conversation,
          conversationId: m.conversationId,
          messageId: m.id,
          episodeId: m.episodeId,
          text: m.text,
        });
        return true;
      });
      if (saved) matched++;
    }
    scanned += messages.length;
    cursor = messages[messages.length - 1]!.id;
  }
  console.log(
    `Checked ${scanned} messages, matched ${matched} commercial inquiries.`,
  );
}
main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
