// A version or installment suffix is part of the name. Do not promote a
// shorter, different edition because the rest of the question matches it.
const installment = /^(?:续集|前传|后传|外传|番外篇?|新编|重制版|修订版|第[一二三四五六七八九十\d]+[部季集卷]|[上下][部篇册]|\d+(?!\d))/u;

export function unquotedTitleRelation(focus: string, title: string): "exact" | "different" | null {
  if (!/\p{Script=Han}/u.test(title)) return null;
  const index = focus.indexOf(title);
  if (index >= 0) {
    return /(?:新|旧|新版|旧版)$/u.test(focus.slice(0, index)) || installment.test(focus.slice(index + title.length))
      ? "different" : "exact";
  }
  // Reject an almost identical title instead of letting incidental topic
  // terms select it. Do not score arbitrary individual Han characters.
  if (/^\p{Script=Han}{4,}$/u.test(title)
    && (focus.includes(title.slice(0, -1)) || focus.includes(title.slice(1)))) return "different";
  for (let split = 2; split < title.length; split++) {
    const suffix = title.slice(split);
    if (suffix.match(installment)?.[0] === suffix && focus.includes(title.slice(0, split))) return "different";
  }
  return null;
}
