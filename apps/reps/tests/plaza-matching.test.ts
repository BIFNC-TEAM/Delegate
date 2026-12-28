import { it, expect, vi } from "vitest";
import type { PublicDirectoryCard } from "@delegate/web-data";
import { recommendServices } from "../app/plaza/recommendation";

vi.mock("@delegate/model-runtime", () => ({ judgePublicServices: vi.fn() }));
const history: PublicDirectoryCard = {
  slug: "1122334", creator: "private-field", avatar: null, name: "青简",
  intro: "中国古代科技史科普", mode: "FREE", freeReplies: 0, publicQuestions: ["活字印刷术是谁发明的？"], offers: [],
};
const lamp = {...history, slug:"2233445", name:"电器", intro:"台灯安装咨询", publicQuestions:[]};
const origin = "http://localhost:3002";
const yes = {id:0, score:1, need:"学知识", evidence:"中国古代科技史科普"};
const task = "我想学知识";
it("sends only service data and renders evidence from an actual public field", async () => {
  const judge = vi.fn(async () => ({results:[yes, {id:1,score:0}]}));
  const result = await recommendServices([history,lamp], task, origin, judge);
  expect(judge).toHaveBeenCalledWith(task, [[history.name,history.intro,...history.publicQuestions],[lamp.name,lamp.intro]]);
  expect(result.map(m => m.card.slug)).toEqual([history.slug]);
  expect(result[0]?.reasons.join("")).toContain(history.intro);
});
it("does not turn model failures into empty recommendations or fall back to keywords", async () => {
  for (const results of [[],[{...yes,id:7}], [{...yes,evidence:lamp.intro}], [{...yes,need:"医疗"}],
    [{...yes,score:4}], [{...yes,missing:["伪造的要求"]}]]) {
    await expect(recommendServices([history], task, origin, async () => ({results}))).rejects.toThrow();
  }
  await expect(recommendServices([history],history.name,origin,async()=>{throw Error("offline")})).rejects.toThrow("offline");
});
it("rejects contradictory recommendations and keeps an honest empty answer", async () => {
  for (const item of [{...yes, missing:[task]}, {id:0, score:0}]) {
    expect(await recommendServices([history],task,origin,async()=>({results:[item]}))).toEqual([]);
  }
});
it("checks all batches and keeps all relevant candidates", async () => {
  const cards = Array.from({length:12},(_,n)=>({...history,slug:String(1000000+n)}));
  const judge = vi.fn(async (_task:string, batch:string[][]) => ({results:batch.map((_,id)=>({...yes,id}))}));
  const result = await recommendServices(cards,task,origin,judge);
  expect(judge).toHaveBeenCalledTimes(2);
  expect(result.map(m => m.card.slug)).toEqual(cards.map(c => c.slug));
});
it("enforces budget before disclosure, including unknown prices, and supports exact ID lookups", async () => {
  const paid: PublicDirectoryCard = {...history, mode:"CREDITS_ONLY",offers:[{amountCents:1999} as PublicDirectoryCard["offers"][number]]};
  const judge = vi.fn(async () => ({results:[yes]}));
  for (const extra of ["预算上限 19.98 元","只要免费","19元内"]) {
    expect(await recommendServices([paid,{...paid,offers:[]}],task+extra,origin,judge)).toEqual([]);
  }
  expect((await recommendServices([paid],paid.slug,origin,judge))[0]?.card).toBe(paid);
  expect(judge).not.toHaveBeenCalled();
  expect((await recommendServices([paid],task+"预算19.99元",origin,judge))[0]?.reasons.join("")).toContain("19.99");
});
