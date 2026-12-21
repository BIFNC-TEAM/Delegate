import { describe, expect, it, vi } from "vitest";
import { V2Error, createV2Capabilities, type V2FixedSkillAdapter } from "../../src/v2";
import { type SkillPack } from "@delegate/domain";
import { clawHubSkillResourceId, createClawHubSkillAdapter } from "../../../web-data/src/clawhub-skill-adapter";

const release = vi.hoisted(() => vi.fn());
vi.mock("../../../web-data/src/clawhub-runtime-release", () => ({
  inspectClawHubRuntimeRelease: async (input: unknown) => {
    const content = await release(input);
    if (content === "unavailable") return { status: "unavailable" };
    return content ? { status: "available", content } : { status: "blocked" };
  },
}));

const identity = { id: "@fixture/humanize", version: "1.0.0", contentDigest: "sha256:" + "a".repeat(64) };
const pack: SkillPack = { id: "fixture", slug: identity.id, version: identity.version, displayName: "Humanize",
  source: "clawhub", summary: "Natural rewrite 润色", capabilityTags: [], enabled: true, executesCode: false,
  releaseId: "provided-release", contentDigest: identity.contentDigest, installStatus: "installed" };
const signal = new AbortController().signal;
const scope = { representativeId: "rep", ownerId: "owner" };
const ownedResources = [{ path: "guides/known.md", text: "Owned fixture guide.", size: 20 }];

function contract() {
  release.mockReset().mockImplementation(async proof => proof.representativeId === scope.representativeId
    && proof.ownerId === scope.ownerId && proof.releaseId === pack.releaseId
    ? { instructions: "Test fixture.", contentDigest: identity.contentDigest, textResources: ownedResources,
        contentIndex: { required: [], scenes: {}, evidence: {} } }
    : null);
}

describe("skills evaluation boundary probes", () => {
  it("foreign workspace catalog cannot disclose entries", async () => {
    contract();
    const adapter = createClawHubSkillAdapter({ ...scope, ownerId: "foreign-owner", skillPacks: [pack] });
    expect(await adapter.discover({ query: "润色", maximumResults: 4, signal })).toMatchObject({ items: [] });
    expect(release).toHaveBeenCalledWith(expect.objectContaining({ ownerId: "foreign-owner" }));
  });

  it("foreign representative catalog cannot reuse another representative's grant", async () => {
    contract();
    const adapter = createClawHubSkillAdapter({ ...scope, representativeId: "foreign-rep", skillPacks: [pack] });
    expect(await adapter.discover({ query: "润色", maximumResults: 4, signal })).toMatchObject({ items: [] });
    expect(release).toHaveBeenCalledWith(expect.objectContaining({ representativeId: "foreign-rep" }));
  });

  it("foreign version body cannot reach the release reader", async () => {
    contract();
    const adapter = createClawHubSkillAdapter({ ...scope, skillPacks: [pack] });
    await expect(adapter.load({ id: identity.id, version: "2.0.0", signal })).rejects.toThrow("clawhub_release_unavailable");
    expect(release).not.toHaveBeenCalled();
  });

  it("foreign resource cannot be read despite a valid version grant", async () => {
    contract();
    const adapter = createClawHubSkillAdapter({ ...scope, skillPacks: [pack] });
    await expect(adapter.readResource({ ...identity, resourceId: clawHubSkillResourceId("guides/known.md"), signal }))
      .resolves.toEqual({ text: "Owned fixture guide." });
    await expect(adapter.readResource({ ...identity, resourceId: clawHubSkillResourceId("guides/other.md"), signal }))
      .rejects.toThrow("clawhub_resource_unavailable");
  });

  it("forged continuation is denied before reading any resource", async () => {
    const readResource = vi.fn();
    const adapter: V2FixedSkillAdapter = {
      discover: async () => ({ items: [], status: "complete" }),
      load: async () => ({
        descriptor: { id: identity.id, version: identity.version, name: "Guide", description: "Test" },
        contentDigest: identity.contentDigest, instructions: "Read the guide.",
        resources: [{ id: clawHubSkillResourceId("guides/known.md"), name: "guides/known.md", sizeBytes: 20 }],
      }),
      readResource,
      authorize: async () => true,
    };
    const context = { traceId: "trace", runId: "run", sessionId: "session", timezone: "Asia/Shanghai", attachments: [], idempotencyKey: "key" };
    const tools = await createV2Capabilities({ fixedSkills: adapter }, context, signal);
    const read = tools.find(tool => tool.name === "read_skill_resource");
    const load = tools.find(tool => tool.name === "load_skill")!;
    const page = await load.execute("load", { id: identity.id, version: identity.version }, signal, context);
    page.skillDelivery!.onDispatch!();
    const resourceId = JSON.parse(page.text).resources[0].id;
    expect(resourceId).toMatch(/^r_[0-9a-f]{12}$/u);
    await expect(read!.execute("call", { resourceId, continuation: "forged" }, signal, context)).rejects.toThrow(V2Error);
    expect(readResource).not.toHaveBeenCalled();
  });
});
