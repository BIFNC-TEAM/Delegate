import { appendFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { beforeAll, afterAll, expect, it, describe, vi } from "vitest";
import { builtinSpreadsheetAnalysisSkill as sheet } from "@delegate/domain";
import { acceptInboundConversationMessage } from "../src/conversation-platform";
import { createRepresentative, updateRepresentativeSetup } from "../src/representative-setup";
import { AgentsParseCache } from "../src/workspace/agents-merge";
import { createPublishedInstructions, previewInstructions, confirmInstructions } from "../src/workspace/activation";
import { readWorkspaceDraft, saveWorkspaceDraft } from "../src/workspace/editor";
import { savePatch } from "../src/workspace/patches";
import { changeSharedInstructions } from "../src/workspace/impact";
import { prisma } from "../src/prisma";

// One real Prisma connection pool, counting only completed statements. Never
// retain query text or bind parameters in the benchmark output.
const counts = vi.hoisted(() => ({ sql: 0, commits: 0, parses: [] as string[] }));
vi.mock("../src/prisma", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/prisma")>();
  const { PrismaClient } = await import("@prisma/client");
  const db = new PrismaClient({ log: [{ emit: "event", level: "query" }] });
  db.$on("query", event => {
    counts.sql++;
    if (event.query.trim() === "COMMIT") counts.commits++;
  });
  return { ...actual, prisma: db };
});
const container = process.env.DELEGATE_SCALE_CONTAINER;
const enabled = !!container && process.env.DELEGATE_WORKSPACE_PG_TEST === "1";
const bytes = () => Number(execFileSync("docker", ["exec", container!, "cat", "/sys/class/net/eth0/statistics/tx_bytes"], { encoding: "utf8" }));
type Sample = { size: number; name: string; stage: string; ms: number; sql: number; txBytes: number; parses: number;
  candidates: number; blocked: number; writes: number };
const samples: Sample[] = [];
const log = (label: string, value: string) => appendFileSync(process.env.DELEGATE_SCALE_REPORT!, label + " " + value + "\n");

async function measure<T>(size: number, name: string, stage: string, action: () => Promise<T>) {
  const start = bytes();
  counts.parses = [];
  counts.sql = 0;
  counts.commits = 0;
  const t = performance.now();
  const value = await action();
  const ms = Math.round((performance.now() - t) * 10) / 10;
  const sample = { size, name, stage, ms, sql: counts.sql, txBytes: bytes() - start,
    parses: counts.parses.length, candidates: 0, blocked: 0, writes: 0 };
  expect(sample.txBytes).toBeGreaterThan(0);
  expect(sample.sql).toBeGreaterThan(0);
  if (stage !== "individual") expect(new Set(counts.parses).size).toEqual(sample.parses);
  samples.push(sample);
  return { value, sample };
}

type Target = { ownerId: string; representativeId: string; slug: string; versionId: string; releaseId: string; installId: string };
async function edit(target: Pick<Target, "ownerId" | "slug">, scope: "owner" | "representative", text: string) {
  const draft = await readWorkspaceDraft(target);
  return saveWorkspaceDraft(target, { action: "save", operationId: randomUUID(), text, scope,
    expectedRevision: draft[scope].revisionId, ...(scope === "representative" ? { selection: { owner: true, representative: true } } : {}) });
}

async function setup(ownerId: string, index: number): Promise<Target> {
  const rep = await createRepresentative({ ownerName: "Bench", representativeName: "Desk " + index }, { ownerId, operationId: randomUUID() });
  await updateRepresentativeSetup({ changedBy: ownerId, operationId: randomUUID(), representativeSlug: rep.slug, input: rep, syncOpenViking: false });
  const install = await prisma.workspaceSkillInstall.findFirstOrThrow({ where: { ownerId, skillPack: { slug: sheet.slug } },
    select: { id: true, skillPackId: true, releases: { where: { status: "INSTALLED" }, select: { id: true } } } });
  const doc = { ownerId, slug: rep.slug };
  if (index === 0) await edit(doc, "owner", "[开]");
  await edit(doc, "representative", index % 2 ? "[开]\n# Shipping\nLOCAL" : "[开]");
  const version = await prisma.representativeVersion.create({ data: { representativeId: rep.id, versionNumber: 1,
    snapshot: { skills: [{ ...sheet, id: install.skillPackId }], agentBehavior: { ...rep.agentBehavior },
      identity: { displayName: rep.name }, publicMode: true, conversation: { freeReplyLimit: 5 } } } });
  const scope = { ownerId, representativeId: rep.id, versionId: version.id };
  await prisma.$transaction(async tx => {
    await tx.representative.update({ where: { id: rep.id }, data: { activeVersionId: version.id, lifecycleState: "PUBLISHED", publicMode: true } });
    await createPublishedInstructions(tx, scope);
  });
  return { ...scope, slug: rep.slug, installId: install.id, releaseId: install.releases[0]!.id };
}

