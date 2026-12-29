import { NextResponse } from "next/server";
import { extractDocxTextLocally, extractPdfTextLocally, KnowledgeLibraryError } from "@delegate/web-data";
import { dashboardAuthErrorResponse, requireDashboardApiOwnerSession } from "../auth";
import { acquireKnowledgeUpload, readKnowledgeUpload } from "../knowledge-assets/upload-body";
import { withPrivateNoStore } from "../../private-response";
import { readFaqPairs } from "../../../dashboard/faq-document";

const reply = (body: unknown, status: number) =>
  withPrivateNoStore(NextResponse.json(body, { status }));

// Temporary extraction only. Do not create a library entry, publish a file or call a model.
export async function POST(request: Request) {
  let release: (() => void) | undefined;
  let upload: Awaited<ReturnType<typeof readKnowledgeUpload>> | undefined;
  try {
    const session = await requireDashboardApiOwnerSession();
    if (!session?.ownerId) return reply({ error: "请先登录再导入文档。" }, 401);
    if (!request.headers.get("content-type")?.startsWith("multipart/form-data"))
      return reply({ error: "请选择问答文档。" }, 400);
    release = acquireKnowledgeUpload();
    upload = await readKnowledgeUpload(request);
    const file = upload.file;
    if (!file?.size || !/\.(docx|pdf)$/i.test(file.name))
      return reply({ error: "请选择有正文的 PDF 或 DOCX 文件。" }, 422);
    const bytes = await file.arrayBuffer();
    const pdf = /\.pdf$/i.test(file.name);
    const text = pdf ? await extractPdfTextLocally(new Uint8Array(bytes)) : await extractDocxTextLocally(bytes);
    if (!text.trim()) return reply({ error: "未读到文字。扫描件请先识别为可复制的文字再导入。" }, 422);
    try {
      return reply({ pairs: readFaqPairs(text) }, 200);
    } catch (error) {
      return reply({ error: error instanceof Error ? error.message : "请检查问答格式。" }, 422);
    }
  } catch (error) {
    const auth = dashboardAuthErrorResponse(error);
    if (auth) return auth;
    if (error instanceof KnowledgeLibraryError && [413, 503].includes(error.statusCode))
      return reply({ error: error.message }, error.statusCode);
    return reply({ error: "无法读取文档，请检查文件是否损坏或已加密。" }, 422);
  } finally {
    await upload?.cleanup().catch(() => undefined);
    release?.();
  }
}
