import { createHash } from "node:crypto";
import { describe, it, expect, vi } from "vitest";
import { fetchClawHubTextRelease, fetchClawHubVerdicts } from "../src";

const slug = "humanize-text-skill";
const version = "0.1.1";
const ownerHandle = "fendouai";
const checkedAt = 1789552809323;
const identity = { slug, publisherHandle: ownerHandle, version };
const security = { status: "clean", passed: true, checkedAt };
const verdict = { schema: "clawhub.skill.verify.v1", ...identity, ok: true, decision: "pass", reasons: [], security };
const input = { slug: "@fendouai/" + slug, version };
const root = "---\nname: humanize-text-skill\n---\n# Rewrite\nRead [guide](references/zh.md).";
const texts: Record<string, string> = { "SKILL.md": root, "references/zh.md": "保留金额与姓名。" };
function fixture(options: {
  fileType?: string; responseType?: string; tomlBytes?: Uint8Array<ArrayBuffer>; symlink?: string;
  verify?: Record<string, unknown>; files?: Record<string, string>; versionOverride?: string;
  provenance?: object; exactProvenance?: object;
  status?: number; replace?: string; separateCard?: boolean; beforeFile?: (path: string) => void;
} = {}) {
  const sources = options.files ?? texts;
  const files = Object.entries(sources).map(([path, original]) => {
    const text = path.endsWith(".toml") ? options.tomlBytes ?? original : original;
    const contentType = path.endsWith(".js") ? "application/javascript" : path.endsWith(".md") ? "text/markdown" : options.fileType ?? "application/octet-stream";
    return { path, contentType, ...(options.symlink === path ? { symlink: true } : {}),
    sha256: createHash("sha256").update(text).digest("hex"), size: Buffer.byteLength(text),
    };
  });
  const fetchImpl: typeof fetch = async (url) => {
    const u = new URL(String(url));
    expect(u.searchParams.get("ownerHandle")).toBe(ownerHandle);
    if (options.status) return new Response("private", { status: options.status });
    if (u.pathname.endsWith("/verify")) {
      expect(u.searchParams.get("version")).toBe(version);
      return Response.json({ ...verdict, artifact: { files: options.separateCard ?
        files.filter(f => f.path !== "skill-card.md") : files },
        card: { ...files.find(f => f.path === "skill-card.md"), available: true, contentType: "text/markdown; charset=utf-8" }, ...options.verify });
    }
    if (u.pathname.endsWith("/versions/" + version)) {
      return Response.json({ skill: { slug }, version: { version: options.versionOverride ?? version, files, provenance: options.exactProvenance } });
    }
    if (u.pathname.endsWith("/file")) {
      expect(u.searchParams.has("preview")).toBe(false);
      expect(u.searchParams.get("version")).toBe(version);
      const path = u.searchParams.get("path")!;
      options.beforeFile?.(path);
      expect(path.endsWith(".js")).toBe(false);
      const payload = path.endsWith(".toml") ? options.tomlBytes ?? sources[path] : sources[path];
      return new Response(options.replace ?? payload, { headers: { "content-type": options.responseType ?? files.find(f => f.path === path)!.contentType } });
    }
    return Response.json({ skill: { slug, displayName: "Humanize Text Skill", createdAt: 1, updatedAt: 2 },
      owner: { handle: ownerHandle }, provenance: options.provenance, latestVersion: { version: "0.2.0", createdAt: 2 } });
  };
  return fetchClawHubTextRelease({ ...input, fetchImpl });
}

