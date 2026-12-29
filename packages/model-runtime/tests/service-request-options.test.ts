import { expect, it, vi } from "vitest";
import { generateServiceRequestOptions } from "../src/service-request-options";

const call = vi.hoisted(() => vi.fn());
vi.mock("../src/config", () => ({
  resolveModelRuntimeEnv: () => ({ state: "ready" }),
  resolveProviderAttemptOrder: () => ["bailian"],
}));
vi.mock("../src/faq/provider", () => ({ callProvider: call }));

const question = "会议选线上还是线下？";
const other = { id: "other", label: "其他" };

it.each([
  '{"options":["线上","线下"]}',
  '["线上","线下"]',
  '[" 线上 ","线下","线上","其他","拒绝"]',
])("keeps the follow-up choices and leaves the reject action to the host: %s", async replyText => {
  call.mockResolvedValueOnce({ replyText, completion: { status: "complete" } });
  expect(await generateServiceRequestOptions(question)).toEqual([
    { id: "choice_1", label: "线上" },
    { id: "choice_2", label: "线下" },
    other,
  ]);
});

it.each([
  '["线上",{"label":"线下","action":"complete"}]',
  '{"options":["线上"],"action":"reject"}',
  '["1","2","3","4","5","6"]',
  '[""]',
  'invalid',
])("keeps free text available for invalid model responses: %s", async replyText => {
  call.mockResolvedValueOnce({ replyText, completion: { status: "complete" } });
  expect(await generateServiceRequestOptions(question)).toEqual([other]);
});

it("does not display a truncated choice list", async () => {
  call.mockResolvedValueOnce({ replyText: '["线上"]', completion: { status: "incomplete" } });
  expect(await generateServiceRequestOptions(question)).toEqual([other]);
});
