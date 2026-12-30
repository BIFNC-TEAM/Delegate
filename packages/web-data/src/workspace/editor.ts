import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { acquireRepresentativeKnowledgePackLock } from "../knowledge-pack-lock";
import { RepresentativeAccessError } from "../owner-access";
import { prisma } from "../prisma";
import { renderAgentsPrompt } from "./agents-merge";
import { planAgents } from "./candidate";
import { agentsFormSchema } from "./agents-form";
import { generateAgentsMd, updateAgentsForm } from "./agents";
import { lockManagedWorkspace, workspaceSelection } from "./scope";

type Target = { ownerId: string; slug: string };
type Tx = Prisma.TransactionClient;
export const ownerBody = z.strictObject({ text: z.string().refine(value => !value.includes("\0")) });
export const localBody = ownerBody.extend({ selection: workspaceSelection });
const meta = {
  action: z.literal("save"), operationId: z.string().uuid(), expectedRevision: z.string().min(1).nullable(),
};
const saveRequest = z.discriminatedUnion("scope", [
  ownerBody.extend({ ...meta, scope: z.literal("owner") }),
  localBody.extend({ ...meta, scope: z.literal("representative") }),
]);
const toneRequest = z.strictObject({
  value: z.string().trim().min(1).max(600).refine(value => !value.includes("\0")),
  expectedRevision: z.string().min(1),
  operationId: meta.operationId,
});
const receipt = z.strictObject({ revisionId: z.string().min(1) });
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export class WorkspaceEditorError extends Error {
  constructor(readonly code: "WORKSPACE_NO_RELEASE_CHANGE" | "WORKSPACE_SETUP_INCOMPLETE" | "WORKSPACE_INVALID" | "WORKSPACE_CONFLICT") {
    super(code);
  }
}

export async function lockEditor(tx: Tx, { ownerId, slug }: Target) {
  const target = await tx.representative.findFirst({ where: { slug, ownerId }, select: { id: true } });
  if (!target) throw new RepresentativeAccessError("Representative not found.", 404);
  await lockManagedWorkspace(tx, ownerId, target.id);
  const rep = await tx.representative.findUniqueOrThrow({
    where: { id: target.id, ownerId, slug },
    select: { id: true, ownerId: true, lifecycleState: true, activeVersionId: true, displayName: true,
      roleSummary: true, languages: true, tone: true, handoffPrompt: true },
  });
  if (rep.lifecycleState === "DRAFT" && !rep.activeVersionId) throw new WorkspaceEditorError("WORKSPACE_SETUP_INCOMPLETE");
  return rep;
}

type Rep = Awaited<ReturnType<typeof lockEditor>>;
function initial(rep: Rep) {
  const fields = agentsFormSchema.safeParse({
    name: rep.displayName, roleSummary: rep.roleSummary, languages: rep.languages, tone: rep.tone,
    handoffMessage: rep.handoffPrompt,
  });
  if (!fields.success || !Array.isArray(fields.data.languages)) throw new WorkspaceEditorError("WORKSPACE_SETUP_INCOMPLETE");
  const text = generateAgentsMd(fields.data);
  // Reading the editor never creates history. Bind a first save to the exact generated form.
  return { text, selection: { owner: false, representative: true }, id: "initial-" + digest([rep.id, text]), sequence: 0 };
}

export function stream(rep: Pick<Rep, "id" | "ownerId">, scope: "owner" | "representative") {
  return scope === "owner"
    ? { ownerId: rep.ownerId, representativeId: null, stream: "agents:owner" }
    : { ownerId: rep.ownerId, representativeId: rep.id, stream: "agents:rep:" + rep.id };
}

async function head(tx: Tx, rep: Rep, scope: "owner" | "representative") {
  return tx.workspaceRevision.findFirst({
    where: stream(rep, scope), orderBy: { sequence: "desc" },
    select: { id: true, sequence: true, content: true },
  });
}

async function localHead(tx: Tx, rep: Rep) {
  const row = await head(tx, rep, "representative");
  return row ? { ...localBody.parse(row.content), id: row.id, sequence: row.sequence! } : initial(rep);
}

// The setup transaction already owns the representative row lock. Capture the agreed
// initial fields once, before later public-profile edits can be confused with instructions.
export async function initializeWorkspaceDraft(tx: Tx, before: Rep, after: Rep) {
  if (await head(tx, after, "representative")) return;
  const first = before.lifecycleState === "DRAFT" && !before.activeVersionId;
  let source;
  try {
    source = initial(first ? after : before);
  } catch (error) {
    if (first || !(error instanceof WorkspaceEditorError)) throw error;
    // A legacy row may never have had a complete set of fields.
    source = initial(after);
  }
  const { text, selection } = source;
  await tx.workspaceRevision.create({
    data: { ...stream(after, "representative"), sequence: 1, content: { text, selection } },
    select: { id: true },
  });
}

