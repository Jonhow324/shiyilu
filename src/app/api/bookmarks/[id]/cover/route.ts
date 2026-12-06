import { isAuthorized, unauthorizedResponse } from "@/lib/auth";
import { getBookmark, parseId } from "@/lib/bookmarks";
import { captureCover } from "@/lib/capture";
import { errorResponse } from "@/lib/http";

/** POST /api/bookmarks/[id]/cover — 重新取已保存网址的封面。 */
export async function POST(request: Request, { params }: RouteContext<"/api/bookmarks/[id]/cover">) {
  if (!isAuthorized(request)) return unauthorizedResponse();

  try {
    const id = parseId((await params).id);
    if (!getBookmark(id)) {
      return Response.json({ error: "书签不存在" }, { status: 404 });
    }
    if (!(await captureCover(id, { refresh: true }))) {
      return Response.json({ error: "暂未获取到新的封面，请稍后再试。" }, { status: 502 });
    }
    return new Response(null, { status: 204 });
  } catch (error) {
    return errorResponse(error);
  }
}
