"use client";
import { isAgentBehaviorSupportedByV2, type AgentBehavior } from "@delegate/domain";
import { AgentBehaviorFields } from "./agent-behavior-fields";
import { workbenchAnswerHint } from "./publication-readiness";
import { WorkbenchPanelHeading } from "./representative-workbench";
import {AccountEdit} from "./workbench-profile";
import { RepresentativeAvatarEditor } from "./representative-avatar-editor";

export type BasicFields = {
  name: string;
  tagline: string;
  tone: string;
  agentBehavior?: AgentBehavior;
  avatarUrl?: string | null;
  languages: string[];
  ownerName: string;
  knowledgePack: { identitySummary: string };
};
export function RepresentativeBasicFields({
  draft,
  savedAgentBehavior,
  onChange,
  onAvatarBusy,
  toneField,
}: {
  toneField?: React.ReactNode;
  draft: BasicFields;
  savedAgentBehavior?: AgentBehavior | undefined;
  onChange: (
    patch: Partial<Omit<BasicFields, "knowledgePack">> & {
      identitySummary?: string;
    },
  ) => void;
  onAvatarBusy: (busy: boolean) => void;
}) {
  // Keep the controls mounted after a selection until the draft is saved.
  const needsRepair = !isAgentBehaviorSupportedByV2(savedAgentBehavior) || !isAgentBehaviorSupportedByV2(draft.agentBehavior);
  return (
    <div className="d-grid2">
      <section className="d-panel">
        <header className="d-panel-head">
          <WorkbenchPanelHeading
            icon="user"
            title="创建者信息"
            description="让对外代理了解它代表的人。"
          />
        </header>
        <div className="d-panel-body">
          <div className="d-profile-field">
            <span className="d-label">创建者昵称</span>
            <div>
              <AccountEdit fallback={draft.ownerName}/>
            </div>
          </div>
          <label className="d-field">
            <span className="d-label">创建者身份简介</span>
            <textarea
              rows={7}
              id="owner-config-identity"
              maxLength={1200}
              value={draft.knowledgePack.identitySummary}
              onChange={(e) => onChange({ identitySummary: e.target.value })}
              required
            />
            <span className="d-help">介绍你的身份背景与工作方向。</span>
          </label>
        </div>
      </section>
      <section className="d-panel">
        <header className="d-panel-head">
          <WorkbenchPanelHeading
            icon="bot"
            title="对外代理信息"
            description="向访客说明它能提供什么帮助。"
          />
        </header>
        <div className="d-panel-body">
          <RepresentativeAvatarEditor
            value={draft.avatarUrl || ""}
            name={draft.name}
            onChange={(avatarUrl) => onChange({ avatarUrl })}
            onBusyChange={onAvatarBusy}
          />
          <label className="d-field">
            <span className="d-label">对外代理名称</span>
            <input
              required
              id="owner-config-name"
              maxLength={60}
              value={draft.name}
              onChange={(e) => onChange({ name: e.target.value })}
            />
          </label>
          <label className="d-field">
            <span className="d-label">对外代理简介</span>
            <textarea
              required
              maxLength={500}
              rows={3}
              id="owner-config-intro"
              value={draft.tagline}
              onChange={(e) => onChange({ tagline: e.target.value })}
            />
          </label>
          {toneField ?? <label className="d-field">
            <span className="d-label">对外代理表达风格</span>
            <textarea
              required
              rows={2}
              maxLength={600}
              id="owner-config-tone"
              value={draft.tone}
              onChange={(e) => onChange({ tone: e.target.value })}
            />
          </label>}
          <label className="d-field">
            <span className="d-label">支持语言</span>
            <select
              id="owner-config-languages"
              value={draft.languages.join(",")}
              onChange={(e) =>
                onChange({ languages: e.target.value.split(",") })
              }
            >
              <option value="zh,en">中文、英文</option>
              <option value="zh">中文</option>
              <option value="en">英文</option>
            </select>
          </label>
          {needsRepair && <>
            <p className="d-help" role="status">{workbenchAnswerHint}</p>
            <AgentBehaviorFields value={draft.agentBehavior} locale="zh" onChange={agentBehavior => onChange({ agentBehavior })} />
          </>}
        </div>
      </section>
    </div>
  );
}
