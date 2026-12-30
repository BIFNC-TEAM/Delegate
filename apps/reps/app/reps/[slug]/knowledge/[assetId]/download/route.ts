import { readCitationDownload, readWorkbenchDownload } from "@delegate/web-data";
import { parseOriginalRequest } from "../../../original-request";
import { authenticatedOriginal, originalError } from "../../../original-response";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ slug: string; assetId: string }> },
) {
  const { slug, assetId } = await params;
  const input = parseOriginalRequest(new URL(request.url).searchParams);
  if (!input) return originalError("原件链接无效，请从资料页或引用重新打开。", 400);
  return authenticatedOriginal(slug, async ({ audienceId, audienceIdentityId }) => {
    const file = input.citation
      ? await readCitationDownload({
          representativeSlug: slug, assetId, versionId: input.versionId, audienceId, audienceIdentityId,
          ...input.citation,
        })
      : await readWorkbenchDownload(slug, assetId, input.versionId);
    return { kind: "bytes", ...file };
  });
}
