import { getDb } from "./db";
import { readCover, readCustomCover, removeCover } from "./archive";
import { scheduleCapture } from "./capture";

/**
 * 封面：浏览器只找自己的 /api/cover。
 *
 * 文件在 data/covers。自定义封面优先，其次是自动封面；都没有就后台去抓并返回「显影中」，
 * 不等 mShots。上游地址不会出现在响应里。
 */

const COVER_WIDTH = 1200;

/** mShots「正在生成」占位图大约 8.7KB 的 GIF；真封面是更大的 JPEG。 */
const MIN_COVER_BYTES = 20_000;

/**
 * 合格封面：2xx、非 GIF 的图片、不少于 20KB。
 * mShots 占位图是 ~8.7KB 的 GIF，两条都过不了。
 */
export function isRealCover(status: number, contentType: string, byteLength: number): boolean {
  if (status < 200 || status >= 300) return false;
  if (!contentType.startsWith("image/")) return false;
  if (contentType === "image/gif" || contentType.startsWith("image/gif;")) return false;
  return byteLength >= MIN_COVER_BYTES;
}

export type CoverTarget =
  | { ok: true; url: string }
  | { ok: false; message: string };

/** 校验 ?url=：只接受 http/https 的合法绝对地址 */
export function parseCoverTarget(raw: string | null | undefined): CoverTarget {
  const value = raw?.trim();
  if (!value) return { ok: false, message: "缺少 url 参数" };

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false, message: "url 不是合法地址" };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, message: "只接受 http/https 地址" };
  }
  return { ok: true, url: value };
}

/** 拼上游取图地址。只在服务器抓取时用，不回给浏览器。 */
export function coverUpstreamUrl(target: string, requeue = false): string {
  const url = `https://s.wordpress.com/mshots/v1/${encodeURIComponent(target)}?w=${COVER_WIDTH}`;
  return requeue ? `${url}&requeue=true` : url;
}

function developing(): Response {
  return Response.json({ error: "显影中" }, { status: 404 });
}

/**
 * GET /api/cover 的全部逻辑。
 * 找不到 Bookmark、或磁盘上还没有图，都是「显影中」。
 */
export function handleCoverRequest(rawUrl: string | null | undefined): Response {
  const target = parseCoverTarget(rawUrl);
  if (!target.ok) {
    return Response.json({ error: target.message }, { status: 400 });
  }

  const row = getDb()
    .prepare("SELECT id FROM bookmarks WHERE url = ?")
    .get(target.url) as { id: number } | undefined;

  if (!row) return developing();

  const custom = readCustomCover(row.id);
  if (custom) return coverResponse(custom, "image/webp", "public, no-cache");

  const automatic = readAutomaticCover(row.id);
  if (automatic) {
    return coverResponse(automatic.body, automatic.contentType, "public, max-age=86400");
  }

  scheduleCapture(row.id);
  return developing();
}

/** mShots 的大小和格式检查只适用于自动封面。 */
export function readAutomaticCover(id: number): ReturnType<typeof readCover> {
  const stored = readCover(id);
  if (!stored || isRealCover(200, stored.contentType, stored.body.byteLength)) return stored;

  // 旧逻辑曾把 mShots 占位 GIF 落盘。
  removeCover(id);
  return null;
}

function coverResponse(body: Buffer, contentType: string, cacheControl: string): Response {
  return new Response(new Uint8Array(body), {
    headers: {
      "Content-Type": contentType,
      "Cache-Control": cacheControl,
      "X-Content-Type-Options": "nosniff",
    },
  });
}
