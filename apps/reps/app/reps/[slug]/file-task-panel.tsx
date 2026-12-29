"use client";

import { useState } from "react";
import { csvUploadState, resolveVisibleFileTask, type FileTask, type FileOperation } from "./file-task-composer";
import type { useFileTasks } from "./use-file-tasks";
import "./file-task-panel.css";

type Controller = ReturnType<typeof useFileTasks>;
type Locale = "zh" | "en";
const status = {
  uploaded:["已上传，请选择操作","Uploaded. Choose an action."],
  waiting_user:["请补充信息","Waiting for your answer"],
  queued:["已排队","Queued"],
  processing:["正在核对文件和权限","Checking file and permissions"],
  unavailable:["参数已齐，计算尚未开放","Details complete. Calculation is not yet available."],
  expired:["已过期，请重新发起","Expired. Start a new task."],
  restarted:["已按新版本重新发起","Restarted on the new version"],
  cancelled:["已取消","Cancelled"],
  paused:["已暂停，人工接待结束后可手动继续","Paused. Resume after human assistance ends."],
  version_changed:["代表已换版。确认后将使用原文件重新发起。","The representative changed. Confirm to start over with this file."],
  credit_required:["服务额度不足，补足后可继续","More service credits are needed to continue."],
  blocked:["当前无法继续此文件任务。","This file task is currently unavailable."],
} as const;
const actions = {
  mean:["求均值","Average"], weekly:["每周均值报告","Weekly averages"],
  count:["记录数","Count rows"], edges:["首尾值","First and last"],
} as const;
const messages: Record<string, readonly [string,string]> = {
  compute_disabled:["此对外代理暂不支持 CSV 计算。","CSV calculations are not available for this representative."],
  preparation_only:["可上传 CSV 并设置参数，暂不能执行计算。","You can upload a CSV and set options. Calculations are not yet available."],
  unsupported_csv_operation:["该操作需要的列在文件中不可用，请核对日期列或数值列。","This operation needs compatible date or numeric columns."],
  session_changed:["登录状态已变化，请刷新页面。","Sign-in changed. Reload this page."],
  sign_in:["请先登录再上传 CSV。","Sign in before uploading a CSV."],
  checking:["正在核对 CSV 上传条件…","Checking CSV availability…"],
  single:["请单独上传一份不超过 1 MB 的 CSV。","Upload one CSV at a time, up to 1 MB."],
  invalid_request:["请检查文件名、文字长度或所选操作。","Check the file name, message length or action."],
  too_large:["文件过大，请上传不超过 1 MB 的 CSV。","Choose a CSV up to 1 MB."],
  choose:["请在对应文件下作答。如要发送申请，请先收起文件任务，再点申请的确认按钮。","Answer on the matching file. To send a service request, close this panel and use the request’s confirmation button."],
  select:["请上传 CSV 或在下方选择本次会话的文件。","Upload a CSV or choose one from this conversation."],
  recover:["请找回其他会话的任务，查看最新状态。","Recover tasks from other conversations to check their status."],
  retry:["暂时无法确认操作结果，请先刷新任务再重试。","Could not confirm the result. Refresh tasks before retrying."],
  unavailable:["暂时无法核对文件任务，请刷新后再提交。","Could not check file tasks. Refresh and try again."],
  conflict:["任务已变化，请核对最新状态。","The task changed. Check its latest status."],
  invalid_answer:["请核对选项和文字，补充缺失或相互冲突的内容。","Check your choices and text for missing or conflicting answers."],
  invalid_csv:["无法解析文件，请检查 UTF-8 编码、表头和数据格式。","Check that the CSV uses UTF-8, unique headers and consistent rows."],
  rate_limited:["操作频繁，请稍后重试。","Too many requests. Try again shortly."],
  expired:status.expired, credit_required:status.credit_required, blocked:status.blocked, not_found:status.blocked,
};

