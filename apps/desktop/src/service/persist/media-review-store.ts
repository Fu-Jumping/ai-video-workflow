import { lstat, readFile, readlink, realpath } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { mediaIdentityCanonicalKey, parseMediaIdentityKey } from "ai-video-workflow/lib/media-records";
import { AVW_DIR_NAME, MEDIA_REVIEW_FILE_NAME, avwDirPath, mediaReviewPath } from "./avw-paths.js";
import { atomicWriteFile } from "../project/atomic-write.js";

/** D26 只持久化人工重看事实；选用、审核和哈希始终来自 CLI 素材记录。 */
export interface MediaRecheckMarker {
  identityKey: string;
  version: number;
  candidate: number;
  fileName: string;
  at: string;
}
export interface MediaReviewStored {
  schemaVersion: 1;
  updatedAt: string;
  needsRecheck: MediaRecheckMarker[];
}
export type MediaReviewRead =
  | { status: "missing"; needsRecheck: [] }
  | { status: "ok"; needsRecheck: MediaRecheckMarker[] }
  | { status: "invalid"; needsRecheck: []; warning: string };

const markerSchema = z.object({
  identityKey: z.string().min(1).refine((key) => {
    const identity = parseMediaIdentityKey(key);
    return identity !== undefined && mediaIdentityCanonicalKey(identity) === key;
  }, "identityKey 必须是规范媒体身份"),
  version: z.number().int().positive(),
  candidate: z.number().int().positive(),
  fileName: z.string().min(1).refine((name) => !/[\\/]/u.test(name) && name !== "." && name !== ".."),
  at: z.string(),
}).strict();
const storedSchema = z.object({
  schemaVersion: z.literal(1),
  updatedAt: z.string(),
  needsRecheck: z.array(markerSchema),
}).strict().refine((value) => new Set(value.needsRecheck.map(mediaRecheckMarkerKey)).size === value.needsRecheck.length,
  "同一媒体候选不能有重复重看标记");

export function mediaReviewFilePath(projectRoot: string): string {
  return mediaReviewPath(projectRoot);
}
export function mediaRecheckMarkerKey(marker: Omit<MediaRecheckMarker, "at">): string {
  return JSON.stringify([marker.identityKey, marker.version, marker.candidate, marker.fileName]);
}
export class MediaReviewStoreError extends Error {
  readonly code = "media-review-file-invalid";
}

function assertWithinProject(root: string, candidate: string): void {
  const relative = path.relative(root, candidate);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new MediaReviewStoreError("媒体审核路径指向项目外，拒绝读取或写入，已保留原文件。");
  }
}
async function guardedMediaReviewPath(projectRoot: string): Promise<string> {
  const realRoot = await realpath(projectRoot);
  const directory = avwDirPath(realRoot);
  const destination = path.join(directory, MEDIA_REVIEW_FILE_NAME);
  for (const candidate of [directory, destination]) {
    try {
      const stat = await lstat(candidate);
      if (stat.isSymbolicLink()) assertWithinProject(realRoot, path.resolve(path.dirname(candidate), await readlink(candidate)));
      assertWithinProject(realRoot, await realpath(candidate));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return destination;
}

/** 读取不建目录、不迁移、不修复；坏文件对所有候选保守待审。 */
export async function readMediaReviewStore(projectRoot: string): Promise<MediaReviewRead> {
  try {
    const raw = await readFile(await guardedMediaReviewPath(projectRoot), "utf8");
    const parsed = storedSchema.safeParse(JSON.parse(raw) as unknown);
    if (!parsed.success) throw new Error("JSON schema 不合法");
    return { status: "ok", needsRecheck: parsed.data.needsRecheck };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing", needsRecheck: [] };
    return { status: "invalid", needsRecheck: [], warning: error instanceof MediaReviewStoreError ? error.message : "媒体审核文件损坏或不可读，审核状态保守待审；已保留原文件，请先人工检查。" };
  }
}

/** lower-level 不取锁；调用方必须持有 withProjectWriteLock，避免锁重入。 */
export async function assertMediaReviewWritable(projectRoot: string): Promise<MediaReviewRead> {
  const current = await readMediaReviewStore(projectRoot);
  if (current.status === "invalid") throw new MediaReviewStoreError(current.warning);
  return current;
}
async function writeMarkers(projectRoot: string, markers: MediaRecheckMarker[]): Promise<void> {
  // 每次落盘前再守卫，不能用锁外快照覆盖用户已损坏的事实文件。
  await assertMediaReviewWritable(projectRoot);
  const value: MediaReviewStored = { schemaVersion: 1, updatedAt: new Date().toISOString(), needsRecheck: markers };
  storedSchema.parse(value);
  const realRoot = await realpath(projectRoot);
  const destination = await guardedMediaReviewPath(projectRoot);
  await atomicWriteFile(destination, `${JSON.stringify(value, null, 2)}\n`, {
    allowedRoot: path.join(realRoot, AVW_DIR_NAME),
  });
}
export async function markMediaNeedsRecheck(projectRoot: string, marker: MediaRecheckMarker): Promise<void> {
  const current = await assertMediaReviewWritable(projectRoot);
  const key = mediaRecheckMarkerKey(marker);
  await writeMarkers(projectRoot, [...current.needsRecheck.filter((item) => mediaRecheckMarkerKey(item) !== key), marker]);
}
export async function clearMediaNeedsRecheck(projectRoot: string, marker: Omit<MediaRecheckMarker, "at">): Promise<void> {
  const current = await assertMediaReviewWritable(projectRoot);
  const key = mediaRecheckMarkerKey(marker);
  const remaining = current.needsRecheck.filter((item) => mediaRecheckMarkerKey(item) !== key);
  // 第一次人工重看之前，接受/选用/拒绝都不创建空事实文件。
  if (remaining.length !== current.needsRecheck.length) await writeMarkers(projectRoot, remaining);
}
