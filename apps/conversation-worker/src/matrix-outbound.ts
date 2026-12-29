import type { ConversationWorkerConfig } from "./config";
import {
  checkFollowUpBeforeDispatch,
  FollowUpDispatchSkippedError,
  type FollowUpLease,
  GenerationMemoryDeliveryBlockedError,
  GenerationPlanDeliverySupersededError,
  getMatrixRoomSecuritySnapshot,
  isolateMatrixConversationRoom,
  withActiveMatrixRepresentativeChannelFence,
  withGenerationMessageProviderDeliveryFence,
  type GenerationMessageDeliveryAdmission,
} from "@delegate/web-data";

export async function sendMatrixRepresentativeMessage(input: {
  config: ConversationWorkerConfig;
  conversationId: string;
  roomId: string;
  senderUserId: string;
  deliveryId: string;
  senderMode: "ai" | "human_operator";
  expectedEndpointLifecycleRevision: number;
  generationRunId?: string;
  generationDelivery?: {
    runId: string;
    outboxId: string;
    leaseAttempt: number;
    outputMessageId: string;
    deliveryAdmission: GenerationMessageDeliveryAdmission;
  };
  followUp?: FollowUpLease;
  onProviderRequestStart?: () => void;
  onProviderAccepted?: (externalMessageId: string) => void;
  text: string;
}) {
  if (!input.config.matrixHomeserverUrl || !input.config.matrixApplicationServiceToken) {
    throw new Error("Matrix outbound delivery is not configured.");
  }

  const snapshot = await assertMatrixOutboundRoomSafe({
    config: input.config,
    conversationId: input.conversationId,
    roomId: input.roomId,
    senderUserId: input.senderUserId,
  });

  const transactionId = `delegate-${input.deliveryId}`;
  const url = new URL(
    `/_matrix/client/v3/rooms/${encodeURIComponent(input.roomId)}/send/m.room.message/${encodeURIComponent(transactionId)}`,
    input.config.matrixHomeserverUrl,
  );
  url.searchParams.set("user_id", input.senderUserId);

  if (!snapshot.representativeId) {
    throw new Error("Matrix room has no active representative channel.");
  }
  if (!snapshot.audienceMatrixUserId) {
    throw new Error("Matrix room has no active audience participant.");
  }
  const fencedDelivery =
    await withActiveMatrixRepresentativeChannelFence(
      {
        representativeId: snapshot.representativeId,
        representativeMatrixUserId: input.senderUserId,
        expectedEndpointLifecycleRevision:
          input.expectedEndpointLifecycleRevision,
        room: {
          roomId: input.roomId,
          conversationId: input.conversationId,
          audienceMatrixUserId:
            snapshot.audienceMatrixUserId,
          requireActiveAudienceProof: true,
        },
      },
      async (tx) => {
        const send = async () => {
          const request = {
            method: "PUT",
            headers: {
              Authorization:
                `Bearer ${input.config.matrixApplicationServiceToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              msgtype: "m.text",
              body: input.text,
              "com.delegate.sender_mode": input.senderMode,
              ...(input.generationRunId
                ? { "com.delegate.generation_run_id": input.generationRunId }
                : {}),
              ...(input.generationDelivery
                ? { "com.delegate.generation_delivery_attempt": input.generationDelivery.leaseAttempt }
                : {}),
            }),
            signal: AbortSignal.timeout(15_000),
          };
          input.onProviderRequestStart?.();
          let response: Response;
          try {
            response = await fetch(url, request);
          } catch (error) {
            throw new MatrixProviderOutcomeUnknownError(error);
          }
          const eventId = await readMatrixDeliveryResponse(response);
          input.onProviderAccepted?.(eventId);
          return eventId;
        };
        if (input.followUp && !await checkFollowUpBeforeDispatch(input.followUp, tx)) {
          return { executed: false as const, reason: "follow_up_skipped" as const };
        }
        if (!input.generationDelivery) {
          return { executed: true as const, value: await send() };
        }
        return withGenerationMessageProviderDeliveryFence(
          tx,
          {
            conversationId: input.conversationId,
            ...input.generationDelivery,
          },
          send,
          externalMessageId => externalMessageId,
        );
      },
    );
  if (!fencedDelivery.executed) {
    throw new Error(
      fencedDelivery.reason === "matrix_channel_lifecycle_changed"
        ? "Matrix channel activation changed before outbound delivery."
        : fencedDelivery.reason === "matrix_room_not_active"
        ? "Matrix room was isolated before outbound delivery."
        : fencedDelivery.reason
            === "matrix_audience_connection_not_verified"
          ? "Matrix audience connection is no longer verified for outbound delivery."
          : "Matrix channel became unavailable before outbound delivery.",
    );
  }
  const providerDelivery = fencedDelivery.value;
  if (!providerDelivery.executed) {
    // The channel transaction must commit the cancellation before callers
    // observe this terminal error.
    if (providerDelivery.reason === "follow_up_skipped") throw new FollowUpDispatchSkippedError();
    if (
      providerDelivery.reason === "turn_plan_superseded_before_delivery"
    ) {
      throw new GenerationPlanDeliverySupersededError();
    }
    throw new GenerationMemoryDeliveryBlockedError();
  }
  return providerDelivery.value;
}

async function readMatrixDeliveryResponse(response: Response) {
  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    if (response.ok) throw new MatrixProviderOutcomeUnknownError(error);
  }
  const data = isRecord(payload) ? payload : {};
  if (!response.ok) {
    const isRateLimited = response.status === 429;
    const errorMessage = typeof data.error === "string" ? data.error : undefined;
    const error = new Error(errorMessage || `Matrix delivery failed with HTTP ${response.status}.`);
    if (response.status < 500 && response.status !== 408 &&
      (errorMessage || (isRateLimited && data.errcode === "M_LIMIT_EXCEEDED"))) {
      const retryAfterMs = isRateLimited ? matrixRetryAfterMs(response, data.retry_after_ms) : undefined;
      throw new MatrixProviderConfirmedRejectionError(error, retryAfterMs);
    }
    throw new MatrixProviderOutcomeUnknownError(error);
  }
  if (typeof data.event_id !== "string" || !data.event_id.trim()) {
    throw new MatrixProviderOutcomeUnknownError(
      new Error("Matrix accepted the request without returning an event id."),
    );
  }
  return data.event_id;
}

function matrixRetryAfterMs(response: Response, legacyDelay: unknown) {
  const retryAfter = response.headers.get("Retry-After");
  if (retryAfter !== null) {
    // RFC 9110 allows either delay-seconds or an HTTP-date.
    const headerDelay = /^\d+$/.test(retryAfter)
      ? Number(retryAfter) * 1_000
      : /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)/.test(retryAfter)
        ? Date.parse(retryAfter.endsWith(" GMT") ? retryAfter : `${retryAfter} GMT`) - Date.now()
        : NaN;
    if (Number.isSafeInteger(headerDelay)) return Math.max(0, headerDelay);
  }
  if (typeof legacyDelay === "number" && Number.isSafeInteger(legacyDelay) && legacyDelay >= 0) {
    return legacyDelay;
  }
  return undefined;
}

export class MatrixProviderOutcomeUnknownError extends Error {
  readonly code = "matrix_provider_outcome_unknown";

  constructor(cause: unknown) {
    super(
      "Matrix provider outcome is unknown; automatic retry is disabled to prevent duplicate delivery.",
      { cause },
    );
    this.name = "MatrixProviderOutcomeUnknownError";
  }
}

class MatrixProviderConfirmedRejectionError extends Error {
  readonly code = "matrix_provider_confirmed_rejection";
  constructor(cause: Error, readonly retryAfterMs?: number) {
    super(cause.message, { cause });
  }
}

async function assertMatrixOutboundRoomSafe(input: {
  config: ConversationWorkerConfig;
  conversationId: string;
  roomId: string;
  senderUserId: string;
}) {
  const homeserverUrl = input.config.matrixHomeserverUrl;
  const applicationServiceToken =
    input.config.matrixApplicationServiceToken;
  if (!homeserverUrl || !applicationServiceToken) {
    throw new Error("Matrix outbound delivery is not configured.");
  }

  const snapshot = await getMatrixRoomSecuritySnapshot(input.roomId);
  if (
    !snapshot
    || snapshot.conversationId !== input.conversationId
    || snapshot.securityState !== "ACTIVE"
    || !snapshot.audienceMatrixUserId
    || snapshot.representativeMatrixUserId !== input.senderUserId
    || snapshot.representativeChannelDesiredState !== "ACTIVE"
  ) {
    throw new Error("Matrix room is not an active verified direct room.");
  }

  const membersUrl = matrixClientUrl({
    homeserverUrl,
    path:
      `/_matrix/client/v3/rooms/${encodeURIComponent(input.roomId)}`
      + "/joined_members",
    senderUserId: input.senderUserId,
  });
  const membersResponse = await matrixFetch(
    membersUrl,
    applicationServiceToken,
  );
  if (!membersResponse.ok) {
    throw new Error("Matrix room membership validation is unavailable.");
  }
  const membersPayload: unknown = await membersResponse.json().catch(
    () => null,
  );
  const joined =
    isRecord(membersPayload) && isRecord(membersPayload.joined)
      ? Object.keys(membersPayload.joined)
      : [];
  const expectedMembers = new Set([
    snapshot.audienceMatrixUserId,
    snapshot.representativeMatrixUserId,
  ]);
  if (
    joined.length !== expectedMembers.size
    || joined.some((member) => !expectedMembers.has(member))
  ) {
    await isolateMatrixConversationRoom({
      roomId: input.roomId,
      reason: "matrix_remote_room_validation_failed",
    });
    throw new Error(
      "Matrix room membership changed; outbound delivery was isolated.",
    );
  }

  const encryptionUrl = matrixClientUrl({
    homeserverUrl,
    path:
      `/_matrix/client/v3/rooms/${encodeURIComponent(input.roomId)}`
      + "/state/m.room.encryption/",
    senderUserId: input.senderUserId,
  });
  const encryptionResponse = await matrixFetch(
    encryptionUrl,
    applicationServiceToken,
  );
  if (encryptionResponse.ok) {
    await isolateMatrixConversationRoom({
      roomId: input.roomId,
      reason: "matrix_room_encrypted",
    });
    throw new Error(
      "Matrix room encryption was enabled; outbound delivery was isolated.",
    );
  }
  if (encryptionResponse.status !== 404) {
    throw new Error("Matrix room encryption validation is unavailable.");
  }
  return snapshot;
}

function matrixClientUrl(input: {
  homeserverUrl: string;
  path: string;
  senderUserId: string;
}) {
  const url = new URL(input.path, input.homeserverUrl);
  url.searchParams.set("user_id", input.senderUserId);
  return url;
}

function matrixFetch(
  url: URL,
  applicationServiceToken: string,
) {
  return fetch(url, {
    headers: {
      Authorization: `Bearer ${applicationServiceToken}`,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(5_000),
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
