import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const representativeRoutesRoot = new URL(
  "../app/api/dashboard/representatives/[slug]",
  import.meta.url,
);
const workspaceSkillsRoutesRoot = new URL(
  "../app/api/dashboard/skills",
  import.meta.url,
);
const workspaceAuditRoute = new URL(
  "../app/api/dashboard/audit/route.ts",
  import.meta.url,
);
const representativeSetupRoute = new URL(
  "../app/api/dashboard/representatives/[slug]/setup/route.ts",
  import.meta.url,
);
const legacyRepresentativeSkillsRoutesRoot = new URL(
  "../app/api/dashboard/representatives/[slug]/skill-packs",
  import.meta.url,
);
const approvalDecisionRoute = new URL(
  "../app/api/dashboard/representatives/[slug]/compute/approvals/[approvalId]/route.ts",
  import.meta.url,
);
const dashboardApiAuth = new URL(
  "../app/api/dashboard/auth.ts",
  import.meta.url,
);
const representativeVersionMutationRoutes = [
  new URL(
    "../app/api/dashboard/representatives/[slug]/versions/route.ts",
    import.meta.url,
  ),
  new URL(
    "../app/api/dashboard/representatives/[slug]/versions/[versionId]/activate/route.ts",
    import.meta.url,
  ),
];
const computePolicyMutationRoutes = [
  new URL(
    "../app/api/dashboard/representatives/[slug]/compute/governance/route.ts",
    import.meta.url,
  ),
  new URL(
    "../app/api/dashboard/representatives/[slug]/compute/policy-overlays/route.ts",
    import.meta.url,
  ),
];

const serviceRequestOwnerRoutes = new Map([
  [fileURLToPath(new URL("../app/api/dashboard/representatives/[slug]/service-requests/route.ts", import.meta.url)),
    "getServiceRequestOwnerActor(slug, session.ownerId)"],
  [fileURLToPath(new URL("../app/api/dashboard/representatives/[slug]/request-workflow/route.ts", import.meta.url)),
    "getServiceRequestOwnerActor(slug, ownerId)"],
]);

describe("dashboard representative API auth coverage", () => {
  it("requires the appropriate owner access contract on every slug-scoped route", () => {
    const routeFiles = collectRouteFiles(fileURLToPath(representativeRoutesRoot));

    expect(routeFiles.length).toBeGreaterThan(20);
    for (const routeFile of routeFiles) {
      const source = readFileSync(routeFile, "utf8");
      const serviceRequestActorCall = serviceRequestOwnerRoutes.get(routeFile);
      if (routeFile.startsWith(join(fileURLToPath(representativeRoutesRoot), "conversations") + sep)) {
        expect(source, routeFile).toContain("await requireDashboardInboxAccess(slug)");
      } else if (serviceRequestActorCall) {
        // Service requests retain their original owner even after representative transfer.
        // Other slug-scoped resources still follow the representative's current owner.
        expect(source, routeFile).toContain("requireDashboardApiOwnerSession()");
        expect(source, routeFile).toContain("if (!session?.ownerId)");
        expect(source, routeFile).toContain(serviceRequestActorCall);
        if (serviceRequestActorCall.includes("slug, ownerId")) {
          expect(source, routeFile).toContain("const ownerId = session.ownerId;");
        }
      } else {
        expect(source, routeFile).toMatch(
          /authorizeDashboardRepresentativeAccess|requireDashboardRepresentative(?:Billing)?Access/,
        );
      }
    }
  });

  it("checks representative access inside the inbox guard", () => {
    const auth = readFileSync(new URL("../app/api/dashboard/auth.ts", import.meta.url), "utf8");
    expect(auth).toMatch(/function requireDashboardInboxAccess\(slug: string\)\s*\{\s*const session = await requireDashboardRepresentativeAccess\(slug\)/);
  });

  it("requires representative access except on the Owner’s independent default list", () => {
    const routeFiles = collectRouteFiles(fileURLToPath(workspaceSkillsRoutesRoot));

    const defaults = fileURLToPath(new URL("defaults/route.ts", new URL("./skills/", dashboardApiAuth)));
    expect(routeFiles).toContain(defaults);
    expect(routeFiles).toHaveLength(8);
    for (const routeFile of routeFiles) {
      const source = readFileSync(routeFile, "utf8");
      expect(source, routeFile).toContain(routeFile === defaults
        ? "requireDashboardApiOwnerSession()" : "requireDashboardRepresentativeAccess");
    }
  });

  it("applies domain-specific mutation permissions to skills, policies, and approvals", () => {
    for (const routeFile of collectRouteFiles(fileURLToPath(workspaceSkillsRoutesRoot))) {
      expect(readFileSync(routeFile, "utf8"), routeFile).toContain("assertOwnerCanManageSkills");
    }
    expect(readFileSync(representativeSetupRoute, "utf8")).toContain(
      "assertOwnerCanManageSkills",
    );
    for (const routeFile of computePolicyMutationRoutes) {
      expect(readFileSync(routeFile, "utf8"), routeFile.pathname).toContain(
        "assertOwnerCanManageSkills",
      );
      expect(readFileSync(routeFile, "utf8"), routeFile.pathname).toContain(
        "requireDashboardRepresentativeAccess",
      );
    }
    for (const routeFile of representativeVersionMutationRoutes) {
      expect(readFileSync(routeFile, "utf8"), routeFile.pathname).toContain(
        "assertOwnerCanManageSkills",
      );
      expect(readFileSync(routeFile, "utf8"), routeFile.pathname).toContain(
        "requireDashboardRepresentativeAccess",
      );
    }
    for (
      const routeFile of collectRouteFiles(
        fileURLToPath(legacyRepresentativeSkillsRoutesRoot),
      )
    ) {
      expect(readFileSync(routeFile, "utf8"), routeFile).toContain(
        "assertOwnerCanManageSkills",
      );
      expect(readFileSync(routeFile, "utf8"), routeFile).toContain(
        "requireDashboardRepresentativeAccess",
      );
    }
    expect(readFileSync(approvalDecisionRoute, "utf8")).toContain(
      "assertOwnerCanResolveApproval",
    );
  });

  it("requires representative access on the workspace audit feed", () => {
    expect(readFileSync(workspaceAuditRoute, "utf8")).toContain(
      "requireDashboardRepresentativeAccess",
    );
  });

  it("rejects signed owner sessions that do not identify an owner", () => {
    const source = readFileSync(dashboardApiAuth, "utf8");
    expect(source).toContain("if (session?.ownerId?.trim())");
    expect(source).toContain("if (!session && !shouldRequireCreatorDashboardAuth())");
    expect(source).not.toContain("if (session || !shouldRequireCreatorDashboardAuth())");
  });

  it("bounds representative version change summaries before publishing", () => {
    const source = readFileSync(representativeVersionMutationRoutes[0]!, "utf8");
    expect(source).toContain("reviewBody.or(commitBody).safeParse(body)");
    const schema = readFileSync(new URL("../../../packages/web-data/src/workspace/publication.ts", import.meta.url), "utf8");
    expect(schema).toContain('changeSummary: z.string().trim().max(1000).default("")');
    expect(source).toContain("...requestFields");
  });
});

function collectRouteFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const fullPath = join(directory, entry);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      return collectRouteFiles(fullPath);
    }
    return entry === "route.ts" ? [fullPath] : [];
  });
}
