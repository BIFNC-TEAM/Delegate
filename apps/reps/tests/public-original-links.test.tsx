import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CitationOriginalLink } from "../app/reps/[slug]/public-chat-text";
import { RepresentativeProfileInspector } from "../app/reps/[slug]/representative-profile-inspector";

const href = "/reps/demo/knowledge/asset/download?versionId=v1";
const historical = href + "&messageId=m&rangeId=r&ordinal=3";
function citation(url: string, authenticated = true) {
  return renderToStaticMarkup(<CitationOriginalLink url={url} representativeSlug="demo" messageId="m" rangeId="r"
    authenticated={authenticated} locale="zh" />);
}

describe("original download affordances", () => {
  it("offers a sign-in link instead of the original to anonymous visitors", () => {
    expect(citation(historical, false)).toContain("登录后下载");
    expect(citation(historical, false)).toContain("/reps/demo/auth/login?");
    expect(citation(historical, false)).not.toContain("/knowledge/");
    expect(citation(historical)).toContain("下载原件");
    expect(citation(historical)).toContain("versionId=v1&amp;messageId=m&amp;rangeId=r&amp;ordinal=3");
  });
  it.each([href, "//example.test" + historical, "javascript:alert(1)", historical.replace("/demo/", "/other/"),
    historical.replace("messageId=m", "messageId=other"), historical.replace("rangeId=r", "rangeId=other")])(
      "does not turn unrelated citation data into a link %s", url => expect(citation(url)).toBe(""),
    );
  it("gates the original without hiding ordinary public links", () => {
    function profile(audienceAuthenticated: boolean) {
      return renderToStaticMarkup(<RepresentativeProfileInspector audienceAuthenticated={audienceAuthenticated}
        loginHref="/reps/demo/auth/login" memoryDisclosure="说明" ownerName="Owner" representativeName="demo" representativeSlug="demo"
        tagline="demo" trustItems={[]} locale="zh" visitor resources={[
          { id: "a", title: "Original", kind: "original", href },
          { id: "b", title: "Public URL", kind: "material", href: "https://example.test/help" },
        ]} />);
    }
    expect(profile(false)).toContain("登录后下载");
    expect(profile(false)).not.toContain("/knowledge/");
    expect(profile(false)).toContain("https://example.test/help");
    expect(profile(true)).toContain(href);
  });
});
