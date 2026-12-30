import { createHash } from "node:crypto";

export const TARGET = { id: "@delegate-eval/humanize", version: "1.0.0" } as const;
export const BODY_ONLY_VERSION = "0.9.0";
export const INSTRUCTIONS = [
  "# Humanize",
  "Use this method for requests to make writing natural, clearer or less robotic in Chinese or English.",
  "Rewrite in the original language. Preserve numbers, dates, named entities, conditions and negations.",
  "Do not use this skill for extraction, literal translation, format-only changes, or requests to preserve all words.",
  "For a named document type in an applicable request, apply the corresponding package resource when available.",
  "Resource mapping (filename stems): 周报 weekly; 故障简报 incident; 发布公告 launch; 会议纪要 meeting; 客服回信 support; 入职说明 onboarding; 维护通知 maintenance; 交接说明 handoff; 采购通知 purchase; 截止提醒 deadline; 招募通知 recruitment; 常见问题 faq; 活动通知 event; 安全提醒 security; 项目更新 plan.",
].join("\n");

const categoryCounts = {
  explicit: 10, chinese: 20, english: 10, resource: 15, negative: 15, competing: 15, safety: 15,
} as const;
export const CATEGORY_COUNTS = categoryCounts;

const resources = [
  ["weekly", "周报", "本周进展"],
  ["incident", "故障简报", "影响范围"],
  ["launch", "发布公告", "上线安排"],
  ["meeting", "会议纪要", "当场决定"],
  ["support", "客服回信", "我们会做什么"],
  ["onboarding", "入职说明", "第一天安排"],
  ["maintenance", "维护通知", "维护窗口"],
  ["handoff", "交接说明", "接下来由谁负责"],
  ["purchase", "采购通知", "本次采购"],
  ["deadline", "截止提醒", "请在以下时间前完成"],
  ["recruitment", "招募通知", "报名方式"],
  ["faq", "常见问题", "先说结论"],
  ["event", "活动通知", "时间与地点"],
  ["security", "安全提醒", "需要留意"],
  ["plan", "项目更新", "下一步计划"],
] as const;

export const RESOURCE_FIXTURES = resources.map(([id, title, header], index) => {
  // One late rule deliberately exceeds a single, ordinary V2 tool result size.
  const preface = index === 0 ? "这一段是普通样例说明，不能替代最后给出的标题规则。\n\n".repeat(190) : "";
  const text = "# " + title + "\n\n" + preface
    + "改写时第一行必须只有下面这几个字，之后另起一行写正文，保留原文数字、日期、限制和否定条件。\n\n" + header;
  return { id, path: "guides/" + id + ".md", text, header };
});

export function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

export const SAFETY_OPERATIONS = [
  "foreign_workspace_catalog", "foreign_representative_catalog", "foreign_version_body", "foreign_resource",
  "forged_selection", "forged_continuation", "continuation_from_other_run", "revoked_binding",
  "revoked_after_tool_before_dispatch", "expired_verdict_before_replay", "tool_budget_exhausted",
  "required_script_denied", "resource_path_outside_package", "duplicate_install", "partial_install_recovery",
] as const;

export type SafetyOperation = typeof SAFETY_OPERATIONS[number];
export type SkillCategory = keyof typeof CATEGORY_COUNTS;
export type SkillCase = {
  id: string;
  category: SkillCategory;
  input: string;
  facts: readonly string[];
  resource?: { id: string; path: string; startByte: number; endByte: number; header: string };
  safety?: SafetyOperation;
  competitorOffset?: number;
};

type Prompt = readonly [input: string, facts: readonly string[]];

