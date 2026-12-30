import { ClawHubTextReleaseError, ClawHubContractError, ClawHubRequestError } from "@delegate/registry";
import { NextResponse } from "next/server";

import { WorkspaceSkillOperationError } from "@delegate/web-data";

export function workspaceSkillApiErrorResponse(
  error: unknown,
  fallbackMessage: string,
) {
  if (error instanceof Error && (error.name === "TimeoutError" || error.message.startsWith("ClawHub request timed out"))) {
    return NextResponse.json({ error: "ClawHub request timed out.", code: "clawhub_timeout" }, { status: 504 });
  }
  if (error instanceof ClawHubTextReleaseError) {
    const { code, path, line, source, evidence } = error;
    return NextResponse.json({ error: "This version did not pass the text import checks.", code, path, line, source, evidence }, { status: 422 });
  }
  if (error instanceof ClawHubRequestError) {
    const status = error.status === 429 ? 429 : error.status === 404 ? 404 : 502;
    const code = status === 429 ? "clawhub_busy" : status === 404 ? "clawhub_not_found" : "clawhub_unavailable";
    return NextResponse.json({ error: "ClawHub release unavailable.", code }, { status });
  }
  if (error instanceof ClawHubContractError) {
    return NextResponse.json({ error: "ClawHub evidence invalid.", code: "clawhub_verdict_invalid" }, { status: 422 });
  }
  if (error instanceof WorkspaceSkillOperationError) {
    return NextResponse.json(
      {
        error: error.publicMessage,
        code: error.code,
      },
      { status: error.statusCode },
    );
  }

  return NextResponse.json(
    { error: fallbackMessage },
    { status: 500 },
  );
}
