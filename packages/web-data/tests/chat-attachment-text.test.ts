import { describe, expect, it, vi } from "vitest";
import { attachmentTextPage, createGenerationAttachmentReader } from "../src/chat-attachment-text";

const mocks = vi.hoisted(() => ({ load: vi.fn(), pdf: vi.fn() }));
vi.mock("../src/conversation-platform", () => ({ loadGenerationInputAttachments: mocks.load }));
vi.mock("../src/knowledge-library", () => ({ extractPdfTextLocally: mocks.pdf }));

describe("current message attachment reader", () => {
  const signal = new AbortController().signal;
  const file = (mimeType: string, text: string) => ({ id: "a", mimeType, base64: Buffer.from(text).toString("base64") });

  it("uses the exact ID and pages without breaking Unicode or reading storage twice", async () => {
    const body = "青".repeat(1799) + "😀最后";
    mocks.load.mockResolvedValueOnce([file("text/plain", body)]);
    const read = createGenerationAttachmentReader("run");
    const first = JSON.parse(await read("a", 0, signal));
    const second = JSON.parse(await read("a", first.nextOffset, signal));
    expect(first.text + second.text).toBe(body);
    expect(second.text).toBe("😀最后");
    expect(second.nextOffset).toBeNull();
    expect(mocks.load).toHaveBeenCalledWith({ generationRunId: "run", exactAttachmentId: "a" });
    expect(mocks.load).toHaveBeenCalledTimes(1);
    expect(attachmentTextPage(body, 1800).status).toBe("invalid_offset");
  });

  it("does not reuse data across runs or reveal private storage errors", async () => {
    mocks.load.mockResolvedValueOnce([file("text/plain", "private")]).mockRejectedValueOnce(new Error("secret"));
    expect(await createGenerationAttachmentReader("one")("a", 0, signal)).toContain("private");
    expect(JSON.parse(await createGenerationAttachmentReader("two")("a", 0, signal))).toEqual({ status: "unreadable" });
  });

  it("distinguishes empty, unsupported and missing files and respects cancellation", async () => {
    const read = createGenerationAttachmentReader("run");
    mocks.load.mockResolvedValueOnce([file("application/pdf", "pdf")])
      .mockResolvedValueOnce([file("image/png", "pixels")]).mockResolvedValueOnce([]);
    mocks.pdf.mockResolvedValueOnce("  ");
    expect(await read("a", 0, signal)).toContain("no_text");
    expect(mocks.pdf).toHaveBeenCalledWith(expect.any(Uint8Array), 30);
    expect(await createGenerationAttachmentReader("two")("a", 0, signal)).toContain("unsupported_format");
    expect(await read("b", 0, signal)).toContain("unavailable");
    await expect(read("a", 0, AbortSignal.abort())).rejects.toThrow();
  });
});
