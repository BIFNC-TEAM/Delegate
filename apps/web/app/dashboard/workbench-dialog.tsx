"use client";
import { useEffect, useId, useRef, type ReactNode } from "react";
import { X } from "lucide-react";
import "./representative-advanced.css";

export function WorkbenchDialog({
  title,
  children,
  footer,
  onClose,
  busy = false,
  drawer = false,
}: {
  title: string;
  children: ReactNode;
  footer: ReactNode;
  onClose: () => void;
  busy?: boolean;
  drawer?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null),
    id = useId();
  useEffect(() => {
    const node = ref.current!;
    node.showModal();
    return () => node.close();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-labelledby={id}
      className={"d-modal d-workbench-dialog" + (drawer ? " d-execution-drawer" : "")}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
    >
      <header className="d-modal-head">
        <h2 id={id}>{title}</h2>
        <button
          type="button"
          className="d-button d-ghost"
          aria-label="关闭"
          disabled={busy}
          onClick={onClose}
        >
          <X size={17} />
        </button>
      </header>
      <div className="d-modal-body">{children}</div>
      <footer className="d-modal-footer">{footer}</footer>
    </dialog>
  );
}
