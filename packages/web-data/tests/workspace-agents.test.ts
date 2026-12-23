import { describe, expect, it } from "vitest";
import { checkAgentsMd, generateAgentsMd, updateAgentsForm } from "../src/workspace/agents";

const sample = {
  name: "售后", roleSummary: "处理退款", tone: "亲切",
  languages: ["zh-CN", "en"], handoffMessage: "联系人工？",
};

describe("AGENTS.md structure", () => {
  it.each(["", " [开]", "[开] ", "[开] 注释", "[关]\t", "# 售后"])("rejects invalid first line %j", text => {
    for (const mode of ["strict", "loose"] as const) {
      const result = checkAgentsMd(text, mode, "owner");
      expect(result.ok).toBe(false);
      expect(result.diagnostics).toContainEqual(expect.objectContaining({ line: 1, severity: "error" }));
    }
  });

  it("does not treat examples, setext, links or the preamble as controls", () => {
    const file = [
      "[开]", "## 前言 [关]", "普通话", "===", "```", "# 示例", "```", "> # 引用", "[关]: /toggle",
      "# 售后[关]  ", "## 退款 [开]", "### 到账[关]", "# 物流", "#### 备注 [关]", "    # 普通文字",
    ].join("\r\n");
    const checked = checkAgentsMd(file, "strict", "owner");
    expect(checked.ok).toBe(true);
    expect(checked.modules.map(m => [m.line, m.path, m.active])).toEqual([
      [10, ["售后"], false], [11, ["售后", "退款"], false], [12, ["售后", "退款", "到账"], false], [13, ["物流"], true],
    ]);
    const reopened = checkAgentsMd(file.replace("售后[关]", "售后"), "strict", "owner");
    expect(reopened.modules.map(m => m.active)).toEqual([true, true, false, true]);
    expect(reopened.modules.map(m => m.path)).toEqual(checked.modules.map(m => m.path));
  });

  it("keeps the same loading decisions for malformed controls in both modes", () => {
    const file = "[开]\n# 售后\n## 退款 [关\n## 运费 {继承: Owner [关]\n### 备注 [开]\n## 物流";
    const loose = checkAgentsMd(file, "loose", "owner");
    const strict = checkAgentsMd(file, "strict", "owner");
    expect(loose.ok).toBe(true);
    expect(strict.ok).toBe(false);
    expect(loose.diagnostics.map(d => d.line)).toEqual([3, 4]);
    expect(loose.modules.map(m => m.active)).toEqual([true, true, false, false, true]);
    expect(strict.modules).toEqual(loose.modules);
  });
});

