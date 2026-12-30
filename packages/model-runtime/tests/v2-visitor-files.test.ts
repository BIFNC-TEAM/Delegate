import { describe, expect, it, vi } from "vitest";
import { createV2AttachmentReader, createV2ReplyFileTool } from "../src/v2/capabilities";

describe("visitor file tools", () => {
  const context = {
    traceId: "trace", runId: "run", sessionId: "session", timezone: "Asia/Shanghai", idempotencyKey: "key",
    attachments: [{ id: "current", fileName: "file.txt", mimeType: "text/plain", sizeBytes: 4 }],
  };
  const signal = new AbortController().signal;
  it("only accepts IDs bound to this input, never a path, name, or previous upload", async () => {
    const read = vi.fn().mockResolvedValue("text");
    const tool = createV2AttachmentReader(read);
    for (const attachmentId of ["file.txt", "previous", "/workspace/inputs/file.txt"]) {
      await expect(tool.execute("id", { attachmentId }, signal, context)).rejects.toThrow("permission_denied");
    }
    expect(read).not.toHaveBeenCalled();
    await expect(tool.execute("id", { attachmentId: "current" }, signal, context)).resolves.toEqual({ text: "text" });
    expect(read).toHaveBeenCalledWith("current", 0, signal);
  });

  it("cannot directly publish content or assign a storage location", async () => {
    const tool = createV2ReplyFileTool();
    expect(tool.parameters).toMatchObject({ properties: {}, additionalProperties: false });
    expect((await tool.execute("id", {}, signal, context)).artifacts).toBeUndefined();
  });
});
