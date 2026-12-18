type Range = { startByte: number; endByte: number; totalBytes: number };
/** A final page alone cannot establish delivery of preceding UTF-8 bytes. */
export function hasCompleteDelivery(ranges: Range[], expectedBytes: number) {
  let end = 0;
  for (const page of [...ranges].sort((a, b) => a.startByte - b.startByte)) {
    if (page.startByte > end || page.startByte < 0 || page.endByte <= page.startByte ||
        page.totalBytes !== expectedBytes || page.endByte > expectedBytes) return false;
    end = Math.max(end, page.endByte);
  }
  return expectedBytes > 0 && end === expectedBytes;
}

export function requiredForSample(index: {required: string[]; scenes: Record<string, string[]>}, text: string) {
  const query = text.normalize("NFKC").toLowerCase();
  const relevant = Object.entries(index.scenes).flatMap(([key, paths]) => {
    if (!key.startsWith("when:")) return paths;
    const scene = key.slice(5).normalize("NFKC").toLowerCase();
    return query.includes(scene) ? paths : [];
  });
  return [...new Set([...index.required, ...relevant])];
}
