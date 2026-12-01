import { notFound } from "next/navigation";
import { getPublicRepresentativeRuntime } from "@delegate/web-data";
import { ServiceRequestWorkbench } from "@delegate/web-ui/service-request-workbench";
export default async function VisitorRequestsPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const runtime = await getPublicRepresentativeRuntime(slug);
  if (runtime.status !== "available") notFound();
  return <ServiceRequestWorkbench slug={slug} role="visitor" endpoint={`/reps/${encodeURIComponent(slug)}/request-workflow`} backHref={`/reps/${encodeURIComponent(slug)}`} memoryDisclosure={runtime.governedMemoryDisclosure} />;
}
