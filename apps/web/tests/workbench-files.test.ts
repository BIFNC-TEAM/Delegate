import { describe, expect, it } from "vitest";
import { fileStep, slowFile } from "../app/dashboard/workbench-files";

describe("live file stages", () => {
  it("uses real ingestion stages rather than an elapsed-time percentage", () => {
    expect([undefined, "queued", "extract", "vectorize"].map(s => fileStep(s).value)).toEqual([1,1,2,3]);
  });
  it("only flags a long wait while still processing", () => {
    const f = {id:"a", title:"a", originalFileName:null, status:"processing", kind:"markdown", stageMinutes:3};
    expect(slowFile(f)).toBe(true);
    expect(slowFile({...f,stageMinutes:2})).toBe(false);
    expect(slowFile({...f,status:"ready"})).toBe(false);
    expect(slowFile({...f,status:"failed"})).toBe(false);
  });
});
