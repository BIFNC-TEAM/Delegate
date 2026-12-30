import { resolveGovernedPublicMaterialDownload } from "@delegate/web-data";
import { authenticatedOriginal, originalError } from "../../../original-response";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ slug: string; assetId: string }> },
) {
  const { slug, assetId } = await params;
  const tokens = new URL(request.url).searchParams.getAll("token");
  const token = tokens[0]?.trim();
  if (tokens.length !== 1 || !token) return originalError("Public material token is required.", 403);
  return authenticatedOriginal(slug, () => resolveGovernedPublicMaterialDownload({
    representativeSlug: slug, assetId, token,
  }));
}
