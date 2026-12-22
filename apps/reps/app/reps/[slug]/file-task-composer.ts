import { fileAnswerMatches, type FileField } from "@delegate/web-data/file-task-fields";
import { isRequestConfirmationText } from "./request-text-confirmation";

export type FileOperation = "mean" | "weekly" | "count" | "edges";
export type FileTask = {
  id: string;
  fileName: string;
  createdAt: string;
  status: "uploaded" | "waiting_user" | "queued" | "processing" | "unavailable" | "expired" |
    "restarted" | "cancelled" | "paused" | "version_changed" | "credit_required" | "blocked";
  operation: FileOperation | null;
  version: number;
  revision: number;
  publicationChanged?: boolean;
  fields: FileField[];
  confirmed: Record<string,string>;
  deadline: string | null;
  human: boolean;
  current: boolean;
};

export function isCsv(file: Pick<File, "name" | "type">) {
  return /\.csv$/i.test(file.name) || file.type.toLowerCase() === "text/csv";
}

function match(text: string, tasks: FileTask[]) {
  const waiting = tasks.filter(task => task.current && task.status === "waiting_user" && !task.human);
  if (isRequestConfirmationText(text) && waiting.length) return {kind:"choose"} as const;
  const answers = waiting.filter(task => fileAnswerMatches(task.fields, text));
  if (answers.length > 1) return {kind:"choose"} as const;
  const task = answers[0];
  if (task) return {kind:"answer", taskId:task.id, version:task.version} as const;
  return {kind:"chat"} as const;
}

// Confirmations must always check both domains. Unrelated chat does not
// depend on the file endpoint being available.
export function shouldCheckFileInput(text: string, shown: FileTask[] | null, previous: FileTask[] | null = null) {
  shown ??= previous;
  if (isRequestConfirmationText(text)) return true;
  if (shown) return match(text, shown).kind !== "chat";
  // No binding has loaded yet. Questions cannot be parsed as file answers.
  return !/[?？]/u.test(text) && !/^(?:你好|您好|嗨|hello|hi|hey)[！!。.]?$/iu.test(text.trim());
}

// A refresh can invalidate what the visitor saw. Never silently bind their reply
// to another tab's newer question or pass a stale answer into ordinary chat.
export function routeFileInput(text: string, shown: FileTask[] | null, latest = shown) {
  if (!shown || !latest) return {kind:"unavailable"} as const;
  const before = match(text, shown);
  const after = match(text, latest);
  if (before.kind !== after.kind || (before.kind === "answer" && after.kind === "answer"
    && (before.taskId !== after.taskId || before.version !== after.version))) {
    return {kind:"choose"} as const;
  }
  return after;
}

// Keep only an opaque key and a fingerprint for unacknowledged requests. Neither
// task contents nor credentials are persisted by the page.
export async function fileRequestKey(
  storage: Pick<Storage,"getItem"|"setItem"|"removeItem">, session: string,
  parts: Array<string|number>, file?: Blob,
) {
  const payload = new Blob([JSON.stringify([session, ...parts]), ...(file ? [file] : [])]);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", await payload.arrayBuffer()));
  const key = "delegate:file-task:" + Array.from(hash, byte => byte.toString(16).padStart(2,"0")).join("");
  const id = storage.getItem(key) || crypto.randomUUID();
  storage.setItem(key,id);
  return { id, acknowledge() { if (storage.getItem(key) === id) storage.removeItem(key); } };
}
