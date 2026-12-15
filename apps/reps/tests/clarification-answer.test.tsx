import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { clarificationAnswer, PreparationEditor, type Preparation } from "@delegate/web-ui/service-request-controls";
const preparation: Preparation = { id: "question", revision: 1, status: "clarifying", mode: "initial", parentId: null, expiresAt: "2099-01-01T00:00:00Z", payload: { items: [], question: "期望的会议时间？", choices: [{ id: "morning", label: "上午", requiresText: true, inputPlaceholder: "请补充具体日期和时间" }, { id: "flexible", label: "时间灵活" }] } };
describe("clarification selection and supplemental text", () => {
  it("keeps choices as selection buttons and requires a separate submit action", () => {
    const html = renderToStaticMarkup(<PreparationEditor preparation={preparation} busy={false} perform={async () => undefined} />);
    expect(html).toContain('type="button" class="sr-choice"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain("选择选项不会自动发送");
    expect(html).toContain("提交补充信息");
  });
  it("does not produce a submission until required details are supplied", () => {
    expect(clarificationAnswer(preparation, "morning", "")).toBeNull();
    expect(clarificationAnswer(preparation, "morning", "12月1日10点")).toEqual({ operation: "clarify", id: "question", revision: 1, selectedOptionId: "morning", text: "12月1日10点" });
  });
  it("supports legacy complete choices and free text but rejects unknown choices", () => {
    expect(clarificationAnswer(preparation, "flexible", "")).toMatchObject({ selectedOptionId: "flexible" });
    expect(clarificationAnswer(preparation, "", "12月1日10点")).toMatchObject({ text: "12月1日10点" });
    expect(clarificationAnswer(preparation, "forged", "答案")).toBeNull();
  });
});

import { requestOperationKey, acknowledgeOperationKeys } from "@delegate/web-ui/service-request-controls";
it("retains the same key for network retries and changes it after the user cancels a preview", () => {
  const cache = new Map<string, string>();
  const body = { operation: "preview", parentId: "parent", text: "是商品a吗？" };
  expect(requestOperationKey(cache, body, () => "first")).toBe("first");
  acknowledgeOperationKeys(cache, body);
  expect(requestOperationKey(cache, body, () => "retry")).toBe("first");
  acknowledgeOperationKeys(cache, { operation: "cancel", id: "draft", revision: 1 });
  expect(requestOperationKey(cache, body, () => "second")).toBe("second");
});
