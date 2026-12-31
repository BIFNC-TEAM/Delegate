import { afterEach, expect, it, vi } from "vitest";
import { createVisitorRequestFetch } from "../app/reps/[slug]/visitor-request-fetch";

const workflow = "/reps/demo/request-workflow";
const markers = { "X-Delegate-Checkout-Scope": "account-a", "X-Delegate-Draft-Scope": "browser-a" };
const read = { method: "GET" };
const write = { method: "POST", headers: { "Content-Type": "application/json" } };
const snapshot = () => Response.json({ preparations: [], requests: { items: [] } }, { headers: markers });
afterEach(() => vi.unstubAllGlobals());

it("does not write before a full pair of workflow markers is available", async () => {
  const request = createVisitorRequestFetch();
  const network = vi.fn().mockResolvedValue(Response.json({}, { headers: { "X-Delegate-Draft-Scope": "browser-a" } }));
  vi.stubGlobal("fetch", network);
  await expect(request(workflow, read)).rejects.toThrow("request_workflow_unavailable");
  await expect(request(workflow, write)).rejects.toThrow("request_workflow_unavailable");
  expect(network).toHaveBeenCalledOnce();
});

it("binds history, pagination and submission to one visitor and rejects a late response after logout", async () => {
  const onChange = vi.fn();
  const request = createVisitorRequestFetch({ onChange });
  let resolveHistory!: (response: Response) => void;
  const network = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(snapshot())
    .mockImplementationOnce(() => new Promise<Response>(resolve => { resolveHistory = resolve; }))
    .mockResolvedValueOnce(snapshot())
    .mockResolvedValueOnce(new Response(null, { status: 401 }));
  vi.stubGlobal("fetch", network);
  await request(workflow, read);
  const history = request("/reps/demo/chat", read);
  await request(workflow + "?cursor=next", read);
  await expect(request(workflow, write)).rejects.toMatchObject({ status: 401 });
  resolveHistory(Response.json({ messages: ["private"] }));
  await expect(history).rejects.toMatchObject({ status: 403 });
  await expect(request(workflow, write)).rejects.toThrow("request_scope_changed");
  expect(network).toHaveBeenCalledTimes(4);
  for (const [, init] of network.mock.calls.slice(1)) {
    const headers = new Headers(init?.headers);
    for (const [name, value] of Object.entries(markers)) expect(headers.get(name)).toBe(value);
  }
  expect(onChange).toHaveBeenCalledExactlyOnceWith(401);
});

it("preserves a workflow conflict but invalidates the view on a chat scope change", async () => {
  const onChange = vi.fn();
  const request = createVisitorRequestFetch({ onChange });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(snapshot())
    .mockResolvedValue(new Response(null, { status: 409 })));
  await request(workflow, read);
  expect((await request(workflow, write)).status).toBe(409);
  expect(onChange).not.toHaveBeenCalled();
  await expect(request("/reps/demo/chat", read)).resolves.toMatchObject({ status: 409 });
  expect(onChange).not.toHaveBeenCalled();
});

it("does not reset a form for an ordinary chat write conflict", async () => {
  const onChange = vi.fn();
  const request = createVisitorRequestFetch({ onChange });
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(snapshot())
    .mockResolvedValueOnce(new Response(null, { status: 409 })));
  await request(workflow, read);
  await expect(request("/reps/demo/chat", write)).resolves.toMatchObject({ status: 409 });
  expect(onChange).not.toHaveBeenCalled();
});

it("invalidates only an explicit chat scope conflict", async () => {
  const onChange = vi.fn();
  const request = createVisitorRequestFetch({ onChange });
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(snapshot())
    .mockResolvedValueOnce(Response.json({ code: "chat_scope_changed" }, { status: 409 })));
  await request(workflow, read);
  await expect(request("/reps/demo/chat", read)).rejects.toMatchObject({ status: 403 });
  expect(onChange).toHaveBeenCalledExactlyOnceWith(403);
});

it("keeps a verified form available when a business rule rejects it", async () => {
  const onChange = vi.fn();
  const request = createVisitorRequestFetch({ onChange });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(snapshot())
    .mockResolvedValueOnce(Response.json({ error: "request_not_permitted" }, { status: 403 }))
    .mockResolvedValueOnce(snapshot()));
  await request(workflow, read);
  const denied = await request(workflow, write);
  expect(denied.status).toBe(403);
  expect(await denied.json()).toEqual({ error: "request_not_permitted" });
  expect((await request(workflow, read)).ok).toBe(true);
  expect(onChange).not.toHaveBeenCalled();
});
