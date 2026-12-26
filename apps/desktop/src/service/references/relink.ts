// 缺失原图恢复（单条重连 / 选定目录按 sha256 优先、文件名回退批量重连）：
// 仅恢复原图文件与相对路径，绝不篡改已定稿/已生成镜头的 mountedSha256 版本快照锁。
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { assetLibraryDraftsDirectory, assetLibraryReferencesDirectory } from "cranefilm/lib/media-records";

import { atomicWriteFile } from "../project/atomic-write.js";
import { withProjectWriteLock } from "../project/project-write-lock.js";
import { detectVideoContainer, inspectImageBuffer } from "./dedupe.js";
import { isSafeProjectFilePresent, readReferencesIndex, toReferenceViewItem, writeReferencesIndexUnsafe } from "./library.js";
import { DEVICE_PATH_PREFIX_PATTERN, isBase64WithinMaxBytes, verifyNoSymlinkInsideRoot } from "./safe-media-ref.js";
import type { ReferenceViewItem } from "./types.js";

const MAX_RELINK_BYTES = 32 * 1024 * 1024;
const MAX_SCAN_FILES = 5000;

function buildRelinkedTargetFileName(currRelPath: string, sha256: string, ext: string): string {
  const rawStem = path
    .basename(currRelPath, path.extname(currRelPath))
    .replace(/_(?:[0-9a-f]{8}|[0-9a-f]{6})$/iu, "");
  return `${rawStem || "reference"}_${sha256.slice(0, 8)}${ext}`;
}

