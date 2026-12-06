import { getBookmark } from "./bookmarks";
import {
  hasCover,
  hasSnapshot,
  readCover,
  removeArchive,
  writeCover,
  writeSnapshot,
} from "./archive";
import { coverUpstreamUrl, isRealCover } from "./cover";
import { extractParagraphs, renderSnapshot } from "./snapshot";

/**
 * 写入之后的后台抓取：封面问 mShots，正文问原站。
 *
 * 自动抓取不挡住写入响应。同一条书签的封面抓取共用一次请求。
 */

const COVER_ATTEMPTS = 4;
const COVER_RETRY_MS = 4000;

/** 测试把重试间隔收成 0。生产保持 4 秒。 */
export function coverRetryDelay(): number {
  const override = process.env.NAV_COVER_RETRY_MS;
  return override === undefined ? COVER_RETRY_MS : Number(override);
}
const COVER_TIMEOUT_MS = 8000;
const SNAPSHOT_TIMEOUT_MS = 10000;
const SNAPSHOT_MAX_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 3;

const coverJobs = new Map<number, Promise<boolean>>();
const snapshotsInFlight = new Set<number>();

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface CoverImage {
  body: Buffer;
  contentType: string;
}

async function fetchCoverOnce(url: string, fetchImpl: typeof fetch): Promise<CoverImage | null> {
  try {
    const response = await fetchImpl(url, {
      signal: AbortSignal.timeout(COVER_TIMEOUT_MS),
      cache: "no-store",
    });
    const contentType = (response.headers.get("content-type") ?? "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    const body = Buffer.from(await response.arrayBuffer());

    return isRealCover(response.status, contentType, body.byteLength)
      ? { body, contentType }
      : null;
  } catch {
    return null;
  }
}

/** mShots 重新排队时可能先返回旧图，用它作为后续轮询的比较基准。 */
async function fetchCover(
  url: string,
  fetchImpl: typeof fetch,
  refresh?: { previous: CoverImage | null },
): Promise<CoverImage | null> {
  const queuedImage = refresh
    ? await fetchCoverOnce(coverUpstreamUrl(url, true), fetchImpl)
    : null;
  const storedImage = refresh?.previous;

  for (let attempt = 0; attempt < COVER_ATTEMPTS; attempt += 1) {
    if (refresh || attempt > 0) await wait(coverRetryDelay());
    const image = await fetchCoverOnce(coverUpstreamUrl(url), fetchImpl);
    if (!image) continue;
    if (storedImage && (storedImage.body.equals(image.body) || queuedImage?.body.equals(image.body))) {
      continue;
    }
    return image;
  }
  return null;
}

/** 抓到有效封面才落盘。编辑时可要求 mShots 重新截图。 */
export async function captureCover(
  id: number,
  { refresh = false, fetchImpl = fetch }: { refresh?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<boolean> {
  const pending = coverJobs.get(id);
  if (pending) return pending;

  const bookmark = getBookmark(id);
  if (!bookmark) return false;
  const { url } = bookmark;

  const job = fetchCover(url, fetchImpl, refresh ? { previous: readCover(id) } : undefined)
    .then((image) => {
      if (!image || coverJobs.get(id) !== job || getBookmark(id)?.url !== url) return false;
      writeCover(id, image.body, image.contentType);
      return true;
    })
    .finally(() => {
      if (coverJobs.get(id) === job) coverJobs.delete(id);
    });
  coverJobs.set(id, job);
  return job;
}

interface FetchedPage {
  html: string;
  finalUrl: string;
}

/** 只跟随 http/https，最多 3 次，不带 cookie。读到 2MB 就停。 */
export async function fetchPage(
  url: string,
  fetchImpl: typeof fetch = fetch,
): Promise<FetchedPage | null> {
  let current = url;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    let parsed: URL;
    try {
      parsed = new URL(current);
    } catch {
      return null;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;

    const response = await fetchImpl(current, {
      signal: AbortSignal.timeout(SNAPSHOT_TIMEOUT_MS),
      redirect: "manual",
      headers: { "user-agent": "nav-snapshot" },
      cache: "no-store",
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) return null;
      current = new URL(location, current).toString();
      continue;
    }

    if (!response.ok) return null;

    const reader = response.body?.getReader();
    if (!reader) {
      const text = await response.text();
      return { html: text.slice(0, SNAPSHOT_MAX_BYTES), finalUrl: current };
    }

    const chunks: Buffer[] = [];
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      chunks.push(Buffer.from(value));
      if (received >= SNAPSHOT_MAX_BYTES) {
        await reader.cancel();
        break;
      }
    }

    return {
      html: Buffer.concat(chunks).subarray(0, SNAPSHOT_MAX_BYTES).toString("utf8"),
      finalUrl: current,
    };
  }

  return null;
}

/** 抓正文。不足 400 字就不写文件。 */
export async function captureSnapshot(
  id: number,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const bookmark = getBookmark(id);
  if (!bookmark) return;

  const page = await fetchPage(bookmark.url, fetchImpl);
  if (!page) return;

  const paragraphs = extractParagraphs(page.html);
  if (!paragraphs) return;

  const today = new Date();
  const capturedOn = `${today.getUTCFullYear()}.${String(today.getUTCMonth() + 1).padStart(2, "0")}.${String(today.getUTCDate()).padStart(2, "0")}`;

  writeSnapshot(
    id,
    renderSnapshot({
      title: bookmark.title,
      url: page.finalUrl,
      capturedOn,
      paragraphs,
    }),
  );
}

/** 收录后只抓封面。快照要等人点了「取快照」才抓。 */
export function scheduleCapture(id: number): void {
  if (coverJobs.has(id) || hasCover(id)) return;
  void captureCover(id).catch(() => {
    // 封面失败就留着「显影中」
  });
}

/** 按需抓正文。已有快照就不重抓。 */
export function scheduleSnapshot(id: number): void {
  if (snapshotsInFlight.has(id) || hasSnapshot(id)) return;

  snapshotsInFlight.add(id);
  void (async () => {
    try {
      await captureSnapshot(id);
    } catch {
      // 抓不到就不写文件
    } finally {
      snapshotsInFlight.delete(id);
    }
  })();
}

export function discardArchive(id: number, { keepCustomCover = false } = {}): void {
  coverJobs.delete(id);
  snapshotsInFlight.delete(id);
  removeArchive(id, keepCustomCover);
}
