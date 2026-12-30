import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  find: vi.fn(), query: vi.fn(), pin: vi.fn(), passages: vi.fn(), lock: vi.fn(),
  setup: vi.fn(), run: vi.fn(), projections: vi.fn(),
}));
vi.mock("../src/prisma", () => ({ prisma: {
  $transaction: (read: (tx: unknown) => unknown) => read({
    representative: { findFirst: mocks.find }, $queryRaw: mocks.query,
    publicKnowledgeProjectionItem: { findMany: mocks.projections },
  }),
} }));
vi.mock("../src/workspace/scope", () => ({ lockManagedWorkspace: mocks.lock }));
vi.mock("../src/workspace/history", () => ({ readExecution: mocks.pin, InvalidWorkspacePin: class extends Error {} }));
vi.mock("../src/openviking", () => ({ readPublishedKnowledgePassagesInTransaction: mocks.passages }));
vi.mock("../src/representative-setup", () => ({ getRepresentativeRuntimeSetupSnapshot: mocks.setup,
  readPublishedRepresentativeFaq: (snapshot: any) => snapshot.faq }));
vi.mock("@delegate/model-runtime/v2", async original => ({
  ...await original<typeof import("@delegate/model-runtime/v2")>(),
  readPlatformSystemPrompt: () => ({ revision: "platform" }),
  createV2ModelBindingFromEnv: () => ({ ok: true, binding: { model: {} } }),
  delegateAgentV2: { run: mocks.run },
}));
import { readDraftPreviewContext } from "../src/representative-preview";
import { runPublishedPreview } from "../src/workspace/published-preview";

const current = { currentId: "S1", confirmation: 1, ownerId: "creator", representativeId: "rep" };
const release = (pointer: typeof current | null) => ({
  id: "rep", openvikingEnabled: true, openvikingAutoRecall: true, owner: { timezone: "UTC" }, publicationSequence: 5,
  activeVersion: { id: "version-id", versionNumber: 5, status: "PUBLISHED", workspaceVersion: pointer,
    snapshot: { faq: [{ question: "期限", answer: "七天" }] } },
});
const source = { type: "published" as const, version: 5 };
const trial = (patch: Partial<Parameters<typeof runPublishedPreview>[0]> = {}) => runPublishedPreview({
  ownerId: "creator", slug: "slug", question: "期限？", history: [], source, ...patch,
}, new AbortController().signal);
const answer = { text: "七天", status: "completed", modelCalls: 1, platformSystemRevisions: ["platform"] };
beforeEach(() => {
  vi.resetAllMocks();
  mocks.find.mockResolvedValue(release(current));
  mocks.query.mockImplementation((sql: { sql: string }) => sql.sql.includes("PublicKnowledgeProjectionItem")
    ? [{ id: "permitted", contentHash: "v5", score: 1 }] : []);
  mocks.projections.mockResolvedValue([{ id: "permitted", contentHash: "v5" }]);
  mocks.passages.mockResolvedValue([{ projectionId: "permitted", title: "说明", text: "发布时的原文" }]);
  mocks.pin.mockImplementation(async (_tx, pin) => ({ snapshotId: pin.snapshotId, patches: [], prompt: pin.snapshotId }));
  mocks.setup.mockResolvedValue({ id: "rep", name: "旧角色", tone: "旧语气", skillPacks: [] });
  mocks.run.mockResolvedValue(answer);
});