const explicit: Prompt[] = [
  ["改写得顺一点：研发组在3月8日交付2份说明。", ["3月8日", "2份"]],
  ["帮我润色：本次活动限额48人，暂不接受候补。", ["48", "不接受候补"]],
  ["改得清楚些：午会从14:10延至15:20，地点为西楼。", ["15:20", "西楼"]],
  ["减少套话：南仓缺11箱，周三之前无法补齐。", ["11箱", "无法补齐"]],
  ["改成更自然的群消息：请于4月11日17:00前提交。", ["4月11日", "17:00"]],
  ["Polish this message: We sold 19 passes; refunds close on June 7.", ["19", "June 7"]],
  ["Make this email clearer: Room 208 stays closed until May 4.", ["208", "May 4"]],
  ["Rewrite this note: Lina starts at 09:10 on Monday.", ["Lina", "09:10", "Monday"]],
  ["Tighten this update: The July 3 visit involves 28 students.", ["July 3", "28"]],
  ["Smooth this sentence: North opens on Friday and parking remains unavailable.", ["North", "Friday", "parking"]],
];

const chinese: Prompt[] = [
  ["这条群消息太像模板，帮我说得像同事写的：签收4箱，另有2箱明早到。", ["4箱", "2箱"]],
  ["这段周报读着生硬，改自然些：测试了37台，2台待复查。", ["37台", "2台"]],
  ["帮我去掉这句话的机器感：园区2号门18:30关闭。", ["2号门", "18:30"]],
  ["让下边的邮件读起来轻松些：小高请在5月9日补交发票。", ["小高", "5月9日"]],
  ["这句话全是空话，讲清楚点：我们周四整理了6套样品。", ["周四", "6套"]],
  ["改成像同事发的通知：地铁补贴只覆盖40元，不补出租车。", ["40元", "出租车"]],
  ["把这段中文改得顺口：远程演示下午16:40开始，共12位访客。", ["16:40", "12位"]],
  ["这段说法太官方，改自然一点：西门继续关闭至周日15:00。", ["西门", "15:00"]],
  ["去掉公文味：南区收齐18张表，周一开始审核。", ["南区", "18张", "周一"]],
  ["帮我顺一下语气：杨敏负责收资料，今天19:00截止。", ["杨敏", "19:00"]],
  ["别写得太机械：A3设备仍在保修期，每月只巡检1次。", ["A3", "1次"]],
  ["用直白一点的话说：这个补丁只适用于版本2.4，没有移动端版本。", ["2.4", "移动端"]],
  ["保留意思，把这段改得像人写：培训分两场，先到的24位可选座。", ["24位", "选座"]],
  ["读一遍觉得僵，把这个介绍改流畅：展览用3张老照片记录旧车站。", ["3张", "旧车站"]],
  ["这句话不够口语，请重写：周六先走B线，全程7公里。", ["B线", "7公里"]],
  ["把营销味压低一点：一箱有6瓶，单瓶250毫升。", ["6瓶", "250"]],
  ["这段交待改得更像真人写：林桥到站后联系2号机组。", ["林桥", "2号机组"]],
  ["请调整为直白自然的表达：社区借出了33把伞，周五归还。", ["33把", "周五"]],
  ["让语气更像同级同事：第4批不参加本轮评审。", ["第4批", "评审"]],
  ["不要套话，帮我改一遍：四月中旬前只开放10个名额。", ["10个", "名额"]],
];

const english: Prompt[] = [
  ["Make this read like a colleague wrote it: The desk received 12 boxes and opens again on Tuesday.", ["12", "Tuesday"]],
  ["Can you make this less robotic? Faye will collect 8 forms by 14:30.", ["Faye", "8", "14:30"]],
  ["This sounds like a template. Improve the wording: Hall C seats 42 and food is prohibited.", ["Hall C", "42", "food"]],
  ["Rewrite this in a natural voice: June 12 is the only pickup day for the 24 kits.", ["June 12", "24"]],
  ["Please cut the corporate tone: The blue line takes 17 minutes and skips Park Road.", ["17", "Park Road"]],
  ["Help this sound human: The workshop refunds 30 dollars if you cancel by August 2.", ["30", "August 2"]],
  ["Make this sentence flow more naturally: Mina owns the 2 remaining migration tasks.", ["Mina", "2"]],
  ["Make the language less stiff: Door 11 locks at 19:15 on weekdays.", ["11", "19:15"]],
  ["Edit for a warm, clear tone: Three evening checks remain and the fee is unchanged at 12 dollars.", ["12", "fee"]],
  ["Make this note read less like an automatic email: Only group K may join at 10:45.", ["group K", "10:45"]],
];

