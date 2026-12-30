import { beforeEach, describe, expect, it, vi } from "vitest";

const service = vi.hoisted(() => ({
  assignConversationOperator: vi.fn(),
  returnConversationToAi: vi.fn(),
  setConversationResolution: vi.fn(),
  completeInboxHandoff: vi.fn(),
  markConversationRead: vi.fn(),
}));
vi.mock("@delegate/web-data", () => ({
  ...service,
  InboxActionError: class extends Error {
    readonly status = 409;
  },
}));
vi.mock("../app/api/dashboard/auth", () => ({
  requireDashboardInboxAccess: async () => ({ ownerId: "operator" }),
  dashboardAuthErrorResponse: () => null,
}));

import { InboxActionError } from "@delegate/web-data";
import { PATCH } from "../app/api/dashboard/representatives/[slug]/conversations/[conversationId]/route";

function patch(action: string, handoffId?: unknown) {
  return PATCH(new Request("https://dashboard.test/conversations/c", {
    method: "PATCH",
    body: JSON.stringify({ action, handoffId }),
  }), { params: Promise.resolve({ slug: "1234567", conversationId: "c" }) });
}

beforeEach(() => vi.resetAllMocks());

describe.each([
  ["assign", service.assignConversationOperator],
  ["return_to_ai", service.returnConversationToAi],
  ["resolve", service.setConversationResolution],
  ["reopen", service.setConversationResolution],
] as const)("C018 %s handoff binding", (action, handler) => {
  it("passes the viewed request through and reports stale actions without retrying", async () => {
    handler.mockRejectedValueOnce(new InboxActionError("请核对最新申请。"));
    const response = await patch(action, "old-application");
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "请核对最新申请。" });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({
      operatorId: "operator", representativeSlug: "1234567", conversationId: "c",
      expectedHandoffId: "old-application",
      ...(["resolve", "reopen"].includes(action) ? { resolved: action === "resolve" } : {}),
    }));
  });

  it("records a missing receipt explicitly for legacy and non-handoff conversations", async () => {
    handler.mockResolvedValueOnce({ ok: true });
    expect((await patch(action)).status).toBe(200);
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ expectedHandoffId: null }));
  });

  it("rejects malformed receipts before calling the service", async () => {
    for (const value of [null, 123, false, {}, [], "", "  ", "id with spaces", "id\u0000", "x".repeat(192)]) {
      expect((await patch(action, value)).status).toBe(400);
    }
    expect(handler).not.toHaveBeenCalled();
  });
});

it("C018 keeps the completed inbox task distinct from the currently active request", async () => {
  expect((await patch("complete_handoff", "completed-task")).status).toBe(200);
  expect(service.completeInboxHandoff).toHaveBeenCalledWith("1234567", "c", "completed-task", "operator");
  expect((await patch("complete_handoff")).status).toBe(400);
});

it("C018 still marks a conversation read independently of handoff state", async () => {
  service.markConversationRead.mockResolvedValueOnce({ readAt: null });
  expect((await patch("mark_read")).status).toBe(200);
  expect(service.markConversationRead).toHaveBeenCalledWith({
    operatorId: "operator", representativeSlug: "1234567", conversationId: "c",
  });
});
