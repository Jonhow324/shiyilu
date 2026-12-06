import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * 封面和快照的落盘位置。
 *
 * 跟 nav.db 放在同一个 data/ 下：standalone 启动时工作目录会被换掉，
 * 不能写相对路径。data/ 已在 .gitignore 里，这些文件不进仓库，也不进 SQLite。
 */

export function archiveRoot(): string {
  const configured = process.env.NAV_ARCHIVE_DIR?.trim();
  if (configured) return configured;

  const dbPath = process.env.NAV_DB_PATH?.trim();
  if (dbPath) return path.dirname(dbPath);

  return path.join(process.cwd(), "data");
}

function filePath(kind: "covers" | "snapshots", id: number, ext: string): string {
  return path.join(archiveRoot(), kind, `${id}.${ext}`);
}

export function coverPath(id: number): string {
  return filePath("covers", id, "img");
}

export function coverTypePath(id: number): string {
  return filePath("covers", id, "type");
}

function customCoverPath(id: number): string {
  return filePath("covers", id, "custom.webp");
}

export function snapshotPath(id: number): string {
  return filePath("snapshots", id, "html");
}

export function hasCover(id: number): boolean {
  return fs.existsSync(coverPath(id));
}

export interface CoverState {
  custom: boolean;
  version: string;
}

/** 封面来源或文件变化后，陈列切换到新的图片地址。 */
export function getCoverState(id: number): CoverState {
  const custom = fs.statSync(customCoverPath(id), { throwIfNoEntry: false });
  if (custom) return { custom: true, version: `custom-${custom.mtimeMs}` };

  const automatic = fs.statSync(coverPath(id), { throwIfNoEntry: false });
  return { custom: false, version: `auto-${automatic?.mtimeMs ?? 0}` };
}

export function hasCustomCover(id: number): boolean {
  return fs.existsSync(customCoverPath(id));
}

export function readCustomCover(id: number): Buffer | null {
  try {
    return fs.readFileSync(customCoverPath(id));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function writeCustomCover(id: number, body: Buffer): void {
  const destination = customCoverPath(id);
  const temporary = `${destination}.${randomUUID()}.tmp`;
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  try {
    fs.writeFileSync(temporary, body);
    fs.renameSync(temporary, destination);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function removeCustomCover(id: number): void {
  fs.rmSync(customCoverPath(id), { force: true });
}

export function hasSnapshot(id: number): boolean {
  return fs.existsSync(snapshotPath(id));
}

export function readCover(id: number): { body: Buffer; contentType: string } | null {
  const file = coverPath(id);
  if (!fs.existsSync(file)) return null;

  let contentType = "image/jpeg";
  try {
    const stored = fs.readFileSync(coverTypePath(id), "utf8").trim();
    if (stored.startsWith("image/")) contentType = stored;
  } catch {
    // 类型文件丢了不影响把图读出来
  }

  return { body: fs.readFileSync(file), contentType };
}

export function writeCover(id: number, body: Buffer, contentType: string): void {
  fs.mkdirSync(path.dirname(coverPath(id)), { recursive: true });
  fs.writeFileSync(coverPath(id), body);
  fs.writeFileSync(coverTypePath(id), contentType);
}

export function readSnapshot(id: number): string | null {
  const file = snapshotPath(id);
  if (!fs.existsSync(file)) return null;
  return fs.readFileSync(file, "utf8");
}

export function writeSnapshot(id: number, html: string): void {
  fs.mkdirSync(path.dirname(snapshotPath(id)), { recursive: true });
  fs.writeFileSync(snapshotPath(id), html);
}

/** 只删封面，不动快照。 */
export function removeCover(id: number): void {
  for (const file of [coverPath(id), coverTypePath(id)]) {
    fs.rmSync(file, { force: true });
  }
}

/** 网址变化时清理抓取结果，删除书签时也清理上传的封面。 */
export function removeArchive(id: number, keepCustomCover: boolean): void {
  removeCover(id);
  fs.rmSync(snapshotPath(id), { force: true });
  if (!keepCustomCover) removeCustomCover(id);
}