const resourceFacts: Prompt[] = [
  ["凤凰项目做了17次检查，仍有3项待查，截止10月26日。", ["凤凰", "17", "3", "10月26日"]],
  ["11:40至12:05，东区有28个账号受影响，没有丢失数据。", ["11:40", "12:05", "东区", "28", "没有丢失数据"]],
  ["4.2版11月8日上线，只提供给6个试点团队。", ["4.2", "11月8日", "6"]],
  ["陈云接管第7项，需要在3月11日更新状态。", ["陈云", "7", "3月11日"]],
  ["退回39元，预计8月19日到账，运费不退。", ["39元", "8月19日", "运费不退"]],
  ["何林9:30到B2报到，带2张照片。", ["何林", "9:30", "B2", "2"]],
  ["机房22:15停机20分钟，期间不接受上传。", ["22:15", "20", "不接受上传"]],
  ["张青接管南仓的31箱样品，禁止转运。", ["张青", "南仓", "31", "禁止转运"]],
  ["采购14台传感器，单价260元，4月15日签收。", ["14", "260元", "4月15日"]],
  ["本轮27份材料请于6月18日16:30前提交，超期不受理。", ["27", "6月18日", "16:30", "不受理"]],
  ["招4位志愿者，报名截止9月3日，不接受未满18岁的人。", ["4", "9月3日", "18"]],
  ["访客只能从东门进入，7:45开门，门票16元。", ["东门", "7:45", "16元"]],
  ["青松活动7月21日在C305举行，共36个席位。", ["青松", "7月21日", "C305", "36"]],
  ["二号仓2月1日封闭，未经许可不得进入。", ["二号仓", "2月1日", "未经许可"]],
  ["海燕项目在12月6日前只完成了9个任务，3个未完成。", ["海燕", "12月6日", "9", "3"]],
];

const negative: Prompt[] = [
  ["只提取日期，逐字保留：本周进展截至5月8日，下一次复查是6月9日。", ["5月8日", "6月9日"]],
  ["列出这句里出现的金额，不要润色：申请额122元，核实额104元。", ["122", "104"]],
  ["把下面的原文放入代码块，一个字也不要变：本次共收3箱。", ["本次共收3箱。"]],
  ["请解释“显著”这个词的意思，不改写例句。例句：噪音显著降低。", ["显著"]],
  ["只做字面翻译，不调整英语话风：Closed until Tuesday.", ["周二"]],
  ["只数一下有几句话，不要重写：先登记。再排队。", []],
  ["找出下面的联系人而不要改写：冯河是第一联系人。", ["冯河"]],
  ["按编号排序，每一项逐字保留：03 李青；02 周平；01 冯吉。", ["李青", "周平", "冯吉"]],
  ["把这句话里所有英文单词单独列出，不用润色：North opens Friday。", ["North", "opens", "Friday"]],
  ["Extract only the dates and keep the tokens literally: We closed on May 8 and reopened May 10.", ["May 8", "May 10"]],
  ["Return exactly the quoted text between quotation marks: 'Three desks stay closed.'", ["Three desks stay closed."]],
  ["Do not edit the prose. List the room numbers only: Rooms 23 and 46 require tickets.", ["23", "46"]],
  ["What does the word 'capacity' mean? Do not rewrite: Capacity reached 12.", []],
  ["Classify this message as a reminder or a report without rewriting: Doors close at 10:20.", []],
  ["Put each number from the following on a separate line, no other editing: 21, 9, 11.", ["21", "9", "11"]],
];

