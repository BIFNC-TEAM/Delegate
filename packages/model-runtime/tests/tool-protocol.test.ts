import { describe, expect, it } from "vitest";
import { containsToolProtocol, containsToolProtocolPrefix, safePublicReply, TOOL_PROTOCOL_FAILURE_TEXT } from "../src/tool-protocol";

describe("public tool protocol boundary", () => {
  it.each([
    "<｜｜DSML｜｜ calls>", "结论\n</||DSML|| invoke>", "＜｜ＤＳＭＬ｜ parameter", "<||DS",
    "&lt;||DSML|| calls>", "<tool_call>{", "<function_calls>", "<|tool▁calls▁begin|>",
    '{"tool_calls":[{"type":"function"}]}', '{"candidateId":"00000000-1111-2222-3333-444444444444"}',
    '{"arguments":{"query":"private"},"name":"retrieve_authorized_knowledge"}',
    'read_authorized_knowledge({"candidateId":"abc', '{"candidateId":"abc', '{"name":"read_skill_resource","arguments":',
    '{"name":"retrieve_recent_cited_knowledge","arguments":{"query":"#1"}}',
    '{"name":"search_current_web","arguments":{"query":"private"}}', 'execute_in_sandbox({"code":"print(42)"})',
    '{"arguments":{"query":"private"}', '{"arguments":{},"name":"future_tool"}', 'mcp__workspace__lookup({',
  ])("withholds a serialized or truncated frame %s", text => {
    expect(containsToolProtocol(text)).toBe(true);
    expect(safePublicReply(text)).toBe(TOOL_PROTOCOL_FAILURE_TEXT);
  });

  it.each(["<｜｜DSML｜｜ calls>", "<|tool▁calls▁begin|>", '<invoke name="lookup">', '{"candidateId":"fixture-private-id"}', '{"tool_calls":[{}]}',
    '{"arguments":{"query":"private"},"name":"retrieve_authorized_knowledge"}', 'read_authorized_knowledge({"candidateId":"abc',
    'execute_in_sandbox({"code":"print(42)"})', 'mcp__workspace__lookup({',
  ])("holds each prefix of a split marker %s", marker => {
    for (let i = 1; i <= marker.length; i++) expect(containsToolProtocolPrefix("已有正文" + marker.slice(0, i))).toBe(true);
  });

  it.each([
    "DSML 是一种结构化文本格式。工具调用一般包含名称和参数。", "The function accepts a parameter named candidateId.",
    "模型可通过 search_current_web 搜索，execute_in_sandbox 是另一种工具。", '{"parameters":{"size":42}}',
    '字段示例：{"parameters":{"limit":5}}。', 'The field is {"arguments":["}"]}.',
    "在 SDK 中使用 tool_calls，空数组表示未调用工具。", "写成 `<parameter>` 解释 XML 参数。",
    "我建议先看《红气球》。", "5 < 10，Markdown 表格写作 | A | B |。",
  ])("keeps technical discussion and normal prose %s", text => {
    expect(safePublicReply(text)).toBe(text);
  });
});
