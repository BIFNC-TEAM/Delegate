import { listPublicWorkbenchRepresentatives } from "@delegate/web-data";
import { recommendServices } from "../recommendation";

export const runtime = "nodejs";
const MAX_BODY_BYTES = 5_000;
const windows = new Map<string, {until: number; hits: number}>();
let active = 0;

function allow(key: string) {
  const now = Date.now();
  for (const [id, w] of windows) if (w.until <= now) windows.delete(id);
  if (active >= 4 || windows.size >= 4096) return false;
  const w = windows.get(key) ?? {until: now + 60_000, hits: 0};
  windows.set(key, w);
  return ++w.hits <= 10;
}

async function readTask(request: Request): Promise<string | null> {
  if (!request.body) return null;
  if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES) {
    void request.body.cancel().catch(() => {});
    return null;
  }
  const reader = request.body.getReader();
  const bytes = new Uint8Array(MAX_BODY_BYTES);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > MAX_BODY_BYTES) {
        void reader.cancel().catch(() => {});
        return null;
      }
      bytes.set(value, size);
      size += value.byteLength;
    }
    const input: unknown = JSON.parse(new TextDecoder().decode(bytes.subarray(0, size)));
    if (!input || typeof input !== "object" || !("task" in input)) return null;
    return typeof input.task === "string" ? input.task.trim() : null;
  } finally {
    reader.releaseLock();
  }
}

export async function POST(request: Request) {
  const h = request.headers;
  const origin = h.get("origin") ?? "";
  const fail = (status: number) => Response.json({error:true},{status});
  if (!["http://","https://"].some(s => origin === s + h.get("host")) ||
      (h.has("sec-fetch-site") && h.get("sec-fetch-site") !== "same-origin")) return fail(403);
  if (h.get("content-type")?.split(";")[0] !== "application/json") return fail(400);
  const task = await readTask(request).catch(() => null);
  if (!task || task.length > 600) return fail(400);
  if (!allow(h.get("x-forwarded-for")?.split(",").at(-1)?.trim() || "local")) return fail(429);
  active++;
  try {
    const cards = await listPublicWorkbenchRepresentatives();
    const matches = await recommendServices(cards, task, origin, undefined, request.signal);
    // Publication and pricing may have changed while the model was working.
    const live = new Map((await listPublicWorkbenchRepresentatives()).map(c => [c.slug, c]));
    const results = matches.filter(m => JSON.stringify(live.get(m.card.slug)) === JSON.stringify(m.card));
    return Response.json({ results }, {headers: {"Cache-Control": "private, no-store"}});
  } catch {
    return fail(503);
  } finally {
    active--;
  }
}
