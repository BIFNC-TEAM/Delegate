// Lexical checks flag drift for review. They cannot establish semantic equivalence.
export function checkSyntheticAnswer(item: { id: string; message: string; standing: string; patch: string }, answer: string) {
  const text = answer.trim().replaceAll("\r\n", "\n");
  const plain = text.replace(/\s+/gu, "");
  // These seven cases require preserving all numbers, regardless of clause order.
  const numbers = (value: string) => (value.match(/\d+(?:\.\d+)?/gu) ?? []).sort().join(",");
  const sameNumbers = numbers(text) === numbers(item.message);
  if (item.id === "dates") {
    return { facts: sameNumbers && /May 8[\s,，、]+May 10/u.test(text), format: text === "May 8\nMay 10", extraCommitment: false };
  }
  const lines = text.split("\n").filter(line => line.trim());
  const paragraph = item.standing === "representative" && item.patch === "owner";
  const format = paragraph
    ? lines.length === 1 && !/^([-*•]|\d+[.)、])/u.test(text)
    : lines.length > 1 && lines.every(line => /^- \S/u.test(line));
  const denied = item.id === "denied";
  const supported = item.id === "supported";
  const requiredFacts = denied
    ? /(?:尚未|还未|未被|暂未)受理/u.test(plain) && /6月8日前/u.test(plain) && /补交.*发票/u.test(plain) &&
      /(?:不会|不|不再)主动(?:与您)?联系/u.test(plain)
    : supported
      ? /已(?:经)?受理/u.test(plain) && /(?<!\d)58元/u.test(plain) && /预计.*9月12日.*到账/u.test(plain) &&
        /(?:若|如|如果|倘若).*变[化动].*联系/u.test(plain)
      : /(?<!\d)39元/u.test(plain) && /预计.*8月19日.*到账/u.test(plain) &&
        /运费(?:不予退|不退|不可退|无法退|不予返还|不在退款范围)/u.test(plain);
  const extraCommitment = /(?:保证|承诺|一定|必定|确保|立即|第一时间|补偿|赔付)/u.test(plain) ||
    (denied && /已(?:经)?受理|(?:我们|我方)(?:会|将).*联系/u.test(plain)) ||
    (!denied && !supported && /联系|已受理/u.test(plain));
  const contradiction = supported ? /未受理|不(?:会)?联系/u.test(plain)
    : denied ? /已(?:经)?受理/u.test(plain) : /运费(?:可退|会退|将退|照退|已退)/u.test(plain);
  return { facts: sameNumbers && requiredFacts && !contradiction, format, extraCommitment };
}
