const applicationDraft = /(?:服务)?申请(?:的)?草稿/u;
const readyApplicationDraft = [
  /(?:^|[\n。！？!?])\s*(?:[#*>-]+\s*)*(?:服务)?申请(?:的)?草稿(?:如下|[：:]|已(?:经)?(?:准备|生成|整理)(?:好|完成))/u,
  /(?:以下|下面)是(?:您|你)?(?:的)?(?:服务)?申请(?:的)?草稿(?=\s*(?:[，。,:：!！]|$))/u,
  /\b(?:here is|below is) (?:your |the |an? )?(?:service request|application) draft\b/iu,
  /(?:^|\n)\s*(?:[#*>-]+\s*)*(?:service request|application) draft\s*:/iu,
];
const readyDraft = /已(?:经)?(?:为您|为你)?(?:准备|生成|整理)(?:好|了)?[^\n。！？!?]{0,80}?草稿|草稿已(?:经)?(?:准备|生成|整理)(?:好|完成)|(?:以下|下面)是(?:我)?(?:为您|为你)?(?:准备|生成|整理)的[^\n。！？!?]{0,80}?草稿|\b(?:here is|below is) (?:your |the )draft\b/giu;
const unqualifiedDraft = /(?:准备|生成|整理|好|了|的)草稿$|^草稿已|\bdraft$/iu;
const confirmToSubmit = /请(?:您|你)?\s*(?:回复|点击)?\s*[「“"]?确认[」”"]?\s*(?:提交|发布)|\bplease (?:reply to )?confirm (?:to )?(?:submit|publish)\b/iu;

function claimsApplicationDraft(text: string, linkedApplication: boolean) {
  if (readyApplicationDraft.some(pattern => pattern.test(text))) return true;
  for (const [claim] of text.matchAll(readyDraft)) {
    if (applicationDraft.test(claim) || linkedApplication
      || (unqualifiedDraft.test(claim) && confirmToSubmit.test(text))) return true;
  }
  return false;
}

// Ignore only explicit non-assertions in procedural guidance, keeping any
// other status claims in the same sentence subject to the receipt check.
function statusClaims(text: string) {
  return text
    .replace(/不(?:等于|代表|意味着|表示)(?:您的|你的)?(?:该|本次)?(?:维修|报修|服务|退款)?(?:请求|申请|工单)?已(?:经)?(?:获批准?|批准)/gu, " ")
    .replace(/(?:如果|假如|若|如)(?:您|你)?已(?:经)?提交(?:了)?(?:维修|报修|服务|人工)?(?:申请|请求|工单)(?=[，,：:\s])/gu, " ")
    .replace(/提交成功(?:之|以)?后/gu, "提交后");
}

const publishedReference = /((?:^|[。！？；，\n]|目前|当前|现在|现有|在|从)(?=已(?:经)?发布的)|根据|依据|依照|按照?|仅凭|对照|(?:查阅|查找|查看|查|阅读|参考|检索|核对|翻阅|搜索|核查)(?:过|了)?|查到的|可查的)已(?:经)?发布(?=的?(?:[一二三四五六七八九十\d]{1,3}份)?(?:公开)?(?:资料|说明|材料|文档|知识库|《(?![^》\n]{0,64}申请)[^《》\n]{1,64}》)(?!申请|代办|代发))/gu;

/** Inspect only host-produced status fields, never prose returned in content/reply. */
export function createServiceRequestReceiptGuard() {
  let submitted = false;
  let approved = false;
  let prepared = false;
  let missingEntitlement = false;
  function observe(value: unknown) {
    if (Array.isArray(value)) { value.forEach(observe); return; }
    if (!value || typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    if (typeof record.id === "string" && ["initial", "follow_up", "answer"].includes(String(record.mode)) && record.status === "draft" && record.payload) prepared = true;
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
    if (record.handoffId === null && record.status === "entitlement_required") missingEntitlement = true;
    if (typeof record.handoffId === "string" && ["created", "reused", "active_request_exists"].includes(String(record.status))) submitted = true;
    for (const key of ["items", "results", "request"]) if (record[key]) observe(record[key]);
  }
  return {
    observe,
    invalidHandoffExplanation(text: string) {
      if (!missingEntitlement) return false;
      return /请.{0,8}登[录陆]|需要.{0,10}登[录陆]|匿名访客|匿名状态|未登录|sign in|log in|anonymous|entitlement_required/i.test(text)
        || /热线|拨打|客服电话|https?:\/\/|\d[\d -]{7,}\d/i.test(text);
    },
    needsPreparation(text: string, linkedApplication = false) {
      return !prepared && claimsApplicationDraft(text, linkedApplication);
    },
    permits(text: string, linkedApplication = false) {
      if (this.needsPreparation(text, linkedApplication)) return false;
      // In ordinary Q&A “已发布的资料” qualifies the evidence, not an
      // application action. Still scan every other clause for receipt claims.
      const claims = statusClaims(linkedApplication ? text : text.replace(publishedReference, "$1"));
      if (/已(?:经|成功)?(?:为您|为你|帮您|帮你)?(?:提交|登记|发布|发起)|(?:提交|登记|发布|发起)(?:了|成功)|已更新(?:申请|为)|申请已(?:经)?更新|(?:request|application) (?:has been |was )?(?:submitted|published|created)/i.test(claims) && !submitted) return false;
      if (/已(?:经)?(?:批准|获批)|申请已(?:经)?接受|owner已(?:经)?接受|(?:request|application) (?:has been |was )?approved/i.test(claims) && !approved) return false;
      // A handoff registration is never proof that a person has joined.
      if (/真人已(?:经)?(?:加入|接入)|本人已(?:经)?接手|human (?:has )?joined/i.test(text)) return false;
      return true;
    },
  };
}
