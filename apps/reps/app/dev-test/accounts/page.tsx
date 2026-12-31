import { headers } from "next/headers";
import { notFound } from "next/navigation";

import {
  DEV_TEST_REPRESENTATIVE_SLUG,
  DEV_TEST_VISITOR_ACCOUNTS,
  isDevTestAccountsEnabled,
} from "@delegate/web-data";

function isAllowedPageHost(host: string | null) {
  if (!isDevTestAccountsEnabled() || !host || !process.env.NEXT_PUBLIC_REPRESENTATIVE_URL) {
    return false;
  }
  try {
    return new URL(process.env.NEXT_PUBLIC_REPRESENTATIVE_URL).host.toLowerCase()
      === host.toLowerCase();
  } catch {
    return false;
  }
}

export default async function DevTestVisitorAccountsPage() {
  const host = (await headers()).get("host");
  if (!isAllowedPageHost(host)) notFound();

  return (
    <main style={{ maxWidth: 960, margin: "48px auto", padding: "0 24px", fontFamily: "system-ui" }}>
      <h1>dev-test 访客测试账号</h1>
      <p>仅用于 BIFNC 局域网开发测试。选择账号会替换当前 Reps 会话，并返回到 {DEV_TEST_REPRESENTATIVE_SLUG}。</p>
      <p>页面不显示密码、Cookie 或会话凭证。每个账号的身份和会话相互隔离。</p>
      <div style={{ display: "grid", gap: 12, marginTop: 24 }}>
        {DEV_TEST_VISITOR_ACCOUNTS.map((account) => (
          <form key={account.alias} method="post" action="/dev-test/accounts/login" style={{ display: "flex", alignItems: "center", gap: 16, padding: 16, border: "1px solid #ddd", borderRadius: 8 }}>
            <input type="hidden" name="alias" value={account.alias} />
            <div style={{ flex: 1 }}>
              <strong>{account.alias}</strong>
              <div>{account.displayName} · {account.email}</div>
              <small>Representative: {DEV_TEST_REPRESENTATIVE_SLUG}</small>
            </div>
            <button type="submit">选择并登录</button>
          </form>
        ))}
      </div>
    </main>
  );
}

export const dynamic = "force-dynamic";
