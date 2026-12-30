import "dotenv/config";
import { v2ApprovalWaitEnabled } from "@delegate/web-data";

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { URL } from "node:url";
import {
  brokerHealthSchema,
  heartbeatComputeSessionRequestSchema,
  nativeComputerUsePreflightResponseSchema,
  resolveApprovalRequestSchema,
  terminateComputeSessionRequestSchema,
  mcpOutcomeQuerySchema,
} from "@delegate/compute-protocol";
import { evaluatePythonExecutionPreflight } from "./code-preflight";
import { computeBrokerConfig } from "./config";
import { startApprovedExecutionLoop } from "./approved-execution-loop";
import { startMcpCatalogRefreshLoop } from "./mcp-catalog-refresh";
import {
  executeTool,
  listSessionApprovals,
  listSessionArtifacts,
  resolveApproval,
} from "./executions";
export { syncRepresentativeMcpToolDefinitions } from "./mcp-tool-definitions";
import { getNativeComputerUsePreflight } from "./native-browser";
import { toPublicBrokerError } from "./public-error";
import {
  createComputeSession,
  getComputeSession,
  heartbeatComputeSession,
  terminateComputeSession,
} from "./sessions";
import { startSandboxLeaseCleanupLoop } from "./sandbox-leases";
import { getSandboxMetricSnapshot } from "./sandbox-metrics";
import { startSandboxProviderOperationQuarantineLoop } from "./sandbox-provider-operations";
import { getSandboxReadinessSnapshot } from "./sandbox-readiness";
import { uploadComputeSessionInput } from "./session-inputs";
import { getCodeExecutionPreflight } from "./policy";
import { queryStoredMcpOutcome } from "./mcp-provider-operation";

const server = createServer(async (request, response) => {
  try {
    const method = request.method ?? "GET";
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);

    if ((method === "GET" || method === "HEAD") && url.pathname === "/health") {
      return sendJson(
        response,
        200,
        brokerHealthSchema.parse({
          status: "ok",
          service: "compute-broker",
          runnerType: computeBrokerConfig.runnerType,
          sandboxProvider: computeBrokerConfig.sandboxProvider,
          sandboxRoutingMode: computeBrokerConfig.sandboxRoutingMode,
          artifactBucket: computeBrokerConfig.artifactStore.bucket,
        }),
      );
    }

    if ((method === "GET" || method === "HEAD") && url.pathname === "/ready") {
      const readiness = await getSandboxReadinessSnapshot();
      return sendJson(response, readiness.status === "ready" ? 200 : 503, readiness);
    }

    if (!isAuthorized(request.headers.authorization)) {
      return sendJson(response, 401, {
        error: "unauthorized",
      });
    }

    if (method === "GET" && url.pathname === "/internal/compute/features") {
      return sendJson(response, 200, { rejectApprovalWait: 1, v2Approval: 1, v2ApprovalWaitEnabled: v2ApprovalWaitEnabled(),
        pythonConfigured: evaluatePythonExecutionPreflight({ networkMode: "no_network", filesystemMode: "ephemeral_full" }).available });
    }

    if (
      method === "GET" &&
      url.pathname === "/internal/compute/sandbox/metrics"
    ) {
      return sendJson(response, 200, getSandboxMetricSnapshot());
    }

    if (method === "POST" && url.pathname === "/internal/compute/sessions") {
      const body = await readJson(request);
      const created = await createComputeSession(body);
      return sendJson(response, 201, created);
    }

    const segments = url.pathname.split("/").filter(Boolean);
    if (method === "POST" && segments.length === 7 && segments[0] === "internal" && segments[1] === "compute" && segments[2] === "sessions"
      && segments[3] && segments[4] === "executions" && segments[5] && segments[6] === "provider-outcome") {
      const input = mcpOutcomeQuerySchema.parse(await readJson(request));
      return sendJson(response, 200, await queryStoredMcpOutcome({ sessionId: segments[3], executionId: segments[5], ...input }));
    }

    if (method === "GET" && segments.length === 5 && segments[0] === "internal" && segments[1] === "compute"
      && segments[2] === "sessions" && segments[3] && segments[4] === "code-preflight") {
      return sendJson(response, 200, await getCodeExecutionPreflight(segments[3]));
    }

    if (
      method === "GET" &&
      segments[0] === "internal" &&
      segments[1] === "compute" &&
      segments[2] === "browser-native" &&
      segments[3] === "preflight"
    ) {
      const sessionId = url.searchParams.get("sessionId");
      const preflight = await getNativeComputerUsePreflight(sessionId);
      return sendJson(response, 200, nativeComputerUsePreflightResponseSchema.parse(preflight));
    }

    if (
      method === "POST" &&
      segments.length === 5 &&
      segments[0] === "internal" &&
      segments[1] === "compute" &&
      segments[2] === "sessions" &&
      segments[3] &&
      segments[4] === "executions"
    ) {
      const sessionId = segments[3];
      const body = await readJson(request);
      const result = await executeTool(sessionId, body);
      return sendJson(response, 200, result);
    }

    if (
      method === "POST" &&
      segments[0] === "internal" &&
      segments[1] === "compute" &&
      segments[2] === "sessions" &&
      segments[3] &&
      segments[4] === "inputs"
    ) {
      const result = await uploadComputeSessionInput(segments[3], await readJson(request));
      return sendJson(response, 201, result);
    }

    if (
      method === "POST" &&
      segments[0] === "internal" &&
      segments[1] === "compute" &&
      segments[2] === "approvals" &&
      segments[3] &&
      segments[4] === "resolve"
    ) {
      const approvalId = segments[3];
      const body = resolveApprovalRequestSchema.parse(await readJson(request));
      const result = await resolveApproval(approvalId, body);
      return sendJson(response, 200, result);
    }

    if (
      method === "POST" &&
      segments[0] === "internal" &&
      segments[1] === "compute" &&
      segments[2] === "sessions" &&
      segments[3] &&
      segments[4] === "heartbeat"
    ) {
      const sessionId = segments[3];
      const body = heartbeatComputeSessionRequestSchema.parse(await readJson(request));
      const session = await heartbeatComputeSession(sessionId, body.reason);
      return sendJson(response, 200, { session });
    }

    if (
      method === "GET" &&
      segments[0] === "internal" &&
      segments[1] === "compute" &&
      segments[2] === "sessions" &&
      segments[3] &&
      segments[4] === "artifacts"
    ) {
      const sessionId = segments[3];
      const artifacts = await listSessionArtifacts(sessionId);
      return sendJson(response, 200, artifacts);
    }

    if (
      method === "GET" &&
      segments[0] === "internal" &&
      segments[1] === "compute" &&
      segments[2] === "sessions" &&
      segments[3] &&
      segments[4] === "approvals"
    ) {
      const sessionId = segments[3];
      const approvals = await listSessionApprovals(sessionId);
      return sendJson(response, 200, approvals);
    }

    if (
      method === "GET" &&
      segments[0] === "internal" &&
      segments[1] === "compute" &&
      segments[2] === "sessions" &&
      segments[3] &&
      segments.length === 4
    ) {
      const sessionId = segments[3];
      if (!sessionId) {
        return sendJson(response, 400, { error: "missing_session_id" });
      }
      const session = await getComputeSession(sessionId);
      return sendJson(response, 200, { session });
    }

    if (method === "POST" && url.pathname.endsWith("/terminate")) {
      const sessionId = segments.at(-2);
      if (!sessionId) {
        return sendJson(response, 400, { error: "missing_session_id" });
      }
      const body = terminateComputeSessionRequestSchema.parse(await readJson(request));
      const session = await terminateComputeSession(sessionId, body.reason);
      return sendJson(response, 200, { session });
    }

    return sendJson(response, 404, { error: "not_found" });
  } catch (error) {
    const publicError = toPublicBrokerError(error);
    if (publicError.logPrivateDetail) {
      console.error("compute_broker_request_failed", error);
    }
    return sendJson(response, publicError.statusCode, { error: publicError.code });
  }
});

