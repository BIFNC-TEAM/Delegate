import { NextResponse } from "next/server";
import { assertOwnerCanManageSkills, RepresentativeAccessError } from "@delegate/web-data";
import {
  AvatarUploadError,
  MAX_AVATAR_FILE_BYTES,
  storeOwnerAvatar,
} from "@delegate/web-data/owner-avatar-storage";
import {
  dashboardAuthErrorResponse,
  requireDashboardApiOwnerSession,
} from "../../auth";
import { withPrivateNoStore } from "../../../private-response";

async function requireAvatarManager(expectedOwnerId?: string) {
  const ownerId = (await requireDashboardApiOwnerSession())?.ownerId?.trim();
  if (!ownerId) throw new RepresentativeAccessError("请先登录后上传头像。", 401);
  if (expectedOwnerId && ownerId !== expectedOwnerId)
    throw new RepresentativeAccessError("登录账号已变更，请重新选择头像。", 403);
  // Same canManagePolicies grant as representative creation and setup.
  await assertOwnerCanManageSkills(ownerId);
  return ownerId;
}

export async function POST(request: Request) {
  const reply = (body: unknown, status = 200) =>
    withPrivateNoStore(NextResponse.json(body, { status }));
  try {
    const ownerId = await requireAvatarManager();
    if (Number(request.headers.get("content-length")) > MAX_AVATAR_FILE_BYTES)
      return reply({ error: "头像不能超过 5 MB。" }, 413);
    const reader = request.body?.getReader();
    if (!reader) return reply({ error: "请选择头像文件。" }, 400);
    const parts: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > MAX_AVATAR_FILE_BYTES) {
          void reader.cancel().catch(() => {});
          return reply({ error: "头像不能超过 5 MB。" }, 413);
        }
        parts.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const stored = await storeOwnerAvatar(
      ownerId,
      Buffer.concat(parts),
      async () => { await requireAvatarManager(ownerId); },
    );
    return reply({ url: stored.url });
  } catch (error) {
    if (error instanceof AvatarUploadError && error.status === 503)
      return reply(
        { error: "头像存储服务尚未配置，请联系管理员后重试。" },
        503,
      );
    return (
      dashboardAuthErrorResponse(error) ??
      reply(
        {
          error:
            error instanceof AvatarUploadError
              ? error.message
              : "头像上传失败，请重试。",
        },
        error instanceof AvatarUploadError ? error.status : 500,
      )
    );
  }
}
