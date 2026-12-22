import { describe, expect, it } from "vitest";
import { knowledgeTextLimitMessage, requiresKnowledgeSourceChange } from "@delegate/domain/knowledge-limits";
import { processingErrorText } from "../app/dashboard/knowledge-processing-error";

describe("knowledge processing error guidance", () => {
  it.each([
    "OpenViking is disabled; knowledge cannot be marked ready without a vector index.",
    "OpenViking embedding credentials are not configured.",
  ])("explains indexing preconditions for %s", (error) => {
    expect(processingErrorText(error)).toContain("联系管理员");
    expect(processingErrorText(error, false)).toContain("Contact your administrator");
    expect(requiresKnowledgeSourceChange(processingErrorText(error))).toBe(false);
  });

  it("keeps terminal size errors and their recovery instructions", () => {
    const message = knowledgeTextLimitMessage(2_000_001);
    expect(processingErrorText(message)).toBe(message);
    expect(requiresKnowledgeSourceChange(processingErrorText(message))).toBe(true);
  });
});