export function draftSources(tx: Tx, rep: Rep) {
  return {
    local: () => localHead(tx, rep),
    owner: async () => {
      const row = await head(tx, rep, "owner");
      return row ? { id: row.id, text: ownerBody.parse(row.content).text } : { id: "empty", text: "[关]" };
    },
  };
}

// Trial and editor derive the same initial file. Read a shared body only after
// the local selection authorizes that source.
export async function trialAgentsPrompt(tx: Tx, rep: Rep,
  expected?: { revisionId: string; ownerRevisionId: string | null }) {
  const { merged, basis } = await planAgents({ mode: "personal", owner: "latest" }, null, draftSources(tx, rep));
  const ownerId = basis.owner?.id === "empty" ? null : basis.owner?.id ?? null;
  if (expected && (basis.local.id !== expected.revisionId || ownerId !== expected.ownerRevisionId)) {
    throw new WorkspaceEditorError("WORKSPACE_CONFLICT");
  }
  if (!merged.ok) throw new WorkspaceEditorError("WORKSPACE_INVALID");
  // A title can contain free text. The immutable revision and original line
  // locate the module without copying any title or body into the receipt.
  const instructionSources = merged.sources.map(({ scope, revisionId, line, key }) =>
    ({ scope, revisionId, line, ...(key ? { key } : {}) }));
  return { prompt: renderAgentsPrompt(merged.segments), instructionSources };
}

export function readWorkspaceDraft(target: Target) {
  return prisma.$transaction(async tx => {
    const rep = await lockEditor(tx, target);
    const local = await localHead(tx, rep);
    const owner = await head(tx, rep, "owner");
    const live = rep.activeVersionId && rep.lifecycleState === "PUBLISHED" && await tx.workspaceSnapshot.findFirst({
      where: { ownerId: rep.ownerId, representativeId: rep.id, versionId: rep.activeVersionId,
        currentFor: { some: { versionId: rep.activeVersionId } } },
      select: { id: true },
    });
    return {
      ...(live ? { live: true } : {}),
      representative: { text: local.text, revisionId: local.id },
      owner: { text: owner ? ownerBody.parse(owner.content).text : "[关]", revisionId: owner?.id ?? null },
      selection: local.selection, published: !!rep.activeVersionId,
    };
  });
}

