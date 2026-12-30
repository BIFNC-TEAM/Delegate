import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  generationRun: { findFirst: vi.fn() },
  toolExecution: { findFirst: vi.fn() },
  approvalRequest: { findFirst: vi.fn() },
  artifact: { findFirst: vi.fn(), update: vi.fn() },
  ledgerEntry: { create: vi.fn() },
  identity: vi.fn(), sources: vi.fn(), bytes: vi.fn(),
}));
vi.mock("../src/prisma", () => ({ prisma: { ...db,
  $transaction: async (op: unknown) => typeof op === "function" ? op(db) : op } }));
vi.mock("../src/agent-context-authorization", () => ({ isAgentContextArtifactAuthorized: db.sources }));
vi.mock("../src/artifact-store", () => ({ readArtifactObject: db.bytes }));
vi.mock("../src/v2-approval-access", () => ({ validV2DeliveryIdentity: db.identity }));

import { getPublicConversationArtifactDownload } from "../src/public-compute-artifacts";

const binding = { protocol: "v2_web_action", runId: "run", conversationId: "chat", episodeId: "old",
  executionId: "execution", sessionId: "session", approvalId: "approval", digest: "hash",
  audienceIdentityId: "visitor", representativeId: "rep", contactId: "contact", versionId: "version" };
const contextSnapshot = { v2ComputeApproval: binding };
const input = { representativeSlug: "1234567", artifactId: "file", audienceIdentityId: "visitor" };
const file = { id: input.artifactId, kind: "FILE", representativeId: "rep", contactId: "contact", conversationId: "chat",
  toolExecutionId: "execution", sessionId: "session", objectKey: "secret-object", sizeBytes: 5, mimeType: "text/plain",
  sha256: createHash("sha256").update("hello").digest("hex"),
  toolExecution: { requestedPath: "/workspace/private/name.txt", sessionId: "session", approvalRequestId: "approval" },
  session: { generationRunId: "run", generationRun: { contextSnapshot } } };
const run = { status: "COMPLETED", errorCode: "v2_episode_closed", contextSnapshot, episodeId: "old", outputMessage: null,
  conversation: { representative: { slug: input.representativeSlug }, audienceIdentityId: "visitor" } };
const execution = { capability: "EXEC", requestedPath: "/workspace/private/name.txt",
  artifacts: [file, { id: "private", kind: "STDERR" }] };
const download = () => getPublicConversationArtifactDownload(input);
const status = async () => (await import("../src/v2-task-results"))
  .readClosedV2TaskResult(db as unknown as Prisma.TransactionClient, "chat", "run");