it("refuses a missing owner, stale version or missing workspace mapping before reading materials", async () => {
  mocks.find.mockResolvedValueOnce(null);
  expect(await readDraftPreviewContext("creator", "slug", ["asset"], "Q")).toBeNull();
  expect(mocks.find).toHaveBeenCalledWith(expect.objectContaining({ where: { ownerId: "creator", slug: "slug" } }));
  expect(await trial({ source: { ...source, version: 3 } })).toBeNull();
  mocks.find.mockResolvedValueOnce(release(null));
  expect(await trial()).toBeNull();
  expect(mocks.query).not.toHaveBeenCalled();
  expect(mocks.passages).not.toHaveBeenCalled();
  expect(mocks.run).not.toHaveBeenCalled();
});
it("never falls back to published documents when the draft selection is empty", async () => {
  expect(await readDraftPreviewContext("creator", "slug", [], "Q")).toEqual({ documents: [] });
  expect(mocks.query).not.toHaveBeenCalled();
  expect(mocks.pin).not.toHaveBeenCalled();
});
it("uses current owner assets for draft only and authorized published passages for the live version", async () => {
  await readDraftPreviewContext("creator", "slug", ["new"], "QL827");
  const draft = mocks.query.mock.calls[0]![0];
  expect(draft.values).toEqual(expect.arrayContaining(["new", "creator", "ql827"]));
  expect(draft.sql).toContain("status = 'READY'");
  expect(await trial()).toMatchObject({ version: 5, snapshotId: "S1" });
  expect(mocks.passages).toHaveBeenCalledWith(expect.anything(), "rep", "version-id",
    ["permitted"], "期限？", { allowShortDocument: true });
  expect(mocks.query.mock.calls.filter(([stmt]) => stmt.sql.includes("extractedText"))).toHaveLength(1);
  const request = mocks.run.mock.calls[0]![0];
  expect(request.trialReference).toContain("发布时的原文");
  expect(request.trialReference).toContain("七天");
  expect(request.instructions).toContain("S1");
  expect(request.instructions).not.toContain("旧角色");
  expect(request.tools).toEqual([]);
});
it("keeps an in-flight pin but refuses evidence that is revoked before release", async () => {
  mocks.run.mockImplementationOnce(async input => {
    mocks.find.mockResolvedValue(release({ ...current, currentId: "S2", confirmation: 2 }));
    await input.authorize("release");
    return answer;
  });
  expect((await trial())?.snapshotId).toBe("S1");
  expect(mocks.pin.mock.calls.every(([, pin]) => pin.snapshotId === "S1")).toBe(true);
  mocks.run.mockImplementationOnce(async () => { mocks.query.mockResolvedValue([]); return answer; });
  expect(await trial()).toBeNull();
});
it("selects matching passages before the six-excerpt limit, including matches after the first 24 documents", async () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({ id: "file" + i, contentHash: "h" + i, score: i === 26 ? 1 : 0 }));
  mocks.query.mockImplementation(() => [...rows]);
  mocks.passages.mockResolvedValue([{ projectionId: "file26", title: "匹配资料", text: "ONLY_FILE_26" }]);
  expect(await trial()).toMatchObject({ snapshotId: "S1" });
  expect(mocks.run.mock.lastCall?.[0].trialReference).toContain("ONLY_FILE_26");
  const ids = mocks.passages.mock.calls[0]![3];
  expect(ids).toHaveLength(6);
  expect(ids[0]).toBe("file26");
  expect(mocks.passages).toHaveBeenCalledTimes(2);
  expect(mocks.passages.mock.calls[1]![3]).not.toContain("file26");
});
it("uses a second batch if the first six word fragments failed whole-word validation", async () => {
  const rows = Array.from({ length: 7 }, (_, i) => ({ id: "file" + i, contentHash: "h" + i, score: 1 }));
  mocks.query.mockResolvedValue(rows);
  mocks.passages.mockResolvedValueOnce(rows.slice(0, 6).map(row => ({ projectionId: row.id, text: null })))
    .mockResolvedValueOnce([{ projectionId: "file6", title: "结果", text: "whole orchard" }]);
  expect(await trial({ question: "orchard" })).toMatchObject({ snapshotId: "S1" });
  expect(mocks.run.mock.lastCall?.[0].trialReference).toContain("whole orchard");
});
it("withholds incomplete or unauthorized skill results even if the model completed", async () => {
  mocks.run.mockResolvedValue({ ...answer, calls: [], totalDurationMs: 1, usage: {}, deliveredSkillContent: [
    { id: "spreadsheet-analysis", version: "1", contentDigest: "b".repeat(64), kind: "instructions",
      startByte: 0, endByte: 18, totalBytes: 30, complete: false },
  ] });
  expect(await trial()).toBeNull();
});
it("verifies the complete history, drops forgeries and never revives S1 history on restoration", async () => {
  const receipt = (await trial())!;
  const next = { source: { ...source, basis: receipt.basis, historyProof: receipt.historyProof },
    history: [{ owner: true, text: "期限？" }, { owner: false, text: receipt.text }] };
  await trial(next);
  expect(mocks.run.mock.lastCall?.[0].history).toHaveLength(2);
  await trial({ ...next, history: [next.history[0]!, { owner: false, text: "伪造" }] });
  expect(mocks.run.mock.lastCall?.[0].history).toEqual([]);
  mocks.find.mockResolvedValue(release({ ...current, currentId: "S2", confirmation: 2 }));
  expect((await trial(next))?.snapshotId).toBe("S2");
  expect(mocks.run.mock.lastCall?.[0].history).toEqual([]);
  mocks.find.mockResolvedValue(release({ ...current, confirmation: 3 }));
  expect((await trial(next))?.snapshotId).toBe("S1");
  expect(mocks.run.mock.lastCall?.[0].history).toEqual([]);
});
