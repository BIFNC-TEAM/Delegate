import { loadGenerationInputAttachments } from "./conversation-platform";
import { extractPdfTextLocally } from "./knowledge-library";

const pageSize = 1800;
const pdfPageLimit = 30;

export function attachmentTextPage(text: string, offset: number) {
  if (!text.trim()) return { status: "no_text" };
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= text.length || /[\uDC00-\uDFFF]/u.test(text.charAt(offset))) {
    return { status: "invalid_offset" };
  }
  let end = Math.min(text.length, offset + pageSize);
  if (/[\uD800-\uDBFF]/u.test(text.charAt(end - 1))) end--;
  return { status: "ok", text: text.slice(offset, end), nextOffset: end < text.length ? end : null };
}

// Scope the cache to one model run. A second page must not fetch or parse the whole PDF again.
export function createGenerationAttachmentReader(runId: string) {
  let cached: { id: string; text: string; pdf: boolean } | undefined;
  return async (id: string, offset: number, signal: AbortSignal) => {
    signal.throwIfAborted();
    try {
      if (cached?.id !== id) {
        const [file] = await loadGenerationInputAttachments({ generationRunId: runId, exactAttachmentId: id });
        signal.throwIfAborted();
        if (!file || file.id !== id) return '{"status":"unavailable"}';
        const mime = file.mimeType.split(";")[0]!.toLowerCase();
        const pdf = mime === "application/pdf";
        if (!pdf && !["text/plain", "text/markdown", "text/csv", "application/json"].includes(mime)) {
          return '{"status":"unsupported_format"}';
        }
        const bytes = Buffer.from(file.base64, "base64");
        const text = pdf ? await extractPdfTextLocally(new Uint8Array(bytes), pdfPageLimit)
          : new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        signal.throwIfAborted();
        if (text.includes("\0")) return '{"status":"unsupported_format"}';
        cached = { id, text, pdf };
      }
      return JSON.stringify({
        ...attachmentTextPage(cached.text, offset),
        ...(cached.pdf ? { scope: `Text layer of first ${pdfPageLimit} pages only` } : {}),
      });
    } catch {
      signal.throwIfAborted();
      return '{"status":"unreadable"}';
    }
  };
}
