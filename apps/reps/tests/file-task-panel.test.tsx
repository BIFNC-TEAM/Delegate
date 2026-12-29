import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { csvUploadState, type FileTask } from "../app/reps/[slug]/file-task-composer";
import { CsvUploadHint, FileTaskCard } from "../app/reps/[slug]/file-task-panel";

function render(change: Partial<FileTask> = {}, locale: "zh"|"en" = "zh") {
  const task:FileTask = {
    id:"secret-id", createdAt:"2026-12-22T01:00:00Z", fileName:"<untrusted>.csv",
    status:"waiting_user", operation:"weekly", version:3, revision:5, current:true, human:false,
    deadline:"2026-12-22T02:00:00Z", confirmed:{value:"体重"},
    fields: [
      {key:"weekStart",label:"每周从哪一天开始？",options:["周一","周二"]},
      {key:"tail",label:"如何处理尾周？",options:["保留","舍弃"]},
    ], ...change,
  };
  return renderToStaticMarkup(<FileTaskCard task={task} locale={locale} busy={false} submit={async () => "submitted"} />);
}

it("renders the saved answers, remaining fields, deadline, and a combined free text field", () => {
  const html = render();
  expect(html).toContain("&lt;untrusted&gt;.csv");
  expect(html).not.toContain("secret-id");
  expect(html.match(/<select/g)).toHaveLength(2);
  expect(html).toContain("答复截止");
  expect(html).toContain("体重");
  expect(html).toContain("提交答复");
  expect(html).toContain('type="text"');
  expect(html).toMatch(/maxLength="2000"/i);
  const en = render({}, "en");
  expect(en).toContain("Monday");
  expect(en).toContain("Keep");
  expect(en).toContain("Submit answer");
});

it("lets the visitor check the submitted instructions without rendering HTML or implying execution", () => {
  const request = { status:"uploaded" as const, operation:null, requestText:"按 <分组> 求和" };
  expect(render(request)).toContain("按 &lt;分组&gt; 求和");
  expect(render(request)).toContain("尚未执行");
  expect(render(request, "en")).toContain("not executed");
  expect(render({ ...request, current:false })).not.toContain("分组");
});

it("only permits serving the original task on a recovered conversation", () => {
  expect(render({status:"uploaded"})).toContain("求均值");
  expect(render({status:"uploaded", current:false})).not.toContain("求均值");
  expect(render({current:false})).toContain("提交答复");
  expect(render({current:false,status:"version_changed"})).toContain("确认按新版本");
});

it("allows a targeted answer and credit retry during human control, without starting new work", () => {
  const html = render({human:true});
  expect(html).toContain("提交答复");
  expect(html).toContain("取消任务");
  expect(render({human:true,status:"credit_required"})).toContain("继续任务");
  expect(render({human:true,status:"uploaded"})).not.toContain("求均值");
  expect(render({human:true,status:"version_changed"})).not.toContain("确认按新版本");
});

it("explains why a fresh upload cannot start during human control", () => {
  const uploaded = {human:true, status:"uploaded"} as const;
  const html = render(uploaded);
  expect(html).toContain("文件已上传。人工接待期间无法发起新任务。");
  expect(html).not.toMatch(/请选择操作|求均值/);
  expect(html).toContain("取消任务");
  const en = render(uploaded, "en");
  expect(en).toContain("You can’t start a new task during human support.");
  expect(en).not.toContain("Choose an action");
  expect(render({...uploaded, current:false})).toContain("请在当前会话重新上传");
  expect(render({...uploaded, human:false})).toContain("请选择操作");
});

it("requires explicit recovery of legacy pauses after human control ends", () => {
  expect(render({status:"paused",human:true})).not.toContain("继续任务");
  expect(render({status:"paused",human:false})).toContain("继续任务");
});

it("does not offer to publish, download or resume work from a closed state", () => {
  for (const status of ["cancelled","blocked","restarted","unavailable"] as const) {
    expect(render({status})).not.toMatch(/href=|提交答复|继续任务|取消任务/);
  }
  expect(render({status:"unavailable"})).toContain("参数已齐，计算尚未开放");
});

it("shows which publication the restart confirmation is bound to", () => {
  const html = render({status:"version_changed",revision:9});
  expect(html).toContain("发布修订 9");
  expect(html).not.toContain("提交答复");
});

it("makes it clear that historical uploads do not confer access in the new conversation", () => {
  expect(render({status:"uploaded",current:false})).toContain("请在当前会话重新上传");
});

it("requires a reviewed revision for a new computation after the original expired", () => {
  const html = render({status:"expired", publicationChanged:true});
  expect(html).toContain("已过期");
  expect(html).toContain("确认按新版本");
  expect(html).not.toContain("求均值");
});

it("shows upload availability before sending bytes and changes the hint with the file", () => {
  const signed = { tasks: [], upload: "preparation_only" as const, invalid: false };
  const files = [{ size: 114 }];
  const hint = (state: ReturnType<typeof csvUploadState>, locale: "zh" | "en" = "zh") =>
    renderToStaticMarkup(<CsvUploadHint state={state} locale={locale} />);
  expect(hint(csvUploadState(files, false, signed))).toContain("请先登录");
  expect(hint(csvUploadState(files, true, { ...signed, invalid: true }))).toContain("登录状态已变化");
  expect(hint(csvUploadState(files, true, { tasks: [], invalid: false }))).toContain("正在核对");
  expect(hint(csvUploadState(files, true, { ...signed, upload: "disabled" }))).toContain("暂不支持 CSV 计算");
  expect(hint(csvUploadState(files, true, { ...signed, upload: "unavailable" }))).toContain("暂时无法核对");
  expect(hint(csvUploadState([...files, ...files], true, signed))).toContain("单独上传");
  expect(hint(csvUploadState([{ size: 1024 * 1024 + 1 }], true, signed))).toContain("文件过大");
  expect(hint(csvUploadState([{ size: 1024 * 1024 }], true, signed))).toContain("暂不能执行计算");
  expect(hint(csvUploadState(files, true, signed), "en")).toContain("Calculations are not yet available");
  expect(render({status:"blocked"})).not.toMatch(/重新选择|重新上传/);
});
