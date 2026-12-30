import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { requiresKnowledgeSourceChange } from "@delegate/domain/knowledge-limits";
import { listWorkbenchKnowledgeBindingIds, listWorkbenchKnowledgeFiles } from "../src/knowledge-library";
import { retryWorkbenchKnowledgeFile } from "../src/knowledge-ingestion";

const db = vi.hoisted(() => ({
  files: vi.fn(), recovery: vi.fn(), get: vi.fn(), advisoryLock: vi.fn(), write: vi.fn(),
}));
vi.mock("../src/prisma", () => {
  const tx = {
    knowledgeAsset: { findMany: db.files, findFirst: db.get, update: db.write },
    knowledgeIngestionJob: { upsert: db.write }, knowledgeIndexScope: { update: db.write },
    $queryRaw: db.recovery, $executeRaw: db.advisoryLock,
  };
  return { prisma: { ...tx, $transaction: async (run: (db: typeof tx) => Promise<unknown>) => run(tx) } };
});
beforeEach(() => {
  vi.clearAllMocks();
  // Exercise the persisted branch with an in-memory Prisma substitute.
  vi.stubEnv("DATABASE_URL", "postgresql://synthetic.invalid/mock");
});
afterEach(() => vi.unstubAllEnvs());

it("loads only the current owner's enabled links for this representative", async () => {
  db.files.mockResolvedValue([{ id: "selected" }]);
  expect(await listWorkbenchKnowledgeBindingIds("creator", "rep")).toEqual(["selected"]);
  expect(db.files).toHaveBeenCalledWith(expect.objectContaining({
    where: {
      ownerId: "creator", status: { not: "ARCHIVED" }, archivedAt: null,
      representativeLinks: { some: { enabled: true, representative: { slug: "rep", ownerId: "creator" } } },
    }, select: { id: true },
  }));
});

it("distinguishes retry types from current evidence and hides retries during reconciliation", async () => {
  const row = { title: "Guide", originalFileName: "guide.txt", kind: "TXT", status: "FAILED", processingError: "failure",
    processingLogs: [], processingVersion: 2, sourceObjectBucket: "internal", sourceObjectKey: "secret",
    sourceObjectChecksum: "a".repeat(64) };
  db.files.mockResolvedValue([
    ...["index", "extract", "busy", "changed"].map(id => ({ ...row, id })),
    { ...row, id: "large", processingError: "文件不能超过 150 MB。" },
  ]);
  db.recovery.mockResolvedValue([
    ...["index", "extract", "busy", "large"].map(id => ({ id, processingVersion: 2, indexOnly: id !== "extract", busy: id === "busy" })),
    { id: "changed", processingVersion: 3, indexOnly: true, busy: false },
  ]);
  const files = await listWorkbenchKnowledgeFiles("creator");
  expect(files.map(f => [f.id, f.status, f.retryAction])).toEqual([
    ["index", "failed", "retry_index"], ["extract", "failed", "reprocess"],
    ["busy", "processing", undefined], ["changed", "failed", undefined], ["large", "failed", undefined],
  ]);
  expect(files[2]).toMatchObject({ stage: "vectorize", processingError: null });
  expect(files[0]).toMatchObject({ originalAvailable: true });
  for (const file of files) {
    for (const field of ["sourceObjectBucket", "sourceObjectKey", "sourceObjectChecksum", "processingVersion", "extractedText"]) {
      expect(file).not.toHaveProperty(field);
    }
  }
});

it("reports actionable categories without returning stored provider, path or object details", async () => {
  const privateDetail = "s3://internal/secret.pdf /tmp/private-source.txt provider token=hidden";
  const messages = [
    "OpenViking embedding credentials are not configured.",
    "提取内容过短，请提供至少 20 个字符的有效正文。",
    "文件不能超过 150 MB。",
    "笔记正文超过 400,000 字符。",
    "Error: failed to build vector",
    "AccessDenied",
  ];
  db.files.mockResolvedValue(messages.map((message, i) => ({
    id: String(i), title: "资料", kind: "PDF", originalFileName: null, processingVersion: 1,
    status: "FAILED", processingError: message + " " + privateDetail, processingLogs: [],
  })));
  db.recovery.mockResolvedValue(messages.map((_, i) => ({
    id: String(i), processingVersion: 1, busy: false, indexOnly: i === 0 || i === 4,
  })));
  const result = await listWorkbenchKnowledgeFiles("creator");
  expect(JSON.stringify(result)).not.toMatch(/internal|secret|private-source|token=hidden|AccessDenied|OpenViking/);
  expect(result.map(row => row.retryAction)).toEqual(["retry_index", "reprocess", undefined, undefined, "retry_index", "reprocess"]);
  expect(result.map(row => requiresKnowledgeSourceChange(row.processingError))).toEqual([false, false, true, true, false, false]);
  expect(result[0]?.processingError).toContain("联系管理员");
  expect(result[1]?.processingError).toContain("20");
  expect(result[4]?.processingError).toContain("索引");
  expect(result[5]?.processingError).toContain("文件");
});

it.each([
  ["retry_index", false, false, "Extraction failed"],
  ["reprocess", true, false, "Index failed"],
  ["retry_index", true, true, "Index failed"],
  ["reprocess", false, false, "文件不能超过 150 MB。"],
] as const)("locks and refuses stale %s (indexed=%s, busy=%s, %s) without writing", async (action, indexOnly, busy, processingError) => {
  db.get.mockResolvedValue({ id: "asset", ownerId: "creator", processingVersion: 7, processingError, status: "FAILED" });
  db.recovery.mockResolvedValueOnce([{ id: "asset" }])
    .mockResolvedValueOnce([{ id: "asset", processingVersion: 7, indexOnly, busy }]);
  await expect(retryWorkbenchKnowledgeFile("creator", "asset", action)).rejects.toMatchObject({ statusCode: 409 });
  expect(db.advisoryLock).toHaveBeenCalledBefore(db.recovery);
  expect(db.recovery.mock.calls[0]?.[0].join("")).toContain("FOR UPDATE");
  expect(db.recovery).toHaveBeenCalledTimes(2);
  expect(db.write).not.toHaveBeenCalled();
});