const labels: Record<string,readonly [string,string]> = {
  date:["日期列","Date column"], value:["数值列","Value column"], order:["排序","Row order"],
  weekStart:["周起始日","Week starts on"], tail:["不足一周的尾组","Partial final week"],
};
const translations: Record<string,string> = {
  周一:"Monday", 周二:"Tuesday", 周三:"Wednesday", 周四:"Thursday", 周五:"Friday", 周六:"Saturday", 周日:"Sunday",
  保留:"Keep", 舍弃:"Exclude", 原始行序:"Original order",
};
function display(key:string, value:string, locale:Locale) {
  return locale === "en" && (key === "weekStart" || key === "tail" || (key === "order" && value === "原始行序"))
    ? translations[value] ?? value : value;
}

export function CsvUploadHint({ locale, state }: { locale: Locale; state: ReturnType<typeof csvUploadState> }) {
  return <p id="csv-upload-hint" role="status" className="sr-muted">
    {(messages[state] ?? messages.unavailable!)[locale === "zh" ? 0 : 1]}
  </p>;
}

export function FileTaskPanel({files, locale}: {files:Controller; locale:Locale}) {
  const {tasks = [], busy, notice} = files;
  const task = resolveVisibleFileTask(tasks, files.selected);
  const zh = locale === "zh";
  const i = zh ? 0 : 1;
  return <section className="representative-request-prompt file-task-panel" aria-label={zh ? "文件任务" : "File tasks"} id="file-tasks">
    <header className="representative-request-prompt-header">
      <strong>{zh ? "文件任务" : "File tasks"}</strong>
      <button type="button" onClick={files.toggle}>{zh ? "收起" : "Close"}</button>
    </header>
    {files.invalid ? <p role="alert">{messages.session_changed![i]}</p> : <>
      <div className="sr-actions">
        <button type="button" onClick={() => void files.refresh()} disabled={busy}>{zh ? "刷新" : "Refresh"}</button>
        <button type="button" onClick={files.recover} disabled={busy}>{zh ? "找回其他会话的任务" : "Recover tasks from other conversations"}</button>
      </div>
      {notice && <p id="file-task-notice" role="alert" className="representative-request-error">{(messages[notice] ?? messages.retry!)[i]}</p>}
      {!files.tasks && !notice && <p role="status">{messages.unavailable![i]}</p>}
      {files.tasks && !task && !notice && !files.csvPending && <p role="status">
        {messages[csvUploadState([], true, files)]![i]}
      </p>}
      {task && <>
        {tasks.length > 1 && <label className="representative-request-target">
          {zh ? "选择任务" : "Choose a task"}
          <select disabled={busy} value={task.id} onChange={e=>files.select(e.target.value)}>
            {tasks.map((item,index) => <option key={item.id} value={item.id}>
              {index+1}. {item.fileName} · {item.operation && actions[item.operation][i]} {status[item.status][i]} · {new Date(item.createdAt).toLocaleString(locale)}
            </option>)}
          </select>
        </label>}
        <FileTaskCard key={`${task.id}:${task.version}:${task.status}`} task={task} locale={locale} busy={busy} submit={files.submit} />
      </>}
    </>}
  </section>;
}

