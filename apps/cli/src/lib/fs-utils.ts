import { randomUUID } from "node:crypto";
import fs from "fs-extra";
import { copyFile, open, rename, rm, type FileHandle } from "node:fs/promises";
import path from "node:path";

import { CliUserError } from "./cli-errors.js";

function normalizeForPathCompare(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function compareCodePoints(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

export function isSameOrInsidePath(rootDir: string, candidatePath: string): boolean {
  const relative = path.relative(normalizeForPathCompare(rootDir), normalizeForPathCompare(candidatePath));
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

export function isStrictlyInsidePath(rootDir: string, candidatePath: string): boolean {
  const relative = path.relative(normalizeForPathCompare(rootDir), normalizeForPathCompare(candidatePath));
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * 校验目标根目录已存在、为普通目录且不是符号链接（用于进入 withProjectFileLock 之前，防止借软链在外部目录创建 .cranefilm/ 锁）。
 */
export async function assertExistingNonSymlinkDirectory(targetPath: string, label = "Project root"): Promise<void> {
  const resolved = path.resolve(targetPath);
  const stat = await fs.lstat(resolved).catch((error: unknown) => {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      throw new CliUserError(`${label} does not exist: ${resolved}`);
    }
    throw error;
  });
  if (stat.isSymbolicLink()) {
    throw new CliUserError(`${label} must be a non-symlink directory: ${resolved}`);
  }
  if (!stat.isDirectory()) {
    throw new CliUserError(`${label} must be a directory: ${resolved}`);
  }
}

/**
 * 若目标路径已存在，则校验其必须是普通非软链目录；若目标尚不存在（ENOENT）则放行（供 restore-media-backup --to <新目录> 与写锁入口使用）。
 */
export async function assertNonSymlinkDirectoryIfExists(targetPath: string, label = "Project root"): Promise<void> {
  const resolved = path.resolve(targetPath);
  const stat = await fs.lstat(resolved).catch((error: unknown) => {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      return null;
    }
    throw error;
  });
  if (!stat) {
    return;
  }
  if (stat.isSymbolicLink()) {
    throw new CliUserError(`${label} must be a non-symlink directory: ${resolved}`);
  }
  if (!stat.isDirectory()) {
    throw new CliUserError(`${label} must be a directory: ${resolved}`);
  }
}

/**
 * Verify targetPath stays inside rootDir and no segment from rootDir through targetPath
 * is a symbolic link (does not reject OS-level parent symlinks above rootDir).
 */
export async function assertNoSymlinkInsideRoot(rootDir: string, targetPath: string, label = "目标路径"): Promise<void> {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  if (!isSameOrInsidePath(resolvedRoot, resolvedTarget)) {
    throw new CliUserError(`${label}超出允许根目录：${resolvedTarget}`);
  }

  const rootStat = await fs.lstat(resolvedRoot).catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw err;
  });
  if (!rootStat) {
    return;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new CliUserError(`${label}所在根目录不是普通目录或为符号链接：${resolvedRoot}`);
  }

  const realRoot = await fs.realpath(resolvedRoot);
  const relative = path.relative(resolvedRoot, resolvedTarget);
  if (!relative) {
    return;
  }
  const segments = relative.split(path.sep).filter((segment) => segment.length > 0);
  let cursor = resolvedRoot;
  let deepestExisting = resolvedRoot;
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    const stat = await fs.lstat(cursor).catch((err: unknown) => {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") return null;
      throw err;
    });
    if (!stat) {
      break;
    }
    if (stat.isSymbolicLink()) {
      throw new CliUserError(`${label}包含符号链接，已拒绝操作：${cursor}`);
    }
    deepestExisting = cursor;
    if (!stat.isDirectory()) {
      break;
    }
  }

  const realDeepest = await fs.realpath(deepestExisting);
  if (!isSameOrInsidePath(realRoot, realDeepest)) {
    throw new CliUserError(`${label}解析后超出允许根目录：${resolvedTarget}`);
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

export async function writeTextAtomic(targetPath: string, content: string): Promise<void> {
  const directory = path.dirname(targetPath);
  await fs.ensureDir(directory);
  const temp = path.join(directory, buildAtomicTempFileName(targetPath));
  const buffer = Buffer.from(content, "utf8");
  let handle: FileHandle | null = null;
  try {
    handle = await open(temp, "wx", 0o666);
    let offset = 0;
    while (offset < buffer.length) {
      const written = await handle.write(buffer, offset, buffer.length - offset);
      offset += written.bytesWritten;
    }
    await handle.sync();
    await handle.close();
    handle = null;
    const retryDelaysMs = [15, 30, 60, 120, 200] as const;
    let attempt = 0;
    while (true) {
      try {
        await rename(temp, targetPath);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        const isTransient = code === "EPERM" || code === "EBUSY" || code === "EACCES";
        if (!isTransient || attempt >= retryDelaysMs.length) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]!));
        attempt += 1;
      }
    }
  } catch (error) {
    if (handle !== null) {
      await handle.close().catch(() => undefined);
    }
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * 同目录临时文件 + rename 原子复制（含 Windows 短暂占用重试与失败清理）。
 */
export async function copyFileAtomic(sourceAbs: string, targetAbs: string): Promise<void> {
  const directory = path.dirname(targetAbs);
  await fs.ensureDir(directory);
  const temp = path.join(directory, buildAtomicTempFileName(targetAbs));
  try {
    await copyFile(sourceAbs, temp);
    const retryDelaysMs = [15, 30, 60, 120, 200] as const;
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(temp, targetAbs);
        break;
      } catch (error: unknown) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        const isTransient = code === "EPERM" || code === "EBUSY" || code === "EACCES";
        if (!isTransient || attempt >= retryDelaysMs.length) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]!));
      }
    }
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function writeFileIfMissing(filePath: string, content: string, boundaryRoot?: string): Promise<void> {
  if (boundaryRoot) {
    await assertNoSymlinkInsideRoot(boundaryRoot, filePath);
  }
  const existingStat = await fs.lstat(filePath).catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw err;
  });
  if (existingStat) {
    if (existingStat.isSymbolicLink()) {
      throw new CliUserError(`目标文件是符号链接，已拒绝写入：${filePath}`);
    }
    return;
  }
  await fs.ensureDir(path.dirname(filePath));
  if (boundaryRoot) {
    await assertNoSymlinkInsideRoot(boundaryRoot, filePath);
  }
  try {
    await fs.writeFile(filePath, content, { encoding: "utf8", flag: "wx" });
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException | undefined)?.code !== "EEXIST") {
      throw err;
    }
  }
}

