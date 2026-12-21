import { createHash } from "node:crypto";
import { inspectPiCompatibility, parseDelegateMarkdown, planSkillDelivery, readOnlySkillPackage, skillDescriptor } from "@delegate/model-runtime/skill-package";
export { readOnlySkillPackage, skillDescriptor, skillResourceId, requiredForSample } from "@delegate/model-runtime/skill-package";
import { skillPackSchema } from "@delegate/domain";
import {
  buildCanonicalSkillUrl, buildRegistryTrust, buildUrl, ClawHubRequestError,
  fetchJson, normalizeRegistryProvenance, normalizeSkillDetail, normalizeVerification, requireRecord,
  requireSkillReference, requireVersion, type ClawHubRepresentativeSkill,
} from "./clawhub";
import { parseClawHubSkillManifest } from "./clawhub-manifest";

export type ClawHubTextResource = { path: string; size: number; sha256: string; text: string };
export type ClawHubContentIndex = {
  required: string[];
  scenes: Record<string, string[]>;
  evidence: Record<string, string>;
};
type FileEntry = Omit<ClawHubTextResource, "text"> & { contentType: string };
type Connection = { baseUrl?: string; timeoutMs?: number; fetchImpl?: typeof fetch };
type Request = { slug: string; version: string };
type Exact = Request & { ownerHandle: string };
type TextContent = { instructions: string; textResources: ClawHubTextResource[]; contentIndex: ClawHubContentIndex };
export type ClawHubTextRelease = ClawHubRepresentativeSkill & TextContent & {
  version: string; ownerHandle: string; contentDigest: string;
  scanCheckedAt: number; verdictObservedAt: number; verdictExpiresAt?: number; excluded: string[];
  piCompatibility?: Awaited<ReturnType<typeof inspectPiCompatibility>>;
};
export class ClawHubTextReleaseError extends Error {
  evidence?: Exact & { scanCheckedAt: number; verdictObservedAt: number; verdictExpiresAt?: number };
  officialDenial?: Exact & { verdictObservedAt: number };
  constructor(readonly code: string, readonly path?: string, readonly line?: number, readonly source?: string) {
    super(code);
    this.name = "ClawHubTextReleaseError";
  }
}
function reject(code: string, path?: string, line?: number, source?: string): never {
  throw new ClawHubTextReleaseError(code, path, line, source);
}
const sha = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const sorted = <T>(entries: Record<string, T>) => Object.keys(entries).sort().map(k => [k, entries[k]]);
export function clawHubContentDigest(input: TextContent): string {
  const { required, scenes, evidence } = input.contentIndex;
  const files = input.textResources.map(f => [f.path, f.size, sha(f.text)] as const)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return "sha256:" + sha(JSON.stringify(["clawhub-text-v1", sha(input.instructions),
    files, [...required].sort(), sorted(scenes), sorted(evidence)]));
}

function rejectOfficialVerdict(code: string, exact: Exact, verdictObservedAt: number): never {
  const error = new ClawHubTextReleaseError(code);
  error.officialDenial = { ...exact, verdictObservedAt };
  throw error;
}

