import { z } from "zod";
import type { PiModelAttemptEvent } from "./types";

const ms = z.number().finite().nonnegative();
export const transportTimingSchema = z.object({
  guardMs: ms.optional(),
  timeoutMs: ms.int().positive().optional(),
  fetchStartOffsetMs: ms.optional(),
  headersOffsetMs: ms.optional(),
  streamMs: ms.optional(),
  httpTimedOut: z.literal(true).optional(),
});
export type TransportTiming = z.infer<typeof transportTimingSchema>;

// One instance per V2 model turn. Offsets share the run's monotonic clock.
export class ModelTransportTiming {
  private readonly timing: TransportTiming = {};
  private status?: number;
  private guardStart: number | undefined;

  constructor(private readonly offset: () => number) {}

  async review(check: () => Promise<void>) {
    this.guardStart = this.offset();
    try {
      await check();
    } finally {
      this.timing.guardMs = this.offset() - this.guardStart;
      this.guardStart = undefined;
    }
  }

  observe(event: PiModelAttemptEvent) {
    if (event.type === "start") {
      this.timing.fetchStartOffsetMs = this.offset();
      if (event.timeoutMs !== undefined) this.timing.timeoutMs = event.timeoutMs;
    } else if (event.httpTimedOut) {
      this.timing.httpTimedOut = true;
    } else if (event.httpStatus !== undefined && Number.isInteger(event.httpStatus)
      && event.httpStatus >= 100 && event.httpStatus <= 599) {
      this.status = event.httpStatus;
      this.timing.headersOffsetMs = this.offset();
    }
  }

  snapshot() {
    const timing = { ...this.timing };
    const now = this.offset();
    if (this.guardStart !== undefined) timing.guardMs = now - this.guardStart;
    if (this.status !== undefined && this.status >= 200 && this.status < 300 && timing.headersOffsetMs !== undefined) {
      timing.streamMs = now - timing.headersOffsetMs;
    }
    return {
      ...(this.status !== undefined ? { resultRef: "http:" + this.status } : {}),
      ...(Object.keys(timing).length ? { transport: timing } : {}),
    };
  }
}
