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

export { requiredForSample } from "@delegate/registry";
