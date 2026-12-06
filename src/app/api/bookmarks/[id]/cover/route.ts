import { hasCustomCover, removeCustomCover, writeCustomCover } from "@/lib/archive";
import { isAuthorized, unauthorizedResponse } from "@/lib/auth";
import { getBookmark, NavError, parseId } from "@/lib/bookmarks";
import { captureCover } from "@/lib/capture";
import { readAutomaticCover } from "@/lib/cover";
import { prepareCustomCover } from "@/lib/custom-cover";
import { errorResponse } from "@/lib/http";

type Context = RouteContext<"/api/bookmarks/[id]/cover">;

function requireBookmark(id: number) {
  if (!getBookmark(id)) throw new NavError("书签不存在", 404);
}

/** POST — 重新获取自动封面。 */
export async function POST(request: Request, { params }: Context) {
  if (!isAuthorized(request)) return unauthorizedResponse();

  try {
    const id = parseId((await params).id);
    requireBookmark(id);
    if (hasCustomCover(id)) {
      throw new NavError("请先恢复自动封面，再重新获取截图。", 409);
    }
    if (!(await captureCover(id, { refresh: true }))) {
      throw new NavError("暂未获取到新的封面，请稍后再试。", 502);
    }
    return new Response(null, { status: 204 });
  } catch (error) {
    return errorResponse(error);
  }
}

/** PUT — 上传自定义封面，请求体为图片本身。 */
export async function PUT(request: Request, { params }: Context) {
  if (!isAuthorized(request)) return unauthorizedResponse();

  try {
    const id = parseId((await params).id);
    requireBookmark(id);
    const image = await prepareCustomCover(request);
    requireBookmark(id);
    writeCustomCover(id, image);
    return new Response(null, { status: 204 });
  } catch (error) {
    return errorResponse(error);
  }
}

/** DELETE — 移除自定义封面，没有自动截图时开始抓取。 */
export async function DELETE(request: Request, { params }: Context) {
  if (!isAuthorized(request)) return unauthorizedResponse();

  try {
    const id = parseId((await params).id);
    requireBookmark(id);
    removeCustomCover(id);
    if (readAutomaticCover(id) || await captureCover(id)) {
      return new Response(null, { status: 204 });
    }
    return Response.json({ screenshot: false });
  } catch (error) {
    return errorResponse(error);
  }
}
