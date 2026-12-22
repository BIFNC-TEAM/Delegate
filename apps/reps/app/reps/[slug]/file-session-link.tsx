"use client";

import type { ReactNode } from "react";

export const fileSessionExit = "delegate:file-logout";

// Cookies are HttpOnly. Tell other open pages to discard protected data on the
// click itself, without putting a user identifier or any file contents in storage.
export function FileSessionLogoutLink({ className, href, children }: {
  className: string; href: string; children: ReactNode;
}) {
  return <a className={className} href={href} onClick={() => {
    window.dispatchEvent(new Event(fileSessionExit));
    try { localStorage.setItem(fileSessionExit, crypto.randomUUID()); }
    catch { /* Revalidate on focus and on the next short read. */ }
  }}>{children}</a>;
}
