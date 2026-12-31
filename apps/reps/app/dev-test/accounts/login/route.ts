import { cookies } from "next/headers";
import { NextResponse } from "next/server";

import {
  DELEGATE_AUDIENCE_AUTH_SESSION_COOKIE,
  DELEGATE_AUDIENCE_AUTH_STATE_COOKIE,
  DELEGATE_REPRESENTATIVES_APP_SESSION_COOKIE,
  LEGACY_DELEGATE_AUTH_SESSION_COOKIE,
  LEGACY_DELEGATE_AUTH_STATE_COOKIE,
  DEV_TEST_AUTH_ISSUER,
  DEV_TEST_ACCOUNTS_FIXTURE,
  DEV_TEST_REPRESENTATIVE_SLUG,
  DEV_TEST_VISITOR_ACCOUNTS,
  buildDelegateDevAuthProfile,
  createDelegateAuthSession,
  findDevTestAccount,
  getPublicRepresentativeRuntime,
  isDevTestAccountsEnabled,
  isDevTestAccountsHostAllowed,
  isSameOriginDevTestRequest,
  isDelegateAuthPersistenceUnavailableError,
  readDelegateAuthSessionSecret,
  readAccountSessionMode,
  prisma,
  resolveWebAudienceContact,
  signDelegateAuthSession,
  usesLegacyAccountSessionAuthority,
} from "@delegate/web-data";

import {
  getPublicChatCookieName,
  PUBLIC_CHAT_COOKIE_MAX_AGE_SECONDS,
  readPublicChatSessionState,
  shouldUseSecurePublicChatCookie,
  writePublicChatSessionState,
} from "../../../reps/[slug]/public-chat";
import { bindPublicAudienceAuthProfile } from "../../../reps/[slug]/public-auth-binding";
import { getRepresentativeAuthCookiePath } from "../../../reps/[slug]/public-auth";

