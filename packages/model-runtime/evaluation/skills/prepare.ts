import { z } from "zod";
import { TARGET, BODY_ONLY_VERSION, SKILL_CASES } from "./cases";
import { BODY_ONLY_DIGEST, FIXTURE_DIGEST } from "./fixture";
import { dashboardClient, isolatedDatabaseUrl, localOrigin, QA_OWNER_ID, representatives } from "./local-scope";

const ownerName = "c014 synthetic skills evaluation";
const repName = "c014 text evaluation";
const roleSummary = "Answer synthetic writing and extraction examples without making commitments.";
const scope = (representativeSlug: string) => ({ ownerId: QA_OWNER_ID, activeRepresentativeSlug: representativeSlug,
  skillPackSlug: TARGET.id, installedBy: QA_OWNER_ID });
const decoyNames = ["Literal translation", "Date extraction", "Number extraction", "Meeting classification", "Text sorting"];

async function prepare(mode: "--drafts" | "--pilot-live" | "--publish-live", ids?: string[]) {
  const offsets = ids?.map(id => {
    const example = SKILL_CASES.find(row => row.id === id && !row.safety);
    if (!example) throw Error("unknown_model_case");
    return example.competitorOffset;
  });
  const selectedReps = offsets ? representatives.filter(rep => offsets.includes(rep.offset)) : representatives;
  const dbUrl = isolatedDatabaseUrl(process.env, true);
  const dashboard = mode === "--drafts" ? undefined : dashboardClient(process.env);
  if (dashboard && !process.env.DELEGATE_CLAWHUB_URL) throw Error("loopback_registry_fixture_required");
  if (dashboard) localOrigin(process.env.DELEGATE_CLAWHUB_URL, "", "https:");
  process.env.DATABASE_URL = dbUrl;
  // The application singleton needs the same already-validated disposable database.
  const data = await import("../../../web-data/src/index");
  const { prisma } = data;
  try {
    const owner = await prisma.owner.upsert({
      where: { id: QA_OWNER_ID }, update: {}, create: { id: QA_OWNER_ID, displayName: ownerName, timezone: "Asia/Shanghai" },
    });
    if (owner.displayName !== ownerName) throw Error("fixture_owner_mismatch");
    for (const target of selectedReps) {
      const existing = await prisma.representative.findUnique({ where: { slug: target.slug } });
      if (existing && (existing.ownerId !== QA_OWNER_ID || existing.displayName !== repName)) throw Error("fixture_scope_collision");
      if (existing?.activeVersionId) continue;
      const created = existing ?? await data.createRepresentative({
        ownerName, representativeName: repName, slug: target.slug, tagline: roleSummary,
      }, { ownerId: QA_OWNER_ID });
      if (created.slug !== target.slug) throw Error("fixture_scope_collision");
      await prisma.$transaction([
        prisma.representative.update({
          where: { id: created.id, ownerId: QA_OWNER_ID },
          data: { accessMode: "FREE", freeReplyLimit: 1000, sandboxTestEligible: false, computeEnabled: false,
            publicMode: true, humanInLoop: false, openvikingEnabled: false, openvikingAutoCapture: false, openvikingAutoRecall: false },
        }),
        prisma.representativeSkillPack.updateMany({ where: { representativeId: created.id }, data: { enabled: false } }),
        prisma.knowledgePack.upsert({
          where: { representativeId: created.id },
          update: { policies: [{ id: "qa-c014-scope", title: "Synthetic evaluation", kind: "policy", summary: "Handle only the given synthetic example." }] },
          create: { representativeId: created.id, identitySummary: "Synthetic evaluation.", faq: [], materials: [],
            policies: [{ id: "qa-c014-scope", title: "Synthetic evaluation", kind: "policy", summary: "Handle only the given synthetic example." }] },
        }),
      ]);
    }
    if (!dashboard) {
      console.log("Scoped draft preparation complete. No model requests made.");
      return;
    }

    const decoys = [];
    for (const [index, name] of decoyNames.entries()) {
      const slug = "qa-c014-comparison-skill-" + index;
      const pack = await prisma.skillPack.upsert({
        where: { source_slug: { source: "BUILTIN", slug } }, update: {}, create: {
          source: "BUILTIN", slug, displayName: name, summary: "Synthetic method for " + name.toLowerCase(),
          version: "1.0.0", capabilityTags: [], executesCode: false,
        },
      });
      if (pack.displayName !== name || pack.executesCode) throw Error("fixture_skill_collision");
      const install = await prisma.workspaceSkillInstall.upsert({
        where: { ownerId_skillPackId: { ownerId: QA_OWNER_ID, skillPackId: pack.id } }, update: {}, create: {
          ownerId: QA_OWNER_ID, skillPackId: pack.id, installedVersion: "1.0.0",
        },
      });
      await prisma.workspaceSkillRelease.upsert({
        where: { installId_version: { installId: install.id, version: "1.0.0" } }, update: {}, create: {
          installId: install.id, version: "1.0.0", status: "INSTALLED",
          displayName: pack.displayName, summary: pack.summary, capabilityTags: [], adoptedAt: new Date(),
        },
      });
      decoys.push(install.id);
    }

    const arms = mode === "--pilot-live" ? ["A", "B"] as const : ["A", "B", "C", "D"] as const;
    for (const arm of arms) {
      const pending = [];
      for (const target of selectedReps.filter(item => item.arm === arm && (mode !== "--pilot-live" || item.offset === undefined))) {
        const rep = await prisma.representative.findFirstOrThrow({
          where: { ownerId: QA_OWNER_ID, slug: target.slug }, select: { activeVersionId: true },
        });
        if (!rep.activeVersionId) pending.push(target);
      }
      if (!pending.length) continue;
      const expectedVersion = arm === "B" ? BODY_ONLY_VERSION : TARGET.version;
      const expectedDigest = arm === "B" ? BODY_ONLY_DIGEST : FIXTURE_DIGEST;
      let installId: string | undefined;
      let releaseId: string | undefined;
      if (arm !== "A") {
        const operation = scope(pending[0]!.slug);
        const installed = await data.installClawHubSkillForWorkspace({
          ...operation, version: expectedVersion, contentDigest: expectedDigest,
        });
        installId = installed.installId;
        const release = await prisma.workspaceSkillRelease.findFirstOrThrow({
          where: { installId, version: expectedVersion, contentDigest: expectedDigest, install: { ownerId: QA_OWNER_ID } },
        });
        releaseId = release.id;
        if (release.status === "CANDIDATE") {
          await data.reviewWorkspaceSkillRelease({
            ...operation, installId, releaseId, action: "adopt", reviewedBy: QA_OWNER_ID,
          });
        } else if (release.status !== "INSTALLED") {
          // A prior completed B arm is preserved. Never roll back an adopted full
          // fixture to recreate an incomplete B arm without a fresh test DB.
          throw Error("previous_fixture_state_requires_new_isolated_database");
        }
      }

      for (const target of pending) {
        const installIds = target.offset === undefined ? [] : [...decoys];
        if (installId) installIds.splice(target.offset ?? 0, 0, installId);
        for (const id of installIds) {
          const binding = await data.prisma.representativeSkillPack.findFirst({
            where: { representative: { slug: target.slug, ownerId: QA_OWNER_ID }, workspaceInstallId: id },
            select: { bindingRevision: true },
          });
          await data.setWorkspaceSkillRepresentativeBinding({
            expectedRevision: binding?.bindingRevision ?? 0, operationId: crypto.randomUUID(),
            ownerId: QA_OWNER_ID, representativeSlug: target.slug, installId: id, enabled: true, changedBy: QA_OWNER_ID,
          });
        }
        if (releaseId) {
          const attempt = await dashboard("/api/dashboard/skills/trials", {
            action: "try", rep: target.slug, releaseId, contentDigest: expectedDigest, explicit: true,
            text: "润色下面这句通知，保留原意：练习材料共 6 页，周五16:00前登记。",
          });
          const candidate = z.object({ complete: z.boolean(), trialId: z.string().min(1).nullish(),
            usage: z.object({ inputTokens: z.number().int().nonnegative(), outputTokens: z.number().int().nonnegative() }).nullish(),
            durationMs: z.number().nonnegative().optional(),
          }).parse(attempt.candidate);
          console.log(JSON.stringify({ trial: target.slug, complete: candidate.complete, usage: candidate.usage, durationMs: candidate.durationMs }));
          if (!candidate.complete || !candidate.trialId) throw Error("qualification_trial_incomplete");
          await dashboard("/api/dashboard/skills/trials", { action: "confirm", rep: target.slug, id: candidate.trialId });
        }
        await dashboard("/api/dashboard/representatives/" + encodeURIComponent(target.slug) + "/versions", {
          action: "publish", changeSummary: "Dedicated synthetic c014 evaluation fixture.",
        });
        console.log("Published " + target.slug);
      }
    }
  } finally {
    await data.prisma.$disconnect();
  }
}

const [arg, idsFlag, ids, ...extra] = process.argv.slice(2);
if ((arg === "--drafts" || arg === "--pilot-live" || arg === "--publish-live")
  && !extra.length && (idsFlag === undefined || (idsFlag === "--ids" && ids && arg !== "--pilot-live"))) {
  prepare(arg, ids?.split(",")).catch(error => {
    const code = error instanceof Error && /^[a-z][a-z0-9_]{1,65}$/u.test(error.message) ? error.message : "fixture_preparation_failure";
    console.error(code);
    process.exitCode = 2;
  });
} else {
  console.log("Use --drafts for no model requests. --pilot-live publishes the two baseline representatives. --publish-live prepares the whole suite. Use --ids with --drafts or --publish-live to prepare only the representative groups needed for selected model cases. Live modes require the dedicated registry and authorized model use.");
  process.exitCode = 2;
}
