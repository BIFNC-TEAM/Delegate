import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { parseEnv } from "node:util";

import {
  parseAuthApps,
  requiredAuthAppKeys,
  serializeAuthApps,
  validateAuthApps,
} from "../validate-auth-apps.mjs";
import { verifyLogtoManagement } from "../verify-logto-management.mjs";
import {
  migrateUriList,
  replaceKnownOrigin,
} from "../update-logto-origins.mjs";

const serverDeploy = readFileSync(
  fileURLToPath(new URL("../server-deploy.sh", import.meta.url)),
  "utf8",
);
const prepareEnvPath = fileURLToPath(new URL("../prepare-env.mjs", import.meta.url));
const prepareEnv = readFileSync(prepareEnvPath, "utf8");
const appEnvBlock = prepareEnv.match(
  /const appEnv = \{[\s\S]*?writeEnv\(`\$\{values\.output\}\/app\.env`, appEnv\);/u,
)?.[0] ?? "";
const dashboardEnvBlock = prepareEnv.match(
  /writeEnv\(`\$\{values\.output\}\/dashboard\.env`, \{[\s\S]*?\}\);/u,
)?.[0] ?? "";
const legacyPlannerRemovalMigration = readFileSync(
  fileURLToPath(new URL(
    "../../../prisma/migrations/20260910100000_remove_legacy_planner/migration.sql",
    import.meta.url,
  )),
  "utf8",
);

test("accepts a complete Logto application bootstrap without exposing values", () => {
  const source = requiredAuthAppKeys
    .map((key, index) => `${key}=value-${index}`)
    .join("\n");

  assert.doesNotThrow(() => validateAuthApps(source));
});

test("rejects quoted values that Docker Swarm would preserve literally", () => {
  const source = requiredAuthAppKeys
    .map((key, index) => `${key}=${JSON.stringify(`value-${index}`)}`)
    .join("\n");

  assert.throws(
    () => validateAuthApps(source),
    /Docker env_file values must be unquoted; quoted LOGTO_DASHBOARD_APP_ID/u,
  );
  const normalized = serializeAuthApps(parseAuthApps(source));
  assert.doesNotThrow(() => validateAuthApps(normalized));
  assert.doesNotMatch(normalized, /["']/u);
});

test("rejects the empty application credential file produced before bootstrap", () => {
  const source = requiredAuthAppKeys
    .map((key) => `${key}=""`)
    .join("\n");

  assert.throws(
    () => validateAuthApps(source),
    /Incomplete Logto application bootstrap; missing LOGTO_DASHBOARD_APP_ID/u,
  );
});

test("probes the M2M token and Management API without returning credentials", async () => {
  const calls = [];
  const result = await verifyLogtoManagement({
    endpoint: "https://login.example.test",
    authApps: {
      LOGTO_MANAGEMENT_APP_ID: "management-id",
      LOGTO_MANAGEMENT_APP_SECRET: "management-secret",
    },
    fetchImpl: async (url, init) => {
      calls.push({ url: url.toString(), init });
      if (url.pathname === "/oidc/token") {
        return new Response(JSON.stringify({ access_token: "probe-token" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("[]", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  assert.deepEqual(result, { tokenStatus: 200, usersStatus: 200 });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].init.headers.authorization, "Bearer probe-token");
});

test("deployment waits for the replacement task and Swarm update to finish", () => {
  assert.match(serverDeploy, /--filter desired-state=running/u);
  assert.match(serverDeploy, /current_state.*== Running\*/u);
  assert.match(serverDeploy, /update_state.*== "completed"/u);
});

test("deployment drains services before closing only their idle database sessions", () => {
  assert.match(serverDeploy, /wait_for_scaled_down_service/u);
  assert.match(serverDeploy, /replicas.*== "0\/0"/u);
  assert.match(serverDeploy, /pg_terminate_backend\(pid\)/u);
  assert.match(serverDeploy, /state = 'idle'/u);
  assert.match(
    serverDeploy,
    /datname IN \('delegate', 'delegate_temporal', 'temporal', 'temporal_visibility'\)/u,
  );
  assert.match(serverDeploy, /pid <> pg_backend_pid\(\)/u);
});

test("staging advertises OpenViking model capability without copying its secret", () => {
  assert.match(prepareEnv, /const hasOpenVikingModelCredentials = Boolean/u);
  assert.match(prepareEnv, /openVikingProvider === "volcengine"/u);
  assert.match(appEnvBlock, /OPENVIKING_MODEL_CREDENTIALS_CONFIGURED:/u);
  assert.doesNotMatch(appEnvBlock, /OPENVIKING_MODEL_API_KEY:/u);
});

test("staging preserves the dedicated V2 model connection", () => {
  const generated = prepareStagingEnv({
    DELEGATE_MODEL_PROVIDER: "agicto",
    DELEGATE_AGICTO_BASE_URL: "https://legacy-model.example.test/v1",
    DELEGATE_AGICTO_MODEL: "qwen-plus",
    DELEGATE_AGICTO_API_KEY: "legacy-model-key",
    DELEGATE_V2_MODEL_BASE_URL: "http://112.95.75.67:9018/v1",
    DELEGATE_V2_MODEL_ID: "qwen3.8-27b",
    DELEGATE_V2_MODEL_API_KEY: "dedicated-v2-key",
    DELEGATE_V2_REASONING_PROFILE: "qwen-chat-template",
  });

  assert.equal(
    generated.app.DELEGATE_V2_MODEL_BASE_URL,
    "http://112.95.75.67:9018/v1",
  );
  assert.equal(generated.app.DELEGATE_V2_MODEL_ID, "qwen3.8-27b");
  assert.equal(generated.app.DELEGATE_V2_MODEL_API_KEY, "dedicated-v2-key");
  assert.equal(
    generated.app.DELEGATE_V2_REASONING_PROFILE,
    "qwen-chat-template",
  );
  assert.equal(generated.app.DELEGATE_AGICTO_MODEL, "qwen-plus");
});

test("staging emits MinerU settings only from the private-network staging endpoint", () => {
  assert.match(prepareEnv, /sourceValue\("MINERU_STAGING_API_BASE_URL"\)/u);
  assert.match(prepareEnv, /MINERU_API_BASE_URL: minerUApiBaseUrl/u);
  assert.match(prepareEnv, /MINERU_BACKEND: sourceValue\("MINERU_BACKEND", "pipeline"\)/u);
  assert.match(dashboardEnvBlock, /\.\.\.minerUEnv/u);
});

test("staging scopes MinerU settings to Dashboard and Workflow Runner", () => {
  const consumers = ["dashboard", "workflow"];
  const withoutEndpoint = prepareStagingEnv({
    MINERU_API_BASE_URL: "http://localhost:8000",
    MINERU_STAGING_API_TOKEN: "private-network-token",
  });
  for (const [name, env] of Object.entries(withoutEndpoint)) {
    assert.deepEqual(minerUSettings(env), {}, name);
  }

  const withEndpoint = prepareStagingEnv({
    MINERU_STAGING_API_BASE_URL: "http://10.77.0.2:8000",
    MINERU_STAGING_API_TOKEN: "private-network-token",
    MINERU_API_TIMEOUT_MS: "700000",
    MINERU_API_POLL_INTERVAL_MS: "1500",
    MINERU_PARSE_METHOD: "ocr",
    MINERU_LANGUAGE: "en",
    MINERU_BACKEND: "pipeline",
  });
  const expected = {
    MINERU_API_BASE_URL: "http://10.77.0.2:8000",
    MINERU_API_TOKEN: "private-network-token",
    MINERU_API_TIMEOUT_MS: "700000",
    MINERU_API_POLL_INTERVAL_MS: "1500",
    MINERU_PARSE_METHOD: "ocr",
    MINERU_LANGUAGE: "en",
    MINERU_BACKEND: "pipeline",
  };
  for (const service of consumers) {
    assert.deepEqual(minerUSettings(withEndpoint[service]), expected, service);
  }
  for (const [name, env] of Object.entries(withEndpoint)) {
    if (!consumers.includes(name)) assert.deepEqual(minerUSettings(env), {}, name);
  }
});

test("staging omits the MinerU token when no staging token is configured", () => {
  const generated = prepareStagingEnv({
    MINERU_STAGING_API_BASE_URL: "http://10.77.0.2:8000",
    MINERU_API_TOKEN: "local-only-token",
  });
  for (const service of ["dashboard", "workflow"]) {
    assert.equal(generated[service].MINERU_API_BASE_URL, "http://10.77.0.2:8000");
    assert.equal(Object.hasOwn(generated[service], "MINERU_API_TOKEN"), false);
  }
});

test("staging scopes Notion and Obsidian credentials to Dashboard", () => {
  const generated = prepareStagingEnv({
    NOTION_CLIENT_ID: "notion-client-id",
    NOTION_CLIENT_SECRET: "notion-client-secret",
    NOTION_REDIRECT_URI: "https://dashboard.rag8.cn/api/dashboard/notion/callback",
    NOTION_CREDENTIAL_KEY: "notion-credential-key",
    OBSIDIAN_SYNC_CREDENTIAL_KEY: "obsidian-sync-credential-key",
  });

  assert.deepEqual(
    Object.fromEntries(Object.entries(generated.dashboard).filter(([name]) =>
      name.startsWith("NOTION_") || name === "OBSIDIAN_SYNC_CREDENTIAL_KEY")),
    {
      NOTION_CLIENT_ID: "notion-client-id",
      NOTION_CLIENT_SECRET: "notion-client-secret",
      NOTION_REDIRECT_URI: "https://dashboard.rag8.cn/api/dashboard/notion/callback",
      NOTION_CREDENTIAL_KEY: "notion-credential-key",
      OBSIDIAN_SYNC_CREDENTIAL_KEY: "obsidian-sync-credential-key",
    },
  );
  for (const key of [
    "NOTION_CLIENT_ID",
    "NOTION_CLIENT_SECRET",
    "NOTION_REDIRECT_URI",
    "NOTION_CREDENTIAL_KEY",
    "OBSIDIAN_SYNC_CREDENTIAL_KEY",
  ]) {
    assert.equal(generated.app[key], undefined);
  }
});

test("staging wires the Owner profile internal service with one persistent token", () => {
  const token = "owner-profile-internal-test-token-0123456789abcdef";
  const generated = prepareStagingEnv({ OWNER_PROFILE_INTERNAL_TOKEN: token });

  assert.equal(generated.state.OWNER_PROFILE_INTERNAL_TOKEN, token);
  assert.equal(
    generated.dashboard.OWNER_PROFILE_INTERNAL_ENDPOINT,
    "http://workflow-runner:4020",
  );
  assert.equal(generated.dashboard.OWNER_PROFILE_INTERNAL_TOKEN, token);
  assert.equal(generated.workflow.OWNER_PROFILE_INTERNAL_TOKEN, token);
  assert.equal(generated.workflow.OWNER_PROFILE_INTERNAL_ENDPOINT, undefined);
  assert.equal(generated.app.OWNER_PROFILE_INTERNAL_TOKEN, undefined);
});

test("staging rejects an undersized Owner profile internal token", () => {
  assert.throws(
    () => prepareStagingEnv({ OWNER_PROFILE_INTERNAL_TOKEN: "too-short" }),
    /OWNER_PROFILE_INTERNAL_TOKEN must contain at least 32 characters/u,
  );
});

test("staging does not emit retired Agent planner configuration", () => {
  for (const key of [
    "DELEGATE_MODEL_PLANNER_PROVIDER",
    "DELEGATE_MODEL_PLANNER_MAX_OUTPUT_TOKENS",
    "TURN_PLANNER_V2_MODE",
    "TURN_PLAN_V3_MODE",
    "TURN_PLAN_V3_ACTIVE_RELEASE_APPROVED",
    "PENDING_CLARIFICATION_MODE",
  ]) {
    assert.equal(prepareEnv.includes(key), false);
  }
});

test("staging payment collection is an explicit persistent source flag", () => {
  assert.match(
    prepareEnv,
    /sourceBoolean\(\s*"DELEGATE_WECHAT_PAY_COLLECTION_ENABLED",\s*"false"/u,
  );
  assert.match(
    prepareEnv,
    /sourceBoolean\(\s*"DELEGATE_WECHAT_PAY_PROCESSING_ENABLED",\s*"true"/u,
  );
  assert.match(
    prepareEnv,
    /DELEGATE_WECHAT_PAY_COLLECTION_ENABLED: weChatCollectionEnabled/u,
  );
  assert.match(
    prepareEnv,
    /DELEGATE_WECHAT_PAY_PROCESSING_ENABLED: weChatProcessingEnabled/u,
  );
  assert.match(
    prepareEnv,
    /DELEGATE_WECHAT_PAY_COLLECTION_ENABLED=true requires/u,
  );
});

test("production Logto callback origins migrate from bonary.xyz to rag8.cn", () => {
  assert.equal(
    replaceKnownOrigin("https://dashboard.bonary.xyz/auth/callback?flow=sign_in"),
    "https://dashboard.rag8.cn/auth/callback?flow=sign_in",
  );
  assert.equal(
    replaceKnownOrigin("https://delegate.bonary.xyz/reps/demo"),
    "https://delegate.rag8.cn/reps/demo",
  );
  assert.deepEqual(
    migrateUriList(
      [
        "https://dashboard.bonary.xyz/auth/callback",
        "https://dashboard.rag8.cn/auth/callback",
      ],
      ["https://dashboard.rag8.cn/auth/callback"],
    ),
    ["https://dashboard.rag8.cn/auth/callback"],
  );
});

test("staging emits the direct rag8.cn public origins", () => {
  for (const origin of [
    "https://home.rag8.cn",
    "https://dashboard.rag8.cn",
    "https://delegate.rag8.cn",
    "https://login.rag8.cn",
    "https://login-admin.rag8.cn",
    "https://delegate-pay.rag8.cn",
    "https://openviking.rag8.cn",
  ]) {
    assert.match(prepareEnv, new RegExp(origin.replaceAll(".", "\\."), "u"));
  }
});

test("staging budgets PostgreSQL connections across Prisma and Temporal", () => {
  assert.match(
    prepareEnv,
    /postgresql:\/\/delegate:.*\/delegate\?connection_limit=5&pool_timeout=10/u,
  );
  assert.match(prepareEnv, /SQL_MAX_CONNS: "10"/u);
  assert.match(prepareEnv, /SQL_MAX_IDLE_CONNS: "10"/u);
  assert.match(prepareEnv, /SQL_VIS_MAX_CONNS: "5"/u);
  assert.match(prepareEnv, /SQL_VIS_MAX_IDLE_CONNS: "5"/u);
});

test("staging fails fast unless production cloud sandbox routing is supplied", () => {
  assert.match(prepareEnv, /const sandboxProvider = sourceValue\("SANDBOX_PROVIDER"\)/u);
  assert.match(prepareEnv, /sandboxRoutingMode !== "manual_poc"/u);
  assert.match(prepareEnv, /SANDBOX_PROVIDER_ROUTING_JSON/u);
  assert.match(prepareEnv, /TENCENT_AGS_API_KEY/u);
  assert.match(prepareEnv, /DAYTONA_API_KEY/u);
  assert.doesNotMatch(prepareEnv, /SANDBOX_PROVIDER: "docker"/u);
});

test("legacy planner removal drains only inert drafts before enforcing guards", () => {
  assert.match(legacyPlannerRemovalMigration, /WITH cancelable_plans AS/u);
  assert.match(
    legacyPlannerRemovalMigration,
    /plan\."status" IN \('PROPOSED', 'VALIDATED'\)/u,
  );
  assert.match(
    legacyPlannerRemovalMigration,
    /action\."status" NOT IN \('PLANNED', 'CANCELED', 'SKIPPED', 'SUCCEEDED', 'FAILED'\)/u,
  );
  assert.match(
    legacyPlannerRemovalMigration,
    /execution\."status" IN \('QUEUED', 'RUNNING', 'BLOCKED'\)/u,
  );
  assert.match(
    legacyPlannerRemovalMigration,
    /workflow\."status" IN \('QUEUED', 'RUNNING'\)/u,
  );
  assert.match(
    legacyPlannerRemovalMigration,
    /legacy planner removal blocked: active ConversationTurnPlan rows remain/u,
  );
});

function minerUSettings(env) {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => name.startsWith("MINERU_")),
  );
}

function prepareStagingEnv(extra = {}) {
  const root = mkdtempSync(join(tmpdir(), "delegate-staging-env-"));
  const sourcePath = join(root, "source.env");
  const outputPath = join(root, "output");
  try {
    writeFileSync(sourcePath, [
      "SANDBOX_PROVIDER=daytona",
      "SANDBOX_ROUTING_MODE=manual_poc",
      "SANDBOX_PROVIDER_ROUTING_JSON={}",
      ...Object.entries(extra).map(([name, value]) => `${name}=${value}`),
      "",
    ].join("\n"));
    execFileSync(process.execPath, [
      prepareEnvPath,
      "--source",
      sourcePath,
      "--output",
      outputPath,
    ]);
    return Object.fromEntries(
      readdirSync(outputPath)
        .filter((name) => name.endsWith(".env"))
        .map((name) => [
          name.slice(0, -4),
          parseEnv(readFileSync(join(outputPath, name), "utf8")),
        ]),
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}

test("workbench publishing requires explicit dashboard opt-in", () => {
  const name = "DELEGATE_WORKBENCH_PUBLICATION";
  assert.equal(prepareStagingEnv().dashboard[name], "false");
  const enabled = prepareStagingEnv({ [name]: "true" });
  assert.equal(enabled.dashboard[name], "true");
  assert.equal(enabled.app[name], undefined);
  assert.throws(() => prepareStagingEnv({ [name]: "yes" }), /must be exactly true or false/);
});
