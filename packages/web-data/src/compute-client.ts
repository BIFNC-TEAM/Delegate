import type {
  CreateComputeSessionResponse,
  ExecuteToolResponse,
  ResolveApprovalResponse,
  ToolExecutionRequest,
} from "@delegate/compute-protocol";
import { actionIdentityErrorCodes } from "@delegate/runtime";

export class ComputeBrokerError extends Error {
  constructor(
    readonly code: string,
    readonly statusCode: number,
    readonly publicMessage: string,
  ) {
    super(publicMessage);
    this.name = "ComputeBrokerError";
  }
}

const publicBrokerErrors: Record<string, { statusCode: number; message: string }> = {
  mcp_provider_scope_changed: { statusCode: 403, message: "This provider observation is no longer authorized." },
  mcp_provider_status_unsupported: { statusCode: 409, message: "This provider has no verified outcome-query contract; the result remains unknown." },
  ...Object.fromEntries(actionIdentityErrorCodes.map(code => [code, { statusCode: 409, message: "The recorded action conflicts with this request or is unresolved. Inspect the existing receipt before further actions." }])),
  generation_execution_in_progress: {
    statusCode: 409,
    message: "This delegated execution is still in progress.",
  },
  generation_execution_request_mismatch: {
    statusCode: 409,
    message: "This delegated execution does not match the claimed request.",
  },
  generation_execution_context_mismatch: {
    statusCode: 409,
    message: "This delegated execution context is no longer current.",
  },
  generation_work_lease_lost: {
    statusCode: 409,
    message: "This delegated execution lease is no longer current.",
  },
  compute_execution_claim_lost: {
    statusCode: 409,
    message: "This compute execution is now owned by a newer recovery attempt.",
  },
  compute_execution_claim_missing: {
    statusCode: 409,
    message: "This compute execution does not have a valid execution claim.",
  },
  approval_request_not_found: {
    statusCode: 404,
    message: "Approval request not found.",
  },
  approval_request_domain_mismatch: {
    statusCode: 409,
    message: "Approval request does not belong to this capability.",
  },
  approval_request_already_resolved: {
    statusCode: 409,
    message: "Approval is no longer pending.",
  },
  approval_request_expired: {
    statusCode: 409,
    message: "Approval request has expired.",
  },
  approval_request_execution_missing: {
    statusCode: 409,
    message: "The approval execution is no longer available.",
  },
  approval_request_execution_not_blocked: {
    statusCode: 409,
    message: "The approval execution state changed. Refresh and retry.",
  },
  approval_request_payload_changed: {
    statusCode: 409,
    message: "The approval request changed. Refresh and retry.",
  },
  invalid_json: {
    statusCode: 400,
    message: "The compute broker received invalid JSON.",
  },
  invalid_request: {
    statusCode: 400,
    message: "The compute broker rejected the request.",
  },
  sandbox_input_integrity_failed: {
    statusCode: 502,
    message: "The sandbox could not verify the uploaded input file.",
  },
};

export async function createAudienceComputeSession(input: {
  representativeId: string;
  contactId: string;
  conversationId: string;
  generationRunId?: string;
  generationWorkLease?: {
    outboxId: string;
    leaseAttempt: number;
  };
  subagentId: "compute-agent" | "browser-agent";
  requestedCapabilities: ToolExecutionRequest["capability"][];
  reason: string;
  requestedBaseImage?: string;
}) {
  return callComputeBroker<CreateComputeSessionResponse>("/internal/compute/sessions", {
    method: "POST",
    body: JSON.stringify({
      representativeId: input.representativeId,
      contactId: input.contactId,
      conversationId: input.conversationId,
      ...(input.generationRunId ? { generationRunId: input.generationRunId } : {}),
      ...(input.generationWorkLease
        ? { generationWorkLease: input.generationWorkLease }
        : {}),
      subagentId: input.subagentId,
      requestedBy: "audience",
      requestedCapabilities: input.requestedCapabilities,
      reason: input.reason,
      ...(input.requestedBaseImage ? { requestedBaseImage: input.requestedBaseImage } : {}),
    }),
  });
}

