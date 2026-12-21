import { auditErrorCode } from "@delegate/runtime";
import { z } from "zod";
import { transportTimingSchema } from "../../src/pi/transport-timing";

// Accept only existing audit codes. Never derive a classification from provider text.
const code = z.string().max(64).regex(/^[a-z_]+$/u).refine(value => auditErrorCode(value) === value);
const duration = z.number().finite().nonnegative();
export const modelDiagnosticSchema = z.object({
  errorCode: code.nullable(),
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
    calls.push({
      errorCode: code.safeParse(span.error).data ?? null,
      durationMs: duration.safeParse(span.durationMs).data ?? null,
      httpStatus: http ? Number(http[1]) : null,
      ...(transport && Object.keys(transport).length ? { transport } : {}),
    });
  }
  return calls.length ? { modelDiagnostics: calls } : {};
}