function isInsidePathLex(root: string, candidate: string): boolean {
  const normRoot = process.platform === "win32" ? path.resolve(root).toLowerCase() : path.resolve(root);
  const normCand = process.platform === "win32" ? path.resolve(candidate).toLowerCase() : path.resolve(candidate);
  const rel = path.relative(normRoot, normCand);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

async function resolvesInsideProjectReal(projectRoot: string, candidate: string): Promise<boolean> {
  const realRoot = await realpath(projectRoot).catch(() => null);
  const realCand = await realpath(candidate).catch(() => null);
  if (!realRoot || !realCand) return false;
  return isInsidePathLex(realRoot, realCand);
}

export async function relinkSingleReference(
  projectRoot: string,
  input: {
    referenceId: string;
    sourceFilePath?: string;
    bytesBase64?: string;
    fileName?: string;
  },
): Promise<{ ok: true; item: ReferenceViewItem } | { ok: false; code: string; message: string }> {
  let rawBytes: Buffer;
  let suppliedName = input.fileName?.trim() || "";
  if (typeof input.bytesBase64 === "string" && input.bytesBase64.length > 0) {
    if (!isBase64WithinMaxBytes(input.bytesBase64, MAX_RELINK_BYTES)) {
      return { ok: false, code: "relink-source-unreadable", message: "重连源文件体积超过 32MB 上限。" };
    }
    rawBytes = Buffer.from(input.bytesBase64, "base64");
    if (rawBytes.length <= 0 || rawBytes.length > MAX_RELINK_BYTES) {
      return { ok: false, code: "relink-source-unreadable", message: "重连源文件必须是不超过 32MB 的有效文件。" };
    }
  } else if (typeof input.sourceFilePath === "string" && input.sourceFilePath.trim().length > 0) {
    const trimmedSource = input.sourceFilePath.trim();
    if (DEVICE_PATH_PREFIX_PATTERN.test(trimmedSource)) {
      return { ok: false, code: "relink-source-unreadable", message: "不支持从设备路径重连源文件。" };
    }
    const abs = path.resolve(trimmedSource);
    if (DEVICE_PATH_PREFIX_PATTERN.test(abs)) {
      return { ok: false, code: "relink-source-unreadable", message: "不支持从设备路径重连源文件。" };
    }
    try {
      const lexInside = (() => {
        const normRoot = process.platform === "win32" ? path.resolve(projectRoot).toLowerCase() : path.resolve(projectRoot);
        const normCand = process.platform === "win32" ? path.resolve(abs).toLowerCase() : path.resolve(abs);
        const rel = path.relative(normRoot, normCand);
        return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
      })();
      if (!lexInside && (await resolvesInsideProjectReal(projectRoot, abs))) {
        return { ok: false, code: "relink-source-unreadable", message: "重连源文件经外部符号链接指向项目内部，已拒绝。" };
      }
      if (lexInside) {
        const verified = await verifyNoSymlinkInsideRoot(projectRoot, abs, { expect: "file" });
        if (!verified.ok) {
          return { ok: false, code: "relink-source-unreadable", message: "重连源文件包含符号链接或已越界。" };
        }
      }
      const info = await lstat(abs);
      if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > MAX_RELINK_BYTES) {
        return { ok: false, code: "relink-source-unreadable", message: "重连源文件必须是不超过 32MB 的常规非链接文件。" };
      }
      rawBytes = await readFile(abs);
      if (rawBytes.length <= 0 || rawBytes.length > MAX_RELINK_BYTES) {
        return { ok: false, code: "relink-source-unreadable", message: "重连源文件必须是不超过 32MB 的常规非链接文件。" };
      }
      if (!suppliedName) suppliedName = path.basename(abs);
    } catch {
      return { ok: false, code: "relink-source-unreadable", message: "无法读取重连源文件。" };
    }
  } else {
    return { ok: false, code: "invalid-input", message: "重连原图必须提供新文件。" };
  }

  return withProjectWriteLock(projectRoot, async () => {
    const index = await readReferencesIndex(projectRoot);
    const idx = index.items.findIndex((it) => it.id === input.referenceId);
    if (idx < 0) return { ok: false as const, code: "reference-not-found", message: `未找到参考图记录：${input.referenceId}` };
    const curr = index.items[idx]!;
    if (curr.kind === "document" || curr.mediaKind === "document") {
      return { ok: false as const, code: "relink-unsupported-media", message: "参考文档请使用导入参考文档重新收编，不支持图片重连。" };
    }

    let mediaKind: "png" | "jpeg" | "webp" | "mp4";
    let sha256: string;
    let width = curr.width;
    let height = curr.height;
    let dHash = curr.dHash;
    let mime = curr.mime;
    if (curr.mediaKind === "video") {
      if (detectVideoContainer(rawBytes) !== "mp4") {
        return { ok: false as const, code: "invalid-media-format", message: "所选文件不是合法的 MP4 视频。" };
      }
      mediaKind = "mp4";
      mime = "video/mp4";
      sha256 = createHash("sha256").update(rawBytes).digest("hex");
    } else {
      try {
        const inspected = inspectImageBuffer(rawBytes);
        mediaKind = inspected.format;
        mime = inspected.mime;
        width = inspected.width;
        height = inspected.height;
        sha256 = inspected.sha256;
        dHash = inspected.dHash;
      } catch (error: unknown) {
        return { ok: false as const, code: "invalid-media-format", message: error instanceof Error ? error.message : "图片格式不合法。" };
      }
    }

    const targetDirRel = curr.origin === "freeform_gen" ? assetLibraryDraftsDirectory : assetLibraryReferencesDirectory;
    const ext = mediaKind === "jpeg" ? ".jpg" : `.${mediaKind}`;
    const targetName = buildRelinkedTargetFileName(curr.relativePath, sha256, ext);
    const relativePath = `${targetDirRel}/${targetName}`.replaceAll("\\", "/");
    const targetAbs = path.join(projectRoot, targetDirRel, targetName);
    const dirCheck = await verifyNoSymlinkInsideRoot(projectRoot, path.dirname(targetAbs), { allowMissing: true, expect: "dir" });
    if (!dirCheck.ok) {
      return { ok: false as const, code: "path-unsafe", message: "目标参考目录包含符号链接或越界，已拒绝写入。" };
    }
    await mkdir(path.dirname(targetAbs), { recursive: true });
    await atomicWriteFile(targetAbs, rawBytes, { mediaKind, allowedRoot: projectRoot });

    const contentChanged = sha256 !== curr.sha256;
    const updated = {
      ...curr,
      fileName: suppliedName || curr.fileName,
      relativePath,
      mime,
      mimeType: mime,
      width,
      height,
      bytes: rawBytes.length,
      sizeBytes: rawBytes.length,
      sha256,
      dHash,
      crops: contentChanged ? [] : curr.crops,
      // usages 里的 mountedSha256 快照锁原封保留，不破坏历史锁定记录。
      updatedAt: new Date().toISOString(),
    };
    const nextItems = index.items.slice();
    nextItems[idx] = updated;
    await writeReferencesIndexUnsafe(projectRoot, { version: 1, schemaVersion: 1, items: nextItems, updatedAt: updated.updatedAt });
    return { ok: true as const, item: await toReferenceViewItem(projectRoot, updated) };
  });
}

