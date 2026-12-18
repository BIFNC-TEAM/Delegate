import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("node:dns/promises", () => ({ lookup: vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]) }));
import { createKnowledgeAsset, archiveKnowledgeAsset, deleteKnowledgeAsset, processKnowledgeAsset, queueKnowledgeAssetProcessing } from "../src/knowledge-library";

describe("URL verification responses", () => {
  beforeEach(() => { vi.stubEnv("DATABASE_URL", ""); vi.stubEnv("OPENVIKING_ENABLED", "false"); });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  it.each([401, 403, 429])("explains how to recover HTTP %s using browser capture", async (status) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("verification", { status })));
    const asset = await createKnowledgeAsset(null, { kind: "url", title: "URL", sourceUrl: "https://example.com/article" });
    expect(asset).toMatchObject({ status: "failed", vectorBackend: null });
    expect(asset.processingError).toContain(`HTTP ${status}`);
    expect(asset.processingError).toContain("浏览器采集");
    await archiveKnowledgeAsset(null, asset.id, true); await deleteKnowledgeAsset(null, asset.id);
  });
  it.each(["百度安全验证", "Just a moment...", "Sign in"])("does not index a 200 response for %s", async (title) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(`<title>${title}</title><body>Please complete verification before accessing this site.</body>`)));
    const asset = await createKnowledgeAsset(null, { kind: "url", title: "URL", sourceUrl: "https://example.com/article" });
    expect(asset).toMatchObject({ status: "failed", vectorBackend: null, extractedText: null });
    expect(asset.processingError).toContain("浏览器采集");
    await archiveKnowledgeAsset(null, asset.id, true); await deleteKnowledgeAsset(null, asset.id);
  });
  it("follows a same-host redirect and preserves the submitted source", async () => {
    const fetchPage = vi.fn()
      .mockResolvedValueOnce(new Response("中间响应", { status: 301, headers: { location: "./article/" } }))
      .mockResolvedValueOnce(new Response("<main>这是可直接导入的最终公开网页正文，资产应保留提交时的来源地址。</main>"));
    vi.stubGlobal("fetch", fetchPage);
    const sourceUrl = "https://example.com/article";
    const asset = await createKnowledgeAsset(null, { kind: "url", title: "URL", sourceUrl });
    try {
      expect(asset).toMatchObject({ status: "ready", sourceUrl, extractedText: expect.stringContaining("最终公开网页正文") });
      expect(fetchPage.mock.calls.map(([url]) => String(url))).toEqual([sourceUrl, sourceUrl + "/"]);
    } finally {
      await archiveKnowledgeAsset(null, asset.id, true);
      await deleteKnowledgeAsset(null, asset.id);
    }
  });

  it("continues to process normal public pages", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("<title>论坛介绍</title><main>这是可以直接读取的公开论坛介绍正文，应该继续正常生成知识摘要和检索索引。</main>")));
    const asset = await createKnowledgeAsset(null, { kind: "url", title: "URL", sourceUrl: "https://example.com/article" });
    expect(asset.status).toBe("ready");
    expect(asset.extractedText).toContain("公开论坛介绍正文");
    await archiveKnowledgeAsset(null, asset.id, true); await deleteKnowledgeAsset(null, asset.id);
  });
});

