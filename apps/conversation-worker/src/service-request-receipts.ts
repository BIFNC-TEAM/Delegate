/** Inspect only host-produced status fields, never prose returned in content/reply. */
export function createServiceRequestReceiptGuard() {
  let submitted = false;
  let approved = false;
  let prepared = false;
  function observe(value: unknown) {
    if (Array.isArray(value)) { value.forEach(observe); return; }
    if (!value || typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    if (typeof record.id === "string" && ["initial", "follow_up", "answer"].includes(String(record.mode)) && ["draft", "clarifying"].includes(String(record.status)) && record.payload) prepared = true;
    if (typeof record.id === "string" && record.direction === "visitor_to_owner") {
      if (["pending", "accepted", "rejected", "completed", "disabled"].includes(String(record.status))) submitted = true;
      if (record.status === "accepted") approved = true;
    }
    // Chain nodes intentionally omit status/direction, but carry saved receiver actions.
    if (typeof record.id === "string" && "parentId" in record && typeof record.content === "string") {
      submitted = true;
      const action = (record.reply as { action?: unknown } | null)?.action;
      if (action === "accepted") approved = true;
    }
    if (typeof record.handoffId === "string" && ["created", "reused", "active_request_exists"].includes(String(record.status))) submitted = true;
    for (const key of ["items", "results", "request"]) if (record[key]) observe(record[key]);
  }
  return {
    observe,
    needsPreparation(text: string) {
      return !prepared && /(?:已(?:经)?(?:为您|为你)?(?:准备|生成|整理)(?:好|了)?[\s\S]{0,80}草稿|草稿已(?:经)?(?:准备|生成|整理)(?:好|完成))/i.test(text);
    },
    permits(text: string) {
      if (this.needsPreparation(text)) return false;
      if (/已(?:经|成功)?(?:为您|为你|帮您|帮你)?(?:提交|登记|发布|发起)|(?:提交|登记|发布|发起)(?:了|成功)|已更新(?:申请|为)|申请已(?:经)?更新|(?:request|application) (?:has been |was )?(?:submitted|published|created)/i.test(text) && !submitted) return false;
      if (/已(?:经)?(?:批准|获批)|申请已(?:经)?接受|owner已(?:经)?接受|(?:request|application) (?:has been |was )?approved/i.test(text) && !approved) return false;
      // A handoff registration is never proof that a person has joined.
      if (/真人已(?:经)?(?:加入|接入)|本人已(?:经)?接手|human (?:has )?joined/i.test(text)) return false;
      return true;
    },
  };
}
