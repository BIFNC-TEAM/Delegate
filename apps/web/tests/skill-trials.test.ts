import { describe, expect, it } from "vitest";
import { hasCompleteDelivery, requiredForSample } from "../app/api/dashboard/skills/trials/delivery";
describe("skill trial receipts", () => {
  it("rejects missing, mixed or final-only evidence", () => {
    const a = { startByte: 0, endByte: 3, totalBytes: 6 };
    const b = { startByte: 3, endByte: 6, totalBytes: 6 };
    expect(hasCompleteDelivery([b],6)).toBe(false);
    expect(hasCompleteDelivery([a,{...b,startByte:4}],6)).toBe(false);
    expect(hasCompleteDelivery([a,{...b,totalBytes:9}],6)).toBe(false);
    expect(hasCompleteDelivery([b,a,a],6)).toBe(true);
  });
  it("requires applicable guides without credit for unrelated reads", () => {
    const index = { required: ["base"], scenes: { "when:周报": ["weekly"], "when:launch": ["news"], "guide": ["general"] } };
    expect(requiredForSample(index, "润色周报")).toEqual(["base", "weekly", "general"]);
    expect(requiredForSample(index, "Launch announcement")).toEqual(["base", "news", "general"]);
  });
});
