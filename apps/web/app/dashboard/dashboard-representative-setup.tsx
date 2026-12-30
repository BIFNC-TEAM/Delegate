"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import type { RepresentativeOperationsSnapshot } from "@delegate/web-data";
import { OwnerDialog, type OwnerConversation, type OwnerEntry } from "./representative-owner-dialog";
import type { Suggestion } from "./representative-owner-commands";
import { RepresentativeId } from "./representative-id";
import { DraftStatus, WorkbenchIcon, WorkbenchNotice } from "./representative-workbench";
import { RepresentativeAvatar } from "./representative-avatar-editor";
import { ToneField, useWorkspaceTone } from "./workspace-tone";
import { RepresentativeBasicFields } from "./representative-basic-fields";
import { RepresentativePublication } from "./representative-publication";
import { RepresentativePricing } from "./representative-pricing";
import { RepresentativeKnowledgeRules } from "./representative-knowledge-rules";
import { defaultKnowledgeSettings, ownerChangeMatches, type KnowledgeSettings } from "@delegate/domain/representative-knowledge-settings";
import "./representative-basic-info.css";
import type { FormEvent } from "react";
import { useCallback, useEffect, useRef, useState, useTransition } from "react";

import {
  DashboardSurface,
  DashboardSurfaceGrid,
  pickCopy,
  type Locale,
} from "@delegate/web-ui";

import { DashboardRepresentativeBillingProducts } from "./dashboard-representative-billing-products";
import { DashboardRepresentativeMemorySettings } from "./dashboard-representative-memory-settings";
import { captureUnsavedSetup, resolveDraftKnowledgeSettings, sameStringSet, saveRepresentativeSetupRequests, shouldPatchKnowledgeBindings, withDraftChannels } from "./representative-setup-save";
import { WorkbenchLeave } from "./workbench-leave";
import {useAccountNickname} from "./workbench-profile";
import {RepresentativeAdvanced} from "./representative-advanced";
import { ComputePolicyStatus } from "./compute-policy-status";
import { WorkspaceEditor } from "./workspace-editor";
import { WorkspaceSkillSetupEditor } from "./workspace-skill-setup";
import { AgentBehaviorFields } from "./agent-behavior-fields";
import type { AgentBehavior } from "@delegate/domain";

type GroupActivation = "mention_only" | "reply_or_mention" | "always";
type KnowledgeDocumentKind =
  | "bio"
  | "faq"
  | "policy"
  | "pricing"
  | "case_study"
  | "deck"
  | "calendar"
  | "download";

type KnowledgeDocument = {
  id: string;
  title: string;
  kind: KnowledgeDocumentKind;
  summary: string;
  url?: string | undefined;
};

type ComputePolicyMode = "allow" | "ask" | "deny";
type ComputeNetworkMode = "no_network" | "allowlist" | "full";
type ComputeFilesystemMode = "workspace_only" | "read_only_workspace" | "ephemeral_full";
type ComputeCapability = "exec" | "read" | "write" | "process" | "browser" | "mcp";
export type RepresentativeSetupSnapshot = {
  knowledgeSettings?: KnowledgeSettings;
  id: string;
  slug: string;
  avatarUrl?: string | null;
  knowledgePackRevision: number;
  ownerName: string;
  name: string;
  tagline: string;
  tone: string;
  agentBehavior?: AgentBehavior;
  languages: string[];
  groupActivation: GroupActivation;
  publicMode: boolean;
  humanInLoop: boolean;
  accessMode?: "FREE" | "TRIAL_THEN_CREDITS" | "CREDITS_ONLY";
  handoffAccessMode: "FREE" | "PACKAGE_REQUIRED";
  contract: {
    freeReplyLimit: number;
    handoffWindowHours: number;
  };
  knowledgePack: {
    identitySummary: string;
    faq: KnowledgeDocument[];
    materials: KnowledgeDocument[];
    policies: KnowledgeDocument[];
  };
  handoffPrompt: string;
  compute: {
    enabled: boolean;
    defaultPolicyMode: ComputePolicyMode;
    baseImage: string;
    maxSessionMinutes: number;
    autoApproveTokenLimit: number;
    artifactRetentionDays: number;
    networkMode: ComputeNetworkMode;
    networkAllowlist: string[];
    filesystemMode: ComputeFilesystemMode;
    capabilityModes: Record<ComputeCapability, ComputePolicyMode>;
  };
};

type RepresentativeKnowledgeAsset = {
  id: string;
  kind: "pdf" | "docx" | "txt" | "markdown" | "url" | "text";
  status: "processing" | "ready" | "failed" | "archived";
  visibility: "owner_only" | "organization_shared" | "selected_representatives" | "public_material";
  title: string;
  originalFileName: string | null;
  summary: string | null;
  tags: string[];
  autoTags: string[];
  updatedAt: string;
  representativeLinks: Array<{
    representativeId: string;
    representativeSlug: string;
    enabled: boolean;
  }>;
};

function getGroupActivationLabels(locale: Locale): Record<GroupActivation, string> {
  return locale === "zh"
    ? {
        mention_only: "仅 mention",
        reply_or_mention: "reply 或 mention",
        always: "始终响应",
      }
    : {
        mention_only: "mention only",
        reply_or_mention: "reply or mention",
        always: "always on",
      };
}

function getMaterialKindOptions(locale: Locale): Array<{ value: KnowledgeDocumentKind; label: string }> {
  return locale === "zh"
    ? [
        { value: "deck", label: "演示材料" },
        { value: "case_study", label: "案例" },
        { value: "download", label: "下载资料" },
        { value: "calendar", label: "日程入口" },
        { value: "pricing", label: "价格页" },
      ]
    : [
        { value: "deck", label: "Deck" },
        { value: "case_study", label: "Case study" },
        { value: "download", label: "Download" },
        { value: "calendar", label: "Calendar" },
        { value: "pricing", label: "Pricing" },
      ];
}

function getComputePolicyModeLabels(locale: Locale): Record<ComputePolicyMode, string> {
  return locale === "zh"
    ? {
        allow: "默认放行",
        ask: "默认审批",
        deny: "默认拒绝",
      }
    : {
        allow: "allow by default",
        ask: "ask by default",
        deny: "deny by default",
      };
}

function getComputeCapabilityLabels(locale: Locale): Record<ComputeCapability, string> {
  return locale === "zh"
    ? {
        exec: "一次性命令",
        read: "读取工作区",
        write: "写入工作区",
        process: "长期进程",
        browser: "浏览公开网页",
        mcp: "外部 MCP 工具",
      }
    : {
        exec: "One-shot command",
        read: "Read workspace",
        write: "Write workspace",
        process: "Long-running process",
        browser: "Browse public web",
        mcp: "External MCP tool",
      };
}

function getComputeNetworkModeLabels(locale: Locale): Record<ComputeNetworkMode, string> {
  return locale === "zh"
    ? {
        no_network: "无网络",
        allowlist: "Allowlist",
        full: "完全联网",
      }
    : {
        no_network: "no network",
        allowlist: "allowlist",
        full: "full network",
      };
}

function formatNetworkAllowlistInput(value: string[]): string {
  return value.join("\n");
}

