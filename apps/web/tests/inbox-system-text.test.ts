import { expect, it } from "vitest";
import { inboxSystemText } from "../app/dashboard/inbox-system-text";

it.each([
  ["Human operator Alice Li joined the conversation.", "真人接待 Alice Li 已加入会话。"],
  ["The human operator returned this conversation to the digital representative.", "真人已结束接待，对外代理将继续回复。"],
  ["The audience canceled the human handoff request. The digital representative may continue.", "访客已取消人工接管请求，对外代理将继续回复。"],
  ["The audience ended human service. The digital representative may continue.", "访客已结束人工接待，对外代理将继续回复。"],
  ["Other system event", "Other system event"],
])("displays the operator perspective for %s", (source, expected) => {
  expect(inboxSystemText(source, "zh")).toBe(expected);
  expect(inboxSystemText(source, "en")).toBe(source);
});

it("预览取消接管和结束接待时使用访客视角", () => {
  expect(inboxSystemText("The audience canceled the human handoff request. The digital representative may continue.", "zh", "visitor")).toBe("你已取消人工接管请求，对外代理将继续回复。");
  expect(inboxSystemText("The audience ended human service. The digital representative may continue.", "zh", "visitor")).toBe("你已结束人工接待，对外代理将继续回复。");
});
