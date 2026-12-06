import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import { POST as refreshCover } from "../app/api/bookmarks/[id]/cover/route";
import { coverPath, getCoverState, snapshotPath, writeCover, writeSnapshot } from "./archive";
import { createBookmark, deleteBookmark, updateBookmark } from "./bookmarks";
import { isRealCover } from "./cover";
import { captureCover, captureSnapshot } from "./capture";
import { getDb } from "./db";

const globalForDb = globalThis as unknown as { __navDb?: { close: () => void } };
const tempDirs: string[] = [];
const originalFetch = globalThis.fetch;

function useFreshDatabase(): void {
  globalForDb.__navDb?.close();
  delete globalForDb.__navDb;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nav-capture-"));
  tempDirs.push(dir);
  process.env.NAV_DB_PATH = path.join(dir, "nav.db");
  process.env.NAV_ARCHIVE_DIR = dir;
  process.env.NAV_DISABLE_CAPTURE = "1";
  process.env.NAV_COVER_RETRY_MS = "0";
}

beforeEach(() => {
  useFreshDatabase();
});

after(() => {
  globalThis.fetch = originalFetch;
  globalForDb.__navDb?.close();
  delete globalForDb.__navDb;
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function imageResponse(bytes: number, contentType = "image/jpeg", status = 200): Response {
  return new Response(Buffer.alloc(bytes, 1), {
    status,
    headers: { "content-type": contentType },
  });
}

describe("isRealCover", () => {
  it("小图、GIF 占位、非图片、非 2xx 都不算", () => {
    assert.equal(isRealCover(200, "image/jpeg", 20_000), true);
    assert.equal(isRealCover(200, "image/jpeg", 19_999), false);
    assert.equal(isRealCover(200, "image/gif", 50_000), false);
    assert.equal(isRealCover(200, "image/gif", 8737), false);
    assert.equal(isRealCover(200, "text/html", 50_000), false);
    assert.equal(isRealCover(500, "image/jpeg", 50_000), false);
  });
});

describe("captureCover", () => {
  it("占位图不落盘，合格图片会重试后落盘", async () => {
    const bookmark = createBookmark({ title: "示例", url: "https://example.com/a" });
    const calls: string[] = [];

    globalThis.fetch = async (input) => {
      calls.push(String(input));
      if (calls.length === 1) return imageResponse(8737, "image/gif");
      return imageResponse(25_000);
    };

    await captureCover(bookmark.id);

    assert.equal(calls.length, 2);
    assert.ok(calls[0].includes("mshots"));
    assert.ok(fs.existsSync(coverPath(bookmark.id)));
    assert.ok(fs.readFileSync(coverPath(bookmark.id)).byteLength >= 20_000);
  });
});

describe("重新获取封面", () => {
  const token = "test-cover-token";
  const refresh = (id: number, bearer?: string) => refreshCover(
    new Request(`http://localhost/api/bookmarks/${id}/cover`, {
      method: "POST",
      headers: bearer ? { Authorization: `Bearer ${bearer}` } : undefined,
    }),
    { params: Promise.resolve({ id: String(id) }) },
  );

  beforeEach(() => {
    process.env.NAV_TOKEN = token;
  });

  it("需要正确的 Read Token，只能为已存在的书签取图", async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return imageResponse(25_000);
    };
    const { id } = createBookmark({ title: "示例", url: "https://example.com/a" });

    assert.equal((await refresh(id)).status, 401);
    assert.equal((await refresh(id, "wrong")).status, 401);
    assert.equal((await refresh(id + 1, token)).status, 404);
    assert.equal(calls, 0);
  });

  it("跳过旧图，成功后替换封面并更新版本，保留正文快照", async () => {
    const { id, url } = createBookmark({ title: "示例", url: "https://example.com/refresh" });
    const oldCover = Buffer.alloc(25_000, 1);
    writeCover(id, oldCover, "image/jpeg");
    writeSnapshot(id, "旧正文");
    fs.utimesSync(coverPath(id), new Date(0), new Date(0));
    const version = getCoverState(id).version;
    const calls: string[] = [];
    globalThis.fetch = async (input) => {
      calls.push(String(input));
      return imageResponse(calls.length < 3 ? 25_000 : 26_000);
    };

    const request = await refresh(id, token);

    assert.equal(request.status, 204);
    assert.deepEqual(calls.map((value) => new URL(value).searchParams.get("requeue")), ["true", null, null]);
    assert.ok(calls[0].includes(encodeURIComponent(url)));
    assert.equal(fs.statSync(coverPath(id)).size, 26_000);
    assert.notEqual(getCoverState(id).version, version);
    assert.equal(fs.readFileSync(snapshotPath(id), "utf8"), "旧正文");
  });

  it("还没有封面时，可以保存截图服务已经准备好的图片", async () => {
    const { id } = createBookmark({ title: "示例", url: "https://example.com/missing" });
    globalThis.fetch = async () => imageResponse(25_000);

    assert.equal((await refresh(id, token)).status, 204);
    assert.equal(fs.statSync(coverPath(id)).size, 25_000);
  });

  it("上游只有旧图和占位图时保留原封面", async () => {
    const { id } = createBookmark({ title: "示例", url: "https://example.com/stale" });
    const oldCover = Buffer.alloc(25_000, 1);
    writeCover(id, oldCover, "image/jpeg");
    const version = getCoverState(id).version;
    globalThis.fetch = async (input) => new URL(String(input)).searchParams.has("requeue")
      ? imageResponse(25_000)
      : imageResponse(8_737, "image/gif");

    assert.equal((await refresh(id, token)).status, 502);
    assert.deepEqual(fs.readFileSync(coverPath(id)), oldCover);
    assert.equal(getCoverState(id).version, version);
  });

  it("抓图期间网址变更时，旧任务不能写回封面", async () => {
    const { id } = createBookmark({ title: "示例", url: "https://example.com/old" });
    globalThis.fetch = async () => imageResponse(25_000);
    const result = captureCover(id, { refresh: true });
    updateBookmark(id, { url: "https://example.com/new" });

    assert.equal(await result, false);
    assert.equal(fs.existsSync(coverPath(id)), false);
  });
});

