import { describe, expect, it, vi } from "vitest";
import type { SkillPack } from "@delegate/domain";
import {
  clawHubSkillResourceId, clawHubSkillMatchingRules,
  createClawHubSkillAdapter,
  describePublicClawHubSkillChoices,
  matchClawHubSkillPacks,
  parseClawHubSkillSelection,
} from "../src/clawhub-skill-adapter";
import { summarizeRepresentativeSkillDiagnostic } from "../src/representative-skill-diagnostics";

const { resolveRelease } = vi.hoisted(() => ({ resolveRelease: vi.fn() }));
vi.mock("../src/clawhub-runtime-release", () => ({
  inspectClawHubRuntimeRelease: async (input: unknown) => {
    const content = await resolveRelease(input);
    if (content === "unavailable") return { status: "unavailable" };
    return content ? { status: "available", content } : { status: "blocked" };
  },
}));

const digest = `sha256:${"a".repeat(64)}`;
const skill: SkillPack = {
  id: "pack", slug: "@fixture/humanize", source: "clawhub", displayName: "Humanize Text Skill",
  summary: "Polish writing to make a draft sound less robotic", version: "1.0.0", capabilityTags: [],
  executesCode: false, enabled: true, installStatus: "installed", releaseId: "release", contentDigest: digest,
};
const approved = {
  contentDigest: digest, instructions: "Only apply the selected style method.",
  contentIndex: { scenes: {}, required: [], evidence: {} },
  textResources: [{ path: "references/guide.md", text: "Guide content.", size: 14, sha256: "digest" }],
};
const variations = ["Translate a report", "Code review", "Analyze CSV", "Open contacts directory", "Summarize messages"].map((displayName, index) => ({
  ...skill, slug: `fixture-${index}`, displayName, summary: displayName,
}));
const identity = { id: skill.slug, version: skill.version!, contentDigest: digest };
const signal = new AbortController().signal;

