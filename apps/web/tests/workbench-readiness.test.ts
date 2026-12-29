import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { publicationReadiness } from "../app/dashboard/publication-readiness";

describe("full release after a skills-only change", () => {
  const empty = [{id:"knowledge", complete:false},{id:"channel",complete:false},{id:"skills",complete:true}];
  it("allows an empty workbench to preview, leaving actual changes to server verification", () => {
    expect(publicationReadiness("onboarding-new",empty)).toMatchObject({ready:true,required:1,completed:1});
    const source = readFileSync(new URL("../app/dashboard/representative-publication.tsx",import.meta.url),"utf8");
    expect(source).not.toContain("ops?.publishedDraftRevision === p.saved.knowledgePackRevision");
    expect(source).toContain('submitPublication("preview")');
  });
  it("does not exempt classic representatives or an invalid skill", () => {
    expect(publicationReadiness("classic",empty).ready).toBe(false);
    expect(publicationReadiness("onboarding-new",empty.map(row=>({...row,complete:false}))).ready).toBe(false);
  });
});
