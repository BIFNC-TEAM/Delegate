import { prisma } from "../src/prisma";

export function workspaceFileFixture(target: URL) {
  return process.env.DELEGATE_WORKSPACE_PG_TEST === "1" &&
    ["--files", "--legacy-files"].includes(process.env.DELEGATE_FILE_PIN_TEST ?? "") &&
    target.protocol === "postgresql:" && target.hostname === "127.0.0.1" && target.pathname === "/workspace_test" &&
    !!target.port && !target.search;
}

// This is a development fixture only. Never edit a real representative.
export async function prepareFileRepresentative() {
  const target = new URL(process.env.DATABASE_URL!);
  if (!workspaceFileFixture(target) && (target.host !== "127.0.0.1:25413" || !["/c013test", "/c013http"].includes(target.pathname)))
    throw Error("disposable database required");
  const rep = await prisma.representative.findUniqueOrThrow({
    where: { slug: "lin-founder-rep" },
    include: { activeVersion: true, capabilityProfiles: { where: { isDefault: true, isManaged: false } } },
  });
  const compute = {
    enabled: true,
    baseImage: rep.computeBaseImage,
    defaultPolicyMode: "allow",
    maxSessionMinutes: 15,
    autoApproveTokenLimit: 5000,
    artifactRetentionDays: 14,
    networkMode: "no_network",
    networkAllowlist: [],
    filesystemMode: "workspace_only",
    capabilityModes: {
      read: "allow",
      write: "allow",
      exec: "allow",
      mcp: "deny",
      browser: "deny",
      process: "deny",
    },
  };
  const profileId = rep.capabilityProfiles[0]!.id;
  await prisma.capabilityPolicyRule.createMany({
    data: (["READ", "EXEC", "WRITE"] as const).map((capability) => ({
      profileId,
      capability,
      decision: "ALLOW",
      id: profileId + "_" + capability.toLowerCase() + "_owner_mode",
      priority: 120,
      requiresHumanApproval: false,
    })),
    skipDuplicates: true,
  });
  const active = await prisma.representativeVersion.upsert({
    where: { id: "c013-test-version" },
    update: {},
    create: {
      id: "c013-test-version",
      representativeId: rep.id,
      versionNumber: 2,
      snapshot: { ...(rep.activeVersion!.snapshot as object), compute,
        ...(workspaceFileFixture(target) && process.env.DELEGATE_FILE_PIN_TEST === "--files" ? { skills: [] } : {}) },
    },
  });
  await prisma.representative.update({
    where: { id: rep.id },
    data: {
      activeVersionId: active.id,
      computeEnabled: true,
      computeDefaultPolicyMode: "ALLOW",
      computeAutoApproveTokenLimit: 5000,
      accessMode: "FREE",
    },
  });
}
