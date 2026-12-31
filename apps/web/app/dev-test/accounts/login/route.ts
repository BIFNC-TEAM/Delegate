import { NextResponse } from "next/server";

import {
  DELEGATE_DASHBOARD_APP_SESSION_COOKIE,
  DELEGATE_OWNER_AUTH_SESSION_COOKIE,
  LEGACY_DELEGATE_AUTH_SESSION_COOKIE,
  LEGACY_DELEGATE_AUTH_STATE_COOKIE,
  DEV_TEST_OWNER_ACCOUNTS,
  DEV_TEST_AUTH_ISSUER,
  DEV_TEST_ACCOUNTS_FIXTURE,
  createDelegateAuthSession,
  findDevTestAccount,
  isDevTestAccountsEnabled,
  isDevTestAccountsHostAllowed,
  isSameOriginDevTestRequest,
  prisma,
  readDelegateAuthSessionSecret,
  readAccountSessionMode,
  signDelegateAuthSession,
  usesLegacyAccountSessionAuthority,
} from "@delegate/web-data";

export async function POST(request: Request) {
  if (
    !isDevTestAccountsEnabled()
    || !isDevTestAccountsHostAllowed(request, process.env.NEXT_PUBLIC_DASHBOARD_URL)
    || !isSameOriginDevTestRequest(request, process.env.NEXT_PUBLIC_DASHBOARD_URL)
  ) {
    return new NextResponse("Not found", { status: 404 });
  }
  if (!usesLegacyAccountSessionAuthority(readAccountSessionMode())) {
    return NextResponse.json(
      { error: "dev-test account selector currently requires legacy account sessions" },
      { status: 409 },
    );
  }

  const form = await request.formData();
  const account = findDevTestAccount(DEV_TEST_OWNER_ACCOUNTS, form.get("alias"));
  if (!account) return NextResponse.json({ error: "Unknown test account" }, { status: 400 });

  const link = await prisma.ownerIdentityLink.findUnique({
    where: {
      provider_providerSubject: {
        provider: "LOGTO",
        providerSubject: account.subject,
      },
    },
    select: { ownerId: true, issuer: true, metadata: true },
  });
  const expectedOwnerId = `owner_dev_test_${account.alias.slice(-2)}`;
  if (
    !link
    || link.ownerId !== expectedOwnerId
    || link.issuer !== DEV_TEST_AUTH_ISSUER
    || !isFixtureMetadata(link.metadata, "owner")
  ) {
    return NextResponse.json({ error: "Test account is not initialized" }, { status: 503 });
  }

  const session = createDelegateAuthSession({
    actor: "owner",
    issuer: DEV_TEST_AUTH_ISSUER,
    subject: account.subject,
    ownerId: link.ownerId,
    email: account.email,
    ttlSeconds: 60 * 60,
  });
  const response = NextResponse.redirect(
    new URL("/dashboard", process.env.NEXT_PUBLIC_DASHBOARD_URL!),
    303,
  );
  response.headers.set("Cache-Control", "private, no-store");
  const dashboardUrl = new URL(process.env.NEXT_PUBLIC_DASHBOARD_URL!);
  response.cookies.set(DELEGATE_OWNER_AUTH_SESSION_COOKIE, signDelegateAuthSession(session, readDelegateAuthSessionSecret()), {
    httpOnly: true,
    sameSite: "lax",
    secure: dashboardUrl.protocol === "https:",
    path: "/",
    maxAge: session.expiresAt - session.issuedAt,
  });
  response.cookies.delete(DELEGATE_DASHBOARD_APP_SESSION_COOKIE);
  response.cookies.delete(LEGACY_DELEGATE_AUTH_SESSION_COOKIE);
  response.cookies.delete(LEGACY_DELEGATE_AUTH_STATE_COOKIE);
  return response;
}

function isFixtureMetadata(value: unknown, actor: "owner") {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const metadata = value as Record<string, unknown>;
  return metadata.fixture === DEV_TEST_ACCOUNTS_FIXTURE && metadata.actor === actor;
}
