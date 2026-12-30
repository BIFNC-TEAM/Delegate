import { afterEach, expect, it, vi } from "vitest";
import { createAttachmentRetry } from "../app/reps/[slug]/public-chat-attachment-retry";

const file = (body: string, name = "notes.txt") => new File([body], name, { type: "text/plain" });
const input = {
  slug: "1234567", draftScope: "tab-audience", accountScope: "account",
  message: "private question", files: [file("ABC"), file("123", "reply.txt")],
};
const reserve = (args = input) => createAttachmentRetry()(args, crypto.randomUUID());

afterEach(() => vi.unstubAllGlobals());

it("C018 replays only one scoped, ordered attachment payload and discards only its own receipt", async () => {
  const saved = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => saved.get(key), setItem: (key: string, value: string) => saved.set(key, value),
    removeItem: (key: string) => saved.delete(key),
  });
  const first = await reserve();
  expect(JSON.stringify([...saved])).not.toMatch(/account|tab-audience|private question|notes.txt|ABC/);
  for (const change of [
    { slug: "7654321" }, { draftScope: "other" }, { accountScope: "other" }, { message: "$@skill private question" },
    { files: [...input.files].reverse() }, { files: [file("DEF"), input.files[1]!] },
    { files: [file("ABC", "new.txt"), input.files[1]!] },
  ]) expect((await reserve({ ...input, ...change })).id).not.toBe(first.id);
  const retry = await reserve();
  expect(retry.id).toBe(first.id);
  retry.acknowledge();
  const next = await reserve();
  expect(next.id).not.toBe(first.id);
  first.acknowledge();
  expect((await reserve()).id).toBe(next.id);
});

it.each(["unavailable", "insecure", "blocked"])("C018 retains the pending files in memory if storage is %s", async mode => {
  const send = createAttachmentRetry();
  const id = crypto.randomUUID();
  if (mode === "unavailable") vi.stubGlobal("sessionStorage", undefined);
  if (mode === "insecure") vi.stubGlobal("crypto", {});
  if (mode === "blocked") vi.stubGlobal("sessionStorage", { getItem: () => { throw Error("private tab"); } });
  const first = await send(input, id);
  expect((await send({ ...input, files: [...input.files] }, "new-id")).id).toBe(id);
  expect((await send({ ...input, files: [file("ABC"), file("123", "reply.txt")] }, "new-id")).id).toBe(id);
  first.acknowledge();
  expect((await send(input, "new-id")).id).toBe("new-id");
  expect((await send({ ...input, files: [file("DEF"), input.files[1]!] }, "different-file")).id).toBe("different-file");
});
