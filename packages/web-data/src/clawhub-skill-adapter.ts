import { createHash } from "node:crypto";
import type { SkillPack } from "@delegate/domain";
import { resolveClawHubRuntimeRelease } from "./clawhub-runtime-release";
import { publicSkillSelectionPrefix } from "./public-skill-selection";

type SkillIdentity = { id: string; version: string; contentDigest: string };
type FixedSkillPack = SkillPack & { version: string; releaseId: string; contentDigest: string };
type RuntimeScope = {
  skillPacks: SkillPack[];
  representativeId: string;
  ownerId?: string;
  publishedVersionId?: string;
  catalogIncomplete?: boolean;
};
type Release = NonNullable<Awaited<ReturnType<typeof resolveClawHubRuntimeRelease>>>;

const matchFamilies = [
  {
    metadata: /humaniz|de[- ]?robot|natural writ|writing tone|polish|rewrit|润色|改写|口语化|表达自然/u,
    intent: /humaniz|less robotic|more natural|sound natural|polish|rewrit|润色|改写|口语化|自然一点|更自然|去掉ai味|去掉 ai 味/u,
    exclude: /(?:只|仅)(?:提取|抽取|找出|保留|列出|统计)|(?:不要|无需|别)(?:改写|润色)|extract only|only extract|preserve verbatim|(?:do not|don't) (?:rewrite|edit|rephrase)/u,
  },
  {
    metadata: /summari[sz]|summary|digest|摘要|总结|概括/u,
    intent: /summari[sz]|summary|digest|摘要|总结|概括|要点/u,
  },
  {
    metadata: /spreadsheet|csv|excel|电子表格|工作表/u,
    intent: /spreadsheet|csv|excel|电子表格|工作表|数据透视/u,
  },
  {
    metadata: /translat|翻译|译文/u,
    intent: /translat|翻成|翻译|译成|译为/u,
  },
  {
    metadata: /code review|review code|代码审查|代码评审/u,
    intent: /code review|review (?:this |the )?code|代码审查|代码评审/u,
  },
] as const;
const matchingWeights = { exact: 100, named: 80, family: 20, title: 4, minimumSummaryTerms: 2 } as const;
const matchSource = matchFamilies.map(rule => [rule.metadata.source, rule.intent.source,
  "exclude" in rule ? rule.exclude.source : null]);
export const clawHubSkillMatchingRules = {
  version: 1,
  digest: createHash("sha256").update(JSON.stringify({ version: 1, families: matchSource, weights: matchingWeights })).digest("hex"),
} as const;

function normalized(text: string) {
  return text.normalize("NFKC").toLowerCase().trim().replace(/[-_]+/gu, " ").replace(/\s+/gu, " ");
}

function words(text: string) {
  return new Set(normalized(text).match(/[a-z]{4,}|\p{Script=Han}{2,}/gu) ?? []);
}

function score(skill: SkillPack, query: string) {
  const terms = normalized(query);
  const name = normalized(skill.displayName);
  const metadata = normalized([skill.slug, skill.displayName, skill.summary, ...skill.capabilityTags].join(" "));
  for (const rule of matchFamilies) {
    if ("exclude" in rule && rule.metadata.test(metadata) && rule.exclude.test(terms)) return 0;
  }
  if (terms === normalized(skill.slug) || terms === name) return matchingWeights.exact;
  if (name.length >= 4 && terms.includes(name)) return matchingWeights.named;
  const familyScore = matchFamilies.filter(rule => rule.metadata.test(metadata) && rule.intent.test(terms)).length * matchingWeights.family;
  const queryWords = words(query);
  const titleMatches = [...words(skill.displayName)].filter(word => queryWords.has(word)).length;
  const detailsMatches = [...words(skill.summary)].filter(word => queryWords.has(word)).length;
  return familyScore + titleMatches * matchingWeights.title
    + (detailsMatches >= matchingWeights.minimumSummaryTerms ? detailsMatches : 0);
}

export function matchClawHubSkillPacks(skillPacks: SkillPack[], query: string) {
  if (!query.trim()) return [];
  return skillPacks.filter(skill => skill.enabled)
    .map(skill => ({ skill, score: score(skill, query) }))
    .filter(candidate => candidate.score > 0)
    .sort((left, right) => right.score - left.score || left.skill.slug.localeCompare(right.skill.slug))
    .map(candidate => candidate.skill);
}

function isFixed(skill: SkillPack): skill is FixedSkillPack {
  // The extra coordinates are part of the trusted representative snapshot.
  const fields = skill as Partial<FixedSkillPack>;
  return skill.source === "clawhub" && !skill.executesCode
    && typeof fields.releaseId === "string" && fields.releaseId.length > 0
    && typeof fields.version === "string" && fields.version.length > 0
    && typeof fields.contentDigest === "string" && /^(?:sha256:)?[a-f0-9]{64}$/u.test(fields.contentDigest);
}

function descriptor(skill: SkillPack) {
  return { id: skill.slug, version: skill.version ?? "1", name: skill.displayName,
    description: Array.from(skill.summary).slice(0, 300).join("") };
}

/** Stable for the exact release; the URL or filename never becomes a runtime lookup parameter. */
export function clawHubSkillResourceId(path: string): string {
  return createHash("sha256").update(path, "utf8").digest("hex");
}

function skillSelectionProof(representativeVersionId: string, skill: FixedSkillPack) {
  return createHash("sha256").update(JSON.stringify([representativeVersionId, skill.slug, skill.releaseId,
    skill.version, skill.contentDigest])).digest("hex");
}

export function describePublicClawHubSkillChoices(skillPacks: SkillPack[], representativeVersionId: string) {
  return skillPacks.filter(skill => skill.enabled).filter(isFixed).map(skill => ({
    slug: skill.slug, name: skill.displayName, version: skill.version,
    choice: `${skill.slug}~${skillSelectionProof(representativeVersionId, skill)}`,
  }));
}

export function parseClawHubSkillSelection(text: string, skillPacks: SkillPack[], representativeVersionId?: string):
  | { kind: "automatic"; text: string }
  | { kind: "explicit"; text: string; selectedSkill: SkillIdentity }
  | { kind: "unavailable" } {
  if (!text.startsWith("$@")) return { kind: "automatic", text };
  const match = publicSkillSelectionPrefix.exec(text);
  if (!match?.[1]) return { kind: "unavailable" };
  const requested = match[1].toLowerCase();
  const matching = skillPacks.filter(skill => skill.enabled && skill.slug.toLowerCase() === requested).filter(isFixed);
  const remainder = text.slice(match[0].length).trimStart();
  if (matching.length !== 1 || !remainder.trim()) return { kind: "unavailable" };
  const skill = matching[0]!;
  if (match[2] && (!representativeVersionId || match[2] !== skillSelectionProof(representativeVersionId, skill))) return { kind: "unavailable" };
  return { kind: "explicit", text: remainder, selectedSkill: { id: skill.slug, version: skill.version, contentDigest: skill.contentDigest } };
}

export function hasClawHubSkillContent(skillPacks: SkillPack[]): boolean {
  return skillPacks.some(skill => skill.enabled && isFixed(skill));
}

export function createClawHubSkillAdapter(scope: RuntimeScope) {
  const available = new Map<string, SkillPack>();
  const ambiguous = new Set<string>();
  for (const skill of scope.skillPacks.filter(skill => skill.enabled)) {
    if (available.has(skill.slug) || ambiguous.has(skill.slug)) {
      available.delete(skill.slug);
      ambiguous.add(skill.slug);
    } else available.set(skill.slug, skill);
  }

  async function readExact(skill: FixedSkillPack, signal: AbortSignal): Promise<Release | null> {
    signal.throwIfAborted();
    if (!scope.representativeId || !scope.ownerId && !scope.publishedVersionId) return null;
    const release = await resolveClawHubRuntimeRelease({
      representativeId: scope.representativeId,
      ...(scope.ownerId ? { ownerId: scope.ownerId } : {}),
      ...(scope.publishedVersionId ? { publishedVersionId: scope.publishedVersionId } : {}),
      releaseId: skill.releaseId,
      contentDigest: skill.contentDigest,
    });
    signal.throwIfAborted();
    return release?.contentDigest === skill.contentDigest ? release : null;
  }

  const readForIdentity = (identity: SkillIdentity, signal: AbortSignal) => {
    const skill = available.get(identity.id);
    return skill && isFixed(skill) && identity.version === skill.version && identity.contentDigest === skill.contentDigest
      ? readExact(skill, signal)
      : Promise.resolve(null);
  };

  return {
    async discover(input: { query: string; maximumResults: number; continuation?: string; signal: AbortSignal }) {
      const matching = matchClawHubSkillPacks([...available.values()], input.query);
      const offset = Number(input.continuation ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > matching.length) throw new Error("clawhub_cursor_invalid");
      const items = [];
      let incomplete = scope.catalogIncomplete === true;
      let checked = offset;
      // Bound upstream trust rechecks even if many matches lost authorization.
      for (const skill of matching.slice(offset, offset + input.maximumResults * 2)) {
        if (items.length === input.maximumResults) break;
        checked++;
        if (!isFixed(skill)) {
          items.push(descriptor(skill));
          continue;
        }
        try {
          if (await readExact(skill, input.signal)) items.push({ ...descriptor(skill), contentDigest: skill.contentDigest });
        } catch (error) {
          if (input.signal.aborted) throw error;
          incomplete = true;
        }
      }
      return {
        items, status: incomplete || checked < matching.length ? "partial" as const : "complete" as const,
        ...(checked < matching.length ? { continuation: String(checked) } : {}),
      };
    },

    async load(input: { id: string; version?: string; signal: AbortSignal }) {
      const skill = available.get(input.id);
      if (!skill || input.version !== undefined && input.version !== (skill.version ?? "1")) throw new Error("clawhub_release_unavailable");
      if (!isFixed(skill)) return undefined;
      const release = await readExact(skill, input.signal);
      if (!release) throw new Error("clawhub_release_unavailable");
      return {
        descriptor: descriptor(skill),
        contentDigest: release.contentDigest,
        instructions: release.instructions,
        resources: release.textResources.map(resource => ({
          id: clawHubSkillResourceId(resource.path), name: resource.path, sizeBytes: resource.size,
        })),
      };
    },

    async readResource(input: SkillIdentity & { resourceId: string; signal: AbortSignal }) {
      const release = await readForIdentity(input, input.signal);
      const resource = release?.textResources.find(item => clawHubSkillResourceId(item.path) === input.resourceId);
      if (!resource) throw new Error("clawhub_resource_unavailable");
      return { text: resource.text };
    },

    async authorize(input: SkillIdentity & { signal: AbortSignal }) {
      return !!await readForIdentity(input, input.signal);
    },
  };
}
