import { randomUUID } from "node:crypto";
import fs from "fs-extra";
import { open, rename, rm, type FileHandle } from "node:fs/promises";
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
      if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
      throw err;
    });
    if (!stat) {
      break;
    }
    if (stat.isSymbolicLink()) {
      throw new CliUserError(`${label}包含符号链接，已拒绝操作：${cursor}`);
    }
    deepestExisting = cursor;
  }

  const realDeepest = await fs.realpath(deepestExisting);
  if (!isSameOrInsidePath(realRoot, realDeepest)) {
    throw new CliUserError(`${label}解析后超出允许根目录：${resolvedTarget}`);
  }
}

export async function writeTextAtomic(targetPath: string, content: string): Promise<void> {
  const directory = path.dirname(targetPath);
  await fs.ensureDir(directory);
  const temp = path.join(
    directory,
    `.${path.basename(targetPath)}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`
  );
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

export async function copyDirectory(src: string, dest: string, boundaryRoot?: string): Promise<void> {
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
  await fs.copy(src, dest, {
    overwrite: true,
    errorOnExist: false,
    dereference: false,
    filter: (srcPath, destPath) => {
      if (fs.lstatSync(srcPath).isSymbolicLink()) {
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
      return true;
    }
  });
}
