import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { defaultKnowledgeSettings } from "@delegate/domain/representative-knowledge-settings";
import {
  captureUnsavedSetup,
  resolveDraftKnowledgeSettings,
  shouldPatchKnowledgeBindings,
  saveRepresentativeSetupRequests,
  withDraftChannels,
} from "../app/dashboard/representative-setup-save";

describe("publication draft notices", () => {
  const original = { publicMode: true, groupActivation: "reply_or_mention" } as const;
  const edited = { ...original, publicMode: false };

  it("clears the warning after reverting a switch on a draft without settings", () => {
    const changed = withDraftChannels(undefined, original, ["a"], edited);
    expect(changed?.channels).toEqual(edited);
    expect(withDraftChannels(changed, original, ["a"], original)).toBeUndefined();
  });

  it("keeps other unsaved settings when a channel edit is undone", () => {
    const settings = defaultKnowledgeSettings(["a"]);
    settings.files[0]!.allowDownload = true;
    const changed = withDraftChannels(settings, original, ["a"], edited);
    expect(withDraftChannels(changed, original, ["a"], original)).toEqual(settings);
  });

  it("checks both fields against saved channel settings before clearing the warning", () => {
    const knowledgeSettings = { ...defaultKnowledgeSettings(), channels: edited };
    const saved = { ...original, knowledgeSettings };
    const next = { ...edited, groupActivation: "always" } as const;
    const changed = withDraftChannels(knowledgeSettings, saved, [], next);
    expect(changed?.channels).toEqual(next);
    expect(withDraftChannels(changed, saved, [], edited)).toEqual(knowledgeSettings);
  });
});

