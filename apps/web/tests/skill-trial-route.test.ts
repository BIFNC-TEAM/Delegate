import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "../app/api/dashboard/skills/trials/route";

const mocks = vi.hoisted(() => ({
  run: vi.fn(), create: vi.fn(), load: vi.fn(), published: vi.fn(), draft: vi.fn(), record: vi.fn(),
  authorize: vi.fn(), fixed: vi.fn(), builtin: vi.fn(), begin: vi.fn(), finish: vi.fn(),
}));
vi.mock("../app/api/dashboard/auth", () => ({
  dashboardAuthErrorResponse: () => null, requireDashboardRepresentativeAccess: mocks.authorize,
}));
vi.mock("@delegate/model-runtime/v2", () => ({
  resolveV2Budget: () => ({ modelTurns: 4 }),
  createV2ModelBindingFromEnv: () => ({ ok: true, binding: {} }),
  createV2Capabilities: async ({ fixedSkills }: { fixedSkills: unknown }) => fixedSkills,
  delegateAgentV2: { run: mocks.run },
}));
vi.mock("@delegate/web-data", async () => ({
  ...await import("../../../packages/web-data/src/skill-delivery"),
  assertOwnerCanManageSkills: vi.fn(), confirmSkillTrial: vi.fn(),
  loadSkillTrialDraft: mocks.draft, beginSkillTrial: mocks.begin, finishSkillTrial: mocks.finish,
  getRepresentativeSetupSnapshot: () => ({ id: "rep", skillPacks: [pack] }),
  getRepresentativeRuntimeSetupSnapshot: mocks.published,
  createClawHubSkillAdapter: mocks.fixed,
  clawHubSkillResourceId: () => "b".repeat(64),
  resolveClawHubRuntimeRelease: mocks.load, resolveBuiltinTrialRelease: mocks.builtin,
  recordRepresentativeSkillDiagnostic: mocks.record,
  summarizeRepresentativeSkillDiagnostic: (await import("../../../packages/web-data/src/representative-skill-diagnostics")).summarizeRepresentativeSkillDiagnostic,
  prisma: { representativeSkillTrial: { create: mocks.create } },
}));

const identity = { id: "@a/writer", version: "1", contentDigest: "sha256:" + "a".repeat(64) };
const pack = { ...identity, id: "pack", slug: identity.id, source: "clawhub", releaseId: "release", enabled: true };
const instructions = { ...identity, kind: "instructions", startByte: 0, endByte: 4, totalBytes: 4, complete: true };
const resource = { ...instructions, kind: "resource", resourceId: "b".repeat(64) };
const ok = { status: "completed", text: "output", skillDiscovery: "matched", calls: [], modelCalls: 1, platformSystemRevisions: ["platform-1"],
  totalDurationMs: 5, usage: { inputTokens: 12, outputTokens: 4 }, deliveredSkillContent: [instructions, resource] };

async function trial(action = "try") {
  const response = await POST(new Request("https://local.test/trials", {
    method: "POST", body: JSON.stringify({ rep: "lin", operationId: randomUUID(), text: "Rewrite", explicit: false,
      action, releaseId: pack.releaseId, contentDigest: identity.contentDigest }),
  }));
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  return response.json();
}

