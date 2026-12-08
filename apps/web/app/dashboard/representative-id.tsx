import { WorkbenchIcon } from "./representative-workbench";

export function RepresentativeId({ slug, name, result, onCopy }: { slug: string; name: string; result: boolean | null; onCopy: (ok: boolean) => void }) {
  return (
    <div className="d-agent-id">
      <span className="d-agent-id-label">ID</span>
      <code>{slug}</code>
      <button
        className="d-button d-ghost d-id-copy"
        aria-label={`复制 ${name} 的 ID`}
        type="button"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(slug);
            onCopy(true);
          } catch {
            onCopy(false);
          }
        }}
      >
        <WorkbenchIcon name="copy" />
      </button>
      <span
        className={result === false ? "d-id-feedback is-error" : "d-id-feedback"}
        aria-live="polite"
      >
        {result !== null && (result ? "已复制" : "未能自动复制，请选中 ID 手动复制。")}
      </span>
    </div>
  );
}
