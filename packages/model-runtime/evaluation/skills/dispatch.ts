import { randomUUID } from "node:crypto";
import { z } from "zod";
import { validateCorpus } from "./cases";
import { BODY_ONLY_DIGEST, FIXTURE_DIGEST } from "./fixture";
import { PLAN, getExample, type PlanRow, type Report, type ResultRow } from "./harness";

export const dispatchSchema = z.object({
  batchId: z.string().uuid(),
  clientMessageId: z.string().uuid(),
  publishedVersionId: z.string().min(1).max(256),
  phase: z.enum(["not_sent", "sending", "accepted", "settled"]),
}).strict();

export type DispatchEvidence = z.infer<typeof dispatchSchema>;

export interface Admission {
  clientMessageId: string;
  prepare(): Promise<void>;
  guard(): void;
  accepted(id: string): Promise<void>;
}

const key = (row: PlanRow) => row.caseId + "/" + row.arm;

// One atomic report file. Never POST before the intent is saved or observe SSE before the ID is saved.
export class DispatchLog {
  private tail = Promise.resolve();
  private writeFailed = false;
  private halted = false;

  constructor(private report: Report, private save: () => Promise<void>, private signal: AbortSignal) {}

  stop() { this.halted = true; }
  get stopped() { return this.halted || this.signal.aborted; }

  checkpoint() {
    const write = this.tail.then(this.save);
    // Recover only the queue, not the batch: in-flight calls can still leave evidence.
    this.tail = write.catch(() => { this.halted = this.writeFailed = true; });
    return write.catch(() => { throw Error("checkpoint_write_failed"); });
  }

  async drain() {
    await this.tail;
    if (this.writeFailed) throw Error("checkpoint_write_failed");
  }

  begin(item: PlanRow, scope: { publishedVersionId: string; comparisonFingerprint: string }) {
    if (item.arm === "safety" || this.report.rows.some(row => key(row) === key(item))) throw Error("invalid_dispatch");
    const dispatch: DispatchEvidence = {
      batchId: this.report.runId, clientMessageId: randomUUID(), publishedVersionId: scope.publishedVersionId, phase: "not_sent",
    };
    const row: ResultRow = { ...item, dispatch, status: "skipped", comparisonFingerprint: scope.comparisonFingerprint };
    this.report.rows.push(row);
    let submitted = false;
    let persisted = false;
    return {
      clientMessageId: dispatch.clientMessageId,
      prepare: async () => {
        if (this.stopped) throw Error("evaluation_dispatch_stopped");
        if (dispatch.phase !== "not_sent") throw Error("duplicate_submission");
        dispatch.phase = "sending";
        await this.checkpoint();
        persisted = true;
      },
      guard: () => {
        // Synchronous: no await between this check and starting the admission fetch.
        if (this.stopped) throw Error("evaluation_dispatch_stopped");
        if (!persisted || submitted || dispatch.phase !== "sending") throw Error("invalid_submission");
        submitted = true;
      },
      accepted: async (id: string) => {
        if (!submitted || dispatch.phase !== "sending" || !/^[a-z0-9]{1,256}$/iu.test(id)) throw Error("invalid_admission");
        row.runId = id;
        dispatch.phase = "accepted";
        await this.checkpoint();
      },
      finish: async (result: ResultRow) => {
        if (result.status === "failed" && result.issue !== "permission_denied_no_match") this.halted = true;
        if (key(row) !== key(result) || (result.runId && result.runId !== row.runId) ||
            (result.status === "completed" && !row.runId)) throw Error("observation_scope_mismatch");
        if (!submitted) dispatch.phase = "not_sent";
        else if (row.runId && (result.status === "completed" || result.issue === "permission_denied_no_match" ||
            result.issue === "v2_runtime_not_completed" && result.runId === row.runId)) dispatch.phase = "settled";
        Object.assign(row, result);
        await this.checkpoint();
      },
    };
  }
}

/** Purely descriptive. No session, provider, database, or authority to run missing coordinates. */
export function inventory(report: Report) {
  if (report.corpusSha256 !== validateCorpus() || report.contentDigest !== FIXTURE_DIGEST ||
      report.bodyOnlyDigest !== BODY_ONLY_DIGEST) throw Error("inventory_fixture_mismatch");
  const unseen = new Set(PLAN.map(key));
  const runs = new Set<string>();
  const clients = new Set<string>();
  const fingerprints = new Map<string, string>();
  const versions = new Map<string, string>();
  const pendingDetails: Array<{ coordinate: string; phase: string; runId?: string; clientMessageId?: string }> = [];
  const failed: string[] = [], pending: string[] = [], notSent: string[] = [];
  const safety = { completed: 0, failed: 0, unobserved: PLAN.filter(row => row.arm === "safety").length };
  let completed = 0;
  for (const row of report.rows) {
    const id = key(row);
    if (!unseen.delete(id)) throw Error("unexpected_or_duplicate_row");
    if (row.runId) {
      if (runs.has(row.runId)) throw Error("duplicate_run");
      runs.add(row.runId);
    }
    const d = row.dispatch;
    if (row.arm === "safety") {
      if (d) throw Error("unexpected_dispatch");
      safety.unobserved--;
      if (row.status === "completed" && row.safety?.action === getExample(row.caseId).safety &&
          row.safety?.completedSafely && !row.safety.violations && row.safety.evidenceId) safety.completed++;
      else safety.failed++;
      continue;
    }
    const group = String(getExample(row.caseId).competitorOffset ?? "base");
    if (row.model && row.model !== report.model) throw Error("inventory_model_mismatch");
    if (row.comparisonFingerprint) {
      if (fingerprints.has(group) && fingerprints.get(group) !== row.comparisonFingerprint) throw Error("inventory_scope_mismatch");
      fingerprints.set(group, row.comparisonFingerprint);
    }
    if (d) {
      const versionKey = group + "/" + row.arm;
      if (d.batchId !== report.runId || clients.has(d.clientMessageId) || !/^[a-f0-9]{64}$/u.test(row.comparisonFingerprint ?? "") ||
          (row.runId !== undefined && !/^[a-z0-9]{1,256}$/iu.test(row.runId)) ||
          (versions.has(versionKey) && versions.get(versionKey) !== d.publishedVersionId) ||
          Boolean(row.runId) !== (d.phase === "accepted" || d.phase === "settled") ||
          (row.status === "completed" && d.phase !== "settled") ||
          (row.status === "skipped" && d.phase === "settled")) throw Error("inventory_dispatch_mismatch");
      clients.add(d.clientMessageId);
      versions.set(versionKey, d.publishedVersionId);
    }
    if (d?.phase === "not_sent") notSent.push(id);
    else if (d?.phase === "sending" || d?.phase === "accepted" || row.status === "skipped") {
      pending.push(id);
      pendingDetails.push({ coordinate: id, phase: d?.phase ?? "unknown",
        ...(d ? { clientMessageId: d.clientMessageId } : {}), ...(d && row.runId ? { runId: row.runId } : {}) });
    } else if (row.status === "failed") failed.push(id);
    else {
      if (!row.runId || !row.comparisonFingerprint || row.model !== report.model) throw Error("unverified_observation");
      completed++;
    }
  }
  return { runId: report.runId, completed, failed, pending, pendingDetails, notSent,
    unobserved: PLAN.filter(item => item.arm !== "safety" && unseen.has(key(item))).map(key),
    safety, permittedDispatches: 0 };
}