describe("trial credentials require actual delivery to the model", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.authorize.mockResolvedValue({ ownerId: "owner" });
    mocks.draft.mockResolvedValue({ fingerprint: "draft", platformRevision: "platform-1", rep: { id: "rep", activeVersionId: "v1" } });
    mocks.load.mockResolvedValue({ instructions: "root", textResources: [{ path: "guide", size: 4 }],
      contentIndex: { required: ["guide"], scenes: {} } });
    mocks.fixed.mockImplementation(options => options);
    mocks.run.mockResolvedValue(ok);
    mocks.create.mockResolvedValue({ id: "receipt" });
    mocks.begin.mockResolvedValue(null);
    mocks.finish.mockImplementation(async data => data.success ? mocks.create(data.evidence) : null);
  });

  it("rejects a result sent with another model profile despite complete skill delivery", async () => {
    mocks.draft.mockResolvedValue({ fingerprint: "draft", platformRevision: "platform-1",
      modelProfile: "a".repeat(64), rep: { id: "rep" } });
    mocks.run.mockResolvedValue({ ...ok, modelProfile: "b".repeat(64) });
    expect((await trial()).candidate.complete).toBe(false);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("reads a built-in only from its verified release and gives no code tools to the model", async () => {
    const sheet = { ...pack, source: "builtin", id: "sheet", slug: "builtin/spreadsheet-analysis", releaseId: "sheet-v1" };
    mocks.draft.mockResolvedValue({ fingerprint: "draft", platformRevision: "platform-1",
      rep: { id: "rep" }, builtins: [sheet] });
    mocks.builtin.mockResolvedValue({ instructions: "root", textResources: [], contentIndex: { required: [], scenes: {} } });
    mocks.run.mockResolvedValue({ ...ok, deliveredSkillContent: [{ ...instructions, id: sheet.slug }] });
    const request = () => new Request("https://local.test/trials", {
      method: "POST", body: JSON.stringify({ rep: "lin", operationId: randomUUID(), text: "CSV", action: "try", explicit: true,
        releaseId: sheet.releaseId, contentDigest: sheet.contentDigest }),
    });
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect((await response.json()).candidate).toMatchObject({ complete: true, trialId: "receipt", required: [] });
    expect(mocks.run.mock.calls[0]![0].selectedSkill.id).toBe(sheet.slug);
    expect(mocks.fixed.mock.calls[0]![0].skillPacks).toEqual([sheet]);
    expect(mocks.fixed.mock.calls[0]![0].draftBuiltin).toBe(mocks.builtin);
    expect(mocks.load).not.toHaveBeenCalled();
    mocks.builtin.mockResolvedValue(null);
    expect((await POST(request())).status).toBe(409);
    expect(mocks.run).toHaveBeenCalledTimes(1);
    expect(mocks.create).toHaveBeenCalledTimes(1);
  });

  it("refuses a direct metadata-only comparison without calling the model", async () => {
    const response = await POST(new Request("https://local.test/trials", {
      method: "POST", body: JSON.stringify({ rep: "lin", operationId: randomUUID(), text: "FAQ", action: "compare", explicit: true,
        releaseId: "founder-core", contentDigest: identity.contentDigest }),
    }));
    expect(response.status).toBe(409);
    expect(mocks.run).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("runs the same skill twice with common instructions, using additions only on the candidate", async () => {
    const draft = { fingerprint: "draft", platformRevision: "platform-1", rep: { id: "rep" },
      prompt: "SAME_GROUND", patch: " +local", patchSources: [{ scope: "representative", revisionId: "rev" }] };
    mocks.draft.mockResolvedValue(draft);
    mocks.run.mockImplementation(async ({ tools }) => {
      const size = Buffer.byteLength("root" + (tools.addition?.text ?? ""));
      return { ...ok, deliveredSkillContent: [{ ...instructions, endByte: size, totalBytes: size }, resource] };
    });
    const { candidate, baseline } = await trial("patch");
    expect(candidate.trialId).toBe("receipt");
    expect(baseline.complete).toBe(true);
    expect(mocks.fixed.mock.calls.map(([options]) => options.skillPacks)).toEqual([[pack], [pack]]);
    expect(mocks.fixed.mock.calls.map(([options]) => options.addition?.text)).toEqual([" +local", undefined]);
    for (const [call] of mocks.run.mock.calls) {
      expect(call.instructions).toContain("SAME_GROUND");
      expect(call.instructions).not.toContain(" +local");
    }
  });

  it.each([true, false])("waits for both sides in either order (candidate first: %s)", async first => {
    function deferred() {
      let resolve!: (result: typeof ok) => void;
      const promise = new Promise<typeof ok>(done => { resolve = done; });
      return { promise, resolve };
    }
    const left = deferred();
    const right = deferred();
    mocks.run.mockReturnValueOnce(right.promise).mockReturnValueOnce(left.promise);
    const comparison = trial("patch");
    await vi.waitFor(() => expect(mocks.run).toHaveBeenCalledTimes(2));
    (first ? right : left).resolve(ok);
    await vi.waitFor(() => expect(mocks.record).toHaveBeenCalledTimes(1));
    expect(mocks.finish).not.toHaveBeenCalled();
    (first ? left : right).resolve(ok);
    const result = await comparison;
    expect(result.candidate.trialId).toBe("receipt");
    expect(result.baseline.trialId).toBeUndefined();
    expect(mocks.finish).toHaveBeenCalledTimes(1);
  });

  it("rejects an undelivered addition even when the entire original skill arrived", async () => {
    mocks.draft.mockResolvedValue({ fingerprint: "draft", platformRevision: "platform-1",
      rep: { id: "rep" }, patch: " +local" });
    const { candidate, baseline } = await trial("patch");
    expect(candidate).toMatchObject({ complete: false, stage: "incomplete" });
    expect(baseline.complete).toBe(true);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("does not let a completed right side escape a failed patch comparison", async () => {
    mocks.run.mockResolvedValueOnce(ok).mockRejectedValueOnce(new Error("timeout"));
    const { candidate, baseline } = await trial("patch");
    expect(candidate.text).toBe("output");
    expect(candidate.trialId).toBeUndefined();
    expect(baseline.error).toBe("trial_unavailable");
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("never starts another run when the operation has a receipt", async () => {
    mocks.begin.mockResolvedValue({ status: "completed" });
    expect(await trial("patch")).toEqual({ status: "completed" });
    expect(mocks.run).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it.each([
    ["not_searched", { skillDiscovery: undefined, deliveredSkillContent: [] }],
    ["candidate_only", { deliveredSkillContent: [] }],
    ["no_match", { skillDiscovery: "no_match", deliveredSkillContent: [] }],
    ["candidate_only", { deliveredSkillContent: [{ ...instructions, version: "old" }] }],
    ["incomplete", { deliveredSkillContent: [instructions], calls: [{ toolName: "read_skill_resource", status: "ok" }] }],
    ["incomplete", { deliveredSkillContent: [instructions, { ...resource, startByte: 2 }] }],
    ["denied", { skillDeliveryIssue: "permission_denied" }],
    ["incomplete", { skillDeliveryIssue: "budget_exhausted" }],
  ])("does not issue a credential at %s", async (stage, overrides) => {
    mocks.run.mockResolvedValue({ ...ok, ...overrides });
    const { candidate } = await trial();
    expect(candidate).toMatchObject({ stage, complete: false });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("compares separate runs and accepts only the current side", async () => {
    mocks.run.mockImplementation(async ({tools}) => tools.skillPacks.length ? ok : { ...ok, deliveredSkillContent: [] });
    const { candidate, baseline } = await trial("compare");
    expect(candidate).toMatchObject({ complete: true, trialId: "receipt", files: ["guide"] });
    expect(baseline).toMatchObject({ disabled: true, loaded: [] });
    expect(baseline.trialId).toBeUndefined();
    expect(candidate.runId).not.toBe(baseline.runId);
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mocks.create.mock.calls)).not.toContain("output");
  });

  it("keeps results visible but issues no credential when the other side used a different platform revision", async () => {
    mocks.run.mockImplementation(async ({ tools }) => tools.skillPacks.length ? ok :
      { ...ok, deliveredSkillContent: [], platformSystemRevisions: ["platform-2"] });
    const { candidate, baseline } = await trial("compare");
    expect(candidate).toMatchObject({ error: "trial_platform_changed", complete: false, text: "output" });
    expect(baseline.text).toBe("output");
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.run).toHaveBeenCalledTimes(2);
  });

  it.each([
    { revisions: ["platform-1", "platform-2"] }, { revisions: [] }, { revisions: undefined },
  ])("requires all dispatches to match the starting revision ($revisions)", async ({ revisions }) => {
    mocks.run.mockResolvedValue({ ...ok, platformSystemRevisions: revisions, modelCalls: 2 });
    expect((await trial()).candidate.trialId).toBeUndefined();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("retains the candidate when the baseline times out", async () => {
    mocks.run.mockImplementation(async ({tools}) => {
      if (!tools.skillPacks.length) throw new Error("timeout");
      return ok;
    });
    const { candidate, baseline } = await trial("compare");
    expect(candidate.trialId).toBe("receipt");
    expect(baseline).toEqual({ error: "trial_unavailable" });
    expect(mocks.run).toHaveBeenCalledTimes(2);
  });

  it("does not replace a lost published version with a different baseline", async () => {
    mocks.published.mockResolvedValue({ skillPacks: [] });
    const { candidate, baseline } = await trial("upgrade");
    expect(candidate.trialId).toBe("receipt");
    expect(baseline).toEqual({ error: "baseline_unavailable" });
    expect(mocks.run).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("withholds both outputs when the final access check fails (partial=%s)", async partial => {
    mocks.draft.mockResolvedValueOnce({ fingerprint: "draft", platformRevision: "platform-1", rep: { id: "rep" } })
      .mockRejectedValue(new Error("access revoked"));
    if (partial) mocks.run.mockResolvedValueOnce({ ...ok, status: "failed" });
    const response = await trial("patch");
    expect(JSON.stringify(response)).not.toContain("output");
    expect(response).toEqual({ code: "trial_binding_changed" });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("records an incomplete comparison if the platform changed during the final access check", async () => {
    mocks.draft.mockResolvedValueOnce({ fingerprint: "draft", platformRevision: "platform-1", rep: { id: "rep" } })
      .mockResolvedValue({ fingerprint: "new", platformRevision: "platform-2", rep: { id: "rep" } });
    const { candidate } = await trial("patch");
    expect(candidate).toMatchObject({ error: "trial_platform_changed", complete: false, text: "output" });
    expect(mocks.finish).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
  });

  it("cannot credit a changed draft even after a complete delivery", async () => {
    mocks.draft.mockResolvedValueOnce({ fingerprint: "previous", platformRevision: "platform-1", rep: { id: "rep" } });
    expect((await trial()).candidate.trialId).toBeUndefined();
    expect(mocks.create).not.toHaveBeenCalled();
  });
});
