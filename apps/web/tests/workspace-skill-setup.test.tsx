import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SkillSetupPanel } from "../app/dashboard/workspace-skill-setup";

const item = {
  installId: "core", slug: "founder-core", source: "BUILTIN" as const, displayName: "Founder Core",
  enabled: true, bindingRevision: 1, available: true, origin: "platform", hasBody: false, useOwner: false, revision: 0,
};
const setup = {
  ready: true, published: false, items: [item, {
    ...item, displayName: "Spreadsheet Analysis", installId: "sheet", slug: "spreadsheet-analysis", hasBody: true, useOwner: true,
  }],
  skipped: [{ installId: "other", displayName: "Polish", slug: "polish", origin: "owner" as const, reason: "untrusted" as const }],
};
const render = (data = setup) => renderToStaticMarkup(
  <SkillSetupPanel data={data} zh busy={false} onUpdate={() => {}} />,
);
describe("representative skill choices", () => {
  it("lists skipped defaults even before advanced controls can be used", () => {
    const text = render({ ...setup, ready: false });
    expect(text).toContain("Polish");
    expect(text).toContain("信任");
    expect(text).not.toContain("checkbox");
  });
  it("offers two independent skill switches and a patch only for verified text", () => {
    const text = render();
    expect(text.match(/type="checkbox"/g)).toHaveLength(3);
    expect(text).toContain("无独立正文");
    expect(text.match(/checked=""/g)).toHaveLength(3);
    expect(text).toContain("平台默认");
    expect(render({ ...setup, items: [{ ...item, hasBody: true, enabled: false, useOwner: true }] })).toContain("disabled");
  });
});
