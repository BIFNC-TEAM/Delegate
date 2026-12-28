import assert from "node:assert/strict";
import { workspaceFileFixture } from "./file-tasks-fixture";
import { claimFileStep } from "../src/file-tasks";
import { prisma } from "../src/prisma";

// A replacement worker has no in-process knowledge of the abandoned lease.
assert.ok(workspaceFileFixture(new URL(process.env.DATABASE_URL!)));
try {
  const claim = await claimFileStep();
  assert.ok(claim);
  process.stdout.write(JSON.stringify(claim));
} finally {
  await prisma.$disconnect();
}
