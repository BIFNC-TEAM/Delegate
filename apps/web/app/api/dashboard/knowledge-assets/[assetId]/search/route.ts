import { NextResponse } from "next/server";
import { z } from "zod";
import { findAuthorizedKnowledgeIndex, KnowledgeLibraryError } from "@delegate/web-data";

import { withPrivateNoStore } from "../../../../private-response";
import { requireDashboardApiOwnerSession } from "../../../auth";
import { knowledgeErrorResponse } from "../../route";

const querySchema = z.object({
  query: z.string().trim().min(1).max(1_000),
  representativeId: z.string().trim().min(1).optional(),
}).strict();

export async function POST(request: Request, context: { params: Promise<{ assetId: string }> }) {
  try {
    const session = await requireDashboardApiOwnerSession();
    if (!session?.ownerId) throw new KnowledgeLibraryError("Authentication required.", 401);
    const { assetId } = await context.params;
    const query = querySchema.parse(await request.json());
    const results = await findAuthorizedKnowledgeIndex({
      ownerId: session.ownerId,
      assetId,
      query: query.query,
      ...(query.representativeId ? { representativeId: query.representativeId } : {}),
    });
    return withPrivateNoStore(NextResponse.json({ results }));
  } catch (error) {
    return knowledgeErrorResponse(error, "Failed to query knowledge indexes.", false);
  }
}