export async function getAudienceCodeExecutionPreflight(sessionId: string) {
  const { codeExecutionPreflightResponseSchema } = await import("@delegate/compute-protocol");
  return codeExecutionPreflightResponseSchema.parse(await callComputeBroker<unknown>(
    `/internal/compute/sessions/${encodeURIComponent(sessionId)}/code-preflight`, { method: "GET" },
  ));
}

export async function executeAudienceTool(sessionId: string, request: ToolExecutionRequest) {
  // Older brokers strip unknown schema fields. Verify support before sending a
  // V2 operation, so an old broker cannot silently create an unresumable wait.
  if (request.rejectApprovalWait || request.v2Approval) {
    const features = await callComputeBroker<{ rejectApprovalWait?: number; v2Approval?: number }>("/internal/compute/features", {
      method: "GET", signal: AbortSignal.timeout(5_000),
    });
    if (features.rejectApprovalWait !== 1 || (request.v2Approval && features.v2Approval !== 1)) throw new ComputeBrokerError("broker_approval_guard_unavailable", 409, "The compute service does not support this execution policy.");
  }
  return callComputeBroker<ExecuteToolResponse>(
    `/internal/compute/sessions/${sessionId}/executions`,
    { method: "POST", body: JSON.stringify(request) },
  );
}
export async function queryAudienceToolProviderOutcome(input: { sessionId: string; executionId: string; audienceIdentityId: string }) {
  return callComputeBroker<{ executionId: string; state: string; providerReportedState: string; observedAt: string; observationOnly: true }>(
    `/internal/compute/sessions/${encodeURIComponent(input.sessionId)}/executions/${encodeURIComponent(input.executionId)}/provider-outcome`,
    { method: "POST", body: JSON.stringify({ audienceIdentityId: input.audienceIdentityId }) });
}

export async function uploadAudienceComputeInput(sessionId: string, input: {
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  checksum: string;
  base64: string;
}) {
  return callComputeBroker<{
    fileName: string;
    sandboxPath: string;
    mimeType: string;
    sizeBytes: number;
    checksum: string;
    transferDurationMs: number;
    provider: "docker" | "daytona" | "tencent";
  }>(`/internal/compute/sessions/${sessionId}/inputs`, {
    method: "POST",
    // Deliberately project the wire contract. Attachment records also carry a
    // database id, and forwarding that extra field would be rejected by the
    // Broker's strict input schema before any sandbox lease is started.
    body: JSON.stringify({
      fileName: input.fileName,
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
      checksum: input.checksum,
      base64: input.base64,
    }),
  });
}

export async function resolveComputeApproval(
  approvalId: string,
  input: { resolution: "approved" | "rejected"; resolvedBy?: string; decisionNote?: string },
) {
  return callComputeBroker<ResolveApprovalResponse>(
    `/internal/compute/approvals/${approvalId}/resolve`,
    { method: "POST", body: JSON.stringify(input) },
  );
}

export async function callComputeBroker<T>(pathname: string, init: RequestInit): Promise<T> {
  const baseUrl = (process.env.COMPUTE_BROKER_URL?.trim() || "http://localhost:4010").replace(
    /\/$/,
    "",
  );
  const internalToken = process.env.COMPUTE_BROKER_INTERNAL_TOKEN?.trim();
  if (!internalToken) throw new Error("COMPUTE_BROKER_INTERNAL_TOKEN is not configured.");

  const response = await fetch(`${baseUrl}${pathname}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${internalToken}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
    cache: "no-store",
  });
  const payload = (await response.json().catch(() => ({}))) as { error?: unknown };
  if (!response.ok) {
    const code = typeof payload.error === "string" ? payload.error : "";
    const classified = publicBrokerErrors[code];
    if (!classified) {
      throw new ComputeBrokerError(
        "compute_broker_upstream_error",
        502,
        "The compute service is temporarily unavailable.",
      );
    }
    throw new ComputeBrokerError(
      code,
      classified.statusCode,
      classified.message,
    );
  }
  return payload as T;
}
