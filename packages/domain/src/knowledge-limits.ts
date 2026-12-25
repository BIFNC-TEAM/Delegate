/** Shared knowledge ingestion limits; byte limits use MiB. */
export const KNOWLEDGE_FILE_BYTES = 150 * 1024 * 1024;
export const KNOWLEDGE_REQUEST_BYTES = 160 * 1024 * 1024;
export const KNOWLEDGE_TEXT_CHARACTERS = 2_000_000;
export const KNOWLEDGE_RESULT_BYTES = 16 * 1024 * 1024;
export const KNOWLEDGE_BATCH_BYTES = 150 * 1024 * 1024;

/** Explicit, local plaintext preparation. Never truncate or auto-upload. */
export function splitKnowledgeVolumes(text: string): string[] {
  if (!text.trim() || text.includes("\0")) throw new Error("请提供非空的纯文本。");
  const volumes: string[] = [];
  let offset = 0;
  while (text.length - offset > KNOWLEDGE_TEXT_CHARACTERS) {
    const remaining = text.length - offset;
    const target = offset + Math.ceil(remaining / Math.ceil(remaining / KNOWLEDGE_TEXT_CHARACTERS));
    // Prefer a nearby line or sentence end; balance a one-character overflow
    // across two usable files instead of creating a nearly empty fragment.
    const nearby = text.slice(target - 8_192, target);
    const line = nearby.lastIndexOf("\n");
    const stop = line >= 0 ? line : Math.max(nearby.lastIndexOf("。"), nearby.lastIndexOf(". "));
    let end = stop < 0 ? target : target - nearby.length + stop + 1;
    if (/[\uDC00-\uDFFF]/u.test(text[end]!) || (text[end - 1] === "\r" && text[end] === "\n")) end--;
    volumes.push(text.slice(offset, end));
    offset = end;
  }
  volumes.push(text.slice(offset));
  if (volumes.some(part => !part.trim())) throw new Error("存在仅包含空白的分卷，请先检查原始排版。");
  return volumes;
}

export function knowledgeTextLimitMessage(length: number): string {
  return `正文共 ${length.toLocaleString("en-US")} 字符，超过 2,000,000 字符上限。请拆分后重新导入。`;
}

/** Persisted failures currently carry human-readable text, including older imports.
 * Only source-size failures are terminal here; network/provider failures remain retryable.
 */
export function requiresKnowledgeSourceChange(message?: string | null): boolean {
  return Boolean(message && (
    /正文[^\n]*(?:超过|超出)[^\n]*字符/.test(message)
    || /文件不能超过\s*\d+\s*MB/i.test(message)
  ));
}
