/** Keep this entry point free of SDK/server dependencies. The same guard protects
 * model output, persisted history and outbound channel delivery. Never attempt
 * to turn generated text into a native tool call. */
export const TOOL_PROTOCOL_FAILURE_TEXT = "本次未能生成有效回答，请重试。";

function normalize(text: string) {
  return text.normalize("NFKC").replace(/[\u200b-\u200d\ufeff]/gu, "")
    .replace(/&(?:lt|#60|#x3c);/gi, "<").replace(/&(?:vert|#124|#x7c);/gi, "|");
}

// Match protocol syntax, not an ordinary discussion of DSML or function calling.
// A complete answer may itself end mid-frame if the model hit its token limit.
const dsml = /<\s*(?:\/\s*)?\|{1,2}\s*(?:dsml|tool[ _▁]calls?[ _▁](?:begin|end)|tool[ _▁]sep)|\|{1,2}dsml\|{1,2}\s*(?:calls?|invoke|parameter)/iu;
const xmlFrame = /<\s*(?:\/\s*)?(?:(?:tool_calls?|function_calls?|tool_use)\b(?=\s+[\w-]+\s*=|\s*[=>]|$)|(?:invoke|parameter)\s+name\s*=)/iu;
const internalTools = [
  "read_authorized_knowledge", "retrieve_authorized_knowledge", "retrieve_recent_cited_knowledge",
  "discover_tools", "discover_skills", "load_skill", "read_skill_resource", "request_clarification",
  "search_current_web", "browse_in_sandbox", "execute_in_sandbox", "prepare_service_requests",
  "query_service_requests", "submit_service_requests", "request_service_handoff",
];
const toolName = "(?:" + internalTools.join("|") + "|mcp__[a-z0-9_-]+)";
const internalCall = new RegExp(String.raw`(?:["']name["']\s*:\s*["']${toolName}\b|\b${toolName}\s*\()`, "iu");
const jsonCall = /["']tool_calls?["']\s*:\s*(?:[\[{]|$)|["']type["']\s*:\s*["'](?:tool_use|tool_call|function_call)["']/iu;
const argumentField = /["'](?:arguments|parameters)["']\s*:/iu;

// JSON keys have no required order. A dynamic tool may be absent from the
// built-in list, and a truncated arguments-first frame can lack a name.
function serializedCall(value: string) {
  if (!argumentField.test(value)) return false;
  if (/["']name["']\s*:\s*["'][\w.-]+/iu.test(value)) return true;
  const start = value.search(/\{\s*["'](?:arguments|parameters)["']\s*:/iu);
  if (start < 0) return false;
  // An ordinary JSON example may sit inside prose or a code fence.
  // Only an unfinished outer object is an ambiguous protocol fragment.
  let depth = 0;
  let quote = "";
  for (let i = start; i < value.length; i++) {
    const ch = value[i]!;
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return false;
  }
  return true;
}
const candidateField = /\bcandidate_?id\b["']?\s*[:=]\s*(?:["']|[\w-]{8,}|[\w-]{0,7}$)/iu;
const truncatedDsml = /<\s*(?:\/\s*)?\|{1,2}\s*(?:d(?:s(?:m)?)?)?$/iu;

export function containsToolProtocol(text: string): boolean {
  const value = normalize(text);
  return dsml.test(value) || truncatedDsml.test(value) || xmlFrame.test(value) || jsonCall.test(value)
    || internalCall.test(value) || candidateField.test(value) || serializedCall(value);
}

/** Use only for unfinished, cumulative buffers. Do not emit a possible prefix. */
export function containsToolProtocolPrefix(text: string): boolean {
  if (containsToolProtocol(text)) return true;
  const tail = normalize(text.slice(-128)).toLowerCase().replace(/\s+/gu, "").replace(/['`]/gu, '"');
  const word = tail.match(/[a-z_]+$/u)?.[0];
  if (word && (internalTools.some(name => name.startsWith(word)) || "mcp__".startsWith(word))) return true;
  if (/mcp__[\w-]*$/u.test(tail)) return true;
  // An arguments-first frame can contain nested JSON long before its name.
  // Hold the cumulative preview. Final delivery checks the actual tool name.
  if (/\{\s*["'](?:arguments|parameters|name)["']\s*:/iu.test(text)) return true;
  // Only hold ambiguous suffixes until the next chunk disambiguates them.
  if (/candidate_?id"?:?"?[\w-]{0,7}$/u.test(tail) || /"tool_calls?"?:?$/u.test(tail)) return true;
  const start = tail.lastIndexOf("<");
  if (start >= 0) {
    const fragment = tail.slice(start).replace(/^<\//u, "<").replace(/▁/gu, "_");
    if (["<||dsml", "<|dsml", "<|tool_calls_begin", "<|tool_calls_end", "<|tool_call_begin", "<|tool_call_end",
      "<|tool_sep", "<tool_calls", "<function_calls", "<tool_use", "<invokename=", "<parametername="]
      .some(tag => tag.startsWith(fragment))) return true;
  }
  const jsonStart = tail.lastIndexOf("{");
  if (jsonStart < 0) return false;
  const fragment = tail.slice(jsonStart);
  return ['{"tool_calls":', '{"tool_call":', '{"candidateid":', '{"candidate_id":', '{"name":', '{"arguments":', '{"parameters":'].some(key => key.startsWith(fragment));
}

export function safePublicReply(text: string): string {
  return containsToolProtocol(text) ? TOOL_PROTOCOL_FAILURE_TEXT : text;
}
