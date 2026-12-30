import { createHash } from "node:crypto";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { denialReasons, denialStages, denialTools, skillDenials } from "../../src/v2/skill-denial";

const record = z.object({
  tool: z.enum(denialTools), stage: z.enum(denialStages), reason: z.enum(denialReasons),
}).strict();
const event = record.extend({
  runId: z.string().regex(/^[a-z0-9]{1,256}$/iu),
  representativeId: z.string().min(1), representativeVersionId: z.string().min(1),
});

function filename(dir: string, run: string, version: string) {
  return join(dir, createHash("sha256").update(JSON.stringify([run, version])).digest("hex") + ".json");
}

export function collectDenials(dir: string, published: ReadonlyMap<string, string>) {
  const capture = (data: unknown) => {
    // Never let subscriber errors escape into the worker. Parallel tools may report more than once.
    try {
      const parsed = event.safeParse(data);
      if (!parsed.success) return;
      const { runId, representativeId, representativeVersionId, tool, stage, reason } = parsed.data;
      if (published.get(representativeId) !== representativeVersionId) return;
      writeFileSync(filename(dir, runId, representativeVersionId), JSON.stringify({ tool, stage, reason }) + "\n",
        { mode: 0o600, flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") console.error("skill_denial_record_unavailable");
    }
  };
  skillDenials.subscribe(capture);
  return () => skillDenials.unsubscribe(capture);
}

type Row = { caseId: string; arm: string; runId?: string | undefined;
  dispatch?: { publishedVersionId: string; phase: string } | undefined };

// The caller has already validated the inventory. Never infer a cause from a missing or invalid file.
export function readDenials(dir: string, rows: Row[]) {
  return rows.flatMap(row => {
    if (!row.runId || !row.dispatch || !["accepted", "settled"].includes(row.dispatch.phase)) return [];
    try {
      const path = filename(dir, row.runId, row.dispatch.publishedVersionId);
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.size > 512) return [];
      const denial = record.parse(JSON.parse(readFileSync(path, "utf8")));
      return [{ coordinate: row.caseId + "/" + row.arm, ...denial }];
    } catch { return []; }
  });
}