function checkVerdict(raw: Record<string, unknown>, expected: Exact, observed: number) {
  const check = normalizeVerification(raw, "verify");
  if (check.publisherHandle !== expected.ownerHandle || check.version !== expected.version ||
      check.slug !== expected.slug) reject("clawhub_identity_mismatch");
  const security = requireRecord(raw.security, "security");
  if (!check.ok || check.decision === "fail" || check.security?.passed === false ||
      check.security?.status === "malicious" || check.security?.status === "suspicious") {
    rejectOfficialVerdict("clawhub_not_clean", expected, observed);
  }
  if (check.decision !== "pass" || !Array.isArray(raw.reasons) ||
      check.reasons.length || check.security?.status !== "clean" || check.security.passed !== true) {
    reject("clawhub_not_clean");
  }
  let verdictExpiresAt: number | undefined;
  for (const item of [raw, security]) {
    const expiresAt = item.expiresAt;
    const disqualifying = ["expired", "stale", "blocked", "revoked", "isExpired", "isStale", "isBlocked"];
    if (disqualifying.some(key => item[key] === true)) {
      rejectOfficialVerdict("clawhub_verdict_expired", expected, observed);
    }
    if (disqualifying.some(key => item[key] !== undefined && item[key] !== false)) {
      reject("clawhub_verdict_invalid");
    }
    if (expiresAt === undefined) continue;
    if (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt <= 0) {
      reject("clawhub_verdict_invalid");
    }
    if (expiresAt <= observed) rejectOfficialVerdict("clawhub_verdict_expired", expected, observed);
    verdictExpiresAt = Math.min(expiresAt, verdictExpiresAt ?? expiresAt);
  }
  const values = [raw.checkedAt, security.checkedAt].filter(v => v !== undefined);
  const scan = values[0];
  if (typeof scan !== "number" || !Number.isSafeInteger(scan) || scan <= 0 ||
      scan > observed || values.some(v => v !== scan)) reject("clawhub_scan_invalid");
  return {
    verification: { ...check, checkedAt: scan },
    scanCheckedAt: scan,
    verdictObservedAt: observed,
    ...(verdictExpiresAt !== undefined ? { verdictExpiresAt } : {}),
  };
}

// Partial results never promote a missing, duplicate or misattributed verdict.
export async function fetchClawHubVerdicts(params: Connection & { items: Request[] }) {
  const items = params.items.map(item => {
    const { slug, ownerHandle } = requireSkillReference(item.slug);
    if (!ownerHandle) reject("clawhub_identity_mismatch");
    return { slug, ownerHandle, version: requireVersion(item.version) };
  });
  if (!items.length || items.length > 100 || new Set(items.map(i => JSON.stringify(i))).size !== items.length) {
    reject("clawhub_batch_invalid");
  }
  const path = "/api/v1/skills/-/security-verdicts";
  const result = requireRecord(await fetchJson({ ...params, path, post: { items } }), path);
  const observed = Date.now();
  const rows = result.items;
  if (result.schema !== "clawhub.skill.security-verdicts.v1" || !Array.isArray(rows) || rows.length > 100) {
    reject("clawhub_batch_invalid");
  }
  return items.map(item => {
    const matches = rows.filter(row => row?.requestedSlug === item.slug &&
      row?.requestedOwnerHandle === item.ownerHandle && row?.requestedVersion === item.version);
    if (matches.length !== 1) return { ...item, trusted: false as const, knownBlocked: false, verdictObservedAt: observed };
    try {
      const { verification: _verification, ...evidence } = checkVerdict(matches[0], item, observed);
      return { ...item, trusted: true as const, ...evidence };
    } catch (error) {
      const row = matches[0];
      const unknownExactRelease = !row.slug && !row.publisherHandle && !row.version && row.ok === false && row.decision === "fail";
      const knownBlocked = unknownExactRelease ||
        (error instanceof ClawHubTextReleaseError && error.officialDenial !== undefined);
      return { ...item, trusted: false as const, knownBlocked, verdictObservedAt: observed };
    }
  });
}

