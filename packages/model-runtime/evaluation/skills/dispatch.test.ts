import { describe, expect, it, vi } from "vitest";
import { BODY_ONLY_DIGEST, FIXTURE_DIGEST } from "./fixture";
import { initialReport, type Report, type ResultRow } from "./harness";
import { DispatchLog, inventory } from "./dispatch";
import { observeChat } from "./product";

const batch = () => initialReport("live", "qwen3.8-max", FIXTURE_DIGEST, BODY_ONLY_DIGEST);
const scope = { comparisonFingerprint: "a".repeat(64), publishedVersionId: "version1", slug: "qa-c014-skills-b" };
const item = { caseId: "chinese-17", arm: "B" } as const;
const signal = new AbortController().signal;
const runId = "cmxws0l8002xe1quiaxwf93ns";

describe("local dispatch evidence", () => {
  it.each(["lost", "no-id", "stream", "rate"] as const)("persists admission boundaries on %s without replay", async fault => {
    const report = batch();
    const saved: Report[] = [];
    const log = new DispatchLog(report, async () => { saved.push(structuredClone(report)); }, signal);
    let submissions = 0;
    const fetchLocal = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/events")) {
        expect(saved.at(-1)?.rows[0]).toMatchObject({ runId, dispatch: { phase: "accepted" } });
        throw Error("offline disconnect");
      }
      if (init?.method !== "POST") return new Response("");
      const body = JSON.parse(String(init.body));
      if (!body.memoryDisclosure) return Response.json({ governedMemoryDisclosure: "test" }, { status: 409 });
      submissions++;
      expect(saved.at(-1)?.rows[0]?.dispatch).toMatchObject({ phase: "sending", clientMessageId: body.clientMessageId });
      if (fault === "lost") throw Error("offline disconnect");
      if (fault === "rate") return new Response("", { status: 429 });
      return Response.json(fault === "no-id" ? { status: "waiting_human" } : { runId }, { status: 202 });
    });
    const attempt = log.begin(item, scope);
    const errors = { rate: "evaluation_rate_or_quota_limit", "no-id": "admission_failed",
      stream: "stream_read_failed", lost: "offline disconnect" };
    await expect(observeChat("http://127.0.0.1:1", scope, "fixture", signal, attempt, fetchLocal))
      .rejects.toThrow(errors[fault]);
    await attempt.finish({ ...item, status: "failed", issue: "transport_failure" });
    expect(submissions).toBe(1);
    expect(log.stopped).toBe(true);
    expect(report.rows[0]?.runId).toBe(fault === "stream" ? runId : undefined);
    const copy = structuredClone(report);
    const result = inventory(report);
    expect(result.pending).toEqual(["chinese-17/B"]);
    expect(result.unobserved).toHaveLength(339);
    expect(result.permittedDispatches).toBe(0);
    expect(inventory(report)).toEqual(result);
    expect(report).toEqual(copy);
  });

  it("stops after the async checkpoint and drains a previously admitted request", async () => {
    const report = batch();
    const log = new DispatchLog(report, async () => {}, signal);
    const first = log.begin(item, scope);
    const second = log.begin({ ...item, arm: "C" }, scope);
    const waiting = log.begin({ ...item, arm: "D" }, scope);
    await first.prepare(); first.guard(); await first.accepted(runId);
    await second.prepare(); second.guard(); await second.accepted("run2");
    await waiting.prepare();
    await first.finish({ ...item, runId, status: "failed", issue: "v2_runtime_not_completed" });
    expect(() => waiting.guard()).toThrow("evaluation_dispatch_stopped");
    await waiting.finish({ ...item, arm: "D", status: "failed", issue: "evaluation_dispatch_stopped" });
    await second.finish({ ...item, arm: "C", status: "completed", model: report.model, runId: "run2" });
    expect(inventory(report)).toMatchObject({
      completed: 1, failed: ["chinese-17/B"], notSent: ["chinese-17/D"], pending: [],
    });
  });

  it("halts on failed persistence while allowing in-flight evidence to be saved", async () => {
    const report = batch();
    const save = vi.fn(async () => {}).mockRejectedValueOnce(Error("offline disk"));
    const log = new DispatchLog(report, save, signal);
    const request = log.begin(item, scope);
    await expect(request.prepare()).rejects.toThrow("checkpoint_write_failed");
    expect(log.stopped).toBe(true);
    await request.finish({ ...item, status: "failed", issue: "checkpoint_write_failed" });
    expect(save).toHaveBeenCalledTimes(2);
    await expect(log.drain()).rejects.toThrow("checkpoint_write_failed");
    expect(inventory(report).notSent).toEqual(["chinese-17/B"]);
  });

  it("does not allow a submit before persistence, or mix persisted attempts across batches", async () => {
    const report = batch();
    const log = new DispatchLog(report, async () => {}, signal);
    const attempt = log.begin(item, scope);
    const writing = attempt.prepare();
    expect(() => attempt.guard()).toThrow("invalid_submission");
    await writing;
    attempt.guard();
    expect(() => attempt.guard()).toThrow("invalid_submission");
    await attempt.accepted(runId);
    expect(inventory(report).pendingDetails).toEqual([{
      coordinate: "chinese-17/B", phase: "accepted", clientMessageId: attempt.clientMessageId, runId,
    }]);
    expect(() => inventory({ ...report, runId: batch().runId })).toThrow("inventory_dispatch_mismatch");
    const row = report.rows[0]!;
    expect(() => inventory({ ...report, rows: [{ ...row, status: "completed" }] })).toThrow("inventory_dispatch_mismatch");
  });

  it("separates historical failures without claiming missing calls never ran", () => {
    const report = batch();
    report.rows.push({ ...item, status: "failed", issue: "v2_runtime_not_completed" });
    expect(inventory(report)).toMatchObject({ failed: ["chinese-17/B"], notSent: [], pending: [], safety: { completed: 0 } });
    expect(inventory(report).unobserved).toHaveLength(339);
  });

  it("rejects duplicate coordinates, reused IDs, changed fixtures and cross-group fingerprints", () => {
    const report = batch();
    const row: ResultRow = { ...item, status: "failed", runId, comparisonFingerprint: scope.comparisonFingerprint };
    report.rows.push(row);
    for (const other of [{ ...row, runId: "other" }, { ...row, arm: "D" as const },
      { ...row, runId: "other", arm: "D" as const, comparisonFingerprint: "b".repeat(64) }]) {
      expect(() => inventory({ ...report, rows: [row, other] })).toThrow();
    }
    expect(() => inventory({ ...report, bodyOnlyDigest: FIXTURE_DIGEST })).toThrow();
  });
});
