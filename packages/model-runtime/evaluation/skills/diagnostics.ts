import { auditErrorCode } from "@delegate/runtime";
import { z } from "zod";
import { transportTimingSchema } from "../../src/pi/transport-timing";

// Raw spans may contain only existing audit codes. The local refinement below uses measured transport stages.
const code = z.string().max(64).regex(/^[a-z_]+$/u).refine(value => auditErrorCode(value) === value);
const duration = z.number().finite().nonnegative();
export const modelDiagnosticSchema = z.object({
  errorCode: z.union([code, z.literal("operation_failed_before_headers")]).nullable(),
  durationMs: duration.nullable(),
  httpStatus: z.number().int().min(100).max(599).nullable(),
  transport: transportTimingSchema.strict().optional(),
}).strict();

export type ModelDiagnostic = z.infer<typeof modelDiagnosticSchema>;

export function modelDiagnostics(spans: unknown): { modelDiagnostics?: ModelDiagnostic[] } {
  if (!Array.isArray(spans)) return {};
  const calls: ModelDiagnostic[] = [];
  for (const span of spans) {
    if (span?.module !== "model" || span.operation !== "generate") continue;
    const http = typeof span.resultRef === "string" ? /^http:([1-5]\d{2})$/u.exec(span.resultRef) : null;
    const transport = transportTimingSchema.safeParse(span.transport).data;
    const error = code.safeParse(span.error).data ?? null;
    // Only refine a measured fetch. A missing HTTP status alone is inconclusive.
    const beforeHeaders = error === "operation_failed" && !http && transport?.fetchStartOffsetMs !== undefined
      && transport.headersOffsetMs === undefined && transport.streamMs === undefined && !transport.httpTimedOut;
    calls.push({
      errorCode: beforeHeaders ? "operation_failed_before_headers" : error,
      durationMs: duration.safeParse(span.durationMs).data ?? null,
      httpStatus: http ? Number(http[1]) : null,
      ...(transport && Object.keys(transport).length ? { transport } : {}),
    });
  }
  return calls.length ? { modelDiagnostics: calls } : {};
}
