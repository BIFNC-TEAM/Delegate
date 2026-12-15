import { describe, expect, it } from "vitest";
import { isRequestConfirmationText, requestTextConfirmation, routeRequestTextConfirmation } from "../app/reps/[slug]/request-text-confirmation";
import type { Preparation } from "@delegate/web-ui/service-request-controls";
const draft: Preparation = { id: "draft-current", revision: 7, status: "draft", mode: "initial", parentId: null, expiresAt: "2099-01-01T00:00:00Z", payload: { items: [] } };
describe("typed request confirmation", () => {
  it.each([
    "确认", "  确认发送  ", "确认并发送申请", "confirm", "Confirm and send", " \tConfirm and send request\n",
    "确认。", "确 认", "确　认。", "CONFIRM", "confirm and send request", "Confirm and send  request",
    "Confirm and send request.", "  CONFIRM AND SEND  REQUEST.  ", "Confirm and send request 。",
  ])("binds %s to the displayed current revision", text => {
    expect(requestTextConfirmation([draft], null, text, false)).toEqual({ operation: "confirm", id: "draft-current", revision: 7, text: text.trim() });
  });
  it.each([
    "确认不发送", "先不要确认", "确认一下价格", "我确认明天有空",
    "确认？", "确认...", "Ｃｏｎｆｉｒｍ", "Confirm and send!", "Confirm and send request?",
    "Con firm", "confirmandsendrequest", "Confirm and\nsend request", "Confirm and send request tomorrow.",
  ])("keeps unlisted text out of publication: %s", text => {
    expect(isRequestConfirmationText(text)).toBe(false);
    expect(requestTextConfirmation([draft], null, text, false)).toBeNull();
  });
  it("requires an explicit selection when there are multiple possible drafts", () => {
    const rows = [draft, { ...draft, id: "another" }];
    expect(requestTextConfirmation(rows, null, "确认", false)).toHaveProperty("error");
    expect(requestTextConfirmation(rows, "preparation:another", "确认", false)).toMatchObject({ id: "another", revision: 7 });
  });
  it("cannot publish unsaved edits or canceled, publishing or failed drafts", () => {
    expect(requestTextConfirmation([draft], null, "确认", true)).toHaveProperty("error");
    for (const p of [{ ...draft, status: "canceled" }, { ...draft, status: "published" }, { ...draft, confirmationPending: true }, { ...draft, publicationState: "failed" as const }]) {
      expect(requestTextConfirmation([p], null, "确认", false)).toHaveProperty("error");
    }
  });
});

it("does not replace a displayed clarification or stale selection with an unrelated unique draft", () => {
  const question = { ...draft, id: "current-question", status: "clarifying" };
  expect(requestTextConfirmation([question, draft], "preparation:current-question", "确认", false)).toHaveProperty("error");
  expect(requestTextConfirmation([question, draft], null, "确认", false, "preparation:current-question")).toHaveProperty("error");
  expect(requestTextConfirmation([draft], "preparation:deleted", "确认", false)).toHaveProperty("error");
  expect(requestTextConfirmation([draft], "preparation:deleted", "确认", false, "preparation:draft-current")).toHaveProperty("error");
  expect(requestTextConfirmation([draft], null, "确认", false, "request:owner-question")).toHaveProperty("error");
});
it("ignores a legacy expiry timestamp but still checks the current business state", () => {
  expect(requestTextConfirmation([{ ...draft, expiresAt: "2000-01-01T00:00:00Z" }], "preparation:draft-current", "确认", false)).toMatchObject({ id: draft.id, revision: draft.revision });
});

const chatState = { preparations: [] as Preparation[], selectedKey: null, displayedKey: null,
  text: "确认", editing: false, busy: false, ready: true, hasAttachments: false };
describe("confirmation applicability before publishing", () => {
  it.each([{ preparations: [] }, { preparations: [{ ...draft, status: "published" }] }, { preparations: [{ ...draft, status: "canceled" }] }])("routes no active target to ordinary chat despite terminal history", ({ preparations }) => {
    expect(routeRequestTextConfirmation({ ...chatState, preparations })).toEqual({ type: "chat" });
  });
  it("keeps attachments on an ordinary confirmation message", () => {
    expect(routeRequestTextConfirmation({ ...chatState, hasAttachments: true })).toEqual({ type: "chat" });
  });
  it("confirms exactly the displayed saved draft", () => {
    expect(routeRequestTextConfirmation({ ...chatState, preparations: [draft], displayedKey: "preparation:draft-current" }))
      .toEqual({ type: "confirm", operation: { operation: "confirm", id: draft.id, revision: 7, text: "确认" } });
  });
  it("routes a variation of the English button phrase to the bound draft", () => {
    const state = { ...chatState, preparations: [draft], displayedKey: "preparation:draft-current", locale: "en" as const };
    const text = "CONFIRM and send  request.";
    expect(routeRequestTextConfirmation({ ...state, text: `  ${text}\t` })).toEqual({
      type: "confirm", operation: { operation: "confirm", id: draft.id, revision: 7, text },
    });
    expect(routeRequestTextConfirmation({ ...state, text: "Confirm and send request?" })).toEqual({ type: "chat" });
    expect(routeRequestTextConfirmation({ ...chatState, text, locale: "en" })).toEqual({ type: "chat" });
    expect(routeRequestTextConfirmation({ ...state, text, hasAttachments: true })).toHaveProperty("type", "blocked");
  });
  it.each([
    { ready: false }, { busy: true }, { editing: true }, { selectedKey: "preparation:deleted" },
    { displayedKey: "request:owner-question" }, { preparations: [draft], hasAttachments: true },
    { preparations: [draft, { ...draft, id: "other" }] },
    { preparations: [{ ...draft, status: "clarifying" }] },
    { preparations: [{ ...draft, confirmationPending: true }] },
    { preparations: [{ ...draft, publicationState: "failed" as const }] },
    { preparations: [{ ...draft, status: "published" }], selectedKey: "preparation:draft-current" },
    { preparations: [draft], selectedKey: "preparation:deleted", displayedKey: "preparation:draft-current" },
  ])("retains a blocked confirmation instead of falling through", override => {
    expect(routeRequestTextConfirmation({ ...chatState, ...override })).toHaveProperty("type", "blocked");
  });
  it("does not block ordinary conversation because request state is unavailable", () => {
    expect(routeRequestTextConfirmation({ ...chatState, text: "确认一下价格", ready: false })).toEqual({ type: "chat" });
  });
});
