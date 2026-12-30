import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RepresentativeOperationsSnapshot } from "@delegate/web-data";
import { createPublicationReader, currentPublicationError, needsPublicationRefresh } from "../app/dashboard/representative-publication-refresh";

function snapshot(status: NonNullable<RepresentativeOperationsSnapshot["publicIndex"]>["status"], processing = false, slug = "first") {
  return {
    representative: { id: "rep-" + slug, slug, displayName: "Delegate", roleSummary: "", lifecycleState: "published",
      publicMode: true, timeZone: "UTC", updatedAt: "" },
    readiness: Array.from({ length: 6 }, (_, i) => ({ id: String(i), label: "", detail: "", complete: i !== 1 || !processing })),
    knowledgeBlockers: processing ? [{ title: "Plan", reason: "processing", version: 1 }] : [],
    publicIndex: { status, expected: 5, projected: status === "ready" ? 5 : 4, missing: [] },
    versions: [], channels: [], metrics: { conversations: 0, knowledgeAssets: 1, enabledSkills: 0, openHandoffs: 0 },
  } satisfies RepresentativeOperationsSnapshot;
}

const read = vi.fn<typeof fetch>();
const commit = vi.fn<(next: RepresentativeOperationsSnapshot) => void>();
const failed = vi.fn<(failed: boolean) => void>();
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
let page: EventTarget & { hidden: boolean };

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  page = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal("document", page);
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("fetch", read);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("representative publication status", () => {
  it("limits fast checks to a short visible window before backing off", async () => {
    read.mockImplementation(async () => Response.json(snapshot("preparing")));
    const stop = createPublicationReader("first", commit, failed).watch();
    await advance(4_000);
    expect(read).toHaveBeenCalledTimes(8);
    await advance(60_000);
    expect(read.mock.calls.length).toBeLessThanOrEqual(22);
    stop();
  });

  it("retires only knowledge_not_ready when the latest read no longer reports blockers", () => {
    const waiting = { code: "knowledge_not_ready", message: "Not ready" };
    const realFailure = { code: "publication_invalid", message: waiting.message };
    expect(currentPublicationError(waiting, snapshot("ready", true))).toBe(waiting);
    expect(currentPublicationError(waiting, snapshot("ready"))).toBeNull();
    expect(currentPublicationError(realFailure, snapshot("ready"))).toBe(realFailure);
  });

  it("backs off after the first post-publication GET fails even when the old version was ready", async () => {
    const prior = snapshot("ready");
    expect(needsPublicationRefresh(prior)).toBe(false);
    read.mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json(snapshot("preparing")))
      .mockResolvedValueOnce(Response.json(snapshot("ready")));
    const reader = createPublicationReader("first", commit, failed);
    await reader.refresh();
    expect(failed).toHaveBeenLastCalledWith(true);
    expect(commit).not.toHaveBeenCalled();
    expect(needsPublicationRefresh(prior, true)).toBe(true);
    const stop = reader.watch();
    await advance(19_999);
    expect(read).toHaveBeenCalledOnce();
    await advance(1);
    expect(commit.mock.calls[0]?.[0].publicIndex?.status).toBe("preparing");
    expect(failed).toHaveBeenLastCalledWith(false);
    await advance(500);
    expect(commit.mock.calls[1]?.[0].publicIndex?.status).toBe("ready");
    await advance(60_000);
    expect(read.mock.calls.map(([, options]) => options?.method)).toEqual(["GET", "GET", "GET"]);
    stop();
  });

  it("schedules processing files or a preparing public index without a version", () => {
    expect(needsPublicationRefresh(null)).toBe(false);
    expect(needsPublicationRefresh(snapshot("empty", true))).toBe(true);
    expect(needsPublicationRefresh(snapshot("preparing"))).toBe(true);
    const demo = snapshot("preparing", true);
    demo.representative.id = "demo-preview";
    expect(needsPublicationRefresh(demo)).toBe(false);
    for (const status of ["ready", "empty", "failed", "unknown"] as const) {
      expect(needsPublicationRefresh(snapshot(status))).toBe(false);
    }
    const blocked: RepresentativeOperationsSnapshot = snapshot("empty");
    for (const reason of ["pending", "restricted", "failed", "archived", "rejected", "invalid"] as const) {
      blocked.knowledgeBlockers = [{ title: "File", reason, version: 1 }];
      expect(needsPublicationRefresh(blocked)).toBe(false);
    }
  });

  it("only follows known in-progress sync states on the active version", () => {
    const ready: RepresentativeOperationsSnapshot = snapshot("ready");
    const current = { id: "v4", versionNumber: 4, publishedAt: "", active: true };
    const previous = { id: "v3", versionNumber: 3, publishedAt: "", active: false, syncStatus: "running" };
    for (const syncStatus of ["queued", "running", "pending"]) {
      ready.versions = [previous, { ...current, syncStatus }];
      expect(needsPublicationRefresh(ready)).toBe(true);
    }
    ready.versions = [previous, current];
    expect(needsPublicationRefresh(ready)).toBe(false);
    for (const syncStatus of ["succeeded", "failed", "unknown"]) {
      ready.versions = [previous, { ...current, syncStatus }];
      expect(needsPublicationRefresh(ready)).toBe(false);
    }
    ready.representative.id = "demo-preview";
    ready.versions = [{ ...current, syncStatus: "running" }];
    expect(needsPublicationRefresh(ready)).toBe(false);
  });

  it.each(["succeeded", "failed"])("keeps the ready index visible until the sync is %s", async terminal => {
    for (const syncStatus of ["running", terminal]) {
      const ready: RepresentativeOperationsSnapshot = snapshot("ready");
      ready.publicIndex = { status: "ready", expected: 6, projected: 6, missing: [] };
      ready.versions = [{ id: "v4", versionNumber: 4, publishedAt: "", active: true, syncStatus }];
      read.mockResolvedValueOnce(Response.json(ready));
    }
    const stop = createPublicationReader("first", commit, failed).watch();
    await advance(500);
    expect(commit.mock.calls[0]?.[0].publicIndex).toMatchObject({ status: "ready", expected: 6, projected: 6 });
    expect(commit.mock.calls[0]?.[0].versions[0]?.syncStatus).toBe("running");
    page.hidden = true;
    page.dispatchEvent(new Event("visibilitychange"));
    await advance(60_000);
    expect(read).toHaveBeenCalledOnce();
    page.hidden = false;
    page.dispatchEvent(new Event("visibilitychange"));
    await advance(500);
    expect(commit.mock.calls[1]?.[0].versions[0]?.syncStatus).toBe(terminal);
    await advance(60_000);
    expect(read.mock.calls.map(([, options]) => options?.method)).toEqual(["GET", "GET"]);
    stop();
  });

  it("moves from 5/6 to 6/6, tracks index counts and stops after the terminal result", async () => {
    const initial = snapshot("empty", true);
    expect(initial.readiness.filter(x => x.complete)).toHaveLength(5);
    expect(needsPublicationRefresh(initial)).toBe(true);
    const updates = [snapshot("empty"), snapshot("preparing"), snapshot("ready")];
    read.mockResolvedValueOnce(Response.json(updates[0])).mockResolvedValueOnce(Response.json(updates[1]))
      .mockResolvedValueOnce(Response.json(updates[2]));
    const reader = createPublicationReader("first", commit, failed);
    const stop = reader.watch();
    await advance(499);
    expect(read).not.toHaveBeenCalled();
    await advance(1);
    expect(commit.mock.calls[0]?.[0].readiness.filter(x => x.complete)).toHaveLength(6);
    expect(read).toHaveBeenCalledWith("/api/dashboard/representatives/first/versions",
      expect.objectContaining({ method: "GET", cache: "no-store", signal: expect.any(AbortSignal) }));
    await advance(60_000);
    expect(read).toHaveBeenCalledTimes(1);
    stop();
    // The explicit publication response supplies the next preparing snapshot.
    const close = reader.watch();
    await advance(500);
    expect(commit.mock.calls[1]?.[0].publicIndex?.projected).toBe(4);
    await advance(500);
    expect(commit.mock.calls[2]?.[0].publicIndex?.projected).toBe(5);
    await advance(60_000);
    expect(read).toHaveBeenCalledTimes(3);
    close();
  });

  it("invalidates a late JSON body on pause, including when another representative resumes", async () => {
    let resolveBody!: (value: RepresentativeOperationsSnapshot) => void;
    const old = new Response();
    const json = vi.spyOn(old, "json").mockReturnValue(new Promise(resolve => { resolveBody = resolve; }));
    read.mockResolvedValueOnce(old).mockResolvedValueOnce(Response.json(snapshot("ready", false, "second")));
    const stopFirst = createPublicationReader("first", commit, failed).watch();
    await advance(500);
    expect(json).toHaveBeenCalledOnce();
    stopFirst();
    await advance(18_000);
    expect(read).toHaveBeenCalledOnce();
    const stopSecond = createPublicationReader("second", commit, failed).watch();
    await advance(500);
    expect(read.mock.calls[1]?.[0]).toBe("/api/dashboard/representatives/second/versions");
    resolveBody(snapshot("preparing"));
    await advance(30_000);
    expect(commit).toHaveBeenCalledOnce();
    expect(commit.mock.calls[0]?.[0].representative.slug).toBe("second");
    expect(read).toHaveBeenCalledTimes(2);
    stopSecond();
  });

  it("rejects mismatched snapshots, allows an immediate manual retry and stops on index failure", async () => {
    read.mockResolvedValueOnce(Response.json(snapshot("ready", false, "other")))
      .mockResolvedValueOnce(Response.json(snapshot("failed")));
    const reader = createPublicationReader("first", commit, failed);
    const stop = reader.watch();
    await advance(500);
    expect(commit).not.toHaveBeenCalled();
    expect(failed).toHaveBeenLastCalledWith(true);
    await reader.refresh();
    expect(commit.mock.calls[0]?.[0].publicIndex?.status).toBe("failed");
    await advance(60_000);
    expect(read).toHaveBeenCalledTimes(2);
    stop();
  });

  it("waits for completion, keeps the last snapshot on failure, then retries more slowly", async () => {
    let finish!: (value: Response) => void;
    read.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce(Response.json(snapshot("ready")));
    const stop = createPublicationReader("first", commit, failed).watch();
    await advance(24_000);
    expect(read).toHaveBeenCalledOnce();
    finish(new Response(null, { status: 503 }));
    await advance(12_000);
    expect(commit).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledOnce();
    expect(failed).toHaveBeenLastCalledWith(true);
    await advance(8_000);
    expect(commit).toHaveBeenCalledOnce();
    expect(failed).toHaveBeenLastCalledWith(false);
    stop();
  });

  it("discards hidden, superseded and unmounted reads even if fetch ignores abort", async () => {
    const finish: ((response: Response) => void)[] = [];
    read.mockImplementation(() => new Promise(resolve => finish.push(resolve)));
    page.hidden = true;
    const reader = createPublicationReader("first", commit, failed);
    const stop = reader.watch();
    await advance(20_000);
    expect(read).not.toHaveBeenCalled();
    page.hidden = false;
    page.dispatchEvent(new Event("visibilitychange"));
    await advance(500);
    page.hidden = true;
    page.dispatchEvent(new Event("visibilitychange"));
    expect(read.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    finish[0]!(Response.json(snapshot("ready")));
    await advance(20_000);
    expect(commit).not.toHaveBeenCalled();
    page.hidden = false;
    page.dispatchEvent(new Event("visibilitychange"));
    await advance(500);
    const manual = reader.refresh();
    expect(read.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    await advance(24_000);
    expect(read).toHaveBeenCalledTimes(3);
    finish[2]!(Response.json(snapshot("preparing")));
    await manual;
    finish[1]!(Response.json(snapshot("ready")));
    await advance(500);
    expect(commit).toHaveBeenCalledOnce();
    expect(commit.mock.calls[0]?.[0].publicIndex?.status).toBe("preparing");
    stop();
    expect(read.mock.calls[3]?.[1]?.signal?.aborted).toBe(true);
    finish[3]!(new Response(null, { status: 503 }));
    await advance(30_000);
    expect(read).toHaveBeenCalledTimes(4);
    expect(failed).not.toHaveBeenCalledWith(true);
  });
});
