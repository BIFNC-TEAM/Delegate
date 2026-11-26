import { NextResponse } from "next/server";
import {
  readWorkbenchDownload,
  PublicMaterialAccessError,
} from "@delegate/web-data";
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ slug: string; assetId: string }> },
) {
  try {
    const { slug, assetId } = await params;
    const file = await readWorkbenchDownload(slug, assetId);
    return new NextResponse(Buffer.from(file.bytes), {
      headers: {
        "Cache-Control": "private, no-store",
        "Content-Type": file.contentType,
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.fileName)}`,
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    return NextResponse.json(
      {
        error:
          error instanceof PublicMaterialAccessError
            ? error.message
            : "资料暂时不可用。",
      },
      {
        status:
          error instanceof PublicMaterialAccessError ? error.statusCode : 503,
        headers: { "Cache-Control": "private, no-store" },
      },
    );
  }
}
