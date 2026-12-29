import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";

import {
  DELEGATE_AUDIENCE_AUTH_SESSION_COOKIE,
  DELEGATE_REPRESENTATIVES_APP_SESSION_COOKIE,
  LEGACY_DELEGATE_AUTH_SESSION_COOKIE,
  FileTaskError,
  PublicChatRateLimitError,
  buildWebConversationThreadId,
  changeFileTask,
  enforcePublicChatNetworkAdmission,
  enforcePublicChatPrincipalAdmission,
  fileTaskCommandSchema,
  getFileUploadAvailability,
  getPublicRepresentativeAccess,
  inspectCsv,
  listFileTasks,
  readDelegateAuthSessionSecret,
  resolveWebAudienceContact,
  resolveWebAudienceConversation,
  submitFileTask,
  writeArtifactObject,
  type FileActor,
  type PublicAudiencePrincipal,
} from "@delegate/web-data";
import { resolveRepresentativePublicBaseUrl } from "../../public-auth";
import { resolvePublicChatClientAddress } from "../../public-client-address";
import {
  assertPublicAudienceResourceOwner,
  publicAudiencePrincipalErrorStatus,
  resolvePublicAudienceRequestPrincipal,
} from "../../public-principal";

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_COMMAND_BYTES = 64 * 1024;
const uploadFields = new Set(["action", "session", "requestId", "text", "file"]);
type Context = { params: Promise<{ slug: string }> };

class InputError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
  ) {
    super(code);
  }
}

function reply(data: unknown, status = 200) {
  return NextResponse.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
}

// Bind a tab's actions to the login that supplied its task list. This opaque
// value never replaces revalidation of the signed session and identity link.
function sessionBinding(
  slug: string,
  principal: PublicAudiencePrincipal,
  jar: Awaited<ReturnType<typeof cookies>>,
) {
  return createHmac("sha256", readDelegateAuthSessionSecret())
    .update(
      JSON.stringify([
        "public-file-tasks/v1",
        slug,
        principal.audienceId,
        principal.audienceIdentityId,
        principal.sourceIdentityLinkId,
        jar.get(DELEGATE_REPRESENTATIVES_APP_SESSION_COOKIE)?.value,
        jar.get(DELEGATE_AUDIENCE_AUTH_SESSION_COOKIE)?.value ??
          jar.get(LEGACY_DELEGATE_AUTH_SESSION_COOKIE)?.value,
      ]),
    )
    .digest("hex");
}

function requireBinding(value: unknown, expected: string) {
  if (
    typeof value !== "string" ||
    !/^[a-f0-9]{64}$/.test(value) ||
    !timingSafeEqual(Buffer.from(value), Buffer.from(expected))
  ) {
    throw new InputError("session_changed", 401);
  }
}

// Avoid request.formData() buffering arbitrary bytes before the size check.
// Enforce the same cap for chunked uploads or an incorrect Content-Length.
async function boundedBody(request: Request, limit: number) {
  if (Number(request.headers.get("content-length")) > limit) throw new InputError("too_large", 413);
  const reader = request.body?.getReader();
  if (!reader) throw new InputError("invalid_request", 400);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        void reader.cancel().catch(() => {});
        throw new InputError("too_large", 413);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new Response(Buffer.concat(chunks), {
    headers: { "content-type": request.headers.get("content-type")! },
  });
}

async function parseInput(request: Request, session: string) {
  const type = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (type === "application/json") {
    const body = await boundedBody(request, MAX_COMMAND_BYTES);
    const data = await body.json().catch(() => null);
    if (!data || typeof data !== "object" || Array.isArray(data))
      throw new InputError("invalid_request", 400);
    const { session: submitted, ...command } = data;
    requireBinding(submitted, session);
    const parsed = fileTaskCommandSchema.safeParse(command);
    if (!parsed.success) throw new InputError("invalid_request", 400);
    return parsed.data;
  }

  if (type !== "multipart/form-data") throw new InputError("unsupported_media_type", 415);
  const body = await boundedBody(request, MAX_FILE_BYTES + MAX_COMMAND_BYTES);
  const form = await body.formData().catch(() => null);
  if (!form || form.get("action") !== "upload") throw new InputError("invalid_request", 400);
  for (const key of form.keys()) {
    if (!uploadFields.has(key) || form.getAll(key).length !== 1) throw new InputError("invalid_request", 400);
  }
  requireBinding(form.get("session"), session);
  const file = form.get("file");
  const requestId = form.get("requestId");
  const text = form.get("text") ?? "";
  if (
    !file ||
    typeof file === "string" ||
    !file.name.trim() ||
    file.name.length > 180 ||
    /[\\/\u0000-\u001f\u007f]/u.test(file.name) ||
    (!/\.csv$/i.test(file.name) && file.type.toLowerCase() !== "text/csv") ||
    typeof requestId !== "string" ||
    !/^[a-zA-Z0-9:_-]{1,128}$/.test(requestId) ||
    typeof text !== "string" ||
    text.length > 4000 ||
    text.includes("\u0000")
  ) {
    throw new InputError("invalid_request", 400);
  }
  if (file.size > MAX_FILE_BYTES) throw new InputError("too_large", 413);
  return { action: "upload" as const, file, requestId, text };
}

