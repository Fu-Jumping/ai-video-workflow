// 缺失原图恢复（单条重连 / 选定目录按 sha256 优先、文件名回退批量重连）：
// 仅恢复原图文件与相对路径，绝不篡改已定稿/已生成镜头的 mountedSha256 版本快照锁。
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { assetLibraryDraftsDirectory, assetLibraryReferencesDirectory } from "ai-video-workflow/lib/media-records";

import { atomicWriteFile } from "../project/atomic-write.js";
import { withProjectWriteLock } from "../project/project-write-lock.js";
import { detectVideoContainer, inspectImageBuffer } from "./dedupe.js";
import { isSafeProjectFilePresent, readReferencesIndex, toReferenceViewItem, writeReferencesIndexUnsafe } from "./library.js";
import type { ReferenceViewItem } from "./types.js";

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
    rawBytes = Buffer.from(input.bytesBase64, "base64");
  } else if (typeof input.sourceFilePath === "string" && input.sourceFilePath.trim().length > 0) {
    const abs = path.resolve(input.sourceFilePath);
    try {
      const info = await lstat(abs);
      if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > 32 * 1024 * 1024) {
        return { ok: false, code: "relink-source-unreadable", message: "重连源文件必须是不超过 32MB 的常规非链接文件。" };
      }
      rawBytes = await readFile(abs);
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

    let mediaKind: "png" | "jpeg" | "webp" | "mp4";
    let sha256: string;
    let width = curr.width;
    let height = curr.height;
    let dHash = curr.dHash;
    let mime = curr.mime;
    if (curr.mediaKind === "video" || detectVideoContainer(rawBytes) === "mp4") {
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
    const targetName = path.basename(curr.relativePath, path.extname(curr.relativePath)) + "_" + sha256.slice(0, 6) + ext;
    const relativePath = `${targetDirRel}/${targetName}`.replaceAll("\\", "/");
    const targetAbs = path.join(projectRoot, targetDirRel, targetName);
    await mkdir(path.dirname(targetAbs), { recursive: true });
    await atomicWriteFile(targetAbs, rawBytes, { mediaKind, allowedRoot: projectRoot });

    const updated = {
      ...curr,
      fileName: suppliedName || curr.fileName,
      relativePath,
      mime,
      width,
      height,
      bytes: rawBytes.length,
      sha256,
      dHash,
      // usages 里的 mountedSha256 快照锁原封保留，不破坏历史锁定记录。
      updatedAt: new Date().toISOString(),
    };
    const nextItems = index.items.slice();
    nextItems[idx] = updated;
    await writeReferencesIndexUnsafe(projectRoot, { version: 1, items: nextItems, updatedAt: updated.updatedAt });
    return { ok: true as const, item: await toReferenceViewItem(projectRoot, updated) };
  });
}

async function scanFolderFiles(rootDir: string, depth = 0, maxDepth = 3): Promise<string[]> {
  if (depth > maxDepth) return [];
  let entries;
  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await scanFolderFiles(full, depth + 1, maxDepth)));
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if ([".png", ".jpg", ".jpeg", ".webp", ".mp4"].includes(ext)) {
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
    }
  | { ok: false; code: string; message: string }
> {
  const candidates = await scanFolderFiles(path.resolve(folderPath));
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
  const byFileName = new Map<string, { absPath: string; size: number }>();
  for (const absPath of candidates) {
    try {
      const info = await lstat(absPath);
      if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > 32 * 1024 * 1024) continue;
      const sha = await hashFileSha256(absPath);
      const entry = { absPath, size: info.size };
      bySha256.set(sha, entry);
      const lowerName = path.basename(absPath).toLowerCase();
      if (!byFileName.has(lowerName)) {
        byFileName.set(lowerName, entry);
      }
    } catch {
      continue;
    }
  }

  return withProjectWriteLock(projectRoot, async () => {
    const index = await readReferencesIndex(projectRoot);
    const relinkedIds: string[] = [];
    const stillMissingIds: string[] = [];
    const nextItems = index.items.slice();

    for (let i = 0; i < nextItems.length; i += 1) {
      const item = nextItems[i]!;
      const present = await isSafeProjectFilePresent(projectRoot, item.relativePath);
      if (present.present) continue;

      const match = bySha256.get(item.sha256) ?? byFileName.get(item.fileName.toLowerCase());
      if (match === undefined) {
        stillMissingIds.push(item.id);
        continue;
      }

      let rawBytes: Buffer;
      try {
        rawBytes = await readFile(match.absPath);
      } catch {
        stillMissingIds.push(item.id);
        continue;
      }
      if (rawBytes.length <= 0 || rawBytes.length > 32 * 1024 * 1024) {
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
      const targetName = path.basename(item.relativePath);
      const relativePath = `${targetDirRel}/${targetName}`.replaceAll("\\", "/");
      const targetAbs = path.join(projectRoot, targetDirRel, targetName);
      await mkdir(path.dirname(targetAbs), { recursive: true });
      await atomicWriteFile(targetAbs, rawBytes, { mediaKind: writeKind, allowedRoot: projectRoot });

      nextItems[i] = {
        ...item,
        relativePath,
        mime,
        width,
        height,
        bytes: rawBytes.length,
        sha256,
        dHash,
        updatedAt: new Date().toISOString(),
      };
      relinkedIds.push(item.id);
    }

    if (relinkedIds.length > 0) {
      await writeReferencesIndexUnsafe(projectRoot, { version: 1, items: nextItems, updatedAt: new Date().toISOString() });
    }
    return {
      ok: true as const,
      relinkedCount: relinkedIds.length,
      relinkedIds,
      stillMissingIds,
    };
  });
}