describe("ClawHub authorized runtime skill directory", () => {
  it("ranks a bilingual match outside the first four bindings and refuses close negative tasks", () => {
    for (const query of ["把这段周报改得自然一点", "Make this report sound less robotic"]) {
      expect(matchClawHubSkillPacks([...variations, skill], query)[0]?.slug).toBe(skill.slug);
      expect(matchClawHubSkillPacks([skill, ...variations.reverse()], query)[0]?.slug).toBe(skill.slug);
    }
    expect(matchClawHubSkillPacks([...variations, skill], "只提取这篇周报中的日期，保留原文")).not.toContain(skill);
    expect(matchClawHubSkillPacks([...variations, skill], "Only extract report dates. Preserve verbatim.")).not.toContain(skill);
    expect(matchClawHubSkillPacks([...variations, skill], "芝麻糊有多少热量？")).toEqual([]);
  });

  it("matches editing intent across languages, without converting preservation into rewriting", () => {
    const before = structuredClone(skill);
    for (const q of ["润色这句：缓存只保留三天", "把广播稿的语气改成朋友聊天的风格", "这封信很生硬，帮忙改通顺", "读起来像模板，换个语气", "别有机器感，像朋友写的",
      "Can you rephrase this?", "Please make the reply less stiff", "Give this a more conversational tone"]) {
      expect(matchClawHubSkillPacks([...variations,skill], q)).toContain(skill);
    }
    for (const q of ["不用润色，仅统计字数", "请逐字保留这句：改变语气", "Classify without rewriting",
      "Keep the original wording. Do not polish the sentence.", "这台机械的运转寿命有多久？"]) {
      expect(matchClawHubSkillPacks([skill], q)).toEqual([]);
    }
    expect(skill).toEqual(before);
    expect(clawHubSkillMatchingRules.version).toBe(2);
  });

  it("keeps one combined ranking and checks only the old target against its published version", async () => {
    resolveRelease.mockReset().mockResolvedValue(approved);
    const other = { ...skill, slug: "@other/humanize", releaseId: "other" };
    const mixed = createClawHubSkillAdapter({ skillPacks: [other,skill], representativeId: "rep", ownerId: "workspace",
      publishedTarget: { releaseId: "release", versionId: "published" } });
    const first = await mixed.discover({ query: "润色", maximumResults: 1, signal });
    const next = await mixed.discover({ query: "润色", maximumResults: 1, signal, continuation: first.continuation! });
    expect([...first.items, ...next.items].map(item => item.id)).toEqual([skill.slug,other.slug]);
    expect(resolveRelease.mock.calls.map(([request]) => request.publishedVersionId)).toEqual(["published",undefined]);
    const unknown = createClawHubSkillAdapter({ skillPacks: [skill], representativeId: "rep", publishedVersionId: "published",
      matchingRules: { version: 99, digest: "missing" } });
    expect(await unknown.discover({ query: "润色", maximumResults: 1, signal })).toEqual({ items: [], status: "partial" });
  });

  it("pins explicit selection to an exact visible identity and keeps mentions in subsequent lines ordinary text", () => {
    expect(parseClawHubSkillSelection("$@fixture/humanize 润色周报", [skill])).toEqual({
      kind: "explicit", text: "润色周报", selectedSkill: identity,
    });
    expect(parseClawHubSkillSelection("$@fixture/humanize\n润色周报", [skill])).toMatchObject({ kind: "explicit", text: "润色周报" });
    expect(parseClawHubSkillSelection("提取\n$@fixture/humanize 润色周报", [skill])).toMatchObject({ kind: "automatic" });
    expect(parseClawHubSkillSelection("$@hidden/humanize 润色周报", [skill])).toEqual({ kind: "unavailable" });
    expect(parseClawHubSkillSelection("$@fixture/humanize 润色周报", [{ ...skill, enabled: false }])).toEqual({ kind: "unavailable" });
    expect(parseClawHubSkillSelection("$@fixture/humanize 润色周报", [skill, { ...skill, version: "2.0.0" }])).toEqual({ kind: "unavailable" });
  });

  it("qualifies older database slugs and preserves the exact internal identity", () => {
    const legacy = { ...skill, slug: "writer.v1", ownerHandle: "same" };
    const choice = describePublicClawHubSkillChoices([legacy], "v1")[0]!;
    expect(choice.slug).toEqual("@same/writer.v1");
    expect(parseClawHubSkillSelection("$" + choice.choice + " text", [legacy], "v1"))
      .toMatchObject({ kind: "explicit", selectedSkill: { id: "writer.v1" } });
    expect(parseClawHubSkillSelection("$" + choice.choice + " text", [legacy], "v2")).toEqual({kind:"unavailable"});
  });

  it("rejects a selected option after the published version changes", () => {
    const choice = describePublicClawHubSkillChoices([skill], "published-v1")[0]!.choice;
    const text = `$${choice} 润色`;
    expect(parseClawHubSkillSelection(text, [skill], "published-v1")).toMatchObject({ kind: "explicit", selectedSkill: identity, text: "润色" });
    expect(parseClawHubSkillSelection(text, [skill], "published-v2")).toEqual({ kind: "unavailable" });
    expect(parseClawHubSkillSelection(text, [{ ...skill, version: "2.0.0" }], "published-v1")).toEqual({ kind: "unavailable" });
  });

  it("applies a draft addition only when that exact release is loaded, preserving the original and its guides", async () => {
    resolveRelease.mockReset().mockResolvedValue(approved);
    const scope = { skillPacks: [skill], representativeId: "rep", ownerId: "owner" };
    const addition = { releaseId: "release", text: "\n\nPRESERVE_AMOUNTS" };
    const adapter = createClawHubSkillAdapter({ ...scope, addition });
    const discover = await adapter.discover({ query: "润色", maximumResults: 4, signal });
    expect(JSON.stringify(discover)).not.toContain("PRESERVE_AMOUNTS");
    expect(await adapter.load({ ...identity, signal })).toMatchObject({
      instructions: approved.instructions + addition.text, contentDigest: digest,
    });
    const resourceId = clawHubSkillResourceId("references/guide.md");
    expect(await adapter.readResource({ ...identity, resourceId, signal })).toEqual({ text: "Guide content." });
    for (const config of [scope, { ...scope, addition: { ...addition, releaseId: "different" } },
      { ...scope, addition, publishedTarget: { releaseId: "release", versionId: "old" } }]) {
      expect(await createClawHubSkillAdapter(config).load({ ...identity, signal }))
        .toMatchObject({ instructions: approved.instructions });
    }
  });

  it("uses representative and published version boundaries on every read, including late revocation", async () => {
    resolveRelease.mockReset().mockResolvedValue({ ...approved, contentIndex: {
      ...approved.contentIndex, required: ["references/guide.md"],
    } });
    const adapter = createClawHubSkillAdapter({ skillPacks: [skill], representativeId: "rep", publishedVersionId: "pub-v1" });
    expect(await adapter.discover({ query: "润色", maximumResults: 4, signal })).toMatchObject({
      items: [expect.objectContaining({ id: skill.slug, contentDigest: digest })], status: "complete",
    });
    expect(await adapter.load({ id: skill.slug, version: skill.version!, signal })).toMatchObject({
      instructions: approved.instructions, resources: [{ name: "references/guide.md", required: true }],
    });
    const resourceId = clawHubSkillResourceId("references/guide.md");
    expect(await adapter.readResource({ ...identity, resourceId, signal })).toEqual({ text: "Guide content." });
    expect(resolveRelease).toHaveBeenLastCalledWith({ representativeId: "rep", publishedVersionId: "pub-v1", releaseId: "release", contentDigest: digest });
    resolveRelease.mockResolvedValue(null);
    expect(await adapter.authorize({ ...identity, signal })).toBe(false);
    await expect(adapter.readResource({ ...identity, resourceId, signal })).rejects.toThrow("clawhub_resource_unavailable");
    expect(await adapter.discover({ query: "润色", maximumResults: 4, signal })).toMatchObject({ items: [] });
    await expect(adapter.readResource({ ...identity, contentDigest: `sha256:${"b".repeat(64)}`, resourceId, signal })).rejects.toThrow("clawhub_resource_unavailable");
  });

  it("distinguishes unavailable, revoked and recovered trust without disclosing a blocked match", async () => {
    resolveRelease.mockReset().mockResolvedValueOnce("unavailable").mockResolvedValueOnce(null).mockResolvedValueOnce(approved);
    const adapter = createClawHubSkillAdapter({ skillPacks: [skill], representativeId: "rep", ownerId: "owner" });
    const request = { query: "自然一点", maximumResults: 1, signal };
    expect(await adapter.discover(request)).toEqual({ items: [], status: "partial" });
    expect(await adapter.discover(request)).toEqual({ items: [], status: "complete" });
    expect(await adapter.discover(request)).toMatchObject({ status: "complete", items: [{ id: skill.slug }] });
  });

  it("never exposes metadata-only releases to the mixed catalog or the legacy loader", async () => {
    const { contentDigest, releaseId, ...legacy } = skill;
    const adapter = createClawHubSkillAdapter({ skillPacks: [legacy, ...variations], representativeId: "rep", ownerId: "owner" });
    expect(await adapter.discover({ query: "润色", maximumResults: 4, signal })).toEqual({ items: [], status: "complete" });
    await expect(adapter.load({ id: legacy.slug, signal })).rejects.toThrow("clawhub_release_unavailable");
  });

  it("reports partial candidate lookup without exposing unavailable candidates", async () => {
    resolveRelease.mockReset().mockRejectedValueOnce(new Error("private error"))
      .mockResolvedValueOnce(approved);
    const publicSkill = { ...skill, slug: "@other/humanize", releaseId: "other-release" };
    const adapter = createClawHubSkillAdapter({ skillPacks: [skill, publicSkill], representativeId: "rep", ownerId: "owner" });
    const first = await adapter.discover({ query: "自然一点", maximumResults: 1, signal });
    expect(first).toMatchObject({ status: "partial", items: [expect.objectContaining({ id: publicSkill.slug })] });
    expect(JSON.stringify(first)).not.toContain("private error");
    expect(JSON.stringify(first)).not.toContain(skill.slug);
  });
});

it("persists only typed skill delivery evidence and classifies an unavailable or incomplete run", () => {
  const result = { status: "completed", skillDiscovery: "matched" as const, usage: { inputTokens: 5, outputTokens: 2 },
    calls: [], totalDurationMs: 8.1,
    deliveredSkillContent: [{ ...identity, kind: "instructions" as const, startByte: 0, endByte: 10, totalBytes: 10, complete: true,
      original: "raw third-party text" }],
    text: "model answer",
  };
  const evidence = summarizeRepresentativeSkillDiagnostic({ selection: "explicit", target: identity, result });
  expect(evidence.stage).toBe("loaded");
  expect(JSON.stringify(evidence)).not.toContain("raw third-party text");
  expect(JSON.stringify(evidence)).not.toContain("model answer");
  expect(summarizeRepresentativeSkillDiagnostic({ selection: "explicit", target: identity,
    result: { ...result, skillDeliveryIssue: "permission_denied" } })).toMatchObject({ stage: "denied" });
  expect(summarizeRepresentativeSkillDiagnostic({ selection: "automatic",
    result: { ...result, skillDiscovery: "no_match", deliveredSkillContent: [] } })).toMatchObject({ stage: "no_match" });
});
