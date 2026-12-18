import { getPublicRepresentativeRuntime } from "@delegate/web-data";
import { buildLocalizedHref, extractCountryHint, resolveLocale } from "@delegate/web-ui";
import { headers } from "next/headers";
import { notFound } from "next/navigation";

export const dynamic = "force-dynamic";

export default async function PublicFaqPage({ params, searchParams }: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ lang?: string }>;
}) {
  const [{ slug }, query, headerStore] = await Promise.all([params, searchParams, headers()]);
  const locale = resolveLocale({
    requestedLocale: query.lang,
    acceptLanguage: headerStore.get("accept-language"),
    countryHint: extractCountryHint(headerStore),
  });
  const zh = locale === "zh";
  const runtime = await getPublicRepresentativeRuntime(slug, { includePublishedFaq: true });

  if (runtime.status === "paused") {
    return (
      <main className="marketing-shell representative-shell localized-shell" data-locale={locale} lang={zh ? "zh-CN" : "en"}>
        <section className="marketing-hero representative-stage representative-paused-stage">
          <h1>{zh ? "这位对外代理暂时离线。" : "This representative is temporarily offline."}</h1>
        </section>
      </main>
    );
  }
  if (runtime.status !== "available") notFound();
  const faq = runtime.publishedFaq ?? [];

  return (
    <main className="marketing-shell representative-shell representative-account-settings-shell localized-shell" data-locale={locale} lang={zh ? "zh-CN" : "en"}>
      <header className="marketing-topbar representative-topbar representative-settings-topbar">
        <strong>{runtime.setup.name}</strong>
        <a className="representative-settings-return" href={buildLocalizedHref(`/reps/${encodeURIComponent(slug)}`, locale)}>
          {zh ? "返回对话" : "Back to conversation"}
        </a>
      </header>
      <section className="representative-settings-workspace">
        <header className="representative-settings-heading">
          <h1>{zh ? "常见问题" : "Frequently asked questions"}</h1>
        </header>
        {faq.length ? faq.map(({ question, answer }, index) => (
          <details key={index} className="representative-inspector-section">
            <summary>{question}</summary>
            <p>{answer}</p>
          </details>
        )) : <p>{zh ? "该代表暂未发布常见问题，你可以直接问我具体问题。" : "This representative hasn’t published any FAQs yet. You can ask a specific question in chat."}</p>}
      </section>
    </main>
  );
}
