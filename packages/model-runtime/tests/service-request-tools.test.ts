import { describe, expect, it, vi } from "vitest";
import { createServiceRequestTools } from "../src/v2/service-request-tools";
import { generateServiceRequestOptions } from "../src/service-request-options";
describe("service request tools", () => {
  it("requires a concrete item and rule even when preparing a clarification", () => {
    const tool = createServiceRequestTools({ query: vi.fn(), submit: vi.fn(), prepare: vi.fn() })
      .find(t => t.name === "prepare_service_requests")!;
    expect(tool.description).toContain("Omit unstated details");
    expect(tool.description).toContain("explicitly left them undecided");
    expect(tool.parameters).toMatchObject({
      additionalProperties: false, required: ["overflow", "items"],
      properties: {
        question: { minLength: 1, maxLength: 2000 }, choices: { maxItems: 10 },
        items: { minItems: 1, maxItems: 100, items: {
          additionalProperties: false, required: ["itemId", "content", "summary", "ruleIds"],
          properties: { content: { pattern: "\\S" }, ruleIds: { minItems: 1, maxItems: 50 }, options: { maxItems: 10 } },
        } },
      },
    });
  });
  it("exposes business operations without SQL, owner identity or owner approval", () => {
    const tools = createServiceRequestTools({ query: vi.fn(), submit: vi.fn() });
    const schema = JSON.stringify(tools.map(tool => tool.parameters));
    expect(schema).not.toMatch(/sql|ownerId|audienceIdentityId|accepted|rejected/);
    expect(tools.map(tool => tool.name)).toEqual(["query_service_requests", "submit_service_requests"]);
    expect(tools.find(tool => tool.name === "query_service_requests")!.effect).toBe("read");
  });
  it("passes host receipts and does not convert rejected submissions into success", async () => {
    const submit = vi.fn().mockResolvedValue({ results: [{ status: "failed", code: "forbidden" }] });
    const tool = createServiceRequestTools({ query: vi.fn(), submit }).find(tool => tool.name === "submit_service_requests")!;
    const result = await tool.execute("call", { overflow: true, items: [] }, new AbortController().signal, {} as never);
    expect(JSON.parse(result.text!)).toEqual({ results: [{ status: "failed", code: "forbidden" }] });
    expect(submit).toHaveBeenCalledWith({ overflow: true, items: [] });
  });
  it("preserves Other fallback for invalid owner questions without a provider call", async () => {
    expect(await generateServiceRequestOptions(" ")).toEqual([{ id: "other", label: "其他" }]);
  });
});

it.each([false, true])("leaves publication to the host when structured preparation is available (handoff: %s)", supportsHandoff => {
  const tools = createServiceRequestTools({ query: vi.fn(), submit: vi.fn(), prepare: vi.fn(), ...(supportsHandoff ? { handoff: vi.fn() } : {}) });
  expect(tools.map(t => t.name)).toEqual([
    "query_service_requests", "prepare_service_requests", ...(supportsHandoff ? ["request_service_handoff"] : []),
  ]);
});
