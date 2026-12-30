import { createHash } from "node:crypto";

import {
  clawHubContentDigest,
  type ClawHubContentIndex,
  type ClawHubTextResource,
} from "@delegate/registry";

function jsonRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function readContentIndex(value: unknown): ClawHubContentIndex | null {
  const index = jsonRecord(value);
  const scenes = jsonRecord(index?.scenes);
  const evidence = jsonRecord(index?.evidence);
  if (
    !isStringArray(index?.required)
    || !scenes
    || !Object.values(scenes).every(isStringArray)
    || !evidence
    || !Object.values(evidence).every((digest) => typeof digest === "string")
  ) {
    return null;
  }
  return {
    required: index.required,
    scenes: scenes as Record<string, string[]>,
    evidence: evidence as Record<string, string>,
  };
}

export function workspaceSkillInstructionsDigest(instructions: string): string {
  return createHash("sha256").update(instructions, "utf8").digest("hex");
}

export function verifyWorkspaceClawHubTextContent(release: {
  contentDigest: string | null;
  instructions: string | null;
  instructionsSha256: string | null;
  textResources: unknown;
  contentIndex: unknown;
}): {
  contentDigest: string;
  instructions: string;
  textResources: ClawHubTextResource[];
  contentIndex: ClawHubContentIndex;
} | null {
  const { contentDigest, instructions, instructionsSha256 } = release;
  if (
    !contentDigest || !instructions
    || workspaceSkillInstructionsDigest(instructions) !== instructionsSha256
    || !Array.isArray(release.textResources)
  ) {
    return null;
  }
  const textResources: ClawHubTextResource[] = [];
  const paths = new Set<string>();
  for (const value of release.textResources) {
    const resource = jsonRecord(value);
    if (
      typeof resource?.path !== "string"
      || typeof resource.sha256 !== "string"
      || typeof resource.text !== "string"
      || typeof resource.size !== "number"
      || Buffer.byteLength(resource.text, "utf8") !== resource.size
      || workspaceSkillInstructionsDigest(resource.text) !== resource.sha256
      || paths.has(resource.path)
    ) {
      return null;
    }
    textResources.push({
      path: resource.path,
      sha256: resource.sha256,
      size: resource.size,
      text: resource.text,
    });
    paths.add(resource.path);
  }
  const contentIndex = readContentIndex(release.contentIndex);
  if (!contentIndex) return null;
  const requiredPaths = [
    ...contentIndex.required,
    ...Object.values(contentIndex.scenes).flat(),
  ];
  if (requiredPaths.some((path) => !paths.has(path))) return null;
  const content = { instructions, textResources, contentIndex };
  return clawHubContentDigest(content) === contentDigest
    ? { ...content, contentDigest }
    : null;
}

export function workspaceSkillApprovalDigest(
  provenanceDigest: string,
  contentDigest: string | null,
): string {
  if (!contentDigest) return provenanceDigest;
  const digest = createHash("sha256")
    .update(JSON.stringify({ schema: 1, provenanceDigest, contentDigest }))
    .digest("hex");
  return `sha256:${digest}`;
}