export function FileTaskCard({task, locale, busy, submit}: {
  task: FileTask; locale:Locale; busy:boolean; submit:Controller["submit"];
}) {
  const zh = locale === "zh";
  const i = zh ? 0 : 1;
  const [choices,setChoices] = useState<Record<string,string>>({});
  const [text,setText] = useState("");
  // A background refresh must not silently retarget an open confirmation.
  const [reviewedRevision, setReviewedRevision] = useState(task.revision);
  const taskId = task.id;
  const needsReview = task.status === "version_changed" ||
    (task.current && task.publicationChanged && ["expired","unavailable"].includes(task.status));
  const canCancel = ["uploaded","waiting_user","queued","processing","paused","version_changed","credit_required"].includes(task.status);
  let statusMessage: string = status[task.status][i];
  if (task.status === "uploaded") {
    if (!task.current) {
      statusMessage = zh ? "仅限原会话使用。发起新任务请在当前会话重新上传。" : "For a new task, upload this file again in your current conversation.";
    } else if (task.human) {
      statusMessage = zh ? "文件已上传。人工接待期间无法发起新任务。" : "File uploaded. You can’t start a new task during human support.";
    }
  }
  return <article>
    <p><strong>{task.fileName}</strong>{task.operation && <> · {actions[task.operation][i]}</>}</p>
    <p role="status">{statusMessage}</p>
    {task.current && task.requestText && <details className="file-task-instructions">
      <summary>{task.status === "uploaded"
        ? (zh ? "查看上传时的要求（尚未执行）" : "View request (not executed)")
        : (zh ? "查看任务要求" : "View request")}</summary>
      <p>{task.requestText}</p>
    </details>}
    {needsReview && <p>
      {task.status !== "version_changed" && status.version_changed[i]}
      {zh ? `发布修订 ${task.revision}` : `Publication revision ${task.revision}`}
      {reviewedRevision !== task.revision && (zh ? " · 代表已再次更新，请重新查看并确认。" : " · Updated again. Review before confirming.")}
    </p>}
    {task.deadline && ["waiting_user","paused","version_changed","credit_required"].includes(task.status) &&
      <p className="sr-muted">{task.status === "waiting_user" ? (zh ? "答复截止 " : "Reply by ") : (zh ? "有效期至 " : "Valid until ")}<time dateTime={task.deadline}>{new Date(task.deadline).toLocaleString(locale)}</time></p>}
    {Object.keys(task.confirmed).length > 0 && <p>{zh ? "已确认 " : "Confirmed "}
      {Object.entries(task.confirmed).map(([key,value]) => (labels[key]?.[i] ?? key)+" · "+display(key,value,locale)).join(" / ")}
    </p>}
    {task.status === "expired" && task.fields.length > 0 && <p>
      {zh ? "原问题 " : "Previous question "}{task.fields.map(field => zh ? field.label : labels[field.key]?.[i] ?? field.label).join(" / ")}
    </p>}
    {task.status === "waiting_user" && <form onSubmit={event=>{
      event.preventDefault();
      void submit({action:"answer",taskId,version:task.version,choices,text:text.trim()});
    }}>
      <div className="file-task-fields">
        {task.fields.map(field => <label key={field.key}>
          {zh ? field.label : labels[field.key]?.[i] ?? field.label}
          <select disabled={busy} value={choices[field.key] ?? ""} onChange={event=>{
            const next = {...choices};
            if (event.target.value) next[field.key] = event.target.value;
            else delete next[field.key];
            setChoices(next);
          }}>
            <option value="">{zh ? "请选择" : "Choose"}</option>
            {field.options.map(option=><option key={option} value={option}>{display(field.key,option,locale)}</option>)}
          </select>
        </label>)}
      </div>
      <label>{zh ? "也可以直接回答或补充细节" : "Answer in words or add details"}
        <input type="text" autoComplete="off" disabled={busy} maxLength={2000} value={text} onChange={e=>setText(e.target.value)} />
      </label>
      <div className="sr-actions">
        <button className="sr-primary" type="submit" disabled={busy || (!text.trim() && !Object.keys(choices).length)}>
          {zh ? "提交答复" : "Submit answer"}
        </button>
      </div>
    </form>}
    <div className="sr-actions">
      {!task.human && ["uploaded","expired","unavailable"].includes(task.status) && task.current && !needsReview && (Object.keys(actions) as FileOperation[]).map(operation=>
        <button key={operation} type="button" disabled={busy} onClick={()=>void submit({action:"start",taskId,operation})}>
          {actions[operation][i]}
        </button>)}
      {!task.human && needsReview && (reviewedRevision === task.revision ?
        <button type="button" disabled={busy} onClick={()=>void submit({action:"restart",taskId,revision:reviewedRevision})}>
          {zh ? "确认按新版本重新使用此文件" : "Confirm restart with this file"}
        </button> :
        <button type="button" disabled={busy} onClick={()=>setReviewedRevision(task.revision)}>
          {zh ? "查看最新版本" : "Review the latest version"}
        </button>)}
      {(task.status === "credit_required" || (!task.human && task.status === "paused")) &&
        <button type="button" disabled={busy} onClick={()=>void submit({action:"resume",taskId})}>{zh ? "继续任务" : "Resume task"}</button>}
      {canCancel && <button type="button" disabled={busy} onClick={()=>void submit({action:"cancel",taskId})}>
        {zh ? "取消任务" : "Cancel task"}
      </button>}
    </div>
  </article>;
}
