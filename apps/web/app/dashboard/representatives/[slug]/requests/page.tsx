import { redirect } from "next/navigation";
import { ServiceRequestWorkbench } from "@delegate/web-ui/service-request-workbench";
import { requireOwnerAuthSession } from "../../../../auth/owner-session";
import { buildCreatorLoginPathForReturnTo } from "../../../../../auth-guard";
export default async function OwnerRequestsPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const path = `/dashboard/representatives/${encodeURIComponent(slug)}/requests`;
  const session = await requireOwnerAuthSession(path);
  if (!session?.ownerId) redirect(buildCreatorLoginPathForReturnTo(path));
  return <ServiceRequestWorkbench slug={slug} role="owner" endpoint={`/api/dashboard/representatives/${encodeURIComponent(slug)}/request-workflow`} backHref={`/dashboard?rep=${encodeURIComponent(slug)}&view=approvals`} />;
}
