const MAX_BODY_BYTES = 128 * 1024;

export async function readBody(request: Request): Promise<{ tooLarge: boolean; value?: unknown }> {
  if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES) return { tooLarge: true };
  if (!request.body) return { tooLarge: false };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        void reader.cancel().catch(() => {});
        return { tooLarge: true };
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    try { return { tooLarge: false, value: JSON.parse(new TextDecoder().decode(bytes)) }; }
    catch { return { tooLarge: false }; }
  } finally {
    reader.releaseLock();
  }
}

