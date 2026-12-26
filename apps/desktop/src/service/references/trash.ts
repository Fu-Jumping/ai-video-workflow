// 孤儿参考图安全回收站：严禁使用 fs.unlink 直接硬删项目文件；优先调注入的 trashItem，未注入或失败则移入 .cranefilm/trash/。
// 支持安全列表、防覆盖恢复与受控清空（pruneSafeTrash 仅在 .cranefilm/trash/ 边界内执行清理）。
import { constants as fsConstants } from "node:fs";
import { copyFile, lstat, mkdir, open, readdir, readFile, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { resolveSafeProjectRelativePath } from "cranefilm/lib/media-records";
import { trashDirPath } from "../persist/avw-paths.js";
import { atomicWriteFile } from "../project/atomic-write.js";
import { withProjectWriteLock } from "../project/project-write-lock.js";
import { isAllowedManagedCropSegments, verifyNoSymlinkInsideRoot } from "./safe-media-ref.js";

export type TrashItemFn = (absolutePath: string) => Promise<boolean | void>;

export interface SafeTrashResult {
  moved: boolean;
  method: "os-trash" | "avw-trash";
  trashPath?: string;
  entryId?: string;
}

export type SafeTrashEntryKind = "crop-cache" | "reference" | "media" | "other";

export interface SafeTrashEntry {
  /** 回收站条目标识（`.cranefilm/trash/` 下的安全文件名）。 */
  id: string;
  /** 相对项目根的回收站路径，例如 `.cranefilm/trash/<id>`。 */
  trashRelPath: string;
  /** 原始文件名（优先取清单记录，否则从前缀反推）。 */
  originalName: string;
  /** 移入前的项目内相对路径（旧版无清单记录时为 null）。 */
  originalRelPath: string | null;
  /** 文件大小（字节）。 */
  sizeBytes: number;
  /** 移入回收站的 ISO 时间。 */
  trashedAt: string;
  /** 条目分类。 */
  kind: SafeTrashEntryKind;
}

export interface SafeTrashListResult {
  items: SafeTrashEntry[];
  totalCount: number;
  totalBytes: number;
}

export type SafeTrashRestoreResult =
  | {
      ok: true;
      entryId: string;
      restoredRelPath: string;
      trashRelPath: string;
    }
  | {
      ok: false;
      code:
        | "trash-entry-invalid"
        | "trash-entry-not-found"
        | "trash-path-invalid"
        | "trash-restore-target-exists"
        | "trash-restore-failed";
      message: string;
    };

export type SafeTrashPruneResult =
  | {
      ok: true;
      deletedIds: string[];
      deletedCount: number;
      freedBytes: number;
      remainingCount: number;
    }
  | {
      ok: false;
      code:
        | "confirm-required"
        | "trash-entry-invalid"
        | "trash-entry-not-found"
        | "trash-path-invalid"
        | "trash-prune-failed";
      message: string;
    };

export interface SafeTrashFsOps {
  rename?: (oldPath: string, newPath: string) => Promise<void>;
  copyFile?: (src: string, dest: string, mode?: number) => Promise<void>;
  unlink?: (filePath: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
}

const TRASH_MANIFEST_FILE_NAME = ".manifest.json";
const MAX_TRASH_STEM_CHARS = 64;
const MAX_TRASH_EXT_CHARS = 16;
const RETRY_DELAYS_MS = [40, 80, 160] as const;
const TRANSIENT_FS_ERROR_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
const TRASH_PREFIX_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_[0-9a-f]{6}_(.+)$/u;

interface TrashManifestRecord {
  version: 1;
  entries: Record<
    string,
    {
      originalRelPath: string;
      originalName: string;
      trashedAt: string;
      sizeBytes?: number;
    }
  >;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorCodeOf(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

function sanitizeTrashFileName(rawBaseName: string, stamp: string, nonce: string): string {
  const cleanedBase = rawBaseName.replace(CONTROL_CHAR_PATTERN, "").replace(/[\\/]/gu, "_");
  const rawExt = path.extname(cleanedBase);
  const safeExt =
    rawExt.length > 0 && rawExt.length <= MAX_TRASH_EXT_CHARS
      ? rawExt.replace(/[<>:"|?*]/gu, "")
      : "";
  const rawStem = safeExt ? cleanedBase.slice(0, cleanedBase.length - rawExt.length) : cleanedBase;
  const safeStem =
    rawStem
      .replace(/[<>:"|?*]/gu, "_")
      .replace(/\s+/gu, " ")
      .trim()
      .slice(0, MAX_TRASH_STEM_CHARS)
      .replace(/[. ]+$/gu, "") || "file";
  return `${stamp}_${nonce}_${safeStem}${safeExt}`;
}

function inferOriginalNameFromTrashId(entryId: string): string {
  const matched = entryId.match(TRASH_PREFIX_PATTERN);
  return matched?.[1]?.trim() || entryId;
}

function classifyTrashKind(originalRelPath: string | null, originalName: string): SafeTrashEntryKind {
  if (originalRelPath) {
    const normalized = originalRelPath.replaceAll("\\", "/");
    const segments = normalized.split("/").filter(Boolean);
    if (isAllowedManagedCropSegments(segments)) return "crop-cache";
    if (normalized.startsWith("assets/library/references/") || normalized.startsWith("assets/library/drafts/")) {
      return "reference";
    }
    if (normalized.includes("/_媒体/") || normalized.startsWith("assets/audio/")) {
      return "media";
    }
  }
  if (/^[0-9a-f]{64}\.png$/iu.test(originalName)) return "crop-cache";
  return "other";
}

function isValidTrashEntryId(entryId: string): boolean {
  if (typeof entryId !== "string") return false;
  if (entryId.length === 0 || entryId.length > 256) return false;
  if (entryId === "." || entryId === ".." || entryId.startsWith(".")) return false;
  if (entryId.includes("/") || entryId.includes("\\") || CONTROL_CHAR_PATTERN.test(entryId)) return false;
  return true;
}

async function unlinkWithRetry(filePath: string, fsOps?: SafeTrashFsOps): Promise<void> {
  const unlinkFn = fsOps?.unlink ?? unlink;
  const sleepFn = fsOps?.sleep ?? defaultSleep;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      await unlinkFn(filePath);
      return;
    } catch (error: unknown) {
      const code = errorCodeOf(error);
      if (code === "ENOENT") return;
      if (code && TRANSIENT_FS_ERROR_CODES.has(code) && attempt < RETRY_DELAYS_MS.length) {
        await sleepFn(RETRY_DELAYS_MS[attempt]!);
        continue;
      }
      throw error;
    }
  }
}

export async function moveFileWithRetryAndExdevFallback(
  sourcePath: string,
  targetPath: string,
  fsOps?: SafeTrashFsOps,
): Promise<void> {
  const renameFn = fsOps?.rename ?? rename;
  const copyFileFn = fsOps?.copyFile ?? copyFile;
  const sleepFn = fsOps?.sleep ?? defaultSleep;

  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      await renameFn(sourcePath, targetPath);
      return;
    } catch (error: unknown) {
      const code = errorCodeOf(error);
      if (code === "EXDEV") {
        const tempTarget = `${targetPath}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
        try {
          await copyFileFn(sourcePath, tempTarget, fsConstants.COPYFILE_EXCL);
          // 落盘同步（若为真实文件）再原子替换目标名，确保源删除前目标已完整持久化。
          if (!fsOps?.copyFile) {
            const fh = await open(tempTarget, "r+").catch(() => null);
            if (fh) {
              try {
                await fh.sync();
              } finally {
                await fh.close();
              }
            }
          }
          await renameFn(tempTarget, targetPath);
        } catch (copyErr: unknown) {
          await unlinkWithRetry(tempTarget, fsOps).catch(() => undefined);
          throw copyErr;
        }
        await unlinkWithRetry(sourcePath, fsOps);
        return;
      }
      if (code && TRANSIENT_FS_ERROR_CODES.has(code) && attempt < RETRY_DELAYS_MS.length) {
        await sleepFn(RETRY_DELAYS_MS[attempt]!);
        continue;
      }
      throw error;
    }
  }
}

async function readTrashManifest(projectRoot: string, trashRoot: string): Promise<TrashManifestRecord> {
  const manifestAbs = path.join(trashRoot, TRASH_MANIFEST_FILE_NAME);
  const check = await verifyNoSymlinkInsideRoot(projectRoot, manifestAbs, { expect: "file" });
  if (!check.ok || !check.realPath) {
    return { version: 1, entries: {} };
  }
  try {
    const raw = await readFile(check.realPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<TrashManifestRecord>;
    if (parsed && typeof parsed === "object" && parsed.entries && typeof parsed.entries === "object") {
      const safeEntries: TrashManifestRecord["entries"] = {};
      for (const [k, v] of Object.entries(parsed.entries)) {
        if (
          isValidTrashEntryId(k)
          && v
          && typeof v === "object"
          && typeof v.originalRelPath === "string"
          && typeof v.originalName === "string"
          && typeof v.trashedAt === "string"
        ) {
          safeEntries[k] = {
            originalRelPath: v.originalRelPath,
            originalName: v.originalName,
            trashedAt: v.trashedAt,
            ...(typeof v.sizeBytes === "number" && Number.isFinite(v.sizeBytes) ? { sizeBytes: v.sizeBytes } : {}),
          };
        }
      }
      return { version: 1, entries: safeEntries };
    }
  } catch {
    // 损坏清单容错回退，不阻断回收站文件读取或恢复。
  }
  return { version: 1, entries: {} };
}

async function writeTrashManifestBestEffort(
  projectRoot: string,
  trashRoot: string,
  manifest: TrashManifestRecord,
): Promise<void> {
  const manifestAbs = path.join(trashRoot, TRASH_MANIFEST_FILE_NAME);
  const check = await verifyNoSymlinkInsideRoot(projectRoot, manifestAbs, { allowMissing: true, expect: "file" });
  if (!check.ok) return;
  try {
    await atomicWriteFile(check.resolvedTarget, `${JSON.stringify(manifest, null, 2)}\n`, {
      allowedRoot: projectRoot,
    });
  } catch {
    // 清单写入失败不得破坏已安全移入回收站的主文件。
  }
}

export async function moveFileToSafeTrash(
  projectRoot: string,
  absolutePath: string,
  trashItem?: TrashItemFn,
  options?: { fsOps?: SafeTrashFsOps },
): Promise<SafeTrashResult> {
  // 必须先执行无解引用边界与符号链接校验，严禁在 lstat 前调用 access() 解引用。
  const srcCheck = await verifyNoSymlinkInsideRoot(projectRoot, absolutePath, { expect: "file" });
  if (!srcCheck.ok) {
    throw new Error(
      srcCheck.reason === "missing"
        ? "待清理文件不存在，无法移入回收站。"
        : "待清理文件不在项目边界内或路径包含符号链接。",
    );
  }
  const realSourcePath = srcCheck.realPath ?? srcCheck.resolvedTarget;
  const srcInfo = await lstat(realSourcePath);
  if (!srcInfo.isFile() || srcInfo.isSymbolicLink()) {
    throw new Error("拒绝将符号链接或非常规文件移入回收站。");
  }
  if (trashItem !== undefined) {
    try {
      const outcome = await trashItem(realSourcePath);
      if (outcome !== false) {
        return { moved: true, method: "os-trash" };
      }
    } catch {
      // OS 回收站不可用时退回项目内 .cranefilm/trash/ 隔离区，仍不直接硬删。
    }
  }
  const trashRoot = trashDirPath(projectRoot);
  const trashCheckBefore = await verifyNoSymlinkInsideRoot(projectRoot, trashRoot, { allowMissing: true, expect: "dir" });
  if (!trashCheckBefore.ok) {
    throw new Error("项目回收站目录（.cranefilm/trash）包含符号链接或越界，已拒绝移入。");
  }
  await mkdir(trashCheckBefore.resolvedTarget, { recursive: true });
  const trashCheckAfter = await verifyNoSymlinkInsideRoot(projectRoot, trashRoot, { expect: "dir" });
  if (!trashCheckAfter.ok || !trashCheckAfter.realPath) {
    throw new Error("项目回收站目录（.cranefilm/trash）创建后校验失败或存在符号链接，已拒绝移入。");
  }
  const realTrashRoot = trashCheckAfter.realPath;
  const originalBaseName = path.basename(realSourcePath);
  const originalRelPath = path.relative(srcCheck.realRoot, realSourcePath).replaceAll("\\", "/");
  const trashedAtIso = new Date().toISOString();
  const stamp = trashedAtIso.replace(/[:.]/gu, "-");
  const entryId = sanitizeTrashFileName(originalBaseName, stamp, randomUUID().slice(0, 6));
  const target = path.join(realTrashRoot, entryId);
  await moveFileWithRetryAndExdevFallback(realSourcePath, target, options?.fsOps);

  const manifest = await readTrashManifest(projectRoot, realTrashRoot);
  manifest.entries[entryId] = {
    originalRelPath,
    originalName: originalBaseName,
    trashedAt: trashedAtIso,
    sizeBytes: srcInfo.size,
  };
  await writeTrashManifestBestEffort(projectRoot, realTrashRoot, manifest);

  return {
    moved: true,
    method: "avw-trash",
    entryId,
    trashPath: path.relative(trashCheckAfter.realRoot, target).replaceAll("\\", "/"),
  };
}

/** 列出项目 `.cranefilm/trash/` 内全部受控常规文件条目（自动跳过符号链接、子目录、清单与临时文件）。 */
export async function listSafeTrash(projectRoot: string): Promise<SafeTrashListResult> {
  const trashRoot = trashDirPath(projectRoot);
  const check = await verifyNoSymlinkInsideRoot(projectRoot, trashRoot, { expect: "dir" });
  if (!check.ok || !check.realPath) {
    return { items: [], totalCount: 0, totalBytes: 0 };
  }
  const realTrashRoot = check.realPath;
  const manifest = await readTrashManifest(projectRoot, realTrashRoot);
  const dirents = await readdir(realTrashRoot, { withFileTypes: true }).catch(() => []);
  const items: SafeTrashEntry[] = [];
  let totalBytes = 0;

  for (const dirent of dirents) {
    const name = dirent.name;
    if (!isValidTrashEntryId(name) || name.endsWith(".tmp")) continue;
    const entryAbs = path.join(realTrashRoot, name);
    const lst = await lstat(entryAbs).catch(() => null);
    if (!lst || lst.isSymbolicLink() || !lst.isFile()) continue;
    const meta = manifest.entries[name];
    const originalName = meta?.originalName ?? inferOriginalNameFromTrashId(name);
    const originalRelPath = meta?.originalRelPath ?? null;
    const trashedAt = meta?.trashedAt ?? lst.mtime.toISOString();
    totalBytes += lst.size;
    items.push({
      id: name,
      trashRelPath: path.relative(check.realRoot, entryAbs).replaceAll("\\", "/"),
      originalName,
      originalRelPath,
      sizeBytes: lst.size,
      trashedAt,
      kind: classifyTrashKind(originalRelPath, originalName),
    });
  }

  items.sort((a, b) => b.trashedAt.localeCompare(a.trashedAt) || a.id.localeCompare(b.id));
  return {
    items,
    totalCount: items.length,
    totalBytes,
  };
}

function isAllowedRestoreDestinationRelPath(relPath: string): boolean {
  const normalized = relPath.replaceAll("\\", "/").replace(/^\/+/u, "");
  if (!normalized || CONTROL_CHAR_PATTERN.test(normalized)) return false;
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0 || segments.some((seg) => seg === "." || seg === "..")) return false;
  if (segments.some((seg) => seg.startsWith("."))) {
    return isAllowedManagedCropSegments(segments);
  }
  return true;
}

/** 将 `.cranefilm/trash/` 中的单条文件安全恢复至项目内目标路径（默认严禁覆盖已有文件）。 */
export async function restoreFileFromSafeTrash(
  projectRoot: string,
  input: {
    entryId: string;
    targetRelPath?: string;
    overwrite?: boolean;
    fsOps?: SafeTrashFsOps;
  },
): Promise<SafeTrashRestoreResult> {
  if (!isValidTrashEntryId(input.entryId)) {
    return { ok: false, code: "trash-entry-invalid", message: "回收站条目名称不合法。" };
  }
  return withProjectWriteLock(projectRoot, async () => {
    const trashRoot = trashDirPath(projectRoot);
    const trashCheck = await verifyNoSymlinkInsideRoot(projectRoot, trashRoot, { expect: "dir" });
    if (!trashCheck.ok || !trashCheck.realPath) {
      return { ok: false, code: "trash-entry-not-found", message: "项目回收站目录不存在或未通过安全校验。" };
    }
    const realTrashRoot = trashCheck.realPath;
    const entryAbs = path.join(realTrashRoot, input.entryId);
    const entryCheck = await verifyNoSymlinkInsideRoot(projectRoot, entryAbs, { expect: "file" });
    if (!entryCheck.ok || !entryCheck.realPath) {
      return { ok: false, code: "trash-entry-not-found", message: "未在回收站中找到对应文件。" };
    }
    const manifest = await readTrashManifest(projectRoot, realTrashRoot);
    const meta = manifest.entries[input.entryId];
    const desiredRel =
      input.targetRelPath?.trim()
      || meta?.originalRelPath
      || path.posix.join("assets", "library", "references", inferOriginalNameFromTrashId(input.entryId));
    const normalizedRel = desiredRel.replaceAll("\\", "/").replace(/^\/+/u, "");
    if (!isAllowedRestoreDestinationRelPath(normalizedRel)) {
      return { ok: false, code: "trash-path-invalid", message: "恢复目标路径不合法或位于受保护隐藏目录内。" };
    }
    const resolvedDestAbs = resolveSafeProjectRelativePath(projectRoot, normalizedRel);
    if (resolvedDestAbs === null) {
      return { ok: false, code: "trash-path-invalid", message: "恢复目标路径超出项目目录范围。" };
    }
    const destCheck = await verifyNoSymlinkInsideRoot(projectRoot, resolvedDestAbs, { allowMissing: true, expect: "file" });
    if (!destCheck.ok) {
      return { ok: false, code: "trash-path-invalid", message: "恢复目标路径包含符号链接或类型不匹配。" };
    }
    const existingDest = await lstat(destCheck.resolvedTarget).catch(() => null);
    if (existingDest !== null && input.overwrite !== true) {
      return {
        ok: false,
        code: "trash-restore-target-exists",
        message: "目标位置已存在同名文件，已阻止覆盖；请先移走原文件或指定新路径后再恢复。",
      };
    }
    if (existingDest !== null && (existingDest.isSymbolicLink() || !existingDest.isFile())) {
      return { ok: false, code: "trash-path-invalid", message: "目标位置不是常规文件，拒绝覆盖恢复。" };
    }

    const destDir = path.dirname(destCheck.resolvedTarget);
    const dirBefore = await verifyNoSymlinkInsideRoot(projectRoot, destDir, { allowMissing: true, expect: "dir" });
    if (!dirBefore.ok) {
      return { ok: false, code: "trash-path-invalid", message: "恢复目标父目录包含符号链接或越界。" };
    }
    await mkdir(dirBefore.resolvedTarget, { recursive: true });
    const dirAfter = await verifyNoSymlinkInsideRoot(projectRoot, destDir, { expect: "dir" });
    if (!dirAfter.ok || !dirAfter.realPath) {
      return { ok: false, code: "trash-path-invalid", message: "恢复目标父目录创建后未通过安全校验。" };
    }
    const finalDestPath = path.join(dirAfter.realPath, path.basename(destCheck.resolvedTarget));
    try {
      await moveFileWithRetryAndExdevFallback(entryCheck.realPath, finalDestPath, input.fsOps);
    } catch (error: unknown) {
      return {
        ok: false,
        code: "trash-restore-failed",
        message: `恢复回收站文件失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }

    delete manifest.entries[input.entryId];
    await writeTrashManifestBestEffort(projectRoot, realTrashRoot, manifest);
    return {
      ok: true,
      entryId: input.entryId,
      restoredRelPath: path.relative(dirAfter.realRoot, finalDestPath).replaceAll("\\", "/"),
      trashRelPath: path.relative(trashCheck.realRoot, entryCheck.realPath).replaceAll("\\", "/"),
    };
  });
}

/** 清理 `.cranefilm/trash/` 内单条或过期/全部已隔离文件（需显式确认；仅允许操作 `.cranefilm/trash/` 内常规文件）。 */
export async function pruneSafeTrash(
  projectRoot: string,
  options: {
    confirmed?: boolean;
    entryId?: string;
    all?: boolean;
    olderThanDays?: number;
    nowMs?: number;
    fsOps?: SafeTrashFsOps;
  } = {},
): Promise<SafeTrashPruneResult> {
  if (options.confirmed !== true) {
    return {
      ok: false,
      code: "confirm-required",
      message: "彻底清理回收站文件不可撤销，必须由创作者二次确认后再执行。",
    };
  }
  const hasEntryId = options.entryId !== undefined;
  const hasAll = options.all === true;
  const hasOlder = options.olderThanDays !== undefined;
  if (!hasEntryId && !hasAll && !hasOlder) {
    return {
      ok: false,
      code: "trash-entry-invalid",
      message: "请指定要清理的回收站条目、保留天数，或选择清空全部回收站。",
    };
  }
  if (hasEntryId && !isValidTrashEntryId(options.entryId!)) {
    return { ok: false, code: "trash-entry-invalid", message: "回收站条目名称不合法。" };
  }
  if (hasOlder && (!Number.isFinite(options.olderThanDays!) || options.olderThanDays! < 0)) {
    return { ok: false, code: "trash-entry-invalid", message: "回收站过期天数参数不合法。" };
  }

  return withProjectWriteLock(projectRoot, async () => {
    const trashRoot = trashDirPath(projectRoot);
    const trashCheck = await verifyNoSymlinkInsideRoot(projectRoot, trashRoot, { expect: "dir" });
    if (!trashCheck.ok || !trashCheck.realPath) {
      if (hasEntryId) {
        return { ok: false, code: "trash-entry-not-found", message: "未在回收站中找到对应文件。" };
      }
      return { ok: true, deletedIds: [], deletedCount: 0, freedBytes: 0, remainingCount: 0 };
    }
    const realTrashRoot = trashCheck.realPath;
    const manifest = await readTrashManifest(projectRoot, realTrashRoot);
    const listed = await listSafeTrash(projectRoot);
    const nowMs = options.nowMs ?? Date.now();
    const cutoffMs = hasOlder ? nowMs - options.olderThanDays! * 24 * 60 * 60 * 1000 : null;

    let targets: SafeTrashEntry[];
    if (hasEntryId) {
      const found = listed.items.find((item) => item.id === options.entryId);
      if (!found) {
        return { ok: false, code: "trash-entry-not-found", message: "未在回收站中找到对应文件。" };
      }
      targets = [found];
    } else if (hasAll) {
      targets = listed.items;
    } else {
      targets = listed.items.filter((item) => {
        const ts = Date.parse(item.trashedAt);
        return Number.isFinite(ts) && cutoffMs !== null && ts <= cutoffMs;
      });
    }

    const deletedIds: string[] = [];
    let freedBytes = 0;
    try {
      for (const entry of targets) {
        const entryAbs = path.join(realTrashRoot, entry.id);
        const check = await verifyNoSymlinkInsideRoot(projectRoot, entryAbs, { expect: "file" });
        if (!check.ok || !check.realPath) continue;
        const lst = await lstat(check.realPath).catch(() => null);
        if (!lst || lst.isSymbolicLink() || !lst.isFile()) continue;
        const sizeBefore = (await stat(check.realPath).catch(() => null))?.size ?? entry.sizeBytes;
        await unlinkWithRetry(check.realPath, options.fsOps);
        deletedIds.push(entry.id);
        freedBytes += sizeBefore;
        delete manifest.entries[entry.id];
      }
    } catch (error: unknown) {
      await writeTrashManifestBestEffort(projectRoot, realTrashRoot, manifest);
      return {
        ok: false,
        code: "trash-prune-failed",
        message: `清理回收站文件失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }

    await writeTrashManifestBestEffort(projectRoot, realTrashRoot, manifest);
    const remainingCount = Math.max(0, listed.totalCount - deletedIds.length);
    return {
      ok: true,
      deletedIds,
      deletedCount: deletedIds.length,
      freedBytes,
      remainingCount,
    };
  });
}
