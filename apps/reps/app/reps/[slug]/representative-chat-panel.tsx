"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import "./representative-chat-panel.css";
import { useFileTasks } from "./use-file-tasks";
import { csvUploadState, isCsv } from "./file-task-composer";
import { CsvUploadHint, FileTaskPanel } from "./file-task-panel";
import type { ReactNode } from "react";

import { PublicAnswerSources, PublicRunProgress, PublicExecution, type PublicSourceCitation } from "./public-agent-feedback";
import type { PublicAgentProgress, PublicAnswerSource, PublicWebAnswerSourceDisclosure } from "@delegate/web-data";
import { buildLocalizedHref } from "@delegate/web-ui";

import {
  removeRejectedPublicChatOptimisticMessage,
  resolvePublicChatServiceCreditPendingTransition,
  resolvePublicChatServiceCreditNextStep,
  resolvePublicChatSubmissionRejection,
  restoreRejectedPublicChatDraft,
  type PublicChatResponse,
} from "./public-chat";
import { buildPublicAudienceLoginHref } from "./public-auth";
import type { PublicSuggestedAction } from "@delegate/web-data";
import { PublicChatText } from "./public-chat-text";
import { ArrowUp, FileText, MessagesSquare, Paperclip, UserRound, X } from "lucide-react";
import { GuideQuestions, Portrait, PublishedStatus, ServiceHeader, ServiceOffers, type VisitorService } from "./visitor-service";
import { saveCheckoutDraft, takeCheckoutDraft } from "./public-checkout-draft";
import { createAttachmentRetry } from "./public-chat-attachment-retry";
import { RepresentativeRequestPrompt, type RequestPromptApi } from "./representative-request-prompt";
import { requestsHumanContact } from "@delegate/domain/representative-knowledge-settings";
import { isRequestConfirmationText } from "./request-text-confirmation";
import type { PublicCitationRange } from "@delegate/web-data";
import {
  PUBLIC_WALLET_UPDATED_EVENT,
  type PublicWalletUpdatedDetail,
} from "./public-wallet-client";
import type { GovernedMemoryDisclosure } from "./governed-context-disclosure";
import {
  REPRESENTATIVE_PROFILE_RAIL_OPEN_EVENT,
  REPRESENTATIVE_PROFILE_RAIL_STATE_EVENT,
  REPRESENTATIVE_PROFILE_SECTION_OPEN_EVENT,
  type RepresentativeProfileSection,
} from "./representative-profile-rail-events";
import {
  collectPendingMemoryDisplayAcks,
  memoryDisplayAckKey,
  sendPublicMemoryDisplayAck,
  type PublicMemoryDisplayAck,
} from "./memory-display-client";

function readPublicSuggestedActions(message: { suggestedActions?: PublicSuggestedAction[] }): PublicSuggestedAction[] {
  return (["login", "view_faq"] as const)
    .filter(type => message.suggestedActions?.some(action => action?.type === type))
    .map(type => ({ type }));
}

type Citation = PublicSourceCitation & { uri?: string };
type ChatAttachment = { id: string; fileName: string; mimeType?: string; sizeBytes?: number; url?: string };
type ChatMessage = {
  corrected?: boolean;
  correctionNotice?: {sequence:number;before:string;after:string;note:string};
  id: string;
  role: "user" | "assistant";
  text: string;
  createdAt?: string;
  status?: string;
  citations?: Citation[];
  citationRanges?: PublicCitationRange[];
  sources?: PublicAnswerSource[];
  execution?: import("@delegate/web-data").PublicExecutionCall[];
  attachments?: ChatAttachment[];
  senderType?: string;
  senderDisplayName?: string;
  displayAck?: PublicMemoryDisplayAck;
  suggestedActions?: PublicSuggestedAction[];
  sourceDisclosure?: PublicWebAnswerSourceDisclosure;
  publicKnowledgeIncomplete?: true;
  generationInputClientMessageId?: string;
};
type RepresentativeAccessMode =
  | "FREE"
  | "TRIAL_THEN_CREDITS"
  | "CREDITS_ONLY";
type PublicChatUsage = PublicChatResponse["usage"] & {
  accessMode: RepresentativeAccessMode;
  unlimitedFreeAccess: boolean;
};
type PublicChatHistory = {
  handoffId?: string;
  state: string;
  humanActive: boolean;
  messages: Array<ChatMessage & { senderType: string; createdAt: string }>;
  usage: PublicChatUsage;
};

function hasChatBalance(usage: PublicChatUsage | undefined) {
  return Boolean(usage && [
    usage.freeRepliesRemaining,
    usage.serviceCreditsAvailable,
    usage.serviceCreditsReserved,
    usage.serviceCreditsPurchased,
  ].every(value => Number.isSafeInteger(value) && value >= 0));
}

export function isRestoredChatHistory(value: unknown): value is PublicChatHistory {
  const history = value as Partial<PublicChatHistory> | null;
  return typeof history?.state === "string" && history.state.trim() !== ""
    && history.state !== "unavailable"
    && typeof history.humanActive === "boolean"
    && Array.isArray(history.messages)
    && history.messages.every(message =>
      typeof message?.id === "string" && typeof message.text === "string"
      && (message.role === "user" || message.role === "assistant")
      && typeof message.senderType === "string" && typeof message.createdAt === "string")
    && hasChatBalance(history.usage);
}

type PublicChatAccepted = {
  status: "queued" | "waiting_human" | "completed";
  runId?: string;
  heldForOperator?: boolean;
  taskControl?: { outcome: string };
  reply?: PublicChatResponse["reply"];
  tier?: PublicChatResponse["tier"];
  usage?: PublicChatUsage;
  error?: string;
  code?: string;
  governedMemoryDisclosure?: GovernedMemoryDisclosure;
};
type AttachmentPost = { accept?: () => void; acknowledge?: () => void; confirmedWhileHashing: Set<string> };

type PublicSkillChoice = { slug: string; name: string; version: string; choice: string };
type PublicSkillCatalog = { skills: PublicSkillChoice[]; state: "complete" | "partial"; nextOffset: number | null; snapshotKey: string | null };
const EMPTY_SKILL_CATALOG: PublicSkillCatalog = { skills: [], state: "complete", nextOffset: null, snapshotKey: null };

const RUN_SUBSCRIPTION_DEADLINE_MS = 330_000;
const PROFILE_RAIL_COMPACT_QUERY = "(max-width: 1180px)";
const PUBLIC_CHAT_ATTACHMENT_ACCEPT = [
  "application/json",
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
  ".csv",
  "text/csv",
  "text/markdown",
  "text/plain",
].join(",");
const PUBLIC_CHAT_ATTACHMENT_MAX_FILES = 5;
const PUBLIC_CHAT_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
const PUBLIC_CHAT_ATTACHMENT_TOTAL_BYTES = 20 * 1024 * 1024;
const PROFILE_RAIL_FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "summary",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

