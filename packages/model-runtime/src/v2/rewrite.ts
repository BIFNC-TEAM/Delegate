// Only inspect self-contained rewrites. A guide can prescribe a heading or tone,
// but it cannot supply a new case status or a promise on the sender's behalf.
const rewriteRequest = /改写|润色|改得|改成|重写|优化措辞|\b(?:rewrite|polish|rephrase|edit|improve the wording)\b/iu;
const expandedTask = /(?<!不要|请勿|无需|别|不)(?:补充|加上|添加|扩写|续写)|(?<!do not |never )\b(?:add|include|expand|continue)\b/iu;
// Negation belongs to the individual “受理了” occurrence. A later affirmative
// in the same draft still needs support from the source.
const acceptance = /(?:已(?:经)?(?:被|为您|成功)?受理|(?<!(?:[未没不]|没有|没法|不能|不会|无法)[再予]?)受理了|\b(?:has been|was|is) accepted\b|\bwe(?:'ve| have)? accepted\b)/iu;
const processing = /已(?:经)?(?:为您|为你|成功)?办理/u;
const approval = /(?:已(?:经)?(?:获批|批准|审核通过|通过审核)|\b(?:has been|was|is) approved\b|\bwe(?:'ve| have)? approved\b)/iu;
const followUp = /(?<![不未怎社])(?:将会|会|将)(?:再|另行|主动|及时|尽快|第一时间|再次|直接|通过电话|与您|跟您|和您){0,4}(?:联系您|联系你|联系(?!人|方式|地址|电话)|通知您|告知您|回电|跟进|回复您)|\bwe(?:['’]ll| will) (?:also |promptly )?(?:contact you|get back to you|notify you|follow up|reach out|keep you updated)\b/iu;

export function unsupportedRewriteClaim(request: string, draft: string): boolean {
  const boundary = request.search(/[:：\n]/u);
  if (boundary < 1) return false;
  const instruction = request.slice(0, boundary);
  if (!rewriteRequest.test(instruction) || expandedTask.test(instruction)) return false;
  const source = request.slice(boundary + 1).trim();
  return !!source && [acceptance, processing, approval, followUp].some(claim => claim.test(draft) && !claim.test(source));
}

export const REWRITE_FEEDBACK = "A status or follow-up promise in your rewrite is unsupported. Rewrite again using only facts from the original source text. Remove unsupported claims, retain the specified format and all qualifiers. Return only the corrected answer. Do not call tools.";
