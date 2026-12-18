import { z } from "zod";
import { ARMS, type Arm } from "./harness";

export const QA_OWNER_ID = "qa_c014_skills_evaluation";
export const QA_REPRESENTATIVE = "qa-c014-skills";

export function localOrigin(value: string | undefined, fallback: string, protocol = "http:") {
  const url = new URL(value || fallback);
  if (url.protocol !== protocol || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    || !url.port || url.pathname !== "/" || url.username || url.password || url.search || url.hash) {
    throw Error("isolated_loopback_service_required");
  }
  return url.origin;
}

export function isolatedDatabaseUrl(env: NodeJS.ProcessEnv, write = false) {
  const url = new URL(env.AGENT_TEST_DATABASE_URL ?? "postgresql://invalid");
  const protectedFixture = url.pathname === "/delegate" && url.port === "15432";
  const disposable = /^\/(?:c014_[a-z0-9_]+|[a-z0-9_]+_test)$/u.test(url.pathname);
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    || !url.port || url.search || url.hash || !(disposable || (protectedFixture && !write))
    || (env.DATABASE_URL && env.DATABASE_URL !== env.AGENT_TEST_DATABASE_URL)) throw Error("isolated_database_required");
  return url.toString();
}

export function representativeSlug(arm: Arm, offset?: number) {
  const suffix = offset === undefined ? "" : "-order-" + offset;
  return QA_REPRESENTATIVE + "-" + arm.toLowerCase() + suffix;
}

export const representatives = ARMS.flatMap(arm =>
  [undefined, 0, 1, 2, 3, 4, 5].map(offset => ({ arm, offset, slug: representativeSlug(arm, offset) })));

export function dashboardClient(env: NodeJS.ProcessEnv) {
  const origin = localOrigin(env.DELEGATE_SKILLS_EVAL_DASHBOARD_URL, "http://127.0.0.1:13001");
  const cookie = env.DELEGATE_SKILLS_EVAL_OWNER_COOKIE;
  if (!cookie?.trim() || cookie.length > 16_000 || /[\r\n]/u.test(cookie)) throw Error("qa_cookie_required");
  return async (pathname: string, input?: object) => {
    if (!pathname.startsWith("/api/dashboard/")) throw Error("unexpected_dashboard_path");
    const result = await fetch(origin + pathname, {
      redirect: "error", signal: AbortSignal.timeout(150_000),
      headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: cookie },
      ...(input ? { method: "POST", body: JSON.stringify(input) } : {}),
    });
    if (result.status === 429 || result.status === 402) throw Error("evaluation_rate_or_quota_limit");
    const text = await result.text();
    if (Buffer.byteLength(text) > 2_000_000 || !result.ok) throw Error("qa_dashboard_request_failed");
    return z.record(z.string(), z.unknown()).parse(JSON.parse(text));
  };
}
