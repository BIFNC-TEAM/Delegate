export const DEV_TEST_AUTH_ISSUER = "https://local-auth.delegate.invalid/oidc";
export const DEV_TEST_REPRESENTATIVE_SLUG = "lin-founder-rep";
export const DEV_TEST_ACCOUNTS_FIXTURE = "dev-test-accounts";

export type DevTestAccount = {
  alias: string;
  subject: string;
  email: string;
  displayName: string;
};

export const DEV_TEST_OWNER_ACCOUNTS: readonly DevTestAccount[] =
  Array.from({ length: 10 }, (_, index) => {
    const number = String(index + 1).padStart(2, "0");
    return {
      alias: `test-owner-${number}`,
      subject: `delegate-dev-test-owner-${number}`,
      email: `test-owner-${number}@delegate.local`,
      displayName: `Dev Test Owner ${number}`,
    };
  });

export const DEV_TEST_VISITOR_ACCOUNTS: readonly DevTestAccount[]
  = Array.from({ length: 10 }, (_, index) => {
    const number = String(index + 1).padStart(2, "0");
    return {
      alias: `test-visitor-${number}`,
      subject: `delegate-dev-test-visitor-${number}`,
      email: `test-visitor-${number}@delegate.local`,
      displayName: `Dev Test Visitor ${number}`,
    };
  });

export function isDevTestAccountsEnabled(
  env: Record<string, string | undefined> = process.env,
) {
  return (
    env.NODE_ENV === "development"
    && env.DELEGATE_TEST_ACCOUNTS_ENABLED?.trim().toLowerCase() === "true"
  );
}

export function isDevTestAccountsHostAllowed(
  request: Request,
  configuredUrl: string | undefined,
) {
  if (!configuredUrl?.trim()) return false;
  try {
    const configured = new URL(configuredUrl);
    const requestUrl = new URL(request.url);
    const requestHost = request.headers.get("host")?.trim() || requestUrl.host;
    return configured.protocol === requestUrl.protocol
      && configured.host.toLowerCase() === requestHost.toLowerCase();
  } catch {
    return false;
  }
}

export function isSameOriginDevTestRequest(
  request: Request,
  configuredUrl: string | undefined,
) {
  const origin = request.headers.get("origin")?.trim();
  if (!origin || !configuredUrl?.trim()) return false;
  try {
    return new URL(origin).origin === new URL(configuredUrl).origin;
  } catch {
    return false;
  }
}

export function findDevTestAccount(
  accounts: readonly DevTestAccount[],
  alias: unknown,
) {
  if (typeof alias !== "string") return undefined;
  const normalized = alias.trim().toLowerCase();
  return accounts.find((account) => account.alias === normalized);
}