const maxFile = 200 * 1024;
const maxTotal = 1024 * 1024;
const maxFiles = 64;
// Keep admitted display paths within the V2 MAX_RESOURCE_NAME_BYTES limit.
const maxResourceNameBytes = 256;
function validatePath(path: unknown, source?: string, line?: number): asserts path is string {
  if (typeof path !== "string" || !path || path.length > 320 ||
      /[\\%?#:\x00-\x1f\x7f]/u.test(path) || path.normalize("NFC") !== path ||
      path.split("/").some(p => !p || p === "." || p === ".." || p !== p.trim())) {
    reject("clawhub_unsafe_path", undefined, line, source);
  }
}

// Resolve only within the virtual package. Validate a segment even if a later ".." removes it.
function resolveReference(target: string, source: string, line: number) {
  const raw = target.split("#")[0]!;
  const fromRoot = raw.startsWith("{baseDir}/");
  const relative = fromRoot ? raw.slice("{baseDir}/".length) : raw;
  if (/[{}$*]/.test(relative)) reject("clawhub_dependency_unclear", undefined, line, source);
  const parts = fromRoot ? [] : source.split("/").slice(0, -1);
  const directory = relative.endsWith("/");
  for (const part of relative.replace(/\/$/, "").split("/")) {
    if (part === ".") continue;
    if (part === "..") {
      if (!parts.pop()) reject("clawhub_unsafe_path", undefined, line, source);
    } else {
      validatePath(part, source, line);
      parts.push(part);
    }
  }
  const path = parts.join("/");
  validatePath(path, source, line);
  return directory ? path + "/" : path;
}
function manifest(raw: unknown) {
  if (!Array.isArray(raw) || !raw.length || raw.length > 1024) reject("clawhub_manifest_invalid");
  const byPath = new Map<string, FileEntry>();
  const seen = new Set<string>();
  for (const entry of raw) {
    const row = requireRecord(entry, "files");
    const { path, size, contentType, sha256 } = row;
    validatePath(path);
    if (seen.has(path.toLowerCase())) reject("clawhub_duplicate_path", path);
    seen.add(path.toLowerCase());
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 ||
        typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256) ||
        typeof contentType !== "string" || row.symlink || row.target ||
        (row.type !== undefined && row.type !== "file")) reject("clawhub_manifest_invalid", path);
    byPath.set(path, { path, size, contentType, sha256 });
  }
  return byPath;
}
const textType = /^text\/(markdown|plain)(?:\s*;\s*charset=utf-8)?$/i;
const tomlType = /^(?:application\/(?:octet-stream|toml)|text\/toml)(?:\s*;\s*charset=utf-8)?$/i;
const isToml = (path: string) => /\.toml$/i.test(path);
function acceptsText(path: string, type: string) {
  if (isToml(path)) return textType.test(type) || tomlType.test(type);
  return /\.(md|markdown|txt)$/i.test(path) && textType.test(type);
}
const isText = (file: FileEntry) => acceptsText(file.path, file.contentType);
const supported = /^(references|examples|guides|policy)\//;

async function download(conn: Connection, id: Exact, file: FileEntry): Promise<ClawHubTextResource> {
  const url = buildUrl({ baseUrl: conn.baseUrl, path: "/api/v1/skills/" + encodeURIComponent(id.slug) + "/file",
    search: { ownerHandle: id.ownerHandle, version: id.version, path: file.path } });
  const response = await (conn.fetchImpl ?? fetch)(url, {
    redirect: "error", cache: "no-store", signal: AbortSignal.timeout(conn.timeoutMs ?? 15000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new ClawHubRequestError({ path: url.pathname, status: response.status, body: "file unavailable" });
  }
  if (!response.body || !acceptsText(file.path, response.headers.get("content-type") ?? "") ||
      Number(response.headers.get("content-length")) > maxFile) {
    await response.body?.cancel();
    reject("clawhub_unsupported_file", file.path);
  }
  const chunks: Uint8Array[] = [];
  let length = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > file.size || length > maxFile) {
      await reader.cancel();
      reject("clawhub_integrity", file.path);
    }
    chunks.push(value);
  }
  const bytes = Buffer.concat(chunks);
  if (length !== file.size || sha(bytes) !== file.sha256) reject("clawhub_integrity", file.path);
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { reject("clawhub_unsupported_file", file.path); }
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/u.test(text) || !text.trim()) reject("clawhub_unsupported_file", file.path);
  return { path: file.path, size: length, sha256: file.sha256, text };
}

