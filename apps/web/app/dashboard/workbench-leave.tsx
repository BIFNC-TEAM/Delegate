"use client";

import { useEffect } from "react";

export function WorkbenchLeave({slug, dirty, price, busy}: {
  slug: string; dirty: boolean; price: boolean; busy: boolean;
}) {
  useEffect(() => {
    if (!dirty && !price && !busy) return;
    const unload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    const click = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey ||
          event.shiftKey || event.altKey || !(event.target instanceof Element)) return;
      const link = event.target.closest<HTMLAnchorElement>("a[href]");
      if (!link || link.target === "_blank" || link.hasAttribute("download")) return;
      const target = new URL(link.href);
      if (target.origin !== location.origin || target.pathname !== location.pathname) return;
      const params = target.searchParams;
      if (params.get("view") === "representatives" && params.get("rep") === slug &&
          params.get("repSection") === "setup") return;
      const changes = [dirty && "代理草稿", price && "价格设置"].filter(Boolean).join("和");
      if (busy) window.alert("正在保存或上传，请稍后再离开。");
      else if (window.confirm(changes + "尚未保存。确定放弃修改并离开？")) return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("beforeunload", unload);
    document.addEventListener("click", click, true);
    return () => {
      window.removeEventListener("beforeunload", unload);
      document.removeEventListener("click", click, true);
    };
  }, [slug, dirty, price, busy]);
  return null;
}
