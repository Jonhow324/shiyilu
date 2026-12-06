import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import sharp from "sharp";
import { DELETE, POST, PUT } from "../app/api/bookmarks/[id]/cover/route";
import { getCoverState, writeCover, writeSnapshot, readSnapshot } from "./archive";
import { createBookmark, deleteBookmark, updateBookmark } from "./bookmarks";
import { handleCoverRequest } from "./cover";

const globalForDb = globalThis as unknown as { __navDb?: { close: () => void } };
const originalFetch = globalThis.fetch;
let archiveDir: string;
const token = "test-custom-cover-token";

beforeEach(() => {
  archiveDir = fs.mkdtempSync(path.join(os.tmpdir(), "nav-custom-cover-"));
  process.env.NAV_DB_PATH = path.join(archiveDir, "nav.db");
  process.env.NAV_ARCHIVE_DIR = archiveDir;
  process.env.NAV_DISABLE_CAPTURE = "1";
  process.env.NAV_COVER_RETRY_MS = "0";
  process.env.NAV_TOKEN = token;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  globalForDb.__navDb?.close();
  delete globalForDb.__navDb;
  fs.rmSync(archiveDir, { recursive: true, force: true });
});

function request(id: number, method: "POST" | "PUT" | "DELETE", init: RequestInit = {}) {
  return new Request(`http://localhost/api/bookmarks/${id}/cover`, {
    headers: { Authorization: `Bearer ${token}` },
    ...init,
    method,
  });
}

function context(id: number) {
  return { params: Promise.resolve({ id: String(id) }) };
}

async function image() {
  return sharp({ create: { width: 20, height: 10, channels: 3, background: "red" } })
    .withMetadata()
    .png()
    .toBuffer();
}

function makeBookmark() {
  return createBookmark({ title: "示例", url: "https://example.com/source" });
}

describe("自定义封面", () => {
  it("上传小图后优先展示，恢复时使用仍在的自动封面", async () => {
    const { id, url } = makeBookmark();
    const automatic = Buffer.alloc(25_000, 1);
    writeCover(id, automatic, "image/jpeg");
    writeSnapshot(id, "正文");
    const autoState = getCoverState(id);
    globalThis.fetch = () => assert.fail("已有自动封面，不应抓取");

    const body = new Uint8Array(await image());
    assert.equal((await PUT(request(id, "PUT", { body }), context(id))).status, 204);
    const uploadedState = getCoverState(id);
    assert.equal(uploadedState.custom, true);
    assert.notEqual(uploadedState.version, autoState.version);

    const response = handleCoverRequest(url);
    assert.equal(response.headers.get("content-type"), "image/webp");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    const uploaded = await sharp(Buffer.from(await response.arrayBuffer())).metadata();
    assert.equal(uploaded.width, 20);
    assert.equal(uploaded.exif, undefined);
    assert.equal((await POST(request(id, "POST"), context(id))).status, 409);

    assert.equal((await DELETE(request(id, "DELETE"), context(id))).status, 204);
    assert.deepEqual(getCoverState(id), autoState);
    assert.deepEqual(Buffer.from(await handleCoverRequest(url).arrayBuffer()), automatic);
    assert.equal(readSnapshot(id), "正文");
  });

  it("恢复时缺自动封面就抓取，取不到会返回可区分的结果", async () => {
    const { id } = makeBookmark();
    const body = new Uint8Array(await image());
    await PUT(request(id, "PUT", { body }), context(id));
    globalThis.fetch = async () => new Response(null, { status: 503 });

    const missing = await DELETE(request(id, "DELETE"), context(id));
    assert.equal(missing.status, 200);
    assert.deepEqual(await missing.json(), { screenshot: false });
    assert.equal(getCoverState(id).custom, false);

    await PUT(request(id, "PUT", { body }), context(id));
    globalThis.fetch = async () => new Response(Buffer.alloc(25_000, 1), {
      headers: { "Content-Type": "image/jpeg" },
    });
    assert.equal((await DELETE(request(id, "DELETE"), context(id))).status, 204);
    assert.notEqual(getCoverState(id).version, "auto-0");
  });

  it("要求鉴权并拒绝伪装成图片的文件、损坏图片和超限请求", async () => {
    const { id } = makeBookmark();
    assert.equal((await PUT(request(id, "PUT", { headers: {} }), context(id))).status, 401);
    assert.equal((await DELETE(request(id, "DELETE", { headers: {} }), context(id))).status, 401);
    const body = new Uint8Array(await image());
    await PUT(request(id, "PUT", { body }), context(id));
    const previous = getCoverState(id);

    const svg = request(id, "PUT", { body: "<svg/>", headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "image/png",
    } });
    assert.equal((await PUT(svg, context(id))).status, 415);
    assert.equal((await PUT(request(id, "PUT", { body: body.slice(0, 12) }), context(id))).status, 422);
    const large = request(id, "PUT", { body: new Uint8Array(5 * 1024 * 1024 + 1) });
    assert.equal((await PUT(large, context(id))).status, 413);
    assert.deepEqual(getCoverState(id), previous);
  });

  it("修改网址时保留自定义封面，删除书签时清理图片", async () => {
    const { id } = makeBookmark();
    const body = new Uint8Array(await image());
    await PUT(request(id, "PUT", { body }), context(id));

    const updated = updateBookmark(id, { url: "https://example.com/updated" });
    assert.equal(handleCoverRequest(updated.url).headers.get("content-type"), "image/webp");

    deleteBookmark(id);
    assert.deepEqual(getCoverState(id), { custom: false, version: "auto-0" });
    assert.equal((await PUT(request(id, "PUT", { body }), context(id))).status, 404);
  });
});
