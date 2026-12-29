import { beforeEach, expect, it, vi } from "vitest";
import { POST } from "../app/api/dashboard/faq-import/route";

const mocks = vi.hoisted(() => ({ session: vi.fn(), word: vi.fn(), pdf: vi.fn() }));
vi.mock("../app/api/dashboard/auth", () => ({
  requireDashboardApiOwnerSession: mocks.session, dashboardAuthErrorResponse: () => null,
}));
vi.mock("@delegate/web-data", () => ({
  KnowledgeLibraryError: class extends Error {
    constructor(message: string, public statusCode: number) { super(message); }
  },
  extractPdfTextLocally: mocks.pdf, extractDocxTextLocally: mocks.word,
}));

function request(filename: string) {
  const body = new FormData();
  body.set("file", new Blob(["sample"]), filename);
  return new Request("http://localhost/api/dashboard/faq-import", { method: "POST", body });
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.session.mockResolvedValue({ ownerId: "owner" });
});
it("checks the owner before reading a document", async () => {
  mocks.session.mockResolvedValue(null);
  const input = request("sample.docx");
  expect((await POST(input)).status).toBe(401);
  expect(input.bodyUsed).toBe(false);
});
it("extracts original pairs from a temporary Word upload", async () => {
  mocks.word.mockResolvedValue("问题：收费吗？\n答：不收费。");
  const response = await POST(request("业务问答.DOCX"));
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(await response.json()).toEqual({ pairs: [{ title: "收费吗？", summary: "不收费。" }] });
  expect(mocks.pdf).not.toHaveBeenCalled();
});
it("rejects oversized bodies before extraction", async () => {
  const input = request("test.pdf");
  input.headers.set("content-length", String(161 * 1024 * 1024));
  expect((await POST(input)).status).toBe(413);
  expect(mocks.pdf).not.toHaveBeenCalled();
});
it("identifies scans and keeps parser exceptions private", async () => {
  mocks.pdf.mockResolvedValueOnce("  ").mockRejectedValueOnce(new Error("internal path"));
  const scan = await POST(request("scan.pdf"));
  expect(scan.status).toBe(422);
  expect(await scan.text()).toContain("扫描件");
  const damaged = await POST(request("damaged.pdf"));
  expect(damaged.status).toBe(422);
  expect(await damaged.text()).not.toContain("internal path");
});
