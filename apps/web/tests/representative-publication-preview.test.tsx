import { describe, expect, it } from "vitest";
import { publishedPreviewRequest } from "../app/dashboard/representative-publication-preview";

function answered(index: number, basis: string, snapshotId = "S1", version = 5) {
  return {
    question: "  Q" + index + "  ",
    answer: "  A" + index + "  ",
    receipt: { version, snapshotId, basis, historyProof: "proof" + index },
  };
}
const local = { question: "模拟交接", answer: "仅演示" };

describe("C018 published preview history", () => {
  it("does not send another version's proof or a local demonstration as history", () => {
    expect(publishedPreviewRequest(5, [answered(0, "old", "S1", 4), local]))
      .toEqual({ source: { type: "published", version: 5 }, history: [] });
  });

  it("sends only the latest continuous basis even when a prior revision is restored", () => {
    const request = publishedPreviewRequest(5, [
      answered(1, "first"), answered(2, "second", "S2"), answered(3, "first"), local,
      answered(4, "first"), local,
    ]);
    expect(request).toEqual({
      source: { type: "published", version: 5, basis: "first", historyProof: "proof4" },
      history: [
        { owner: true, text: "Q3" }, { owner: false, text: "A3" },
        { owner: true, text: "Q4" }, { owner: false, text: "A4" },
      ],
    });
  });

  it("resets on a new basis for the same snapshot and clips the last five pairs after trimming", () => {
    const turns = [answered(0, "before"), answered(1, "after")];
    expect(publishedPreviewRequest(5, turns).history).toHaveLength(2);
    const long = "  " + "中".repeat(1510);
    const result = publishedPreviewRequest(5, [
      ...Array.from({ length: 6 }, (_, i) => answered(i, "current")),
      { ...answered(6, "current"), question: long, answer: long },
    ]);
    expect(result.source).toMatchObject({ historyProof: "proof6" });
    expect(result.history).toHaveLength(10);
    expect(result.history[0]?.text).toBe("Q2");
    expect(result.history.slice(-2).map(item => item.text)).toEqual(["中".repeat(1500), "中".repeat(1500)]);
  });
});
