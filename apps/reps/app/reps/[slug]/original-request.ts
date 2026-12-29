/** A malformed citation must never silently become a current-publication request. */
export function parseOriginalRequest(params: URLSearchParams) {
  const fields = ["versionId", "messageId", "rangeId", "ordinal"];
  for (const [key, value] of params) {
    if (!fields.includes(key) || params.getAll(key).length !== 1 ||
        !value || value.trim() !== value || value.length > 191) return null;
  }
  const versionId = params.get("versionId");
  if (!versionId) return null;
  if (params.size === 1) return { versionId, citation: null };

  const messageId = params.get("messageId");
  const rangeId = params.get("rangeId");
  const ordinal = params.get("ordinal");
  if (!messageId || !rangeId || !ordinal || !/^[1-9][0-9]*$/.test(ordinal) || !Number.isSafeInteger(Number(ordinal))) return null;
  return { versionId, citation: { messageId, rangeId, ordinal: Number(ordinal) } };
}
