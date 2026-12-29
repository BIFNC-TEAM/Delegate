import { describe, expect, it } from "vitest";
import { inboxTimeline } from "../app/dashboard/workbench-inbox-timeline";

type Message = Parameters<typeof inboxTimeline>[0][number];
type Task = Parameters<typeof inboxTimeline>[1][number];
const time = (n: number) => new Date(n * 1000).toISOString();
const message = (id: string, n: number, event?: "request" | "reply"): Message => ({
  id, senderType: event ? "system" : "audience", text: "test", status:"sent",
  createdAt: time(n), citations: [], attachments: [],
  ...(event ? {serviceRequest: {version: 1, type: event, requestId: "a"}} : {}),
});
const task = (id: string, n: number): Task => ({
  id, kind: "approval", createdAt: time(n), status:"pending", contactName:"Test", priority:0,
  conversationId:"c", reason:"appointment", summary:"Meeting",
});
const ids = (rows: ReturnType<typeof inboxTimeline>) =>
  rows.map(row => row.kind === "message" ? row.message.id : row.task.id);

describe("inbox task timeline", () => {
  it("replaces only the corresponding request event, not the reply or nearby messages", () => {
    const thread = [message("before",1),message("event",2,"request"),message("after",3),message("reply",4,"reply")];
    const item = task("service:a",1);
    expect(ids(inboxTimeline(thread,[item],[]))).toEqual(["before","service:a","after","reply"]);
    const done = inboxTimeline(thread,[],[item]);
    expect(done[1]).toMatchObject({kind:"handled",hasReply:true});
    expect(ids(done)).toEqual(["before","service:a","after","reply"]);
  });
  it("leaves the follow-up question at its own timestamp without repeating its body", () => {
    const followup = message("question", 5, "request");
    followup.serviceRequest = {version: 1, type:"request", requestId:"b", parentId:"a"};
    const rows = inboxTimeline([message("event", 2, "request"), followup], [], [task("service:a", 2)]);
    expect(ids(rows)).toEqual(["service:a","question"]);
    expect(rows[0]).toMatchObject({kind:"handled",hasReply:true});
  });
  it("preserves the evidence and keeps multiple tasks with their source", () => {
    const thread = [message("evidence",1),message("later",2)];
    const tasks = ["one","two"].map(id=>({...task(id,3),sourceMessageId:"evidence"}));
    expect(ids(inboxTimeline(thread,tasks,[]))).toEqual(["evidence","one","two","later"]);
  });
  it("uses time for missing anchors and matches a fetched page without duplicating the card", () => {
    const newest = message("recent",4);
    const tasks = [task("service:a",1),{...task("b",3),kind:"handoff" as const}];
    expect(ids(inboxTimeline([newest],tasks,[]))).toEqual(["service:a","b","recent"]);
    expect(ids(inboxTimeline([message("event",2,"request"),newest],tasks,[]))).toEqual(["service:a","b","recent"]);
  });
});
