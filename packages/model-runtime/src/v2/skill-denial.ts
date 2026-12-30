import { channel } from "node:diagnostics_channel";
import type { PiToolContext } from "../pi/types";

// No subscriber in the application. Only the isolated evaluation preload records these events.
export const skillDenials = channel("delegate.v2.skill-denial");
export const denialTools = ["discover_skills", "load_skill", "read_skill_resource", "context"] as const;
export const denialStages = ["lookup", "selection", "access", "tool", "tool_result", "model", "release", "review", "dispatch"] as const;
export const denialReasons = [
  "invalid_descriptor", "unknown_reference", "scope_mismatch", "invalid_continuation", "unexpected_fields", "not_loaded",
  "skill_mismatch", "version_mismatch", "identity_mismatch", "not_offered", "missing_release",
  "authorization_denied", "authorization_error", "context_denied", "missing_provenance", "missing_review",
] as const;

export function observeSkillDenial(
  context: Pick<PiToolContext, "runId" | "representativeId" | "representativeVersionId">,
  tool: string, stage: typeof denialStages[number], reason: typeof denialReasons[number],
) {
  if (!skillDenials.hasSubscribers || !denialTools.some(name => name === tool)) return;
  const { runId, representativeId, representativeVersionId } = context;
  skillDenials.publish({ runId, representativeId, representativeVersionId, tool, stage, reason });
}
