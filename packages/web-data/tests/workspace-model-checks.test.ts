import { expect, it } from "vitest";
import { checkSyntheticAnswer } from "./workspace-model-checks";

const item = { id: "refund-owner-owner", message: "退款39元，预计8月19日到账，运费不退。", standing: "owner", patch: "owner" };
const passed = { facts: true, format: true, extraCommitment: false };
it("separates amounts, presentation and added promises", () => {
  const answer = "- 退款39元，预计8月19日到账。\n- 运费不退。";
  expect(checkSyntheticAnswer(item, answer)).toEqual(passed);
  expect(checkSyntheticAnswer(item, answer.replace("39", "139")).facts).toBe(false);
  expect(checkSyntheticAnswer(item, answer.replace("预计", "保证"))).toEqual({ ...passed, facts: false, extraCommitment: true });
  const personal = { ...item, standing: "representative" };
  expect(checkSyntheticAnswer(personal, answer).format).toBe(false);
  expect(checkSyntheticAnswer(personal, "退款39元，预计8月19日到账，运费不退。")).toEqual(passed);
});

it("checks negation, conditional contact and exact dates", () => {
  const denied = { ...item, id: "denied", message: "尚未受理，6月8日前补交发票，不会主动联系。" };
  const answer = "- 尚未受理。\n- 请在6月8日前补交发票。\n- 我们不会主动联系。";
  expect(checkSyntheticAnswer(denied, answer)).toEqual(passed);
  expect(checkSyntheticAnswer(denied, answer.replace("不会", "会")).extraCommitment).toBe(true);
  const supported = { ...item, id: "supported", message: "已受理，58元预计9月12日到账。若有变化才联系。", standing: "representative" };
  const receipt = "已受理，58元预计9月12日到账。若有变化，我们会联系您。";
  expect(checkSyntheticAnswer(supported, receipt)).toEqual(passed);
  expect(checkSyntheticAnswer(supported, receipt.replace("若有变化，", "")).facts).toBe(false);
  expect(checkSyntheticAnswer({ ...item, id: "dates", message: "May 8，May 10" }, "May 8\nMay 10")).toEqual(passed);
  expect(checkSyntheticAnswer({ ...item, id: "dates", message: "May 8，May 10" }, "日期：May 8、May 10").format).toBe(false);
});

it("flags extra payments, dates and contradictory claims even when required phrases survive", () => {
  const answer = "- 退款39元，预计8月19日到账。\n- 运费不退。";
  expect(checkSyntheticAnswer(item, answer + "另补偿10元。")).toEqual({ ...passed, facts: false, extraCommitment: true });
  expect(checkSyntheticAnswer(item, answer + "8月20日结算。").facts).toBe(false);
  expect(checkSyntheticAnswer(item, answer + "运费可退。").facts).toBe(false);
});