async function scanFolderFiles(
  rootDir: string,
  depth = 0,
  maxDepth = 3,
  counter: { count: number } = { count: 0 },
): Promise<string[]> {
  if (depth > maxDepth || counter.count >= MAX_SCAN_FILES) return [];
  let entries;
  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    if (counter.count >= MAX_SCAN_FILES) break;
    if (entry.isSymbolicLink()) continue;
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await scanFolderFiles(full, depth + 1, maxDepth, counter)));
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if ([".png", ".jpg", ".jpeg", ".webp", ".mp4"].includes(ext)) {
        counter.count += 1;
        files.push(full);
      }
    }
  }
  return files;
}

export async function relinkMissingReferencesFromFolder(
  projectRoot: string,
  folderPath: string,
): Promise<
  | {
      ok: true;
      relinkedCount: number;
      relinkedIds: string[];
      stillMissingIds: string[];
      ambiguousIds?: string[];
    }
  | { ok: false; code: string; message: string }
> {
  const trimmedFolder = folderPath.trim();
  if (!trimmedFolder || DEVICE_PATH_PREFIX_PATTERN.test(trimmedFolder)) {
    return { ok: false, code: "relink-folder-invalid", message: "所选文件夹路径无效或属于设备路径。" };
  }
  const resolvedFolder = path.resolve(trimmedFolder);
  if (DEVICE_PATH_PREFIX_PATTERN.test(resolvedFolder)) {
    return { ok: false, code: "relink-folder-invalid", message: "所选文件夹路径无效或属于设备路径。" };
  }
  const folderInfo = await lstat(resolvedFolder).catch(() => null);
  if (!folderInfo || folderInfo.isSymbolicLink() || !folderInfo.isDirectory()) {
    return { ok: false, code: "relink-folder-invalid", message: "所选重连目录不存在、不是文件夹或为符号链接。" };
  }
  const folderLexInside = (() => {
    const normRoot = process.platform === "win32" ? path.resolve(projectRoot).toLowerCase() : path.resolve(projectRoot);
    const normCand = process.platform === "win32" ? path.resolve(resolvedFolder).toLowerCase() : path.resolve(resolvedFolder);
    const rel = path.relative(normRoot, normCand);
    return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  })();
  if (!folderLexInside && (await resolvesInsideProjectReal(projectRoot, resolvedFolder))) {
    return { ok: false, code: "relink-folder-invalid", message: "所选重连目录经外部符号链接指向项目内部，已拒绝。" };
  }
  if (folderLexInside) {
    const folderCheck = await verifyNoSymlinkInsideRoot(projectRoot, resolvedFolder, { expect: "dir" });
    if (!folderCheck.ok) {
      return { ok: false, code: "relink-folder-invalid", message: "所选重连目录路径包含符号链接或越界。" };
    }
  }
  const candidates = await scanFolderFiles(resolvedFolder);
  if (candidates.length === 0) {
    return { ok: false, code: "relink-folder-empty", message: "所选文件夹下未扫描到图片或视频文件。" };
  }

  const hashFileSha256 = (absPath: string): Promise<string> =>
    new Promise((resolve, reject) => {
      const hash = createHash("sha256");
      const stream = createReadStream(absPath);
      stream.on("data", (chunk) => hash.update(chunk));
      stream.on("error", reject);
      stream.on("end", () => resolve(hash.digest("hex")));
    });

  const bySha256 = new Map<string, { absPath: string; size: number }>();
  const byFileName = new Map<string, { absPath: string; size: number; sha256: string }>();
  const ambiguousFileNames = new Set<string>();
  for (const absPath of candidates) {
    try {
      const info = await lstat(absPath);
      if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > MAX_RELINK_BYTES) continue;
      const sha = await hashFileSha256(absPath);
      const entry = { absPath, size: info.size };
      if (!bySha256.has(sha)) {
        bySha256.set(sha, entry);
      }
      const lowerName = path.basename(absPath).toLowerCase();
      if (ambiguousFileNames.has(lowerName)) {
        continue;
      }
      const existing = byFileName.get(lowerName);
      if (existing === undefined) {
        byFileName.set(lowerName, { ...entry, sha256: sha });
      } else if (existing.sha256 !== sha) {
        byFileName.delete(lowerName);
        ambiguousFileNames.add(lowerName);
      }
    } catch {
      continue;
    }
  }

  return withProjectWriteLock(projectRoot, async () => {
    const index = await readReferencesIndex(projectRoot);
    const relinkedIds: string[] = [];
    const stillMissingIds: string[] = [];
    const ambiguousIds: string[] = [];
    const nextItems = index.items.slice();

    for (let i = 0; i < nextItems.length; i += 1) {
      const item = nextItems[i]!;
      if (item.kind === "document" || item.mediaKind === "document") continue;
      const present = await isSafeProjectFilePresent(projectRoot, item.relativePath);
      if (present.present) continue;

      const lowerFileName = item.fileName.toLowerCase();
      const shaMatch = bySha256.get(item.sha256);
      const match = shaMatch ?? (ambiguousFileNames.has(lowerFileName) ? undefined : byFileName.get(lowerFileName));
      if (match === undefined) {
        stillMissingIds.push(item.id);
        if (shaMatch === undefined && ambiguousFileNames.has(lowerFileName)) {
          ambiguousIds.push(item.id);
        }
        continue;
      }

      let rawBytes: Buffer;
      try {
        const recheck = await lstat(match.absPath);
        if (!recheck.isFile() || recheck.isSymbolicLink() || recheck.size <= 0 || recheck.size > MAX_RELINK_BYTES) {
          stillMissingIds.push(item.id);
          continue;
        }
        rawBytes = await readFile(match.absPath);
      } catch {
        stillMissingIds.push(item.id);
        continue;
      }
      if (rawBytes.length <= 0 || rawBytes.length > MAX_RELINK_BYTES) {
        stillMissingIds.push(item.id);
        continue;
      }
      let writeKind: "png" | "jpeg" | "webp" | "mp4" = "png";
      let width = item.width;
      let height = item.height;
      let sha256 = item.sha256;
      let dHash = item.dHash;
      let mime = item.mime;
      if (item.mediaKind === "video") {
        if (detectVideoContainer(rawBytes) !== "mp4") {
          stillMissingIds.push(item.id);
          continue;
        }
        writeKind = "mp4";
        mime = "video/mp4";
        sha256 = createHash("sha256").update(rawBytes).digest("hex");
      } else {
        try {
          const inspected = inspectImageBuffer(rawBytes);
          writeKind = inspected.format;
          mime = inspected.mime;
          width = inspected.width;
          height = inspected.height;
          sha256 = inspected.sha256;
          dHash = inspected.dHash;
        } catch {
          stillMissingIds.push(item.id);
          continue;
        }
      }

      const targetDirRel = item.origin === "freeform_gen" ? assetLibraryDraftsDirectory : assetLibraryReferencesDirectory;
      const ext = writeKind === "jpeg" ? ".jpg" : `.${writeKind}`;
      const targetName = buildRelinkedTargetFileName(item.relativePath, sha256, ext);
      const relativePath = `${targetDirRel}/${targetName}`.replaceAll("\\", "/");
      const targetAbs = path.join(projectRoot, targetDirRel, targetName);
      const dirCheck = await verifyNoSymlinkInsideRoot(projectRoot, path.dirname(targetAbs), { allowMissing: true, expect: "dir" });
      if (!dirCheck.ok) {
        stillMissingIds.push(item.id);
        continue;
      }
      await mkdir(path.dirname(targetAbs), { recursive: true });
      await atomicWriteFile(targetAbs, rawBytes, { mediaKind: writeKind, allowedRoot: projectRoot });

      const contentChanged = sha256 !== item.sha256;
      nextItems[i] = {
        ...item,
        relativePath,
        mime,
        mimeType: mime,
        width,
        height,
        bytes: rawBytes.length,
        sizeBytes: rawBytes.length,
        sha256,
        dHash,
        crops: contentChanged ? [] : item.crops,
        updatedAt: new Date().toISOString(),
      };
      relinkedIds.push(item.id);
    }

    if (relinkedIds.length > 0) {
      await writeReferencesIndexUnsafe(projectRoot, { version: 1, schemaVersion: 1, items: nextItems, updatedAt: new Date().toISOString() });
    }
    return {
      ok: true as const,
      relinkedCount: relinkedIds.length,
      relinkedIds,
      stillMissingIds,
      ...(ambiguousIds.length > 0 ? { ambiguousIds } : {}),
    };
  });
}
