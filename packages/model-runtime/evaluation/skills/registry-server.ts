import { createServer } from "node:https";
import type { RequestListener } from "node:http";
import { readFile } from "node:fs/promises";
import { BODY_ONLY_FIXTURE, SKILL_FIXTURE } from "./fixture";
import { sha256 } from "./cases";
import { localOrigin } from "./local-scope";

const publisher = "delegate-eval";
const slug = "humanize";
const fixtures = new Map([SKILL_FIXTURE, BODY_ONLY_FIXTURE].map(fixture => [fixture.version, fixture] as const));
const scannedAt = Date.UTC(2026, 8, 16, 10, 0, 9);
type Fixture = typeof SKILL_FIXTURE | typeof BODY_ONLY_FIXTURE;

function filesFor(fixture: Fixture) {
  return [{ path: "SKILL.md", text: fixture.instructions, sha256: sha256(fixture.instructions),
    size: Buffer.byteLength(fixture.instructions) }, ...fixture.textResources];
}
function verdict(version: string, known: boolean) {
  return { slug, version, publisherHandle: publisher, decision: known ? "pass" : "fail", ok: known,
    reasons: known ? [] : ["not_found"], security: { status: known ? "clean" : "unknown", passed: known, checkedAt: scannedAt } };
}

export const skillRegistryHandler: RequestListener = async (request, response) => {
  const json = (status: number, body: unknown) => {
    response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    response.end(JSON.stringify(body));
  };
  const notFound = () => json(404, { error: "synthetic_fixture_not_found" });
  try {
    const url = new URL(request.url ?? "/", "https://localhost");
    const path = "/api/v1/skills/" + slug;
    if (request.method === "POST" && url.pathname === "/api/v1/skills/-/security-verdicts") {
      const chunks: Buffer[] = [];
      let count = 0;
      for await (const value of request) {
        const bytes = Buffer.from(value);
        count += bytes.length;
        if (count > 32_768) return json(413, { error: "fixture_request_too_large" });
        chunks.push(bytes);
      }
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { items?: Array<{ slug: string; ownerHandle: string; version: string }> };
      if (!Array.isArray(parsed.items) || parsed.items.length > 100) return json(400, { error: "fixture_request_invalid" });
      return json(200, { schema: "clawhub.skill.security-verdicts.v1", items: parsed.items.map(item => ({
        ...verdict(item.version, item.slug === slug && item.ownerHandle === publisher && fixtures.has(item.version as Fixture["version"])),
        checkedAt: scannedAt, requestedSlug: item.slug, requestedOwnerHandle: item.ownerHandle, requestedVersion: item.version,
      })) });
    }
    if (request.method !== "GET" || url.searchParams.get("ownerHandle") !== publisher) return notFound();
    const skill = { slug, displayName: "Humanize", summary: "Humanize, 润色, rewrite text to sound natural in Chinese or English.", createdAt: scannedAt, updatedAt: scannedAt };
    if (url.pathname === path) {
      return json(200, { skill, owner: { handle: publisher }, latestVersion: { version: SKILL_FIXTURE.version, createdAt: scannedAt } });
    }
    const version = url.pathname.startsWith(path + "/versions/") ? url.pathname.slice((path + "/versions/").length)
      : url.searchParams.get("version");
    const fixture = fixtures.get(version as Fixture["version"]);
    if (!fixture) return notFound();
    const files = filesFor(fixture);
    const manifest = files.map(({ text: _, ...file }) => ({ ...file, contentType: "text/markdown" }));
    if (url.pathname === path + "/verify") {
      return json(200, { schema: "clawhub.skill.verify.v1", ...verdict(fixture.version, true), artifact: { files: manifest } });
    }
    if (url.pathname === path + "/versions/" + fixture.version) {
      return json(200, { skill: { slug }, owner: { handle: publisher }, version: { version: fixture.version, files: manifest } });
    }
    if (url.pathname === path + "/file") {
      const file = files.find(value => value.path === url.searchParams.get("path"));
      if (!file) return notFound();
      response.writeHead(200, { "Content-Type": "text/markdown", "Cache-Control": "no-store" });
      return response.end(file.text);
    }
    return notFound();
  } catch {
    return json(400, { error: "fixture_request_invalid" });
  }
};

async function main() {
  const { DELEGATE_SKILLS_EVAL_TLS_CERT: certPath, DELEGATE_SKILLS_EVAL_TLS_KEY: keyPath,
    DELEGATE_CLAWHUB_URL: origin } = process.env;
  if (!certPath || !keyPath || !origin) throw Error("fixture_tls_configuration_required");
  const url = new URL(localOrigin(origin, "", "https:"));
  if (url.hostname !== "127.0.0.1") throw Error("fixture_ipv4_loopback_required");
  const [cert, key] = await Promise.all([readFile(certPath), readFile(keyPath)]);
  createServer({ cert, key }, skillRegistryHandler).listen(Number(url.port), "127.0.0.1");
}

if (process.argv.includes("--serve")) main().catch(() => {
  console.error("Unable to start the loopback skill registry fixture.");
  process.exitCode = 2;
});