function parseNetworkAllowlistInput(value: string): string[] {
  const seen = new Set<string>();
  const entries: string[] = [];

  for (const rawLine of value.split(/\r?\n/)) {
    const normalized = rawLine.trim().toLowerCase();
    if (!normalized || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    entries.push(normalized);
  }

  return entries.slice(0, 50);
}

function getComputeFilesystemModeLabels(locale: Locale): Record<ComputeFilesystemMode, string> {
  return locale === "zh"
    ? {
        workspace_only: "仅 workspace",
        read_only_workspace: "只读 workspace",
        ephemeral_full: "完全临时环境",
      }
    : {
        workspace_only: "workspace only",
        read_only_workspace: "read-only workspace",
        ephemeral_full: "ephemeral full sandbox",
      };
}

export type RepresentativeSetupSectionId =
  | "publication"
  | "basics"
  | "pricing"
  | "knowledge"
  | "compute"
  | "memory";

const setupSections: Array<{
  id: RepresentativeSetupSectionId;
  step: string;
  label: string;
  blurb: string;
}> = [
  {
    id: "basics",
    step: "01",
    label: "Basics",
    blurb: "分别保存工作指令与公开资料。",
  },
  {
    id: "pricing",
    step: "02",
    label: "价格",
    blurb: "配置人工接管说明、访问方式、服务套餐和打赏档位。",
  },
  {
    id: "knowledge",
    step: "03",
    label: "Knowledge",
    blurb: "整理 FAQ、资料和政策，让 bot 先读结构化公开知识。",
  },
  {
    id: "compute",
    step: "04",
    label: "Compute",
    blurb: "配置隔离 compute plane 的预算、镜像和执行边界。",
  },
  {
    id: "memory",
    step: "05",
    label: "记忆",
    blurb: "配置自动提取、联系人记忆、代表经验、短期上下文与同步边界。",
  },
];

const setupSectionsEn: Array<{
  id: RepresentativeSetupSectionId;
  step: string;
  label: string;
  blurb: string;
}> = [
  {
    id: "basics",
    step: "01",
    label: "Basics",
    blurb: "Save instructions and the public profile separately.",
  },
  {
    id: "pricing",
    step: "02",
    label: "Pricing",
    blurb: "Configure the human handoff message, access, service packages, and tips.",
  },
  {
    id: "knowledge",
    step: "03",
    label: "Knowledge",
    blurb: "Organize FAQ, materials, and policy before the bot improvises.",
  },
  {
    id: "compute",
    step: "04",
    label: "Compute",
    blurb: "Set the budget, image, and execution boundary for the isolated compute plane.",
  },
  {
    id: "memory",
    step: "05",
    label: "Memory",
    blurb: "Configure automatic extraction, Contact Memory, Representative Experience, short-term context, and synchronization boundaries.",
  },
];

export function DashboardRepresentativeSetup({
  operations,
  ownerSessions,
  representativeBaseUrl,
  initialSection = "basics",
  releaseEpoch = 0,
  onSaved,
  onPublished,
  onReviewHistory,
  activeVersion,
  representativeSlug,
  locale,
}: {
  ownerSessions: Map<string, OwnerConversation>;
  operations: RepresentativeOperationsSnapshot;
  representativeBaseUrl: string;
  initialSection?: RepresentativeSetupSectionId;
  releaseEpoch?: number;
  onSaved?: () => void;
  onPublished: () => void;
  onReviewHistory: () => void;
  activeVersion?: number | null | undefined;
  representativeSlug: string;
  locale: Locale;
}) {
  const t = pickCopy(locale, setupCopy);
  const localizedGroupActivationLabels = getGroupActivationLabels(locale);
  const localizedComputePolicyModeLabels = getComputePolicyModeLabels(locale);
  const localizedComputeNetworkModeLabels = getComputeNetworkModeLabels(locale);
  const localizedComputeFilesystemModeLabels = getComputeFilesystemModeLabels(locale);
  const localizedComputeCapabilityLabels = getComputeCapabilityLabels(locale);
  const materialKindOptions = getMaterialKindOptions(locale);
  const [snapshot, setSnapshot] = useState<RepresentativeSetupSnapshot | null>(null);
  const [draft, setDraft] = useState<RepresentativeSetupSnapshot | null>(null);
  const [conflict, setConflict] = useState<RepresentativeSetupSnapshot | null>(null);
  const [unsaved, setUnsaved] = useState<{draft: RepresentativeSetupSnapshot; knowledgeAssetIds: string[]} | null>(null);
  const pendingSetup = useRef<{ key: string; id: string } | null>(null);
  const [incompleteSlug, setIncompleteSlug] = useState<string | null>(null);
  const initializing = incompleteSlug === representativeSlug;
  const tone = useWorkspaceTone(
    !initializing && snapshot?.id.startsWith("onboarding-") && snapshot.slug === representativeSlug ? representativeSlug : null,
    snapshot?.knowledgePackRevision, releaseEpoch,
  );
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [knowledgeAssets, setKnowledgeAssets] = useState<RepresentativeKnowledgeAsset[]>([]);
  const [knowledgeAssetIds, setKnowledgeAssetIds] = useState<string[]>([]);
  const [savedKnowledgeAssetIds, setSavedKnowledgeAssetIds] = useState<string[]>([]);
  const [assetReadError, setAssetReadError] = useState<string | null>(null);
  const [knowledgeAssetsLoading, setKnowledgeAssetsLoading] = useState(true);
  const [knowledgePickerOpen, setKnowledgePickerOpen] = useState(false);
  const [knowledgeQuery, setKnowledgeQuery] = useState("");
  const [activeSection, setActiveSection] =
    useState<RepresentativeSetupSectionId>(initialSection);
  const [isPending, startTransition] = useTransition();
  const [pricePending, setPricePending] = useState({dirty:false, busy:false});
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [copiedId, setCopiedId] = useState<{ slug: string; ok: boolean } | null>(null);
  const [basicSaving, setBasicSaving] = useState(false);
  const search = useSearchParams();
  const [entry, setEntry] = useState<OwnerEntry | null>(null);
  const [ownerPreview, setOwnerPreview] = useState(false);
  const accountNickname=useAccountNickname();
  useEffect(()=>{
    if(!accountNickname)return;
    const sync=(s:RepresentativeSetupSnapshot|null)=>s && s.ownerName!==accountNickname ? {...s,ownerName:accountNickname} : s;
    setDraft(sync);
    setSnapshot(sync);
  },[accountNickname]);
  const [previewOrigin, setPreviewOrigin] =
    useState<RepresentativeSetupSectionId>("publication");
  const [knowledgeView, setKnowledgeView] = useState({
    tab: "files" as "files" | "faq" | "boundaries",
    sequence: 0,
  });
  useEffect(() => {
    if (
      search.get("ownerChat") !== "1" ||
      search.get("rep") !== representativeSlug ||
      !draft ||
      draft.slug !== representativeSlug
    )
      return;
    setEntry({});
    const url = new URL(window.location.href);
    url.searchParams.delete("ownerChat");
    window.history.replaceState(null, "", url);
  }, [search, draft, representativeSlug]);
  function navigateSetup(section: RepresentativeSetupSectionId) {
    const url = new URL(window.location.href);
    url.searchParams.set("setupSection", section);
    window.history.replaceState(null, "", url);
    setActiveSection(section);
  }
  const knowledgeSettings = draft ? resolveDraftKnowledgeSettings(draft, knowledgeAssetIds, {
    loading: knowledgeAssetsLoading, readError: assetReadError,
  }) : undefined;
  const canOwnerPublish =
    !!activeVersion &&
    !tone.edit && !tone.saving &&
    !knowledgeAssetsLoading &&
    assetReadError === null &&
    sameStringSet(knowledgeAssetIds, savedKnowledgeAssetIds) &&
    operations.publicationRestriction === null &&
    operations.publishedDraftRevision === snapshot?.knowledgePackRevision &&
    JSON.stringify(snapshot) === JSON.stringify(draft) &&
    !basicSaving &&
    !avatarBusy;
  async function applyOwnerChange(
    proposal: Suggestion & { version: number; fingerprint: string },
    publish: boolean,
  ) {
    if (
      !draft ||
      !snapshot ||
      draft.slug !== representativeSlug ||
      proposal.fingerprint !== JSON.stringify(draft) ||
      proposal.version !== (activeVersion ?? 0)
    )
      throw new Error("配置已变化，请重新确认。");
    if (publish && !canOwnerPublish)
      throw new Error("请先应用到草稿，再到发布检查中确认。");
    const base =
      "/api/dashboard/representatives/" +
      encodeURIComponent(representativeSlug);
    const change = proposal.change;
    if (change.kind === "tone") throw new Error("请重新核对工作指令后再修改语气。");
    if (knowledgeSettings === null && change.kind !== "intro")
      throw new Error("关联资料尚未核对完成，请稍后再试。如读取失败，请先点击「重新读取关联资料」。");
    const response = await fetch(base + "/setup", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        section: "owner-dialog",
        knowledgePackRevision: snapshot.knowledgePackRevision,
        activeVersion: proposal.version,
        change,
      }),
    });
    if (response.status === 401)
      throw new Error("请先登录创建者账号，再应用到草稿。");
    if (response.status === 403)
      throw new Error("当前账号没有权限修改这个对外代理。");
    if (!response.ok)
      throw new Error(
        response.status === 409
          ? "配置或版本已被修改。请刷新读取最新草稿，再重新发送指令。"
          : await extractError(response),
      );
    const saved = (await response.json()) as RepresentativeSetupSnapshot;
    if (saved.id !== draft.id || saved.knowledgePackRevision !== snapshot.knowledgePackRevision + 1 ||
        !ownerChangeMatches(change, saved))
      throw new Error("无法核实保存结果，请刷新后检查草稿。");
    setSnapshot(saved);
    setDraft((current) => {
      if (!current || current.id !== saved.id) return current;
      if (JSON.stringify(current) === JSON.stringify(snapshot))
        return cloneSnapshot(saved);
      const next = {
        ...current,
        knowledgePackRevision: saved.knowledgePackRevision,
      };
      if (change.kind === "name") next.name = saved.name;
      else if (change.kind === "identity")
        next.knowledgePack = { ...current.knowledgePack, identitySummary: saved.knowledgePack.identitySummary };
      else if (change.kind === "languages") next.languages = saved.languages;
      else if (change.kind === "handoffPrompt") next.handoffPrompt = saved.handoffPrompt;
      else if (change.kind === "handoffHours")
        next.contract = { ...current.contract, handoffWindowHours: saved.contract.handoffWindowHours };
      else if (change.kind === "intro") next.tagline = saved.tagline;
      else if (knowledgeSettings) {
        const settings = current.knowledgeSettings ?? knowledgeSettings;
        if (change.kind === "boundary")
          next.knowledgeSettings = {
            ...settings,
            boundaries: settings.boundaries.map((b) =>
              b.id === change.ruleId ? { ...b, action: change.action } : b,
            ),
          };
        else {
          next.knowledgePack = {
            ...current.knowledgePack,
            faq: [
              ...current.knowledgePack.faq,
              {
                kind: "faq",
                id: change.id,
                title: change.question,
                summary: change.answer,
              },
            ],
          };
          next.knowledgeSettings = {
            ...settings,
            faqSources: {
              ...settings.faqSources,
              [change.id]: "创建者对话整理",
            },
          };
        }
      }
      return next;
    });
    onSaved?.();
    if (publish) {
      setEntry(null);
      navigateSetup("publication");
      setMessage("修改已保存到草稿。请在发布检查中预览并确认正式版本。");
    }
    return { published: false };
  }
  const [focusField, setFocusField] = useState<Suggestion["change"]["kind"] | null>(null);
  useEffect(() => {
    if (activeSection === "basics" && focusField && !entry) {
      document.getElementById("owner-config-" + focusField)?.focus();
      setFocusField(null);
    }
  }, [activeSection, focusField, entry]);
  function viewOwnerChange(kind: Suggestion["change"]["kind"]) {
    setEntry(null);
    if (["intro", "tone", "name", "identity", "languages"].includes(kind)) {
      setFocusField(kind);
      navigateSetup("basics");
    } else {
      setKnowledgeView((v) => ({
        tab: kind === "faq" ? "faq" : "boundaries",
        sequence: v.sequence + 1,
      }));
      navigateSetup("knowledge");
    }
  }
  const localizedSetupSections = locale === "zh" ? setupSections : setupSectionsEn;

  const bindingRead = useRef<AbortController | null>(null);
  const bindingsOnly = operations.representative.id.startsWith("onboarding-");
  const reloadKnowledgeAssets = useCallback(() => {
    bindingRead.current?.abort();
    const controller = new AbortController();
    bindingRead.current = controller;
    // Local choices from a superseded setup belong only in the comparison.
    setKnowledgePickerOpen(false);
    setKnowledgeAssets([]);
    setKnowledgeAssetIds([]);
    setSavedKnowledgeAssetIds([]);
    setAssetReadError(null);
    return refreshRepresentativeKnowledgeAssets(representativeSlug, bindingsOnly, setKnowledgeAssets,
      setKnowledgeAssetIds, setSavedKnowledgeAssetIds, setKnowledgeAssetsLoading, setAssetReadError, controller.signal);
  }, [representativeSlug, bindingsOnly]);

  useEffect(() => {
    void refreshSetup(representativeSlug, setSnapshot, setDraft, setError).catch(() =>
      setError("配置请求未能完成，请刷新页面重试。"),
    );
    void reloadKnowledgeAssets();
    return () => bindingRead.current?.abort();
  }, [representativeSlug, reloadKnowledgeAssets]);

  useEffect(() => {
    setActiveSection(initialSection);
  }, [initialSection, representativeSlug]);

  useEffect(() => {
    if (!message) {
      return;
    }

    const timeout = window.setTimeout(() => {
      setMessage(null);
    }, 6000);

    return () => window.clearTimeout(timeout);
  }, [message]);

  function updateDraft(mutator: (value: RepresentativeSetupSnapshot) => RepresentativeSetupSnapshot) {
    setDraft((current) => (current ? mutator(cloneSnapshot(current)) : current));
  }

  async function persistRepresentativeSetup(showSuccess = true): Promise<boolean> {
    if (tone.edit || tone.saving) {
      setError("请先在基本信息中单独保存语气草稿，或放弃这次语气输入。");
      return false;
    }
    if (!draft || draft.slug !== representativeSlug) {
      return false;
    }

    setMessage(null);
    setError(null);
    try {
      if (activeSection === "knowledge" && knowledgeSettings === null) return false;
      const settings = activeSection === "knowledge" ? knowledgeSettings : draft.knowledgeSettings;
      const channelEditOnly = activeSection === "publication" && snapshot && settings?.channels &&
        JSON.stringify(draft) === JSON.stringify({
          ...snapshot,
          knowledgeSettings: {...(snapshot.knowledgeSettings ?? defaultKnowledgeSettings(savedKnowledgeAssetIds)), channels: settings.channels},
        });
      const setup = channelEditOnly
        ? { section: "publication", knowledgePackRevision: draft.knowledgePackRevision, channels: settings.channels }
        : settings ? { ...draft, knowledgeSettings: settings } : draft;
      const key = JSON.stringify([representativeSlug, setup]);
      if (pendingSetup.current?.key !== key) pendingSetup.current = { key, id: crypto.randomUUID() };
      const bindingChanged = !settings && shouldPatchKnowledgeBindings({
        selected: knowledgeAssetIds, saved: savedKnowledgeAssetIds,
        loading: knowledgeAssetsLoading, readError: assetReadError,
      });
      const { setupResponse: response, bindingResponse, bindingError } =
        await saveRepresentativeSetupRequests({
          representativeSlug,
          setup: { ...setup, operationId: pendingSetup.current.id },
          knowledgeAssetIds,
          bindingChanged,
        });

      if (!response.ok) {
        const failure = await extractErrorPayload(response);
        if (
          response.status === 409
          && failure.code === "KNOWLEDGE_PACK_CONFLICT"
        ) {
          const refreshed = await refreshSetupAfterConflict(representativeSlug, setConflict);
          if (!refreshed) {
            throw new Error(t.setupConflictReloadError);
          }
          setError(t.setupConflictMessage);
          return false;
        }
        throw new Error(failure.error);
      }

      // The setup CAS has already committed at this point. Adopt its new
      // revision before reporting a later binding failure, otherwise the
      // next save would retry with a stale revision and always conflict.
      const nextSnapshot = (await response.json()) as RepresentativeSetupSnapshot;
      pendingSetup.current = null;
      setConflict(null);
      if (!knowledgeAssetsLoading && assetReadError === null) setUnsaved(null);
      setSnapshot(nextSnapshot);
      setDraft(cloneSnapshot(nextSnapshot));
      if (initializing) setIncompleteSlug(null);
      onSaved?.();
      if (response.headers.has("X-Setup-Replayed-Revision")) {
        setUnsaved(captureUnsavedSetup(draft, knowledgeAssetIds));
        await reloadKnowledgeAssets();
        setMessage(locale === "zh" ? "上次保存已成功。此后有新修改，已载入最新草稿，请核对关联资料。"
          : "Your earlier save succeeded. A later edit is shown. Check the linked assets.");
        return false;
      }

      if (bindingError) {
        throw bindingError;
      }
      if (bindingResponse && !bindingResponse.ok) {
        throw new Error(await extractError(bindingResponse));
      }

      if (bindingResponse) {
        const bindingResult = (await bindingResponse.json()) as {
          assets: RepresentativeKnowledgeAsset[];
          selectedAssetIds: string[];
        };
        setKnowledgeAssets(bindingResult.assets);
        setKnowledgeAssetIds(bindingResult.selectedAssetIds);
        setSavedKnowledgeAssetIds(bindingResult.selectedAssetIds);
      }
      if (showSuccess) setMessage(t.savedMessage);
      return true;
    } catch (nextError) {
      setError(
        nextError instanceof Error
          ? nextError.message
          : t.saveError,
      );
      return false;
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (activeSection === "memory") {
      return;
    }

    startTransition(async () => {
      await persistRepresentativeSetup();
    });
  }

  if (!draft || draft.slug !== representativeSlug) {
    return (
      <section className="section">
        <div className="section-heading">
          <div>
            <p className="eyebrow">Representative Setup</p>
          </div>
          <p className="section-copy" role={error ? "alert" : "status"}>
            {error || t.loadingCopy}
            {error && <button type="button" onClick={() => window.location.reload()}>{locale === "zh" ? "重新加载" : "Reload"}</button>}
          </p>
        </div>
      </section>
    );
  }

  const draftComparison = (
    <>
      {assetReadError !== null && <section className="representative-config-form">
        <p role="alert">{locale === "zh" ? "暂时无法核对文件关联。保存其他设置不会更改文件授权。" :
          "File links could not be verified. Saving other settings will leave access unchanged."}</p>
        <button className="button-secondary" type="button" disabled={knowledgeAssetsLoading}
          onClick={() => void reloadKnowledgeAssets()}>
          {locale === "zh" ? "重新读取关联资料" : "Retry loading linked files"}
        </button>
      </section>}
      {conflict?.slug === representativeSlug && <section className="representative-config-form">
        <p>{t.setupConflictMessage}</p>
        <details><summary>{locale === "zh" ? "对照服务器上的草稿" : "Compare the saved draft"}</summary>
          <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{setupComparison(conflict)}</pre>
        </details>
        <button className="button-secondary" type="button" disabled={isPending || basicSaving || avatarBusy} onClick={() => {
          setUnsaved(captureUnsavedSetup(draft, knowledgeAssetIds));
          setSnapshot(conflict);
          setDraft(cloneSnapshot(conflict));
          setConflict(null);
          setError(null);
          void reloadKnowledgeAssets();
        }}>{locale === "zh" ? "载入最新草稿，保留当前输入供对照" : "Load latest and keep my input for comparison"}</button>
      </section>}
      {unsaved?.draft.slug === representativeSlug && <details>
        <summary>{locale === "zh" ? "查看此前未保存的输入" : "Show my unsaved input"}</summary>
        <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{setupComparison(unsaved.draft, unsaved.knowledgeAssetIds)}</pre>
      </details>}
    </>
  );
  const workspaceSection = draft.id.startsWith("onboarding-") ? "compute" : "basics";
  const workspaceEditors = (
    <>
      {!initializing && snapshot?.slug === representativeSlug && (
        <div hidden={activeSection !== workspaceSection}>
          <WorkspaceEditor releaseEpoch={releaseEpoch} key={JSON.stringify([representativeSlug, tone.editorEpoch])}
            slug={representativeSlug} locale={locale} onIncomplete={setIncompleteSlug}
            onEditing={tone.setEditorBusy} onSaved={tone.reload} toneSaving={tone.saving} />
        </div>
      )}
      {snapshot?.slug === representativeSlug && <div hidden={activeSection !== workspaceSection}>
        <WorkspaceSkillSetupEditor releaseEpoch={releaseEpoch} key={representativeSlug} slug={representativeSlug} locale={locale} initializing={initializing} />
      </div>}
    </>
  );
  if (draft.id.startsWith("onboarding-")) {
    const advanced = activeSection === "compute" || activeSection === "memory";
    const draftDirty = !!tone.edit || JSON.stringify(draft) !== JSON.stringify(snapshot);
    return (
      <section className="d-basic-setup">
        <WorkbenchLeave slug={representativeSlug} dirty={draftDirty || !sameStringSet(knowledgeAssetIds, savedKnowledgeAssetIds)}
          price={pricePending.dirty} busy={pricePending.busy || basicSaving || avatarBusy || tone.saving} />
        <OwnerDialog
          key={draft.id}
          sessions={ownerSessions}
          entry={entry}
          draft={draft}
          version={activeVersion ?? 0}
          canPublish={canOwnerPublish}
          tone={tone}
          onClose={() => setEntry(null)}
          onApply={applyOwnerChange}
          onTest={() => {
            setEntry(null);
            setPreviewOrigin(activeSection);
            setOwnerPreview(true);
            navigateSetup("publication");
          }}
          onView={viewOwnerChange}
        />

        <header className="d-workflow-header">
          <div className="d-workflow-toolbar"><Link className="d-back-link" href={`/dashboard?rep=${representativeSlug}&view=representatives&repSection=directory&lang=${locale}`}><WorkbenchIcon name="back"/>对外代理列表</Link><div className="d-workflow-tools">{!advanced&&<button type="button" className="d-button d-ghost" onClick={() => navigateSetup("compute")}><WorkbenchIcon name="advanced"/>高级设置</button>}<Link className="d-button d-ghost" href={`/dashboard?rep=${representativeSlug}&view=representatives&repSection=directory&create=1&lang=${locale}`}><WorkbenchIcon name="plus"/>创建对外代理</Link></div></div>
          <div className="d-agent-heading"><RepresentativeAvatar url={draft.avatarUrl} name={draft.name} className="d-agent-portrait"/><div className="d-agent-heading-body"><div className="d-agent-title-line"><h1>{draft.name}</h1><span className={`d-badge${activeVersion ? " teal" : ""}`}>{activeVersion ? `已发布 v${activeVersion}` : "未发布"}</span></div><RepresentativeId slug={representativeSlug} name={draft.name} result={copiedId?.slug === representativeSlug ? copiedId.ok : null} onCopy={ok => setCopiedId({slug: representativeSlug, ok})}/><p className="d-agent-description">{draft.tagline}</p><div className="d-agent-metadata"><span><WorkbenchIcon name="files"/>知识文件 {draft.knowledgeSettings?.files.length ?? knowledgeAssetIds.length} 份</span>{draft.accessMode && <span><WorkbenchIcon name="wallet"/>{{FREE:"免费使用",TRIAL_THEN_CREDITS:"免费试用后购买额度",CREDITS_ONLY:"购买额度后使用"}[draft.accessMode]}</span>}</div></div><div className="d-agent-heading-action"><button type="button" disabled={basicSaving || avatarBusy} data-memory-leave className="d-button d-owner-entry" onClick={()=>setEntry({})}><WorkbenchIcon name="inbox"/> 与我的对外代理对话</button><Link className="d-button" href={`/dashboard?rep=${representativeSlug}&view=representatives&repSection=setup&setupSection=${activeSection === "publication" ? "basics" : "publication"}&lang=${locale}`}>{activeSection === "publication" ? <><WorkbenchIcon name="back"/> 返回配置</> : <>发布与渠道 <WorkbenchIcon name="external"/></>}</Link></div></div>
          {advanced ? <div className="d-workflow-location">高级设置</div> : activeSection === "publication" ? <div className="d-workflow-location">发布与渠道</div> : <nav className="d-workflow-steps" aria-label="配置步骤">{([{id:"basics",label:"基本信息"},{id:"knowledge",label:"知识与规则"},{id:"pricing",label:"价格"}] as const).map((step,index) => <button className={step.id === activeSection ? "active" : ""} type="button" disabled={basicSaving || avatarBusy} key={step.id} aria-current={step.id === activeSection ? "step" : undefined} onClick={() => setActiveSection(step.id)}><span className="d-workflow-number">0{index+1}</span>{step.label}</button>)}</nav>}
        </header>
        {draftComparison}
        {error && <WorkbenchNotice kind="error">{error}</WorkbenchNotice>}
        {message ? <div className="d-draft-feedback" role="status"><span aria-hidden="true">✓</span>{message}</div> : null}
        <div hidden={activeSection !== "pricing"}><RepresentativePricing onPending={setPricePending} visible={activeSection === "pricing"} draftDirty={draftDirty} key={representativeSlug} slug={representativeSlug} locale={locale} onBack={() => setActiveSection("knowledge")} onSaved={settings => {
          const sync = (value: RepresentativeSetupSnapshot | null) => value && ({...value, accessMode: settings.accessMode, humanInLoop: settings.humanInLoop, handoffAccessMode: settings.handoffAccessMode, contract: {...value.contract, freeReplyLimit: settings.freeReplyLimit}});
          setDraft(sync);
          setSnapshot(sync);
        }}/></div>
        {activeSection === "publication" && snapshot && <RepresentativePublication
          representativeBaseUrl={representativeBaseUrl}
          key={representativeSlug}
          slug={representativeSlug}
          saved={snapshot}
          onPublished={onPublished}
          onReviewHistory={onReviewHistory}
          draft={{ ...draft, tone: tone.current?.value ?? "" }}
          linkedIds={savedKnowledgeAssetIds}
          waitingForLinks={knowledgeSettings === null}
          saving={basicSaving || tone.saving}
          dirty={draftDirty}
          onNavigate={section => {
            const url = new URL(window.location.href);
            url.searchParams.set("setupSection", section);
            window.history.pushState(null, "", url);
            setActiveSection(section);
          }}
          ownerPreview={ownerPreview}
          onReturnToOwner={()=>{setOwnerPreview(false);navigateSetup(previewOrigin);setEntry({})}}
          onAdoptFaq={(question,answer,fingerprint)=>{if(ownerPreview)navigateSetup(previewOrigin);setOwnerPreview(false);setEntry({faq:{question,answer,fingerprint}})}}
          onChange={channels => updateDraft(current => {
            if (knowledgeSettings === null) return current;
            const settings = withDraftChannels(current.knowledgeSettings, snapshot, savedKnowledgeAssetIds, channels);
            if (settings) current.knowledgeSettings = settings;
            else delete current.knowledgeSettings;
            return current;
          })}
          onSave={() => { setBasicSaving(true); void persistRepresentativeSetup().finally(() => setBasicSaving(false)); }}
        />}
        {workspaceEditors}
        {advanced && <RepresentativeAdvanced key={representativeSlug} slug={representativeSlug} manager={activeSection==="memory"} task={draft.compute} dirty={draftDirty} busy={basicSaving} navigate={navigateSetup}
          update={compute=>updateDraft(value=>({...value,compute}))}
          save={()=>{setBasicSaving(true);void persistRepresentativeSetup().finally(()=>setBasicSaving(false))}}/>}
        {!advanced && activeSection !== "pricing" && activeSection !== "publication" && <form onSubmit={event => {
          event.preventDefault();
          if (basicSaving || avatarBusy) return;
          setBasicSaving(true);
          void persistRepresentativeSetup().finally(() => setBasicSaving(false));
        }}>
          <fieldset disabled={basicSaving || tone.saving} className="d-basic-fieldset">
            {activeSection === "knowledge" ? !knowledgeSettings
              ? <p role="status">{knowledgeAssetsLoading ? "正在核对关联资料…" : "核对关联资料后才能编辑知识设置。"}</p>
              : <RepresentativeKnowledgeRules hasPublishedVersion={Boolean(activeVersion)}
              initialTab={knowledgeView.tab} key={representativeSlug+":"+knowledgeView.sequence}
              representativeSlug={representativeSlug}
              name={draft.name} description={draft.tagline} initialSetup={!activeVersion && draft.knowledgePackRevision === 0}
              settings={knowledgeSettings}
              faq={draft.knowledgePack.faq} handoffPrompt={draft.handoffPrompt} hours={draft.contract.handoffWindowHours}
              onChange={(patch) => updateDraft(value => ({...value, ...patch, knowledgeSettings:patch.knowledgeSettings ?? value.knowledgeSettings ?? knowledgeSettings, ...(patch.faq ? {knowledgePack:{...value.knowledgePack,faq:patch.faq}} : {}), ...(patch.hours !== undefined ? {contract:{...value.contract,handoffWindowHours:patch.hours}} : {})}))}
              onBusy={setAvatarBusy} onSkip={() => setActiveSection("pricing")}
            /> : <RepresentativeBasicFields
              draft={draft}
              savedAgentBehavior={snapshot?.agentBehavior}
              toneField={initializing ? undefined : <ToneField control={tone} />}
              onAvatarBusy={setAvatarBusy}
              onChange={({ identitySummary, ...patch }) => updateDraft(value => ({
                ...value, ...patch,
                knowledgePack: {
                  ...value.knowledgePack,
                  ...(identitySummary !== undefined ? { identitySummary } : {}),
                },
              }))}
            />}
          </fieldset>
          <footer className="d-footer">
            <DraftStatus dirty={draftDirty} />
            <div className="d-row"><button type="button" className="d-button" disabled={activeSection === "basics" || basicSaving || avatarBusy} onClick={() => setActiveSection("basics")}>上一步</button>
              <button type="submit" className="d-button" disabled={basicSaving || avatarBusy || (activeSection === "knowledge" && knowledgeSettings === null)}>
                {basicSaving ? "正在保存…" : "保存草稿"}
              </button>
              <button type="button" className="d-button d-primary" disabled={basicSaving || avatarBusy} onClick={() => {
                if (!draft.name.trim() || !draft.tagline.trim() || !draft.tone.trim() || !draft.knowledgePack.identitySummary.trim()) {
                  setError("请填写完整的基本信息。");
                  return;
                }
                setActiveSection(activeSection === "basics" ? "knowledge" : "pricing");
              }}>确认并继续</button>
            </div>
          </footer>
        </form>}
      </section>
    );
  }

  const activeSectionIndex = Math.max(
    0,
    localizedSetupSections.findIndex((section) => section.id === activeSection),
  );
  const currentSection = localizedSetupSections[activeSectionIndex]!;
  const totalKnowledgeItems =
    draft.knowledgePack.faq.length +
    draft.knowledgePack.materials.length +
    draft.knowledgePack.policies.length +
    knowledgeAssetIds.length;
  const setupSignalCards = [
    {
      label: t.signalCards.languagesLabel,
      value: `${draft.languages.length}`,
      detail: t.signalCards.languagesDetail,
      tone: "accent" as const,
    },
    {
      label: t.signalCards.contractRulesLabel,
      value: `${draft.contract.handoffWindowHours}h`,
      detail: t.signalCards.contractRulesDetail,
      tone: "safe" as const,
    },
    {
      label: t.signalCards.commerceLabel,
      value: "CNY",
      detail: t.signalCards.commerceDetail,
    },
    {
      label: t.signalCards.knowledgeItemsLabel,
      value: `${totalKnowledgeItems}`,
      detail: t.signalCards.knowledgeItemsDetail,
    },
  ];
  const currentStepCards = buildSetupStepCards(
    draft,
    currentSection,
    locale,
    localizedGroupActivationLabels,
    localizedComputeNetworkModeLabels,
    localizedComputeFilesystemModeLabels,
    knowledgeAssetIds.length,
  );
  const selectedKnowledgeAssets = knowledgeAssetIds
    .map((assetId) => knowledgeAssets.find((asset) => asset.id === assetId))
    .filter((asset): asset is RepresentativeKnowledgeAsset => Boolean(asset));
  const normalizedKnowledgeQuery = knowledgeQuery.trim().toLowerCase();
  const filteredKnowledgeAssets = knowledgeAssets.filter((asset) => {
    if (!normalizedKnowledgeQuery) return true;
    return [
      asset.title,
      asset.originalFileName ?? "",
      ...asset.tags,
      ...asset.autoTags,
    ].some((value) => value.toLowerCase().includes(normalizedKnowledgeQuery));
  });
  const notification = error
    ? {
        kind: "error" as const,
        title: t.errorNotificationTitle,
        message: error,
      }
    : message
      ? {
          kind: "success" as const,
          title: t.successNotificationTitle,
          message,
        }
      : null;

  return (
    <section className="representative-config-workspace" id="setup">
      {draftComparison}
      {notification ? (
        <div
          aria-live={notification.kind === "error" ? "assertive" : "polite"}
          className="representative-config-notification-viewport"
        >
          <div
            className={`representative-config-notification is-${notification.kind}`}
            role={notification.kind === "error" ? "alert" : "status"}
          >
            <span aria-hidden="true" className="representative-config-notification-mark">
              {notification.kind === "error" ? "!" : "✓"}
            </span>
            <div className="representative-config-notification-copy">
              <strong>{notification.title}</strong>
              <p>{notification.message}</p>
            </div>
            <button
              aria-label={t.dismissNotification}
              className="representative-config-notification-close"
              onClick={() => {
                if (notification.kind === "error") {
                  setError(null);
                } else {
                  setMessage(null);
                }
              }}
              type="button"
            >
              ×
            </button>
          </div>
        </div>
      ) : null}

      <section className="representative-config-summary">
        <div className="representative-config-identity">
          <span>{draft.name.slice(0, 1).toUpperCase()}</span>
          <div>
            <p>{draft.slug}</p>
            <h2>{draft.name}</h2>
            <small>{draft.tagline}</small>
          </div>
        </div>
        <div className="representative-config-signals">
          {setupSignalCards.map((card) => (
            <div key={card.label}>
              <span>{card.label}</span>
              <strong>{card.value}</strong>
            </div>
          ))}
        </div>
      </section>

      <nav aria-label="Representative setup steps" className="representative-config-stepper">
        {localizedSetupSections.map((section, index) => (
          <button
            className={section.id === activeSection ? "is-active" : index < activeSectionIndex ? "is-complete" : undefined}
            key={section.id}
            onClick={() => setActiveSection(section.id)}
            type="button"
          >
            <span>{section.step}</span>
            <strong>{section.label}</strong>
          </button>
        ))}
      </nav>

      <div className="representative-config-section-heading">
        <div>
          <p>{t.currentStepLabel}</p>
          <h3>{currentSection.label}</h3>
          <span>{currentSection.blurb}</span>
        </div>
        <b>{activeSectionIndex + 1} / {localizedSetupSections.length}</b>
      </div>

      <div className="representative-config-layout">
      <div className="representative-config-main">
      {workspaceEditors}
      <form className="setup-stack representative-config-form" onSubmit={handleSubmit}>
        {activeSection === "basics" ? (
          <DashboardSurfaceGrid columns={1}>
            {activeSection === "basics" ? (
              <DashboardSurface
                eyebrow={t.basicsEyebrow}
                meta={
                  <div className="chip-row">
                    <span className="chip">{localizedGroupActivationLabels[draft.groupActivation]}</span>
                    <span className="chip">{draft.publicMode ? t.publicLabel : t.privateLabel}</span>
                  </div>
                }
                title={t.basicsTitle}
                tone="accent"
              >
                {initializing && <p className="field-hint">{locale === "zh"
                  ? "请先核对名称、职责、语气、回复语言和转人工用语。保存后可编辑工作指令，后续修改公开介绍不会改写工作指令。"
                  : "Check the name, responsibilities, tone, reply languages and handoff wording. Save to unlock instructions. Later profile edits stay separate."}</p>}
                <div className="setup-grid">
                  <label className="field-stack">
                    <span>{t.ownerName}</span>
                    <input
                      className="text-input"
                      readOnly
                      value={draft.ownerName}
                    />
                    <small>
                      {locale === "zh"
                        ? "Owner 名称属于工作区资料，不会随单个代表配置修改。"
                        : "Owner identity belongs to workspace settings and is not edited per representative."}
                    </small>
                  </label>

              <label className="field-stack">
                <span>{t.representativeName}</span>
                <input
                  className="text-input"
                  onChange={(event) =>
                    updateDraft((value) => ({ ...value, name: event.target.value }))
                  }
                  value={draft.name}
                />
              </label>

              <label className="field-stack field-span-full">
                <span>{t.tagline}</span>
                <input
                  className="text-input"
                  onChange={(event) =>
                    updateDraft((value) => ({ ...value, tagline: event.target.value }))
                  }
                  value={draft.tagline}
                />
              </label>

              {initializing && <>
                <label className="field-stack field-span-full">
                  <span>{t.tone}</span>
                  <textarea className="text-input textarea-input" rows={3} value={draft.tone}
                    onChange={event => updateDraft(value => ({ ...value, tone: event.target.value }))} />
                </label>
                <label className="field-stack field-span-full">
                  <span>{locale === "zh" ? "转人工用语" : "Handoff wording"}</span>
                  <textarea className="text-input textarea-input" rows={3} value={draft.handoffPrompt}
                    onChange={event => updateDraft(value => ({ ...value, handoffPrompt: event.target.value }))} />
                </label>
              </>}
              <AgentBehaviorFields value={draft.agentBehavior} locale={locale} onChange={agentBehavior => updateDraft(value => ({ ...value, agentBehavior }))} />

              <label className="field-stack">
                <span>{initializing ? t.languages : locale === "zh" ? "公开介绍中的语言" : "Public profile languages"}</span>
                <input
                  className="text-input"
                  onChange={(event) =>
                    updateDraft((value) => ({
                      ...value,
                      languages: event.target.value.split(/[,，]/u),
                    }))
                  }
                  value={draft.languages.join(",")}
                />
              </label>

              <label className="field-stack">
                <span>{t.groupActivation}</span>
                <select
                  className="text-input"
                  onChange={(event) =>
                    updateDraft((value) => ({
                      ...value,
                      groupActivation: event.target.value as GroupActivation,
                    }))
                  }
                  value={draft.groupActivation}
                >
                  {Object.entries(localizedGroupActivationLabels).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>

              <div className="field-stack field-span-full">
                <span>{t.mode}</span>
                <div className="toggle-grid">
                  <label className="toggle-row">
                    <input
                      checked={draft.publicMode}
                      onChange={(event) =>
                        updateDraft((value) => ({ ...value, publicMode: event.target.checked }))
                      }
                      type="checkbox"
                    />
                    <span>{t.publicMode}</span>
                  </label>
                </div>
              </div>

                </div>
              </DashboardSurface>
            ) : null}

          </DashboardSurfaceGrid>
        ) : null}

        {activeSection === "knowledge" ? (
          <DashboardSurface
            eyebrow={t.knowledgeEyebrow}
            title={t.knowledgeTitle}
          >
            <div className="setup-stack">
              <label className="field-stack">
                <span>{t.identitySummary}</span>
                <textarea
                  className="text-input textarea-input"
                  onChange={(event) =>
                    updateDraft((value) => ({
                      ...value,
                      knowledgePack: {
                        ...value.knowledgePack,
                        identitySummary: event.target.value,
                      },
                    }))
                  }
                  rows={4}
                  value={draft.knowledgePack.identitySummary}
                />
              </label>

              {knowledgeAssetsLoading ? <p role="status">{locale === "zh" ? "正在核对关联资料…" : "Checking linked files…"}</p>
                : assetReadError === null && <RepresentativeKnowledgeAssetPicker
                assets={filteredKnowledgeAssets}
                locale={locale}
                onQueryChange={setKnowledgeQuery}
                onSelectedIdsChange={setKnowledgeAssetIds}
                onToggleOpen={() => setKnowledgePickerOpen((current) => !current)}
                open={knowledgePickerOpen}
                query={knowledgeQuery}
                selectedAssets={selectedKnowledgeAssets}
                selectedIds={knowledgeAssetIds}
              />}

              <KnowledgeDocumentEditor
                documents={draft.knowledgePack.faq}
                fixedKind="faq"
                labels={t.documentEditor}
                onChange={(documents) =>
                  updateDraft((value) => ({
                    ...value,
                    knowledgePack: {
                      ...value.knowledgePack,
                      faq: documents,
                    },
                  }))
                }
                title="FAQ"
              />

              <KnowledgeDocumentEditor
                documents={draft.knowledgePack.materials}
                kindOptions={materialKindOptions}
                labels={t.documentEditor}
                onChange={(documents) =>
                  updateDraft((value) => ({
                    ...value,
                    knowledgePack: {
                      ...value.knowledgePack,
                      materials: documents,
                    },
                  }))
                }
                title={t.materialsTitle}
              />

              <KnowledgeDocumentEditor
                documents={draft.knowledgePack.policies}
                fixedKind="policy"
                labels={t.documentEditor}
                onChange={(documents) =>
                  updateDraft((value) => ({
                    ...value,
                    knowledgePack: {
                      ...value.knowledgePack,
                      policies: documents,
                    },
                  }))
                }
                title={t.policiesTitle}
              />
            </div>
          </DashboardSurface>
        ) : null}

        {activeSection === "compute" ? (
          <DashboardSurface
            eyebrow={t.computeEyebrow}
            meta={
              <div className="chip-row">
                <span
                  className={draft.compute.enabled ? "chip chip-safe" : "chip chip-danger"}
                >
                  {draft.compute.enabled ? "Pi compute enabled" : "Pi compute disabled"}
                </span>
                <span className="chip">
                  {localizedComputePolicyModeLabels[draft.compute.defaultPolicyMode]}
                </span>
                <span className="chip">
                  {localizedComputeNetworkModeLabels[draft.compute.networkMode]}
                </span>
              </div>
            }
            title={t.computeTitle}
            tone="accent"
          >
            <ComputePolicyStatus representativeSlug={representativeSlug} locale={locale} savedRevision={JSON.stringify(snapshot?.compute)} draft={draft.compute} />
            <div className="setup-grid">
              <div className="field-stack field-span-full">
                <span>{t.togglesLabel}</span>
                <div className="toggle-grid">
                  <label className="toggle-row">
                    <input
                      checked={draft.compute.enabled}
                      onChange={(event) =>
                        updateDraft((value) => ({
                          ...value,
                          compute: {
                            ...value.compute,
                            enabled: event.target.checked,
                          },
                        }))
                      }
                      type="checkbox"
                    />
                    <span>{t.enableCompute}</span>
                  </label>
                </div>
              </div>

              <label className="field-stack">
                <span>{t.defaultPolicyMode}</span>
                <select
                  className="text-input"
                  onChange={(event) =>
                    updateDraft((value) => ({
                      ...value,
                      compute: {
                        ...value.compute,
                        defaultPolicyMode: event.target.value as ComputePolicyMode,
                      },
                    }))
                  }
                  value={draft.compute.defaultPolicyMode}
                >
                  {Object.entries(localizedComputePolicyModeLabels).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>

              <div className="field-stack field-span-full">
                <span>{t.capabilityPolicies}</span>
                <div className="setup-grid">
                  {(Object.keys(localizedComputeCapabilityLabels) as ComputeCapability[]).map((capability) => (
                    <label className="field-stack" key={capability}>
                      <span>{localizedComputeCapabilityLabels[capability]}</span>
                      <select
                        className="text-input"
                        onChange={(event) =>
                          updateDraft((value) => ({
                            ...value,
                            compute: {
                              ...value.compute,
                              capabilityModes: {
                                ...value.compute.capabilityModes,
                                [capability]: event.target.value as ComputePolicyMode,
                              },
                            },
                          }))
                        }
                        value={draft.compute.capabilityModes[capability]}
                      >
                        {Object.entries(localizedComputePolicyModeLabels).map(([value, label]) => (
                          <option key={value} value={value}>{label}</option>
                        ))}
                      </select>
                    </label>
                  ))}
                </div>
                <small className="field-hint">{t.capabilityPolicyHint}</small>
              </div>

              <label className="field-stack">
                <span>{t.baseImage}</span>
                <input
                  className="text-input"
                  onChange={(event) =>
                    updateDraft((value) => ({
                      ...value,
                      compute: {
                        ...value.compute,
                        baseImage: event.target.value,
                      },
                    }))
                  }
                  value={draft.compute.baseImage}
                />
              </label>

              <label className="field-stack">
                <span>{t.maxSessionMinutes}</span>
                <input
                  className="text-input"
                  min={5}
                  max={240}
                  onChange={(event) =>
                    updateDraft((value) => ({
                      ...value,
                      compute: {
                        ...value.compute,
                        maxSessionMinutes: Number(event.target.value || 5),
                      },
                    }))
                  }
                  type="number"
                  value={draft.compute.maxSessionMinutes}
                />
              </label>

              <label className="field-stack">
                <span>{t.autoApproveTokenLimitLabel}</span>
                <input
                  className="text-input"
                  min={0}
                  onChange={(event) =>
                    updateDraft((value) => ({
                      ...value,
                      compute: {
                        ...value.compute,
                        autoApproveTokenLimit: Number(event.target.value || 0),
                      },
                    }))
                  }
                  type="number"
                  value={draft.compute.autoApproveTokenLimit}
                />
              </label>

              <label className="field-stack">
                <span>{t.artifactRetentionDays}</span>
                <input
                  className="text-input"
                  min={1}
                  max={365}
                  onChange={(event) =>
                    updateDraft((value) => ({
                      ...value,
                      compute: {
                        ...value.compute,
                        artifactRetentionDays: Number(event.target.value || 1),
                      },
                    }))
                  }
                  type="number"
                  value={draft.compute.artifactRetentionDays}
                />
              </label>

              <label className="field-stack">
                <span>{t.networkMode}</span>
                <select
                  className="text-input"
                  onChange={(event) =>
                    updateDraft((value) => ({
                      ...value,
                      compute: {
                        ...value.compute,
                        networkMode: event.target.value as ComputeNetworkMode,
                      },
                    }))
                  }
                  value={draft.compute.networkMode}
                >
                  {Object.entries(localizedComputeNetworkModeLabels).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="field-stack field-stack-wide">
                <span>{t.networkAllowlist}</span>
                <textarea
                  className="text-area"
                  disabled={draft.compute.networkMode !== "allowlist"}
                  onChange={(event) =>
                    updateDraft((value) => ({
                      ...value,
                      compute: {
                        ...value.compute,
                        networkAllowlist: parseNetworkAllowlistInput(event.target.value),
                      },
                    }))
                  }
                  placeholder={t.networkAllowlistPlaceholder}
                  rows={4}
                  value={formatNetworkAllowlistInput(draft.compute.networkAllowlist)}
                />
                <small className="field-hint">{t.networkAllowlistHint}</small>
              </label>

              <label className="field-stack">
                <span>{t.filesystemMode}</span>
                <select
                  className="text-input"
                  onChange={(event) =>
                    updateDraft((value) => ({
                      ...value,
                      compute: {
                        ...value.compute,
                        filesystemMode: event.target.value as ComputeFilesystemMode,
                      },
                    }))
                  }
                  value={draft.compute.filesystemMode}
                >
                  {Object.entries(localizedComputeFilesystemModeLabels).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          </DashboardSurface>
        ) : null}

        {activeSection === "memory" ? (
          <DashboardRepresentativeMemorySettings
            key={representativeSlug}
            locale={locale}
            representativeSlug={representativeSlug}
          />
        ) : null}

        {activeSection !== "memory" && activeSection !== "pricing" ? <div className="dashboard-form-footer">
          <div className="button-row">
            <button
              className="button-secondary"
              disabled={activeSectionIndex <= 0}
              onClick={() =>
                setActiveSection(
                  localizedSetupSections[Math.max(0, activeSectionIndex - 1)]?.id ?? "basics",
                )
              }
              type="button"
            >
              {t.previousStep}
            </button>
            <button
              className="button-secondary"
              disabled={activeSectionIndex >= localizedSetupSections.length - 1}
              onClick={() =>
                setActiveSection(
                  localizedSetupSections[
                    Math.min(localizedSetupSections.length - 1, activeSectionIndex + 1)
                  ]?.id ?? "memory",
                )
              }
              type="button"
            >
              {t.nextStep}
            </button>
          </div>

          <div className="button-row">
            <span className="muted">
              {t.stepCount(activeSectionIndex + 1, localizedSetupSections.length)}
            </span>
            <button className="button-primary" disabled={isPending} type="submit">
              {isPending ? t.saving : t.saveRepresentativeSetup}
            </button>
          </div>
        </div> : null}
      </form>

        {activeSection === "pricing" ? (
          <>
            <DashboardRepresentativeBillingProducts
              handoffConfiguration={{
                prompt: draft.handoffPrompt,
                reviewWindowHours: draft.contract.handoffWindowHours,
                savedPrompt: snapshot?.handoffPrompt ?? draft.handoffPrompt,
                savedReviewWindowHours:
                  snapshot?.contract.handoffWindowHours
                  ?? draft.contract.handoffWindowHours,
                isPending,
                onChange: ({ prompt, reviewWindowHours }) =>
                  updateDraft((value) => ({
                    ...value,
                    handoffPrompt: prompt,
                    contract: {
                      ...value.contract,
                      handoffWindowHours: reviewWindowHours,
                    },
                  })),
                onSave: () => new Promise((resolve) => {
                  startTransition(() => {
                    void persistRepresentativeSetup(false).then(resolve);
                  });
                }),
              }}
              locale={locale}
              onCommerceSettingsSaved={(settings) => {
                const synchronizeLiveSettings = (
                  value: RepresentativeSetupSnapshot | null,
                ) => value
                  ? {
                      ...value,
                      humanInLoop: settings.humanInLoop,
                      handoffAccessMode: settings.handoffAccessMode,
                      contract: {
                        ...value.contract,
                        freeReplyLimit: settings.freeReplyLimit,
                      },
                    }
                  : value;
                setSnapshot(synchronizeLiveSettings);
                setDraft(synchronizeLiveSettings);
              }}
              representativeSlug={representativeSlug}
            />
            <div className="dashboard-form-footer">
              <div className="button-row">
                <button
                  className="button-secondary"
                  disabled={activeSectionIndex <= 0}
                  onClick={() =>
                    setActiveSection(
                      localizedSetupSections[Math.max(0, activeSectionIndex - 1)]?.id ?? "basics",
                    )
                  }
                  type="button"
                >
                  {t.previousStep}
                </button>
                <button
                  className="button-secondary"
                  disabled={activeSectionIndex >= localizedSetupSections.length - 1}
                  onClick={() =>
                    setActiveSection(
                      localizedSetupSections[
                        Math.min(localizedSetupSections.length - 1, activeSectionIndex + 1)
                      ]?.id ?? "memory",
                    )
                  }
                  type="button"
                >
                  {t.nextStep}
                </button>
              </div>
              <span className="muted">
                {t.stepCount(activeSectionIndex + 1, localizedSetupSections.length)}
              </span>
            </div>
          </>
        ) : null}
      </div>

        <aside className="representative-config-aside">
          <header>
            <p>
              {activeSection === "memory"
                ? "MEMORY RUNTIME POLICY"
                : activeSection === "pricing"
                  ? "PRICING RUNTIME POLICY"
                  : t.stepPreviewEyebrow}
            </p>
            <h3>
              {activeSection === "memory"
                ? (locale === "zh" ? "实时策略，保存即生效" : "Live policy, effective when saved")
                : activeSection === "pricing"
                  ? (locale === "zh" ? "价格配置，独立保存并生效" : "Pricing controls save and apply independently")
                  : t.stepPreviewTitle(currentSection.label)}
            </h3>
            <span>
              {activeSection === "memory"
                ? (locale === "zh"
                    ? "记忆开关和渠道能力是当前代表的实时运行边界，不属于代表草稿或发布版本。"
                    : "Memory controls and channel capabilities are live runtime boundaries for this representative, not representative draft or release fields.")
                : activeSection === "pricing"
                  ? (locale === "zh"
                      ? "访问方式、人工接管权限与打赏实时生效；提示语和评估时窗随代表草稿发布。"
                      : "Access, handoff entitlement, and tips apply live; handoff copy and the review window publish with the representative draft.")
                  : t.stepPreviewCopy}
            </span>
          </header>
          {activeSection === "memory" ? (
            <div className="representative-config-draft-note is-runtime-policy">
              <strong>{locale === "zh" ? "实时策略边界" : "Live policy boundary"}</strong>
              <span>
                {locale === "zh"
                  ? "点击“保存记忆设置”后，服务端立即应用新策略；无需在“发布与运行”中再次发布。"
                  : "After you select “Save memory settings,” the server applies the policy immediately. No additional release is required in Publish & operate."}
              </span>
            </div>
          ) : activeSection === "pricing" ? (
            <>
              <div className="representative-config-checkpoints">
                {currentStepCards.map((card) => (
                  <div key={`${card.label}:${card.value}`}>
                    <span>{card.label}</span>
                    <strong>{card.value}</strong>
                    <small>{card.detail}</small>
                  </div>
                ))}
              </div>
              <div className="representative-config-draft-note is-runtime-policy">
                <strong>{locale === "zh" ? "唯一价格真相" : "Single source of price truth"}</strong>
                <span>
                  {locale === "zh"
                    ? "公开销售与权益判断仅使用下方 Owner Billing Catalog；旧固定四档已退出运行时。"
                    : "Public sales and entitlement checks use only the Owner Billing Catalog below; legacy fixed tiers are no longer part of runtime."}
                </span>
              </div>
            </>
          ) : (
            <>
              <div className="representative-config-checkpoints">
                {currentStepCards.map((card) => (
                  <div key={`${card.label}:${card.value}`}>
                    <span>{card.label}</span>
                    <strong>{card.value}</strong>
                    <small>{card.detail}</small>
                  </div>
                ))}
              </div>
              <div className="representative-config-draft-note">
                <strong>{locale === "zh" ? "草稿安全边界" : "Draft safety boundary"}</strong>
                <span>
                  {locale === "zh"
                    ? "保存只更新工作草稿；发布新版本前，公开页和会话继续使用当前活动版本。"
                    : "Saving updates the working draft only. Public pages and conversations keep using the active version until you publish."}
                </span>
              </div>
            </>
          )}
        </aside>
      </div>
    </section>
  );
}

const setupCopy = {
  zh: {
    savedMessage: "草稿已保存，发布新版本后对访客生效。",
    saveError: "保存代表配置失败。",
    setupConflictMessage:
      "草稿已在别处更新。你的输入已保留，请对照最新草稿后重新编辑。",
    setupConflictReloadError:
      "代表配置草稿已发生冲突，但无法加载最新版本。请刷新页面后重试。",
    successNotificationTitle: "保存成功",
    errorNotificationTitle: "操作失败",
    dismissNotification: "关闭通知",
    loadingCopy: "正在加载当前代表配置。",
    panelEyebrow: "Representative Setup",
    panelSummary: (name: string) => `当前编辑的是 ${name}，保存后公开页和运行时都应该使用这份配置。`,
    panelTitle: "让公开资料页和 bot 都读同一份代表配置",
    identityKicker: "Representative identity",
    signalCards: {
      languagesLabel: "Languages",
      languagesDetail: "代表当前对外声明支持的语言数。",
      contractRulesLabel: "人工评估时窗",
      contractRulesDetail: "人工接手提示语随代表版本发布；人工权益由价格策略决定。",
      commerceLabel: "价格",
      commerceDetail: "CNY 商品目录与实时访问策略独立管理。",
      knowledgeItemsLabel: "Knowledge items",
      knowledgeItemsDetail: "已经可供 bot 使用的结构化公开知识条目。",
    },
    publicLabel: "public",
    privateLabel: "private",
    launchEyebrow: "Launch flow",
    launchTitle: "渐进式代表设置",
    currentStepLabel: "Current step",
    stepPreviewEyebrow: "Step preview",
    stepPreviewTitle: (label: string) => `${label} 应该看起来可发布`,
    stepPreviewCopy: "每一步都不是后台参数页，而是在定义一个对外关系接口该如何被理解、收费和接手。",
    basicsEyebrow: "Basics",
    basicsTitle: "公开资料、回答规则与群组激活",
    ownerName: "Owner name",
    representativeName: "代表名称",
    tagline: "职责简介",
    tone: "语气",
    languages: "回复语言（用逗号分隔）",
    groupActivation: "Group activation",
    mode: "Mode",
    publicMode: "Public mode",
    knowledgeEyebrow: "Knowledge Pack",
    knowledgeTitle: "让公开知识先于自由发挥，回答和材料都从这里长出来。",
    identitySummary: "Identity summary",
    materialsTitle: "Materials",
    policiesTitle: "Policies",
    computeEyebrow: "Isolated Compute",
    computeTitle: "配置委托触发、能力边界、审批策略与隔离沙盒资源上限。",
    togglesLabel: "能力开关",
    enableCompute: "Enable compute",
    defaultPolicyMode: "Default policy mode",
    capabilityPolicies: "能力策略",
    capabilityPolicyHint: "需审批会创建 Owner 审批；禁止会在创建沙盒前拦截。平台托管安全规则仍可进一步收紧。",
    userInputOnly: "仅本次会话输入",
    approvedPublicKnowledge: "会话输入 + 已审核公开知识",
    zeroMeansUnlimited: "0 表示不设置额外的任务 Token 上限；仍受平台安全策略约束。",
    baseImage: "Base image",
    maxSessionMinutes: "Max session minutes",
    autoApproveTokenLimitLabel: "自动执行 Token 上限",
    artifactRetentionDays: "Artifact retention (days)",
    networkMode: "Network mode",
    networkAllowlist: "Network allowlist",
    networkAllowlistPlaceholder: "api.example.com\n*.trusted.tools",
    networkAllowlistHint: "Only MCP-bound traffic can use allowlist mode today. Add one hostname per line.",
    filesystemMode: "Filesystem mode",
    saving: "保存中...",
    documentEditor: {
      itemsLabel: (count: number) => `${count} 项`,
      addItem: "添加条目",
      title: "标题",
      kind: "类型",
      summary: "摘要",
      url: "URL",
      remove: "删除",
      empty: "还没有任何条目。",
    },
    previousStep: "上一步",
    nextStep: "下一步",
    stepCount: (current: number, total: number) => `第 ${current} / ${total} 步`,
    saveRepresentativeSetup: "保存代表配置",
  },
  en: {
    savedMessage: "Representative setup saved as a draft. Changes affect public replies only after a new version is published.",
    saveError: "Failed to save representative setup.",
    setupConflictMessage:
      "The draft changed elsewhere. Your input is preserved. Compare the saved draft before reapplying edits.",
    setupConflictReloadError:
      "The representative configuration draft changed, but the latest version could not be loaded. Refresh the page and try again.",
    successNotificationTitle: "Saved successfully",
    errorNotificationTitle: "Action failed",
    dismissNotification: "Dismiss notification",
    loadingCopy: "Loading the current representative setup.",
    panelEyebrow: "Representative Setup",
    panelSummary: (name: string) => `You are editing ${name}. After saving, the public page and runtime should both read from this configuration.`,
    panelTitle: "Make the public page and bot read from the same representative configuration",
    identityKicker: "Representative identity",
    signalCards: {
      languagesLabel: "Languages",
      languagesDetail: "How many languages this representative publicly declares.",
      contractRulesLabel: "Review window",
      contractRulesDetail: "Handoff copy is versioned; pricing owns handoff access.",
      commerceLabel: "Pricing",
      commerceDetail: "CNY catalog and live access policy are managed independently.",
      knowledgeItemsLabel: "Knowledge items",
      knowledgeItemsDetail: "Structured public knowledge items available to the bot.",
    },
    publicLabel: "public",
    privateLabel: "private",
    launchEyebrow: "Launch flow",
    launchTitle: "Progressive representative setup",
    currentStepLabel: "Current step",
    stepPreviewEyebrow: "Step preview",
    stepPreviewTitle: (label: string) => `${label} should feel publishable`,
    stepPreviewCopy: "Each step defines how an external relationship interface should be understood, priced, and escalated.",
    basicsEyebrow: "Basics",
    basicsTitle: "Public profile, answer policy and group activation",
    ownerName: "Owner name",
    representativeName: "Representative name",
    tagline: "Tagline",
    tone: "Tone",
    languages: "Languages",
    groupActivation: "Group activation",
    mode: "Mode",
    publicMode: "Public mode",
    knowledgeEyebrow: "Knowledge pack",
    knowledgeTitle: "Make structured public knowledge come before improvisation.",
    identitySummary: "Identity summary",
    materialsTitle: "Materials",
    policiesTitle: "Policies",
    computeEyebrow: "Isolated compute",
    computeTitle: "Configure Pi capability gates, approval policy, and sandbox resource limits.",
    togglesLabel: "Capability toggles",
    enableCompute: "Enable compute",
    defaultPolicyMode: "Default policy mode",
    capabilityPolicies: "Capability policies",
    capabilityPolicyHint: "Ask creates an Owner approval; deny blocks before sandbox creation. Managed platform safety rules can still tighten these choices.",
    userInputOnly: "Current conversation input only",
    approvedPublicKnowledge: "Conversation input + approved public knowledge",
    zeroMeansUnlimited: "0 adds no task-specific token limit; managed platform safety policies still apply.",
    baseImage: "Base image",
    maxSessionMinutes: "Max session minutes",
    autoApproveTokenLimitLabel: "Automatic-execution token limit",
    artifactRetentionDays: "Artifact retention (days)",
    networkMode: "Network mode",
    networkAllowlist: "Network allowlist",
    networkAllowlistPlaceholder: "api.example.com\n*.trusted.tools",
    networkAllowlistHint:
      "Allowlist mode currently applies to MCP-bound traffic. Enter one hostname per line.",
    filesystemMode: "Filesystem mode",
    saving: "Saving...",
    documentEditor: {
      itemsLabel: (count: number) => `${count} items`,
      addItem: "Add item",
      title: "Title",
      kind: "Kind",
      summary: "Summary",
      url: "URL",
      remove: "Remove",
      empty: "No items yet.",
    },
    previousStep: "Previous step",
    nextStep: "Next step",
    stepCount: (current: number, total: number) => `Step ${current} of ${total}`,
    saveRepresentativeSetup: "Save representative setup",
  },
} as const;

function buildSetupStepCards(
  draft: RepresentativeSetupSnapshot,
  currentSection: { id: RepresentativeSetupSectionId; label: string; blurb: string },
  locale: Locale,
  groupActivationLabels: Record<GroupActivation, string>,
  computeNetworkModeLabels: Record<ComputeNetworkMode, string>,
  computeFilesystemModeLabels: Record<ComputeFilesystemMode, string>,
  linkedKnowledgeAssetCount: number,
): Array<{
  label: string;
  value: string;
  detail: string;
  tone?: "default" | "safe" | "accent";
}> {
  switch (currentSection.id) {
    case "publication": return [];
    case "basics":
      if (locale === "en") {
        return [
          { label: "Owner", value: draft.ownerName, detail: "Who this representative ultimately works for.", tone: "accent" },
          { label: "Mode", value: draft.publicMode ? "Public" : "Private", detail: "Whether it is publicly exposed.", },
          { label: "Group trigger", value: groupActivationLabels[draft.groupActivation], detail: "How conservatively the rep responds inside groups.", tone: "safe" },
          { label: "Languages", value: `${draft.languages.length}`, detail: "Declared public response languages.", },
        ];
      }
      return [
        {
          label: "Owner",
          value: draft.ownerName,
          detail: "这个代表最终替谁接住外部请求。",
          tone: "accent",
        },
        {
          label: "Mode",
          value: draft.publicMode ? "Public" : "Private",
          detail: "是否作为公开代表对外开放。",
        },
        {
          label: "Group trigger",
          value: groupActivationLabels[draft.groupActivation],
          detail: "群组里默认采用的保守响应策略。",
          tone: "safe",
        },
        {
          label: "Languages",
          value: `${draft.languages.length}`,
          detail: "当前声明支持的公开回复语言。",
        },
      ];
    case "pricing":
      if (locale === "en") {
        return [
          { label: "Human handoff", value: draft.humanInLoop ? "Available" : "Paused", detail: "Live pricing controls whether a human queue may be created.", tone: "accent" },
          { label: "Review window", value: `${draft.contract.handoffWindowHours}h`, detail: "Expected owner review window after handoff.", tone: "safe" },
          { label: "Catalog", value: "CNY", detail: "Service packages and tips use the owner billing catalog." },
          { label: "Access policy", value: "Live", detail: "Free, trial, or credits-only access is saved independently." },
        ];
      }
      return [
        {
          label: "人工接手",
          value: draft.humanInLoop ? "可用" : "暂停",
          detail: "是否允许进入人工队列由实时价格策略控制。",
          tone: "accent",
        },
        {
          label: "评估时窗",
          value: `${draft.contract.handoffWindowHours}h`,
          detail: "提交人工接手后的预期评估窗口。",
          tone: "safe",
        },
        {
          label: "商品目录",
          value: "CNY",
          detail: "服务套餐与打赏档位统一使用 Owner Billing Catalog。",
        },
        {
          label: "访问策略",
          value: "实时",
          detail: "免费、试用后付费或仅额度模式独立保存。",
        },
      ];
    case "knowledge":
      if (locale === "en") {
        return [
          { label: "Library files", value: `${linkedKnowledgeAssetCount}`, detail: "Processed workspace assets authorized for retrieval.", tone: "safe" },
          { label: "FAQ", value: `${draft.knowledgePack.faq.length}`, detail: "Number of high-frequency standard answers.", tone: "accent" },
          { label: "Materials", value: `${draft.knowledgePack.materials.length}`, detail: "Decks, case studies, and downloads that can be delivered directly.", },
          { label: "Policies", value: `${draft.knowledgePack.policies.length}`, detail: "Rules covering boundary, pricing, and process.", tone: "safe" },
          { label: "Identity", value: draft.knowledgePack.identitySummary ? "Ready" : "Missing", detail: "Whether the self-introduction is clear enough yet.", },
        ];
      }
      return [
        {
          label: "知识库文件",
          value: `${linkedKnowledgeAssetCount}`,
          detail: "已授权给该代表检索的工作区知识。",
          tone: "safe",
        },
        {
          label: "FAQ",
          value: `${draft.knowledgePack.faq.length}`,
          detail: "高频标准答案的条目数。",
          tone: "accent",
        },
        {
          label: "Materials",
          value: `${draft.knowledgePack.materials.length}`,
          detail: "可直接投递的 deck、case study、download 数量。",
        },
        {
          label: "Policies",
          value: `${draft.knowledgePack.policies.length}`,
          detail: "公开边界、价格与流程相关的规则条目。",
          tone: "safe",
        },
        {
          label: "Identity",
          value: draft.knowledgePack.identitySummary ? "Ready" : "Missing",
          detail: "代表自我介绍是否已经足够清晰。",
        },
      ];
    case "compute":
      if (locale === "en") {
        return [
          {
            label: "Pi compute",
            value: draft.compute.enabled ? "Enabled" : "Disabled",
            detail: "Whether the Pi agent may use isolated compute when needed.",
            tone: "accent",
          },
          {
            label: "Policy",
            value: getComputePolicyModeLabels(locale)[draft.compute.defaultPolicyMode],
            detail: "Default capability decision for Pi tool execution.",
          },
          {
            label: "Network",
            value: computeNetworkModeLabels[draft.compute.networkMode],
            detail: "Default network boundary for each compute session.",
            tone: "safe",
          },
          {
            label: "Filesystem",
            value: computeFilesystemModeLabels[draft.compute.filesystemMode],
            detail: "How much of the workspace the runner can see.",
          },
        ];
      }
      return [
        {
          label: "Pi Compute",
          value: draft.compute.enabled ? "Enabled" : "Disabled",
          detail: "Pi Agent 是否可以在需要时使用隔离计算。",
          tone: "accent",
        },
        {
          label: "默认策略",
          value: getComputePolicyModeLabels(locale)[draft.compute.defaultPolicyMode],
          detail: "Pi 工具执行的默认能力决策。",
        },
        {
          label: "Network",
          value: computeNetworkModeLabels[draft.compute.networkMode],
          detail: "每个 compute session 默认采用的网络边界。",
          tone: "safe",
        },
        {
          label: "Filesystem",
          value: computeFilesystemModeLabels[draft.compute.filesystemMode],
          detail: "runner 默认可以看到多少文件系统范围。",
        },
      ];
    case "memory":
      return [];
  }
}

function RepresentativeKnowledgeAssetPicker({
  assets,
  selectedAssets,
  selectedIds,
  open,
  query,
  locale,
  onToggleOpen,
  onQueryChange,
  onSelectedIdsChange,
}: {
  assets: RepresentativeKnowledgeAsset[];
  selectedAssets: RepresentativeKnowledgeAsset[];
  selectedIds: string[];
  open: boolean;
  query: string;
  locale: Locale;
  onToggleOpen: () => void;
  onQueryChange: (value: string) => void;
  onSelectedIdsChange: (value: string[]) => void;
}) {
  const zh = locale === "zh";
  const selectedSet = new Set(selectedIds);
  const statusLabels: Record<RepresentativeKnowledgeAsset["status"], string> = {
    ready: zh ? "已完成" : "Ready",
    processing: zh ? "处理中" : "Processing",
    failed: zh ? "异常" : "Failed",
    archived: zh ? "已归档" : "Archived",
  };

  function toggleAsset(asset: RepresentativeKnowledgeAsset) {
    const selected = selectedSet.has(asset.id);
    if (!selected && asset.status !== "ready") return;
    onSelectedIdsChange(
      selected ? selectedIds.filter((assetId) => assetId !== asset.id) : [...selectedIds, asset.id],
    );
  }

  return (
    <section className="representative-knowledge-binding">
      <header className="representative-knowledge-binding-header">
        <div>
          <p>{zh ? "工作区知识库" : "Workspace knowledge library"}</p>
          <h3>{zh ? "关联知识库文件" : "Link knowledge assets"}</h3>
          <span>
            {zh
              ? "选择已处理完成的文件供该代表检索；原文件只保存一份，可同时授权给多个代表。"
              : "Authorize processed assets for retrieval. Each source stays single-copy and can serve multiple representatives."}
          </span>
        </div>
        <div className="representative-knowledge-binding-actions">
          <b>{zh ? `已选择 ${selectedIds.length}` : `${selectedIds.length} selected`}</b>
          <button className="button-secondary" onClick={onToggleOpen} type="button">
            {open ? (zh ? "收起选择器" : "Close picker") : (zh ? "从知识库选择" : "Choose from library")}
          </button>
        </div>
      </header>

      {selectedAssets.length ? (
        <div className="representative-selected-knowledge-list">
          {selectedAssets.map((asset) => (
            <article key={asset.id}>
              <span className={`representative-knowledge-kind is-${asset.kind}`}>
                {knowledgeAssetKindLabel(asset.kind)}
              </span>
              <div>
                <strong>{asset.title}</strong>
                <small>
                  {statusLabels[asset.status]} · {asset.originalFileName ?? (zh ? "知识正文" : "Authored text")}
                </small>
              </div>
              <button
                aria-label={zh ? `解除关联 ${asset.title}` : `Unlink ${asset.title}`}
                onClick={() => toggleAsset(asset)}
                type="button"
              >
                ×
              </button>
            </article>
          ))}
        </div>
      ) : (
        <div className="representative-knowledge-binding-empty">
          <strong>{zh ? "尚未关联工作区知识" : "No workspace knowledge linked"}</strong>
          <span>{zh ? "当前代表只会使用下方手工维护的结构化知识。" : "This representative currently uses only the structured entries below."}</span>
        </div>
      )}

      {open ? (
        <div className="representative-knowledge-picker">
          <div className="representative-knowledge-picker-toolbar">
            <label>
              <span aria-hidden="true">⌕</span>
              <input
                aria-label={zh ? "搜索知识库" : "Search knowledge library"}
                onChange={(event) => onQueryChange(event.target.value)}
                placeholder={zh ? "搜索文件名、标题或标签" : "Search title, filename, or tags"}
                type="search"
                value={query}
              />
            </label>
            <a href={`/dashboard?view=knowledge&lang=${locale}`}>
              {zh ? "管理知识库" : "Manage library"} →
            </a>
          </div>
          <p className="representative-knowledge-permission-note">
            {zh
              ? "选择即授权该代表访问。仅 Owner 文件会自动调整为“指定代表可见”；取消最后一个关联后恢复为仅 Owner。"
              : "Selection grants representative access. Owner-only assets become representative-scoped and return to owner-only after their final link is removed."}
          </p>
          {assets.length ? (
            <div className="representative-knowledge-picker-list">
              {assets.map((asset) => {
                const selected = selectedSet.has(asset.id);
                const disabled = !selected && asset.status !== "ready";
                return (
                  <label className={`${selected ? "is-selected" : ""}${disabled ? " is-disabled" : ""}`} key={asset.id}>
                    <input
                      checked={selected}
                      disabled={disabled}
                      onChange={() => toggleAsset(asset)}
                      type="checkbox"
                    />
                    <span className={`representative-knowledge-kind is-${asset.kind}`}>
                      {knowledgeAssetKindLabel(asset.kind)}
                    </span>
                    <div>
                      <strong>{asset.title}</strong>
                      <small>{asset.summary ?? asset.originalFileName ?? (zh ? "暂无摘要" : "No summary")}</small>
                      <em>
                        <i className={`is-${asset.status}`} />
                        {statusLabels[asset.status]}
                        {asset.tags.slice(0, 2).map((tag) => <b key={tag}>{tag}</b>)}
                      </em>
                    </div>
                  </label>
                );
              })}
            </div>
          ) : (
            <div className="representative-knowledge-picker-empty">
              <strong>{query ? (zh ? "没有匹配的知识" : "No matching knowledge") : (zh ? "知识库还没有内容" : "The library is empty")}</strong>
              <span>{query ? (zh ? "调整搜索词后再试。" : "Try a different search.") : (zh ? "先到知识库上传文件、网址或手工正文。" : "Import a file, URL, or authored text first.")}</span>
            </div>
          )}
        </div>
      ) : null}
    </section>
  );
}

function KnowledgeDocumentEditor({
  title,
  documents,
  onChange,
  fixedKind,
  kindOptions,
  labels,
}: {
  title: string;
  documents: KnowledgeDocument[];
  onChange: (documents: KnowledgeDocument[]) => void;
  fixedKind?: KnowledgeDocumentKind;
  kindOptions?: Array<{ value: KnowledgeDocumentKind; label: string }>;
  labels: {
    itemsLabel: (count: number) => string;
    addItem: string;
    title: string;
    kind: string;
    summary: string;
    url: string;
    remove: string;
    empty: string;
  };
}) {
  const options =
    kindOptions ??
    (fixedKind ? [{ value: fixedKind, label: fixedKind }] : [{ value: "faq", label: "faq" }]);

  function updateDocument(id: string, next: Partial<KnowledgeDocument>) {
    onChange(
      documents.map((document) => (document.id === id ? { ...document, ...next } : document)),
    );
  }

  function addDocument() {
    const defaultKind = fixedKind ?? options[0]?.value ?? "faq";
    onChange([
      ...documents,
      {
        id: crypto.randomUUID(),
        title: "",
        kind: defaultKind,
        summary: "",
      },
    ]);
  }

  function removeDocument(id: string) {
    onChange(documents.filter((document) => document.id !== id));
  }

  return (
    <div className="setup-subsection">
      <div className="setup-section-header">
        <div>
          <h3>{title}</h3>
          <p>{labels.itemsLabel(documents.length)}</p>
        </div>
        <button className="button-secondary" onClick={addDocument} type="button">
          {labels.addItem}
        </button>
      </div>

      <div className="setup-stack">
        {documents.length ? (
          documents.map((document) => (
            <div className="knowledge-editor-card" key={document.id}>
              <div className="setup-grid compact-grid">
                <label className="field-stack">
                  <span>{labels.title}</span>
                  <input
                    className="text-input"
                    onChange={(event) =>
                      updateDocument(document.id, { title: event.target.value })
                    }
                    value={document.title}
                  />
                </label>

                {fixedKind ? (
                  <label className="field-stack">
                    <span>{labels.kind}</span>
                    <input className="text-input" readOnly value={fixedKind} />
                  </label>
                ) : (
                  <label className="field-stack">
                    <span>{labels.kind}</span>
                    <select
                      className="text-input"
                      onChange={(event) =>
                        updateDocument(document.id, {
                          kind: event.target.value as KnowledgeDocumentKind,
                        })
                      }
                      value={document.kind}
                    >
                      {options.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                  </label>
                )}

                <label className="field-stack field-span-full">
                  <span>{labels.summary}</span>
                  <textarea
                    className="text-input textarea-input"
                    onChange={(event) =>
                      updateDocument(document.id, { summary: event.target.value })
                    }
                    rows={3}
                    value={document.summary}
                  />
                </label>

                <label className="field-stack field-span-full">
                  <span>{labels.url}</span>
                  <input
                    className="text-input"
                    onChange={(event) =>
                      updateDocument(document.id, {
                        url: event.target.value.trim() ? event.target.value : undefined,
                      })
                    }
                    placeholder="https://..."
                    value={document.url ?? ""}
                  />
                </label>
              </div>

              <div className="button-row">
                <button
                  className="button-secondary"
                  onClick={() => removeDocument(document.id)}
                  type="button"
                >
                  {labels.remove}
                </button>
              </div>
            </div>
          ))
        ) : (
          <p className="muted">{labels.empty}</p>
        )}
      </div>
    </div>
  );
}

async function refreshSetup(
  representativeSlug: string,
  setSnapshot: (value: RepresentativeSetupSnapshot) => void,
  setDraft: (value: RepresentativeSetupSnapshot) => void,
  setError: (value: string | null) => void,
) {
  const response = await fetch(`/api/dashboard/representatives/${representativeSlug}/setup`, {
    cache: "no-store",
  });

  if (!response.ok) {
    setError(await extractError(response));
    return;
  }

  const nextSnapshot = (await response.json()) as RepresentativeSetupSnapshot;
  setSnapshot(nextSnapshot);
  setDraft(cloneSnapshot(nextSnapshot));
  setError(null);
}

function setupComparison(value: RepresentativeSetupSnapshot, selectedIds?: string[]) {
  const { name, tagline, tone, languages, agentBehavior, groupActivation, publicMode, handoffPrompt, contract, knowledgePack, knowledgeSettings, avatarUrl, compute } = value;
  return JSON.stringify({ name, tagline, tone, languages, agentBehavior, groupActivation, publicMode, handoffPrompt, contract, knowledgePack, knowledgeSettings,
    knowledgeAssetIds: knowledgeSettings ? undefined : selectedIds, avatarUrl, compute }, null, 2);
}

async function refreshSetupAfterConflict(
  representativeSlug: string,
  setConflict: (value: RepresentativeSetupSnapshot) => void,
): Promise<boolean> {
  const response = await fetch(
    `/api/dashboard/representatives/${representativeSlug}/setup`,
    { cache: "no-store" },
  );
  if (!response.ok) return false;
  const latest = (await response.json()) as RepresentativeSetupSnapshot;
  if (latest.slug !== representativeSlug) return false;
  setConflict(latest);
  return true;
}

async function refreshRepresentativeKnowledgeAssets(
  representativeSlug: string,
  bindingsOnly: boolean,
  setAssets: (value: RepresentativeKnowledgeAsset[]) => void,
  setSelectedIds: (value: string[]) => void,
  setSavedIds: (value: string[]) => void,
  setLoading: (value: boolean) => void,
  setError: (value: string | null) => void,
  signal: AbortSignal,
) {
  setLoading(true);
  try {
    const response = await fetch(
      `/api/dashboard/representatives/${encodeURIComponent(representativeSlug)}/knowledge-assets${bindingsOnly ? "?view=bindings" : ""}`,
      { signal, cache: "no-store" },
    );
    if (!response.ok) throw new Error(await extractError(response));
    const payload = await response.json();
    if (signal.aborted) return;
    if (bindingsOnly) {
      // A missing or malformed response must not clear the draft's file links.
      if (!Array.isArray(payload.selectedAssetIds) || !payload.selectedAssetIds.every((id: unknown) => typeof id === "string" && id)) {
        throw new Error("无法核对当前关联资料，请重试。");
      }
      setSelectedIds(payload.selectedAssetIds);
      setSavedIds(payload.selectedAssetIds);
      return;
    }
    const assets = payload.assets as RepresentativeKnowledgeAsset[];
    const selectedIds = assets
      .filter((asset) =>
        asset.representativeLinks.some(
          (link) => link.representativeSlug === representativeSlug && link.enabled,
        ),
      )
      .map((asset) => asset.id);
    setAssets(assets);
    setSelectedIds(selectedIds);
    setSavedIds(selectedIds);
  } catch (nextError) {
    if (signal.aborted) return;
    setError(
      nextError instanceof Error
        ? nextError.message
        : "Failed to load representative knowledge assets.",
    );
  } finally {
    if (!signal.aborted) setLoading(false);
  }
}

function knowledgeAssetKindLabel(kind: RepresentativeKnowledgeAsset["kind"]) {
  if (kind === "markdown") return "MD";
  if (kind === "text") return "TEXT";
  return kind.toUpperCase();
}

function cloneSnapshot(snapshot: RepresentativeSetupSnapshot): RepresentativeSetupSnapshot {
  return {
    ...snapshot,
    languages: [...snapshot.languages],
    contract: {
      freeReplyLimit: snapshot.contract.freeReplyLimit,
      handoffWindowHours: snapshot.contract.handoffWindowHours,
    },
    knowledgePack: {
      identitySummary: snapshot.knowledgePack.identitySummary,
      faq: snapshot.knowledgePack.faq.map((item) => ({ ...item })),
      materials: snapshot.knowledgePack.materials.map((item) => ({ ...item })),
      policies: snapshot.knowledgePack.policies.map((item) => ({ ...item })),
    },
    compute: {
      ...snapshot.compute,
      networkAllowlist: [...snapshot.compute.networkAllowlist],
      capabilityModes: { ...snapshot.compute.capabilityModes },
    },
  };
}

async function extractError(response: Response): Promise<string> {
  return (await extractErrorPayload(response)).error;
}

async function extractErrorPayload(
  response: Response,
): Promise<{ error: string; code?: string }> {
  try {
    const payload = (await response.json()) as { error?: string; code?: string };
    return {
      error: payload.error ?? `Request failed with status ${response.status}.`,
      ...(payload.code ? { code: payload.code } : {}),
    };
  } catch {
    return { error: `Request failed with status ${response.status}.` };
  }
}