export interface CopyDirectoryOptions {
  overwrite?: boolean;
  /** 可选文件级过滤回调：仅在源条目为普通文件时调用，返回 false 跳过复制该文件。 */
  shouldCopyFile?: (srcPath: string, destPath: string) => boolean;
}

export async function copyDirectory(
  src: string,
  dest: string,
  boundaryRoot?: string,
  options?: CopyDirectoryOptions
): Promise<void> {
  if (boundaryRoot) {
    await assertNoSymlinkInsideRoot(boundaryRoot, dest);
  } else {
    const destStat = await fs.lstat(dest).catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
      throw err;
    });
    if (destStat?.isSymbolicLink()) {
      throw new CliUserError(`目标目录是符号链接，已拒绝写入：${dest}`);
    }
  }
  const overwrite = options?.overwrite ?? true;
  const shouldCopyFile = options?.shouldCopyFile;
  await fs.copy(src, dest, {
    overwrite,
    errorOnExist: false,
    dereference: false,
    filter: (srcPath, destPath) => {
      const srcStat = fs.lstatSync(srcPath);
      if (srcStat.isSymbolicLink()) {
        throw new CliUserError(`拒绝复制符号链接源文件：${srcPath}`);
      }
      try {
        const stat = fs.lstatSync(destPath);
        if (stat.isSymbolicLink()) {
          throw new CliUserError(`目标路径包含符号链接，已拒绝覆盖：${destPath}`);
        }
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
          throw err;
        }
      }
      if (srcStat.isFile() && shouldCopyFile && !shouldCopyFile(srcPath, destPath)) {
        return false;
      }
      return true;
    }
  });
}
