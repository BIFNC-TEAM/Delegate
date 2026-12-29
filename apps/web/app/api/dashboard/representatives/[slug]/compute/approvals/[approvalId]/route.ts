import { NextResponse } from "next/server";

import {
  assertOwnerCanResolveApproval,
  resolveRepresentativeComputeApproval,
  resolveWorkspaceSkillApproval,
  stopTechnicalApproval,
} from "@delegate/web-data";
import {
  dashboardAuthErrorResponse,
  requireDashboardRepresentativeAccess,
} from "../../../../../auth";
import { readBody } from "../../../../../read-bounded-json";
import { withPrivateNoStore } from "../../../../../../private-response";
import { computeApprovalApiErrorResponse } from "../errors";

export async function PATCH(
  request: Request,
  {
    params,
  }: { params: Promise<{ slug: string; approvalId: string }> },
) {
  const { slug, approvalId } = await params;
  try {
    const session = await requireDashboardRepresentativeAccess(slug);
    let approvalDomain: "compute" | "skill_update" | null = null;
    if (session?.ownerId) {
      approvalDomain = await assertOwnerCanResolveApproval({
        ownerId: session.ownerId,
        representativeSlug: slug,
        approvalId,
      });
    }
    const parsed = await readBody(request);
    if (parsed.tooLarge) return NextResponse.json({ error: "Request too large." }, { status: 413 });
    const bodyValue = parsed.value;
    if (!bodyValue || typeof bodyValue !== "object" || Array.isArray(bodyValue)) {
      return NextResponse.json({ error: "A valid JSON request body is required." }, { status: 400 });
    }
    const body = bodyValue as Record<string, unknown>;
    if (body.resolution === "stop") {
      if (!session?.ownerId) return NextResponse.json({ error: "Authentication required." }, { status: 401 });
      const origin = new URL(process.env.NEXT_PUBLIC_DASHBOARD_URL || request.url).origin;
      if (approvalDomain !== "compute" || request.headers.get("origin") !== origin) {
        return NextResponse.json({ error: "Invalid stop request." }, { status: 403 });
      }
      if (Object.keys(body).length !== 1 || new URL(request.url).search) {
        return NextResponse.json({ error: "Unexpected stop parameters." }, { status: 400 });
      }
      try {
        const result = await stopTechnicalApproval({ ownerId: session.ownerId, representativeSlug: slug, approvalId });
        return withPrivateNoStore(NextResponse.json(result));
      } catch (error) {
        if (error instanceof Error && (("code" in error && error.code === "P2025")
          || ["v2_approval_scope_changed", "v2_execution_binding_changed", "v2_delivery_state_changed"].includes(error.message))) {
          return withPrivateNoStore(NextResponse.json({ error: "Task changed. Refresh the approval list." }, { status: 409 }));
        }
        throw error;
      }
    }
    if (body.resolution !== "approved" && body.resolution !== "rejected") {
      return NextResponse.json({ error: "Invalid approval resolution." }, { status: 400 });
    }
    const resolution = body.resolution;
    const decisionNote = typeof body.decisionNote === "string" ? body.decisionNote.trim() : "";
    if (decisionNote.length > 1000) {
      return NextResponse.json({ error: "Decision note is too long." }, { status: 400 });
    }

    if (approvalDomain !== "compute") {
      const skillDecision = await resolveWorkspaceSkillApproval({
        ...(session?.ownerId ? { ownerId: session.ownerId } : {}),
        activeRepresentativeSlug: slug,
        approvalId,
        resolution,
        resolvedBy: session?.ownerId ?? "local-owner",
        ...(decisionNote ? { decisionNote } : {}),
      });
      if (skillDecision.handled) return NextResponse.json(skillDecision.result);
      if (approvalDomain === "skill_update") {
        throw new Error("The approval domain changed while resolving a skill update.");
      }
    }

    const result = await resolveRepresentativeComputeApproval({
      representativeSlug: slug,
      approvalId,
      resolution,
      resolvedBy: session?.ownerId ?? "local-owner",
      ...(decisionNote ? { decisionNote } : {}),
    });

    return NextResponse.json(result);
  } catch (error) {
    const authResponse = dashboardAuthErrorResponse(error);
    if (authResponse) {
      return authResponse;
    }

    return computeApprovalApiErrorResponse(error);
  }
}
