import { afterEach, describe, expect, it, vi } from "vitest";
import { requestErrorsAfterRefresh, requestWorkflowErrorMessage } from "@delegate/web-ui/service-request-errors";
import { postRequestOperation } from "@delegate/web-ui/service-request-workbench";

afterEach(() => vi.unstubAllGlobals());

describe("visitor follow-up draft recovery", () => {
  it.each(["zh", "en"] as const)("only describes a controlled summary timeout as unsent (%s)", locale => {
    const message = (error: Error) => requestWorkflowErrorMessage(error, locale, "unknown");
    const timeout = message(new Error("request_summary_timeout"));
    expect(timeout).toMatch(locale === "zh" ? /补充草稿超时.*未发送.*核对.*重新生成/ : /timed out.*not sent.*review.*try again/i);
    expect(message(new Error("request_workflow_unavailable"))).toMatch(locale === "zh" ? /刷新查看申请状态/ : /Refresh to check the request status/);
    expect(message(new DOMException("private details", "TimeoutError"))).toBe("unknown");
  });

  it("keeps an operation error through failed reads and polling until an explicit refresh succeeds", () => {
    const failed = { operation: "Draft timed out", refresh: "" };
    const interrupted = requestErrorsAfterRefresh(failed, "manual", "History unavailable");
    expect(interrupted).toEqual({ operation: failed.operation, refresh: "History unavailable" });
    expect(requestErrorsAfterRefresh(interrupted, "background")).toEqual(failed);
    expect(requestErrorsAfterRefresh(failed, "manual")).toEqual({ operation: "", refresh: "" });
  });

  it("waits for a manual retry and reuses the original reply, parent and key for preview only", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ error: "request_summary_timeout" }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ status: "draft" }));
    vi.stubGlobal("fetch", fetch);
    const keys = new Map<string, string>();
    const reply = Object.freeze({ operation: "preview", parentId: "question", selectedOptionId: "other", text: "改为星期五晚场" });
    await expect(postRequestOperation("/workflow", reply, keys)).rejects.toThrow("request_summary_timeout");
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(postRequestOperation("/workflow", { ...reply }, keys)).resolves.toEqual({ status: "draft" });
    const posts = fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    expect(posts).toHaveLength(2);
    expect(posts[0]).toEqual({ ...reply, key: expect.any(String) });
    expect(posts[1]).toEqual(posts[0]);
  });

  it("does not replay a confirmation with an unknown outcome or claim it was not sent", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ error: "request_workflow_unavailable" }, { status: 503 }));
    vi.stubGlobal("fetch", fetch);
    const confirm = { operation: "confirm", id: "draft", revision: 3 };
    const result = await postRequestOperation("/workflow", confirm, new Map()).catch(error =>
      requestWorkflowErrorMessage(error, "zh", "unknown"));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result).toContain("刷新查看申请状态");
    expect(result).not.toContain("未发送");
  });
});