server.listen(computeBrokerConfig.port, "0.0.0.0", () => {
  console.log(`compute-broker listening on http://0.0.0.0:${computeBrokerConfig.port}`);
});

const sandboxCleanupTimer = startSandboxLeaseCleanupLoop({
  intervalMs: computeBrokerConfig.sandboxLifecycle.cleanupIntervalMs,
  idleStopMinutes: computeBrokerConfig.sandboxLifecycle.idleStopMinutes,
});
const stopSandboxProviderOperationQuarantineLoop = startSandboxProviderOperationQuarantineLoop({
  intervalMs: computeBrokerConfig.sandboxLifecycle.cleanupIntervalMs,
});

const pythonRecovery = await import("./isolated-python/broker-execution");
let pythonRecoveryRunning = false;
const pythonRecoveryTimer = setInterval(() => {
  if (pythonRecoveryRunning) return;
  pythonRecoveryRunning = true;
  void pythonRecovery.reconcilePythonExecutions().catch(() => console.error("isolated_python_recovery_failed"))
    .finally(() => { pythonRecoveryRunning = false; });
}, 30000);
pythonRecoveryTimer.unref();
const stopApprovedExecutionLoop = startApprovedExecutionLoop();
// A local restore can contain bindings owned by real external services.
const stopMcpCatalogRefreshLoop =
  process.env.NODE_ENV === "development" && process.env.LOCAL_DISABLE_MCP_REFRESH === "1"
    ? () => {}
    : startMcpCatalogRefreshLoop({ intervalMs: computeBrokerConfig.mcpCatalogRefreshIntervalMs });
let backgroundLoopsStopped = false;

export function stopComputeBrokerBackgroundLoops() {
  if (backgroundLoopsStopped) return;
  backgroundLoopsStopped = true;
  clearInterval(sandboxCleanupTimer);
  clearInterval(pythonRecoveryTimer);
  stopSandboxProviderOperationQuarantineLoop();
  stopApprovedExecutionLoop();
  stopMcpCatalogRefreshLoop();
}

server.once("close", stopComputeBrokerBackgroundLoops);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    stopComputeBrokerBackgroundLoops();
    server.close((error) => {
      if (error) {
        console.error("compute_broker_shutdown_failed", error);
        process.exitCode = 1;
      }
    });
  });
}

function isAuthorized(authorizationHeader: string | undefined): boolean {
  if (!authorizationHeader?.startsWith("Bearer ")) {
    return false;
  }

  return authorizationHeader.slice("Bearer ".length) === computeBrokerConfig.internalToken;
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buffer.byteLength;
    if (totalBytes > 15 * 1024 * 1024) throw new Error("request_body_too_large");
    chunks.push(buffer);
  }

  if (!chunks.length) {
    return {};
  }

  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function sendJson(
  response: ServerResponse<IncomingMessage>,
  statusCode: number,
  payload: unknown,
) {
  response.statusCode = statusCode;
  response.setHeader("content-type", "application/json; charset=utf-8");
  if (response.req.method === "HEAD") {
    response.end();
    return;
  }

  response.end(JSON.stringify(payload));
}
