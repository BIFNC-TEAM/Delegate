import { requireDashboardRepresentativeAccess } from "../../../../auth";
import { skillSelection } from "../../../../skills/selection";

type Context = { params: Promise<{ slug: string }> };

export async function GET(request: Request, { params }: Context) {
  const { slug } = await params;
  return skillSelection(request, () => requireDashboardRepresentativeAccess(slug), slug);
}

export async function POST(request: Request, { params }: Context) {
  const { slug } = await params;
  return skillSelection(request, () => requireDashboardRepresentativeAccess(slug), slug);
}
