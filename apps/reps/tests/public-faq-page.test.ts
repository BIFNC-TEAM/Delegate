import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ getRuntime: vi.fn() }));
vi.mock("@delegate/web-data", () => ({ getPublicRepresentativeRuntime: mocks.getRuntime }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/navigation", () => ({ notFound: () => { throw new Error("not_found"); } }));
import FaqPage from "../app/reps/[slug]/faq/page";

const props = { params: Promise.resolve({ slug: "demo" }), searchParams: Promise.resolve({ lang: "zh" }) };

describe("public FAQ page", () => {
  beforeEach(() => vi.resetAllMocks());

  it("shows the published FAQ to an anonymous visitor and rechecks publication on each visit", async () => {
    mocks.getRuntime.mockResolvedValueOnce({
      status: "available", setup: { name: "代表", knowledgePack: { faq: [{ title: "草稿" }] } },
      publishedFaq: [{ question: "已发布问题", answer: "<script>已发布答案</script>" }],
    }).mockResolvedValueOnce({ status: "paused" });

    const html = renderToStaticMarkup(await FaqPage(props));
    expect(html).toContain('<details class="representative-profile-faq"><summary>已发布问题</summary><p>');
    expect(html).toContain("&lt;script&gt;已发布答案");
    expect(html).not.toContain("草稿");
    expect(renderToStaticMarkup(await FaqPage(props))).not.toContain("已发布答案");
    expect(mocks.getRuntime).toHaveBeenNthCalledWith(2, "demo", { includePublishedFaq: true });
  });

  it("shows an empty state for an available representative without published entries", async () => {
    mocks.getRuntime.mockResolvedValue({ status: "available", setup: { name: "代表" }, publishedFaq: [] });
    expect(renderToStaticMarkup(await FaqPage(props))).toContain("暂未发布常见问题");
  });

  it.each(["private", "unpublished", "not_found", "web_disabled"])("rejects a %s representative", async status => {
    mocks.getRuntime.mockResolvedValue({ status });
    await expect(FaqPage(props)).rejects.toThrow("not_found");
  });
});