describe("public URL redirect limits", () => {
  const origin = "https://example.com";
  const sourceUrl = origin + "/article";
  const finalPage = () => new Response("<main>这段来自最终公开网页的正文足够长，可以正常进入知识库处理流程。</main>");
  const redirect = (location: string, status = 302, body: BodyInit | null = "跳转响应") =>
    new Response(body, { status, headers: { location } });
  const lookupAll: (hostname: string, options: { all: true }) => Promise<LookupAddress[]> = lookup;
  const assets: string[] = [];
  const importUrl = async (url = sourceUrl) => {
    const asset = await createKnowledgeAsset(null, { kind: "url", title: "URL", sourceUrl: url });
    assets.push(asset.id);
    return asset;
  };

  beforeEach(() => {
    vi.stubEnv("DATABASE_URL", "");
    vi.stubEnv("OPENVIKING_ENABLED", "false");
    vi.mocked(lookupAll).mockClear();
  });

  afterEach(async () => {
    vi.useRealTimers();
    for (const id of assets.splice(0)) {
      await archiveKnowledgeAsset(null, id, true);
      await deleteKnowledgeAsset(null, id);
    }
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("accepts the third redirect and the standard HTTP upgrade", async () => {
    const fetchPage = vi.fn()
      .mockResolvedValueOnce(redirect(origin + "/step-one", 301))
      .mockResolvedValueOnce(redirect("/step-two", 307))
      .mockResolvedValueOnce(redirect("/final", 308))
      .mockImplementationOnce(finalPage);
    vi.stubGlobal("fetch", fetchPage);
    const asset = await importUrl("http://example.com:80/article");
    expect(asset).toMatchObject({ status: "ready", sourceUrl: "http://example.com:80/article" });
    expect(fetchPage.mock.calls.map(([url]) => String(url))).toEqual([
      "http://example.com/article", origin + "/step-one", origin + "/step-two", origin + "/final",
    ]);
    expect(lookup).toHaveBeenCalledTimes(4);
  });

  it.each([
    ["https://www.example.com/final", /其他主机/],
    ["https://example.net/final", /其他主机/],
    ["http://example.com/final", /协议或端口/],
    ["https://example.com:8443/final", /协议或端口/],
    ["https://[", /缺少有效目标/],
    ["", /缺少有效目标/],
    ["#fragment-only", /循环跳转/],
  ])("stops before requesting a disallowed or invalid target %s", async (location, error) => {
    const fetchPage = vi.fn().mockResolvedValueOnce(redirect(location));
    vi.stubGlobal("fetch", fetchPage);
    const asset = await importUrl();
    expect(asset).toMatchObject({ status: "failed", extractedText: null });
    expect(asset.processingError).toMatch(error);
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("stops before a fourth redirect and allows manual reprocessing of the original asset", async () => {
    const fetchPage = vi.fn()
      .mockResolvedValueOnce(redirect("/one")).mockResolvedValueOnce(redirect("/two"))
      .mockResolvedValueOnce(redirect("/three")).mockResolvedValueOnce(redirect("/four"))
      .mockImplementationOnce(finalPage);
    vi.stubGlobal("fetch", fetchPage);
    const failed = await importUrl();
    expect(failed).toMatchObject({ status: "failed", vectorBackend: null });
    expect(failed.processingError).toContain("超过 3 次");
    expect(fetchPage).toHaveBeenCalledTimes(4);
    expect(await queueKnowledgeAssetProcessing(null, failed.id)).toMatchObject({ queued: true });
    expect(await processKnowledgeAsset(null, failed.id)).toMatchObject({ id: failed.id, sourceUrl, status: "ready" });
  });

  it("revalidates a same-host target before sending the next request", async () => {
    vi.mocked(lookupAll).mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
      .mockResolvedValueOnce([{ address: "10.0.0.1", family: 4 }]);
    const fetchPage = vi.fn().mockResolvedValueOnce(redirect("/final"));
    vi.stubGlobal("fetch", fetchPage);
    const asset = await importUrl();
    expect(asset).toMatchObject({ status: "failed", extractedText: null, vectorBackend: null });
    expect(asset.processingError).toBe("不能导入解析到私有网络的地址。");
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["ECONNREFUSED", "服务器拒绝连接"],
    ["ERR_TLS_CERT_ALTNAME_INVALID", "HTTPS 证书校验失败"],
    ["UNRECOGNIZED", "无法读取网址，请检查地址或稍后重试。"],
  ])("reports safe network failure details for %s", async (code, expected) => {
    const cause = Object.assign(new Error("synthetic private diagnostic"), { code });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValueOnce(new TypeError("fetch failed", { cause })));
    const asset = await importUrl();
    expect(asset.processingError).toContain(expected);
    expect(asset.processingError).not.toContain("synthetic private diagnostic");
  });

  const connectionReset = () => new TypeError("fetch failed", {
    cause: Object.assign(new Error("synthetic connection reset"), { code: "ECONNRESET" }),
  });

  it("backs off for 2, 4 and 8 seconds before recovering the same public URL", async () => {
    vi.useFakeTimers();
    const startedAt = Date.now();
    const requestedAt: number[] = [];
    const fetchPage = vi.fn<typeof fetch>(async () => {
      requestedAt.push(Date.now() - startedAt);
      if (requestedAt.length < 4) throw connectionReset();
      return finalPage();
    });
    vi.stubGlobal("fetch", fetchPage);

    const url = "https://www.python.org/about/gettingstarted/";
    const pending = importUrl(url);
    await vi.advanceTimersByTimeAsync(14_000);

    expect(await pending).toMatchObject({
      sourceUrl: url, status: "ready", extractedText: expect.stringContaining("最终公开网页"),
    });
    expect(requestedAt).toEqual([0, 2_000, 6_000, 14_000]);
    expect(lookup).toHaveBeenCalledTimes(4);
    expect(fetchPage.mock.calls.map(([target]) => String(target))).toEqual([url, url, url, url]);
  });

  it("restarts the backoff on a validated redirect without restarting the original URL", async () => {
    vi.useFakeTimers();
    const startedAt = Date.now();
    const requestedAt: number[] = [];
    const fetchPage = vi.fn<typeof fetch>(async () => {
      requestedAt.push(Date.now() - startedAt);
      if (requestedAt.length === 1 || requestedAt.length === 3) throw connectionReset();
      return requestedAt.length === 2 ? redirect("/final") : finalPage();
    });
    vi.stubGlobal("fetch", fetchPage);

    const pending = importUrl();
    await vi.advanceTimersByTimeAsync(4_000);

    expect(await pending).toMatchObject({ sourceUrl, status: "ready" });
    expect(requestedAt).toEqual([0, 2_000, 2_000, 4_000]);
    expect(fetchPage.mock.calls.map(([target]) => String(target))).toEqual([sourceUrl, sourceUrl, origin + "/final", origin + "/final"]);
  });

  it("ends after three retries and leaves the original asset available for manual reprocessing", async () => {
    vi.useFakeTimers();
    const fetchPage = vi.fn<typeof fetch>().mockRejectedValue(connectionReset());
    vi.stubGlobal("fetch", fetchPage);
    const pending = importUrl();
    await vi.advanceTimersByTimeAsync(14_000);

    const failed = await pending;
    expect(failed).toMatchObject({ status: "failed", extractedText: null, vectorBackend: null });
    expect(failed.processingError).toContain("服务器中断了连接");
    expect(failed.processingError).toContain("重试");
    expect(fetchPage).toHaveBeenCalledTimes(4);
    fetchPage.mockResolvedValueOnce(finalPage());

    expect(await queueKnowledgeAssetProcessing(null, failed.id)).toMatchObject({ queued: true });
    expect(await processKnowledgeAsset(null, failed.id)).toMatchObject({ id: failed.id, sourceUrl, status: "ready" });
  });

  it("keeps a fresh 12-second timeout on the retry and preserves a timeout as such", async () => {
    vi.useFakeTimers();
    const fetchPage = vi.fn<typeof fetch>()
      .mockImplementationOnce(() => new Promise((_resolve, reject) => setTimeout(() => reject(connectionReset()), 11_000)))
      .mockImplementationOnce(() => new Promise(() => {}));
    vi.stubGlobal("fetch", fetchPage);

    const pending = importUrl();
    await vi.advanceTimersByTimeAsync(24_999);
    expect(fetchPage).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toMatchObject({ status: "failed", processingError: "读取网址超时，请稍后重试。" });
    expect(fetchPage).toHaveBeenCalledTimes(2);
  });

  it("does not retry a reset while consuming a response body", async () => {
    const body = new ReadableStream<Uint8Array>({ start: controller => controller.error(connectionReset()) });
    const fetchPage = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(body));
    vi.stubGlobal("fetch", fetchPage);

    expect(await importUrl()).toMatchObject({ status: "failed", extractedText: null });
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  it("reports the size limit and cancels an oversized declared body", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(body, {
      headers: { "content-length": String(150 * 1024 * 1024 + 1) },
    })));
    const asset = await importUrl();
    expect(asset).toMatchObject({
      status: "failed", extractedText: null, processingError: "网址内容超过 150 MB 限制。",
    });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("preserves verification handling at the final page", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(redirect("/verification"))
      .mockResolvedValueOnce(new Response("<title>Just a moment...</title>需要人工验证才能阅读页面，请在浏览器完成验证。")));
    expect(await importUrl()).toMatchObject({
      status: "failed", extractedText: null, processingError: expect.stringContaining("浏览器采集"),
    });
  });

  it("gives each hop its own 12-second deadline", async () => {
    vi.useFakeTimers();
    const pause = (page: Response) => new Promise<Response>(resolve => setTimeout(() => resolve(page), 8_000));
    const fetchPage = vi.fn().mockImplementationOnce(() => pause(redirect("/final")))
      .mockImplementationOnce(() => pause(finalPage()));
    vi.stubGlobal("fetch", fetchPage);
    const pending = importUrl();
    await vi.advanceTimersByTimeAsync(16_000);
    expect(await pending).toMatchObject({ status: "ready" });
  });

  it("does not fetch after a DNS result arrives past its deadline", async () => {
    vi.useFakeTimers();
    vi.mocked(lookupAll).mockImplementationOnce(() => new Promise(resolve =>
      setTimeout(() => resolve([{ address: "93.184.216.34", family: 4 }]), 16_000)));
    const fetchPage = vi.fn();
    vi.stubGlobal("fetch", fetchPage);
    const pending = importUrl();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(await pending).toMatchObject({ status: "failed", processingError: expect.stringContaining("超时") });
    await vi.advanceTimersByTimeAsync(4_000);
    expect(fetchPage).not.toHaveBeenCalled();
  });

  it("fails without storing a partial final response when the body stalls", async () => {
    vi.useFakeTimers();
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode("已经收到的部分正文仍然不能保存到知识库中。")); },
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(redirect("/final")).mockResolvedValueOnce(new Response(body)));
    const pending = importUrl();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(await pending).toMatchObject({
      status: "failed", extractedText: null, vectorBackend: null, processingError: expect.stringContaining("超时"),
    });
  });

  it("cancels the intermediate body within the current hop deadline", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const body = new ReadableStream<Uint8Array>({ cancel });
    const fetchPage = vi.fn().mockResolvedValueOnce(redirect("/final", 302, body));
    vi.stubGlobal("fetch", fetchPage);
    const pending = importUrl();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(await pending).toMatchObject({
      status: "failed", extractedText: null, processingError: expect.stringContaining("超时"),
    });
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });
});
