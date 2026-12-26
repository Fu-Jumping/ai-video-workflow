import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, realpath, rm, stat, type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { renameWithTransientRetry } from "./fs-transient-retry.js";
import { recordInternalProjectWritePath } from "./project-write-lock.js";

export type AtomicWriteMediaKind = "png" | "jpeg" | "webp" | "gif" | "mp4";

export type AtomicWriteErrorCode =
  | "empty-media"
  | "invalid-media-header"
  | "symlink-unsafe"
  | "target-is-directory";

export class AtomicWriteError extends Error {
  readonly code: AtomicWriteErrorCode;

  constructor(code: AtomicWriteErrorCode, message: string) {
    super(message);
    this.name = "AtomicWriteError";
    this.code = code;
  }
}

export interface AtomicWriteOptions {
  encoding?: BufferEncoding;
  mediaKind?: AtomicWriteMediaKind;
  /** 可选根边界：提供时校验证明父链均在该根目录内且不存在任何符号链接跳出。 */
  allowedRoot?: string;
  /** 是否拒绝 allowedRoot 本身是符号链接（默认 false：允许用户通过软链接/目录联结打开的项目根，但严禁根内任意子段为符号链接）。 */
  rejectSymlinkRoot?: boolean;
  /** 测试同步门禁钩子：在临时文件落盘并 fsync 完成后、rename 之前触发。 */
  beforeRename?: () => void | Promise<void>;
  /** 可选取消信号：在 rename 之前检查，若已中止则阻止正式落盘并清理临时文件。 */
  signal?: AbortSignal;
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function hasValidMediaHeader(buffer: Buffer, kind: AtomicWriteMediaKind): boolean {
  switch (kind) {
    case "png":
      return buffer.length >= PNG_MAGIC.length && PNG_MAGIC.every((byte, idx) => buffer[idx] === byte);
    case "jpeg":
      return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    case "webp":
      return (
        buffer.length >= 12 &&
        buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
        buffer.subarray(8, 12).toString("ascii") === "WEBP"
      );
    case "gif": {
      if (buffer.length < 6) return false;
      const head = buffer.subarray(0, 6).toString("ascii");
      return head === "GIF87a" || head === "GIF89a";
    }
    case "mp4":
      return buffer.length >= 12 && buffer.subarray(4, 8).toString("ascii") === "ftyp";
  }
}

function normalizeForCompare(target: string): string {
  return process.platform === "win32" ? target.toLowerCase() : target;
}

function isInsideOrSame(parentResolved: string, childResolved: string): boolean {
  const parentNorm = normalizeForCompare(path.resolve(parentResolved));
  const childNorm = normalizeForCompare(path.resolve(childResolved));
  if (parentNorm === childNorm) return true;
  const rel = path.relative(parentNorm, childNorm);
  return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

async function assertNotSymbolicLink(target: string, role: string): Promise<boolean> {
  try {
    const stats = await lstat(target);
    if (stats.isSymbolicLink()) {
      throw new AtomicWriteError("symlink-unsafe", `${role}为符号链接，已拒绝写入以防越界覆盖。`);
    }
    if (role === "目标文件" && stats.isDirectory()) {
      throw new AtomicWriteError("target-is-directory", "目标路径是目录而非文件，已拒绝写入。");
    }
    return true;
  } catch (error: unknown) {
    if (error instanceof AtomicWriteError) throw error;
    if (isEnoent(error)) return false;
    throw error;
  }
}

function resolveStopAncestors(allowedRoot?: string): string[] {
  const stops: string[] = [];
  if (allowedRoot) {
    stops.push(normalizeForCompare(path.resolve(allowedRoot)));
  }
  const tmpDir = path.resolve(os.tmpdir());
  stops.push(normalizeForCompare(tmpDir));
  const homeDir = os.homedir();
  if (homeDir) {
    stops.push(normalizeForCompare(path.resolve(homeDir)));
  }
  return stops;
}

async function assertNoUnsafeSymlinks(
  targetPath: string,
  allowedRoot?: string,
  rejectSymlinkRoot = false,
): Promise<void> {
  const resolvedTarget = path.resolve(targetPath);

  if (allowedRoot !== undefined) {
    const resolvedRoot = path.resolve(allowedRoot);
    let rootExists: boolean;
    if (rejectSymlinkRoot) {
      if (!isInsideOrSame(resolvedRoot, resolvedTarget)) {
        throw new AtomicWriteError("symlink-unsafe", "目标路径超出允许写入的根目录范围。");
      }
      rootExists = await assertNotSymbolicLink(resolvedRoot, "允许根目录");
    } else {
      try {
        await lstat(resolvedRoot);
        const followed = await stat(resolvedRoot);
        if (!followed.isDirectory()) {
          throw new AtomicWriteError("symlink-unsafe", "允许根目录无效或指向非目录，已拒绝写入。");
        }
        rootExists = true;
      } catch (error: unknown) {
        if (error instanceof AtomicWriteError) throw error;
        if (isEnoent(error)) {
          // 区分「目录尚未创建」与「悬空符号链接」：若 lstat 成功但 stat ENOENT，则是悬空软链接，必须拒绝。
          const linkCheck = await lstat(resolvedRoot).catch(() => null);
          if (linkCheck !== null) {
            throw new AtomicWriteError("symlink-unsafe", "允许根目录无效或指向非目录，已拒绝写入。");
          }
          rootExists = false;
        } else {
          throw error;
        }
      }
    }

    if (rootExists) {
      const realRoot = await realpath(resolvedRoot);
      let rel: string;
      if (isInsideOrSame(resolvedRoot, resolvedTarget)) {
        rel = path.relative(resolvedRoot, resolvedTarget);
      } else if (!rejectSymlinkRoot && isInsideOrSame(realRoot, resolvedTarget)) {
        rel = path.relative(realRoot, resolvedTarget);
      } else {
        throw new AtomicWriteError("symlink-unsafe", "目标路径超出允许写入的根目录范围。");
      }
      const segments = rel.split(path.sep).filter((part) => part.length > 0);
      if (segments.length === 0) {
        throw new AtomicWriteError("target-is-directory", "目标路径是目录而非文件，已拒绝写入。");
      }
      let cursor = realRoot;
      let deepestExisting = realRoot;
      for (let index = 0; index < segments.length; index += 1) {
        cursor = path.join(cursor, segments[index]!);
        const isLast = index === segments.length - 1;
        const exists = await assertNotSymbolicLink(cursor, isLast ? "目标文件" : "父目录");
        if (exists && !isLast) {
          deepestExisting = cursor;
        }
      }
      const realParent = await realpath(deepestExisting);
      if (!isInsideOrSame(realRoot, realParent)) {
        throw new AtomicWriteError("symlink-unsafe", "目标父目录解析后越出根目录边界。");
      }
    } else {
      if (!isInsideOrSame(resolvedRoot, resolvedTarget)) {
        throw new AtomicWriteError("symlink-unsafe", "目标路径超出允许写入的根目录范围。");
      }
      if (rejectSymlinkRoot) {
        // 允许根目录尚未创建（如首次写诊断目录前）：校验近层已有祖先目录非符号链接，避免 realpath ENOENT。
        const stopAncestors = resolveStopAncestors();
        let cursor = path.dirname(resolvedRoot);
        let checkedLevels = 0;
        while (checkedLevels < 8) {
          const normalized = normalizeForCompare(cursor);
          const parent = path.dirname(cursor);
          if (parent === cursor || stopAncestors.includes(normalized)) break;
          await assertNotSymbolicLink(cursor, "父目录");
          checkedLevels += 1;
          cursor = parent;
        }
      } else {
        // 允许根目录尚未创建时：向上定位最近一个已存在祖先，确认它解析为真实目录即可，不误伤用户软链/联结父目录。
        let cursor = path.dirname(resolvedRoot);
        for (;;) {
          const parent = path.dirname(cursor);
          try {
            const followed = await stat(cursor);
            if (!followed.isDirectory()) {
              throw new AtomicWriteError("symlink-unsafe", "父路径不是目录，已拒绝写入。");
            }
            break;
          } catch (error: unknown) {
            if (error instanceof AtomicWriteError) throw error;
            if (isEnoent(error)) {
              const linkCheck = await lstat(cursor).catch(() => null);
              if (linkCheck !== null) {
                throw new AtomicWriteError("symlink-unsafe", "父目录为失效符号链接，已拒绝写入。");
              }
              if (parent === cursor) break;
              cursor = parent;
              continue;
            }
            throw error;
          }
        }
      }
    }
    return;
  }

  // 未指定 allowedRoot 时：检查目标文件本身非符号链接，并沿父目录链向止点（tmpdir / homedir / 至多 5 级）排查符号链接。
  await assertNotSymbolicLink(resolvedTarget, "目标文件");
  const stopAncestors = resolveStopAncestors();
  let cursor = path.dirname(resolvedTarget);
  let checkedLevels = 0;
  while (checkedLevels < 8) {
    const normalized = normalizeForCompare(cursor);
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    if (stopAncestors.includes(normalized)) {
      // tmpdir 本身若是软链（如部分系统默认结构）不拦，但不能是用户可越界的项目子层；此处到达基准止点即可停止。
      break;
    }
    await assertNotSymbolicLink(cursor, "父目录");
    checkedLevels += 1;
    cursor = parent;
  }
}

const MAX_ATOMIC_TEMP_PREFIX_BYTES = 120;

/**
 * Build a same-directory atomic-write temporary filename (`.<prefix>.<pid>.<ts>.<uuid>.tmp`)
 * whose UTF-8 byte length stays strictly <= 185 bytes (well below POSIX/Linux 255-byte NAME_MAX),
 * truncating multi-byte CJK/Unicode prefixes cleanly on code-point boundaries when needed.
 */
export function buildAtomicTempFileName(targetNameOrPath: string): string {
  const rawBase = path.basename(targetNameOrPath) || "atomic";
  const suffix = `.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
  let safePrefix = rawBase;
  if (Buffer.byteLength(rawBase, "utf8") > MAX_ATOMIC_TEMP_PREFIX_BYTES) {
    let usedBytes = 0;
    let truncated = "";
    for (const ch of rawBase) {
      const chBytes = Buffer.byteLength(ch, "utf8");
      if (usedBytes + chBytes > MAX_ATOMIC_TEMP_PREFIX_BYTES) break;
      truncated += ch;
      usedBytes += chBytes;
    }
    safePrefix = truncated || "atomic";
  }
  return `.${safePrefix}${suffix}`;
}

/**
 * 统一原子写盘：
 * 1. 如指定 mediaKind，先校验非空与容器魔数头（不碰磁盘直接拦截）；
 * 2. 校验父目录与目标文件均非越界符号链接；
 * 3. 同目录 `wx` 独占创建 `.tmp` → 写全 → `fileHandle.sync()` (`fsync`) → close → `rename` 整份替换；
 * 4. 任何失败都尽力清理残留 `.tmp`。
 */
export async function atomicWriteFile(
  targetPath: string,
  data: string | Uint8Array,
  options?: AtomicWriteOptions,
): Promise<void> {
  const buffer =
    typeof data === "string"
      ? Buffer.from(data, options?.encoding ?? "utf8")
      : Buffer.isBuffer(data)
        ? data
        : Buffer.from(data.buffer, data.byteOffset, data.byteLength);

  if (options?.mediaKind !== undefined) {
    if (buffer.length === 0) {
      throw new AtomicWriteError("empty-media", "媒体文件内容为空（0 字节），已拒绝落盘。");
    }
    if (!hasValidMediaHeader(buffer, options.mediaKind)) {
      throw new AtomicWriteError(
        "invalid-media-header",
        `媒体文件头与声明格式（${options.mediaKind}）不匹配，已拒绝落盘。`,
      );
    }
  }

  const resolvedTarget = path.resolve(targetPath);
  await assertNoUnsafeSymlinks(resolvedTarget, options?.allowedRoot, options?.rejectSymlinkRoot === true);

  const directory = path.dirname(resolvedTarget);
  await mkdir(directory, { recursive: true });
  const tempPath = path.join(directory, buildAtomicTempFileName(resolvedTarget));

  let handle: FileHandle | null = null;
  try {
    handle = await open(tempPath, "wx", 0o666);
    let offset = 0;
    while (offset < buffer.length) {
      const written = await handle.write(buffer, offset, buffer.length - offset);
      offset += written.bytesWritten;
    }
    await handle.sync();
    await handle.close();
    handle = null;
    await options?.beforeRename?.();
    if (options?.allowedRoot !== undefined) {
      recordInternalProjectWritePath(options.allowedRoot, resolvedTarget);
    }
    await renameWithTransientRetry(tempPath, resolvedTarget, { signal: options?.signal });
    if (options?.allowedRoot !== undefined) {
      recordInternalProjectWritePath(options.allowedRoot, resolvedTarget);
    }
  } catch (error: unknown) {
    if (handle !== null) {
      await handle.close().catch(() => undefined);
    }
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}