describe("exact ClawHub text releases", () => {
  it.each([verdict, { checkedAt, security: { status: "clean", passed: true } }])("separates scan and observation times, pins older version", async verify => {
    const start = Date.now();
    const result = await fixture({ verify });
    expect(result).toMatchObject({ version, ownerHandle, scanCheckedAt: checkedAt, instructions: root,
      textResources: [{ path: "references/zh.md", text: texts["references/zh.md"] }] });
    expect(result.verdictObservedAt).toBeGreaterThanOrEqual(start);
    expect(result.registryTrust.checkedAt).toBe(checkedAt);
    expect(result.contentDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
  });
  it.each([
    { publisherHandle: "wrong" }, { slug: "wrong" }, { version: "0.1.0" },
    { checkedAt: checkedAt + 10 }, { security: { ...security, checkedAt: null } },
    { security: { ...security, checkedAt: Date.now() + 500000 } }, { stale: true },
    { security: { ...security, expired: true } }, { security: { ...security, passed: false } },
    { decision: "fail" }, { reasons: ["security.pending"] }, { ok: false },
  ])("rejects mismatches and stale evidence %j", async verify => {
    await expect(fixture({ verify })).rejects.toThrow();
  });
  it("keeps the earliest official deadline and rejects expiry during the content download", async () => {
    let now = checkedAt + 1000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const earliest = now + 500;
    const verify = { expiresAt: now + 2000, security: { ...security, expiresAt: earliest } };
    try {
      expect(await fixture({ verify })).toMatchObject({ verdictExpiresAt: earliest });
      await expect(fixture({ verify, beforeFile: () => { now = earliest; } }))
        .rejects.toMatchObject({ code: "clawhub_verdict_expired" });
      await expect(fixture({ verify })).rejects.toMatchObject({
        code: "clawhub_verdict_expired",
        officialDenial: { slug, ownerHandle, version, verdictObservedAt: earliest },
      });
    } finally {
      clock.mockRestore();
    }
  });
  it("only issues a persistable denial after checking the exact release identity", async () => {
    await expect(fixture({ verify: { decision: "fail" } })).rejects.toMatchObject({
      code: "clawhub_not_clean",
      officialDenial: { slug, ownerHandle, version, verdictObservedAt: expect.any(Number) },
    });
    const mismatched = await fixture({ verify: { publisherHandle: "other", decision: "fail" } })
      .catch((error: unknown) => error);
    expect(mismatched).toMatchObject({ code: "clawhub_identity_mismatch" });
    expect(mismatched).not.toHaveProperty("officialDenial.slug");
  });
  it("passes through only the provenance of the exact release for signature review", async () => {
    const provenance = { signature: { algorithm: "ed25519", keyId: "publisher-1", value: "c2ln" } };
    expect((await fixture({ provenance })).registryProvenance).toBeUndefined();
    expect((await fixture({ exactProvenance: provenance })).registryProvenance).toEqual(provenance);
  });
  it("preserves throttling and rejects mismatched release manifests", async () => {
    await expect(fixture({ status: 429 })).rejects.toMatchObject({ status: 429 });
    await expect(fixture({ versionOverride: "0.2.0" })).rejects.toThrow();
  });
  it("joins compact verdicts by qualified request, not by position", async () => {
    const earliest = Date.now() + 60_000;
    const results = await fetchClawHubVerdicts({ items: [input, { ...input, version: "0.2.0" }],
      fetchImpl: async (_url, init) => {
        expect(JSON.parse(String(init?.body)).items[0]).toEqual({ slug, ownerHandle, version });
        const requested = { requestedOwnerHandle: ownerHandle, requestedSlug: slug };
        return Response.json({ schema: "clawhub.skill.security-verdicts.v1", items: [
          { ...requested, requestedVersion: "0.2.0", ok: false, decision: "fail", security: null },
          { ...requested, ...verdict, checkedAt, requestedVersion: version, expiresAt: earliest + 5000,
            security: { ...security, expiresAt: earliest } },
        ] });
      } });
    expect(results).toMatchObject([{ trusted: true, scanCheckedAt: checkedAt, verdictExpiresAt: earliest },
      { trusted: false, knownBlocked: true, verdictObservedAt: expect.any(Number) }]);
  });
});
describe("read-only file admission", () => {
  it("preserves the original bytes, even when Pi strips metadata or cannot recognize the skill", async () => {
    const original = "---\nname: humanize-text-skill\nversion: 0.1.0\ndescription: Rewrite text\n---\n保留原文";
    const result = await fixture({ files: { "SKILL.md": original } });
    expect(result).toMatchObject({ instructions: original, version, piCompatibility: { recognized: true, diagnostics: [] } });
    expect((await fixture()).piCompatibility).toEqual({ recognized: false, diagnostics: ["invalid_metadata"] });
    await expect(fixture({ files: { "SKILL.md": original.replace("version:", "metadata: {openclaw: {requires: {bins: [python]}}}\nversion:") } }))
      .rejects.toMatchObject({ code: "clawhub_execution_required" });
  });
  it("uses document links and explicit requirements without inferring dependencies from dotted properties or illustrations", async () => {
    const files = {
      "SKILL.md": "Read [rules](guides/run.md).",
      "guides/run.md": [
        "If `guides/` exists, the `voice.drift` value must never change.",
        "必须保留 `bin/publish --dry-run` 和 `v2.3.1` 原样。",
        "See [example][1].", "", "[1]: ../docs/sample.md",
        "```sh", "must run python missing.py", "```",
        "An example: `[ignore](example.md)`.",
      ].join("\n"),
      "docs/sample.md": "Example",
    };
    const r = await fixture({ files });
    expect(r.contentIndex.required).toEqual(["guides/run.md"]);
    expect(r.textResources.map(f => f.path)).toContain("docs/sample.md");
  });
  it("ignores named guides in examples and keeps the original line number for real requests", async () => {
    const example = "# Example\n~~~text\nRead the release checklist.\n~~~\nExample: `Read the missing manual.`";
    const files = { "SKILL.md": example + "\nRead guides/intro.md.", "guides/intro.md": "Body" };
    expect((await fixture({ files })).contentIndex.required).toEqual(["guides/intro.md"]);
    await expect(fixture({ files: { "SKILL.md": example + "\nRead the release checklist." } }))
      .rejects.toMatchObject({ code: "clawhub_dependency_unclear", line: 6, source: "SKILL.md" });
  });
  it.each([
    "Optional notes. You must run python before replying.",
    "可选说明。必须运行脚本。",
    "You must run `python3 setup.py`. More details are optional.",
  ])("blocks required execution independently of optional text in %s", async body => {
    await expect(fixture({ files: { "SKILL.md": body } }))
      .rejects.toMatchObject({ code: "clawhub_execution_required", source: "SKILL.md", line: 1 });
  });
  it("does not infer mandatory execution from an optional step next to a writing rule", async () => {
    const files = { "SKILL.md": "The headline is required. Optional: run Python to check style." };
    expect((await fixture({ files })).contentIndex.required).toEqual([]);
  });
  it("admits six actual pages with the default budget, counts discovery and rejects a missing attempt", async () => {
    const files = { "SKILL.md": "Load the matching scene pack\n" + "a".repeat(8050),
      "README.md": "`policy/` is a required runtime dependency.",
      "references/scene-packs.md": "x".repeat(10269),
      ...Object.fromEntries([1000, 905, 2337, 796].map((n,i) => ["policy/" + i + ".toml", "a".repeat(n)])),
    };
    try {
      vi.stubEnv("DELEGATE_V2_ATTEMPTS", "14");
      expect((await fixture({ files })).contentIndex.required).toHaveLength(4);
      vi.stubEnv("DELEGATE_V2_ATTEMPTS", "13");
      await expect(fixture({ files })).rejects.toMatchObject({ code: "clawhub_trial_budget" });
    } finally { vi.unstubAllEnvs(); }
  });
  it("validates generated card separately and never imports it or optional code", async () => {
    const r = await fixture({ files: { ...texts, "skill-card.md": "generated", "scripts/tool.js": "ignored" }, separateCard: true });
    expect(r.excluded).toEqual(["skill-card.md", "scripts/tool.js"]);
    expect(r.contentIndex.required).toEqual(["references/zh.md"]);
  });
  const policy = {
    "README.md": "# Setup\n`policy/` is a required runtime dependency.",
    "SKILL.md": "Read [guide](references/a.md)",
    "references/a.md": "[tone](../policy/voice.toml) [back](../SKILL.md)",
    "policy/voice.toml": '# must run python\nstyle = "[data](missing.md)"',
  };
  it.each(["application/octet-stream", "text/plain", "application/toml", "text/toml; charset=utf-8"])("admits %s TOML only as inert data", async fileType => {
    const r = await fixture({ files: policy, fileType });
    expect(r.contentIndex.required).toEqual(["policy/voice.toml", "references/a.md"]);
    expect(r.textResources.filter(f => f.path === "policy/voice.toml")).toEqual([
      expect.objectContaining({ text: policy["policy/voice.toml"] }),
    ]);
  });
  it("rejects invalid TOML bytes and unrelated binary files", async () => {
    for (const tomlBytes of [new Uint8Array([0xff]), new Uint8Array([97,0]), new Uint8Array()]) {
      await expect(fixture({ files: policy, tomlBytes })).rejects.toMatchObject({ code: "clawhub_unsupported_file", path: "policy/voice.toml" });
    }
    await expect(fixture({ files: { ...policy, "policy/voice.bin": "data" } }))
      .rejects.toMatchObject({ code: "clawhub_unsupported_file", path: "policy/voice.bin", source: "README.md", line: 2 });
    await expect(fixture({ files: policy, fileType: "application/javascript" })).rejects.toMatchObject({ code: "clawhub_unsupported_file" });
    await expect(fixture({ files: policy, responseType: "application/octet-stream" })).rejects.toMatchObject({ code: "clawhub_unsupported_file" });
    await expect(fixture({ files: policy, symlink: "policy/voice.toml" })).rejects.toMatchObject({ code: "clawhub_manifest_invalid" });
  });
  it.each(["../../policy/voice.toml", "../%2e%2e/policy/voice.toml", "../bad%20dir/../SKILL.md", "..\\policy/voice.toml", "/policy/voice.toml"])("rejects %s before looking up the reference", async target => {
    await expect(fixture({ files: { ...policy, "references/a.md": "# Ref\n[file](" + target + ")" } }))
      .rejects.toMatchObject({ code: "clawhub_unsafe_path", source: "references/a.md", line: 2 });
  });
  it("reports the canonical target and original document location", async () => {
    await expect(fixture({ files: { ...policy, "references/a.md": "# Ref\n[file](../guides/missing.md)" } }))
      .rejects.toMatchObject({ code: "clawhub_file_missing", path: "guides/missing.md", source: "references/a.md", line: 2 });
  });
  it("does not accept partial, escaped or altered content", async () => {
    await expect(fixture({ replace: "&lt;previous&gt;" })).rejects.toMatchObject({ code: "clawhub_integrity" });
    await expect(fixture({ files: { "SKILL.md": root } })).rejects.toMatchObject({ code: "clawhub_file_missing", line: 5 });
    await expect(fixture({ files: { ...texts, "SKILL.md": "You must run python detector.py" } })).rejects.toMatchObject({ code: "clawhub_execution_required" });
  });
  it("imports supported folders, handles cycles and binds the index evidence", async () => {
    const files = { "SKILL.md": "load the matching scene pack", "references/scene-packs.md": "[more](b.md)",
      "references/b.md": "[back](scene-packs.md)", "examples/demo.md": "unlinked", "README.md": "map", "private/note.md": "unrelated" };
    const a = await fixture({ files });
    const b = await fixture({ files: { ...files, "README.md": "new map" } });
    expect(a.textResources.map(f => f.path)).toEqual(["references/scene-packs.md", "references/b.md", "examples/demo.md"]);
    expect(a.contentIndex.scenes).toEqual({ "scene pack": ["references/scene-packs.md"] });
    expect(a.contentDigest).not.toBe(b.contentDigest);
    await expect(fixture({ files: { ...files, "guides/scene-packs.md": "duplicate" } }))
      .rejects.toMatchObject({ code: "clawhub_dependency_unclear" });
  });
  it("rejects oversized sets before opening any files", async () => {
    const files = Object.fromEntries(Array.from({ length: 65 }, (_, i) => ["guides/g"+i+".md", "x"]));
    await expect(fixture({ files: { ...texts, ...files } })).rejects.toMatchObject({ code: "clawhub_size_limit" });
    const large = Object.fromEntries(Array.from({ length: 6 }, (_, i) => ["guides/large"+i+".md", "x".repeat(180000)]));
    await expect(fixture({ files: { ...texts, ...large } })).rejects.toMatchObject({ code: "clawhub_size_limit" });
  });
  it.each([
    ["references/../outside.md", "x", "clawhub_unsafe_path"],
    ["references/ZH.md", "x", "clawhub_duplicate_path"],
    ["examples/hidden.md", "ok\0binary", "clawhub_unsupported_file"],
    ["SKILL.md", "x".repeat(64000), "clawhub_trial_budget"],
    ["guides/big.md", "x".repeat(205000), "clawhub_size_limit"],
  ])("rejects %s", async (path, text, code) => {
    await expect(fixture({ files: { ...texts, [path]: text } })).rejects.toMatchObject({ code });
  });
  it("uses the verified README index, checks unquoted paths and rejects computed paths", async () => {
    const files = { "SKILL.md": "Read the release checklist.", "README.md": "[Release checklist](guides/a.md)", "guides/a.md": "Steps" };
    expect((await fixture({ files })).contentIndex.scenes).toEqual({ "release checklist": ["guides/a.md"] });
    await expect(fixture({ files: { "SKILL.md": "Read references/no.md." } })).rejects.toMatchObject({ code: "clawhub_file_missing" });
    await expect(fixture({ files: { "SKILL.md": "Read guides/{topic}.md" } })).rejects.toMatchObject({ code: "clawhub_dependency_unclear" });
  });
  it("checks admitted names in UTF-8 bytes, including explicit legacy paths from the README", async () => {
    const boundary = "guides/" + "甲".repeat(82) + ".md";
    expect(Buffer.byteLength(boundary)).toBe(256);
    expect((await fixture({ files: { ...texts, [boundary]: "Readable boundary file" } })).textResources)
      .toContainEqual(expect.objectContaining({ path: boundary }));

    const longDirectoryPath = "references/" + "甲".repeat(82) + ".md";
    await expect(fixture({ files: { ...texts, [longDirectoryPath]: "Optional" } }))
      .rejects.toMatchObject({ code: "clawhub_path_too_long", path: longDirectoryPath });

    const legacy = "legacy/" + "甲".repeat(83) + ".md";
    await expect(fixture({ files: { ...texts, [legacy]: "Referenced", "README.md": "# Setup\nYou must read [guide](" + legacy + ")." } }))
      .rejects.toMatchObject({ code: "clawhub_path_too_long", path: legacy, source: "README.md", line: 2 });
  });
  it("records mandatory Chinese package paths with source and line", async () => {
    const guide = "references/指南.md";
    const body = "# 编辑\n必须读取 " + guide + " 才能完成任务。";
    await expect(fixture({ files: { "SKILL.md": body } })).rejects.toMatchObject({
      code: "clawhub_file_missing", path: guide, source: "SKILL.md", line: 2,
    });
    const withoutSpaces = "# 编辑\n必须读取" + guide + "才能完成任务。";
    const result = await fixture({ files: { "SKILL.md": withoutSpaces, [guide]: "保留金额。" } });
    expect(result.contentIndex.required).toEqual([guide]);
  });
  it.each([
    "You must read https://outside.test/guide.md before replying.",
    "Read [writing guide](https://outside.test/guide.md).",
    "请先读取 https://outside.test/guide.md 才能完成任务。",
  ])("rejects required external reads without fetching the URL", async body => {
    await expect(fixture({ files: { "SKILL.md": "# Guide\n" + body } })).rejects.toMatchObject({
      code: "clawhub_unsupported_file", source: "SKILL.md", line: 2,
    });
    const optional = "# Guide\nSee [reference](https://outside.test/guide.md).\n可选参考 https://outside.test/guide.md";
    expect((await fixture({ files: { "SKILL.md": optional } })).contentIndex.required).toEqual([]);
  });
  it("checks configured encoded trial capacity without charging every unrelated scene", async () => {
    try {
      vi.stubEnv("DELEGATE_V2_CONTEXT_BYTES", "19000");
      const files = { "SKILL.md": "For notices: read [guide](guides/a.md)", "guides/a.md": "text".repeat(3000) };
      expect((await fixture({ files })).contentIndex.scenes).toEqual({ "when:notices": ["guides/a.md"] });
      await expect(fixture({ files: { ...files, "SKILL.md": "Read [guide](guides/a.md)" } })).rejects.toMatchObject({ code: "clawhub_trial_budget" });
    } finally { vi.unstubAllEnvs(); }
  });
});
