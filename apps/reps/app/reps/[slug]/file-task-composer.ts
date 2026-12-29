import { requestedFileOperations, fileAnswerMatches, type FileField } from "@delegate/web-data/file-task-fields";
import { isRequestConfirmationText } from "./request-text-confirmation";

export type FileOperation = "mean" | "weekly" | "count" | "edges";
export type FileTask = {
  id: string;
  fileName: string;
  requestText?: string;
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

export function resolveVisibleFileTask(tasks: FileTask[], selected: string) {
  return tasks.find(t => t.id === selected)
    ?? tasks.find(t => t.current && t.status === "waiting_user")
    ?? tasks.find(t => t.current)
    ?? tasks[0];
}

export function isCsv(file: Pick<File, "name" | "type">) {
  return /\.csv$/i.test(file.name) || file.type.toLowerCase() === "text/csv";
}

export type UploadAvailability = Awaited<ReturnType<typeof import("@delegate/web-data").getFileUploadAvailability>>;

export function csvUploadState(
  files: Pick<File, "size">[],
  authenticated: boolean,
  taskList: { invalid: boolean; upload?: UploadAvailability | undefined; tasks?: FileTask[] | undefined },
) {
  if (!authenticated) return "sign_in";
  if (taskList.invalid) return "session_changed";
  if (files.length > 1) return "single";
  if (files[0] && files[0].size > 1024 * 1024) return "too_large";
  if (!taskList.tasks) return "unavailable";
  if (!taskList.upload) return "checking";
  if (taskList.upload === "disabled") return "compute_disabled";
  return taskList.upload;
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

export type FileDraft = { text: string; questions: FileTask[]; needsChoice: boolean };

// A question may become visible halfway through typing. Remember the first
// match even if a later poll removes it. A poll alone cannot authorize an
// answer that was already in the input before the question appeared.
export function trackFileDraft(previous: FileDraft | null, draft: string, visible: FileTask[]): FileDraft | null {
  const text = draft.trim();
  if (!text) return null;
  if (!previous) return {text, questions: visible, needsChoice: false};
  if (match(text, previous.questions).kind !== "chat") {
    return {...previous, text};
  }
  const matched = match(text, visible).kind !== "chat";
  return {
    text,
    questions: matched || !previous.questions.length ? visible : previous.questions,
    needsChoice: matched && text === previous.text,
  };
}

// Decide whether we need input data independently of whether the request
// can be executed as one operation. An explanation may be a second request.
export function needsFileSelection(text: string) {
  if (!/csv|文件|附件|这份|那份|上次|刚才|\bfiles?\b|\battachments?\b/iu.test(text)
    || !requestedFileOperations(text).length) return false;
  if (/这份|那份|这个文件|我的文件|刚才|上次|已上传|\b(?:this|that|my|uploaded)\b/iu.test(text)
    || /多少(?:行|条)|几(?:行|条)|是多少|\bhow many (?:rows|records)\b/iu.test(text)) return true;

  // A request to explain a result does not change the preceding command.
  // Conversely, "求平均值的公式是什么" asks about the method even though
  // the sentence starts with a verb.
  const primary = text.split(/(?:并且?|再|然后|同时|[，,;；]|\band\b)\s*(?:请|帮我|给出)?(?:解释|说明|告诉|分析|explain\b|describe\b)/iu, 1)[0]!.trim();
  const asksAboutMethod = /怎么|如何|为什么|为何|什么意思|什么是|是什么|定义|原理|公式|计算方法|计算方式|哪[个种项]|是否|注意什么|有(?:什么|何|哪些)(?:不同|区别|差异)|\b(?:why|how|which|difference|what (?:is|are))\b/iu;
  if (asksAboutMethod.test(primary)) return false;

  const operation = primary.search(/计算|统计|求|算出|读取|生成|做周报|(?:请|帮我|用(?:附件|文件|CSV))算|\b(?:calculate|compute|find|generate|count)\b/iu);
  const explanation = primary.search(/解释|区别|差异|不同|\bexplain\b/iu);
  if (explanation >= 0 && (operation < 0 || explanation < operation)) return false;
  if (operation >= 0) return true;
  return !/(?:[?？]|[吗呢][。！!]?)$/u.test(primary);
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
  if (before.kind === "answer" && latest.some(t => t.id === before.taskId && t.status === "expired")) {
    return {kind:"expired", taskId:before.taskId} as const;
  }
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
