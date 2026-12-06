import sharp from "sharp";
import { NavError } from "./bookmarks";

const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 25_000_000;
const MAX_IMAGE_EDGE = 1600;
const JPEG = Buffer.from([0xff, 0xd8, 0xff]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const RIFF = Buffer.from("RIFF");
const WEBP = Buffer.from("WEBP");

async function readUpload(request: Request): Promise<Buffer> {
  if (Number(request.headers.get("content-length")) > MAX_UPLOAD_BYTES) {
    throw new NavError("封面图片不能超过 5 MB。", 413);
  }
  if (!request.body) throw new NavError("请选择一张封面图片。", 400);

  const reader = request.body.getReader();
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_UPLOAD_BYTES) {
        await reader.cancel();
        throw new NavError("封面图片不能超过 5 MB。", 413);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  if (bytes === 0) throw new NavError("请选择一张封面图片。", 400);
  return Buffer.concat(chunks, bytes);
}

/** 只解码受支持的栅格格式。重新编码，移除原文件附带的元数据。 */
export async function prepareCustomCover(request: Request): Promise<Buffer> {
  const image = await readUpload(request);
  const isJpeg = image.subarray(0, JPEG.length).equals(JPEG);
  const isPng = image.subarray(0, PNG.length).equals(PNG);
  const isWebp = image.subarray(0, 4).equals(RIFF) && image.subarray(8, 12).equals(WEBP);
  if (!isJpeg && !isPng && !isWebp) {
    throw new NavError("请选择 JPEG、PNG 或 WebP 图片。", 415);
  }

  try {
    return await sharp(image, { limitInputPixels: MAX_IMAGE_PIXELS })
      .autoOrient()
      .resize(MAX_IMAGE_EDGE, MAX_IMAGE_EDGE, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 85 })
      .toBuffer();
  } catch {
    throw new NavError("无法读取这张图片。请确认图片未损坏，且不超过 2500 万像素。", 422);
  }
}