async function upload(
  actor: FileActor,
  slug: string,
  principal: PublicAudiencePrincipal,
  input: { file: File; requestId: string; text: string },
) {
  // The signed request passed admission. Reject a known denial before creating
  // a visitor contact or thread. submitFileTask still rechecks the locked scope.
  const availability = await getFileUploadAvailability(slug);
  if (availability === "disabled") throw new InputError("compute_disabled", 403);
  if (availability !== "preparation_only") throw new InputError("unavailable", 503);

  // Inspect only this request's bounded payload. No stored file or thread
  // is read until the authenticated visitor supplies a valid CSV.
  const bytes = Buffer.from(await input.file.arrayBuffer());
  let columns;
  try {
    columns = inspectCsv(bytes);
  } catch {
    throw new InputError("invalid_csv", 422);
  }

  const { representativeId } = actor;
  const { audienceId } = principal;
  const contact = await resolveWebAudienceContact({ representativeId, representativeSlug: slug, audienceId });
  assertPublicAudienceResourceOwner(principal, contact.audienceIdentityId);
  const conversation = await resolveWebAudienceConversation({
    representativeId,
    contactId: contact.id,
    audienceId,
  });
  assertPublicAudienceResourceOwner(principal, conversation.audienceIdentityId);

  const objectKey = `file-task-inputs/${randomUUID()}`;
  // Only the winning request writes an object. A transaction outcome may be
  // ambiguous after a disconnect, so never delete this key on a generic error.
  return submitFileTask(
    actor,
    {
      conversationId: conversation.id,
      requestId: input.requestId,
      text: input.text,
      fileName: input.file.name,
      objectKey,
      columns,
      sizeBytes: bytes.length,
      checksum: createHash("sha256").update(bytes).digest("hex"),
    },
    () => writeArtifactObject({ objectKey, body: bytes, contentType: "text/csv" }),
  );
}

async function handle(request: Request, context: Context) {
  try {
    const origin = request.headers.get("origin");
    const site = request.headers.get("sec-fetch-site");
    if (
      (site && site !== "same-origin") ||
      (origin && origin !== resolveRepresentativePublicBaseUrl(request).origin)
    ) {
      return reply({ code: "forbidden" }, 403);
    }
    if (!process.env.DATABASE_URL?.trim()) return reply({ code: "unavailable" }, 503);
    if (request.method === "POST") {
      await enforcePublicChatNetworkAdmission({ clientAddress: resolvePublicChatClientAddress(request) });
    }
    const { slug } = await context.params;
    const jar = await cookies();
    const auth = await resolvePublicAudienceRequestPrincipal({
      representativeSlug: slug,
      cookieStore: jar,
      authenticatedRead: true,
    });
    const principal = auth?.principal;
    if (!auth || principal?.mode !== "authenticated" || !principal.sourceIdentityLinkId) {
      return reply({ code: "authentication_required" }, 401);
    }
    const runtime = await getPublicRepresentativeAccess(slug);
    if (runtime.status !== "available") return reply({ code: "not_found" }, 404);
    const actor: FileActor = {
      representativeId: runtime.setup.id,
      identityId: principal.audienceIdentityId,
      linkId: principal.sourceIdentityLinkId,
      thread: buildWebConversationThreadId(principal.audienceId),
      revalidate: auth.revalidate,
    };
    const session = sessionBinding(slug, principal, jar);
    if (request.method === "GET") {
      const query = new URL(request.url).searchParams;
      const tasks = await listFileTasks(actor, query.get("recover") === "1");
      // Avoid loading authority on every background poll. A failed upload
      // check must not prevent reading or cancelling an existing task.
      const upload = query.get("upload") === "1"
        ? await getFileUploadAvailability(slug).catch(() => "unavailable")
        : undefined;
      await auth.revalidate();
      return reply({ tasks, session, upload });
    }

    const input = await parseInput(request, session);
    await auth.revalidate();
    await enforcePublicChatPrincipalAdmission({
      representativeId: actor.representativeId,
      audienceIdentityId: actor.identityId,
      operation: input.action === "cancel" ? "task_control" : "new_message",
    });
    const task =
      input.action === "upload"
        ? await upload(actor, slug, principal, input)
        : await changeFileTask(actor, input);
    await auth.revalidate();
    return reply({ task, session });
  } catch (error) {
    if (publicAudiencePrincipalErrorStatus(error)) return reply({ code: "authentication_required" }, 401);
    if (error instanceof PublicChatRateLimitError) {
      const result = reply({ code: "rate_limited" }, 429);
      result.headers.set("Retry-After", String(error.retryAfterSeconds));
      return result;
    }
    if (error instanceof InputError) return reply({ code: error.code }, error.status);
    if (error instanceof Error && error.message === "unsupported_csv_operation") {
      return reply({ code: "unsupported_csv_operation" }, 422);
    }
    if (error instanceof FileTaskError) {
      const statuses = {
        not_found: 404,
        blocked: 403,
        conflict: 409,
        invalid_answer: 422,
        credit_required: 402,
      };
      return reply({ code: error.code }, statuses[error.code]);
    }
    return reply({ code: "unavailable" }, 503);
  }
}

export { handle as GET, handle as POST };
