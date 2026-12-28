import { randomUUID } from "node:crypto";
import { prisma } from "../src/prisma";
import { readWorkspaceDraft, saveWorkspaceDraft } from "../src/workspace/editor";
import { createPublishedInstructions } from "../src/workspace/activation";

type Target = { ownerId: string; representativeId: string; versionId: string; slug: string };
const shared = "[开]\n# Refund\n7 days\n# Shipping\n3 days";
const latest = shared.replace("7 days", "14 days").replace("3 days", "5 days");
async function edit(t: Target, scope: "representative" | "owner", text: string, owner = true) {
  const draft = await readWorkspaceDraft(t);
  return saveWorkspaceDraft(t, {
    action: "save", expectedRevision: draft[scope].revisionId, scope, text, operationId: randomUUID(),
    ...(scope === "representative" ? { selection: { representative: true, owner } } : {}),
  });
}

async function setup(text: string, owner = true, upper = shared, existing?: string) {
  const ownerId = existing ?? (await prisma.owner.create({ data: { displayName: "Fixture" } })).id;
  const rep = await prisma.representative.create({ data: {
    ownerId, slug: randomUUID(), displayName: "Shop", roleSummary: "Support", tone: "plain",
    languages: ["en"], handoffPrompt: "Help", freeScope: [], paywalledIntents: [], allowedSkills: [],
    actionGate: {}, lifecycleState: "CONFIGURING",
  } });
  const version = await prisma.representativeVersion.create({ data: {
    representativeId: rep.id, versionNumber: 5, snapshot: {
      identity: { displayName: "Shop", roleSummary: "Support", tone: "plain", languages: ["en"] },
      conversation: { freeReplyLimit: 2, handoffWindowHours: 24, handoffPrompt: "Help" },
      publicMode: true, skills: [], knowledge: null,
    },
  } });
  const t = { ownerId, representativeId: rep.id, versionId: version.id, slug: rep.slug };
  if (!existing) await edit(t, "owner", upper);
  await edit(t, "representative", text, owner);
  await prisma.$transaction(async tx => {
    await tx.representative.update({ where: { id: rep.id }, data: { activeVersionId: version.id, lifecycleState: "PUBLISHED" } });
    await createPublishedInstructions(tx, t);
  });
  return t;
}
async function newChat(t: Target) {
  await prisma.representativeChannelBinding.upsert({
    where: { representativeId_kind: { representativeId: t.representativeId, kind: "WEB" } },
    create: { representativeId: t.representativeId, kind: "WEB", status: "CONNECTED", healthStatus: "HEALTHY" },
    update: {},
  });
  const contact = await prisma.contact.create({ data: { representativeId: t.representativeId, sourceChannel: "web" } });
  const { id: conversationId } = await prisma.conversation.create({ data: {
    representativeId: t.representativeId, contactId: contact.id, channel: "PRIVATE_CHAT", state: "AI_QUEUED",
    channelBindings: { create: { kind: "WEB", externalConversationId: randomUUID() } },
  } });
  return { conversationId, representativeSlug: t.slug, clientMessageId: randomUUID(), text: "Hi", channel: "web" as const };
}

export { type Target, edit, setup, newChat, shared, latest };

// Model either the selected representative's editor or a sibling editor.
// Commit the Owner change only after PostgreSQL observes the competing reader.
export async function duringOwnerSave<T>(
  target: Pick<Target, "ownerId" | "representativeId">,
  lock: "representative" | "owner", revisionId: string, text: string, start: () => Promise<T>,
) {
  const { ownerId, representativeId } = target;
  const { outcome } = await prisma.$transaction(async tx => {
    if (lock === "representative") {
      await tx.$executeRaw`SELECT id FROM "Representative" WHERE id = ${representativeId} FOR UPDATE`;
    }
    const key = "workspace:edit:" + ownerId;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
    const head = await tx.workspaceRevision.findUniqueOrThrow({ where: { id: revisionId } });
    await tx.workspaceRevision.create({ data: { ownerId, stream: "agents:owner",
      sequence: head.sequence! + 1, content: { text } } });
    // Returning the promise inside an object lets the writer commit before awaiting the reader.
    const outcome = start().then(value => ({ value }), error => ({ error }));
    for (let n = 0; n < 120; n++) {
      const [row] = await tx.$queryRaw<{ blocked: boolean }[]>`
        SELECT EXISTS (SELECT 1 FROM pg_locks WHERE NOT granted
          AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS blocked
      `;
      if (row?.blocked) return { outcome };
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    throw Error("Workspace reader never waited for the draft writer");
  });
  const result = await outcome;
  if ("error" in result) throw result.error;
  return result.value;
}
