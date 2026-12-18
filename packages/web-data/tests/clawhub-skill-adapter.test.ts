import { describe, expect, it, vi } from "vitest";
import type { SkillPack } from "@delegate/domain";
import {
  clawHubSkillResourceId,
  createClawHubSkillAdapter,
  describePublicClawHubSkillChoices,
  matchClawHubSkillPacks,
  parseClawHubSkillSelection,
} from "../src/clawhub-skill-adapter";
import { summarizeRepresentativeSkillDiagnostic } from "../src/representative-skill-diagnostics";

const { resolveRelease } = vi.hoisted(() => ({ resolveRelease: vi.fn() }));
vi.mock("../src/clawhub-runtime-release", () => ({ resolveClawHubRuntimeRelease: resolveRelease }));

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

  it("rejects a selected option after the published version changes", () => {
    const choice = describePublicClawHubSkillChoices([skill], "published-v1")[0]!.choice;
    const text = `$${choice} 润色`;
    expect(parseClawHubSkillSelection(text, [skill], "published-v1")).toMatchObject({ kind: "explicit", selectedSkill: identity, text: "润色" });
    expect(parseClawHubSkillSelection(text, [skill], "published-v2")).toEqual({ kind: "unavailable" });
    expect(parseClawHubSkillSelection(text, [{ ...skill, version: "2.0.0" }], "published-v1")).toEqual({ kind: "unavailable" });
  });

  it("uses representative and published version boundaries on every read, including late revocation", async () => {
    resolveRelease.mockReset().mockResolvedValue(approved);
    const adapter = createClawHubSkillAdapter({ skillPacks: [skill], representativeId: "rep", publishedVersionId: "pub-v1" });
    expect(await adapter.discover({ query: "润色", maximumResults: 4, signal })).toMatchObject({
      items: [expect.objectContaining({ id: skill.slug, contentDigest: digest })], status: "complete",
    });
    expect(await adapter.load({ id: skill.slug, version: skill.version!, signal })).toMatchObject({ instructions: approved.instructions });
    const resourceId = clawHubSkillResourceId("references/guide.md");
    expect(await adapter.readResource({ ...identity, resourceId, signal })).toEqual({ text: "Guide content." });
    expect(resolveRelease).toHaveBeenLastCalledWith({ representativeId: "rep", publishedVersionId: "pub-v1", releaseId: "release", contentDigest: digest });
    resolveRelease.mockResolvedValue(null);
    expect(await adapter.authorize({ ...identity, signal })).toBe(false);
    await expect(adapter.readResource({ ...identity, resourceId, signal })).rejects.toThrow("clawhub_resource_unavailable");
    expect(await adapter.discover({ query: "润色", maximumResults: 4, signal })).toMatchObject({ items: [] });
    await expect(adapter.readResource({ ...identity, contentDigest: `sha256:${"b".repeat(64)}`, resourceId, signal })).rejects.toThrow("clawhub_resource_unavailable");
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
