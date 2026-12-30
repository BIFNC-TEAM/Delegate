import { randomBytes } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import { DELEGATE_AUDIENCE_AUTH_SESSION_COOKIE, DELEGATE_OWNER_AUTH_SESSION_COOKIE, signDelegateAuthSession } from "../src/auth-session";
import { prisma } from "../src/prisma";
import { buildWebAudienceKey } from "../src/web-audience";

export type ApprovalTask = {
  id: string; slug: string; actor: string; audienceId: string; audienceKey: string;
  conversationId: string; episodeId: string; runId: string; executionId: string;
  run(): Promise<boolean>;
};

export async function startApprovalHttp() {
  const broker = new URL(process.env.COMPUTE_BROKER_URL ?? "");
  const database = new URL(process.env.DATABASE_URL ?? "");
  if (database.hostname !== "127.0.0.1" || !database.pathname.endsWith("_test")
    || broker.hostname !== "127.0.0.1" || broker.protocol !== "http:") throw Error("Local test services required");
  const secret = randomBytes(32).toString("hex");
  const children: ChildProcess[] = [];
  function terminate(signal: NodeJS.Signals = "SIGTERM") {
    for (const child of children) {
      if (!child.pid || child.exitCode !== null || child.signalCode) continue;
      try { process.kill(-child.pid, signal); } catch { /* child has exited */ }
    }
  }
  const onExit = () => terminate();
  process.once("exit", onExit);
  async function close() {
    terminate();
    const stopped = Promise.all(children.map(async child => {
      if (child.exitCode === null && !child.signalCode) await once(child, "exit");
    }));
    await Promise.race([stopped, delay(8_000, undefined, { ref: false })]);
    terminate("SIGKILL");
    await stopped;
    process.off("exit", onExit);
  }
  async function start(app: "web" | "reps") {
    const probe = createServer().listen(0, "127.0.0.1");
    await once(probe, "listening");
    const address = probe.address();
    if (!address || typeof address === "string") throw Error("No loopback address");
    probe.close();
    await once(probe, "close");
    const origin = "http://127.0.0.1:" + address.port;
    const child = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "--hostname", "127.0.0.1", "--port", String(address.port)], {
      cwd: fileURLToPath(new URL("../../../apps/" + app, import.meta.url)), detached: true, stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, NODE_ENV: "development", NEXT_TELEMETRY_DISABLED: "1", DELEGATE_LOCAL_TRACE_ENABLED: "0",
        DELEGATE_ACCOUNT_SESSION_MODE: "legacy", DELEGATE_AUTH_SESSION_SECRET: secret, REP_PUBLIC_CHAT_SESSION_SECRET: secret,
        NEXT_PUBLIC_DASHBOARD_URL: origin, NEXT_PUBLIC_REPRESENTATIVE_URL: origin, DELEGATE_AUTH_DEV_LOGIN: "false",
        DELEGATE_DASHBOARD_AUTH_MODE: "required", DELEGATE_MODEL_PROVIDER: "agicto", DELEGATE_MODEL_FALLBACK_PROVIDER: "",
        DELEGATE_AGICTO_BASE_URL: broker.href, DELEGATE_AGICTO_MODEL: "disabled", DELEGATE_AGICTO_API_KEY: "disabled",
        DELEGATE_V2_MODEL_BASE_URL: broker.href, DELEGATE_V2_MODEL_ID: "disabled", DELEGATE_V2_MODEL_API_KEY: "disabled" },
    });
    children.push(child);
    let ready = false;
    child.stdout.on("data", line => { if (String(line).includes("Ready")) ready = true; });
    for (let i = 0; !ready && i < 500 && child.exitCode === null; i++) await delay(100);
    if (!ready) throw Error("Local Next failed to start: " + app);
    return origin;
  }

  try {
    const dashboard = await start("web");
    const reps = await start("reps");
    async function bind(task: ApprovalTask) {
      // Match the anonymous browser to the already verified canonical visitor,
      // preserving the exact ingress identity link from the pending action.
      await prisma.audienceIdentity.create({ data: {
        audienceKey: buildWebAudienceKey(task.audienceKey), status: "MERGED", mergedIntoId: task.audienceId,
      } });
      const link = await prisma.identityLink.findFirstOrThrow({ where: {
        audienceIdentityId: task.audienceId, provider: "LOGTO", revokedAt: null,
      } });
      const now = Math.floor(Date.now() / 1000);
      const session = { provider: "logto", version: 1, issuedAt: now - 5, expiresAt: now + 1200 } as const;
      const owner = DELEGATE_OWNER_AUTH_SESSION_COOKIE + "=" + signDelegateAuthSession({ ...session,
        actor: "owner", ownerId: task.actor, subject: task.actor }, secret);
      const visitor = DELEGATE_AUDIENCE_AUTH_SESSION_COOKIE + "=" + signDelegateAuthSession({ ...session,
        actor: "audience", issuer: link.issuer, subject: link.providerSubject,
        audienceId: task.audienceKey, audienceIdentityId: task.audienceId }, secret);
      async function request(origin: string, path: string, cookie: string, body: object, statuses = [200]) {
        const response = await fetch(origin + path, { method: origin === dashboard ? "PATCH" : "POST",
          headers: { origin, cookie, "content-type": "application/json" }, body: JSON.stringify(body),
          redirect: "manual", signal: AbortSignal.timeout(60_000) });
        expect(statuses, path).toContain(response.status);
        return response.json();
      }
      const chat = async (message: string, slug = task.slug) =>
        (await request(reps, "/reps/" + slug + "/chat", visitor, { message })).taskControl as {
          outcome: string; tasks: Array<{ id: string; status: string }>;
        };
      const resolve = (resolution: "approved" | "stop", target = task, statuses = [200]) =>
        request(dashboard, "/api/dashboard/representatives/" + target.slug + "/compute/approvals/" + target.id,
          owner, { resolution }, statuses);
      const stop = async (actor: "owner" | "visitor") => actor === "owner" ? (await resolve("stop")).outcome as string
        : (await chat("/cancel " + task.runId)).outcome;
      return { chat, resolve, stop };
    }
    return { bind, close };
  } catch (error) {
    await close();
    throw error;
  }
}
