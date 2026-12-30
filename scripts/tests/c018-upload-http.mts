// Driven by c018-creation-http.mts with its private S3 stub, authenticated browser
// and temporary database. No ingestion worker or embedding service is started.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { prisma } from "../../packages/web-data/src/prisma";

export async function verifyUploads({ page, origin, ownerId, slug }: {
  page: any; origin: string; ownerId: string; slug: string;
}) {
  const db = new URL(process.env.DATABASE_URL!);
  assert.equal(db.hostname, "127.0.0.1");
  assert.equal(db.pathname, "/delegate_post_test");
  assert.equal(db.port, process.env.C018_DISPOSABLE_PORT);
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(new URL(page.url()).origin, origin);
  const rep = await prisma.representative.findUniqueOrThrow({ where: { slug, ownerId } });
  const base = origin + "/api/dashboard/";
  const repBase = base + "representatives/" + encodeURIComponent(slug);
  const assets = repBase + "/knowledge-assets";
  const upload = base + "knowledge-assets?view=files";
  const setup = origin + "/dashboard?lang=zh&view=representatives&rep=" + encodeURIComponent(slug)
    + "&repSection=setup&setupSection=knowledge";
  const marker = "C018-PRIVATE-" + randomUUID();
  const bytes = Buffer.from(marker + "\n" + "Synthetic return conditions.\n".repeat(2048));
  const checksum = createHash("sha256").update(bytes).digest("hex");
  const safe = async (response: any, status = 200) => {
    assert.equal(response.status(), status, response.url() + " returned " + response.status());
    assert.match(response.headers()["cache-control"] || "", /no-store/);
    const data = await response.json();
    const raw = JSON.stringify(data);
    assert.ok(!raw.includes(marker) && !raw.includes(checksum), "file content or checksum exposed");
    assert.ok(!/"(?:sourceObject\w*|extractedText|sourceText|processingVersion|processingLogs|metadata|vectorUri|checksum)":/.test(raw),
      "storage or processing internals exposed");
    return data;
  };
  const get = async (url: string) => safe(await page.request.get(url, { maxRedirects: 0 }));
  const bindings = await get(assets + "?view=bindings");
  assert.deepEqual(bindings, { selectedAssetIds: [] });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const rows = page.locator(".d-kb-file-row");
  const reads = new Set<string>();
  const recordReads = (r: any) => {
    if (r.method() === "GET" && r.url().startsWith(assets)) reads.add(r.url());
  };
  page.on("request", recordReads);
  await page.goto(setup, { timeout: 45_000 });
  await button("从知识库选择").click();
  const picker = page.getByRole("dialog", { name: "从知识库选择" });
  const receipts: any[] = [];
  const record = (r: any) => {
    if (r.request().method() === "POST" && r.url() === upload) receipts.push(r);
  };
  page.on("response", record);
  const progress = picker.getByRole("progressbar", { name: "上传进度" }).waitFor();
  const name = "returns.txt";
  await picker.locator('input[type="file"]').setInputFiles([name, "copy.txt"].map(file => ({
    name: file, mimeType: "text/plain", buffer: bytes,
  })));
  await progress;
  await picker.getByText(/已上传 1 份.*重复/).waitFor({ timeout: 40_000 });
  page.off("response", record);
  page.off("request", recordReads);
  assert.deepEqual(reads, new Set([assets + "?view=bindings", assets + "?view=files"]));
  assert.equal(receipts.length, 2);
  const first = await safe(receipts[0], 201);
  const second = await safe(receipts[1]);
  const assetId = first.asset.id;
  assert.equal(first.upload.outcome, "created");
  assert.equal(second.upload.outcome, "skipped_duplicate");
  assert.equal(second.upload.conflictAssetId, assetId);
  assert.deepEqual(Object.keys(first.asset).sort(), ["id", "kind", "originalFileName", "status", "title"]);
  assert.deepEqual(second.asset, first.asset);
  assert.equal(first.asset.originalFileName, name);
  const stored = await prisma.knowledgeAsset.findMany({ where: { ownerId, sourceObjectChecksum: checksum } });
  assert.equal(stored.length, 1);
  assert.equal(stored[0]!.id, assetId);
  assert.equal(stored[0]!.sourceObjectBucket, "c018");
  assert.ok(stored[0]!.sourceObjectKey?.startsWith("knowledge/" + ownerId + "/"));
  const job = () => prisma.knowledgeIngestionJob.findUniqueOrThrow({ where: { assetId, ownerId } });
  assert.equal((await job()).status, "pending");

  // Closing the library must preserve the automatic draft selection exactly once.
  await picker.locator("footer").getByRole("button", { name: "关闭", exact: true }).click();
  await rows.getByText(name, { exact: true }).waitFor();
  assert.equal(await rows.count(), 1);
  assert.equal(await rows.getByRole("checkbox").isChecked(), false);
  const save = page.waitForResponse((r: any) => r.url() === repBase + "/setup" && r.request().method() === "PATCH");
  await button("保存草稿").click();
  const saved = await save;
  assert.equal(saved.status(), 200, "save the workbench draft with one uploaded file");
  const selected = [{ id: assetId, allowDownload: false }];
  assert.deepEqual((await saved.json()).knowledgeSettings.files, selected);
  assert.deepEqual(await get(assets + "?view=bindings"), bindings);
  const active = await prisma.representative.findUniqueOrThrow({ where: { id: rep.id } });
  assert.equal(active.activeVersionId, rep.activeVersionId);
  const other = await prisma.representative.create({ data: {
    ownerId, slug: "upload-" + randomUUID(), displayName: "Synthetic", roleSummary: "Fixture", tone: "neutral",
    languages: ["zh"], freeScope: [], paywalledIntents: [], handoffPrompt: "", allowedSkills: [], actionGate: {},
  } });
  const link = await prisma.knowledgeAssetRepresentative.create({ data: { assetId, representativeId: other.id, enabled: false } });
  const otherBindings = base + "representatives/" + other.slug + "/knowledge-assets?view=bindings";
  assert.deepEqual(await get(otherBindings), { selectedAssetIds: [] });
  await prisma.knowledgeAssetRepresentative.update({ where: { id: link.id }, data: { enabled: true } });
  assert.deepEqual(await get(otherBindings), { selectedAssetIds: [assetId] });
  assert.deepEqual(await get(assets + "?view=bindings"), bindings);

  // Inject only the worker failure state. The page, retry requests and durable
  // queues below are real. Stale text alone must not skip a failed extraction.
  const file = async () => (await get(assets + "?view=files")).assets.find((a: any) => a.id === assetId);
  const retryUrl = base + "knowledge-assets/" + assetId + "/actions?view=files";
  const rejectStale = async (action: "retry_index" | "reprocess") => {
    const original = await job();
    const row = () => prisma.knowledgeAsset.findUniqueOrThrow({ where: { id: assetId, ownerId } });
    const before = await row();
    await safe(await page.request.post(retryUrl, { data: { action }, maxRedirects: 0 }), 409);
    assert.deepEqual(await job(), original);
    assert.deepEqual(await row(), before);
  };
  for (const action of ["reprocess", "retry_index"] as const) {
    const indexing = action === "retry_index";
    const error = (indexing ? "Index failed" : "Extraction failed") + " s3://bucket/" + marker;
    await prisma.$transaction([
      prisma.knowledgeAsset.update({ where: { id: assetId, ownerId }, data: {
        status: "FAILED", extractedText: marker, checksum, processingError: error,
      } }),
      prisma.knowledgeIngestionJob.update({ where: { assetId, ownerId }, data: {
        status: "failed", checkpoint: indexing ? { extracted: "yes" } : {}, error,
      } }),
    ]);
    assert.equal((await file()).retryAction, action);
    await rejectStale(indexing ? "reprocess" : "retry_index");
    await page.goto(setup, { timeout: 45_000 });
    const retry = rows.getByRole("button", { name: indexing ? "重试索引" : "重试", exact: true });
    await retry.waitFor();
    const response = page.waitForResponse((r: any) => r.url() === retryUrl);
    await retry.click();
    const accepted = await response;
    assert.deepEqual(accepted.request().postDataJSON(), { action });
    assert.deepEqual(await safe(accepted, 202), { asset: { id: assetId, status: "processing" } });
    const queued = await job();
    assert.equal(queued.status, indexing ? "reconciling" : "pending");
    assert.deepEqual(queued.checkpoint, indexing ? { extracted: "yes", indexRecovery: "yes" } : {});
    const current = await file();
    assert.equal(current.status, "processing");
    assert.equal(current.retryAction, undefined);
    await rejectStale(action);
    if (indexing) assert.equal(current.stage, "vectorize");
    await rows.getByText(indexing ? /建立检索索引/ : /等待处理/).waitFor();
    assert.equal(await rows.getByRole("button", { name: /重试/ }).count(), 0);
  }
  await prisma.$transaction([
    prisma.knowledgeAsset.update({ where: { id: assetId, ownerId }, data: {
      status: "FAILED", processingError: "文件不能超过 150 MB。" + marker,
    } }),
    prisma.knowledgeIngestionJob.update({ where: { assetId, ownerId }, data: { status: "failed" } }),
  ]);
  assert.equal((await file()).retryAction, undefined);
  await rejectStale("reprocess");
  await rejectStale("retry_index");
  console.log("Workbench duplicate upload, draft links, private receipts and both retry queues verified");
}
