export function resolvePublicChatClientAddress(request: Request) {
  const configuredHeader = process.env.PUBLIC_CHAT_CLIENT_IP_HEADER
    ?.trim()
    .toLowerCase();
  const candidates = configuredHeader
    ? [configuredHeader]
    : ["cf-connecting-ip", "x-real-ip"];
  for (const header of candidates) {
    const raw = request.headers.get(header)?.split(",", 1)[0]?.trim();
    if (raw && raw.length <= 128 && /^[0-9a-f:.]+$/i.test(raw)) return raw;
  }
  // Fail closed to one shared bucket when the deployment has not configured a
  // trusted proxy header. Never trust arbitrary X-Forwarded-For by default.
  return "unresolved";
}
