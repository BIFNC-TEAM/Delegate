import { describe, expect, it, vi } from "vitest";
import { AgentsParseCache } from "../src/workspace/agents";
import { planAgents, type AgentsBasis } from "../src/workspace/candidate";

const owner = { id: "old", text: "[开]\n# 退款\n7 天\n# 物流\n3 天" };
const latest = { id: "new", text: "[开]\n# 退款\n14 天\n# 物流\n5 天" };
const selection = { owner: true, representative: true };
const local = { id: "rep", text: "[开]\n# 语气\n正式\n# 退款\n仅换货", selection };
const confirmed: AgentsBasis = { local, owner };
const draft = { id: "draft", text: "[开]\n# 语气\n亲切", selection };
const load = () => ({ owner: vi.fn(async () => latest), local: vi.fn(async () => draft) });

describe("select whole confirmed sources before rendering", () => {
  it("never reads an unselected draft or splices old and new sections", async () => {
    const drafts = load();
    const prior = await planAgents({ mode: "personal", owner: "confirmed" }, confirmed, drafts);
    expect(prior.merged.text).toBe("# 退款\n7 天\n\n# 物流\n3 天\n\n# 语气\n亲切");
    expect(drafts.owner).not.toHaveBeenCalled();
    const next = await planAgents({ mode: "personal", owner: "latest" }, confirmed, drafts);
    expect(next.merged.text).toBe("# 退款\n14 天\n\n# 物流\n5 天\n\n# 语气\n亲切");
    expect(next.basis.owner?.id).toBe("new");
  });

  it("does not consult a personal draft for shared edits or any drafts for knowledge publication", async () => {
    const drafts = load();
    const keep = await planAgents({ mode: "online" }, confirmed, drafts);
    expect(keep.change).toBe("none");
    expect(drafts.owner).not.toHaveBeenCalled();
    const shared = await planAgents({ mode: "shared" }, confirmed, drafts);
    expect(shared.merged.text).toBe("# 退款\n仅换货\n\n# 物流\n5 天\n\n# 语气\n正式");
    expect(shared.change).toBe("runtime");
    expect(drafts.local).not.toHaveBeenCalled();
  });

  it("does not list covered or unselected updates and keeps required-reference failures distinct", async () => {
    const drafts = load();
    const offline = { local: { ...local, selection: { ...selection, owner: false } }, owner: null };
    const skipped = await planAgents({ mode: "shared" }, offline, drafts);
    expect(skipped.change).toBe("none");
    expect(drafts.owner).not.toHaveBeenCalled();
    drafts.owner.mockResolvedValueOnce({ id: "covered", text: owner.text.replace("7 天", "14 天") });
    const covered = await planAgents({ mode: "shared" }, confirmed, drafts);
    expect(covered.change).toBe("none");
    expect(covered.basis.owner).toEqual(owner);
    const required = { local: { ...local, text: "[开]\n# 退款 {继承: Owner}" }, owner };
    drafts.owner.mockResolvedValueOnce({ id: "cleared", text: "[关]" });
    const blocked = await planAgents({ mode: "shared" }, required, drafts);
    expect(blocked.change).toBe("blocked");
    expect(blocked.merged.diagnostics[0]?.path).toEqual(["退款"]);
  });

  it("distinguishes selection-only and declaration-only changes from changes in model priority", async () => {
    const drafts = load();
    const original = { local: draft, owner };
    drafts.local.mockResolvedValueOnce({ ...draft, id: "r2", text: draft.text + "\n# 退款 {继承: Owner}" });
    const explicit = await planAgents({ mode: "personal", owner: "confirmed" }, original, drafts);
    expect(explicit.change).toBe("basis");
    const empty = { local: { ...draft, selection: { owner: false, representative: true } }, owner: null };
    drafts.owner.mockResolvedValueOnce({ id: "empty", text: "[开]" });
    const selected = await planAgents({ mode: "personal", owner: "latest" }, empty, drafts);
    expect(selected.change).toBe("basis");
    drafts.local.mockResolvedValueOnce({ ...draft, id: "r3", text: draft.text + "\n# 退款\n7 天" });
    const sameText = await planAgents({ mode: "personal", owner: "confirmed" }, original, drafts);
    expect(sameText.merged.text).toBe(explicit.merged.text);
    expect(sameText.change).toBe("runtime");
  });

  it("blocks a malformed first line only for representatives selecting that file", async () => {
    const closed = { id: "closed", text: "[关]\n# New\nHidden" };
    const prior = { local, owner: closed };
    const unselected = { local: { ...local, selection: { ...selection, owner: false } }, owner: null };
    const start = { mode: "shared" as const };
    for (const [text, change] of [["[开] extra", "blocked"], ["[开]", "none"],
      ["[关]\n# New\nChanged", "none"], ["[开]\n# New\nChanged", "runtime"]] as const) {
      const drafts = { ...load(), owner: vi.fn(async () => ({ id: "next", text })) };
      const other = await planAgents(start, unselected, drafts);
      expect(drafts.owner).not.toHaveBeenCalled();
      expect(other.change).toBe("none");
      const result = await planAgents(start, prior, drafts);
      expect(result.change).toBe(change);
      expect(result.merged.ok).toBe(change !== "blocked");
      expect(result.merged.text.includes("Changed")).toBe(change === "runtime");
      expect(drafts.local).not.toHaveBeenCalled();
    }
  });

  it("shares parsed revisions across a batch, independently of each representative's old revision", async () => {
    const cache = new AgentsParseCache();
    const drafts = load();
    for (let i = 0; i < 100; i++) {
      const basis = { ...confirmed, local: { ...local, id: String(i) } };
      const result = await planAgents({ mode: "shared" }, basis, drafts, cache);
      expect(result.change).toBe("runtime");
      expect(result.merged.sources.some(s => s.revisionId === "new")).toBe(true);
    }
    expect(cache.size).toBe(102);
  });
});
