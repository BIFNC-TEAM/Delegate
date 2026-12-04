import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parse } from "yaml";

type WorkflowStep = {
  run?: string;
  if?: string | boolean;
  "continue-on-error"?: string | boolean;
};

type WorkflowJob = Omit<WorkflowStep, "run"> & { steps?: WorkflowStep[] };

it("requires the knowledge recall PostgreSQL job to run its database gate", () => {
  const root = new URL("../../../", import.meta.url);
  const packageJson = JSON.parse(readFileSync(new URL("package.json", root), "utf8")) as {
    scripts: Record<string, string>;
  };
  const workflow = parse(readFileSync(new URL(".github/workflows/verify.yml", root), "utf8")) as {
    jobs?: Record<string, WorkflowJob>;
  };

  const script = "test:postgres:knowledge-recall";
  expect(packageJson.scripts[script]).toBe("bash scripts/tests/knowledge-recall.pg16.sh");

  const job = workflow.jobs?.["knowledge-recall-postgres"];
  expect(job, "Verify must define the knowledge-recall-postgres job").toBeDefined();
  expect(job?.if, "The PostgreSQL job must not be skipped by a condition").toBeUndefined();
  expect(job?.["continue-on-error"] ?? false, "The PostgreSQL job must report failures").toBe(false);

  const step = job?.steps?.find(({ run }) => run?.trim() === `pnpm ${script}`);
  expect(step, `The PostgreSQL job must run pnpm ${script}`).toBeDefined();
  expect(step?.if, "The PostgreSQL gate step must not be skipped by a condition").toBeUndefined();
  expect(step?.["continue-on-error"] ?? false, "The PostgreSQL gate step must report failures").toBe(false);
});
