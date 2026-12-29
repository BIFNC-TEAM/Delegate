"use client";

import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { isRequestConfirmationText } from "./request-text-confirmation";
import { fileSessionExit } from "./file-session-link";
import { fileRequestKey, isCsv, needsFileSelection, routeFileInput, shouldCheckFileInput, trackFileDraft, type FileDraft, type FileTask, type FileOperation, type UploadAvailability } from "./file-task-composer";

type Snapshot = { session: string; tasks: FileTask[]; upload?: UploadAvailability };
type Action =
  | { action: "upload"; file: File; text: string }
  | { action: "answer"; taskId: string; version: number; choices: Record<string,string>; text: string }
  | { action: "restart"; taskId: string; revision: number }
  | { action: "start"; taskId: string; operation: FileOperation; text?: string }
  | { action: "resume" | "cancel"; taskId: string };

async function encodeAction(command: Action, session: string) {
  if (command.action === "upload") {
    const {file, text} = command;
    const key = await fileRequestKey(sessionStorage, session, ["upload", text, file.name], file);
    const form = new FormData();
    form.set("action", "upload");
    form.set("file", file);
    form.set("text", text);
    form.set("requestId", key.id);
    form.set("session", session);
    return { init: {body:form}, key };
  }
  const key = command.action === "start" || command.action === "restart"
    ? await fileRequestKey(sessionStorage, session, [JSON.stringify(command)]) : undefined;
  return { init: { headers: {"Content-Type":"application/json"},
    body:JSON.stringify({...command, session, requestId:key?.id}) }, key };
}