// Use the same Markdown syntax tree as V2, including reference-style links.
// No code block or definition text participates in prose-based dependency checks.
function documentReferences(text: string) {
  const tree = parseDelegateMarkdown(text);
  type Node = typeof tree | (typeof tree.children)[number];
  const excluded = new Set<number>();
  const named: { label: string; line: number }[] = [];
  const links = new Map<number, Map<string, string>>();
  const definitions = new Map<string, string>();
  const references: { line: number; identifier: string; label: string }[] = [];
  function add(line: number, url: string, label: string) {
    const targets = links.get(line) ?? new Map<string, string>();
    targets.set(url, label);
    links.set(line, targets);
  }
  function visit(node: Node) {
    const first = node.position?.start.line ?? 1;
    if (node.type === "code" || node.type === "definition") {
      for (let n = first; n <= (node.position?.end.line ?? first); n++) excluded.add(n);
      if (node.type === "definition" && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
    } else if (node.type === "text") {
      // Look for guide names in prose only. Paths and inline code are handled separately.
      for (const [offset, line] of node.value.split("\n").entries()) {
        for (const match of line.matchAll(/\b(?:read|load|consult) (?:the )?(?:matching )?((?:[a-z][a-z -]{0,60} )?(?:guide|scene pack|manual|checklist)s?)\b(?![\/_-]|\.\w)/gi)) {
          named.push({ label: match[1]!, line: first + offset });
        }
      }
    } else if (node.type === "link" || node.type === "linkReference") {
      const label = node.children.map(c => "value" in c ? c.value : "").join("");
      if (node.type === "link") add(first, node.url, label);
      else references.push({ line: first, identifier: node.identifier, label });
    } else if ("children" in node) {
      for (const child of node.children) visit(child);
    }
  }
  visit(tree);
  for (const ref of references) {
    const url = definitions.get(ref.identifier);
    if (url) add(ref.line, url, ref.label);
  }
  return { links, excluded, named };
}

function obligation(line: string) {
  const prose = line.replace(/`[^`]*`/g, " ");
  const optional = /\b(?:not required|optional|no .*required)\b|可选|不需要|非必需|无需/i.test(prose);
  const required = !optional
    && /\b(?:required|requires?|mandatory|must(?!\s+(?:never|not)\b)|only works with)\b|必须|必需|务必/i.test(prose);
  return { optional, required };
}

// Resolve explicit documents only. Links outside the package never become network requests.
function dependencies(file: ClawHubTextResource) {
  const links: Array<{ path: string; line: number; required: boolean; scene?: string; label?: string }> = [];
  if (isToml(file.path)) return { links, named: [] };
  const doc = documentReferences(file.text);
  for (const [i, line] of file.text.split("\n").entries()) {
    if (doc.excluded.has(i + 1)) continue;
    // Inline literals are often examples (flags such as --dry-run, version numbers, metrics).
    // Only use prose for obligation detection. Inspect literal paths separately below.
    const { optional, required } = obligation(line);
    const asksToRead = /\b(?:read|load|consult|fetch|open|access|download)\b|读取|阅读|查阅|访问|下载/i.test(line);
    const readCommand = /(?:^|[!?.。！？；;:：])\s*(?:[-*]\s*)?(?:(?:please|first)\s+)*(?:read|load|consult|fetch|download)\b|(?:^|[。！？；;:：])\s*(?:[-*]\s*)?(?:请|先|再|必须|务必)*(?:读取|阅读|查阅|访问|下载)/iu.test(line);
    const requiredExternal = !optional && (readCommand || (required && asksToRead));
    const execution = /\b(?:run|execute|install|npm|pip|python|bash|node)\b|执行|运行|安装|\.(?:js|py|sh)\b/i;
    // An optional sentence cannot cancel a separate requirement on the same line.
    if (line.split(/(?<=[.!?])\s+|[。！？；;]/u).some(sentence =>
      obligation(sentence).required &&
      execution.test(sentence.replace(/`([^`]+)`/g, (_, literal: string) =>
        /^(?:(?:npm|pip|python\d*|bash|node)\b|\S+\.(?:js|py|sh)\b)/i.test(literal) ? literal : " ")))) {
      reject("clawhub_execution_required", undefined, i + 1, file.path);
    }
    // Only an explicit condition may narrow a required link to one task.
    const scene = line.match(/^\s*(?:[-*]\s*)?(?:for|when (?:writing|rewriting))\s+([\p{L}\p{N} _-]{1,48})[:,，：]/iu)?.[1]?.trim().toLowerCase();
    const labels = doc.links.get(i + 1);
    const targets = [...(labels?.keys() ?? [])];
    if (requiredExternal && /(?:https?:\/\/|mailto:)\S+/iu.test(line)) {
      reject("clawhub_unsupported_file", undefined, i + 1, file.path);
    }
    if (required || asksToRead || /\bsee\b|参考/i.test(line)) {
      for (const m of line.matchAll(/`([^`\n]+(?:\/|\.[a-z0-9]+))`/gi)) {
        const value = m[1]!;
        // A dotted field in a rule ("score.total must ...") is not a package path.
        if (asksToRead || value.includes("/") || /\.(?:md|markdown|txt|toml|js|sh|py|json|yaml)$/i.test(value)) targets.push(value);
      }
    }
    if (required || asksToRead || /参考/u.test(line)) {
      const plain = line
        .replace(/\[[^\]]*\]\([^)]*\)|`[^`]*`|https?:\/\/\S+/giu, " ")
        .replace(/(读取|阅读|查阅|参考)(?=[\p{L}\p{N}])/gu, "$1 ");
      const paths = /(?:^|[\s(（【《“：:])((?:[.\p{L}\p{N}\p{M}_{}$-]+\/)*[\p{L}\p{N}\p{M}_{}$-]+\.(?:markdown|md|txt|js|sh|py|toml|json|yaml))(?=[\s,.:;!?，。；：！？、）】》”]|才|后|以便|即可|$)/giu;
      for (const match of plain.matchAll(paths)) targets.push(match[1]!);
    }
    for (const target of new Set(targets)) {
      if (/^(?:#|https?:|mailto:)/i.test(target)) {
        if (requiredExternal && !target.startsWith("#")) reject("clawhub_unsupported_file", undefined, i + 1, file.path);
        continue;
      }
      if (!required && (/\/$/.test(target) || /\.(?:js|py|sh)$/i.test(target))) continue;
      const path = resolveReference(target, file.path, i + 1);
      const label = labels?.get(target);
      links.push({ path, line: i + 1, required, ...(label ? { label } : {}), ...(scene ? { scene } : {}) });
    }
  }
  return { links, named: doc.named };
}

