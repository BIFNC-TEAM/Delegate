import { SkillDeliveryBudgetError } from "@delegate/web-data/workspace-live";
import { NextResponse } from "next/server";

export function deliveryBudgetResponse(error: unknown) {
  if (!(error instanceof SkillDeliveryBudgetError)) return;
  return NextResponse.json({
    code: "skill_delivery_budget_exceeded",
    source: error.source,
    error: "Skill delivery exceeds the model budget. Shorten the instructions or required resources.",
  }, { status: 409, headers: { "Cache-Control": "private, no-store" } });
}
