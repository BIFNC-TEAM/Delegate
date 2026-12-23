import { createHash } from "node:crypto";
import { resolveV2Budget, type V2Budget } from "./v2/config";
import { skillDirectoryPage, skillEnvelope, skillTextPage } from "./v2/skill-tools";
import { byteLength } from "./v2/guards";
import { V2Error } from "./v2/types";
import { V2_SYSTEM_PROMPT } from "./v2/prompt";

export { parseDelegateMarkdown } from "./markdown";

export function skillResourceId(path: string) {
  return createHash("sha256").update(path, "utf8").digest("hex");
}

export function skillDescriptor(skill: { slug: string; version?: string | undefined; displayName: string; summary: string }) {
  const chars = Array.from(skill.displayName);
  while (Buffer.byteLength(chars.join("")) > 256) chars.pop();
  return { id: skill.slug, version: skill.version ?? "1", name: chars.join(""),
    description: Array.from(skill.summary).slice(0, 300).join("") };
}

export function requiredForSample(index: {required: string[]; scenes: Record<string, string[]>}, text: string) {
  const query = text.normalize("NFKC").toLowerCase();
  const relevant = Object.entries(index.scenes).flatMap(([key, paths]) => {
    if (!key.startsWith("when:")) return paths;
    const scene = key.slice(5).normalize("NFKC").toLowerCase();
    return query.includes(scene) ? paths : [];
  });
  return [...new Set([...index.required, ...relevant])];
}

/** A view over one verified snapshot. No path lookup, ambient storage or authorization of its own. */
export function readOnlySkillPackage(content: {
  instructions: string;
  textResources: readonly { path: string; size: number; text: string }[];
  contentIndex: Parameters<typeof requiredForSample>[0];
}, query = "") {
  const instructions = content.instructions;
  const required = new Set(requiredForSample(content.contentIndex, query));
  const files = new Map<string, string>();
  const directory = content.textResources.map(({ path, size, text }) => {
    const id = skillResourceId(path);
    files.set(id, text);
    return { id, name: path, sizeBytes: size, ...(required.has(path) ? { required: true } : {}) };
  });
  return {
    instructions,
    directory,
    read: (resourceId: string) => files.get(resourceId),
  };
}
type PackageView = ReturnType<typeof readOnlySkillPackage>;

/** Pi sees only SKILL.md. Its parsed body and warning text are never used as trusted input. */
export async function inspectPiCompatibility(slug: string, view: PackageView) {
  const { BACKGROUND_CONTEXT, Result, FileError, ExecutionError, loadSkills } = await import("@earendil-works/pi-agent-core");
  const root = "/skills/" + slug;
  const dir = { name: slug, path: root, kind: "directory" as const, size: 0, mtimeMs: 0 };
  const file = { name: "SKILL.md", path: root + "/SKILL.md", kind: "file" as const, size: byteLength(view.instructions), mtimeMs: 0 };
  const missing = Result.err(new FileError("not_found", "Not in skill view"));
  const denied = async () => Result.err(new FileError("permission_denied", "Read-only skill"));
  const result = await loadSkills({
    cwd: root,
    joinPath: async parts => Result.ok(parts.join("/")),
    fileInfo: async path => path === dir.path ? Result.ok(dir) : path === file.path ? Result.ok(file) : missing,
    listDir: async path => path === root ? Result.ok([file]) : missing,
    readTextFile: async path => path === file.path ? Result.ok(view.instructions) : missing,
    readBinaryFile: denied, readTextLines: denied, absolutePath: denied, canonicalPath: denied, exists: denied,
    writeFile: denied, appendFile: denied, renameFile: denied, remove: denied, createDir: denied,
    createTempDir: denied, createTempFile: denied,
    exec: async () => Result.err(new ExecutionError("shell_unavailable", "No shell")),
    cleanup: async () => {},
  }, root, BACKGROUND_CONTEXT);
  return { recognized: result.skills.length === 1, diagnostics: [...new Set(result.diagnostics.map(d => d.code))] };
}

// Wire-length equivalents only. No runtime handles, authorizations or continuations are minted.
const cursor = "0".repeat(36);
const handle = "r_" + "0".repeat(12);
const standardContextOverhead = 14_000;

// The original empty-task allowance already included the built-in prompt.
// Replace just those bytes, retaining the envelope, host and answer reserves.
const standardHostBytes = standardContextOverhead - byteLength(JSON.stringify(V2_SYSTEM_PROMPT));

export function emptySkillContextBytes(systemPrompt: string, budget: V2Budget) {
  return standardHostBytes + byteLength(JSON.stringify(systemPrompt)) + Math.max(2000, 4 * budget.finalReserveTokens);
}

/** Standard empty task, serial reads, no retries. Automatic discovery takes one extra tool/model pair. */
export function planSkillDelivery(view: PackageView, descriptor: ReturnType<typeof skillDescriptor>,
  automatic: boolean, budget: V2Budget = resolveV2Budget(), systemPrompt = V2_SYSTEM_PROMPT) {
  const limit = budget.toolOutputBytes;
  const resources = view.directory.map(item => ({ ...item, id: handle }));
  let toolCalls = 0;
  let contextBytes = emptySkillContextBytes(systemPrompt, budget);
  const pages: Array<{ kind: string; end: number }> = [];
  function count(wire: string, kind: string, end: number) {
    const size = byteLength(skillEnvelope(wire));
    toolCalls++;
    // The host primes the first tool before the model. Each subsequent tool and
    // the final reply use one turn each. Each tool and model call is an attempt.
    contextBytes += size;
    if (size > limit || contextBytes > budget.contextBytes || toolCalls > budget.toolCalls ||
        toolCalls > budget.modelTurns || toolCalls * 2 > budget.attempts) throw new V2Error("budget_exhausted");
    pages.push({ kind, end });
  }
  if (automatic) count(JSON.stringify({ kind: "candidates", status: "complete", items: [descriptor] }), "candidates", 1);
  let offset = 0;
  for (;;) {
    const page = skillTextPage({ kind: "instructions", name: descriptor.name, text: view.instructions, identity: descriptor,
      limit, offset, resources }, cursor);
    count(page.wire, "instructions", page.endByte);
    offset = page.endByte;
    if (!page.complete) continue;
    for (let start = page.inlinedResources.length; start < resources.length;) {
      const dir = skillDirectoryPage(resources, descriptor, start, limit, cursor);
      count(dir.wire, "directory", dir.endByte);
      start = dir.endByte;
    }
    break;
  }
  for (const item of view.directory) {
    if (!item.required) continue;
    const text = view.read(item.id)!;
    let start = 0;
    for (;;) {
      const page = skillTextPage({ kind: "resource", text, identity: descriptor, handle, offset: start, limit }, cursor);
      count(page.wire, "resource", page.endByte);
      if (page.complete) break;
      start = page.endByte;
    }
  }
  return { pages, contextBytes, toolCalls, modelTurns: toolCalls, attempts: toolCalls * 2 };
}
