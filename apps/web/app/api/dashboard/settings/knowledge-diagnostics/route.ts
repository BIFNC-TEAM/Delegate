import { NextResponse } from "next/server";
import { z } from "zod";
import {
  getKnowledgeMemoryDiagnostics,
  RepresentativeAccessError,
  setKnowledgeMemoryDiagnostics,
} from "@delegate/web-data";

import { withPrivateNoStore } from "../../../private-response";
import { requireDashboardApiOwnerSession } from "../../auth";
import { ownerSettingsErrorResponse } from "../errors";

const patchSchema = z.object({ override: z.boolean().nullable() }).strict();

async function requireOwnerId() {
  const session = await requireDashboardApiOwnerSession();
  if (!session?.ownerId) throw new RepresentativeAccessError("Authentication required.", 401);
  return session.ownerId;
}

export async function GET() {
  try {
    return withPrivateNoStore(NextResponse.json(await getKnowledgeMemoryDiagnostics(await requireOwnerId())));
  } catch (error) {
    return ownerSettingsErrorResponse(error);
  }
}

export async function PATCH(request: Request) {
  try {
    const ownerId = await requireOwnerId();
    const input = patchSchema.safeParse(await request.json().catch(() => null));
    if (!input.success) {
      return withPrivateNoStore(NextResponse.json({ error: "Invalid diagnostics setting." }, { status: 400 }));
    }
    return withPrivateNoStore(NextResponse.json(await setKnowledgeMemoryDiagnostics(ownerId, input.data.override)));
  } catch (error) {
    return ownerSettingsErrorResponse(error);
  }
}
