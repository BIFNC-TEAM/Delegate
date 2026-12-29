import { listPublicWorkbenchRepresentatives } from "@delegate/web-data";
import { recommendServices } from "../recommendation";

export const runtime = "nodejs";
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

export async function POST(request: Request) {
  const h = request.headers;
  const origin = h.get("origin") ?? "";
  const fail = (status: number) => Response.json({error:true},{status});
  if (!["http://","https://"].some(s => origin === s + h.get("host")) ||
      (h.has("sec-fetch-site") && h.get("sec-fetch-site") !== "same-origin")) return fail(403);
  if (h.get("content-type")?.split(";")[0] !== "application/json" || Number(h.get("content-length")) > 5000)
    return fail(400);
  const input = await request.json().catch(() => null);
  const task = typeof input?.task === "string" && input.task.trim();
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