async function declare(t: Target, text: string, expected: "basis" | "runtime") {
  await edit(t, "representative", text);
  const plan = await prisma.$transaction(tx => previewInstructions(tx, t, { mode: "personal" }));
  expect(plan.change).toBe(expected);
  const size = () => prisma.workspaceSnapshot.count({ where: { versionId: t.versionId } });
  const before = await size();
  await prisma.$transaction(tx => confirmInstructions(tx, t, { operationId: randomUUID(), previewId: plan.previewId }));
  expect(await size()).toBe(before + Number(expected === "runtime"));
}

async function compare(targets: Target[], name: string, revisionId: string, patch = false) {
  const first = targets[0]!;
  const { ownerId, releaseId, installId } = first;
  const size = targets.length;
  const snapshots = () => prisma.workspaceSnapshot.count({ where: { ownerId } });
  const before = await snapshots();
  const baseline = await measure(size, name, "individual", async () => {
    const result = new Map<string, Awaited<ReturnType<typeof previewInstructions>>>();
    for (const t of targets) {
      const request = patch ? { mode: "sharedPatch", revisionId, releaseId, installId } : { mode: "shared" };
      const plan = await prisma.$transaction(tx => previewInstructions(tx, t, request));
      if (plan.change !== "none") result.set(t.slug, plan);
    }
    return result;
  });
  const preview = await measure(size, name, "batch", () => changeSharedInstructions(first, {
    action: "impact", revisionId, ...(patch ? { installId } : {}),
  }));
  const impact = preview.value;
  if (impact.action !== "impact") throw Error("Expected impact");
  const reference = baseline.value;
  expect(impact.items.map(i => i.slug).sort()).toEqual([...reference.keys()].sort());
  for (const row of impact.items) {
    const plan = reference.get(row.slug)!;
    if (plan.change === "blocked") {
      const failure = plan.diagnostics.find(d => d.severity === "error")!;
      expect(row).toMatchObject({ status: "blocked", issue: { code: failure.code, line: failure.line }, text: "" });
    } else {
      expect(plan.change).toBe("runtime");
      const sources = patch ? [{ scope: "owner", revisionId }] : plan.sources.map(({ scope, revisionId }) => ({ scope, revisionId }));
      expect(row).toMatchObject({ status: "ready", text: plan.text, currentText: plan.currentText, sources });
    }
  }
  const candidates = impact.items.filter(row => row.status === "ready").length;
  const blocked = impact.items.length - candidates;
  for (const sample of [baseline.sample, preview.sample]) Object.assign(sample, { candidates, blocked });
  expect(await snapshots()).toBe(before);
  if (candidates) {
    const result = await measure(size, name, "apply", () => changeSharedInstructions(first, {
      action: "apply", selection: "all", batchId: impact.batchId,
    }));
    // Built-in skills require one batch authorization and a separate atomic
    // confirmation per eligible representative, with no extra preflight commit.
    expect(counts.commits).toBe(1 + candidates);
    const writes = (await snapshots()) - before;
    Object.assign(result.sample, { candidates, blocked, writes });
    expect(result.value.items.map(r => r.slug).sort()).toEqual(impact.items.filter(r => r.status === "ready").map(r => r.slug).sort());
    expect(result.value.items.every(r => r.status === "applied")).toBe(true);
    expect(writes).toBe(candidates);
  } else expect(impact.batchId).toBeNull();
  log("SCALE", JSON.stringify(samples.slice(candidates ? -3 : -2)));
  return { candidates, blocked };
}