describe("captureSnapshot", () => {
  it("正文不足 400 字不写快照", async () => {
    const bookmark = createBookmark({ title: "短", url: "https://example.com/short" });
    globalThis.fetch = async () =>
      new Response("<html><body><p>太短了。</p></body></html>", { status: 200 });

    await captureSnapshot(bookmark.id);

    assert.equal(fs.existsSync(snapshotPath(bookmark.id)), false);
  });

  it("够长的正文写成没有脚本的 HTML", async () => {
    const bookmark = createBookmark({ title: "长文", url: "https://example.com/long" });
    const paragraph = "这是一段会被留下来的正文。".repeat(40);
    globalThis.fetch = async () =>
      new Response(
        `<html><body><script>alert(1)</script><article><p>${paragraph}</p></article></body></html>`,
        { status: 200 },
      );

    await captureSnapshot(bookmark.id);

    const html = fs.readFileSync(snapshotPath(bookmark.id), "utf8");
    assert.ok(!html.includes("<script"));
    assert.ok(html.includes("长文"));
    assert.ok(html.includes("这是一段会被留下来的正文。"));
  });
});

describe("删除 Bookmark", () => {
  it("封面和快照一起删掉", async () => {
    const bookmark = createBookmark({ title: "要删", url: "https://example.com/gone" });
    const paragraph = "留下来的正文。".repeat(80);
    globalThis.fetch = async (input) => {
      const target = String(input);
      if (target.includes("mshots")) return imageResponse(25_000);
      return new Response(`<article><p>${paragraph}</p></article>`, { status: 200 });
    };

    await captureCover(bookmark.id);
    await captureSnapshot(bookmark.id);
    assert.equal(fs.existsSync(coverPath(bookmark.id)), true);
    assert.equal(fs.existsSync(snapshotPath(bookmark.id)), true);

    deleteBookmark(bookmark.id);

    assert.equal(fs.existsSync(coverPath(bookmark.id)), false);
    assert.equal(fs.existsSync(snapshotPath(bookmark.id)), false);
    const { n } = getDb().prepare("SELECT COUNT(*) AS n FROM bookmarks").get() as { n: number };
    assert.equal(n, 0);
  });
});
