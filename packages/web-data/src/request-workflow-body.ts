import { ServiceRequestError } from "./service-request-contract";

const MAX_REQUEST_BODY_BYTES = 128 * 1024;

async function readRequestWorkflowBody(request: Request): Promise<string> {
  const mediaType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "application/json" && !/^application\/[\w!#$%&'*+.^`|~-]+\+json$/.test(mediaType ?? "")) {
    throw new ServiceRequestError("unsupported_media_type", 415);
  }

  const contentLength = request.headers.get("content-length");
  if (contentLength && /^\d+$/.test(contentLength) && Number(contentLength) > MAX_REQUEST_BODY_BYTES) {
    throw new ServiceRequestError("payload_too_large", 413);
  }
  if (!request.body) return "";

  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > MAX_REQUEST_BODY_BYTES) {
        void reader.cancel().catch(() => {});
        throw new ServiceRequestError("payload_too_large", 413);
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

export async function parseRequestWorkflowJson(request: Request): Promise<unknown> {
  const body = await readRequestWorkflowBody(request);
  try {
    return JSON.parse(body);
  } catch (error) {
    if (error instanceof SyntaxError) throw new ServiceRequestError("invalid_json", 400);
    throw error;
  }
}