describe("AGENTS.md form", () => {
  it("round trips literal fields, list order and long fences without adding modules", () => {
    const form = { ...sample, tone: "  空格\n# 示例 [开]\n\n````yaml\n名称: 无效\n````\n", roleSummary: "{继承: Owner}" };
    const generated = generateAgentsMd(form);
    expect(generated).toContain("`````yaml");
    const checked = checkAgentsMd(generated, "strict", "representative");
    expect(checked.ok).toBe(true);
    expect(checked.form).toEqual(form);
    expect(checked.modules.map(m => [m.path, m.active])).toEqual([[["基础配置"], true], [["自定义指令"], false]]);
  });

  it("edits only the selected value, retaining comments, spacing, field order, references and other modules", () => {
    const source = [
      "[开]", "# 基础配置", "```yaml", "# 说明", "回复语言: [zh-CN, en]",
      "名称: {继承: Owner}", "职责: |-", "  处理退款", "语气: 原样 # 不删", "转人工用语: 联系人工？",
      "```", "# 售后", "## 运费 [关", "保留", "# 基础配置[关]", "忽略",
    ].join("\r\n");
    const changed = updateAgentsForm(source, { tone: "友好" });
    expect(changed.replace(/^语气: .* # 不删/m, "语气: 原样 # 不删")).toBe(source);
    const checked = checkAgentsMd(changed, "loose", "representative");
    expect(checked.form).toEqual({ ...sample, name: { 继承: "Owner" }, tone: "友好" });
    expect(checked.diagnostics).toContainEqual(expect.objectContaining({ line: 13, severity: "warning" }));
  });

  it.each(["未知: foo", "语气: 重复", "语气: true", "语气: &a x", "语气: *a", "语气: !!str 123", "语气: {继承: 无效}", "语气: !private 内容", "语气: {继承: Owner, id: a}"])("locks invalid forms with %s", line => {
    const text = ["[开]", "# 基础配置", "```yaml", "名称: 售后", "职责: 处理退款", "回复语言: [en]", "转人工用语: 联系人工", line === "语气: 重复" ? "语气: 原文" : "", line, "```"].join("\n");
    expect(checkAgentsMd(text, "strict", "representative").ok).toBe(false);
    expect(checkAgentsMd(text, "loose", "representative")).toMatchObject({ ok: true, form: null });
    expect(() => updateAgentsForm(text, { tone: "覆盖" })).toThrow();
  });

  it("retains an unambiguous closed block, but never edits multiple enabled blocks", () => {
    const source = generateAgentsMd(sample).replace("# 基础配置", "# 基础配置 [关]");
    const updated = updateAgentsForm(source, { languages: { 继承: "最近上级" } });
    expect(checkAgentsMd(updated, "strict", "representative").form?.languages).toEqual({ 继承: "最近上级" });
    const duplicate = generateAgentsMd(sample) + "\n# 基础配置\n手写";
    expect(checkAgentsMd(duplicate, "loose", "representative").form).toBeNull();
    expect(() => updateAgentsForm(duplicate, { tone: "覆盖" })).toThrow();
  });
});

describe("hand-edited structured base", () => {
  it("recognizes short fences inside a literal value protected by a longer outer fence", () => {
    const text = [
      "[开]", "# 基础配置", "````yaml", "名称: 售后", "职责: |- # 已核对", "  ```", "  # 示例", "  ```",
      "语气: 友好", "回复语言:", "  - zh-CN", "  - en", "转人工用语: 联系人工", "````", "# 末尾", "内容",
    ].join("\n");
    const before = checkAgentsMd(text, "strict", "representative");
    expect(before.form?.roleSummary).toBe("```\n# 示例\n```");
    const updated = updateAgentsForm(text, { roleSummary: "核对订单", languages: ["fr", "ja"], tone: "内容\n`````\n# 例" });
    expect(updated).toContain("# 已核对");
    expect(updated).toContain("``````yaml");
    expect(checkAgentsMd(updated, "strict", "representative")).toMatchObject({
      ok: true, form: { roleSummary: "核对订单", languages: ["fr", "ja"], tone: "内容\n`````\n# 例" },
    });
    expect(updated.endsWith("# 末尾\n内容")).toBe(true);
  });

  it("disallows merge keys and duplicate inheritance expressions without evaluating them", () => {
    for (const extra of ["<<: {语气: 覆盖}", "语气: {继承: Owner, 继承: 最近上级}", "!bad 语气: 文字", "语气: &a 明确\n职责: *a"]) {
      const source = ["[开]", "# 基础配置", "```yaml", extra, "```"].join("\n");
      expect(checkAgentsMd(source, "strict", "owner").ok).toBe(false);
    }
  });
  it("keeps an existing long fence intact when editing unrelated fields", () => {
    const text = generateAgentsMd({ ...sample, tone: "代码 ```` 例" });
    expect(updateAgentsForm(text, sample)).toContain("`````yaml");
  });
  it("handles literal Unicode line separators and block-scalar values without losing whitespace", () => {
    const custom = { ...sample, roleSummary: "  前\u2028中\u2029后\r\n  第三行\n" };
    expect(checkAgentsMd(generateAgentsMd(custom), "strict", "representative").form).toEqual(custom);
  });
});