export function useFileTasks(slug: string, authenticated: boolean, clearDraft: () => void, draft: string, csvPending: boolean) {
  const endpoint = `/reps/${encodeURIComponent(slug)}/chat/file-tasks`;
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [selected, setSelected] = useState("");
  const [invalid, setInvalid] = useState(false);
  const includeHistory = useRef(false);
  const checkUpload = useRef(false);
  const session = useRef("");
  const active = useRef(false);
  const previous = useRef<FileTask[] | null>(null);
  const binding = useRef<FileDraft | null>(null);
  useLayoutEffect(() => {
    binding.current = authenticated && !invalid
      ? trackFileDraft(binding.current, draft, previous.current ?? [])
      : null;
  }, [draft, snapshot, authenticated, invalid]);
  const flight = useRef<AbortController | null>(null);
  const submitting = useRef(false);
  const scope = useRef({endpoint, authenticated});

  const invalidate = useCallback(() => {
    previous.current = null;
    binding.current = null;
    active.current = false;
    flight.current?.abort();
    setSnapshot(null);
    setNotice("");
    setSelected("");
    setBusy(false);
    setInvalid(true);
    clearDraft();
  }, [clearDraft]);

  // A single in-flight operation per tab. A navigation, logout or replacement
  // read invalidates even a response that was already delivered to fetch().
  const read = useCallback(async (controller: AbortController) => {
    const query = new URLSearchParams();
    if (includeHistory.current) query.set("recover", "1");
    if (checkUpload.current) query.set("upload", "1");
    const url = query.size ? endpoint + "?" + query : endpoint;
    const response = await fetch(url, {signal: controller.signal, cache:"no-store"});
    const result = await response.json();
    if (controller.signal.aborted || !active.current) return null;
    if (response.status === 401 || response.status === 403) { invalidate(); return null; }
    if (!response.ok || !result.session || !Array.isArray(result.tasks)) throw Error("unavailable");
    if (session.current && result.session !== session.current) { invalidate(); return null; }
    session.current = result.session;
    if (!includeHistory.current) result.tasks = result.tasks.filter((task: FileTask) => task.current);
    previous.current = result.tasks.filter((task: FileTask) => task.current && task.status === "waiting_user");
    setSnapshot(result);
    return result as Snapshot;
  }, [endpoint, invalidate]);

  const refresh = useCallback(async () => {
    if (!active.current || submitting.current || document.hidden) return;
    flight.current?.abort();
    const controller = new AbortController();
    flight.current = controller;
    try {
      await read(controller);
    } catch {
      if (!controller.signal.aborted) setSnapshot(null);
    }
  }, [read]);

  useLayoutEffect(() => {
    if (scope.current.endpoint !== endpoint || scope.current.authenticated !== authenticated) clearDraft();
    scope.current = {endpoint, authenticated};
    previous.current = null;
    binding.current = null;
    active.current = authenticated;
    session.current = "";
    includeHistory.current = false;
    submitting.current = false;
    setSnapshot(null);
    setInvalid(false);
    setSelected("");
    setBusy(false);
    setNotice("");
    setOpen(false);
    if (!authenticated) return;
    const storage = (event: StorageEvent) => { if (event.key === fileSessionExit) invalidate(); };
    const hide = () => {
      flight.current?.abort();
      submitting.current = false;
      setBusy(false);
      setSnapshot(null);
    };
    const visible = () => document.hidden ? hide() : void refresh();
    window.addEventListener("storage", storage);
    window.addEventListener(fileSessionExit, invalidate);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", refresh);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", visible);
    void refresh();
    return () => {
      active.current = false;
      flight.current?.abort();
      window.removeEventListener("storage", storage);
      window.removeEventListener(fileSessionExit, invalidate);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", refresh);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [authenticated, endpoint, invalidate, refresh, clearDraft]);

  // No file bytes accompany the capability check. Opening a task, selecting
  // a CSV and refocusing this page reuse the signed task list request.
  useLayoutEffect(() => {
    checkUpload.current = csvPending || open;
    if (checkUpload.current) void refresh();
    else setSnapshot(value => value?.upload ? { session: value.session, tasks: value.tasks } : value);
  }, [csvPending, open, refresh]);

  const fast = snapshot?.tasks.some(task => task.status === "queued" || task.status === "processing");
  useLayoutEffect(() => {
    if (!authenticated || invalid) return;
    const timer = window.setInterval(refresh, fast ? 1500 : 7000);
    return () => window.clearInterval(timer);
  }, [authenticated, fast, refresh, invalid]);

  function blockRoute(route: Exclude<ReturnType<typeof routeFileInput>, {kind:"chat" | "answer"}>) {
    if (route.kind === "expired") setSelected(route.taskId);
    setNotice(route.kind);
    setOpen(true);
    return "blocked" as const;
  }

  async function submit(command: Action | {action:"route"; text:string; questions:FileTask[]}): Promise<"submitted"|"blocked"|"chat"> {
    if (!active.current || submitting.current) return "blocked";
    submitting.current = true;
    setBusy(true);
    setNotice("");
    flight.current?.abort();
    const controller = new AbortController();
    flight.current = controller;
    const current = () => !controller.signal.aborted && active.current;
    try {
      if (command.action === "route") {
        const guard = command.questions;
        const latest = await read(controller);
        if (!latest || !current()) return "blocked";
        // Never auto-bind to a task the visitor did not see. On the first
        // read an unrelated message can proceed after checking both domains.
        const route = routeFileInput(command.text, guard, latest.tasks);
        if (route.kind === "chat") return "chat";
        if (route.kind !== "answer") return blockRoute(route);
        command = {action:"answer", taskId:route.taskId, version:route.version, choices:{}, text:command.text};
      }
      if (!snapshot) {
        await read(controller);
        if (current()) { setOpen(true); setNotice("unavailable"); }
        return "blocked";
      }
      if (command.action === "upload" && snapshot.upload !== "preparation_only") return "blocked";
      const {init, key} = await encodeAction(command, snapshot.session);
      if (!current()) return "blocked";
      // A tab can be hidden after the server creates a task but before the
      // verified re-read. Do not pin the previous task through that refresh.
      if (key) setSelected("");
      const response = await fetch(endpoint, {...init,method:"POST",signal:controller.signal,cache:"no-store"});
      const result = await response.json();
      if (!current()) return "blocked";
      if (response.status === 401 || (result.session && result.session !== snapshot.session)) {
        invalidate(); return "blocked";
      }
      // A successful late POST never paints its response directly. Re-read
      // through the current cookie and match its session before changing the UI.
      const latest = await read(controller);
      if (!latest || !current()) return "blocked";
      setOpen(true);
      if (!response.ok || !result.task || result.session !== latest.session) {
        if (key && latest.tasks.some(task => task.id === selected)) setSelected(selected);
        setNotice(result.code || "retry");
        return "blocked";
      }
      key?.acknowledge();
      setSelected(result.task.id);
      if (!latest.tasks.some(t => t.id === result.task.id)) setNotice("recover");
      return "submitted";
    } catch {
      if (current()) {
        setSnapshot(null);
        setOpen(true);
        setNotice("retry");
      }
      return "blocked";
    } finally {
      if (current()) { submitting.current = false; setBusy(false); }
    }
  }

  function compose(text: string, attachments: File[]) {
    if (invalid || !active.current) return "blocked";
    const csv = attachments.find(isCsv);
    if (csv) {
      if (attachments.length > 1 || csv.size > 1024 * 1024) {
        setOpen(true); setNotice("single"); return "blocked";
      }
      return submit({action:"upload", file:csv, text});
    }
    const shown = snapshot?.tasks ?? previous.current;
    const bound = binding.current?.text === text ? binding.current : null;
    const questions = bound?.questions ?? shown;
    if (questions && shown) {
      const route = routeFileInput(text, questions, shown);
      if (route.kind === "choose" || route.kind === "expired") return blockRoute(route);
      if (route.kind === "answer" && (bound?.needsChoice || attachments.length)) return blockRoute({kind:"choose"});
    }
    if (attachments.length && !isRequestConfirmationText(text)) return "chat";
    if (needsFileSelection(text)) {
      setOpen(true); setNotice("select");
      return "blocked";
    }
    if (shouldCheckFileInput(text, snapshot?.tasks ?? null, previous.current)) {
      return submit({action:"route", text, questions:questions ?? []});
    }
    return "chat";
  }

  return {
    tasks:snapshot?.tasks, upload:snapshot?.upload, csvPending, open, invalid, busy, notice, selected, compose, submit,
    clearNotice() { setNotice(""); },
    toggle() {
      setOpen(!open);
      setNotice("");
      if (open && includeHistory.current) {
        includeHistory.current = false;
        setSnapshot(previous => previous && {...previous, tasks:previous.tasks.filter(task => task.current)});
        setSelected("");
      }
    },
    recover() { includeHistory.current = true; setNotice(""); void refresh(); },
    select(id: string) { setSelected(id); setNotice(""); },
    refresh,
  };
}
