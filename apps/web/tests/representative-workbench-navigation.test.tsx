import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { RepresentativePricing } from "../app/dashboard/representative-pricing";
import { RepresentativeWorkbench } from "../app/dashboard/representative-workbench";

const url = vi.hoisted(() => new URLSearchParams());
vi.mock("next/navigation", () => ({ useSearchParams: () => url }));

function menu(activeSlug: string, workbenchChannels: boolean) {
  const html = renderToStaticMarkup(
    <RepresentativeWorkbench accountLabel="Owner" activeSlug={activeSlug} count={Number(Boolean(activeSlug))}
      workbenchChannels={workbenchChannels} representativeBaseUrl="https://synthetic.invalid"
      representativeName="Advisor" locale="en">Workspace</RepresentativeWorkbench>,
  );
  return [...html.matchAll(/href="(\/dashboard\?[^"]*)"/g)]
    .map(([, href]) => new URL(href!.replaceAll("&amp;", "&"), "http://localhost").searchParams);
}

describe("C018 workbench management links", () => {
  it.each(["representatives", "inbox"])("preserves a single representative and language from %s", view => {
    url.set("view", view);
    const links = menu("381756", true);
    expect(links.every(p => p.get("rep") === "381756" && p.get("lang") === "en")).toBe(true);
    for (const id of ["knowledge", "skills", "wallet", "inbox"]) {
      expect(links.some(p => p.get("view") === id), id).toBe(true);
    }
    for (const id of ["publication", "memory"]) {
      expect(links.some(p => p.get("view") === "representatives" && p.get("repSection") === "setup" &&
        p.get("setupSection") === id), id).toBe(true);
    }
  });

  it("retains legacy channel links and never invents an inbox for an empty workspace", () => {
    expect(menu("legacy", false).some(p => p.get("view") === "channels")).toBe(true);
    expect(menu("", false).some(p => p.get("view") === "inbox" || p.has("setupSection"))).toBe(false);
  });
});


it("keeps the hidden billing tab out of the workbench DOM", () => {
  expect(renderToStaticMarkup(<RepresentativePricing visible={false} slug="1234567" locale="zh"
    draftDirty={false} onPending={vi.fn()} onSaved={vi.fn()} onBack={vi.fn()} />)).toBe("");
});