describe.runIf(enabled)("measured workspace sharing", () => {
  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL!);
    expect([url.hostname, url.pathname]).toEqual(["127.0.0.1", "/workspace_test"]);
    expect(container).toMatch(/^delegate-workspace-test-\d+$/);
    const read = AgentsParseCache.prototype.read;
    vi.spyOn(AgentsParseCache.prototype, "read").mockImplementation(function (this: AgentsParseCache, scope, id, text) {
      const size = this.size;
      const parsed = read.call(this, scope, id, text);
      if (this.size > size) counts.parses.push(scope + ":" + id);
      return parsed;
    });
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await prisma.$disconnect();
  });

  it.each([1, 20, 100])("matches a full recomputation for %i representatives", async size => {
    const { id: ownerId } = await prisma.owner.create({ data: { displayName: "Scale" } });
    const targets: Target[] = [];
    for (let index = 0; index < size; index++) targets.push(await setup(ownerId, index));
    const first = targets[0]!;
    const update = async (name: string, text: string) => compare(targets, name, (await edit(first, "owner", "[开]\n" + text)).revisionId);
    const refund = "# Refund\n7 days";
    const shipping = "# Shipping\n3 days";
    expect((await update("first", refund + "\n" + shipping)).candidates).toBe(size);
    expect((await update("covered", refund + "\n# Shipping\n5 days")).candidates).toBe(Math.ceil(size / 2));
    // Odd-numbered representatives retain the earlier revision. A new path
    // must reach them even if their previous input hid the last update.
    expect((await update("new", refund + "\n# Shipping\n5 days\n# Extra\nNew")).candidates).toBe(size);
    const order = await update("order", "# Extra\nNew\n" + refund + "\n# Shipping\n5 days");
    expect(order.candidates).toBe(size);
    await declare(first, "[开]\n# Refund {继承: Owner}", "basis");
    await declare(first, "[开]\n" + refund, "runtime");
    await declare(first, "[开]\n# Refund {继承: Owner}", "runtime");
    expect(await update("missing", shipping)).toEqual({ candidates: size - 1, blocked: 1 });
    await update("recover", refund + "\n" + shipping);
    let expectedRevision: string | null = null;
    for (let round = 1; round <= 20; round++) {
      if (round % 4) {
        const changed = await update("agents-" + round, "# Refund\n" + (round + 10) + " days\n" + shipping);
        expect(changed.candidates).toBe(size);
      } else {
        const { revisionId } = await savePatch(first, { scope: "owner", releaseId: first.releaseId, operationId: randomUUID(),
          expectedRevision, text: "Preserve column " + round });
        if (!revisionId) throw Error("Expected nonempty shared patch");
        expectedRevision = revisionId;
        expect((await compare(targets, "patch-" + round, revisionId, true)).candidates).toBe(size);
      }
    }
    const { representativeId, slug } = first;
    await prisma.representativeChannelBinding.upsert({
      where: { representativeId_kind: { representativeId, kind: "WEB" } }, update: { status: "CONNECTED" },
      create: { representativeId, kind: "WEB", status: "CONNECTED", healthStatus: "HEALTHY" } });
    const contact = await prisma.contact.create({ data: { representativeId, sourceChannel: "web" } });
    const conversation = await prisma.conversation.create({ data: {
      representativeId, contactId: contact.id, channel: "PRIVATE_CHAT", state: "AI_QUEUED",
      channelBindings: { create: { kind: "WEB", externalConversationId: randomUUID() } },
    } });
    const message = await measure(size, "enqueue", "message", () => acceptInboundConversationMessage({
      representativeSlug: slug, conversationId: conversation.id, clientMessageId: randomUUID(), text: "Hi", channel: "web",
    }));
    expect(message.value.run?.workspaceSnapshotId).toBeTruthy();
    expect(message.sample.parses).toBe(0);
    log("SCALE", JSON.stringify([message.sample]));
    for (const stage of ["individual", "batch", "apply"]) {
      const series = samples.filter(s => s.size === size && s.stage === stage && /^(agents|patch)-/.test(s.name));
      expect(series).toHaveLength(20);
      const p95 = (key: keyof Pick<Sample, "ms" | "sql" | "txBytes" | "parses">) =>
        series.map(s => s[key]).sort((a, b) => a - b)[Math.ceil(series.length * .95) - 1];
      log("SCALE_P95", JSON.stringify({ size, stage, ms: p95("ms"), sql: p95("sql"),
        txBytes: p95("txBytes"), parses: p95("parses") }));
    }
  }, 900_000);
});
