import type { previewRepresentativeVersion } from "@delegate/web-data";

export type PublicationReview = Awaited<ReturnType<typeof previewRepresentativeVersion>>;

export function PublicationDetails({ review, zh, isPending, onOwnerChange }: {
  review: PublicationReview;
  zh: boolean;
  isPending: boolean;
  onOwnerChange: (latest: boolean) => void;
}) {
  const fileStates = zh
    ? { unselected: "未选用", off: "已选用，文件关闭", on: "已启用", empty: "已启用，内容为空" }
    : { unselected: "Not selected", off: "Selected, file off", on: "On", empty: "On, empty" };
  return (
    <>
        {review.access && <p>{zh ? "发布后" : "After publication"} · Web {review.access.publicMode ? zh ? "公开" : "public" : zh ? "关闭" : "private"}
          {" · "}{zh ? "计算" : "Compute"} {review.access.compute ? zh ? "启用" : "enabled" : zh ? "关闭" : "disabled"}</p>}
        <p>{zh ? "同一设置优先采用代表的要求，同层中已选技能的补充优先。" :
          "Representative instructions take priority. Within a level, selected skill additions take priority."}</p>
        <p>Owner · {fileStates[review.files.owner]}　{zh ? "本代表" : "Representative"} · {fileStates[review.files.representative]}</p>
        {(review.newerOwner || review.latestOwner) && <p>
          {review.latestOwner ? zh ? "本次采用最新 Owner 文件。" : "Using the latest Owner file."
            : zh ? "本次沿用已确认的 Owner 文件。另有新版。" : "Using the confirmed Owner file. A newer draft is available."}
          <button type="button" className="button-secondary" disabled={isPending}
            onClick={() => onOwnerChange(!review.latestOwner)}>
            {review.latestOwner ? zh ? "改回已确认版" : "Review confirmed file"
              : zh ? "改用最新文件并重新预览" : "Review with latest file"}
          </button>
        </p>}
        <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{review.text || (zh ? "没有生效的指令正文" : "No active instruction text")}</pre>
        {review.skills.map(skill => <div key={skill.slug}><strong>{skill.slug} · {skill.version}</strong>
          {skill.selection && <p>{zh ? "技能补充" : "Skill additions"} · {(["owner", "representative"] as const).map(scope => {
            const name = scope === "owner" ? "Owner" : zh ? "本代表" : "Representative";
            const state = !skill.selection?.[scope] ? "unselected" : skill.additions.some(a => a.scope === scope) ? "on" : "empty";
            return name + " " + fileStates[state];
          }).join(" · ")}</p>}
          {skill.comparison && <>
            <p>{zh ? "上次采用" : "Previously adopted"} · v{skill.comparison.number} · {skill.comparison.version}</p>
            {skill.comparison.layers.map(layer => <p key={layer.scope} style={{ whiteSpace: "pre-wrap" }}>
              {layer.scope === "owner" ? "Owner" : zh ? "本代表" : "Representative"} · {layer.text}</p>)}
            <p>{zh ? "本次发布" : "This release"} · {skill.version}</p>
            {!skill.additions.length && <p>{zh ? "无补充正文" : "No additions"}</p>}
          </>}
          {skill.additions.map(layer => <p key={layer.scope} style={{ whiteSpace: "pre-wrap" }}>
            {layer.scope === "owner" ? "Owner" : zh ? "本代表" : "Representative"} · {layer.text}</p>)}</div>)}
        {review.skipped.map((item, i) => <p key={i}>{zh ? "未加入" : "Skipped"} · {item.displayName} · {item.reason}</p>)}
        <details open={review.mode === "knowledge"}>
          <summary>{zh ? "公开问答、资料和资产变更" : "Public FAQs, materials and assets"}</summary>
          {review.before && <KnowledgeReview data={review.before} label={zh ? "目前线上" : "Current"} zh={zh} />}
          <KnowledgeReview data={review.after} label={zh ? "发布后" : "After publication"} zh={zh} />
        </details>
    </>
  );
}

function KnowledgeReview({ data, label, zh }: { data: PublicationReview["after"]; label: string; zh: boolean }) {
  const names = zh ? ["常见问答", "公开资料", "知识资产"] : ["FAQs", "Materials", "Assets"];
  return <div><strong>{label}</strong>
    {[data.faq, data.materials, data.knowledgeAssets].map((list, index) => <details key={index}>
      <summary>{names[index]} · {list.length}</summary>
      {list.map((item, n) => <div key={n} style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
        {typeof item === "object" && item ? Object.entries(item).map(([k, v]) =>
          <p key={k}>{k} · {typeof v === "string" ? v : JSON.stringify(v)}</p>) : String(item)}
      </div>)}
    </details>)}
  </div>;
}