describe("representative setup save requests", () => {
  it("removes empty language entries only on submit", async () => {
    const setup = { languages: [" en ", "", "zh", "  "] };
    await saveRepresentativeSetupRequests({ representativeSlug: "rep", setup, bindingChanged: false,
      knowledgeAssetIds: [], fetchImpl: async (_url, options) => {
        expect(JSON.parse(String(options?.body)).languages).toEqual(["en", "zh"]);
        return Response.json({});
      } });
    expect(setup.languages).toHaveLength(4);
  });

  it("waits for the setup CAS before persisting knowledge bindings", async () => {
    const calls: string[] = [];
    let releaseSetup!: () => void;
    const setupGate = new Promise<void>((resolve) => {
      releaseSetup = resolve;
    });
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/setup")) await setupGate;
      return new Response("{}", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const pending = saveRepresentativeSetupRequests({
      representativeSlug: "sktone",
      setup: { name: "SKTone" },
      knowledgeAssetIds: ["knowledge-1"],
      bindingChanged: true,
      fetchImpl,
    });

    await Promise.resolve();
    expect(calls).toEqual(["/api/dashboard/representatives/sktone/setup"]);

    releaseSetup();
    const result = await pending;
    expect(calls).toEqual([
      "/api/dashboard/representatives/sktone/setup",
      "/api/dashboard/representatives/sktone/knowledge-assets",
    ]);
    expect(result.setupResponse.ok).toBe(true);
    expect(result.bindingResponse?.ok).toBe(true);
    expect(result.bindingError).toBeNull();
  });

  it("does not overwrite asset selections when a saved revision has since changed", async () => {
    const calls: string[] = [];
    const result = await saveRepresentativeSetupRequests({
      representativeSlug: "sktone", setup: {}, knowledgeAssetIds: ["old"], bindingChanged: true,
      fetchImpl: async input => {
        calls.push(String(input));
        return new Response("{}", { headers: { "X-Setup-Replayed-Revision": "8" } });
      },
    });
    expect(calls).toEqual(["/api/dashboard/representatives/sktone/setup"]);
    expect(result.bindingResponse).toBeNull();
  });

  it("does not persist knowledge bindings when the setup CAS conflicts", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response(
        JSON.stringify({ code: "KNOWLEDGE_PACK_CONFLICT" }),
        {
          status: 409,
          headers: { "Content-Type": "application/json" },
        },
      );
    }) as typeof fetch;

    const result = await saveRepresentativeSetupRequests({
      representativeSlug: "sktone",
      setup: { name: "SKTone" },
      knowledgeAssetIds: ["knowledge-1"],
      bindingChanged: true,
      fetchImpl,
    });

    expect(calls).toEqual(["/api/dashboard/representatives/sktone/setup"]);
    expect(result.setupResponse.status).toBe(409);
    expect(result.bindingResponse).toBeNull();
    expect(result.bindingError).toBeNull();
  });

  it("preserves a successful setup response when the binding request rejects", async () => {
    const bindingFailure = new Error("network unavailable");
    let callCount = 0;
    const fetchImpl = (async () => {
      callCount += 1;
      if (callCount === 1) {
        return new Response(JSON.stringify({ knowledgePackRevision: 8 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw bindingFailure;
    }) as typeof fetch;

    const result = await saveRepresentativeSetupRequests({
      representativeSlug: "sktone",
      setup: { knowledgePackRevision: 7 },
      knowledgeAssetIds: ["knowledge-1"],
      bindingChanged: true,
      fetchImpl,
    });

    expect(result.setupResponse.ok).toBe(true);
    expect(await result.setupResponse.json()).toEqual({ knowledgePackRevision: 8 });
    expect(result.bindingResponse).toBeNull();
    expect(result.bindingError).toBe(bindingFailure);
  });

  it.each([
    {loading:true, readError:null},
    {loading:false, readError:"Failed to load"},
    {loading:false, readError:""},
  ])("never resubmits the comparison selection while the new binding baseline is unavailable ($loading, $readError)", async state => {
    const calls: string[] = [];
    const selected = ["withdrawn-in-another-window"];
    await saveRepresentativeSetupRequests({
      representativeSlug: "support", setup: { name: "Revised introduction", knowledgePackRevision: 3 },
      knowledgeAssetIds: selected,
      bindingChanged: shouldPatchKnowledgeBindings({ ...state, selected, saved: [] }),
      fetchImpl: async url => { calls.push(String(url)); return Response.json({}); },
    });
    expect(calls).toEqual(["/api/dashboard/representatives/support/setup"]);
  });

  it.each([
    { loading: true, readError: null },
    { loading: false, readError: "Failed to load" },
    { loading: false, readError: "" },
  ])("never initializes an empty onboarding draft from unverified links ($loading, $readError)", state => {
    const draft = { id: "onboarding-support" };
    expect(resolveDraftKnowledgeSettings(draft, [], state)).toBeNull();
    const knowledgeSettings = defaultKnowledgeSettings(["known"]);
    expect(resolveDraftKnowledgeSettings({ ...draft, knowledgeSettings }, [], state)).toBe(knowledgeSettings);
    expect(resolveDraftKnowledgeSettings({ id: "legacy" }, [], state)).toBeUndefined();
  });

  it("uses the reloaded links when first editing or saving an onboarding draft", () => {
    const ready = { loading: false, readError: null };
    const draft = { id: "onboarding-support" };
    expect(resolveDraftKnowledgeSettings(draft, ["retained"], ready)?.files)
      .toEqual(defaultKnowledgeSettings(["retained"]).files);
    expect(resolveDraftKnowledgeSettings(draft, [], ready)?.files).toEqual([]);
  });

  it("only patches a new selection after a successful retry", () => {
    const ready = { loading:false, readError:null, saved:["retained"] };
    expect(shouldPatchKnowledgeBindings({...ready, selected:["retained"]})).toBe(false);
    expect(shouldPatchKnowledgeBindings({...ready, selected:["retained","chosen-after-refresh"]})).toBe(true);
    expect(shouldPatchKnowledgeBindings({...ready, selected:[]})).toBe(true);
  });

  it("retains the old local file selection only for comparison after a competing save", () => {
    const local = {slug:"support", name:"Local name"};
    const selected = ["file-b"];
    const comparison = captureUnsavedSetup(local, selected);
    selected.splice(0, 1, "file-a");
    expect(comparison).toEqual({draft:local, knowledgeAssetIds:["file-b"]});
    expect(local).not.toHaveProperty("knowledgeAssetIds");
  });

  it("keeps unsaved input separate from the latest server draft after a 409", () => {
    const source = readFileSync(
      new URL(
        "../app/dashboard/dashboard-representative-setup.tsx",
        import.meta.url,
      ),
      "utf8",
    );

    expect(source).toContain("response.status === 409");
    expect(source).toContain('failure.code === "KNOWLEDGE_PACK_CONFLICT"');
    const conflict = source.slice(source.indexOf("async function refreshSetupAfterConflict"), source.indexOf("async function refreshRepresentativeKnowledgeAssets"));
    expect(conflict).toContain("setConflict(latest)");
    expect(conflict).not.toContain("setDraft(");
    expect(source.match(/setUnsaved\(captureUnsavedSetup\(draft, knowledgeAssetIds\)\)/g)).toHaveLength(2);
    expect(source).toContain("await reloadKnowledgeAssets()");
    expect(source).toContain("void reloadKnowledgeAssets()");
    const reset = source.slice(source.indexOf("const reloadKnowledgeAssets ="), source.indexOf("return refreshRepresentativeKnowledgeAssets("));
    expect(reset).toContain("setKnowledgeAssetIds([])");
    expect(reset).toContain("setSavedKnowledgeAssetIds([])");
    expect(source).toContain("shouldPatchKnowledgeBindings({");
    expect(source).toContain("重新读取关联资料");
    expect(source).not.toContain("defaultKnowledgeSettings(knowledgeAssetIds)");
    expect(source).toContain('if (activeSection === "knowledge" && knowledgeSettings === null) return false;');
    expect(source).toContain('disabled={basicSaving || avatarBusy || (activeSection === "knowledge" && knowledgeSettings === null)}');
    expect(source).toContain('const settings = activeSection === "knowledge" ? knowledgeSettings : draft.knowledgeSettings;');
    expect(source).toContain("settings={knowledgeSettings}");
    expect(source).toContain("waitingForLinks={knowledgeSettings === null}");
    // Tone uses the workspace revision. Only public intros can bypass incomplete
    // knowledge settings on the remaining profile/knowledge mutation path.
    const toneGuard = source.indexOf('if (change.kind === "tone") throw');
    expect(toneGuard).toBeGreaterThan(0);
    expect(source.indexOf('if (knowledgeSettings === null && change.kind !== "intro")')).toBeGreaterThan(toneGuard);
    expect(source).not.toContain("next.tone = saved.tone");
    expect(source).toContain("setupComparison(unsaved.draft, unsaved.knowledgeAssetIds)");
    expect(source).toContain("operationId: pendingSetup.current.id");
    expect(source).toContain("setDraft(cloneSnapshot(nextSnapshot))");
    expect(source).toContain("setError(t.setupConflictMessage)");
  });

  it("adopts the committed setup revision before reporting a binding failure", () => {
    const source = readFileSync(
      new URL(
        "../app/dashboard/dashboard-representative-setup.tsx",
        import.meta.url,
      ),
      "utf8",
    );

    const adoptRevision = source.indexOf("setSnapshot(nextSnapshot)");
    const transportFailure = source.indexOf("if (bindingError)");
    const bindingFailure = source.indexOf("if (bindingResponse && !bindingResponse.ok)");

    expect(adoptRevision).toBeGreaterThan(-1);
    expect(transportFailure).toBeGreaterThan(-1);
    expect(bindingFailure).toBeGreaterThan(-1);
    expect(adoptRevision).toBeLessThan(transportFailure);
    expect(adoptRevision).toBeLessThan(bindingFailure);
  });
});