describe("private Web approval results", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    db.identity.mockResolvedValue(true);
    db.sources.mockResolvedValue(true);
    db.artifact.findFirst.mockResolvedValue(file);
    db.generationRun.findFirst.mockResolvedValue(run);
    db.approvalRequest.findFirst.mockResolvedValue({ id: "approval" });
    db.toolExecution.findFirst.mockResolvedValue(execution);
    db.bytes.mockResolvedValue({ buffer: Buffer.from("hello") });
  });

  it.each(["QUEUED", "PROCESSING", "CANCELED", "FAILED"])("does not release %s results by direct URL", async deliveryStatus => {
    db.generationRun.findFirst.mockResolvedValue({ ...run, errorCode: null, outputMessage: {
      deliveryStatus, episodeId: "old", redactedAt: null, content: { kind: "compute_approval_result",
        approvalId: "approval", outcome: "completed", artifactIds: ["file"] } } });
    expect(await download()).toBeNull();
    expect(db.bytes).not.toHaveBeenCalled();
  });
  it("returns an authorized task URL without exposing internal paths, stderr or credentials", async () => {
    const result = await status();
    expect(result?.attachments).toEqual([{ id: "file", fileName: "任务文件", url: "/reps/1234567/chat/artifacts/file/download" }]);
    expect(result?.text).not.toContain("/download");
    expect(JSON.stringify(result)).not.toMatch(/private|secret|workspace|session|visitor|contact/);
    expect(db.bytes).not.toHaveBeenCalled();
    expect(await download()).toMatchObject({ buffer: Buffer.from("hello") });
    expect(db.ledgerEntry.create).toHaveBeenCalledOnce();
  });
  it("only exposes the approved file included in a confirmed delivery", async () => {
    const message = { deliveryStatus: "SENT", episodeId: "old", redactedAt: null, content: {
      kind: "compute_approval_result", approvalId: "approval", outcome: "completed", artifactIds: ["file"] } };
    db.generationRun.findFirst.mockResolvedValue({ ...run, errorCode: null, outputMessage: message });
    expect(await status()).toBeNull();
    expect(await download()).toMatchObject({ fileName: "name.txt" });
    db.generationRun.findFirst.mockResolvedValue({ ...run, errorCode: null,
      outputMessage: { ...message, content: { ...message.content, artifactIds: ["unrelated-file"] } } });
    expect(await download()).toBeNull();
    expect(db.bytes).toHaveBeenCalledOnce();
  });
  it.each(["v2_stop_requested", "v2_delivery_revoked"])("denies a retained file after %s", async errorCode => {
    db.generationRun.findFirst.mockResolvedValue({ ...run, errorCode });
    expect(await status()).toBeNull();
    expect(await download()).toBeNull();
    expect(db.bytes).not.toHaveBeenCalled();
  });
  it("never promotes raw provider data to a visitor download", async () => {
    db.toolExecution.findFirst.mockResolvedValue({ capability: "MCP", requestedPath: null,
      artifacts: [{ id: "file", kind: "JSON" }] });
    expect((await status())?.attachments).toEqual([]);
    expect(await download()).toBeNull();
    expect(db.bytes).not.toHaveBeenCalled();
  });
  it("only lists the screenshot produced by the approved browser action", async () => {
    db.toolExecution.findFirst.mockResolvedValue({ capability: "BROWSER", requestedPath: null,
      artifacts: [{ id: "file", kind: "SCREENSHOT" }, { id: "secret", kind: "JSON" }] });
    expect((await status())?.attachments).toEqual([{ id: "file", fileName: "网页截图",
      url: "/reps/1234567/chat/artifacts/file/download" }]);
    expect(db.toolExecution.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "execution", sessionId: "session", approvalRequestId: "approval",
        status: "SUCCEEDED", transportOutcome: "response_received", semanticOutcome: "succeeded" })
    }));
  });
  it("never treats an approved artifact with a deleted task as untracked legacy output", async () => {
    db.artifact.findFirst.mockResolvedValue({ ...file,
      session: { generationRunId: null, generationRun: null, approvalRequests: [{ id: "approval" }] } });
    expect(await download()).toBeNull();
    expect(db.bytes).not.toHaveBeenCalled();
  });
  it.each(["identity", "sources", "execution", "approval"])("withholds closed results after losing %s", async reason => {
    if (reason === "identity") db.identity.mockResolvedValue(false);
    if (reason === "sources") db.sources.mockResolvedValue(false);
    if (reason === "execution") db.toolExecution.findFirst.mockResolvedValue(null);
    if (reason === "approval") db.approvalRequest.findFirst.mockResolvedValue(null);
    expect(await status()).toBeNull();
    expect(await download()).toBeNull();
    expect(db.bytes).not.toHaveBeenCalled();
  });
  it("rechecks withdrawal across the storage read", async () => {
    db.bytes.mockImplementation(async () => {
      db.identity.mockResolvedValue(false);
      return { buffer: Buffer.from("hello") };
    });
    expect(await download()).toBeNull();
    expect(db.ledgerEntry.create).not.toHaveBeenCalled();
  });
  it("keeps the worker's source-bound read independent of public delivery", async () => {
    db.identity.mockResolvedValue(false);
    expect(await getPublicConversationArtifactDownload(input, { recordDownload: false,
      expectedOrigin: { generationRunId: "run", toolExecutionId: "execution" } })).toMatchObject({ buffer: Buffer.from("hello") });
    expect(db.sources).toHaveBeenCalledTimes(2);
    expect(db.ledgerEntry.create).not.toHaveBeenCalled();
  });
});
