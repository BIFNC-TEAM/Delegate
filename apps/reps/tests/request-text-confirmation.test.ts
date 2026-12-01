import { describe, expect, it } from "vitest";
import { isRequestConfirmationText, requestTextConfirmation } from "../app/reps/[slug]/request-text-confirmation";
import type { Preparation } from "@delegate/web-ui/service-request-controls";
const draft: Preparation = { id: "draft-current", revision: 7, status: "draft", mode: "initial", parentId: null, expiresAt: "2099-01-01T00:00:00Z", payload: { items: [] } };
describe("typed request confirmation", () => {
  it.each(["确认", "确认。", "确认发送", "确认并发送申请", "confirm"])("binds %s to the displayed current revision", text => {
    expect(requestTextConfirmation([draft], null, text, false)).toEqual({ operation: "confirm", id: "draft-current", revision: 7, text });
  });
  it.each(["确认不发送", "先不要确认", "确认一下价格", "我确认明天有空"])("keeps ordinary or negative messages out of publication: %s", text => {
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
