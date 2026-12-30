import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { V2_SYSTEM_PROMPT, v2ReferenceSystemPrompt } from "./prompt";
import { V2Error } from "./types";

const digest = (activation: string, content: string) =>
  createHash("sha256").update(activation + "\n" + content).digest("hex");

// V2 cannot admit more than 512,000 bytes including the rest of the request.
const maximumReleaseBytes = 512_000;

function validateBody(content: string) {
  if (content.includes("\0") || content.includes("<!-- delegate-system-")) throw new V2Error("context_unavailable");
  return v2ReferenceSystemPrompt(content);
}

/** Deployment-side staging only. The activation is new even when restoring old text. */
export function preparePlatformSystemRelease(activation: string, content: string): string {
  if (!/^[1-9]\d{0,19}$/u.test(activation)) throw new Error("invalid_activation");
  validateBody(content);
  const file = `<!-- delegate-system-v1 ${activation} ${digest(activation, content)} -->\n${content}`;
  if (Buffer.byteLength(file) > maximumReleaseBytes) throw new Error("system_prompt_too_long");
  return file;
}

/** The release directory is controlled by the deployment, never by a workspace or a model. */
function readRelease(directory: string) {
  if (!isAbsolute(directory)) throw new V2Error("context_unavailable");
  const fd = openSync(join(directory, "SYSTEM.md"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maximumReleaseBytes) throw new V2Error("context_unavailable");
    const file = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(fd));
    const header = /^<!-- delegate-system-v1 ([1-9]\d{0,19}) ([0-9a-f]{64}) -->\n/u.exec(file);
    if (!header) throw new V2Error("context_unavailable");
    const content = file.slice(header[0].length);
    const revision = digest(header[1]!, content);
    if (revision !== header[2]) throw new V2Error("context_unavailable");
    return { revision, content };
  } finally {
    closeSync(fd);
  }
}

/** Read afresh both for admission and synchronously just before dispatch.
 * A configured deployment never falls back to the build's local policy. */
export function readPlatformSystemPrompt(referenceProtocol = false): { revision: string; content: string } {
  try {
    const directory = process.env.DELEGATE_PLATFORM_SYSTEM_DIR;
    const { revision, content } = directory === undefined
      ? { revision: digest("0", V2_SYSTEM_PROMPT), content: V2_SYSTEM_PROMPT }
      : readRelease(directory);
    const reference = validateBody(content);
    return { revision, content: referenceProtocol ? reference : content };
  } catch {
    // Do not include file paths, the document, or the underlying I/O error.
    throw new V2Error("context_unavailable");
  }
}
