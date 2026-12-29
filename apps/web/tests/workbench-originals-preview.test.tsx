import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { defaultKnowledgeSettings } from "@delegate/domain/representative-knowledge-settings";
import { PublicationDetails, type PublicationReview } from "../app/dashboard/publication-details";
import { PreviewSettings } from "../app/dashboard/representative-preview-settings";

describe("public original visibility in dashboard previews", () => {
  const asset = { id: "a", title:"报价单", originalFileName:null, status:"ready", originalAvailable:true };
  const current = {
    name:"产品顾问", tagline:"项目咨询", avatarUrl:null, tone:"自然", publicMode:true, handoffPrompt:"",
    knowledgePack:{identitySummary:"基础介绍",faq:[]},
    knowledgeSettings:{...defaultKnowledgeSettings(),files:[{id:"a",allowDownload:true}]},
  };
  it("uses safe original availability in a draft without assuming a public grant", () => {
    const html = renderToStaticMarkup(<PreviewSettings current={current} assets={[asset]} linkedIds={[]} published={false} />);
    expect(html).toContain("仅登录访客");
    expect(html).toContain("草稿");
    const missing = renderToStaticMarkup(<PreviewSettings current={current}
      assets={[{...asset,originalAvailable:false}]} linkedIds={[]} published={false} />);
    expect(missing).toContain("原件不可用");
  });
  it("shows current revocation even if a published file was originally downloadable", () => {
    const published = {...current,downloadableIds:[], originals:[{
      id:"a", title:"报价单", available:false, allowed:false, reason:"原件已更换", processingVersion:1, fingerprint:null,
    }]};
    const html = renderToStaticMarkup(<PreviewSettings current={published} assets={[asset]} linkedIds={[]} published />);
    expect(html).toContain("原件已更换");
    expect(html).not.toContain("允许下载原文件");
  });
  it("makes changes to featured answers, sources and replaced originals visible before confirmation", () => {
    const review = {
      mode:"knowledge", files:{owner:"off",representative:"on"}, skills:[], skipped:[],
      before:{faq:[{id:"old",title:"旧问题"}], materials:[], knowledgeAssets:[],
        featuredFaqIds:["old"],faqSources:{old:"旧出处"},files:[{id:"a",title:"报价单",allowDownload:true}]},
      after:{faq:[{id:"new",title:"新问题"}],materials:[], knowledgeAssets:[],
        featuredFaqIds:["new"],faqSources:{new:"新出处"},files:[{id:"a",title:"报价单",allowDownload:false,originalAvailable:true}]},
    } as unknown as PublicationReview;
    const html = renderToStaticMarkup(<PublicationDetails review={review} zh isPending={false} onOwnerChange={()=>{}} />);
    for (const text of ["移除置顶","旧问题","新问题","旧出处","新出处","报价单","单独授权"]) expect(html).toContain(text);
  });
});
