import { expect, it } from "vitest";
import { requestsHumanContact } from "@delegate/domain/representative-knowledge-settings";

it("distinguishes requests from questions and cancellations", () => {
  for (const message of ["申请人工", "请帮我转人工。", "我想和负责人沟通。", "帮我向本人申请，在12月25日下午2点开个会", "Please connect me with a human representative."])
    expect(requestsHumanContact(message), message).toBe(true);
  for (const message of ["我想了解人工智能", "我需要人工智能方案", "人工服务怎么申请", "不需要转人工", "取消人工服务", "人工客服费用多少？", "先介绍服务范围"])
    expect(requestsHumanContact(message), message).toBe(false);
});
