import { notFound } from "next/navigation";
import { headers } from "next/headers";

import {
  DEV_TEST_OWNER_ACCOUNTS,
  isDevTestAccountsEnabled,
  prisma,
} from "@delegate/web-data";

function isAllowedPageHost(host: string | null) {
  if (!isDevTestAccountsEnabled() || !host || !process.env.NEXT_PUBLIC_DASHBOARD_URL) {
    return false;
  }
  try {
    return new URL(process.env.NEXT_PUBLIC_DASHBOARD_URL).host.toLowerCase()
      === host.toLowerCase();
  } catch {
    return false;
  }
}

export default async function DevTestOwnerAccountsPage() {
  const host = (await headers()).get("host");
  if (!isAllowedPageHost(host)) notFound();

  const accounts = await Promise.all(
    DEV_TEST_OWNER_ACCOUNTS.map(async (account) => {
      const link = await prisma.ownerIdentityLink.findUnique({
        where: {
          provider_providerSubject: {
            provider: "LOGTO",
            providerSubject: account.subject,
          },
        },
        select: {
          issuer: true,
          owner: {
            select: {
              displayName: true,
              representatives: {
                where: { slug: `dev-test-owner-${account.alias.slice(-2)}` },
                select: { slug: true },
              },
            },
          },
        },
      });
      return {
        ...account,
        ready: Boolean(link?.owner && link.issuer),
        ownerName: link?.owner.displayName ?? account.displayName,
        representativeSlug: link?.owner.representatives[0]?.slug
          ?? `dev-test-owner-${account.alias.slice(-2)}`,
      };
    }),
  );

  return (
    <main style={{ maxWidth: 960, margin: "48px auto", padding: "0 24px", fontFamily: "system-ui" }}>
      <h1>dev-test Owner 测试账号</h1>
      <p>仅用于 BIFNC 局域网开发测试。选择账号会替换当前 Dashboard 会话。</p>
      <p>页面不显示密码或会话凭证。访客账号请打开 Reps 的同路径入口。</p>
      <div style={{ display: "grid", gap: 12, marginTop: 24 }}>
        {accounts.map((account) => (
          <form key={account.alias} method="post" action="/dev-test/accounts/login" style={{ display: "flex", alignItems: "center", gap: 16, padding: 16, border: "1px solid #ddd", borderRadius: 8 }}>
            <input type="hidden" name="alias" value={account.alias} />
            <div style={{ flex: 1 }}>
              <strong>{account.alias}</strong>
              <div>{account.ownerName} · {account.email}</div>
              <small>Representative: {account.representativeSlug}</small>
            </div>
            <span>{account.ready ? "已准备" : "未初始化"}</span>
            <button type="submit" disabled={!account.ready}>选择并登录</button>
          </form>
        ))}
      </div>
    </main>
  );
}

export const dynamic = "force-dynamic";
