import { beforeEach, describe, it, expect, vi } from "vitest";
const model = vi.hoisted(() => ({ streamFn: vi.fn() }));
vi.mock("../src/v2/provider", () => ({
  createV2ModelBindingFromEnv: () => ({
    ok: true,
    binding: { model: {}, streamFn: model.streamFn },
  }),
}));
import { runOwnerDialog } from "../src/owner-dialog";
const input = {
  question: "假设我是访客，你能做什么？",
  history: [{ owner: true, text: "以后请用短句" }],
  draft: {
    name: "产品顾问",
    ownerName: "林",
    intro: "介绍产品",
    tone: "简洁",
    identity: "",
    faq: [],
    boundaries: [],
  },
};
function respond(value: unknown, stopReason = "stop") {
  model.streamFn.mockResolvedValue({
    result: async () => ({
      stopReason,
      content: [
        {
          type: "text",
          text: typeof value === "string" ? value : JSON.stringify(value),
        },
      ],
    }),
  });
}
describe("owner dialog model", () => {
  beforeEach(() => vi.clearAllMocks());
  it("keeps version excerpts in the read-only trial and supplies no tools", async () => {
    const documents = [{ title: "维修政策", text: "归还期限为十二天" }];
    respond("十二天内。");
    expect(await runOwnerDialog({ ...input, question: "什么时候归还？" }, undefined, { documents }))
      .toEqual({ type: "reply", text: "十二天内。" });
    const context = model.streamFn.mock.calls[0]![1];
    expect(context.messages[0].content).toContain(documents[0]!.text);
    expect(context.systemPrompt).toContain("仅为试聊");
    expect(context.tools).toBeUndefined();
    await runOwnerDialog(input);
    expect(model.streamFn.mock.calls[1]![1].messages[0].content).not.toContain(documents[0]!.text);
  });
  it("places the current question after history and answers from the draft", async () => {
    respond("我能介绍产品。");
    expect(await runOwnerDialog(input)).toEqual({
      type: "reply",
      text: "我能介绍产品。",
    });
    const content = model.streamFn.mock.calls[0]![1].messages[0].content;
    expect(content).toContain(input.draft.intro);
    expect(content.endsWith(input.question)).toBe(true);
  });
  it("rejects a model-proposed edit during explicit visitor testing", async () => {
    respond({ type: "suggest", change: { kind: "tone", value: "简洁" } });
    await expect(runOwnerDialog(input)).rejects.toThrow();
  });
  it("accepts a supported draft suggestion and rejects an invented action", async () => {
    const edit = { ...input, question: "以后用短句" };
    const suggestion = {
      type: "suggest",
      change: { kind: "tone", value: "先说结论。" },
    };
    respond(suggestion);
    expect(await runOwnerDialog(edit)).toEqual(suggestion);
    respond({ type: "suggest", change: { kind: "publish" } });
    await expect(runOwnerDialog(edit)).rejects.toThrow();
  });
  it("validates name suggestions and rejects unverified receipts", async () => {
    const edit = { ...input, question: "请改名为青简课堂" };
    const proposal = { type: "suggest", change: { kind: "name", value: "青简课堂" } };
    respond(proposal);
    expect(await runOwnerDialog(edit)).toEqual(proposal);
    respond({ type: "reply", text: "当前草稿已经是这个设置。" });
    expect(await runOwnerDialog(edit)).toMatchObject({ text: expect.stringContaining("草稿未更改") });
    respond({ type: "reply", text: "已为您保存新名称。" });
    expect(await runOwnerDialog(edit)).toMatchObject({ text: expect.stringContaining("草稿未更改") });
    respond({ type: "suggest", change: { kind: "name", value: "字".repeat(61) } });
    await expect(runOwnerDialog(edit)).rejects.toThrow();
  });
  it("does not show a truncated response as a completed answer", async () => {
    respond({ type: "reply", text: "半句话" }, "length");
    await expect(runOwnerDialog(input)).rejects.toThrow();
  });
});
