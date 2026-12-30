import { expect, it } from "vitest";
import { featuredQuestions, visitorGuides } from "@delegate/domain/representative-knowledge-settings";

it("uses the creator's order and skips missing, blank or strictly duplicate FAQ titles", () => {
  const faq = ["申请售后", "申请售后？", "能维修吗", " 能维修吗 ", " ", "更多"].map(
    (title, id) => ({ id: String(id), title }),
  );
  expect(featuredQuestions(faq)).toEqual([]);
  expect(featuredQuestions(faq, ["4", "2", "3", "old", "1", "0", "5"]).map(q => q.id))
    .toEqual(["2", "1", "0"]);
});

it("offers three topic starters without repeating a featured question", () => {
  const faq = "产品需要维修，我该怎么申请？";
  expect(visitorGuides("维修和预约", [], true)[0]).toBe(faq);
  const guides = visitorGuides("维修和预约", [faq], true);
  expect(guides).toHaveLength(3);
  expect(guides).not.toContain(faq);
  expect(guides[0]).toContain("预约");
});