export async function POST(request: Request) {
  if (
    !isDevTestAccountsEnabled()
    || !isDevTestAccountsHostAllowed(request, process.env.NEXT_PUBLIC_REPRESENTATIVE_URL)
    || !isSameOriginDevTestRequest(request, process.env.NEXT_PUBLIC_REPRESENTATIVE_URL)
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
  const account = findDevTestAccount(DEV_TEST_VISITOR_ACCOUNTS, form.get("alias"));
  if (!account) return NextResponse.json({ error: "Unknown test account" }, { status: 400 });

  const runtime = await getPublicRepresentativeRuntime(DEV_TEST_REPRESENTATIVE_SLUG);
  if (runtime.status !== "available") {
    return NextResponse.json({ error: "Test representative is unavailable" }, { status: 503 });
  }
  const setup = runtime.setup;
  const cookieStore = await cookies();
  let sessionState = readPublicChatSessionState({
    representativeSlug: DEV_TEST_REPRESENTATIVE_SLUG,
    cookieValue: cookieStore.get(getPublicChatCookieName(DEV_TEST_REPRESENTATIVE_SLUG))?.value,
  });
  const contact = await resolveWebAudienceContact({
    representativeId: setup.id,
    representativeSlug: DEV_TEST_REPRESENTATIVE_SLUG,
    audienceId: sessionState.audienceId,
  });
  if (!contact.audienceIdentityId) {
    return NextResponse.json({ error: "Audience identity is unavailable" }, { status: 503 });
  }

  const profile = buildDelegateDevAuthProfile({
    actor: "audience",
    issuer: DEV_TEST_AUTH_ISSUER,
    subject: account.subject,
    email: account.email,
    name: account.displayName,
    representativeSlug: DEV_TEST_REPRESENTATIVE_SLUG,
    audienceId: sessionState.audienceId,
  });
  profile.metadata = {
    ...(profile.metadata && typeof profile.metadata === "object" && !Array.isArray(profile.metadata)
      ? profile.metadata
      : {}),
    fixture: DEV_TEST_ACCOUNTS_FIXTURE,
    alias: account.alias,
    accountKind: "visitor",
  };
  const expectedAudienceIdentity = await prisma.audienceIdentity.findUnique({
    where: { audienceKey: `web:aud_devtest_${account.alias.slice(-2)}` },
    select: { id: true, status: true, mergedIntoId: true },
  });
  const expectedIdentityLink = await prisma.identityLink.findUnique({
    where: {
      provider_issuer_providerSubject: {
        provider: "LOGTO",
        issuer: DEV_TEST_AUTH_ISSUER,
        providerSubject: account.subject,
      },
    },
    select: { audienceIdentityId: true, metadata: true, revokedAt: true },
  });
  if (
    !expectedAudienceIdentity
    || expectedAudienceIdentity.status !== "REGISTERED"
    || expectedAudienceIdentity.mergedIntoId
    || !expectedIdentityLink
    || expectedIdentityLink.revokedAt
    || expectedIdentityLink.audienceIdentityId !== expectedAudienceIdentity.id
    || !isFixtureMetadata(expectedIdentityLink.metadata)
  ) {
    return NextResponse.json({ error: "Test visitor account is not initialized" }, { status: 503 });
  }
  let audienceIdentityId = contact.audienceIdentityId;
  try {
    const binding = await bindPublicAudienceAuthProfile({
      representativeId: setup.id,
      representativeSlug: DEV_TEST_REPRESENTATIVE_SLUG,
      initialAudienceIdentityId: contact.audienceIdentityId,
      sessionState,
      profile,
    });
    audienceIdentityId = binding.audienceIdentityId;
    sessionState = binding.sessionState;
  } catch (error) {
    if (!isDelegateAuthPersistenceUnavailableError(error)) throw error;
    return NextResponse.json({ error: "Audience account persistence is unavailable" }, { status: 503 });
  }

  const authSession = createDelegateAuthSession({
    actor: "audience",
    issuer: profile.issuer,
    subject: profile.subject,
    audienceIdentityId,
    audienceId: sessionState.audienceId,
    email: profile.email ?? null,
    ttlSeconds: 60 * 60,
  });
  const response = NextResponse.redirect(
    new URL(
      `/reps/${DEV_TEST_REPRESENTATIVE_SLUG}#chat`,
      process.env.NEXT_PUBLIC_REPRESENTATIVE_URL!,
    ),
    303,
  );
  response.headers.set("Cache-Control", "private, no-store");
  const secure = shouldUseSecurePublicChatCookie(request);
  const cookiePath = getRepresentativeAuthCookiePath(DEV_TEST_REPRESENTATIVE_SLUG);
  response.cookies.set(DELEGATE_AUDIENCE_AUTH_SESSION_COOKIE, signDelegateAuthSession(authSession, readDelegateAuthSessionSecret()), {
    httpOnly: true,
    sameSite: "lax",
    secure,
    path: cookiePath,
    maxAge: authSession.expiresAt - authSession.issuedAt,
  });
  response.cookies.set(getPublicChatCookieName(DEV_TEST_REPRESENTATIVE_SLUG), writePublicChatSessionState({ representativeSlug: DEV_TEST_REPRESENTATIVE_SLUG, state: sessionState }), {
    httpOnly: true,
    sameSite: "lax",
    secure,
    maxAge: PUBLIC_CHAT_COOKIE_MAX_AGE_SECONDS,
    path: cookiePath,
  });
  for (const name of [
    DELEGATE_AUDIENCE_AUTH_STATE_COOKIE,
    LEGACY_DELEGATE_AUTH_SESSION_COOKIE,
    LEGACY_DELEGATE_AUTH_STATE_COOKIE,
  ]) {
    response.cookies.set(name, "", {
      httpOnly: true,
      sameSite: "lax",
      secure,
      path: cookiePath,
      maxAge: 0,
    });
  }
  response.cookies.delete(DELEGATE_REPRESENTATIVES_APP_SESSION_COOKIE);
  return response;
}

function isFixtureMetadata(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const metadata = value as Record<string, unknown>;
  return metadata.fixture === DEV_TEST_ACCOUNTS_FIXTURE && metadata.actor === "audience";
}
