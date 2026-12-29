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
        <details open={review.mode === "knowledge" || !!review.after.files?.length || !!review.before?.files?.length}>
          <summary>{zh ? "公开问答、资料和资产变更" : "Public FAQs, materials and assets"}</summary>
          <KnowledgeChanges review={review} zh={zh} />
          {review.before && <KnowledgeReview data={review.before} label={zh ? "目前线上" : "Current"} zh={zh} />}
          <KnowledgeReview data={review.after} label={zh ? "发布后" : "After publication"} zh={zh} />
        </details>
    </>
  );
}

type Knowledge = PublicationReview["after"];
type ReviewedFile = { id: string; allowDownload: boolean; title?: string; originalAvailable?: boolean };

function questionTitle(data: Knowledge, id: string) {
  const question = data.faq.find(item => item?.id === id);
  return typeof question?.title === "string" ? question.title : id;
}

function KnowledgeChanges({ review, zh }: { review: PublicationReview; zh: boolean }) {
  const {before, after} = review;
  if (!before) return null;
  const removed = before.featuredFaqIds?.filter(id => !after.featuredFaqIds?.includes(id)) ?? [];
  const oldSources = Object.keys(before.faqSources ?? {}).filter(id => !Object.hasOwn(after.faqSources ?? {}, id));
  const withdrawn = before.files?.filter(file =>
    file.allowDownload && !after.files?.some(next => next.id === file.id && next.allowDownload)) ?? [];
  return <>
    {removed.length > 0 && <p>{zh ? "移除置顶" : "No longer featured"} · {removed.map(id => questionTitle(before,id)).join(" / ")}</p>}
    {oldSources.length > 0 && <p>{zh ? "移除出处" : "Sources removed"} · {oldSources.map(id => before.faqSources?.[id]).join(" / ")}</p>}
    {withdrawn.length > 0 && <p>{zh ? "停止提供原件下载" : "Download access removed"} · {withdrawn.map((file: ReviewedFile) => file.title || file.id).join(" / ")}</p>}
  </>;
}

function KnowledgeReview({ data, label, zh }: { data: PublicationReview["after"]; label: string; zh: boolean }) {
  const names = zh ? ["常见问答", "公开资料", "知识资产"] : ["FAQs", "Materials", "Assets"];
  return <div><strong>{label}</strong>
    {!!data.featuredFaqIds?.length && <p>{zh ? "置顶" : "Featured"} · {data.featuredFaqIds.map(id => questionTitle(data,id)).join(" / ")}</p>}
    {Object.entries(data.faqSources ?? {}).map(([id, source]) => (
      <p key={id}>{questionTitle(data, id)} · {zh ? "出处" : "Source"} · {source}</p>
    ))}
    {data.files?.map((file: ReviewedFile) => <p key={file.id}>
      {file.title || file.id} · {file.originalAvailable === false
        ? zh ? "原件不可用，不能下载" : "Original unavailable"
        : file.allowDownload
          ? zh ? "仅登录访客可下载" : "Signed-in visitors only"
          : zh ? "下载已关闭，开放需单独授权" : "Downloads off. Grant access separately."}
    </p>)}
    {[data.faq, data.materials, data.knowledgeAssets].map((list, index) => <details key={index}>
      <summary>{names[index]} · {list.length}</summary>
      {list.map((item, n) => <div key={n} style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
        {typeof item === "object" && item ? Object.entries(item).map(([k, v]) =>
          <p key={k}>{k} · {typeof v === "string" ? v : JSON.stringify(v)}</p>) : String(item)}
      </div>)}
    </details>)}
  </div>;
}
