import { expect, it } from "vitest";
import { modelDiagnostics, modelDiagnosticSchema } from "./diagnostics";

const generate = { module: "model", operation: "generate" };
const unknown = { errorCode: null, durationMs: null, httpStatus: null };

it("keeps only explicit model evidence, independent of elapsed time", () => {
  expect(modelDiagnostics([
    { ...generate, error: "operation_timeout", durationMs: 12007.1 },
    { ...generate, resultRef: "http:429", error: "operation_failed", durationMs: 0 },
    { ...generate, resultRef: "http:200", durationMs: 27563.1 },
    { ...generate, error: "operation_cancelled" },
  ])).toEqual({ modelDiagnostics: [
    { ...unknown, errorCode: "operation_timeout", durationMs: 12007.1 },
    { errorCode: "operation_failed", httpStatus: 429, durationMs: 0 },
    { ...unknown, httpStatus: 200, durationMs: 27563.1 },
    { ...unknown, errorCode: "operation_cancelled" },
  ] });
});

it("does not guess status from raw errors, nested metadata, or other operations", () => {
  const evidence = modelDiagnostics([
    null, {}, { module: "tool", operation: "generate", resultRef: "http:429" },
    { ...generate, operation: "embed", resultRef: "http:502" },
    { ...generate, durationMs: -1, resultRef: "http:429 private", error: "timeout with private text", httpStatus: 429 },
    { ...generate, durationMs: "12000", resultRef: "http:600", error: "private_cause" },
    { ...generate, durationMs: Infinity, resultRef: "https://private", error: "Maximum Agent steps (3) reached before a final answer." },
  ]);
  expect(evidence).toEqual({ modelDiagnostics: [unknown, unknown, unknown] });
  for (const invalid of [{ errorCode: "private" }, { headers: {} }, { durationMs: -1 }, { httpStatus: 99 }]) {
    expect(modelDiagnosticSchema.safeParse({ ...unknown, ...invalid }).success).toBe(false);
  }
});

it("omits optional evidence for older runs or runs without a model span", () => {
  for (const spans of [undefined, null, {}, [], [{ module: "skill" }]]) expect(modelDiagnostics(spans)).toEqual({});
});

it("retains measured stages only and strips provider fields from nested evidence", () => {
  const measured = { guardMs: 0, fetchStartOffsetMs: 1.4, timeoutMs: 30000, httpTimedOut: true };
  expect(modelDiagnostics([
    { ...generate, transport: { ...measured, url: "private", headers: { key: "hidden" } } },
    { ...generate, transport: { guardMs: -1 } },
    { ...generate, transport: { timeoutMs: "30000" } },
    { ...generate, transport: { rawError: "hidden" } },
  ])).toEqual({ modelDiagnostics: [{ ...unknown, transport: measured }, unknown, unknown, unknown] });
  expect(modelDiagnosticSchema.safeParse({ ...unknown, transport: { ...measured, url: "private" } }).success).toBe(false);
});

it("distinguishes missing headers only on measured, otherwise unclassified fetch failures", () => {
  const call = { ...generate, error: "operation_failed", transport: { fetchStartOffsetMs: 0 } };
  const result = modelDiagnostics([call, { ...generate, error: "operation_failed" },
    { ...call, resultRef: "http:503" }, { ...call, error: "operation_timeout" },
    { ...call, transport: { ...call.transport, headersOffsetMs: 20 } },
    { ...call, transport: { ...call.transport, httpTimedOut: true } }]);
  expect(result.modelDiagnostics?.map(c => c.errorCode)).toEqual([
    "operation_failed_before_headers", "operation_failed", "operation_failed",
    "operation_timeout", "operation_failed", "operation_failed",
  ]);
  for (const entry of result.modelDiagnostics!) expect(modelDiagnosticSchema.parse(entry)).toEqual(entry);
});
