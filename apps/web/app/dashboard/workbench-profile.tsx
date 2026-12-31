"use client";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { Upload } from "lucide-react";
import { WorkbenchDialog } from "./workbench-dialog";
import type { OwnerSettingsSnapshot } from "@delegate/web-data/owner-settings";

const profileUrl = "/api/dashboard/account-profile?workbench=1";
export type WorkbenchAccount = Pick<NonNullable<OwnerSettingsSnapshot["profile"]>, "displayName" | "accountName" | "version">;
type Portrait = { avatar: string | null; local?: boolean; username?: string };
const Context = createContext<{ open: () => void; nickname: string; avatar: string | null } | null>(null);
export function useAccountNickname(){return useContext(Context)?.nickname}
export function AccountEdit({ fallback }: { fallback: string }) {
  const account = useContext(Context);
  return (
    <>
      <strong>{account?.nickname || fallback}</strong>
      <button type="button" className="d-button d-ghost" onClick={account?.open}>
        修改
      </button>
    </>
  );
}
export function AccountButton({ loginHref }: { loginHref?: string | undefined }) {
  const account = useContext(Context)!;
  if (loginHref)
    return (
      <a className="d-owner d-account-owner" href={loginHref}>
        登录账户
      </a>
    );
  return (
    <button
      className="d-owner d-account-owner"
      type="button"
      aria-label="修改账号资料"
      onClick={account.open}
    >
      {account.avatar ? (
        <img className="d-avatar" alt="" src={account.avatar} />
      ) : (
        <span className="d-avatar">{Array.from(account.nickname)[0]}</span>
      )}
      <span className="d-account-name">
        <strong>{account.nickname}</strong>
        <span className="d-muted">Owner</span>
      </span>
      <span aria-hidden="true">⚙</span>
    </button>
  );
}
export function WorkbenchProfile({
  label,
  initial,
  children,
  logoutHref,
}: {
  label: string;
  initial?: WorkbenchAccount | undefined;
  children: ReactNode;
  logoutHref?: string | undefined;
}) {
  const [account, setAccount] = useState<WorkbenchAccount | undefined>(initial),
    [open, show] = useState(false),
    [portrait, setPortrait] = useState<Portrait>();
  useEffect(() => {
    if (initial) setAccount(current => !current || initial.version > current.version ? initial : current);
  }, [initial]);
  const nickname = account?.displayName || label;
  useEffect(() => {
    const c = new AbortController();
    fetch(profileUrl, { signal: c.signal, cache: "no-store" })
      .then(async (r) => {
        if (r.ok) {
          const data = await r.json();
          if (!c.signal.aborted) setPortrait(data);
        }
      })
      .catch(() => {});
    return () => c.abort();
  }, []);
  return (
    <Context.Provider value={{ nickname, avatar: portrait?.avatar ?? null, open: () => show(true) }}>
      {children}
      {open && (
        <ProfileForm
          close={() => show(false)}
          initial={account}
          saved={setAccount}
          portrait={portrait}
          setPortrait={setPortrait}
          logoutHref={logoutHref}
        />
      )}
    </Context.Provider>
  );
}
function ProfileForm({
  close,
  initial,
  saved,
  portrait,
  setPortrait,
  logoutHref,
}: {
  close: () => void;
  initial: WorkbenchAccount | undefined;
  saved: (v: WorkbenchAccount | undefined) => void;
  portrait: Portrait | undefined;
  setPortrait: (p: Portrait) => void;
  logoutHref: string | undefined;
}) {
  const [profile, setProfile] = useState(initial),
    [name, rename] = useState(initial?.displayName ?? ""),
    [busy, setBusy] = useState(false),
    [error, fail] = useState(""),
    [retry, setRetry] = useState(0);
  const [file, choose] = useState<File | null>(),
    [preview, setPreview] = useState("");
  useEffect(() => {
    if (profile) return;
    const c = new AbortController();
    fail("");
    // A cancelled mount (including development Strict Mode) needs no request.
    queueMicrotask(async () => {
      if (c.signal.aborted) return;
      try {
        const response = await fetch("/api/dashboard/settings", { signal: c.signal, cache: "no-store" });
        if (!response.ok) throw Error();
        const { profile: latest } = await response.json();
        if (!latest) throw Error();
        if (c.signal.aborted) return;
        setProfile(latest);
        rename(latest.displayName);
        saved(latest);
      } catch {
        if (!c.signal.aborted) fail("无法读取账号资料，请重试。");
      }
    });
    return () => c.abort();
  }, [profile, retry, saved]);
  useEffect(() => {
    if (!file) {
      setPreview("");
      return;
    }
    const object = URL.createObjectURL(file);
    setPreview(object);
    return () => URL.revokeObjectURL(object);
  }, [file]);
  const avatar = file === undefined ? portrait?.avatar : preview;
  async function save() {
    if (!profile || busy) return;
    if (!name.trim() || name.trim().length > 80) return fail("请输入 1～80 个字符的昵称。");
    setBusy(true);
    fail("");
    let renamed = false;
    try {
      if (name.trim() !== profile.displayName) {
        const id = crypto.randomUUID();
        const response = await fetch("/api/dashboard/settings", {
          method: "PATCH",
          headers: { "Content-Type": "application/json", "Idempotency-Key": id, "X-Request-Id": id },
          body: JSON.stringify({
            section: "profile",
            profile: { displayName: name.trim(), expectedVersion: profile.version },
          }),
        });
        if (response.status === 409) saved(undefined);
        if (!response.ok)
          return fail(
            response.status === 409 ? "资料已在其他窗口更新，请关闭后重新打开。" : "昵称未保存，请重试。",
          );
        const data = await response.json();
        setProfile(data.profile);
        saved(data.profile);
        renamed = true;
      }
      if (file !== undefined) {
        const form = new FormData();
        if (file) form.set("avatar", file);
        const response = await fetch(
          profileUrl,
          file
            ? { method: "POST", body: form }
            : {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ avatar: null }),
              },
        );
        if (!response.ok)
          return fail(
            (renamed ? "昵称已保存。" : "") +
              (response.status === 503 ? "头像服务不可用，请稍后重试。" : "头像未保存，请检查图片或重试。"),
          );
        setPortrait(await response.json());
      }
      close();
    } catch {
      saved(undefined);
      fail((renamed ? "昵称已保存。" : "") + "未确认保存结果，请重新打开核对。");
    } finally {
      setBusy(false);
    }
  }
  return (
    <WorkbenchDialog
      title="账号资料"
      onClose={close}
      busy={busy}
      footer={
        <>
          {logoutHref && (
            <form method="post" action={logoutHref} style={{ marginRight: "auto" }}>
              <button className="d-button d-ghost" disabled={busy}>
                退出登录
              </button>
            </form>
          )}
          <button className="d-button" disabled={busy} onClick={close}>
            取消
          </button>
          <button className="d-button d-primary" disabled={busy || !profile} onClick={save}>
            {busy ? "保存中…" : "保存资料"}
          </button>
        </>
      }
    >
      {profile ? (
        <fieldset disabled={busy} className="d-basic-fieldset">
          <div className="d-avatar-editor">
            <div className="d-avatar-editor-row">
              {avatar ? (
                <img className="d-avatar-upload-preview" alt="创建者头像" src={avatar} />
              ) : (
                <span className="d-avatar-upload-preview">{Array.from(name.trim())[0] || "创"}</span>
              )}
              <div>
                <strong>创建者头像</strong>
                <div className="d-row">
                  <label className="d-button">
                    <Upload size={16} />
                    {avatar ? "更换头像" : "上传头像"}
                    <input
                      hidden
                      type="file"
                      accept="image/jpeg,image/png,image/webp"
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        e.target.value = "";
                        if (!f) return;
                        if (
                          !["image/jpeg", "image/png", "image/webp"].includes(f.type) ||
                          !f.size ||
                          f.size > 5242880
                        )
                          return fail("请选择 5 MB 以内的 JPG、PNG 或 WebP 图片。");
                        fail("");
                        choose(f);
                      }}
                    />
                  </label>
                  {avatar && (
                    <button className="d-button" onClick={() => choose(null)}>
                      移除头像
                    </button>
                  )}
                </div>
                <p className="d-help">
                  JPG、PNG、WebP · 最大 5 MB{portrait?.local ? " · 仅保存在本机工作台" : ""}
                </p>
              </div>
            </div>
          </div>
          <label className="d-field">
            昵称
            <input value={name} maxLength={80} required onChange={(e) => rename(e.target.value)} />
          </label>
          <p className="d-help">修改昵称会同步到各对外代理的草稿，已发布版本不变。</p>
          <div className="d-profile-login">
            <span>{portrait?.username ? "登录用户名" : "账号名称"}</span>
            <strong>{portrait?.username || profile.accountName || "暂未提供"}</strong>
          </div>
        </fieldset>
      ) : (
        !error && "正在读取…"
      )}
      {error && (
        <p role="alert">
          {error}
          {!profile && (
            <button className="d-button" onClick={() => setRetry((v) => v + 1)}>
              重试
            </button>
          )}
        </p>
      )}
    </WorkbenchDialog>
  );
}