async function lockDraftEdit(tx: Tx, target: Target, toneOnly: boolean) {
  const rep = await lockEditor(tx, target);
  if (toneOnly && !rep.id.startsWith("onboarding-")) throw new WorkspaceEditorError("WORKSPACE_INVALID");
  // One short lock covers first writes to the shared file and operation keys across all siblings.
  const lock = "workspace:edit:" + rep.ownerId;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lock}, 0))`;
  return rep;
}

type LocalHead = Awaited<ReturnType<typeof localHead>>;

async function toneState(tx: Tx, rep: Rep, local: LocalHead) {
  // Keep the editor's source rules. Only explicitly selected parents are read.
  const { basis, merged } = await planAgents({ mode: "personal", owner: "latest" }, null,
    { ...draftSources(tx, rep), local: async () => local });
  await acquireRepresentativeKnowledgePackLock(tx, rep.id, { required: true });
  const state = await tx.representative.findUniqueOrThrow({
    where: { id: rep.id, ownerId: rep.ownerId },
    select: {
      workspaceSequence: true, workspaceAuthoritySequence: true, publicationSequence: true,
      knowledgePack: { select: { id: true, revision: true } },
      activeVersion: { select: { id: true, representativeId: true, status: true,
        workspaceVersion: { select: { ownerId: true, representativeId: true, currentId: true, basisId: true, confirmation: true } },
      } },
    },
  });
  const active = state.activeVersion;
  const live = rep.lifecycleState === "PUBLISHED" && active?.status === "PUBLISHED"
    && active.representativeId === rep.id && active.workspaceVersion?.ownerId === rep.ownerId
    && active.workspaceVersion.representativeId === rep.id;
  // A missing local file must not materialize a new instruction from profile
  // columns. An unmappable or inactive base has no resolved tone source.
  const value = local.sequence > 0 ? merged.values?.tone ?? null : null;
  const source = value ? merged.sources.find(entry => entry.key === "tone")?.scope ?? null : null;
  const revision = digest(["workspace-tone", rep.ownerId, rep.id, rep.lifecycleState, rep.activeVersionId,
    local.id, local.selection, basis.owner?.id ?? null, state]);
  return { value: source ? value : null, source, editable: source !== null, revision, live };
}

export function readWorkspaceTone(target: Target) {
  return prisma.$transaction(async tx => {
    const rep = await lockDraftEdit(tx, target, true);
    return toneState(tx, rep, await localHead(tx, rep));
  });
}

async function toneEdit(tx: Tx, rep: Rep, local: LocalHead, request: z.infer<typeof toneRequest>) {
  const current = await toneState(tx, rep, local);
  if (current.revision !== request.expectedRevision) throw new WorkspaceEditorError("WORKSPACE_CONFLICT");
  if (!current.editable) throw new WorkspaceEditorError("WORKSPACE_INVALID");
  try {
    return { scope: "representative" as const, expectedRevision: local.id, selection: local.selection,
      text: updateAgentsForm(local.text, { tone: request.value }) };
  } catch {
    throw new WorkspaceEditorError("WORKSPACE_INVALID");
  }
}

export async function saveWorkspaceDraft(target: Target, payload: unknown) {
  const parsed = saveRequest.safeParse(payload);
  if (!parsed.success) throw new WorkspaceEditorError("WORKSPACE_INVALID");
  return persistDraft(target, parsed.data);
}

export async function saveWorkspaceTone(target: Target, payload: unknown) {
  const parsed = toneRequest.safeParse(payload);
  if (!parsed.success) throw new WorkspaceEditorError("WORKSPACE_INVALID");
  return persistDraft(target, parsed.data);
}

function persistDraft(target: Target, request: z.infer<typeof saveRequest> | z.infer<typeof toneRequest>) {
  return prisma.$transaction(async tx => {
    const rep = await lockDraftEdit(tx, target, !("scope" in request));
    const key = { ownerId: rep.ownerId, operationId: request.operationId };
    const requestDigest = digest("scope" in request ? [rep.id, request] : ["workspace-tone", rep.id, request]);
    const previous = await tx.workspaceReceipt.findUnique({ where: { ownerId_operationId: key } });
    if (previous) {
      if (previous.requestDigest !== requestDigest) throw new WorkspaceEditorError("WORKSPACE_CONFLICT");
      return receipt.parse(previous.result);
    }
    const local = await localHead(tx, rep);
    const input = "scope" in request ? request : await toneEdit(tx, rep, local, request);
    const current = input.scope === "owner" ? await head(tx, rep, "owner") : local;
    if ((current?.id ?? null) !== input.expectedRevision) throw new WorkspaceEditorError("WORKSPACE_CONFLICT");
    const content = input.scope === "owner" ? { text: input.text } : { text: input.text, selection: input.selection };
    const unchanged = input.scope === "owner"
      ? current && "content" in current && ownerBody.parse(current.content).text === input.text
      : local.sequence > 0 && local.text === input.text && local.selection.owner === input.selection.owner
        && local.selection.representative === input.selection.representative;
    const revision = unchanged && current ? current : await tx.workspaceRevision.create({
      data: { ...stream(rep, input.scope), content, sequence: (current?.sequence ?? 0) + 1 }, select: { id: true },
    });
    const result = { revisionId: revision.id };
    await tx.workspaceReceipt.create({ data: { ...key, requestDigest, result } });
    return result;
  });
}

const historyQuery = z.strictObject({
  history: z.enum(["owner", "representative"]),
  before: z.string().regex(/^[1-9]\d{0,9}$/u).transform(Number).pipe(z.number().max(2147483647)).optional(),
});

export async function readDraftHistory(target: Target, query: unknown) {
  const parsed = historyQuery.safeParse(query);
  if (!parsed.success) throw new WorkspaceEditorError("WORKSPACE_INVALID");
  const { history, before } = parsed.data;
  return prisma.$transaction(async tx => {
    const rep = await lockEditor(tx, target);
    const rows = await tx.workspaceRevision.findMany({
      where: { ...stream(rep, history), ...(before ? { sequence: { lt: before } } : {}) },
      orderBy: { sequence: "desc" }, take: 11,
      select: { id: true, sequence: true, createdAt: true, content: true },
    });
    const items = rows.slice(0, 10).map(row => ({
      revisionId: row.id, sequence: row.sequence!, createdAt: row.createdAt.toISOString(),
      ...(history === "owner" ? ownerBody : localBody).parse(row.content),
    }));
    return { items, before: rows.length > 10 ? items.at(-1)!.sequence : null };
  });
}