export function RepresentativeChatPanel(props: {
  representativeSlug: string;
  audienceAuthenticated?: boolean;
  serviceAccountMissing?: boolean;
  checkoutScope?: string | null;
  representativeName: string;
  ownerName: string;
  humanInLoop: boolean;
  accessMode: RepresentativeAccessMode;
  service?: VisitorService;
  faqQuestions: string[];
  featuredFaqPersistent?: boolean;
  hasPublicCommerce: boolean;
  hasServicePackages: boolean;
  locale: "zh" | "en";
  freeReplyLimit: number;
  computeEnabled: boolean;
  governedMemoryDisclosure: GovernedMemoryDisclosure;
  initialProfileSection?: RepresentativeProfileSection;
  serviceCreditPurchaseEnabled: boolean;
  profilePanel?: ReactNode;
}) {
  const service = props.service;
  const zh = props.locale === "zh";
  const t = props.locale === "zh" ? zhCopy : enCopy;
  const [governedMemoryDisclosure, setGovernedMemoryDisclosure] = useState(
    props.governedMemoryDisclosure,
  );
  const governedContextEnabled = governedMemoryDisclosure.enabled;
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const requestPromptRef = useRef<RequestPromptApi>(null);
  const attachmentInputRef = useRef<HTMLInputElement>(null);
  const chatLogRef = useRef<HTMLDivElement>(null);
  const keepChatPinnedRef = useRef(true);
  const activeRunSourceRef = useRef<EventSource | null>(null);
  const activeTaskRef = useRef<string | null>(null);
  const activeRunTimeoutRef = useRef<number | null>(null);
  const activeClientMessageIdRef = useRef<string | null>(null);
  const pendingSubmission = useRef<ChatMessage | null>(null);
  const acknowledgedDisplayKeysRef = useRef(new Set<string>());
  const displayAckRetryTimersRef = useRef(new Set<number>());
  const displayAckMountedRef = useRef(false);
  const copyFeedbackTimerRef = useRef<number | null>(null);
  const profileRailToggleRef = useRef<HTMLButtonElement>(null);
  const profileRailRef = useRef<HTMLElement>(null);
  const profileRailCloseRef = useRef<HTMLButtonElement>(null);
  const profileRailOpenerRef = useRef<HTMLElement | null>(null);
  const previousReservedCreditsRef = useRef(0);
  const [showServices, setShowServices] = useState(
    props.accessMode === "CREDITS_ONLY",
  );
  const [input, setInput] = useState("");
  const skillRequest = useRef<AbortController | null>(null);
  const [skillPickerOpen, setSkillPickerOpen] = useState(false);
  const [skillCatalog, setSkillCatalog] = useState<PublicSkillCatalog>(EMPTY_SKILL_CATALOG);
  const [skillCatalogLoading, setSkillCatalogLoading] = useState(false);
  const [skillCatalogError, setSkillCatalogError] = useState(false);
  const [selectedSkill, setSelectedSkill] = useState("");
  const skillLabel = props.locale === "zh" ? {
    button: "指定技能", automatic: "自动选择", more: "更多技能", empty: "当前没有可指定的技能。",
    unavailable: "技能列表暂时无法读取。", retry: "重试", loading: "正在检查可用技能…",
    partial: "部分技能暂时无法核验。", stale: "所选技能已不可用，请重新选择。",
  } : {
    button: "Choose a skill", automatic: "Automatic", more: "More skills", empty: "No skills are available to select.",
    unavailable: "The skill list is temporarily unavailable.", retry: "Retry", loading: "Checking available skills…",
    partial: "Some skills could not be verified.", stale: "This skill is unavailable. Choose again.",
  };
  useEffect(() => {
    setSkillPickerOpen(false);
    setSkillCatalog(EMPTY_SKILL_CATALOG);
    setSelectedSkill("");
    setSkillCatalogLoading(false);
    setSkillCatalogError(false);
    return () => skillRequest.current?.abort();
  }, [props.representativeSlug]);
  const draftScope = useRef("");
  const visitorRevision = useRef(0);
  const scopeChanged = zh ? "访客身份已变化，请刷新页面后再操作。"
    : "Your visitor session changed. Reload the page to continue.";
  const scopeUnavailable = zh ? "暂时无法核验当前会话，请刷新页面后再操作。"
    : "Unable to verify this conversation. Reload the page to continue.";
  function chatHeaders(scope: string) {
    return { "X-Delegate-Draft-Scope": scope, "X-Delegate-Checkout-Scope": props.checkoutScope ?? "anonymous" };
  }
  useEffect(() => {
    const remember = () => {
      if (!document.querySelector("[data-public-checkout]")) return;
      try {
        saveCheckoutDraft(window.sessionStorage, props.representativeSlug, draftScope.current, input);
      } catch {
        // The browser may have disabled session storage.
      }
    };
    window.addEventListener("pagehide", remember);
    return () => window.removeEventListener("pagehide", remember);
  }, [input, props.representativeSlug]);
  const [loginNotice, setLoginNotice] = useState(0);
  useEffect(() => {
    if (!loginNotice) return;
    const timer = window.setTimeout(() => setLoginNotice(0), 7000);
    return () => window.clearTimeout(timer);
  }, [loginNotice]);
  const [pendingAttachments, setPendingAttachments] = useState<File[]>([]);
  const [reserveAttachmentMessage] = useState(createAttachmentRetry);
  const attachmentPost = useRef<AttachmentPost | null>(null);
  const missingReceipts = useRef(new Map<string, () => void>());
  const failedUploadDraft = useRef<{ id: string; clear(): void } | null>(null);
  const inputEdits = useRef(0);
  const clearFileDraft = useCallback(() => {
    visitorRevision.current++;
    failedUploadDraft.current = null;
    missingReceipts.current.clear();
    if (attachmentPost.current || pendingSubmission.current) {
      pendingSubmission.current = null;
      attachmentPost.current = null;
      activeClientMessageIdRef.current = null;
      setBusy(false);
    }
    setPendingAttachments([]);
    setInput("");
  }, []);
  const csvPending = pendingAttachments.some(isCsv);
  const files = useFileTasks(props.representativeSlug, Boolean(props.audienceAuthenticated), clearFileDraft, input, csvPending);
  const csvState = csvPending ? csvUploadState(pendingAttachments, Boolean(props.audienceAuthenticated), files) : null;
  const csvBlocked = csvState !== null && csvState !== "preparation_only";
  const fileQuestions = files.tasks?.filter(task => task.status === "waiting_user").length ?? 0;
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [progress, setProgress] = useState<PublicAgentProgress | undefined>();
  const [progressNow, setProgressNow] = useState(Date.now());
  const [streamingReply, setStreamingReply] = useState("");
  const [streamingPhase, setStreamingPhase] = useState<"generating" | "verifying" | "revising" | "withheld" | null>(null);
  // Local defaults support the existing composer logic. A wallet update alone
  // cannot confirm how many free replies this conversation has left.
  const usageScope = JSON.stringify([props.representativeSlug, Boolean(props.audienceAuthenticated)]);
  const [usage, setUsage] = useState<PublicChatUsage & { confirmedFor?: string }>({
    freeRepliesUsed: 0,
    freeRepliesRemaining: props.freeReplyLimit,
    serviceCreditsAvailable: 0,
    serviceCreditsReserved: 0,
    serviceCreditsPurchased: 0,
    passUnlocked: false,
    deepHelpUnlocked: false,
    accessMode: props.accessMode,
    unlimitedFreeAccess: props.accessMode === "FREE",
  });
  const acceptUsage = useCallback((snapshot: PublicChatUsage) => {
    if (!hasChatBalance(snapshot)) return;
    setUsage({ ...snapshot, confirmedFor: usageScope });
  }, [usageScope]);
  const [humanActive, setHumanActive] = useState(false);
  const [conversationState, setConversationState] = useState("new");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!busy) { setProgress(undefined); return; }
    setProgressNow(Date.now());
    const timer = window.setInterval(() => setProgressNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [busy]);
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [taskControlBusy, setTaskControlBusy] = useState(false);
  const [hydrating, setHydrating] = useState(true);
  const [historyUnavailable, setHistoryUnavailable] = useState(false);
  const [handoffControlBusy, setHandoffControlBusy] = useState(false);
  const handoffRequestId = useRef<string | null>(null);
  const requestingHandoff = useRef(false);
  const historyEvents = useRef(0);
  const [activeHandoffId, setActiveHandoffId] = useState<string | undefined>();
  const [handoffConfirmation, setHandoffConfirmation] = useState<{
    action: "cancel_request" | "end_human_service";
    handoffId: string | undefined;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copiedMessageId, setCopiedMessageId] = useState<string | null>(null);
  const [copyFailedMessageId, setCopyFailedMessageId] = useState<string | null>(null);
  const [profileRailOpen, setProfileRailOpen] = useState(false);
  const [profileRailReady, setProfileRailReady] = useState(false);
  const [profileRailCompact, setProfileRailCompact] = useState(false);
  const computeAssist = getComputeAssist(input, props.locale, props.computeEnabled);
  const faqQuestions = [...new Set(
    props.faqQuestions.map((question) => question.trim()).filter(Boolean),
  )].slice(0, 3);

  useEffect(() => {
    if (service) return;
    const compactViewport = window.matchMedia(PROFILE_RAIL_COMPACT_QUERY);
    const applyViewportMode = (compact: boolean) => {
      const storageKey = `delegate:representative-profile-rail:${props.representativeSlug}:${compact ? "compact" : "wide"}`;
      let storedValue: string | null = null;
      try {
        storedValue = window.localStorage.getItem(storageKey);
      } catch {
        // A browser privacy policy can deny storage. The viewport default still
        // leaves the disclosure control usable for this visit.
      }
      const nestedModalOpen = Boolean(document.querySelector(
        ".representative-profile-modal",
      ));
      setProfileRailCompact(compact);
      setProfileRailOpen(
        nestedModalOpen
          ? true
          : props.initialProfileSection
            ? true
          : storedValue === null
            ? !compact
            : storedValue === "open",
      );
      setProfileRailReady(true);
    };
    const handleViewportChange = (event: MediaQueryListEvent) => {
      applyViewportMode(event.matches);
    };
    applyViewportMode(compactViewport.matches);
    compactViewport.addEventListener("change", handleViewportChange);
    return () => compactViewport.removeEventListener("change", handleViewportChange);
  }, [props.initialProfileSection, props.representativeSlug, service]);

  useEffect(() => {
    const openProfileRail = (event: Event) => {
      const opener = (event as CustomEvent<{ opener?: HTMLElement }>).detail?.opener;
      profileRailOpenerRef.current = opener?.isConnected
        ? opener
        : document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      setProfileRailVisibility(true);
    };
    window.addEventListener(REPRESENTATIVE_PROFILE_RAIL_OPEN_EVENT, openProfileRail);
    return () => window.removeEventListener(
      REPRESENTATIVE_PROFILE_RAIL_OPEN_EVENT,
      openProfileRail,
    );
  }, [profileRailCompact]);

  useEffect(() => {
    if (!profileRailReady) return;
    window.dispatchEvent(new CustomEvent(REPRESENTATIVE_PROFILE_RAIL_STATE_EVENT, {
      detail: { open: profileRailOpen },
    }));
  }, [profileRailOpen, profileRailReady]);

  useEffect(() => {
    if (!profileRailOpen || !profileRailCompact) return;
    const previousOverflow = document.body.style.overflow;
    const backgroundElements = Array.from(document.querySelectorAll<HTMLElement>([
      ".representative-profile-page > .representative-topbar",
      ".representative-profile-page .representative-chat-surface",
      ".representative-profile-page > .representative-visitor-section",
      ".representative-profile-page > .representative-trust-section",
      ".representative-profile-page > .representative-visitor-footer",
    ].join(",")));
    const backgroundState = backgroundElements.map((element) => ({
      ariaHidden: element.getAttribute("aria-hidden"),
      element,
      inert: element.inert,
    }));
    if (!document.querySelector(".representative-profile-modal")) {
      profileRailCloseRef.current?.focus();
    }
    document.body.style.overflow = "hidden";
    for (const { element } of backgroundState) {
      element.inert = true;
      element.setAttribute("aria-hidden", "true");
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (document.querySelector(".representative-profile-modal")) return;
      if (event.key === "Escape") {
        event.preventDefault();
        setProfileRailVisibility(false);
        return;
      }
      if (event.key !== "Tab") return;
      const rail = profileRailRef.current;
      if (!rail) return;
      const focusable = Array.from(
        rail.querySelectorAll<HTMLElement>(PROFILE_RAIL_FOCUSABLE_SELECTOR),
      ).filter((element) => (
        !element.hidden
        && !element.closest("[inert]")
        && element.getAttribute("aria-hidden") !== "true"
        && element.getClientRects().length > 0
      ));
      if (!focusable.length) {
        event.preventDefault();
        rail.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      for (const { ariaHidden, element, inert } of backgroundState) {
        element.inert = inert;
        if (ariaHidden === null) element.removeAttribute("aria-hidden");
        else element.setAttribute("aria-hidden", ariaHidden);
      }
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [profileRailCompact, profileRailOpen]);

  useEffect(() => {
    const controller = new AbortController();
    draftScope.current = "";
    fetch(`/reps/${props.representativeSlug}/chat`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("history_unavailable");
        const payload: unknown = await response.json();
        if (!isRestoredChatHistory(payload)) throw new Error("invalid_history");
        if (controller.signal.aborted) return;
        draftScope.current = response.headers.get("X-Delegate-Draft-Scope") ?? "";
        try {
          const draft = takeCheckoutDraft(window.sessionStorage, props.representativeSlug, draftScope.current);
          if (draft) setInput(current => current || draft);
        } catch {
          // Conversation history remains usable even without browser storage.
        }
        if (payload.messages.length) {
          setMessages(payload.messages.map((message) => ({
            id: message.id,
            role: message.role,
            ...(message.corrected ? {corrected:true} : {}),
            ...(message.correctionNotice ? {correctionNotice:message.correctionNotice} : {}),
            text: message.text,
            createdAt: message.createdAt,
            senderType: message.senderType,
            ...(message.senderDisplayName ? { senderDisplayName: message.senderDisplayName } : {}),
            ...(message.status ? { status: message.status } : {}),
            ...(message.citations?.length ? { citations: message.citations } : {}),
            ...(message.citationRanges !== undefined ? { citationRanges: message.citationRanges } : {}),
            ...(message.sources?.length ? { sources: message.sources } : {}),
            ...(message.execution?.length ? { execution: message.execution } : {}),
            ...(message.attachments?.length ? { attachments: message.attachments } : {}),
            suggestedActions: readPublicSuggestedActions(message),
            ...(message.displayAck ? { displayAck: message.displayAck } : {}),
            ...(message.sourceDisclosure ? { sourceDisclosure: message.sourceDisclosure } : {}),
            ...(message.publicKnowledgeIncomplete ? { publicKnowledgeIncomplete: true as const } : {}),
            ...(message.generationInputClientMessageId
              ? {
                  generationInputClientMessageId:
                    message.generationInputClientMessageId,
                }
              : {}),
          })));
        } else if (payload.state === "new") {
          setMessages([{
            id: "welcome",
            role: "assistant",
            text: service ? (zh ? "你好，我是" + service.name + "。有什么想了解的，或者需要我帮你做的？直接说就好。"
              : "Hello, I’m " + service.name + ". What would you like to know or do?")
              : t.welcome(props.representativeName, governedContextEnabled),
            createdAt: new Date().toISOString(),
            senderType: "representative",
            status: "completed",
          }]);
        } else {
          setMessages([]);
        }
        setConversationState(payload.state);
        setHumanActive(payload.humanActive);
        setActiveHandoffId(payload.handoffId);
        acceptUsage(payload.usage);
        setHistoryUnavailable(false);
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setConversationState("unavailable");
          setHistoryUnavailable(true);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setHydrating(false);
      });
    return () => controller.abort();
  }, [acceptUsage, props.representativeSlug, t.errorGeneric]);

  useEffect(() => {
    if (hydrating) return;
    const source = new EventSource(`/reps/${props.representativeSlug}/chat/events`);
    source.addEventListener("conversation", (event) => {
      try {
        const payload: unknown = JSON.parse((event as MessageEvent<string>).data);
        if (!isRestoredChatHistory(payload)) return;
        const history = payload.messages;
        if (history.length) {
          setMessages(history.map((message) => ({
            id: message.id,
            role: message.role,
            ...(message.corrected ? {corrected:true} : {}),
            ...(message.correctionNotice ? {correctionNotice:message.correctionNotice} : {}),
            text: message.text,
            createdAt: message.createdAt,
            senderType: message.senderType,
            ...(message.senderDisplayName ? { senderDisplayName: message.senderDisplayName } : {}),
            ...(message.status ? { status: message.status } : {}),
            ...(message.citations?.length ? { citations: message.citations } : {}),
            ...(message.citationRanges !== undefined ? { citationRanges: message.citationRanges } : {}),
            ...(message.sources?.length ? { sources: message.sources } : {}),
            ...(message.execution?.length ? { execution: message.execution } : {}),
            ...(message.attachments?.length ? { attachments: message.attachments } : {}),
            suggestedActions: readPublicSuggestedActions(message),
            ...(message.displayAck ? { displayAck: message.displayAck } : {}),
            ...(message.sourceDisclosure ? { sourceDisclosure: message.sourceDisclosure } : {}),
            ...(message.publicKnowledgeIncomplete ? { publicKnowledgeIncomplete: true as const } : {}),
            ...(message.generationInputClientMessageId
              ? {
                  generationInputClientMessageId:
                    message.generationInputClientMessageId,
                }
              : {}),
          })));
        } else {
          // Only the exact local send can precede persistence. A task ID may
          // still refer to an earlier turn awaiting approval.
          const pending = pendingSubmission.current;
          setMessages(current => current.filter(message =>
            message === pending || (payload.state === "new" && message.id === "welcome"),
          ));
        }
        historyEvents.current++;
        setConversationState(payload.state);
        setHumanActive(payload.humanActive);
        setActiveHandoffId(payload.handoffId);
        acceptUsage(payload.usage);
        setHistoryUnavailable(false);
        if (!attachmentPost.current && (payload.humanActive || payload.state === "human_active" || payload.state === "needs_human" || payload.state === "waiting_human")) {
          settleActiveRun();
        }
        const activeClientMessageId = activeClientMessageIdRef.current;
        // A transport error can precede the server's confirmation. Retire any
        // matching key, but only the latest failed send still owns its draft.
        for (const message of history) {
          const id = message.generationInputClientMessageId;
          if (!id || !["sent", "completed"].includes(message.status || "")) continue;
          const post = attachmentPost.current;
          if (post && !post.acknowledge) {
            // Keep the old id available until a reselected file has been
            // fingerprinted. The event may already have settled this retry.
            post.confirmedWhileHashing.add(id);
            continue;
          }
          const acknowledge = missingReceipts.current.get(id);
          if (!acknowledge) continue;
          acknowledge();
          missingReceipts.current.delete(id);
          if (failedUploadDraft.current?.id === id) {
            failedUploadDraft.current.clear();
            failedUploadDraft.current = null;
          }
        }
        if (
          activeClientMessageId
          && history.some((message) =>
            message.generationInputClientMessageId === activeClientMessageId
            && ["sent", "completed"].includes(message.status || ""),
          )
        ) {
          attachmentPost.current?.accept?.();
          settleActiveRun();
        }
      } catch {
        // Keep the active stream alive if one event is malformed.
      }
    });
    return () => source.close();
  }, [acceptUsage, hydrating, props.representativeSlug]);

  useEffect(() => {
    displayAckMountedRef.current = true;
    return () => {
      displayAckMountedRef.current = false;
      // A file digest can finish after navigation or an account switch.
      attachmentPost.current = null;
      activeRunSourceRef.current?.close();
      if (activeRunTimeoutRef.current !== null) {
        window.clearTimeout(activeRunTimeoutRef.current);
      }
      if (copyFeedbackTimerRef.current !== null) {
        window.clearTimeout(copyFeedbackTimerRef.current);
      }
      for (const timer of displayAckRetryTimersRef.current) {
        window.clearTimeout(timer);
      }
      displayAckRetryTimersRef.current.clear();
    };
  }, []);

  useEffect(() => {
    if (
      usage.accessMode === "CREDITS_ONLY"
      || (
        usage.accessMode === "TRIAL_THEN_CREDITS"
        && usage.freeRepliesRemaining === 0
      )
    ) {
      setShowServices(true);
    }
  }, [usage.accessMode, usage.freeRepliesRemaining]);

  useEffect(() => {
    const transition = resolvePublicChatServiceCreditPendingTransition({
      previousReserved: previousReservedCreditsRef.current,
      serviceCreditsAvailable: usage.serviceCreditsAvailable,
      serviceCreditsReserved: usage.serviceCreditsReserved,
    });
    previousReservedCreditsRef.current = usage.serviceCreditsReserved;
    if (!transition) return;

    setShowServices(transition === "released");
    setError((currentError) => {
      if (currentError !== t.serviceCreditPending) return currentError;
      if (transition === "available") return null;
      const nextStep = resolvePublicChatServiceCreditNextStep({
        serviceCreditsAvailable: usage.serviceCreditsAvailable,
        serviceCreditsReserved: usage.serviceCreditsReserved,
        purchaseEnabled: props.serviceCreditPurchaseEnabled,
        humanInLoop: props.humanInLoop,
      });
      return nextStep === "purchase"
        ? t.serviceCreditRequired
        : nextStep === "handoff"
          ? t.serviceCreditUnavailableWithHandoff
          : t.serviceCreditUnavailable;
    });
  }, [
    props.humanInLoop,
    props.serviceCreditPurchaseEnabled,
    t.serviceCreditPending,
    t.serviceCreditRequired,
    t.serviceCreditUnavailable,
    t.serviceCreditUnavailableWithHandoff,
    usage.serviceCreditsAvailable,
    usage.serviceCreditsReserved,
  ]);

  useEffect(() => {
    const handleWalletUpdate = (event: Event) => {
      const detail = (event as CustomEvent<PublicWalletUpdatedDetail>).detail;
      if (!detail || detail.representativeSlug !== props.representativeSlug) {
        return;
      }
      setUsage((current) => ({
        ...current,
        serviceCreditsAvailable: detail.serviceCreditsAvailable,
        serviceCreditsReserved: detail.serviceCreditsReserved,
        serviceCreditsPurchased: detail.serviceCreditsPurchased,
        passUnlocked:
          detail.serviceCreditsAvailable > 0
          || detail.serviceCreditsReserved > 0,
      }));
      const available = detail.serviceCreditsAvailable > 0;
      if (available || detail.serviceCreditsReserved > 0) {
        setShowServices(!available);
        setError((current) => {
          if (current && ![
            t.serviceCreditPending,
            t.serviceCreditRequired,
            t.serviceCreditUnavailable,
            t.serviceCreditUnavailableWithHandoff,
          ].includes(current)) return current;
          return available ? null : t.serviceCreditPending;
        });
      }
    };
    window.addEventListener(PUBLIC_WALLET_UPDATED_EVENT, handleWalletUpdate);
    return () => {
      window.removeEventListener(PUBLIC_WALLET_UPDATED_EVENT, handleWalletUpdate);
    };
  }, [props.representativeSlug, t]);

  useEffect(() => {
    if (!keepChatPinnedRef.current || messages.length <= 1) return;
    const frame = window.requestAnimationFrame(() => {
      const chatLog = chatLogRef.current;
      if (chatLog) chatLog.scrollTop = chatLog.scrollHeight;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [messages, streamingReply, streamingPhase]);

  useEffect(() => {
    const pending = collectPendingMemoryDisplayAcks(
      messages,
      acknowledgedDisplayKeysRef.current,
    );
    for (const ack of pending) {
      const key = memoryDisplayAckKey(ack);
      // This effect runs only after React has committed the message and its
      // citations to the visible chat log. Mark the key before issuing the
      // request so Strict Mode and concurrent history updates remain quiet.
      acknowledgedDisplayKeysRef.current.add(key);
      sendDisplayAckWithRetry(ack, key, 0);
    }

    function sendDisplayAckWithRetry(
      ack: PublicMemoryDisplayAck,
      key: string,
      attempt: number,
    ) {
      void sendPublicMemoryDisplayAck(props.representativeSlug, ack).catch(() => {
        if (!displayAckMountedRef.current) return;
        if (attempt >= 2) {
          // Undercount rather than overcount when the acknowledgement cannot
          // be confirmed. A later history render or page reload can retry.
          acknowledgedDisplayKeysRef.current.delete(key);
          return;
        }
        const timer = window.setTimeout(() => {
          displayAckRetryTimersRef.current.delete(timer);
          sendDisplayAckWithRetry(ack, key, attempt + 1);
        }, 500 * (2 ** attempt));
        displayAckRetryTimersRef.current.add(timer);
      });
    }
  }, [messages, props.representativeSlug]);

  function chooseStarter(value: string) {
    setInput(value);
    requestAnimationFrame(() => inputRef.current?.focus());
  }

  function sendFaqQuestion(question: string) {
    void submitMessage(question, true);
  }

  async function handleCopyMessage(message: ChatMessage) {
    try {
      await copyTextToClipboard(message.text);
      setCopiedMessageId(message.id);
      setCopyFailedMessageId(null);
      if (copyFeedbackTimerRef.current !== null) {
        window.clearTimeout(copyFeedbackTimerRef.current);
      }
      copyFeedbackTimerRef.current = window.setTimeout(() => {
        setCopiedMessageId((current) => current === message.id ? null : current);
        setCopyFailedMessageId((current) => current === message.id ? null : current);
        copyFeedbackTimerRef.current = null;
      }, 1_800);
    } catch {
      setCopiedMessageId(null);
      setCopyFailedMessageId(message.id);
      if (copyFeedbackTimerRef.current !== null) {
        window.clearTimeout(copyFeedbackTimerRef.current);
      }
      copyFeedbackTimerRef.current = window.setTimeout(() => {
        setCopyFailedMessageId((current) => current === message.id ? null : current);
        copyFeedbackTimerRef.current = null;
      }, 1_800);
    }
  }

  function setProfileRailVisibility(nextOpen: boolean) {
    setProfileRailOpen(nextOpen);
    try {
      window.localStorage.setItem(
        `delegate:representative-profile-rail:${props.representativeSlug}:${profileRailCompact ? "compact" : "wide"}`,
        nextOpen ? "open" : "closed",
      );
    } catch {
      // The control remains functional for this visit when storage is denied.
    }
    if (!nextOpen) {
      const opener = profileRailOpenerRef.current;
      requestAnimationFrame(() => {
        if (opener?.isConnected) opener.focus();
        else profileRailToggleRef.current?.focus();
      });
    }
  }

  function openProfileSection(
    section: RepresentativeProfileSection,
    opener: HTMLElement,
  ) {
    profileRailOpenerRef.current = opener;
    setProfileRailVisibility(true);
    window.dispatchEvent(new CustomEvent(REPRESENTATIVE_PROFILE_SECTION_OPEN_EVENT, {
      detail: { opener, section },
    }));
  }

  function revealProfileRail(opener: HTMLElement) {
    profileRailOpenerRef.current = opener;
    if (service) {
      document.querySelector<HTMLDetailsElement>(".d-public-about-details")?.setAttribute("open", "");
      document.querySelector(".d-public-about-details")?.scrollIntoView({ block: "nearest" });
      return;
    }
    setProfileRailVisibility(true);
  }

  async function loadSkillCatalog(offset = 0) {
    skillRequest.current?.abort();
    const controller = new AbortController();
    skillRequest.current = controller;
    setSkillCatalogLoading(true);
    setSkillCatalogError(false);
    try {
      const response = await fetch(`/reps/${props.representativeSlug}/chat/skills?offset=${offset}`,
        { signal: controller.signal, cache: "no-store" });
      if (!response.ok) throw new Error("skill_catalog_unavailable");
      const next = (await response.json()) as PublicSkillCatalog;
      if (controller.signal.aborted) return;
      if (offset > 0 && next.snapshotKey !== skillCatalog.snapshotKey) {
        setSelectedSkill("");
        await loadSkillCatalog();
        return;
      }
      if (offset === 0) {
        setSkillCatalog(next);
        setSelectedSkill(current => next.skills.some(item => item.choice === current) ? current : "");
      } else {
        setSkillCatalog(current => ({ ...next, skills: [...current.skills, ...next.skills] }));
      }
    } catch {
      if (!controller.signal.aborted) setSkillCatalogError(true);
    } finally {
      if (skillRequest.current === controller) setSkillCatalogLoading(false);
    }
  }

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void submitMessage(input);
  }

  async function submitMessage(value: string, shortcut = false) {
    const text = value.trim();
    const revision = visitorRevision.current;
    const submittedAttachments = shortcut ? [] : [...pendingAttachments];
    const attachmentsOnly = service ? submittedAttachments.length > 0 : csvPending;
    if ((!text && !attachmentsOnly) || busy || hydrating || files.busy || requestingHandoff.current || handoffControlBusy) return;
    if (service && text.length > 2000) {
      setError(zh ? "单条消息不能超过 2000 字。" : "Use at most 2,000 characters.");
      return;
    }
    if (service && (!props.audienceAuthenticated || props.serviceAccountMissing) && !humanActive && requestsHumanContact(text)) {
      setLoginNotice(n => n + 1);
      return;
    }
    if (!shortcut && csvBlocked) return;
    const confirming = !shortcut && props.audienceAuthenticated && !props.serviceAccountMissing && isRequestConfirmationText(text);
    const expectedKey = confirming ? requestPromptRef.current?.confirmationKey() : undefined;
    if (!shortcut && props.audienceAuthenticated) {
      const outcome = files.compose(text, pendingAttachments);
      const fileResult = typeof outcome === "string" ? outcome : await outcome;
      if (fileResult !== "chat") {
        if (fileResult === "submitted") {
          setInput(current => current.trim() === text ? "" : current);
          setPendingAttachments(current => current === pendingAttachments ? [] : current);
          setError(null);
        }
        return;
      }
    }
    if (confirming) {
      if (!requestPromptRef.current || expectedKey === undefined) {
        setError(props.locale === "zh" ? "正在读取当前申请草稿，请稍后再确认。" : "Loading the current request draft. Try confirming again in a moment.");
        return;
      }
      const outcome = await requestPromptRef.current.confirmText(text, pendingAttachments.length > 0, expectedKey);
      if (outcome === "submitted") { setInput(current => current.trim() === text ? "" : current); return; }
      if (outcome !== "not_applicable") return;
    }

    if (attachmentPost.current || revision !== visitorRevision.current) return;
    const browserScope = draftScope.current;
    if (!browserScope) {
      setError(scopeUnavailable);
      return;
    }
    const wireMessage = !shortcut && selectedSkill ? `$${selectedSkill} ${text || "[附件]"}` : text;
    const post: AttachmentPost | null = submittedAttachments.length ? { confirmedWhileHashing: new Set() } : null;
    const inputAtSubmit = inputEdits.current;
    if (!shortcut) failedUploadDraft.current = null;
    let clientMessageId = createClientMessageId();
    if (!shortcut) setInput(current => current.trim() === text ? "" : current);
    setBusy(true);
    setError(null);
    if (post) {
      // CSV and file-task answers were routed above. Keep this upload's id
      // until either the POST or the matching conversation event accepts it.
      attachmentPost.current = post;
      const key = await reserveAttachmentMessage({
        slug: props.representativeSlug, draftScope: browserScope,
        accountScope: props.checkoutScope ?? null, message: wireMessage, files: submittedAttachments,
      }, clientMessageId);
      if (attachmentPost.current !== post) return;
      clientMessageId = key.id;
      post.acknowledge = key.acknowledge;
      post.accept = () => {
        if (attachmentPost.current !== post) return;
        attachmentPost.current = null;
        missingReceipts.current.delete(key.id);
        key.acknowledge();
        setPendingAttachments(current => current === pendingAttachments ? [] : current);
        setSelectedSkill(current => current === selectedSkill ? "" : current);
      };
      for (const id of post.confirmedWhileHashing) {
        if (id === key.id) continue;
        missingReceipts.current.get(id)?.();
        missingReceipts.current.delete(id);
      }
      if (post.confirmedWhileHashing.has(key.id)) {
        post.accept();
        setBusy(false);
        return;
      }
    }
    keepChatPinnedRef.current = true;
    const userMessage = {
      id: clientMessageId,
      role: "user" as const,
      text,
      status: "accepted",
      senderType: "audience",
      createdAt: new Date().toISOString(),
      ...(submittedAttachments.length
        ? {
            attachments: submittedAttachments.map((file, index) => ({
              id: `${createClientMessageId()}-${index}`,
              fileName: file.name,
              mimeType: resolvePublicChatAttachmentMimeType(file),
              sizeBytes: file.size,
            })),
          }
        : {}),
    };
    setMessages(current => [...current.filter(m => m.id !== userMessage.id), userMessage]);
    pendingSubmission.current = userMessage;
    activeClientMessageIdRef.current = userMessage.id;
    setStreamingReply("");
    let rejected = false;
    try {
      const requestBody = buildPublicChatRequestBody({
        message: wireMessage,
        clientMessageId: userMessage.id,
        memoryDisclosure: {
          policyRevision: governedMemoryDisclosure.policyRevision,
          fingerprint: governedMemoryDisclosure.fingerprint,
        },
        attachments: submittedAttachments,
      });
      const response = await fetch(`/reps/${props.representativeSlug}/chat`, {
        method: "POST",
        headers: {
          ...chatHeaders(browserScope),
          ...(requestBody instanceof FormData ? {} : { "Content-Type": "application/json" }),
        },
        body: requestBody,
      });
      const payload = (await response.json()) as PublicChatAccepted;
      if (revision !== visitorRevision.current || (post && attachmentPost.current !== post)) return;
      if (!response.ok) {
        rejected = response.status >= 400 && response.status < 500;
        if (payload.code === "chat_scope_changed") throw new Error(scopeChanged);
        if (post && payload.code === "attachment_scope_changed") {
          throw new Error(zh ? "访客身份已变化，请刷新页面并重新选择附件。"
            : "Your visitor session changed. Reload and select your attachments again.");
        }
        if (!shortcut && payload.code === "skill_selection_unavailable") {
          setMessages(current => removeRejectedPublicChatOptimisticMessage(current, userMessage.id));
          setInput(currentDraft => restoreRejectedPublicChatDraft({ currentDraft, submittedText: text }));
          setSelectedSkill("");
          setError(skillLabel.stale);
          setBusy(false);
          activeClientMessageIdRef.current = null;
          setSkillPickerOpen(true);
          void loadSkillCatalog();
          return;
        }
        const rejection = resolvePublicChatSubmissionRejection({
          status: response.status,
          code: payload.code,
        });
        if (
          rejection === "memory_disclosure_stale"
          && payload.governedMemoryDisclosure
        ) {
          setGovernedMemoryDisclosure(payload.governedMemoryDisclosure);
          setMessages((current) => removeRejectedPublicChatOptimisticMessage(
            current,
            userMessage.id,
          ));
          if (!shortcut) setInput((currentDraft) => restoreRejectedPublicChatDraft({
            currentDraft,
            submittedText: text,
          }));
          setError(t.memoryPolicyChanged);
          activeClientMessageIdRef.current = null;
          setBusy(false);
          requestAnimationFrame(() => inputRef.current?.focus());
          return;
        }
        if (rejection === "service_credit_required" && payload.usage) {
          acceptUsage(payload.usage);
          const nextStep = resolvePublicChatServiceCreditNextStep({
            serviceCreditsAvailable: payload.usage.serviceCreditsAvailable,
            serviceCreditsReserved: payload.usage.serviceCreditsReserved,
            purchaseEnabled: props.serviceCreditPurchaseEnabled,
            humanInLoop: props.humanInLoop,
          });
          setShowServices(true);
          setMessages((current) => removeRejectedPublicChatOptimisticMessage(
            current,
            userMessage.id,
          ));
          if (!shortcut) setInput((currentDraft) => restoreRejectedPublicChatDraft({
            currentDraft,
            submittedText: text,
          }));
          setError(
            nextStep === "pending"
              ? t.serviceCreditPending
              : nextStep === "purchase"
                ? t.serviceCreditRequired
                : nextStep === "handoff"
                  ? t.serviceCreditUnavailableWithHandoff
                  : t.serviceCreditUnavailable,
          );
          activeClientMessageIdRef.current = null;
          setBusy(false);
          requestAnimationFrame(() => inputRef.current?.focus());
          return;
        }
        throw new Error(payload.error || t.errorGeneric);
      }
      if (!payload.reply && !payload.heldForOperator && payload.status !== "waiting_human" && !payload.runId) {
        throw new Error(t.errorGeneric);
      }
      if (post) post.accept?.();
      else if (!shortcut) {
        setSelectedSkill("");
        setPendingAttachments([]);
        if (attachmentInputRef.current) attachmentInputRef.current.value = "";
      }
      if (payload.usage) acceptUsage(payload.usage);
      if (payload.reply) {
        appendAssistant({
          id: `assistant-${Date.now()}`,
          role: "assistant",
          text: payload.reply.text,
          ...(payload.reply.attachments?.length ? { attachments: payload.reply.attachments } : {}),
          senderType: "representative",
          createdAt: new Date().toISOString(),
          status: "completed",
          ...(payload.reply.sourceDisclosure
            ? { sourceDisclosure: payload.reply.sourceDisclosure }
            : {}),
        });
        setBusy(false);
        activeClientMessageIdRef.current = null;
        if (!payload.taskControl) setConversationState("active");
      } else if (payload.heldForOperator || payload.status === "waiting_human") {
        // The acceptance response proves that AI generation was held, but it
        // cannot distinguish an existing human assignment from a new queue
        // request. Preserve the last authoritative assignment flag until the
        // conversation stream supplies the exact state.
        setConversationState(payload.status);
        appendAssistant({
          id: `handoff-${Date.now()}`,
          role: "assistant",
          text: t.humanQueueNotice,
          senderType: "system",
          createdAt: new Date().toISOString(),
          status: "waiting_human",
        });
        setBusy(false);
        activeClientMessageIdRef.current = null;
      } else if (payload.runId) {
        if (activeClientMessageIdRef.current === userMessage.id) {
          subscribeToRun(payload.runId);
        }
      }
    } catch (submitError) {
      if (revision !== visitorRevision.current || (post && attachmentPost.current !== post)) return;
      setMessages((current) => current.map((message) =>
        message.id === userMessage.id
          ? { ...message, status: "failed" }
          : message));
      if (!shortcut) setInput(draft => draft || value);
      const reason = service && submitError instanceof TypeError
        ? (zh ? "尚未收到发送回执，请检查网络后重试。" : "No delivery confirmation. Check your connection and try again.")
        : submitError instanceof Error ? submitError.message : t.errorGeneric;
      setError(reason);
      if (post?.acknowledge && !rejected) {
        missingReceipts.current.set(userMessage.id, post.acknowledge);
        failedUploadDraft.current = {
          id: userMessage.id,
          clear() {
            setPendingAttachments(current => current.filter(file => !submittedAttachments.includes(file)));
            if (inputEdits.current === inputAtSubmit) setInput(current => current === value ? "" : current);
            setSelectedSkill(current => current === selectedSkill ? "" : current);
            setError(current => current === reason ? null : current);
          },
        };
      }
      activeClientMessageIdRef.current = null;
      setBusy(false);
    } finally {
      if (pendingSubmission.current === userMessage) pendingSubmission.current = null;
      if (post && attachmentPost.current === post) attachmentPost.current = null;
    }
  }

  function removeAttachment(index: number) {
    files.clearNotice();
    setError(null);
    setPendingAttachments(current => current.filter((_, itemIndex) => itemIndex !== index));
    inputRef.current?.focus({ preventScroll: true });
  }

  function selectAttachments(event: React.ChangeEvent<HTMLInputElement>) {
    const selected = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (!selected.length) return;
    const next = [...pendingAttachments, ...selected];
    const totalBytes = next.reduce((total, file) => total + file.size, 0);
    const invalidType = next.find((file) => !isCsv(file) && !PUBLIC_CHAT_ATTACHMENT_ACCEPT
      .split(",")
      .includes(resolvePublicChatAttachmentMimeType(file)));
    if (next.length > PUBLIC_CHAT_ATTACHMENT_MAX_FILES) {
      setError(t.tooManyAttachments);
      return;
    }
    if (invalidType) {
      setError(t.unsupportedAttachment(invalidType.name));
      return;
    }
    if (next.some(file => isCsv(file) && (file.size === 0 || file.size > 1024 * 1024))) {
      setError(props.locale === "zh" ? "请选择非空且不超过 1 MB 的 CSV。" : "Choose a nonempty CSV up to 1 MB.");
      return;
    }
    if (next.some((file) => file.size <= 0 || file.size > PUBLIC_CHAT_ATTACHMENT_MAX_BYTES)) {
      setError(t.attachmentTooLarge);
      return;
    }
    if (totalBytes > PUBLIC_CHAT_ATTACHMENT_TOTAL_BYTES) {
      setError(t.attachmentsTooLarge);
      return;
    }
    files.clearNotice();
    setPendingAttachments(next);
    setError(null);
  }

  function handoffHeaders() {
    return { "Content-Type": "application/json",
      ...(props.checkoutScope ? { "X-Delegate-Checkout-Scope": props.checkoutScope } : {}) };
  }

  // A delayed mutation response may describe an older request than the stream.
  // Only a racing event needs a fresh read. Never overwrite a newer stream event.
  async function refreshRacingHandoff(before: number) {
    const revision = historyEvents.current;
    if (before === revision) return false;
    const response = await fetch(`/reps/${props.representativeSlug}/chat`, { cache: "no-store" });
    if (!response.ok) throw new Error(t.handoffControlFailed);
    const latest: unknown = await response.json();
    if (historyEvents.current === revision) {
      if (!isRestoredChatHistory(latest)) throw new Error(t.handoffControlFailed);
      setConversationState(latest.state);
      setHumanActive(latest.humanActive);
      setActiveHandoffId(latest.handoffId);
      acceptUsage(latest.usage);
      setHistoryUnavailable(false);
    }
    return true;
  }

  async function confirmHandoffControl() {
    if (!handoffConfirmation || handoffControlBusy) return;
    const before = historyEvents.current;
    setHandoffControlBusy(true);
    setError(null);
    try {
      const response = await fetch(
        `/reps/${props.representativeSlug}/handoff`,
        {
          method: "PATCH",
          headers: handoffHeaders(),
          body: JSON.stringify(handoffConfirmation),
        },
      );
      const payload = (await response.json().catch(() => ({}))) as {
        conversationState?: string;
        message?: { id: string; text: string; createdAt: string };
        error?: string;
        code?: string;
      };
      if (payload.code === "handoff_request_changed" || payload.code === "audience_changed") {
        setHandoffConfirmation(null);
        throw new Error(zh ? "人工接待状态已变化，请刷新后重新确认。" : "Human service has changed. Refresh and confirm again.");
      }
      if (!response.ok) {
        throw new Error(payload.error || t.handoffControlFailed);
      }
      handoffRequestId.current = null;
      setHandoffConfirmation(null);
      if (await refreshRacingHandoff(before)) return;
      setActiveHandoffId(undefined);
      setHumanActive(false);
      setConversationState(payload.conversationState || "active");
      settleActiveRun();
      if (payload.message) {
        appendAssistant({
          id: payload.message.id,
          role: "assistant",
          text: localizeSystemMessage(
            payload.message.text,
            "system",
            props.locale,
          ),
          senderType: "system",
          createdAt: payload.message.createdAt,
          status: "completed",
        });
      }
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : t.handoffControlFailed,
      );
    } finally {
      setHandoffControlBusy(false);
    }
  }

  async function stopActiveTask() {
    const runId = activeTaskRef.current;
    if (!runId || taskControlBusy) return;
    const revision = visitorRevision.current;
    const browserScope = draftScope.current;
    if (!browserScope) { setError(scopeUnavailable); return; }
    setTaskControlBusy(true);
    setError(null);
    try {
      const response = await fetch(`/reps/${props.representativeSlug}/chat`, {
        method: "POST", headers: { ...chatHeaders(browserScope), "Content-Type": "application/json" },
        body: JSON.stringify({ message: `/cancel ${runId}` }),
      });
      const result = await response.json() as { error?: string; code?: string; reply?: { text: string }; taskControl?: { outcome: string } };
      if (revision !== visitorRevision.current) return;
      if (result.code === "chat_scope_changed") throw new Error(scopeChanged);
      if (!response.ok) throw new Error(result.error || t.taskControlFailed);
      if (result.reply) appendAssistant({ id: `control-${Date.now()}`, role: "assistant", senderType: "system", text: result.reply.text, createdAt: new Date().toISOString(), status: "completed" });
      if (activeTaskRef.current === runId && ["cancel_requested", "unchanged"].includes(result.taskControl?.outcome ?? "")) settleActiveRun();
    } catch (caught) {
      if (revision === visitorRevision.current) setError(caught instanceof Error ? caught.message : t.taskControlFailed);
    } finally { setTaskControlBusy(false); }
  }

  function subscribeToRun(runId: string) {
    setProgress(undefined);
    activeTaskRef.current = runId;
    setActiveTaskId(runId);
    activeRunSourceRef.current?.close();
    if (activeRunTimeoutRef.current !== null) {
      window.clearTimeout(activeRunTimeoutRef.current);
    }

    const source = new EventSource(`/reps/${props.representativeSlug}/chat/runs/${encodeURIComponent(runId)}/events?preview=1`);
    activeRunSourceRef.current = source;
    let settled = false;
    const finish = () => {
      settled = true;
      setStreamingReply("");
      setStreamingPhase(null);
      source.close();
      if (activeRunTimeoutRef.current !== null) {
        window.clearTimeout(activeRunTimeoutRef.current);
        activeRunTimeoutRef.current = null;
      }
      if (activeRunSourceRef.current === source) activeRunSourceRef.current = null;
      activeClientMessageIdRef.current = null;
      setBusy(false);
    };

    activeRunTimeoutRef.current = window.setTimeout(() => {
      if (settled) return;
      finish();
      setError(t.replyTimeout);
    }, RUN_SUBSCRIPTION_DEADLINE_MS);

    source.addEventListener("run", (event) => {
      if (settled || activeRunSourceRef.current !== source) return;
      try {
        const snapshot = JSON.parse((event as MessageEvent<string>).data) as {
          status: string;
          statusOnly?: boolean;
          errorMessage?: string;
          progress?: PublicAgentProgress;
          stream?: { sequence: number; text: string; updatedAt: string; phase?: "generating" | "verifying" | "revising" | "withheld" };
          message?: {
            id: string;
            text: string;
            corrected?: boolean;
            status: string;
            createdAt?: string;
            citations: Citation[];
            citationRanges?: PublicCitationRange[];
            sources?: PublicAnswerSource[];
            execution?: import("@delegate/web-data").PublicExecutionCall[];
            attachments?: ChatAttachment[];
            displayAck?: PublicMemoryDisplayAck;
            suggestedActions?: PublicSuggestedAction[];
            sourceDisclosure?: PublicWebAnswerSourceDisclosure;
            publicKnowledgeIncomplete?: true;
          };
        };
        setProgress(snapshot.statusOnly ? undefined : snapshot.progress);
        if (snapshot.statusOnly) {
          setStreamingReply("");
          setStreamingPhase(null);
          if (["completed", "waiting_approval", "waiting_human", "failed", "canceled"].includes(snapshot.status)) {
            appendAssistant({ id: `status-${runId}-${snapshot.status}`, role: "assistant", senderType: "system", text: t.taskStatusOnly(snapshot.status), createdAt: new Date().toISOString(), status: "completed" });
            if (snapshot.status !== "waiting_approval") { activeTaskRef.current = null; setActiveTaskId(null); }
            finish();
          }
          return;
        }
        if (typeof snapshot.stream?.text === "string") {
          setStreamingReply(snapshot.stream.text);
          setStreamingPhase(snapshot.stream.phase ?? null);
        } else { setStreamingReply(""); setStreamingPhase(null); }
        if (["completed", "waiting_approval"].includes(snapshot.status) && snapshot.message) {
          appendAssistant({
            id: snapshot.message.id,
            role: "assistant",
            text: snapshot.message.text,
            ...(snapshot.message.corrected ? { corrected: true } : {}),
            senderType: "representative",
            createdAt: snapshot.message.createdAt || new Date().toISOString(),
            status: snapshot.message.status,
            citations: snapshot.message.citations,
            ...(snapshot.message.citationRanges !== undefined ? { citationRanges: snapshot.message.citationRanges } : {}),
            ...(snapshot.message.sources ? { sources: snapshot.message.sources } : {}),
            ...(snapshot.message.execution ? { execution: snapshot.message.execution } : {}),
            ...(snapshot.message.attachments?.length ? { attachments: snapshot.message.attachments } : {}),
            suggestedActions: readPublicSuggestedActions(snapshot.message),
            ...(snapshot.message.displayAck ? { displayAck: snapshot.message.displayAck } : {}),
            ...(snapshot.message.sourceDisclosure
              ? { sourceDisclosure: snapshot.message.sourceDisclosure }
              : {}),
            ...(snapshot.message.publicKnowledgeIncomplete ? { publicKnowledgeIncomplete: true as const } : {}),
          });
          setConversationState("active");
          if (snapshot.status === "completed") { activeTaskRef.current = null; setActiveTaskId(null); }
          finish();
        } else if (snapshot.status === "waiting_human") {
          // The run stream ends at handoff; the conversation stream owns the
          // live queue/assignment state and may already have a newer update.
          settleActiveRun();
        } else if (["failed", "canceled"].includes(snapshot.status)) {
          activeTaskRef.current = null;
          setActiveTaskId(null);
          setError(snapshot.errorMessage || t.errorGeneric);
          finish();
        }
      } catch {
        // A malformed event is transient; EventSource can continue receiving
        // the authoritative terminal snapshot from the same run.
      }
    });
    source.addEventListener("error", () => {
      // EventSource reconnects automatically. Do not turn a short network
      // interruption or a server-side stream rotation into a failed reply.
      // The deadline above remains the final user-facing failure boundary.
    });
  }

  function settleActiveRun() {
    activeTaskRef.current = null;
    setActiveTaskId(null);
    activeRunSourceRef.current?.close();
    activeRunSourceRef.current = null;
    if (activeRunTimeoutRef.current !== null) {
      window.clearTimeout(activeRunTimeoutRef.current);
      activeRunTimeoutRef.current = null;
    }
    activeClientMessageIdRef.current = null;
    setStreamingReply("");
    setStreamingPhase(null);
    setProgress(undefined);
    setBusy(false);
  }

  function appendAssistant(message: ChatMessage) {
    setMessages((current) => current.some((item) => item.id === message.id) ? current : [...current, message]);
  }

  const accessMode = usage.accessMode ?? props.accessMode;
  const accessPresentation = accessMode === "FREE"
    ? { label: t.unlimitedFreeAccess, value: t.unlimitedAccessValue }
    : accessMode === "CREDITS_ONLY"
      ? { label: t.creditsOnlyAccess, value: null }
      : {
          label: t.freeAllowanceLabel,
          value: t.allowanceValue(
            usage.freeRepliesRemaining,
            props.freeReplyLimit,
          ),
        };
  const totalCredits = Math.max(
    usage.serviceCreditsAvailable + usage.serviceCreditsReserved,
    usage.serviceCreditsPurchased,
  );
  const remainingPurchasedCredits = usage.serviceCreditsAvailable
    + usage.serviceCreditsReserved;
  const totalAllowance = (
    accessMode === "CREDITS_ONLY" ? 0 : props.freeReplyLimit
  ) + totalCredits;
  const remainingAllowance = usage.freeRepliesRemaining
    + usage.serviceCreditsAvailable
    + usage.serviceCreditsReserved;
  const { known: allowanceKnown, label: allowancePresentation } = sessionAllowancePresentation({
    locale: props.locale,
    hydrating,
    invalid: files.invalid,
    scope: usageScope,
    confirmedFor: usage.confirmedFor,
    label: accessMode === "FREE"
      ? t.unlimitedRemaining
      : t.remainingAllowance(remainingAllowance, totalAllowance),
  });
  const sendLabel = hydrating ? t.loadingHistory : busy || files.busy ? t.sending : csvPending ? t.uploadCsv : t.send;
  const serviceAttentionRequired =
    accessMode === "CREDITS_ONLY"
    || (
      accessMode === "TRIAL_THEN_CREDITS"
      && usage.freeRepliesRemaining === 0
    );
  const serviceContentVisible = serviceAttentionRequired || showServices;
  const supportsPaidContinuation = accessMode !== "FREE" && (
    accessMode === "CREDITS_ONLY"
    || Boolean(service)
    || props.hasServicePackages
    || usage.serviceCreditsAvailable > 0
  );
  const awaitingHuman = humanActive || ["human_active", "needs_human", "waiting_human"].includes(conversationState);
  const continuationBlocked =
    !awaitingHuman && supportsPaidContinuation
    && serviceContentVisible
    && usage.serviceCreditsAvailable === 0;
  const serviceCreditsPending =
    continuationBlocked && usage.serviceCreditsReserved > 0;
  const servicePurchaseRequired =
    continuationBlocked && usage.serviceCreditsReserved === 0;
  const lastFreeReply =
    !awaitingHuman && accessMode === "TRIAL_THEN_CREDITS"
    && usage.freeRepliesRemaining === 1
    && usage.serviceCreditsAvailable === 0
    && props.serviceCreditPurchaseEnabled;
  const serviceGateCoversError = Boolean(
    allowanceKnown
    && serviceAttentionRequired
    && error
    && [
      t.serviceCreditRequired,
      t.serviceCreditUnavailable,
      t.serviceCreditUnavailableWithHandoff,
    ].includes(error),
  );
  const responder = resolveResponderPresentation({
    busy,
    conversationState,
    humanActive,
    hydrating,
    locale: props.locale,
  });
  const attachmentDescription = [
    historyUnavailable && "representative-history-error",
    csvPending && "csv-upload-hint",
    csvPending && files.open && files.notice && !files.invalid && "file-task-notice",
    error && !serviceGateCoversError && "representative-chat-error",
  ].filter(Boolean).join(" ") || undefined;
  const composerDescription = attachmentDescription ?? (computeAssist ? "representative-compute-assist" : undefined);
  const sessionSummary = responder.kind === "human"
    ? t.humanActiveDetail
    : responder.kind === "offline"
      ? t.connectionInterruptedDetail
      : responder.kind === "error"
        ? t.failedReplyDetail
        : null;
  async function requestHuman() {
    if (!props.audienceAuthenticated || props.serviceAccountMissing) {
      setLoginNotice(n => n + 1);
      return;
    }
    if (busy || hydrating || awaitingHuman || handoffControlBusy || requestingHandoff.current) return;
    requestingHandoff.current = true;
    const before = historyEvents.current;
    setHandoffControlBusy(true);
    setError(null);
    try {
      // Retry a lost response with the same id. Do not send the chat draft or attachments.
      const requestId = handoffRequestId.current ??= crypto.randomUUID();
      const response = await fetch(`/reps/${props.representativeSlug}/handoff`, {
        method: "POST", headers: handoffHeaders(),
        body: JSON.stringify({ action: "request", requestId }),
      });
      const result = await response.json() as { status?: string; code?: string; handoffId?: string };
      if (!response.ok) {
        if (response.status < 500 && response.status !== 429) handoffRequestId.current = null;
        if (response.status === 401) {
          setError(zh ? "请重新登录后申请人工接待。" : "Sign in again to request a human.");
        } else if (result.code === "audience_changed") {
          setError(zh ? "登录账号已变化，请刷新页面后再申请。" : "Your account has changed. Reload before requesting human service.");
        } else if (result.code === "handoff_entitlement_required") {
          setError(zh ? "当前没有可用的人工权益，可能已用完或已过期。请查看含人工接待的套餐。"
            : "No human support visits are available. Check your remaining visits and expiry date.");
        } else if (result.code === "active_request_exists") {
          setError(zh ? "你已有人工申请，请回到原会话查看。" : "Check the existing request in your original conversation.");
        } else if (result.code === "handoff_disabled" || result.code === "representative_unavailable") {
          setError(zh ? "当前暂不接受人工申请。" : "Human support is currently unavailable.");
        } else if (result.code === "handoff_request_closed") {
          setError(zh ? "上一次人工申请已结束。如仍有需要，请重新申请。" : "Your last request has ended. You can start a new one.");
        } else if (response.status === 429) {
          setError(zh ? "申请过于频繁，请稍后重试。" : "Too many requests. Try again later.");
        } else throw new Error("unconfirmed");
        return;
      }
      if (result.status !== "waiting_human" && result.status !== "human_active") throw new Error("unconfirmed");
      handoffRequestId.current = null;
      if (await refreshRacingHandoff(before)) return;
      setActiveHandoffId(result.handoffId);
      if (result.status === "human_active") setHumanActive(true);
      setConversationState(result.status);
    } catch {
      setError(zh ? "未能确认人工申请，请重试或刷新查看接待状态。" : "Could not confirm your request. Retry or refresh to check its status.");
    } finally {
      requestingHandoff.current = false;
      setHandoffControlBusy(false);
    }
  }
  const canAskHuman = service?.handoff && !["human", "waiting"].includes(responder.kind);
  const skillAction = !humanActive && !servicePurchaseRequired ? (
    <button className={service ? "d-button d-ghost" : "button-secondary"} disabled={busy || hydrating || files.busy}
      aria-expanded={skillPickerOpen} aria-controls={skillPickerOpen ? "representative-chat-skill-picker" : undefined}
      onClick={() => {
        setSkillPickerOpen(!skillPickerOpen);
        if (!skillPickerOpen) void loadSkillCatalog();
      }} type="button">
      {selectedSkill ? skillCatalog.skills.find(skill => skill.choice === selectedSkill)?.name ?? skillLabel.button : skillLabel.button}
    </button>
  ) : null;
  const quickQuestions = faqQuestions.length > 0 && service ? (
    <section className="d-public-faq" aria-label={zh ? "常见问题" : "FAQ"}>
      <h2><MessagesSquare/>{zh ? "常见问题" : "FAQ"}</h2>
      <div className="d-public-prompts">{faqQuestions.map((q, i) =>
        <button type="button" className="d-button" key={q} title={q} disabled={busy || hydrating} onClick={() => sendFaqQuestion(q)}>
          <span aria-hidden="true" className="d-public-faq-number">{i+1}</span><span>{q}</span>
        </button>)}</div>
    </section>
  ) : null;
  return (
    <section className={service ? "d-public-layout" : "representative-conversation-shell"} id="chat">
      {loginNotice > 0 && (!props.audienceAuthenticated || props.serviceAccountMissing) && (
        <div className="d-login-notice" role="status">
          <UserRound size={18} />
          <span>{props.serviceAccountMissing
            ? (zh ? "当前账号未关联有效身份，请重新登录后再申请。" : "No verified account is linked. Sign in again to request help.")
            : zh ? "申请人工服务前，请先登录 Delegate。登录后请重新申请。" : "Please sign in to Delegate, then request a human again."}</span>
          <a href={buildPublicAudienceLoginHref(props.representativeSlug, props.locale)}>{zh ? "去登录" : "Sign in"}</a>
          <button type="button" aria-label={zh ? "关闭提示" : "Dismiss"} onClick={() => setLoginNotice(0)}>×</button>
        </div>
      )}
      <div className={service ? "d-public-column" : `representative-chat-first-grid${profileRailOpen ? " is-profile-open" : " is-profile-collapsed"}${profileRailReady ? "" : " is-profile-pending"}`}>
        <div className={service ? "d-public-chat" : messages.length <= 1 ? "representative-chat-surface is-empty" : "representative-chat-surface"}>
          {service ? <ServiceHeader service={service} status={responder.label}/> :
          <header aria-label={t.sessionLabel} className="representative-conversation-heading representative-chat-header">
            <div className="representative-chat-identity">
              <span aria-hidden="true" className="representative-chat-identity-avatar">
                {getAvatarInitials(props.representativeName)}
              </span>
              <span>
                <small>{t.digitalRepresentativeLabel}</small>
                <strong>{props.representativeName}</strong>
              </span>
            </div>
            <div className="representative-conversation-controls">
              <div className={`representative-conversation-status is-${responder.kind}`} aria-live="polite">
                <strong className={`representative-responder-pill is-${responder.kind}`}>
                  <i aria-hidden="true" />{responder.label}
                </strong>
              </div>
              <button
                aria-label={profileRailOpen ? t.hideProfilePanel : t.showProfilePanel}
                aria-controls="representative-profile-rail"
                aria-expanded={profileRailOpen}
                aria-haspopup={profileRailCompact ? "dialog" : undefined}
                className="representative-profile-rail-toggle"
                onClick={(event) => {
                  profileRailOpenerRef.current = event.currentTarget;
                  setProfileRailVisibility(!profileRailOpen);
                }}
                ref={profileRailToggleRef}
                title={profileRailOpen ? t.hideProfilePanel : t.showProfilePanel}
                type="button"
              >
                <ProfilePanelIcon />
              </button>
            </div>
          </header>}
          <div
            ref={chatLogRef}
            className={service ? "d-public-transcript" : "representative-chat-log"}
            role="log"
            aria-label={props.locale === "zh" ? "对话记录" : "Conversation history"}
            aria-relevant="additions"
            aria-atomic="false"
            onScroll={(event) => {
              const chatLog = event.currentTarget;
              keepChatPinnedRef.current =
                chatLog.scrollHeight - chatLog.scrollTop - chatLog.clientHeight <= 80;
            }}
          >
            {messages.map((message) => {
              const visibleStatus = getVisitorMessageStatus(message.status, props.locale);
              const isOperator = message.senderType === "operator";
              const isSystem = message.senderType === "system" || message.senderType === "tool";
              const isCopied = copiedMessageId === message.id;
              const isCopyFailed = copyFailedMessageId === message.id;
              const senderName = message.role === "user"
                ? t.youLabel
                : isOperator
                  ? message.senderDisplayName || props.ownerName
                  : isSystem
                    ? message.senderType === "tool" ? t.taskUpdateLabel : t.systemLabel
                    : props.representativeName;
              const displayText = localizeSystemMessage(message.text, message.senderType, props.locale);
              const displayTime = formatMessageTime(message.createdAt, props.locale, t.justNow);
              const displayDateTime = formatMessageDateTime(message.createdAt, props.locale);

              if (isSystem) {
                return (
                  <article className={`representative-system-message${message.senderType === "tool" ? " is-task-update" : ""}`} key={message.id}>
                    <header className="representative-system-message-header">
                      <strong>{senderName}</strong>
                      <time dateTime={message.createdAt} title={displayDateTime}>{displayTime}</time>
                    </header>
                    <p>{displayText}</p>
                    {message.correctionNotice && <details><summary>{props.locale==="zh"?"查看修正详情":"View correction"}</summary><p>{props.locale==="zh"?"修正前":"Before"} · {message.correctionNotice.before}</p><p>{props.locale==="zh"?"修正后":"After"} · {message.correctionNotice.after}</p>{message.correctionNotice.note && <p>{message.correctionNotice.note}</p>}</details>}
                    {message.attachments?.length ? (
                      <div className="representative-chat-artifacts">
                        <strong>{t.artifactsLabel}</strong>
                        {message.attachments.map((attachment) => (
                          <div className="representative-chat-artifact" key={attachment.id}>
                            {attachment.mimeType?.startsWith("image/") && attachment.url ? (
                              <img alt={attachment.fileName} src={`${attachment.url}?inline=1`} />
                            ) : null}
                            <div>
                              <span>{attachment.fileName}</span>
                              <small>{[attachment.mimeType, formatAttachmentBytes(attachment.sizeBytes)].filter(Boolean).join(" · ")}</small>
                            </div>
                            {attachment.url ? <a href={attachment.url}>{t.downloadArtifact}</a> : null}
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </article>
                );
              }

              return (
                <article className={service ? "d-public-message" + (message.role === "user" ? " is-visitor" : "") : `representative-chat-message representative-chat-message-${message.role}${isOperator ? " is-operator" : ""}`} key={message.id}>
                  {service ? (message.role === "user" ? <span className="d-public-avatar is-visitor" aria-hidden="true">{zh?"访":"V"}</span> :
                    isOperator ? <span className="d-public-avatar" aria-hidden="true"><UserRound/></span> : <Portrait service={service}/>) : <div
                    aria-label={message.role === "user" ? t.visitorAvatarLabel : isOperator ? t.humanAvatarLabel(senderName) : t.aiAvatarLabel(senderName)}
                    className={`representative-message-avatar${message.role === "user" ? " is-visitor" : isOperator ? " is-operator" : " is-ai"}`}
                    role="img"
                  >
                    <span aria-hidden="true">{getAvatarInitials(senderName)}</span>
                    {!isOperator && message.role === "assistant" ? (
                      <b aria-label={t.aiAvatarBadgeLabel}>AI</b>
                    ) : null}
                  </div>}
                  <div className={service ? "d-public-message-content" : "representative-message-content"}>
                    {service && <span className="d-public-speaker">{senderName}{isOperator ? (zh ? " · 人工" : " · Human") : ""}</span>}
                    <div className={service ? "d-public-bubble" : "representative-message-bubble"}>
                      {message.corrected && <small>{props.locale==="zh"?"委托人已纠正":"Corrected by owner"}</small>}
                      {message.publicKnowledgeIncomplete ? (
                        <small className="representative-answer-source-disclosure">{t.publicKnowledgeIncomplete}</small>
                      ) : null}
                      {(!service || (message.text && !(message.text === "[附件]" && message.attachments?.length))) && <PublicChatText text={message.text} authenticated={Boolean(props.audienceAuthenticated)} ranges={message.citationRanges} messageId={message.id} representativeSlug={props.representativeSlug} locale={props.locale} />}
                  {message.role === "assistant" && !isOperator ? <>{message.citationRanges === undefined ? <PublicAnswerSources sources={message.sources} citations={message.citations} locale={props.locale} /> : null}<PublicExecution calls={message.execution} locale={props.locale} /></> : null}
                  {message.role === "assistant"
                    && !message.sources?.length && !message.citations?.length
                    && message.sourceDisclosure
                    && message.sourceDisclosure !== "general_model"
                    && !hasInlineAnswerSourceDisclosure(message.text)
                    && !isOperator ? (
                    <small className="representative-answer-source-disclosure">
                      {message.sourceDisclosure === "same_conversation"
                        ? t.sameConversationSourceDisclosure
                        : message.sourceDisclosure === "authorized_knowledge_or_memory"
                          ? t.authorizedKnowledgeOrMemorySourceDisclosure
                        : message.sourceDisclosure === "unverified_tool_fallback"
                          ? t.unverifiedToolFallbackSourceDisclosure
                          : t.generalModelSourceDisclosure}
                    </small>
                  ) : null}
                  {message.role === "assistant" && message.suggestedActions?.some(action => action.type === "login") ? props.audienceAuthenticated ? (
                    <small>{zh ? "登录不会自动提交申请。请以当前账号的申请状态为准。" : "Signing in does not submit requests. Check your current request status."}</small>
                  ) : (
                    <a href={buildPublicAudienceLoginHref(props.representativeSlug, props.locale)}>
                      {props.locale === "zh" ? "登录后继续" : "Log in to continue"}
                    </a>
                  ) : null}
                  {message.role === "assistant" && message.suggestedActions?.some(action => action.type === "view_faq") ? (
                    <a href={buildLocalizedHref(`/reps/${encodeURIComponent(props.representativeSlug)}/faq`, props.locale)}>
                      {props.locale === "zh" ? "查看常见问题" : "View frequently asked questions"}
                    </a>
                  ) : null}
                  {service && message.role === "user" && message.attachments?.length ? (
                    <div className="d-public-message-files" aria-label={zh ? "消息附件" : "Attachments"}>
                      {message.attachments.map(file => <div className="d-public-file" key={file.id}>
                        <span className="d-public-file-icon"><FileText/></span>
                        <div className="d-public-file-meta"><strong title={file.fileName}>{file.fileName}</strong><span>{formatAttachmentBytes(file.sizeBytes)}</span></div>
                        {file.url && <a href={file.url}>{t.downloadArtifact}</a>}
                      </div>)}
                    </div>
                  ) : message.attachments?.length ? (
                    <div className="representative-chat-artifacts">
                      <strong>{t.artifactsLabel}</strong>
                      {message.attachments.map((attachment) => (
                        <div className="representative-chat-artifact" key={attachment.id}>
                          {attachment.mimeType?.startsWith("image/") && attachment.url ? (
                            <img alt={attachment.fileName} src={`${attachment.url}?inline=1`} />
                          ) : null}
                          <div>
                            <span>{attachment.fileName}</span>
                            <small>{[attachment.mimeType, formatAttachmentBytes(attachment.sizeBytes)].filter(Boolean).join(" · ")}</small>
                          </div>
                          {attachment.url ? <a href={attachment.url}>{t.downloadArtifact}</a> : null}
                        </div>
                      ))}
                    </div>
                  ) : null}
                    </div>
                    {service && message.id === "welcome" && messages.length === 1 && <GuideQuestions service={service} faq={faqQuestions} send={sendFaqQuestion} disabled={busy || hydrating}/>}
                    {(!service || (message.id !== "welcome" && message.text && message.text !== "[附件]")) && <footer className="representative-message-actions">
                      {visibleStatus ? <span className="representative-message-status">{visibleStatus}</span> : null}
                      <span className="representative-message-actions-tools">
                        <time className="representative-message-time" dateTime={message.createdAt} title={displayDateTime}>{displayTime}</time>
                        <button
                          aria-label={isCopied
                            ? t.copiedAction
                            : isCopyFailed
                              ? t.copyFailedAction
                              : t.copyMessageAction(senderName)}
                          className={`representative-message-copy${isCopied ? " is-copied" : ""}${isCopyFailed ? " is-failed" : ""}`}
                          onClick={() => void handleCopyMessage(message)}
                          title={isCopied ? t.copiedAction : isCopyFailed ? t.copyFailedAction : t.copyAction}
                          type="button"
                        >
                          <CopyIcon />
                          <span aria-live="polite">
                            {isCopied ? t.copiedAction : isCopyFailed ? t.copyFailedAction : t.copyAction}
                          </span>
                        </button>
                      </span>
                    </footer>}
                  </div>
                </article>
              );
            })}
            {busy && responder.kind === "ai" ? (
              <article className={service ? "d-public-message" : "representative-chat-message representative-chat-message-assistant is-pending"}>
                {service ? <Portrait service={service}/> :
                <div aria-label={t.aiAvatarLabel(props.representativeName)} className="representative-message-avatar is-ai" role="img">
                  <span aria-hidden="true">{getAvatarInitials(props.representativeName)}</span>
                  <b aria-label={t.aiAvatarBadgeLabel}>AI</b>
                </div>}
                <div className={service ? "d-public-message-content" : "representative-message-content"}>
                  {service && <span className="d-public-speaker">{service.name}</span>}
                  <div className={service ? "d-public-bubble" : "representative-message-bubble"}>
                    <PublicChatText
                      text={streamingReply || ""}
                    />
                    <PublicRunProgress progress={progress} now={progressNow} locale={props.locale} />
                    {streamingPhase && streamingPhase !== "withheld" ? (
                      <p className="field-hint" role="status">{streamingPhase === "verifying" ? t.verifyingPreview : streamingPhase === "revising" ? t.revisingPreview : t.generatingPreview}</p>
                    ) : null}
                  </div>
                </div>
              </article>
            ) : null}
          </div>

          {!service && (props.featuredFaqPersistent || (messages.length === 1 && messages[0]?.id === "welcome")) && faqQuestions.length > 0 ? (
            <div className="representative-chat-starters" aria-label={t.faqSuggestionsLabel}>
              <span>{t.faqSuggestionsLabel}</span>
              <div>{faqQuestions.map((question) => (
                <button
                  disabled={busy || hydrating}
                  key={question}
                  onClick={() => sendFaqQuestion(question)}
                  type="button"
                >
                  {question}
                </button>
              ))}</div>
            </div>
          ) : null}

          <div className="representative-chat-input-dock">
          {props.audienceAuthenticated && files.open && <FileTaskPanel files={files} locale={props.locale} />}
          <RepresentativeRequestPrompt
            apiRef={requestPromptRef}
            revealIfCovered={files.open ? files.toggle : undefined}
            locale={props.locale}
            key={JSON.stringify([props.representativeSlug, props.audienceAuthenticated, props.checkoutScope])}
            checkoutScope={props.checkoutScope ?? null}
            slug={props.representativeSlug}
            authenticated={Boolean(props.audienceAuthenticated && !props.serviceAccountMissing)}
            refreshKey={`${messages.at(-1)?.id ?? ""}:${busy}`}
          />
          <form className={service ? "d-public-compose d-public-form" : "representative-chat-form representative-chat-composer"} onSubmit={handleSubmit}>
            {quickQuestions}
            {(!service || props.audienceAuthenticated || responder.kind === "human" || responder.kind === "waiting") && <header className="representative-chat-composer-header">
              <span className="representative-chat-composer-recipient">{responder.kind === "human"
                ? t.humanComposerContext
                : responder.kind === "waiting"
                  ? t.waitingComposerContext
                  : t.aiComposerContext}</span>
              {props.audienceAuthenticated && <button
                className="representative-request-history"
                type="button"
                aria-expanded={files.open}
                aria-controls={files.open ? "file-tasks" : undefined}
                onClick={files.toggle}
              >
                {props.locale === "zh" ? "文件任务" : "File tasks"}
                {fileQuestions > 0 && (props.locale === "zh" ? ` · ${fileQuestions} 项待答` : ` · ${fileQuestions} waiting`)}
              </button>}
              <a href={buildLocalizedHref(`/reps/${encodeURIComponent(props.representativeSlug)}/requests`, props.locale)} className="representative-request-history" hidden={Boolean(service)}>
                {props.locale === "zh" ? "申请记录 / 手填申请" : "Requests / application form"}
              </a>
              {responder.kind === "waiting" || responder.kind === "human" ? (
                <button
                  className="representative-handoff-control-trigger"
                  disabled={handoffControlBusy || hydrating}
                  onClick={() => setHandoffConfirmation({
                    action: responder.kind === "human" ? "end_human_service" : "cancel_request",
                    handoffId: activeHandoffId,
                  })}
                  type="button"
                >
                  {responder.kind === "human"
                    ? t.endHumanService
                    : t.cancelHandoffRequest}
                </button>
              ) : null}
            </header>}
            {handoffConfirmation ? (
              <div
                aria-labelledby="representative-handoff-confirmation-title"
                className="representative-handoff-confirmation"
                role="alertdialog"
              >
                <div>
                  <strong id="representative-handoff-confirmation-title">
                    {handoffConfirmation.action === "cancel_request"
                      ? t.cancelHandoffTitle
                      : t.endHumanServiceTitle}
                  </strong>
                  <p>{handoffConfirmation.action === "cancel_request"
                    ? t.cancelHandoffDetail
                    : t.endHumanServiceDetail}</p>
                </div>
                <div className="button-row">
                  <button
                    className="button-secondary"
                    disabled={handoffControlBusy}
                    onClick={() => setHandoffConfirmation(null)}
                    type="button"
                  >
                    {t.keepHumanService}
                  </button>
                  <button
                    className="button-primary"
                    disabled={handoffControlBusy}
                    onClick={() => void confirmHandoffControl()}
                    type="button"
                  >
                    {handoffControlBusy
                      ? t.updatingHumanService
                      : handoffConfirmation.action === "cancel_request"
                        ? t.confirmCancelHandoff
                        : t.confirmEndHumanService}
                  </button>
                </div>
              </div>
            ) : null}
            {service && pendingAttachments.length > 0 && <section className="d-public-attachments">
              <div className="d-public-attachments-heading"><Paperclip/>{zh?"待发送附件":"Attachments"}<span>{pendingAttachments.length}</span></div>
              <div className="d-public-attachment-list">{pendingAttachments.map((file,i) => <div key={i} className="d-public-file">
                <span className="d-public-file-icon"><FileText/></span>
                <div className="d-public-file-meta"><strong title={file.name}>{file.name}</strong>
                  <span>{formatAttachmentBytes(file.size)} · {busy ? (zh?"发送中":"Sending") : (zh?"待发送":"Ready")}</span></div>
                <button type="button" className="d-button" disabled={busy || hydrating || files.busy} aria-label={t.removeAttachment(file.name)}
                  onClick={() => removeAttachment(i)}><X/></button>
              </div>)}</div>
            </section>}
            {service && <label htmlFor="representative-chat-input" className="d-public-question-label">{zh ? "向对外代理提问" : "Ask a question"}</label>}
            <div className={service ? undefined : "representative-chat-composer-body"}>
              <textarea
                aria-describedby={composerDescription}
                aria-label={t.inputLabel}
                className={service ? undefined : "dashboard-textarea representative-chat-textarea"} maxLength={service ? 2000 : undefined}
                id="representative-chat-input"
                onChange={(event) => { inputEdits.current++; setInput(event.target.value); }}
                onKeyDown={(event) => {
                  if (
                    event.key !== "Enter"
                    || event.shiftKey
                    || event.nativeEvent.isComposing
                    || hydrating
                    || busy
                  ) return;
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }}
                placeholder={service ? (zh ? "说说你的问题，或希望完成什么…" : "Ask a question or describe your task…") : t.placeholder}
                ref={inputRef}
                rows={service ? 2 : 3}
                value={input}
              />
            </div>
            {skillPickerOpen && !humanActive ? (
              <div className="representative-chat-skill-picker" id="representative-chat-skill-picker">
                {skillCatalog.skills.length > 0 && (
                  <label>
                    <span>{skillLabel.button}</span>
                    <select disabled={busy || hydrating || skillCatalogLoading} onChange={event => setSelectedSkill(event.target.value)} value={selectedSkill}>
                      <option value="">{skillLabel.automatic}</option>
                      {skillCatalog.skills.map(skill => (
                        <option key={skill.choice} value={skill.choice}>{skill.name} · {skill.slug} · {skill.version}</option>
                      ))}
                    </select>
                  </label>
                )}
                {skillCatalogLoading ? <span role="status">{skillLabel.loading}</span>
                  : skillCatalogError || skillCatalog.state === "partial" ? (
                    <div role="status"><span>{skillCatalogError ? skillLabel.unavailable : skillLabel.partial}</span>
                      <button className="button-secondary" type="button" onClick={() => void loadSkillCatalog()}>{skillLabel.retry}</button>
                    </div>
                  ) : skillCatalog.skills.length === 0 ? <span role="status">{skillLabel.empty}</span> : null}
                {!skillCatalogLoading && !skillCatalogError && skillCatalog.nextOffset !== null ? (
                  <button className="button-secondary" type="button" onClick={() => void loadSkillCatalog(skillCatalog.nextOffset ?? 0)}>{skillLabel.more}</button>
                ) : null}
              </div>
            ) : null}
            {!service && pendingAttachments.length ? (
              <div className="representative-chat-pending-attachments" aria-label={t.selectedAttachments}>
                {pendingAttachments.map((file, index) => (
                  <div key={`${file.name}-${file.size}-${index}`}>
                    <span title={file.name}>{file.name}</span>
                    <small>{formatAttachmentBytes(file.size)}</small>
                    <button
                      aria-label={t.removeAttachment(file.name)}
                      disabled={busy || hydrating || files.busy}
                      onClick={() => removeAttachment(index)}
                      type="button"
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
            ) : null}
            {csvState && <CsvUploadHint locale={props.locale} state={csvState} />}
            {computeAssist && !csvPending ? (
              <div className="representative-compute-assist" id="representative-compute-assist" role="status">
                <div><strong>{computeAssist.title}</strong><span>{computeAssist.detail}</span></div>
                {computeAssist.examples.length ? (
                  <div>{computeAssist.examples.map((example) => <button key={example.value} onClick={() => chooseStarter(example.value)} type="button"><b>{example.label}</b><span>{example.value}</span></button>)}</div>
                ) : null}
              </div>
            ) : null}
            {allowanceKnown && serviceCreditsPending ? (
              <div className="representative-chat-continuation is-pending" role="status">
                <div>
                  <span className="panel-title">{t.continuationEyebrow}</span>
                  <strong>{t.servicePendingTitle}</strong>
                  <p>{t.servicePendingDetail}</p>
                </div>
              </div>
            ) : allowanceKnown && servicePurchaseRequired ? (
              <div className="representative-chat-continuation" role="status">
                <div>
                  <span className="panel-title">{t.continuationEyebrow}</span>
                  <strong>{t.serviceGateTitle(accessMode)}</strong>
                  <p>
                    {props.serviceCreditPurchaseEnabled
                      ? t.serviceGateDetail
                      : service && props.hasServicePackages
                        ? (zh ? "套餐暂时无法支付，请稍后再试。" : "Checkout is temporarily unavailable. Try again later.")
                        : props.humanInLoop
                        ? t.serviceGateHandoffDetail
                        : t.commerceUnavailableDetail(false)}
                  </p>
                </div>
                {props.serviceCreditPurchaseEnabled ? (
                  <button
                    className="button-primary"
                    onClick={(event) => openProfileSection("services", event.currentTarget)}
                    type="button"
                  >
                    {t.openRecharge}
                  </button>
                ) : props.humanInLoop && (!service || !props.hasServicePackages) ? (
                  <button
                    className="button-secondary"
                    onClick={(event) => revealProfileRail(event.currentTarget)}
                    type="button"
                  >
                    {t.handoffAction}
                  </button>
                ) : null}
              </div>
            ) : allowanceKnown && lastFreeReply ? (
              <div className="representative-chat-usage-note" role="status">
                <span>{t.lastFreeReplyDetail}</span>
                <button onClick={(event) => openProfileSection("services", event.currentTarget)} type="button">
                  {t.previewServices}
                </button>
              </div>
            ) : null}
            {service ? <div className="d-public-compose-actions">
              <input accept={PUBLIC_CHAT_ATTACHMENT_ACCEPT} aria-label={t.addAttachments} aria-describedby={attachmentDescription} hidden multiple onChange={selectAttachments} ref={attachmentInputRef} type="file"/>
              <button type="button" className="d-button d-public-attach-button" aria-describedby={attachmentDescription} disabled={busy || hydrating || files.busy || pendingAttachments.length >= PUBLIC_CHAT_ATTACHMENT_MAX_FILES}
                onClick={() => attachmentInputRef.current?.click()}><Paperclip/>{t.attach}</button>
              <div>
                {canAskHuman && <button className="d-button d-ghost" type="button" disabled={busy || hydrating || handoffControlBusy} onClick={requestHuman}><UserRound/>{zh?"申请人工":"Request a human"}</button>}
                {activeTaskId && <button type="button" className="d-button" disabled={taskControlBusy || hydrating} onClick={() => void stopActiveTask()}>{taskControlBusy?t.stoppingTask:t.stopTask}</button>}
                {skillAction}
                <button type="submit" className="d-button d-primary" aria-describedby={attachmentDescription}
                  disabled={busy || hydrating || files.busy || csvBlocked || (!input.trim() && !pendingAttachments.length)}>
                  {sendLabel}<ArrowUp/>
                </button>
              </div>
            </div> : <footer className="dashboard-form-footer representative-chat-composer-actions">
              <div className="button-row">
                {skillAction}
                <input
                  accept={PUBLIC_CHAT_ATTACHMENT_ACCEPT}
                  aria-label={t.addAttachments}
                  aria-describedby={attachmentDescription}
                  hidden
                  multiple
                  onChange={selectAttachments}
                  ref={attachmentInputRef}
                  type="file"
                />
                <button
                  aria-label={t.addAttachments}
                  aria-describedby={attachmentDescription}
                  className="button-secondary representative-chat-attach"
                  disabled={busy || hydrating || files.busy || pendingAttachments.length >= PUBLIC_CHAT_ATTACHMENT_MAX_FILES}
                  onClick={() => attachmentInputRef.current?.click()}
                  type="button"
                >
                  <span aria-hidden="true">＋</span>
                  <span>{t.attach}</span>
                </button>
                <button
                  aria-label={sendLabel === t.send ? t.sendMessageAction : undefined}
                  className="button-primary representative-chat-send"
                  aria-describedby={attachmentDescription}
                  disabled={busy || hydrating || files.busy || csvBlocked || (!input.trim() && !csvPending)}
                  type="submit"
                >
                  <span>{sendLabel}</span>
                  <span aria-hidden="true">&#8593;</span>
                </button>
                {activeTaskId ? (
                  <button className="button-secondary" disabled={taskControlBusy || hydrating} onClick={() => void stopActiveTask()} type="button">
                    {taskControlBusy ? t.stoppingTask : t.stopTask}
                  </button>
                ) : null}
              </div>
            </footer>}
          </form>
          </div>
          {historyUnavailable ? <p id="representative-history-error" className="feedback-error" role="alert">{t.connectionInterruptedDetail}</p> : null}
          {error && !serviceGateCoversError ? <p id="representative-chat-error" className="feedback-error" role="alert">{error}</p> : null}
        </div>

        {service ? <aside className="d-public-services" aria-label={zh?"服务套餐":"Service plans"}>
          <ServiceOffers service={service} paid={accessMode !== "FREE"}>{props.profilePanel}</ServiceOffers>
          <div className="d-public-balance">
            {allowanceKnown ? <>
              <div>{accessPresentation.label}<strong>{accessPresentation.value}</strong></div>
              {(accessMode !== "FREE" || totalCredits > 0) && <div>{t.purchasedServiceCreditsLabel}<strong>{t.purchasedServiceCredits(usage.serviceCreditsAvailable, totalCredits)}</strong></div>}
            </> : <div role="status">{allowancePresentation}</div>}
            {props.hasPublicCommerce && <button className="d-button d-ghost" type="button" onClick={e=>openProfileSection("services",e.currentTarget)}>{t.openServices}</button>}
            <a className="d-button d-ghost" href={buildLocalizedHref("/reps/"+service.slug+"/requests",props.locale)}>{zh?"申请记录 / 手填申请":"Requests / application form"}</a>
          </div>
          <PublishedStatus zh={zh}/>
        </aside> : <><button
          aria-label={t.closeProfilePanel}
          className={`representative-profile-rail-backdrop${profileRailOpen ? " is-open" : ""}`}
          onClick={() => setProfileRailVisibility(false)}
          tabIndex={profileRailOpen ? 0 : -1}
          type="button"
        />
        <aside
          aria-label={t.profilePanelLabel}
          aria-modal={profileRailCompact ? true : undefined}
          className={`representative-session-sidebar representative-profile-rail${profileRailOpen ? " is-open" : " is-collapsed"}`}
          id="representative-profile-rail"
          ref={profileRailRef}
          role={profileRailCompact ? "dialog" : undefined}
          tabIndex={profileRailCompact ? -1 : undefined}
        >
          <header className="representative-profile-rail-header">
            <strong>{t.profilePanelLabel}</strong>
            <button
              aria-label={t.closeProfilePanel}
              onClick={() => setProfileRailVisibility(false)}
              ref={profileRailCloseRef}
              type="button"
            >
              <span aria-hidden="true">×</span>
            </button>
          </header>
          <details className="representative-session-panel representative-session-details" open>
            <summary aria-label={`${t.sessionLabel} ${allowancePresentation}`}>
              <span>{t.sessionLabel}</span>
              <small>{allowancePresentation}</small>
            </summary>
            <div className="representative-session-panel-body">
              {allowanceKnown ? (
                <>
                  <div className="representative-session-row">
                    <span>{accessPresentation.label}</span>
                    {accessPresentation.value ? <strong>{accessPresentation.value}</strong> : null}
                  </div>
                  <div className="representative-session-row is-purchased-credits">
                    <span>{t.purchasedServiceCreditsLabel}</span>
                    <strong>{t.purchasedServiceCredits(
                      remainingPurchasedCredits,
                      totalCredits,
                    )}</strong>
                  </div>
                </>
              ) : null}
              {props.hasPublicCommerce ? (
                <div className="representative-session-actions">
                  <button
                    className="button-secondary"
                    onClick={(event) => openProfileSection("services", event.currentTarget)}
                    type="button"
                  >
                    {t.openServices}
                  </button>
                </div>
              ) : null}
              {sessionSummary ? (
                <p className="representative-session-summary">
                  {sessionSummary}
                </p>
              ) : null}
            </div>
          </details>
          {props.profilePanel}
        </aside></>}
      </div>
    </section>
  );
}

export function sessionAllowancePresentation(input: {
  locale: "zh" | "en";
  hydrating: boolean;
  invalid: boolean;
  scope: string;
  confirmedFor: string | undefined;
  label: string;
}) {
  const t = input.locale === "zh" ? zhCopy : enCopy;
  if (input.hydrating) return { known: false, label: t.allowanceLoading };
  if (input.invalid || input.confirmedFor !== input.scope) {
    return { known: false, label: t.allowanceUnavailable };
  }
  return { known: true, label: input.label };
}

function getVisitorMessageStatus(status: string | undefined, locale: "zh" | "en") {
  if (!status || ["sent", "completed"].includes(status)) return null;
  const labels = locale === "zh"
    ? { accepted: "已发送", queued: "已发送", waiting_human: "等待真人", failed: "发送失败" }
    : { accepted: "Sent", queued: "Sent", waiting_human: "Waiting for a human", failed: "Failed" };
  return labels[status as keyof typeof labels] ?? null;
}

function resolveResponderPresentation(input: {
  busy: boolean;
  conversationState: string;
  humanActive: boolean;
  hydrating: boolean;
  locale: "zh" | "en";
}) {
  const zh = input.locale === "zh";
  const state = input.conversationState.trim().toLowerCase();
  if (input.hydrating) {
    return { kind: "loading", label: zh ? "正在连接会话" : "Connecting" };
  }
  if (input.humanActive || state === "human_active") {
    return { kind: "human", label: zh ? "真人正在接待" : "Human is responding" };
  }
  if (["needs_human", "waiting_human"].includes(state)) {
    return { kind: "waiting", label: zh ? "等待真人接入" : "Waiting for a human" };
  }
  if (state === "unavailable") {
    return { kind: "offline", label: zh ? "连接暂时中断" : "Connection interrupted" };
  }
  if (input.busy) {
    return { kind: "ai", label: zh ? "AI 正在回复" : "AI is replying" };
  }
  if (state === "failed") {
    return { kind: "error", label: zh ? "上次回复失败" : "Last reply failed" };
  }
  return { kind: "ai", label: zh ? "AI 正在接待" : "AI is responding" };
}

function getAvatarInitials(value: string) {
  const normalized = value.trim();
  if (!normalized) return "D";
  const words = normalized.split(/\s+/u).filter(Boolean);
  if (words.length > 1) {
    return words.slice(0, 2).map((word) => Array.from(word)[0]).join("").toUpperCase();
  }
  return Array.from(normalized).slice(0, 2).join("").toUpperCase();
}

function formatMessageTime(
  value: string | undefined,
  locale: "zh" | "en",
  fallback: string,
) {
  if (!value) return fallback;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return fallback;
  const now = new Date();
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  return new Intl.DateTimeFormat(locale === "zh" ? "zh-CN" : "en", {
    ...(sameDay ? {} : { day: "numeric" as const, month: "short" as const }),
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function localizeSystemMessage(
  text: string,
  senderType: ChatMessage["senderType"],
  locale: "zh" | "en",
) {
  if (senderType !== "system") return text;

  const operatorJoined = /^Human operator (.+) joined the conversation\.$/u.exec(text);
  if (operatorJoined) {
    return locale === "zh"
      ? `真人接待 ${operatorJoined[1]} 已加入会话。`
      : text;
  }

  if (text === "The human operator returned this conversation to the digital representative.") {
    return locale === "zh"
      ? "真人已结束接待，对外代理将继续回复。"
      : text;
  }

  if (text === "The audience canceled the human handoff request. The digital representative may continue.") {
    return locale === "zh"
      ? "你已取消人工接管请求，对外代理将继续回复。"
      : text;
  }

  if (text === "The audience ended human service. The digital representative may continue.") {
    return locale === "zh"
      ? "你已结束人工接待，对外代理将继续回复。"
      : text;
  }

  return text;
}

function formatMessageDateTime(
  value: string | undefined,
  locale: "zh" | "en",
) {
  if (!value) return undefined;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return undefined;
  return new Intl.DateTimeFormat(locale === "zh" ? "zh-CN" : "en", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

async function copyTextToClipboard(value: string) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return;
    } catch {
      // Some embedded browsers expose Clipboard but reject writes. Continue
      // through the explicit selection fallback before reporting failure.
    }
  }

  const fallback = document.createElement("textarea");
  fallback.value = value;
  fallback.setAttribute("readonly", "");
  fallback.style.position = "fixed";
  fallback.style.opacity = "0";
  document.body.appendChild(fallback);
  fallback.select();
  const copied = document.execCommand("copy");
  fallback.remove();
  if (!copied) throw new Error("copy_failed");
}

function CopyIcon() {
  return (
    <svg aria-hidden="true" fill="none" height="14" viewBox="0 0 16 16" width="14">
      <rect height="9" rx="1.5" stroke="currentColor" width="9" x="5.5" y="5.5" />
      <path d="M3 10.5H2.5a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1h7a1 1 0 0 1 1 1V3" stroke="currentColor" strokeLinecap="round" />
    </svg>
  );
}

function ProfilePanelIcon() {
  return (
    <svg aria-hidden="true" fill="none" height="18" viewBox="0 0 20 20" width="18">
      <rect height="15" rx="2" stroke="currentColor" width="16" x="2" y="2.5" />
      <path d="M12.5 2.5v15" stroke="currentColor" />
      <path d="M14.75 7h1.75M14.75 10h1.75M14.75 13h1.75" stroke="currentColor" strokeLinecap="round" />
    </svg>
  );
}

function createClientMessageId() {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `web-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function buildPublicChatRequestBody(input: {
  message: string;
  clientMessageId: string;
  memoryDisclosure: {
    policyRevision: number | null;
    fingerprint: string;
  };
  attachments: File[];
}): string | FormData {
  if (!input.attachments.length) {
    return JSON.stringify({
      message: input.message,
      clientMessageId: input.clientMessageId,
      memoryDisclosure: input.memoryDisclosure,
    });
  }
  const form = new FormData();
  form.set("message", input.message);
  form.set("clientMessageId", input.clientMessageId);
  form.set("memoryDisclosure", JSON.stringify(input.memoryDisclosure));
  for (const attachment of input.attachments) {
    form.append("attachments", attachment, attachment.name);
  }
  return form;
}

function resolvePublicChatAttachmentMimeType(file: Pick<File, "name" | "type">) {
  const normalized = file.type.trim().toLowerCase();
  if (normalized && normalized !== "application/octet-stream") return normalized;
  const extension = file.name.toLowerCase().split(".").pop();
  return extension === "json"
    ? "application/json"
    : extension === "pdf"
      ? "application/pdf"
      : extension === "jpg" || extension === "jpeg"
        ? "image/jpeg"
        : extension === "png"
          ? "image/png"
          : extension === "webp"
            ? "image/webp"
            : extension === "csv"
              ? "text/csv"
              : extension === "md" || extension === "markdown"
                ? "text/markdown"
                : extension === "txt"
                  ? "text/plain"
                  : "application/octet-stream";
}

function formatAttachmentBytes(value: number | undefined) {
  if (typeof value !== "number") return "";
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function hasInlineAnswerSourceDisclosure(value: string) {
  return /(?:^|\n)(?:来源说明：|Source note:)/iu.test(value);
}

function getComputeAssist(value: string, locale: "zh" | "en", enabled: boolean) {
  const normalized = value.trim();
  if (!/^\/compute(?:\s|$)/i.test(normalized)) return null;
  const zh = locale === "zh";
  if (!enabled) {
    return {
      title: zh ? "此代表未启用隔离计算" : "Isolated compute is not enabled",
      detail: zh ? "你仍可继续普通对话，或联系代表所有者启用该能力。" : "Continue chatting normally or ask the representative owner to enable it.",
      examples: [],
    };
  }
  const examples = [
    { label: zh ? "查看目录" : "List files", value: "/compute ls" },
    { label: zh ? "读取文件" : "Read file", value: "/compute read notes/example.txt" },
    { label: zh ? "生成文件" : "Create file", value: "/compute write notes/example.txt ::: 示例内容" },
    { label: zh ? "浏览网页" : "Browse URL", value: "/compute browser https://example.com" },
  ];
  const exact = /^\/compute$/i.test(normalized);
  return {
    title: zh ? "隔离计算" : "Isolated compute",
    detail: exact
      ? (zh ? "直接选择示例，或继续输入。需要修改文件、访问网页或执行复杂命令时可能进入审批。" : "Choose an example or keep typing. File changes, web access, and complex commands may require approval.")
      : (zh ? "命令会先经过权限、费用和安全策略检查。" : "The request will be checked against permission, cost, and safety policies first."),
    examples: exact ? examples : [],
  };
}

const zhCopy = {
  stopTask: "停止任务", stoppingTask: "正在请求停止…", taskControlFailed: "暂时无法确认停止请求，请查看任务状态后重试。",
  taskStatusOnly: (status: string) => `任务状态：${({ completed: "处理已结束", waiting_approval: "等待审批", waiting_human: "等待人工", failed: "未完成", canceled: "已记录停止请求" } as Record<string, string>)[status] ?? "暂未确认"}。当前仅提供任务状态，不展示旧答复正文。`,
  digitalRepresentativeLabel: "对外代理",
  aiStatus: "AI 正在接待", humanStatus: "真人正在接待",
  youLabel: "你", systemLabel: "系统", taskUpdateLabel: "任务进展",
  justNow: "刚刚", copyAction: "复制", copiedAction: "已复制",
  copyMessageAction: (senderName: string) => `复制 ${senderName} 的消息`,
  copyFailedAction: "复制失败，请重试",
  visitorAvatarLabel: "你的头像",
  aiAvatarLabel: (name: string) => `${name} 的对外代理头像`,
  humanAvatarLabel: (name: string) => `${name} 的真人头像`,
  aiAvatarBadgeLabel: "AI 对外代理",
  generalModelSourceDisclosure: "来源说明：本回答未引用已授权知识或记忆。",
  authorizedKnowledgeOrMemorySourceDisclosure: "来源说明：本回答引用了已授权知识或记忆。",
  unverifiedToolFallbackSourceDisclosure: "来源说明：外部工具本轮未执行，以下内容由通用模型根据已有知识概括；未核验相关项目或仓库的最新内容，也未引用已授权知识或记忆。",
  sameConversationSourceDisclosure: "来源说明：根据本次对话记录整理。",
  publicKnowledgeIncomplete: "部分资料暂时未能核验，以下回答基于已核验的资料。",
  artifactsLabel: "任务结果", downloadArtifact: "下载",
  uploadCsv: "上传 CSV", addAttachments: "添加附件", attach: "附件", selectedAttachments: "待发送附件",
  removeAttachment: (name: string) => `移除附件 ${name}`,
  tooManyAttachments: "每条消息最多添加 5 个附件。",
  unsupportedAttachment: (name: string) => `附件 ${name} 的格式不受支持。`,
  attachmentTooLarge: "单个附件必须小于 10 MB。",
  attachmentsTooLarge: "附件总大小不能超过 20 MB。",
  faqSuggestionsLabel: "你可以这样问我",
  inputLabel: "输入对话内容", placeholder: "描述你的问题、背景和期望结果…",
  aiComposerContext: "发送给对外代理", humanComposerContext: "发送给当前接待人员", waitingComposerContext: "等待真人回复，可继续补充",
  cancelHandoffRequest: "取消接管请求", endHumanService: "结束人工接待",
  cancelHandoffTitle: "取消人工接管请求？",
  cancelHandoffDetail: "取消后，尚未使用的人工接管权益会释放，对外代理将恢复接待。",
  endHumanServiceTitle: "结束人工接待并返回 AI？",
  endHumanServiceDetail: "真人将退出当前会话，对外代理恢复接待；已经消费的人工接管权益不会退回。",
  keepHumanService: "暂不操作", confirmCancelHandoff: "确认取消",
  confirmEndHumanService: "确认结束", updatingHumanService: "正在更新…",
  handoffControlFailed: "人工接待状态更新失败，请稍后重试。",
  handoffRequestCanceledMessage: "你已取消人工接管请求，对外代理将继续回复。",
  humanServiceEndedMessage: "你已结束人工接待，对外代理将继续回复。",
  sendMessageAction: "发送消息",
  continuationEyebrow: "继续对话",
  serviceGateTitle: (accessMode: RepresentativeAccessMode) => accessMode === "CREDITS_ONLY"
    ? "使用服务额度后继续"
    : "免费试用已结束",
  serviceGateDetail: "你的问题已保留在输入框中。购买服务包后，可以直接继续这段对话。",
  serviceGateHandoffDetail: "你的问题已保留在输入框中；当前没有可购买的服务包，可以改为申请真人协助。",
  servicePendingTitle: "服务额度正在到账",
  servicePendingDetail: "无需重复购买。额度确认后即可继续发送，输入内容会一直保留。",
  lastFreeReplyDetail: "还剩 1 次免费回复。你可以继续提问，也可以提前了解后续服务方案。",
  previewServices: "查看服务方案",
  generatingPreview: "草稿预览 · 尚未核验",
  verifyingPreview: "正在核验结果中 · 以下内容尚未确认为正式答案",
  revisingPreview: "上一版草稿未通过核验，正在修订…",
  sending: "正在处理…", send: "发送", thinking: (governedContextEnabled: boolean) => governedContextEnabled ? "正在结合已发布知识与允许使用的上下文整理回复…" : "正在结合已发布知识整理回复…", loadingHistory: "恢复会话中…", errorGeneric: "聊天请求失败，请稍后再试。", memoryPolicyChanged: "记忆策略刚刚更新。请阅读新的记忆说明后重新发送；上一条内容尚未提交。", serviceCreditPending: "服务额度正在处理中，请稍后重试；你的问题已保留在输入框中。", serviceCreditRequired: "免费回复已用完。请购买当前对外代理的服务额度后再发送；你的问题已保留在输入框中。", serviceCreditUnavailableWithHandoff: "免费回复已用完，当前对外代理暂无可购买的服务方案；可申请真人协助。你的问题已保留在输入框中。", serviceCreditUnavailable: "免费回复已用完，当前对外代理暂无可购买的服务方案。你的问题已保留在输入框中。", replyTimeout: "回复处理超时，请重新发送；已发送的内容仍保留在本次会话中。",
  humanQueueNotice: "已进入人工处理队列。你可以继续补充信息，负责人员会看到完整上下文。",
  sessionLabel: "服务和订单",
  purchasedServiceCreditsLabel: "已购服务额度",
  profilePanelLabel: "代表资料与本次会话",
  showProfilePanel: "显示资料",
  hideProfilePanel: "隐藏资料",
  closeProfilePanel: "关闭代表资料",
  unlimitedFreeAccess: "永久免费",
  unlimitedAccessValue: "不限",
  allowanceLoading: "正在读取额度…",
  allowanceUnavailable: "额度暂不可用",
  unlimitedRemaining: "剩余额度 不限",
  creditsOnlyAccess: "使用服务额度",
  freeAllowanceLabel: "本次会话免费剩余额度",
  allowanceValue: (remaining: number, limit: number) => `${remaining}/${limit}`,
  trialAccess: (remaining: number, limit: number) => `本次会话免费剩余额度 ${remaining}/${limit}`,
  remainingAllowance: (remaining: number, total: number) => `剩余额度 ${remaining}/${total}`,
  purchasedServiceCredits: (remaining: number, total: number) => `${remaining}/${total}`,
  openServices: "查看服务与订单",
  humanActiveDetail: "真人已经接手，你仍可以继续补充背景和要求。",
  connectionInterruptedDetail: "会话状态暂时无法确认，请稍后刷新重试。",
  failedReplyDetail: "上一条回复未完成。你的对话仍然保留，可以重新发送或继续补充。",
  handoffAction: "了解转接方式",
  servicesEyebrow: "服务选项", servicesOptionalTitle: "需要时再升级", servicesNeededTitle: (humanInLoop: boolean) => humanInLoop ? "继续对话或申请人工" : "继续对话需要服务额度",
  creditPlanDetail: (available: number, reserved: number) => `当前还有 ${available} 个可用服务额度${reserved > 0 ? `，${reserved} 个正在处理中` : ""}；每次付费继续会先预留，再按实际完成结算。`,
  commerceUnavailableDetail: (humanInLoop: boolean) => humanInLoop ? "当前没有可购买的服务套餐；你仍可在对话中了解人工接管方式。" : "当前没有可购买的服务套餐。",
  openRecharge: "查看服务套餐",
  freeServiceTitle: "当前对话永久免费",
  freeServiceDetail: "不会销售继续对话所需的服务套餐；你可以直接使用对外代理。",
  welcome: (name: string, governedContextEnabled: boolean) =>
    governedContextEnabled
      ? `你好，我是 ${name}，你可以直接告诉我想了解什么。我会以已发布资料为基础，并可能使用仅限你与当前代表的受治理历史摘要；需要本人判断时，我会说明并帮你转交。`
      : `你好，我是 ${name}，你可以直接告诉我想了解什么。我会根据已发布的公开资料回答；遇到需要本人判断的事情，我会说明并帮你转交。`,
};

const enCopy = {
  stopTask: "Stop task", stoppingTask: "Requesting stop…", taskControlFailed: "The stop request could not be confirmed. Check the task status before retrying.",
  taskStatusOnly: (status: string) => `Task status: ${status}. Only task state is available; previous answer content is withheld.`,
  digitalRepresentativeLabel: "Digital representative",
  aiStatus: "AI is responding", humanStatus: "Human is responding",
  youLabel: "You", systemLabel: "System", taskUpdateLabel: "Task update",
  justNow: "Just now", copyAction: "Copy", copiedAction: "Copied",
  copyMessageAction: (senderName: string) => `Copy ${senderName}'s message`,
  copyFailedAction: "Copy failed. Try again",
  visitorAvatarLabel: "Your avatar",
  aiAvatarLabel: (name: string) => `${name}'s digital representative avatar`,
  humanAvatarLabel: (name: string) => `${name}'s human avatar`,
  aiAvatarBadgeLabel: "AI digital representative",
  generalModelSourceDisclosure: "Source note: This answer did not cite authorized knowledge or memory.",
  authorizedKnowledgeOrMemorySourceDisclosure: "Source note: This answer cited authorized knowledge or memory.",
  unverifiedToolFallbackSourceDisclosure: "Source note: The external tool was not run. This answer is a general-model summary, was not checked against the latest project or repository content, and did not cite authorized knowledge or memory.",
  sameConversationSourceDisclosure: "Source note: Based on this conversation's record.",
  publicKnowledgeIncomplete: "Some sources could not be verified. This answer uses the sources that were verified.",
  artifactsLabel: "Task results", downloadArtifact: "Download",
  uploadCsv: "Upload CSV", addAttachments: "Add attachments", attach: "Attach", selectedAttachments: "Selected attachments",
  removeAttachment: (name: string) => `Remove attachment ${name}`,
  tooManyAttachments: "You can attach up to 5 files per message.",
  unsupportedAttachment: (name: string) => `The file type for ${name} is not supported.`,
  attachmentTooLarge: "Each attachment must be smaller than 10 MB.",
  attachmentsTooLarge: "Attachments may total no more than 20 MB.",
  faqSuggestionsLabel: "You can ask me",
  inputLabel: "Conversation message", placeholder: "Describe the problem, context, and outcome you want…",
  aiComposerContext: "Send to the digital representative", humanComposerContext: "Send to the current operator", waitingComposerContext: "Waiting for a human reply; you can keep adding details",
  cancelHandoffRequest: "Cancel handoff request", endHumanService: "End human service",
  cancelHandoffTitle: "Cancel the human handoff request?",
  cancelHandoffDetail: "The digital representative will resume, and any unconsumed handoff entitlement will be released.",
  endHumanServiceTitle: "End human service and return to AI?",
  endHumanServiceDetail: "The operator will leave this conversation and the digital representative will resume. A consumed handoff entitlement is not refunded.",
  keepHumanService: "Keep current state", confirmCancelHandoff: "Cancel request",
  confirmEndHumanService: "End human service", updatingHumanService: "Updating…",
  handoffControlFailed: "Unable to update human service. Please try again.",
  handoffRequestCanceledMessage: "You canceled the human handoff request. The digital representative will continue.",
  humanServiceEndedMessage: "You ended human service. The digital representative will continue.",
  sendMessageAction: "Send message",
  continuationEyebrow: "Continue the conversation",
  serviceGateTitle: (accessMode: RepresentativeAccessMode) => accessMode === "CREDITS_ONLY"
    ? "Use service credits to continue"
    : "Your free trial is complete",
  serviceGateDetail: "Your message is saved in the composer. Buy a service package, then continue this conversation directly.",
  serviceGateHandoffDetail: "Your message is saved in the composer. No service package is available, but you can request human help instead.",
  servicePendingTitle: "Service credits are being confirmed",
  servicePendingDetail: "Do not buy again. You can send as soon as the credits arrive, and your draft will stay here.",
  lastFreeReplyDetail: "You have 1 free reply left. Keep asking, or review the service options available afterward.",
  previewServices: "View service options",
  generatingPreview: "Draft preview · Not yet verified",
  verifyingPreview: "Verifying the result · This is not the final answer yet",
  revisingPreview: "The previous draft needs revision. Updating…",
  sending: "Working…", send: "Send", thinking: (governedContextEnabled: boolean) => governedContextEnabled ? "Reviewing published knowledge and permitted context…" : "Reviewing published knowledge and preparing a reply…", loadingHistory: "Restoring conversation…", errorGeneric: "The chat request failed. Please try again shortly.", memoryPolicyChanged: "The memory policy just changed. Review the updated memory notice and send again; your previous message was not submitted.", serviceCreditPending: "Service credits are still being processed. Try again shortly; your message remains in the composer.", serviceCreditRequired: "Your free replies are used up. Buy service credits for this representative, then send again. Your message remains in the composer.", serviceCreditUnavailableWithHandoff: "Your free replies are used up, and this representative has no purchasable service plan right now. Request human help instead. Your message remains in the composer.", serviceCreditUnavailable: "Your free replies are used up, and this representative has no purchasable service plan right now. Your message remains in the composer.", replyTimeout: "The reply took too long. Please send it again; your message is still saved in this conversation.",
  humanQueueNotice: "This conversation is now in the human queue. You can keep adding context while the operator reviews the full thread.",
  sessionLabel: "Services and orders",
  purchasedServiceCreditsLabel: "Purchased service credits",
  profilePanelLabel: "Profile and this conversation",
  showProfilePanel: "Show profile",
  hideProfilePanel: "Hide profile",
  closeProfilePanel: "Close profile",
  unlimitedFreeAccess: "Always free",
  unlimitedAccessValue: "Unlimited",
  allowanceLoading: "Loading balance…",
  allowanceUnavailable: "Balance unavailable",
  unlimitedRemaining: "Unlimited remaining",
  creditsOnlyAccess: "Uses service credits",
  freeAllowanceLabel: "Free replies left in this conversation",
  allowanceValue: (remaining: number, limit: number) => `${remaining}/${limit}`,
  trialAccess: (remaining: number, limit: number) => `${remaining}/${limit} free replies left in this conversation`,
  remainingAllowance: (remaining: number, total: number) => `${remaining}/${total} remaining`,
  purchasedServiceCredits: (remaining: number, total: number) => `${remaining}/${total}`,
  openServices: "View services and orders",
  humanActiveDetail: "A human has taken over. You can keep adding context and requirements.",
  connectionInterruptedDetail: "The conversation state cannot be confirmed right now. Refresh and try again shortly.",
  failedReplyDetail: "The last reply did not complete. Your conversation is still saved, so you can retry or add context.",
  handoffAction: "How handoff works",
  servicesEyebrow: "Service options", servicesOptionalTitle: "Upgrade only when needed", servicesNeededTitle: (humanInLoop: boolean) => humanInLoop ? "Continue or request human help" : "Service credits are required to continue",
  creditPlanDetail: (available: number, reserved: number) => `${available} service credits remain${reserved > 0 ? `, with ${reserved} currently reserved` : ""}. Paid continuation reserves first and settles only after completion.`,
  commerceUnavailableDetail: (humanInLoop: boolean) => humanInLoop ? "No service package is currently available. You can still ask how human takeover works in the conversation." : "No service package is currently available.",
  openRecharge: "View service packages",
  freeServiceTitle: "This conversation is always free",
  freeServiceDetail: "No service package is sold to keep chatting; use the digital representative directly.",
  welcome: (name: string, governedContextEnabled: boolean) =>
    governedContextEnabled
      ? `Hi, I’m ${name}. Tell me what you want to understand. I use published information and may use governed history scoped only to you and this representative; I will offer a handoff when the owner needs to decide.`
      : `Hi, I’m ${name}. Tell me what you want to understand. I answer from published public information and will clearly offer a handoff when the owner needs to decide.`,
};
