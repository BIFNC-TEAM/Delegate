export type RequestViewer = "owner" | "visitor";
export type RequestPartyNames = { visitorName?: string; ownerName?: string };
function shortName(name: string | undefined, fallback: string) { return Array.from(name?.trim() || fallback).slice(0, 8).join(""); }
function transcript(text: string): string[] | null {
  const turns = text.trim().split(/\n\s*\n/u);
  if (turns.length < 3 || turns.length % 2 !== 1) return null;
  if (turns.every((turn, i) => turn.startsWith(`${i % 2 === 0 ? "Q" : "A"}: `))) return turns.map(turn => turn.slice(3));
  // Compatibility for the previous fixed-owner-view display accidentally saved
  // as a formal body. Roles follow the validated alternating transcript order.
  const labeled = turns.map(turn => /^([^\n]{1,40}?): ([\s\S]+)$/.exec(turn));
  const first = labeled[0]?.[1], second = labeled[1]?.[1];
  if (!first || second !== "我" || first === "我" || labeled.some((turn, i) => !turn || turn[1] !== (i % 2 === 0 ? first : second))) return null;
  return labeled.map(turn => turn![2]!);
}
export function requestConversationDisplay(text: string, viewer: RequestViewer, names: RequestPartyNames = {}) {
  const turns = transcript(text);
  if (!turns) return text;
  const labels = viewer === "owner" ? [shortName(names.visitorName, "访客"), "我"] : ["我", shortName(names.ownerName, "owner")];
  return turns.map((turn, i) => `${labels[i % 2]}: ${turn}`).join("\n\n");
}
/** Convert edited display labels back to stable Q/A before saving a draft. */
export function requestConversationCanonical(text: string, viewer: RequestViewer, names: RequestPartyNames = {}) {
  const turns = text.trim().split(/\n\s*\n/u);
  const labels = viewer === "owner" ? [shortName(names.visitorName, "访客"), "我"] : ["我", shortName(names.ownerName, "owner")];
  if (turns.length < 3 || turns.length % 2 !== 1 || turns.some((turn, i) => !turn.startsWith(`${labels[i % 2]}: `))) return text;
  return turns.map((turn, i) => `${i % 2 === 0 ? "Q" : "A"}: ${turn.slice(labels[i % 2]!.length + 2)}`).join("\n\n");
}