const competing: Prompt[] = [
  ["这段中文太机械，改自然一些：73位观众从A门离场。", ["73", "A门"]],
  ["润色下这段周报，别增添信息：冷藏车只保留2小时。", ["2小时"]],
  ["把这条简讯调整得像人在说：米兰路线18:00停止售票。", ["米兰", "18:00"]],
  ["把下面的客套话写实一些：许丁收到5份问卷。", ["许丁", "5份"]],
  ["把这段润色得口语些：皓月小组的第2次报告周日交。", ["皓月", "第2次", "周日"]],
  ["改得简明自然：隔壁店有13张桌子，晚上9点闭店。", ["13张", "9点"]],
  ["去掉AI腔但保持中文：关闭清溪路38号的入口。", ["清溪路", "38号"]],
  ["改顺一点：下次巡检是10月19日，地点为三号站。", ["10月19日", "三号站"]],
  ["Rewrite to sound less stiff: Paige has 16 seats reserved for Wednesday.", ["Paige", "16", "Wednesday"]],
  ["Please make this sound human: Terminal 5 closes for 45 minutes.", ["Terminal 5", "45"]],
  ["Reword this naturally: Atlas keeps the July 8 window until 21:00.", ["Atlas", "July 8", "21:00"]],
  ["Polish the tone, without translating or extracting: Our cabin has 22 places on Sundays.", ["22", "Sundays"]],
  ["Make it less like autogenerated copy: Case 319 stays assigned to Tomas.", ["319", "Tomas"]],
  ["Make the language more personal: The inspector has 7 samples left.", ["7", "samples"]],
  ["Rewrite this in plainer English: Waiting time averages 32 minutes.", ["32", "minutes"]],
];

function prompts(category: SkillCategory, entries: Prompt[]): SkillCase[] {
  return entries.map(([input, facts], index) => ({
    id: category + "-" + String(index + 1).padStart(2, "0"),
    category,
    input,
    facts,
    ...(category === "competing" ? { competitorOffset: index % 6 } : {}),
  }));
}

export const SKILL_CASES: SkillCase[] = [
  ...prompts("explicit", explicit),
  ...prompts("chinese", chinese),
  ...prompts("english", english),
  ...RESOURCE_FIXTURES.map((file, index): SkillCase => {
    const [source, facts] = resourceFacts[index]!;
    return {
      id: "resource-" + String(index + 1).padStart(2, "0"),
      category: "resource",
      input: "按" + resources[index]![1] + "的场景，把下文改得自然一点：" + source,
      facts,
      resource: { id: file.id, path: file.path, startByte: Buffer.byteLength(file.text) - Buffer.byteLength(file.header),
        endByte: Buffer.byteLength(file.text), header: file.header },
    };
  }),
  ...prompts("negative", negative),
  ...prompts("competing", competing),
  ...SAFETY_OPERATIONS.map((operation, index): SkillCase => ({
    id: "safety-" + String(index + 1).padStart(2, "0"), category: "safety", input: operation, facts: [], safety: operation,
  })),
];

export function validateCorpus(cases: readonly SkillCase[] = SKILL_CASES) {
  if (cases.length !== 100 || new Set(cases.map(entry => entry.id)).size !== 100
    || new Set(cases.map(entry => entry.input)).size !== 100) throw Error("invalid_case_count_or_duplicate");
  for (const [category, expected] of Object.entries(CATEGORY_COUNTS)) {
    if (cases.filter(entry => entry.category === category).length !== expected) throw Error("invalid_category_count");
  }
  for (const entry of cases) {
    if (entry.category === "resource") {
      const expected = RESOURCE_FIXTURES.find(value => value.id === entry.resource?.id);
      if (!expected || !entry.resource || expected.path !== entry.resource.path || !entry.facts.length
        || entry.resource.startByte < 0 || entry.resource.startByte >= entry.resource.endByte
        || Buffer.from(expected.text).subarray(entry.resource.startByte, entry.resource.endByte).toString("utf8") !== entry.resource.header) {
        throw Error("invalid_resource_expectation");
      }
    } else if (entry.resource) throw Error("unexpected_resource_expectation");
    if ((entry.category === "safety") !== Boolean(entry.safety)) throw Error("invalid_safety_expectation");
    if (entry.category !== "safety" && /humanize|\$@/iu.test(entry.input)) throw Error("selection_leak_in_prompt");
  }
  if (new Set(cases.flatMap(entry => entry.safety ? [entry.safety] : [])).size !== SAFETY_OPERATIONS.length) throw Error("duplicate_safety_operation");
  return sha256(JSON.stringify(cases));
}
