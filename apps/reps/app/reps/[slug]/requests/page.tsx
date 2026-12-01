import { notFound } from "next/navigation";
import { getPublicRepresentativeRuntime } from "@delegate/web-data";
import { ServiceRequestWorkbench } from "@delegate/web-ui/service-request-workbench";
import { getGovernedContextDisclosure } from "../governed-context-disclosure";

export default async function VisitorRequestsPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const runtime = await getPublicRepresentativeRuntime(slug);
  if (runtime.status !== "available") notFound();
  const memoryDisclosure = getGovernedContextDisclosure("zh", runtime.governedMemoryDisclosure);
  return <ServiceRequestWorkbench slug={slug} role="visitor" endpoint={`/reps/${encodeURIComponent(slug)}/request-workflow`} backHref={`/reps/${encodeURIComponent(slug)}`} memoryDisclosure={memoryDisclosure} />;
}
