import { assertOwnerCanManageSkills } from "@delegate/web-data";
import { requireDashboardApiOwnerSession } from "../../auth";
import { skillSelection } from "../selection";

async function authorize() {
  const session = await requireDashboardApiOwnerSession();
  if (session?.ownerId) await assertOwnerCanManageSkills(session.ownerId);
  return session;
}

export function GET(request: Request) { return skillSelection(request, authorize); }
export function POST(request: Request) { return skillSelection(request, authorize); }
