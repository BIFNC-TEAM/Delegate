import { notFound } from "next/navigation";
import { headers } from "next/headers";
import { getPublicRepresentativeRuntime } from "@delegate/web-data";
import { buildLocalizedHref, extractCountryHint, resolveLocale } from "@delegate/web-ui";
import { ServiceRequestWorkbench } from "@delegate/web-ui/service-request-workbench";
import { getGovernedContextDisclosure } from "../governed-context-disclosure";

export default async function VisitorRequestsPage({ params, searchParams }: {
  params: Promise<{ slug: string }>;
  searchParams?: Promise<{ lang?: string }>;
}) {
  const { slug } = await params;
  const [runtime, query, headerStore] = await Promise.all([getPublicRepresentativeRuntime(slug), searchParams, headers()]);
  if (runtime.status !== "available") notFound();
  const locale = resolveLocale({
    requestedLocale: query?.lang,
    acceptLanguage: headerStore.get("accept-language"),
    countryHint: extractCountryHint(headerStore),
  });
  const path = `/reps/${encodeURIComponent(slug)}`;
  const memoryDisclosure = getGovernedContextDisclosure(locale, runtime.governedMemoryDisclosure);
  return <ServiceRequestWorkbench slug={slug} role="visitor" locale={locale} endpoint={`${path}/request-workflow`} backHref={buildLocalizedHref(path, locale)} memoryDisclosure={memoryDisclosure} />;
}