async function collect(conn: Connection, id: Exact, entries: Map<string, FileEntry>) {
  const indexNames = new Map<string, Set<string>>();
  const guides: { label: string; line: number }[] = [];
  const byName = (s: string) => s.toLowerCase().replace(/\.(?:md|markdown|txt)$/g, "").replace(/[-_ ]+/g, " ").replace(/s$/, "").trim();
  const read = new Map<string, ClawHubTextResource>();
  const pending = new Set<string>();
  const required = new Set<string>();
  const evidence: Record<string, string> = {};
  const scenes: Record<string, string[]> = {};
  let total = 0;
  function add(path: string, source?: string, line?: number) {
    const file = entries.get(path);
    if (!file) reject("clawhub_file_missing", path, line, source);
    if (!isText(file)) reject("clawhub_unsupported_file", path, line, source);
    if (Buffer.byteLength(path, "utf8") > maxResourceNameBytes) {
      reject("clawhub_path_too_long", path, line, source);
    }
    if (pending.has(path) || read.has(path)) return;
    total += file.size;
    if (file.size > maxFile || total > maxTotal || pending.size + read.size >= maxFiles) {
      reject("clawhub_size_limit", path, line, source);
    }
    pending.add(path);
  }
  add("SKILL.md");
  const readme = entries.get("README.md");
  if (readme && isText(readme)) add(readme.path);
  for (const file of entries.values()) if (supported.test(file.path) && isText(file)) add(file.path);
  const allowed = new Set(pending);
  allowed.delete("README.md");
  while (pending.size) {
    const batch = Array.from(pending).slice(0, 4);
    const files = await Promise.all(batch.map(path => download(conn, id, entries.get(path)!)));
    for (const file of files) {
      pending.delete(file.path);
      read.set(file.path, file);
      const indexOnly = file.path === "README.md" && !allowed.has(file.path);
      if (indexOnly) evidence[file.path] = file.sha256;
      const refs = dependencies(file);
      if (file.path === "SKILL.md") guides.push(...refs.named);
      for (const ref of refs.links) {
        if (ref.path.endsWith("/")) {
          const members = [...entries.values()].filter(x => x.path.startsWith(ref.path));
          if (!members.length) reject("clawhub_file_missing", ref.path, ref.line, file.path);
          for (const member of members) {
            if (!supported.test(member.path) || !isText(member)) reject("clawhub_unsupported_file", member.path, ref.line, file.path);
            required.add(member.path);
          }
          continue;
        }
        if (file.path === "README.md" && ref.label) {
          const key = byName(ref.label);
          if (!indexNames.has(key)) indexNames.set(key, new Set());
          indexNames.get(key)!.add(ref.path);
        }
        if (indexOnly && !ref.required) continue;
        add(ref.path, file.path, ref.line);
        allowed.add(ref.path);
        if (ref.scene) {
          const paths = scenes["when:" + ref.scene] ??= [];
          if (!paths.includes(ref.path)) paths.push(ref.path);
        } else if (ref.required || file.path === "SKILL.md") required.add(ref.path);
      }
    }
  }
  const instructions = read.get("SKILL.md")!.text;
  const textResources = [...read.values()].filter(f => f.path !== "SKILL.md" && allowed.has(f.path));
  for (const guide of guides) {
    const name = byName(guide.label);
    const matches = textResources.filter(r => byName(r.path.split("/").pop()!) === name ||
      (!isToml(r.path) && byName(r.text.match(/^# (.+)$/m)?.[1] ?? "") === name) || indexNames.get(name)?.has(r.path));
    if (matches.length !== 1) reject("clawhub_dependency_unclear", undefined, guide.line, "SKILL.md");
    scenes[name] = [matches[0]!.path];
  }
  required.delete("SKILL.md");
  const contentIndex = { required: [...required].sort(), scenes, evidence };
  return { instructions, textResources, contentIndex, excluded: [...entries.keys()].filter(p => !allowed.has(p)) };
}

export async function fetchClawHubTextRelease(params: Connection & { slug: string; version?: string }): Promise<ClawHubTextRelease> {
  const ref = requireSkillReference(params.slug);
  const path = "/api/v1/skills/" + encodeURIComponent(ref.slug);
  const detail = normalizeSkillDetail(await fetchJson({ ...params, path, search: { ownerHandle: ref.ownerHandle } }), path);
  const ownerHandle = detail.owner?.handle ?? "";
  if (!detail.skill || detail.skill.slug !== ref.slug || !ownerHandle ||
      (ref.ownerHandle && ref.ownerHandle !== ownerHandle)) reject("clawhub_identity_mismatch");
  const version = requireVersion(params.version ?? detail.latestVersion?.version ?? "");
  const id = { slug: ref.slug, version, ownerHandle };
  const [rawVerify, rawRelease] = await Promise.all([
    fetchJson({ ...params, path: path + "/verify", search: { ownerHandle, version } }),
    fetchJson({ ...params, path: path + "/versions/" + encodeURIComponent(version), search: { ownerHandle } }),
  ]);
  const verify = requireRecord(rawVerify, path);
  if (verify.schema !== "clawhub.skill.verify.v1") reject("clawhub_verdict_invalid");
  const { verification, ...verdictEvidence } = checkVerdict(verify, id, Date.now());
  const release = requireRecord(rawRelease, path);
  const releaseVersion = requireRecord(release.version, path);
  if (requireRecord(release.skill, path).slug !== ref.slug || releaseVersion.version !== version ||
      (release.owner && requireRecord(release.owner, path).handle !== ownerHandle)) reject("clawhub_identity_mismatch");
  const entries = manifest(releaseVersion.files);
  const verified = manifest(requireRecord(verify.artifact, path).files);
  // Generated cards are signed off separately from the publisher's artifact files.
  if (entries.has("skill-card.md") && !verified.has("skill-card.md")) {
    const card = requireRecord(verify.card, path);
    if (card.available !== true || card.path !== "skill-card.md") reject("clawhub_integrity");
    verified.set("skill-card.md", manifest([card]).get("skill-card.md")!);
  }
  if (entries.size !== verified.size || [...entries.values()].some(file => {
    const other = verified.get(file.path);
    return !other || other.sha256 !== file.sha256 || other.size !== file.size || other.contentType.replace(/;\s*charset=utf-8$/i,"") !== file.contentType.replace(/;\s*charset=utf-8$/i,"");
  })) reject("clawhub_integrity");
  const trustInput = { detail, verification, version, verificationAvailable: true, manifestAvailable: true };
  if (!buildRegistryTrust({ ...trustInput, manifest: undefined, manifestSource: undefined }).verified) reject("clawhub_not_clean");
  try {
    return await assemble();
  } catch (error) {
    if (error instanceof ClawHubTextReleaseError) error.evidence = { ...id, ...verdictEvidence };
    throw error;
  }

  async function assemble(): Promise<ClawHubTextRelease> {
    const content = await collect(params, id, entries);
    if (verdictEvidence.verdictExpiresAt !== undefined && verdictEvidence.verdictExpiresAt <= Date.now()) {
      reject("clawhub_verdict_expired");
    }
    const parsed = parseClawHubSkillManifest(content.instructions);
    if (!parsed.parsed) reject("clawhub_manifest_invalid", "SKILL.md");
    const req = parsed.requirements;
    if (req.requiredBins.length || req.anyBins.length || req.configPaths.length || req.requiredEnv.length || req.operatingSystems.length) {
      reject("clawhub_execution_required", "SKILL.md");
    }
    const trust = buildRegistryTrust({ ...trustInput, manifest: parsed, manifestSource: content.instructions });
    const slug = "@" + ownerHandle + "/" + ref.slug;
    const pack = skillPackSchema.parse({ id: "clawhub:" + slug, slug, displayName: detail.skill!.displayName,
      source: "clawhub", summary: detail.skill!.summary ?? detail.skill!.displayName, version, ownerHandle,
      sourceUrl: buildCanonicalSkillUrl({ baseUrl: params.baseUrl, slug: ref.slug, ownerHandle }),
      verificationTier: "clawhub-verified", capabilityTags: parsed.capabilityTags,
      executesCode: false, enabled: false, installStatus: "available" });
    // An unversioned extension on the detail endpoint belongs only to its latest release.
    const registryProvenance = normalizeRegistryProvenance(releaseVersion.provenance ??
      (detail.latestVersion?.version === version ? detail.provenance : undefined));
    const view = readOnlySkillPackage(content);
    try {
      planSkillDelivery(view, skillDescriptor(pack), true);
    } catch (error) {
      if (error instanceof Error && error.message === "budget_exhausted") reject("clawhub_trial_budget", "SKILL.md");
      throw error;
    }
    const piCompatibility = await inspectPiCompatibility(id.slug, view);
    return { ...pack, ...content, piCompatibility, version, ownerHandle, ...verdictEvidence,
      ...(registryProvenance ? { registryProvenance } : {}),
      registryTrust: { ...trust, ...verdictEvidence }, runtimeRequirements: req,
      contentDigest: clawHubContentDigest(content) };
  }
}
