import { beforeEach, describe, expect, it, vi } from "vitest";
import { recordRepresentativeSkillDiagnostic } from "../src/representative-skill-diagnostics";
import { clawHubSkillResourceId } from "../src/clawhub-skill-adapter";

const mocks = vi.hoisted(() => ({ release: vi.fn(), write: vi.fn() }));
vi.mock("../src/clawhub-runtime-release", () => ({ resolveClawHubRuntimeRelease: mocks.release }));
vi.mock("../src/prisma", () => ({ prisma: { $transaction: (fn: (tx: unknown) => unknown) => fn({
  representative: { findFirst: () => ({ownerId: "owner"}) },
  representativeSkillDiagnostic: { findFirst: () => null, create: mocks.write },
}) } }));

const target = { id: "@local/edit", version: "1.0.0", contentDigest: "sha256:" + "d".repeat(64) };
const part = { ...target, startByte: 0, endByte: 4, totalBytes: 4, complete: true };
const resource = { ...part, kind: "resource" as const, resourceId: clawHubSkillResourceId("guide.md") };

describe("public skill diagnostics", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.release.mockResolvedValue({ instructions: "body", textResources: [{ path: "guide.md", size: 4 }],
      contentIndex: { required: ["guide.md"], scenes: {} } });
  });

  it.each([
    ["incomplete", []], ["incomplete", [{ ...resource, startByte: 2 }]], ["loaded", [resource]],
  ] as const)("checks required delivery before reporting %s", async (stage, ranges) => {
    await recordRepresentativeSkillDiagnostic({
      representativeId: "rep", runId: "run", mode: "public", selection: "automatic",
      publishedRead: { versionId: "published", query: "private text", skills: [{
        ...target, slug: target.id, releaseId: "release", enabled: true, source: "clawhub",
        displayName: "Edit", summary: "Edit", capabilityTags: [], executesCode: false, installStatus: "installed",
      }] },
      result: { status: "completed", usage: { inputTokens: 3, outputTokens: 4 }, totalDurationMs: 5,
        calls: [], deliveredSkillContent: [{ ...part, kind: "instructions" }, ...ranges] },
    });
    expect(mocks.release).toHaveBeenCalledWith({ representativeId:"rep", publishedVersionId:"published",
      releaseId:"release", contentDigest:target.contentDigest });
    expect(mocks.write.mock.calls[0]![0].data.evidence.stage).toBe(stage);
    expect(JSON.stringify(mocks.write.mock.calls)).not.toMatch(/private text|guide\.md|body/);
  });
});
