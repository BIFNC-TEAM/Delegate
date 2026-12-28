import { NextResponse } from "next/server";
import { ZodError } from "zod";

import {
  createRepresentative,
  listRepresentativeDirectoryItems,
  RepresentativeCreationConflictError,
} from "@delegate/web-data";

import {
  dashboardAuthErrorResponse,
  requireDashboardApiOwnerSession,
} from "../auth";
import { withPrivateNoStore } from "../../private-response";
import { normalizeRepresentativeCreateBody } from "./create-validation";

export async function GET() {
  try {
    const session = await requireDashboardApiOwnerSession();
    const representatives = await listRepresentativeDirectoryItems(session?.ownerId);
    return NextResponse.json({ representatives });
  } catch (error) {
    const authResponse = dashboardAuthErrorResponse(error);
    if (authResponse) {
      return authResponse;
    }

    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : "Failed to load representatives.",
      },
      { status: 500 },
    );
  }
}

function creationResponse(body: unknown, status: number) {
  return withPrivateNoStore(NextResponse.json(body, { status }));
}

export async function POST(request: Request) {
  try {
    const session = await requireDashboardApiOwnerSession();
    const ownerId = session?.ownerId?.trim();
    if (!ownerId) return creationResponse({ error: "Authentication required." }, 401);

    const body: unknown = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return creationResponse({ error: "请检查代表信息后再提交。" }, 400);
    }
    const normalized = normalizeRepresentativeCreateBody(body as Record<string, unknown>);
    if (!normalized.ok) {
      return creationResponse({ error: normalized.error, fieldErrors: normalized.fieldErrors }, 400);
    }
    const created = await createRepresentative(normalized.input, { ownerId, operationId: normalized.operationId });
    return creationResponse(created, 201);
  } catch (error) {
    const authResponse = dashboardAuthErrorResponse(error);
    if (authResponse) return authResponse;
    if (error instanceof RepresentativeCreationConflictError) {
      return creationResponse({ code: error.code, error: "创建请求编号已用于其他操作，请核对代表目录。" }, 409);
    }
    if (error instanceof ZodError) {
      return creationResponse({ error: "请检查代表信息后再提交。" }, 400);
    }
    return creationResponse({ error: "Failed to create representative." }, 500);
  }
}
