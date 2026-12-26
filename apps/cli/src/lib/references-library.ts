// 跨端共享参考素材与外部参考文档收编库（.cranefilm/references.json）：
// - 图片/视频经 SHA-256 去重复制入 assets/library/references/；
// - 文档按项目是否开启 Step 0 自动分流至 00_前期研究/_资料库/SRC-xxxx/ 或 assets/library/docs/DOC-xxxx/；
// - 与桌面端 .cranefilm/references.json（version: 1 / schemaVersion: 1）双向完全兼容；
// - 导出严格零写盘只读函数 readReferencesIndexReadOnly，供 MCP / 只读查询直接复用。
import crypto, { randomUUID } from "node:crypto";
import { createReadStream, type Stats } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import fs from "fs-extra";

import { CliUserError } from "./cli-errors.js";
import { researchStepEnabled } from "./constants.js";
import {
  assertExistingNonSymlinkDirectory,
  assertNoSymlinkInsideRoot,
  compareCodePoints,
  copyFileAtomic,
  isSameOrInsidePath,
  writeTextAtomic
} from "./fs-utils.js";
import { assetLibraryReferencesDirectory, resolveSafeProjectRelativePath } from "./media-records.js";
import {
  hasValidMediaMagicForExtension,
  isManagedProjectSourcePath,
  readFileHeaderBytes
} from "./media-source-safety.js";
import { readProjectConfig } from "./project-config.js";
import { withProjectFileLock } from "./project-file-lock.js";
import { assertExistingDirectory } from "./project-root.js";
import { ingestResearchSource } from "./research.js";
import { normalizeSafeExternalHttpUrl } from "./url-safety.js";

export const REFERENCES_INDEX_REL_PATH = ".cranefilm/references.json";
export const ASSET_LIBRARY_DOCS_DIRECTORY = "assets/library/docs";
export const REFERENCES_SCHEMA_VERSION = 1 as const;

export const MAX_REFERENCE_IMAGE_OR_DOC_BYTES = 50 * 1024 * 1024;
export const MAX_REFERENCE_VIDEO_BYTES = 500 * 1024 * 1024;

export const SUPPORTED_IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".bmp"
]);

export const SUPPORTED_VIDEO_EXTENSIONS: ReadonlySet<string> = new Set([
  ".mp4",
  ".mov",
  ".webm",
  ".mkv"
]);

export const SUPPORTED_DOCUMENT_EXTENSIONS: ReadonlySet<string> = new Set([
  ".md",
  ".txt",
  ".pdf",
  ".docx",
  ".doc",
  ".xlsx",
  ".xls",
  ".pptx",
  ".ppt",
  ".csv",
  ".json",
  ".rtf",
  ".html",
  ".htm",
  ".epub"
]);

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".doc": "application/msword",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xls": "application/vnd.ms-excel",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".ppt": "application/vnd.ms-powerpoint",
  ".csv": "text/csv",
  ".json": "application/json",
  ".rtf": "application/rtf",
  ".html": "text/html",
  ".htm": "text/html",
  ".epub": "application/epub+zip"
};

const DOC_ID_PATTERN = /^DOC-(\d{4})$/u;
const DEVICE_PATH_PREFIX_PATTERN = /^[\\/]{2}[?.][\\/]/u;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
const OS_ROOT_SYMLINK_ALLOWLIST = new Set(["/tmp", "/var", "/etc"]);

export type SharedReferenceKind = "image" | "video" | "document";
export type SharedReferenceOrigin = "external" | "freeform_gen" | "promoted_candidate";

export interface SharedReferenceMetadataFields {
  title?: string;
  sourceNote?: string;
  sourcePlatform?: string;
  sourceModel?: string;
  sourcePrompt?: string;
  sourceUrl?: string;
  tags?: string[];
  batchNote?: string;
}

export interface SharedReferenceRecord extends SharedReferenceMetadataFields {
  id: string;
  fileName: string;
  relativePath: string;
  /** 跨端统一分类字段；老条目缺失时按 mediaKind / mimeType 推导。 */
  kind?: SharedReferenceKind;
  /** 桌面端兼容字段。 */
  mediaKind: SharedReferenceKind;
  mime: string;
  mimeType?: string;
  sha256: string;
  dHash: string;
  width: number;
  height: number;
  bytes: number;
  sizeBytes?: number;
  origin: SharedReferenceOrigin;
  sourceNote: string;
  sourceId?: string;
  intent?: string;
  characterSubtype?: string;
  strength?: string;
  realisticFaceNotice?: boolean;
  crops: unknown[];
  usages: unknown[];
  createdAt: string;
  updatedAt: string;
}

export interface SharedReferencesIndexFile {
  version: 1;
  schemaVersion: 1;
  items: SharedReferenceRecord[];
  updatedAt: string;
}

export type ReadReferencesIndexReadOnlyResult =
  | {
      ok: true;
      exists: boolean;
      corrupt: false;
      schemaVersion: 1;
      updatedAt: string | null;
      items: SharedReferenceRecord[];
    }
  | {
      ok: false;
      exists: true;
      corrupt: true;
      error: string;
      items: [];
    };

export interface ImportProjectReferenceOptions extends SharedReferenceMetadataFields {
  /** 待收编的单文件或单层目录路径（与 sources 二选一）。 */
  source?: string;
  /** 批量待收编文件路径列表。 */
  sources?: string[];
  /** 限定本次允许收编的类型（默认支持图片/视频/文档全类型）。 */
  allowedKinds?: readonly SharedReferenceKind[];
}

export interface ImportedProjectReferenceItem {
  deduplicated: boolean;
  kind: SharedReferenceKind;
  storageBucket: "references" | "research" | "docs";
  record: SharedReferenceRecord;
}

export interface ImportProjectReferenceResult {
  ok: true;
  projectRoot: string;
  importedCount: number;
  deduplicatedCount: number;
  skippedCount: number;
  items: ImportedProjectReferenceItem[];
  skipped: Array<{ fileName: string; reason: string }>;
  warnings: string[];
}

export interface ListedProjectReferenceItem extends SharedReferenceRecord {
  kind: SharedReferenceKind;
  mimeType: string;
  sizeBytes: number;
  missingOnDisk: boolean;
}

export interface ListProjectReferencesResult {
  ok: true;
  projectRoot: string;
  kind: "all" | SharedReferenceKind;
  totalCount: number;
  counts: {
    all: number;
    image: number;
    video: number;
    document: number;
  };
  items: ListedProjectReferenceItem[];
}

export function classifyReferenceExtension(fileNameOrPath: string): SharedReferenceKind | null {
  const ext = path.extname(fileNameOrPath).toLowerCase();
  if (SUPPORTED_IMAGE_EXTENSIONS.has(ext)) return "image";
  if (SUPPORTED_VIDEO_EXTENSIONS.has(ext)) return "video";
  if (SUPPORTED_DOCUMENT_EXTENSIONS.has(ext)) return "document";
  return null;
}

export function resolveReferenceKind(record: Partial<SharedReferenceRecord>): SharedReferenceKind {
  if (record.kind === "image" || record.kind === "video" || record.kind === "document") {
    return record.kind;
  }
  if (record.mediaKind === "image" || record.mediaKind === "video" || record.mediaKind === "document") {
    return record.mediaKind;
  }
  const mime = (record.mimeType ?? record.mime ?? "").toLowerCase();
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("image/")) return "image";
  if (mime.length > 0) return "document";
  const byExt = typeof record.relativePath === "string" ? classifyReferenceExtension(record.relativePath) : null;
  return byExt ?? "image";
}

export function normalizeSafeReferenceUrl(raw: string | undefined): string | undefined {
  return normalizeSafeExternalHttpUrl(raw);
}

export function normalizeReferenceTags(raw: string[] | string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const parts = Array.isArray(raw) ? raw : raw.split(/[,，]/u);
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const part of parts) {
    const trimmed = String(part).trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    clean.push(trimmed.slice(0, 60));
    if (clean.length >= 30) break;
  }
  return clean.length > 0 ? clean : undefined;
}

function normalizeOptionalText(raw: string | undefined, maxLen = 2000): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.slice(0, maxLen);
}

function normalizeRecord(raw: Record<string, unknown>): SharedReferenceRecord | null {
  if (typeof raw.id !== "string" || raw.id.trim().length === 0) return null;
  if (typeof raw.relativePath !== "string" || raw.relativePath.trim().length === 0) return null;
  const kind = resolveReferenceKind(raw as Partial<SharedReferenceRecord>);
  const mime =
    typeof raw.mime === "string" && raw.mime.trim().length > 0
      ? raw.mime
      : typeof raw.mimeType === "string" && raw.mimeType.trim().length > 0
        ? raw.mimeType
        : MIME_BY_EXTENSION[path.extname(raw.relativePath).toLowerCase()] ?? "application/octet-stream";
  const bytes =
    typeof raw.bytes === "number" && Number.isFinite(raw.bytes)
      ? raw.bytes
      : typeof raw.sizeBytes === "number" && Number.isFinite(raw.sizeBytes)
        ? raw.sizeBytes
        : 0;
  const createdAt = typeof raw.createdAt === "string" ? raw.createdAt : new Date(0).toISOString();
  const updatedAt = typeof raw.updatedAt === "string" ? raw.updatedAt : createdAt;
  const origin: SharedReferenceOrigin =
    raw.origin === "freeform_gen" || raw.origin === "promoted_candidate" ? raw.origin : "external";

  const normalized: SharedReferenceRecord = {
    ...(raw as unknown as SharedReferenceRecord),
    id: raw.id,
    fileName: typeof raw.fileName === "string" && raw.fileName.length > 0 ? raw.fileName : path.posix.basename(raw.relativePath.replaceAll("\\", "/")),
    relativePath: raw.relativePath.replaceAll("\\", "/"),
    kind,
    mediaKind: kind,
    mime,
    mimeType: mime,
    sha256: typeof raw.sha256 === "string" ? raw.sha256 : "",
    dHash: typeof raw.dHash === "string" && raw.dHash.length > 0 ? raw.dHash : "0000000000000000",
    width: typeof raw.width === "number" && Number.isFinite(raw.width) ? raw.width : 0,
    height: typeof raw.height === "number" && Number.isFinite(raw.height) ? raw.height : 0,
    bytes,
    sizeBytes: bytes,
    origin,
    sourceNote: typeof raw.sourceNote === "string" ? raw.sourceNote : "",
    crops: Array.isArray(raw.crops) ? raw.crops : [],
    usages: Array.isArray(raw.usages) ? raw.usages : [],
    createdAt,
    updatedAt
  };
  return normalized;
}

/**
 * 严格零写盘只读读取 `.cranefilm/references.json`：
 * - 文件缺失返回 `{ ok: true, exists: false, corrupt: false, items: [] }`；
 * - 文件损坏或非普通文件返回 `{ ok: false, exists: true, corrupt: true, error, items: [] }`；
 * - 绝不写 `.corrupt-*.bak` 文件、绝不创建 `.cranefilm/` 目录、绝不获取写锁。
 */
export async function readReferencesIndexReadOnly(projectRoot: string): Promise<ReadReferencesIndexReadOnlyResult> {
  const resolvedRoot = path.resolve(projectRoot);
  const avwDir = path.join(resolvedRoot, ".cranefilm");
  const indexPath = path.join(avwDir, "references.json");

  const avwStat = await fsp.lstat(avwDir).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw error;
  });
  if (avwStat === null) {
    return { ok: true, exists: false, corrupt: false, schemaVersion: 1, updatedAt: null, items: [] };
  }
  if (avwStat.isSymbolicLink() || !avwStat.isDirectory()) {
    return {
      ok: false,
      exists: true,
      corrupt: true,
      error: ".cranefilm 不是普通目录（发现符号链接或非目录）。",
      items: []
    };
  }

  const fileStat = await fsp.lstat(indexPath).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw error;
  });
  if (fileStat === null) {
    return { ok: true, exists: false, corrupt: false, schemaVersion: 1, updatedAt: null, items: [] };
  }
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    return {
      ok: false,
      exists: true,
      corrupt: true,
      error: ".cranefilm/references.json 不是常规文件（发现符号链接或目录）。",
      items: []
    };
  }

  let rawText: string;
  try {
    rawText = await fsp.readFile(indexPath, "utf8");
  } catch (error: unknown) {
    return {
      ok: false,
      exists: true,
      corrupt: true,
      error: `无法读取 .cranefilm/references.json：${error instanceof Error ? error.message : String(error)}`,
      items: []
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText) as unknown;
  } catch (error: unknown) {
    return {
      ok: false,
      exists: true,
      corrupt: true,
      error: `参考素材索引 JSON 解析失败：${error instanceof Error ? error.message : String(error)}`,
      items: []
    };
  }

  if (
    typeof parsed !== "object"
    || parsed === null
    || Array.isArray(parsed)
    || !Array.isArray((parsed as { items?: unknown }).items)
  ) {
    return {
      ok: false,
      exists: true,
      corrupt: true,
      error: "参考素材索引结构异常：顶层缺失 items 数组。",
      items: []
    };
  }

  const typed = parsed as { items: unknown[]; updatedAt?: unknown };
  const items: SharedReferenceRecord[] = [];
  for (const entry of typed.items) {
    if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
      const normalized = normalizeRecord(entry as Record<string, unknown>);
      if (normalized) items.push(normalized);
    }
  }

  return {
    ok: true,
    exists: true,
    corrupt: false,
    schemaVersion: 1,
    updatedAt: typeof typed.updatedAt === "string" ? typed.updatedAt : null,
    items
  };
}

function sanitizeMediaStem(raw: string): string {
  const base = path.basename(raw, path.extname(raw));
  const clean = base.replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]+/gu, "_").replace(/^_+|_+$/gu, "");
  return clean.length > 0 ? clean.slice(0, 48) : "reference";
}

function sanitizeDocumentFileName(raw: string): string {
  const base = path.basename(raw).replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/gu, "_").trim();
  if (!base || base === "." || base === "..") {
    return "document.txt";
  }
  return base;
}

async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function readImageDimensionsBestEffort(filePath: string, ext: string): Promise<{ width: number; height: number }> {
  try {
    const handle = await fsp.open(filePath, "r");
    try {
      const buf = Buffer.alloc(65536);
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
      const slice = buf.subarray(0, bytesRead);
      if (ext === ".png" && slice.length >= 24 && slice.subarray(12, 16).toString("ascii") === "IHDR") {
        return { width: slice.readUInt32BE(16), height: slice.readUInt32BE(20) };
      }
      if ((ext === ".jpg" || ext === ".jpeg") && slice.length >= 4 && slice[0] === 0xff && slice[1] === 0xd8) {
        let offset = 2;
        while (offset + 4 < slice.length) {
          if (slice[offset] !== 0xff) {
            offset += 1;
            continue;
          }
          const marker = slice[offset + 1]!;
          if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
            offset += 2;
            continue;
          }
          if (marker === 0xd9 || marker === 0xda) break;
          const segLen = slice.readUInt16BE(offset + 2);
          if (segLen < 2 || offset + 2 + segLen > slice.length) break;
          if (marker >= 0xc0 && marker <= 0xc3 && segLen >= 7) {
            const height = slice.readUInt16BE(offset + 5);
            const width = slice.readUInt16BE(offset + 7);
            if (width > 0 && height > 0) return { width, height };
          }
          offset += 2 + segLen;
        }
      }
      if (ext === ".webp" && slice.length >= 30 && slice.subarray(0, 4).toString("ascii") === "RIFF" && slice.subarray(8, 12).toString("ascii") === "WEBP") {
        const chunk = slice.subarray(12, 16).toString("ascii");
        if (chunk === "VP8X") {
          return {
            width: 1 + (slice[24]! | (slice[25]! << 8) | (slice[26]! << 16)),
            height: 1 + (slice[27]! | (slice[28]! << 8) | (slice[29]! << 16))
          };
        }
        if (chunk === "VP8 ") {
          return { width: slice.readUInt16LE(26) & 0x3fff, height: slice.readUInt16LE(28) & 0x3fff };
        }
        if (chunk === "VP8L") {
          const b0 = slice[21]!;
          const b1 = slice[22]!;
          const b2 = slice[23]!;
          const b3 = slice[24]!;
          return {
            width: 1 + (b0 | ((b1 & 0x3f) << 8)),
            height: 1 + (((b1 & 0xc0) >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10))
          };
        }
      }
      if (ext === ".gif" && slice.length >= 10) {
        const head = slice.subarray(0, 6).toString("ascii");
        if (head === "GIF87a" || head === "GIF89a") {
          return { width: slice.readUInt16LE(6), height: slice.readUInt16LE(8) };
        }
      }
      if (ext === ".bmp" && slice.length >= 26 && slice[0] === 0x42 && slice[1] === 0x4d) {
        return { width: Math.abs(slice.readInt32LE(18)), height: Math.abs(slice.readInt32LE(22)) };
      }
    } finally {
      await handle.close();
    }
  } catch {
    // 非法或截断图片头不阻断轻量收编，回退 0x0
  }
  return { width: 0, height: 0 };
}

async function isManagedArchivePath(projectRoot: string, realCandidate: string): Promise<boolean> {
  return isManagedProjectSourcePath(projectRoot, realCandidate);
}

async function assertSourceNoSymlinkAndNotSelfIngest(
  projectRoot: string,
  rawSource: string
): Promise<{ resolvedPath: string; stat: Stats }> {
  const trimmed = rawSource.trim();
  if (!trimmed || CONTROL_CHAR_PATTERN.test(trimmed) || DEVICE_PATH_PREFIX_PATTERN.test(trimmed)) {
    throw new CliUserError("源路径不合法或包含非法控制字符。", undefined, "reference-source-invalid");
  }
  const resolvedPath = path.resolve(trimmed);
  if (DEVICE_PATH_PREFIX_PATTERN.test(resolvedPath)) {
    throw new CliUserError("不支持从设备路径收编参考文件。", undefined, "reference-source-invalid");
  }

  const stat = await fsp.lstat(resolvedPath).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw error;
  });
  if (stat === null) {
    throw new CliUserError(`找不到待收编的参考文件或目录：${path.basename(resolvedPath)}`, undefined, "reference-source-missing");
  }
  if (stat.isSymbolicLink()) {
    throw new CliUserError(`安全拦截：拒收符号链接源文件（${path.basename(resolvedPath)}）。`, undefined, "symlink-blocked");
  }

  // 逐段 lstat 检查父路径段，阻断中间目录符号链接逃逸（兼容 OS 根级 /tmp /var /etc）
  const parsed = path.parse(resolvedPath);
  const segments = resolvedPath.slice(parsed.root.length).split(path.sep).filter(Boolean);
  let cursor = parsed.root;
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    const segStat = await fsp.lstat(cursor).catch(() => null);
    if (!segStat) break;
    if (segStat.isSymbolicLink()) {
      const posixCursor = cursor.replace(/\\/gu, "/");
      if (OS_ROOT_SYMLINK_ALLOWLIST.has(posixCursor)) {
        continue;
      }
      throw new CliUserError(`安全拦截：源路径包含符号链接段，已拒收（${path.basename(resolvedPath)}）。`, undefined, "symlink-blocked");
    }
  }

  const lexInsideProject = isSameOrInsidePath(projectRoot, resolvedPath);
  if (lexInsideProject) {
    await assertNoSymlinkInsideRoot(projectRoot, resolvedPath, "待收编源路径");
  }

  const realRoot = await fsp.realpath(projectRoot).catch(() => path.resolve(projectRoot));
  const realCandidate = await fsp.realpath(resolvedPath);
  const realInsideProject = isSameOrInsidePath(realRoot, realCandidate);
  if (!lexInsideProject && realInsideProject) {
    throw new CliUserError("安全拦截：外部源路径经符号链接指向项目内部，已拒收。", undefined, "symlink-blocked");
  }

  if (await isManagedArchivePath(projectRoot, realCandidate)) {
    throw new CliUserError(
      `源文件已位于项目托管目录、参考库或研究资料库内，拒绝重复套娃收编（${path.basename(resolvedPath)}）。`,
      undefined,
      "self-ingest-blocked"
    );
  }

  return { resolvedPath, stat };
}

async function isTrackedFilePresentReadOnly(projectRoot: string, relativePath: string): Promise<boolean> {
  const safeAbs = resolveSafeProjectRelativePath(projectRoot, relativePath);
  if (safeAbs === null) return false;
  const resolvedRoot = path.resolve(projectRoot);
  const rel = path.relative(resolvedRoot, safeAbs);
  const segments = rel.split(path.sep).filter(Boolean);
  let cursor = resolvedRoot;
  let lastStat: Awaited<ReturnType<typeof fsp.lstat>> | null = null;
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    const st = await fsp.lstat(cursor).catch(() => null);
    if (!st || st.isSymbolicLink()) return false;
    lastStat = st;
  }
  return Boolean(lastStat && lastStat.isFile());
}

async function writeReferencesIndexAtomic(projectRoot: string, items: SharedReferenceRecord[]): Promise<void> {
  const indexPath = path.join(projectRoot, ".cranefilm", "references.json");
  await assertNoSymlinkInsideRoot(projectRoot, indexPath, "参考素材索引路径");
  const payload: SharedReferencesIndexFile = {
    version: 1,
    schemaVersion: 1,
    items,
    updatedAt: new Date().toISOString()
  };
  await writeTextAtomic(indexPath, `${JSON.stringify(payload, null, 2)}\n`);
}

function tagsEqual(left: readonly string[] | undefined, right: readonly string[] | undefined): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function hasAnyMetadataField(meta: SharedReferenceMetadataFields): boolean {
  return (
    meta.title !== undefined ||
    meta.sourceNote !== undefined ||
    meta.sourcePlatform !== undefined ||
    meta.sourceModel !== undefined ||
    meta.sourcePrompt !== undefined ||
    meta.sourceUrl !== undefined ||
    meta.tags !== undefined ||
    meta.batchNote !== undefined
  );
}

function mergeMetadataIntoRecord(
  existing: SharedReferenceRecord,
  meta: SharedReferenceMetadataFields,
  now: string
): SharedReferenceRecord {
  let changed = false;
  const next: SharedReferenceRecord = { ...existing };

  if (meta.title !== undefined && meta.title !== existing.title) {
    next.title = meta.title;
    changed = true;
  }
  if (meta.sourceNote !== undefined && meta.sourceNote !== existing.sourceNote) {
    next.sourceNote = meta.sourceNote;
    changed = true;
  }
  if (meta.sourcePlatform !== undefined && meta.sourcePlatform !== existing.sourcePlatform) {
    next.sourcePlatform = meta.sourcePlatform;
    changed = true;
  }
  if (meta.sourceModel !== undefined && meta.sourceModel !== existing.sourceModel) {
    next.sourceModel = meta.sourceModel;
    changed = true;
  }
  if (meta.sourcePrompt !== undefined && meta.sourcePrompt !== existing.sourcePrompt) {
    next.sourcePrompt = meta.sourcePrompt;
    changed = true;
  }
  if (meta.sourceUrl !== undefined && meta.sourceUrl !== existing.sourceUrl) {
    next.sourceUrl = meta.sourceUrl;
    changed = true;
  }
  if (meta.tags !== undefined) {
    const normalizedNext = meta.tags.length > 0 ? meta.tags : undefined;
    const normalizedExisting = existing.tags && existing.tags.length > 0 ? existing.tags : undefined;
    if (!tagsEqual(normalizedNext, normalizedExisting)) {
      if (normalizedNext) {
        next.tags = normalizedNext;
      } else {
        delete next.tags;
      }
      changed = true;
    }
  }
  if (meta.batchNote !== undefined && meta.batchNote !== existing.batchNote) {
    next.batchNote = meta.batchNote;
    changed = true;
  }
  if (!changed) {
    return existing;
  }
  next.updatedAt = now;
  return next;
}

function extractDocsBucketId(record: SharedReferenceRecord): string | null {
  const normalizedRel = record.relativePath.replaceAll("\\", "/");
  const relMatch = normalizedRel.match(/^assets\/library\/docs\/(DOC-\d{4})\//u);
  if (relMatch) {
    return relMatch[1]!;
  }
  if (typeof record.sourceId === "string" && DOC_ID_PATTERN.test(record.sourceId)) {
    const expectedPrefix = `${ASSET_LIBRARY_DOCS_DIRECTORY}/${record.sourceId}/`;
    if (normalizedRel.startsWith(expectedPrefix)) {
      return record.sourceId;
    }
  }
  return null;
}

async function syncDocMetadataJsonIfPresent(
  projectRoot: string,
  record: SharedReferenceRecord,
  now: string
): Promise<void> {
  const docId = extractDocsBucketId(record);
  if (docId === null) {
    return;
  }
  const metaAbs = path.join(projectRoot, ASSET_LIBRARY_DOCS_DIRECTORY, docId, "metadata.json");
  await assertNoSymlinkInsideRoot(projectRoot, metaAbs, "参考文档元数据路径");

  let existingMeta: Record<string, unknown> = {};
  const metaStat = await fsp.lstat(metaAbs).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw error;
  });
  if (metaStat !== null) {
    if (metaStat.isSymbolicLink() || !metaStat.isFile()) {
      return;
    }
    try {
      const parsed = JSON.parse(await fsp.readFile(metaAbs, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existingMeta = parsed as Record<string, unknown>;
      }
    } catch {
      existingMeta = {};
    }
  }

  const normalizedRel = record.relativePath.replaceAll("\\", "/");
  const nextMeta: Record<string, unknown> = {
    ...existingMeta,
    schemaVersion: 1,
    docId,
    title: record.title ?? (typeof existingMeta.title === "string" ? existingMeta.title : record.fileName),
    originalFileName:
      typeof existingMeta.originalFileName === "string" && existingMeta.originalFileName.length > 0
        ? existingMeta.originalFileName
        : record.fileName,
    relativePath: normalizedRel,
    mimeType: record.mimeType ?? record.mime,
    sizeBytes: record.sizeBytes ?? record.bytes,
    sha256: record.sha256,
    createdAt:
      typeof existingMeta.createdAt === "string" && existingMeta.createdAt.length > 0
        ? existingMeta.createdAt
        : record.createdAt || now,
    updatedAt: record.updatedAt || now,
    sourcePathPolicy: "local absolute input path excluded; relativePath points to project-relative raw archive path"
  };

  if (record.sourceNote && record.sourceNote.length > 0) {
    nextMeta.sourceNote = record.sourceNote;
  }
  if (record.sourcePlatform) {
    nextMeta.sourcePlatform = record.sourcePlatform;
  }
  if (record.sourceModel) {
    nextMeta.sourceModel = record.sourceModel;
  }
  if (record.sourcePrompt) {
    nextMeta.sourcePrompt = record.sourcePrompt;
  }
  if (record.sourceUrl) {
    nextMeta.sourceUrl = record.sourceUrl;
  }
  if (record.tags && record.tags.length > 0) {
    nextMeta.tags = record.tags;
  } else {
    delete nextMeta.tags;
  }
  if (record.batchNote) {
    nextMeta.batchNote = record.batchNote;
  }

  await writeTextAtomic(metaAbs, `${JSON.stringify(nextMeta, null, 2)}\n`);
}

async function allocateNextDocId(projectRoot: string, indexItems: readonly SharedReferenceRecord[]): Promise<string> {
  let maxNum = 0;
  const docsRoot = path.join(projectRoot, ASSET_LIBRARY_DOCS_DIRECTORY);
  if (await fs.pathExists(docsRoot)) {
    const entries = await fsp.readdir(docsRoot, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const m = entry.name.match(DOC_ID_PATTERN);
      if (m) {
        maxNum = Math.max(maxNum, Number.parseInt(m[1]!, 10));
      }
    }
  }
  for (const item of indexItems) {
    if (typeof item.sourceId === "string") {
      const m = item.sourceId.match(DOC_ID_PATTERN);
      if (m) {
        maxNum = Math.max(maxNum, Number.parseInt(m[1]!, 10));
      }
    }
  }
  return `DOC-${String(maxNum + 1).padStart(4, "0")}`;
}

async function findExistingDocArchiveBySha256(
  projectRoot: string,
  sha256: string
): Promise<{ docId: string; relativePath: string; fileName: string; sizeBytes: number; mimeType: string } | null> {
  const docsRoot = path.join(projectRoot, ASSET_LIBRARY_DOCS_DIRECTORY);
  if (!(await fs.pathExists(docsRoot))) return null;
  const entries = (await fsp.readdir(docsRoot, { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && DOC_ID_PATTERN.test(entry.name))
    .map((entry) => entry.name)
    .sort(compareCodePoints);

  for (const docId of entries) {
    const metaPath = path.join(docsRoot, docId, "metadata.json");
    if (!(await fs.pathExists(metaPath))) continue;
    let meta: Record<string, unknown>;
    try {
      meta = (await fs.readJson(metaPath)) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (meta.sha256 !== sha256 || typeof meta.relativePath !== "string") continue;
    if (await isTrackedFilePresentReadOnly(projectRoot, meta.relativePath)) {
      const relPosix = meta.relativePath.replaceAll("\\", "/");
      const ext = path.extname(relPosix).toLowerCase();
      return {
        docId,
        relativePath: relPosix,
        fileName: typeof meta.originalFileName === "string" ? meta.originalFileName : path.posix.basename(relPosix),
        sizeBytes: typeof meta.sizeBytes === "number" ? meta.sizeBytes : 0,
        mimeType: typeof meta.mimeType === "string" ? meta.mimeType : MIME_BY_EXTENSION[ext] ?? "application/octet-stream"
      };
    }
  }
  return null;
}

/**
 * 统一收编外部参考图片、视频与参考文档：
 * - 单文件或单层目录均可传入；
 * - 图片/视频 → assets/library/references/<safeName> + .cranefilm/references.json；
 * - 文档（Step 0 开启）→ 00_前期研究/_资料库/SRC-xxxx/raw/<safeName> + 来源卡 + 01_资料索引.md + .cranefilm/references.json；
 * - 文档（Step 0 关闭）→ assets/library/docs/DOC-xxxx/raw/<safeName> + metadata.json + .cranefilm/references.json。
 */
export async function importProjectReference(
  projectRoot: string,
  options: ImportProjectReferenceOptions
): Promise<ImportProjectReferenceResult> {
  const resolvedProjectRoot = path.resolve(projectRoot);
  // 进入 withProjectFileLock 之前先做非软链普通目录校验，防止借符号链接在外部目录提前建 .cranefilm/ 锁。
  await assertExistingNonSymlinkDirectory(resolvedProjectRoot, "Project root");

  const allowedKinds = new Set<SharedReferenceKind>(
    options.allowedKinds && options.allowedKinds.length > 0 ? options.allowedKinds : ["image", "video", "document"]
  );
  const normalizedTags = normalizeReferenceTags(options.tags);
  const meta: SharedReferenceMetadataFields = {
    title: normalizeOptionalText(options.title, 200),
    sourceNote: normalizeOptionalText(options.sourceNote, 2000),
    sourcePlatform: normalizeOptionalText(options.sourcePlatform, 120),
    sourceModel: normalizeOptionalText(options.sourceModel, 120),
    sourcePrompt: normalizeOptionalText(options.sourcePrompt, 4000),
    sourceUrl: normalizeSafeReferenceUrl(options.sourceUrl),
    tags: options.tags !== undefined ? (normalizedTags ?? []) : undefined,
    batchNote: normalizeOptionalText(options.batchNote, 500)
  };

  const rawSources: string[] = [];
  if (typeof options.source === "string" && options.source.trim().length > 0) {
    rawSources.push(options.source.trim());
  }
  if (Array.isArray(options.sources)) {
    for (const s of options.sources) {
      if (typeof s === "string" && s.trim().length > 0) {
        rawSources.push(s.trim());
      }
    }
  }
  if (rawSources.length === 0) {
    throw new CliUserError("请提供至少一个待收编的本地文件或目录路径。", undefined, "reference-source-required");
  }

  interface CandidateFile {
    resolvedPath: string;
    fileName: string;
    ext: string;
    kind: SharedReferenceKind;
    sizeBytes: number;
  }

  const candidates: CandidateFile[] = [];
  const skipped: Array<{ fileName: string; reason: string }> = [];
  const warnings: string[] = [];
  const isSingleFileMode = rawSources.length === 1;

  for (const rawSource of rawSources) {
    const checked = await assertSourceNoSymlinkAndNotSelfIngest(resolvedProjectRoot, rawSource);
    if (checked.stat.isDirectory()) {
      const entries = (await fsp.readdir(checked.resolvedPath, { withFileTypes: true })).sort((a, b) =>
        compareCodePoints(a.name, b.name)
      );
      for (const entry of entries) {
        if (entry.name.startsWith(".")) {
          continue;
        }
        if (entry.isSymbolicLink()) {
          skipped.push({ fileName: entry.name, reason: "跳过符号链接" });
          warnings.push(`已跳过符号链接：${entry.name}`);
          continue;
        }
        if (!entry.isFile()) {
          continue;
        }
        const kind = classifyReferenceExtension(entry.name);
        if (kind === null || !allowedKinds.has(kind)) {
          skipped.push({ fileName: entry.name, reason: "不支持的文件类型" });
          continue;
        }
        const entryAbs = path.join(checked.resolvedPath, entry.name);
        const entryStat = await fsp.lstat(entryAbs);
        if (entryStat.isSymbolicLink()) {
          skipped.push({ fileName: entry.name, reason: "跳过符号链接" });
          warnings.push(`已跳过符号链接：${entry.name}`);
          continue;
        }
        const maxBytes = kind === "video" ? MAX_REFERENCE_VIDEO_BYTES : MAX_REFERENCE_IMAGE_OR_DOC_BYTES;
        if (entryStat.size <= 0 || entryStat.size > maxBytes) {
          skipped.push({
            fileName: entry.name,
            reason: entryStat.size <= 0 ? "空文件（0 字节）" : `超过体积上限（${Math.round(maxBytes / (1024 * 1024))}MB）`
          });
          warnings.push(`已跳过异常体积文件：${entry.name}`);
          continue;
        }
        const ext = path.extname(entry.name).toLowerCase();
        if (kind === "image" || kind === "video") {
          const header = await readFileHeaderBytes(entryAbs, 16).catch(() => Buffer.alloc(0));
          if (!hasValidMediaMagicForExtension(header, ext)) {
            skipped.push({ fileName: entry.name, reason: `文件头魔数与扩展名（${ext}）不匹配` });
            warnings.push(`已跳过文件头校验未通过的媒体文件：${entry.name}`);
            continue;
          }
        }
        candidates.push({
          resolvedPath: entryAbs,
          fileName: entry.name,
          ext,
          kind,
          sizeBytes: entryStat.size
        });
      }
      continue;
    }

    if (!checked.stat.isFile()) {
      throw new CliUserError(`不支持的源文件类型：${path.basename(checked.resolvedPath)}`, undefined, "reference-source-invalid");
    }
    const fileName = path.basename(checked.resolvedPath);
    const kind = classifyReferenceExtension(fileName);
    if (kind === null || !allowedKinds.has(kind)) {
      if (isSingleFileMode) {
        throw new CliUserError(
          `不支持的参考文件格式（${path.extname(fileName) || "无扩展名"}）：${fileName}`,
          undefined,
          "unsupported-reference-format"
        );
      }
      skipped.push({ fileName, reason: "不支持的文件类型" });
      warnings.push(`已跳过不支持格式的文件：${fileName}`);
      continue;
    }
    const maxBytes = kind === "video" ? MAX_REFERENCE_VIDEO_BYTES : MAX_REFERENCE_IMAGE_OR_DOC_BYTES;
    if (checked.stat.size <= 0) {
      if (isSingleFileMode) {
        throw new CliUserError(`不能收编空文件（0 字节）：${fileName}`, undefined, "empty-reference-file");
      }
      skipped.push({ fileName, reason: "空文件（0 字节）" });
      warnings.push(`已跳过空文件：${fileName}`);
      continue;
    }
    if (checked.stat.size > maxBytes) {
      const maxMb = Math.round(maxBytes / (1024 * 1024));
      if (isSingleFileMode) {
        throw new CliUserError(`文件体积超过 ${maxMb}MB 上限：${fileName}`, undefined, "reference-too-large");
      }
      skipped.push({ fileName, reason: `超过 ${maxMb}MB 上限` });
      warnings.push(`已跳过超大文件：${fileName}`);
      continue;
    }
    const ext = path.extname(fileName).toLowerCase();
    if (kind === "image" || kind === "video") {
      const header = await readFileHeaderBytes(checked.resolvedPath, 16).catch(() => Buffer.alloc(0));
      if (!hasValidMediaMagicForExtension(header, ext)) {
        if (isSingleFileMode) {
          throw new CliUserError(
            `文件头魔数与扩展名（${ext}）不匹配，已拒绝收编：${fileName}`,
            undefined,
            "invalid-media-format"
          );
        }
        skipped.push({ fileName, reason: `文件头魔数与扩展名（${ext}）不匹配` });
        warnings.push(`已跳过文件头校验未通过的媒体文件：${fileName}`);
        continue;
      }
    }
    candidates.push({
      resolvedPath: checked.resolvedPath,
      fileName,
      ext,
      kind,
      sizeBytes: checked.stat.size
    });
  }

  const { config } = await readProjectConfig(resolvedProjectRoot);
  const useResearchStep = config !== null && researchStepEnabled(config);

  return withProjectFileLock(resolvedProjectRoot, "project-write", async () => {
    const readRes = await readReferencesIndexReadOnly(resolvedProjectRoot);
    if (!readRes.ok) {
      throw new CliUserError(readRes.error, undefined, "references-index-corrupt");
    }
    const items = readRes.items.slice();
    const results: ImportedProjectReferenceItem[] = [];
    let importedCount = 0;
    let deduplicatedCount = 0;
    let indexDirty = false;
    let primaryFailed = false;

    try {
      for (const candidate of candidates) {
      const now = new Date().toISOString();
      const mimeType = MIME_BY_EXTENSION[candidate.ext] ?? "application/octet-stream";

      if (candidate.kind === "image" || candidate.kind === "video") {
        const sha256 = await computeFileSha256(candidate.resolvedPath);
        const existingIdx = items.findIndex(
          (entry) => resolveReferenceKind(entry) !== "document" && entry.sha256 === sha256
        );
        if (existingIdx >= 0) {
          const existing = items[existingIdx]!;
          if (await isTrackedFilePresentReadOnly(resolvedProjectRoot, existing.relativePath)) {
            const merged = mergeMetadataIntoRecord(existing, meta, now);
            if (merged !== existing) {
              items[existingIdx] = merged;
              indexDirty = true;
            }
            deduplicatedCount += 1;
            results.push({
              deduplicated: true,
              kind: resolveReferenceKind(merged),
              storageBucket: "references",
              record: merged
            });
            continue;
          }
        }

        const safeFileName = `${sanitizeMediaStem(candidate.fileName)}_${sha256.slice(0, 8)}${candidate.ext}`;
        const relativePath = `${assetLibraryReferencesDirectory}/${safeFileName}`.replaceAll("\\", "/");
        const targetAbs = path.join(resolvedProjectRoot, assetLibraryReferencesDirectory, safeFileName);
        await assertNoSymlinkInsideRoot(resolvedProjectRoot, targetAbs, "参考素材落盘路径");
        await copyFileAtomic(candidate.resolvedPath, targetAbs);

        const dims =
          candidate.kind === "image"
            ? await readImageDimensionsBestEffort(targetAbs, candidate.ext)
            : { width: 0, height: 0 };

        const existing = existingIdx >= 0 ? items[existingIdx]! : undefined;
        const baseRecord: SharedReferenceRecord = existing
          ? {
              ...existing,
              fileName: sanitizeDocumentFileName(candidate.fileName),
              relativePath,
              kind: candidate.kind,
              mediaKind: candidate.kind,
              mime: mimeType,
              mimeType,
              sha256,
              dHash: existing.dHash && existing.dHash !== "0000000000000000" ? existing.dHash : sha256.slice(0, 16),
              width: dims.width,
              height: dims.height,
              bytes: candidate.sizeBytes,
              sizeBytes: candidate.sizeBytes,
              crops: existing.crops ?? [],
              usages: existing.usages ?? [],
              createdAt: existing.createdAt || now,
              updatedAt: now
            }
          : {
              id: `ref_${randomUUID().slice(0, 12)}`,
              fileName: sanitizeDocumentFileName(candidate.fileName),
              relativePath,
              kind: candidate.kind,
              mediaKind: candidate.kind,
              mime: mimeType,
              mimeType,
              sha256,
              dHash: sha256.slice(0, 16),
              width: dims.width,
              height: dims.height,
              bytes: candidate.sizeBytes,
              sizeBytes: candidate.sizeBytes,
              origin: "external",
              sourceNote: meta.sourceNote ?? "",
              ...(meta.title ? { title: meta.title } : {}),
              ...(meta.sourcePlatform ? { sourcePlatform: meta.sourcePlatform } : {}),
              ...(meta.sourceModel ? { sourceModel: meta.sourceModel } : {}),
              ...(meta.sourcePrompt ? { sourcePrompt: meta.sourcePrompt } : {}),
              ...(meta.sourceUrl ? { sourceUrl: meta.sourceUrl } : {}),
              ...(meta.tags && meta.tags.length > 0 ? { tags: meta.tags } : {}),
              ...(meta.batchNote ? { batchNote: meta.batchNote } : {}),
              crops: [],
              usages: [],
              createdAt: now,
              updatedAt: now
            };
        const record = existing ? mergeMetadataIntoRecord(baseRecord, meta, now) : baseRecord;
        if (existingIdx >= 0) {
          items[existingIdx] = record;
        } else {
          items.push(record);
        }
        indexDirty = true;
        importedCount += 1;
        results.push({
          deduplicated: false,
          kind: candidate.kind,
          storageBucket: "references",
          record
        });
        continue;
      }

      // 文档分流：Step 0 开启 -> 00_前期研究/_资料库/SRC-xxxx/；Step 0 关闭 -> assets/library/docs/DOC-xxxx/
      if (useResearchStep) {
        const researchRes = await ingestResearchSource({
          projectRoot: resolvedProjectRoot,
          source: candidate.resolvedPath,
          platform: "local",
          runtime: "ide-inbox",
          withComments: false,
          commentLimit: 0,
          dryRun: false,
          ...(meta.title ? { title: meta.title } : {}),
          ...(meta.sourceNote ? { note: meta.sourceNote } : {}),
          ...(meta.sourceUrl ? { url: meta.sourceUrl } : {}),
          ...(meta.tags && meta.tags.length > 0 ? { tags: meta.tags } : {})
        });
        const sha256 = researchRes.sha256 ?? (await computeFileSha256(candidate.resolvedPath));
        const rawRel = (researchRes.rawRelativePath ?? researchRes.source).replaceAll("\\", "/");
        const docSize = researchRes.bytes ?? candidate.sizeBytes;
        const existingIdx = items.findIndex(
          (entry) =>
            resolveReferenceKind(entry) === "document"
            && (entry.sha256 === sha256 || entry.sourceId === researchRes.sourceId)
        );
        const isDedup = researchRes.deduplicated === true;

        let finalRecord: SharedReferenceRecord;
        if (existingIdx >= 0) {
          const prev = items[existingIdx]!;
          const movedBucketOrPath = prev.relativePath !== rawRel || prev.sourceId !== researchRes.sourceId;
          const baseRecord: SharedReferenceRecord = {
            ...prev,
            relativePath: rawRel,
            sourceId: researchRes.sourceId,
            sha256,
            bytes: docSize,
            sizeBytes: docSize,
            mime: mimeType,
            mimeType,
            kind: "document",
            mediaKind: "document",
            ...(movedBucketOrPath ? { updatedAt: now } : {})
          };
          finalRecord = mergeMetadataIntoRecord(baseRecord, meta, now);
          items[existingIdx] = finalRecord;
          indexDirty = true;
        } else {
          finalRecord = {
            id: `ref_${randomUUID().slice(0, 12)}`,
            fileName: sanitizeDocumentFileName(candidate.fileName),
            relativePath: rawRel,
            kind: "document",
            mediaKind: "document",
            mime: mimeType,
            mimeType,
            sha256,
            dHash: "0000000000000000",
            width: 0,
            height: 0,
            bytes: docSize,
            sizeBytes: docSize,
            origin: "external",
            sourceId: researchRes.sourceId,
            sourceNote: meta.sourceNote ?? "",
            ...(meta.title ? { title: meta.title } : {}),
            ...(meta.sourcePlatform ? { sourcePlatform: meta.sourcePlatform } : {}),
            ...(meta.sourceModel ? { sourceModel: meta.sourceModel } : {}),
            ...(meta.sourcePrompt ? { sourcePrompt: meta.sourcePrompt } : {}),
            ...(meta.sourceUrl ? { sourceUrl: meta.sourceUrl } : {}),
            ...(meta.tags && meta.tags.length > 0 ? { tags: meta.tags } : {}),
            ...(meta.batchNote ? { batchNote: meta.batchNote } : {}),
            crops: [],
            usages: [],
            createdAt: now,
            updatedAt: now
          };
          items.push(finalRecord);
          indexDirty = true;
        }
        if (isDedup) deduplicatedCount += 1;
        else importedCount += 1;
        results.push({
          deduplicated: isDedup,
          kind: "document",
          storageBucket: "research",
          record: finalRecord
        });
        continue;
      }

      // Step 0 关闭：归入 assets/library/docs/DOC-xxxx/raw/<safeName> + metadata.json
      const sha256 = await computeFileSha256(candidate.resolvedPath);
      const existingIdx = items.findIndex(
        (entry) => resolveReferenceKind(entry) === "document" && entry.sha256 === sha256
      );
      if (existingIdx >= 0 && (await isTrackedFilePresentReadOnly(resolvedProjectRoot, items[existingIdx]!.relativePath))) {
        const merged = mergeMetadataIntoRecord(items[existingIdx]!, meta, now);
        if (merged !== items[existingIdx]) {
          items[existingIdx] = merged;
          indexDirty = true;
          await syncDocMetadataJsonIfPresent(resolvedProjectRoot, merged, now);
        }
        const existingBucket: "research" | "docs" = merged.relativePath
          .replaceAll("\\", "/")
          .startsWith("00_前期研究/_资料库/")
          ? "research"
          : "docs";
        deduplicatedCount += 1;
        results.push({
          deduplicated: true,
          kind: "document",
          storageBucket: existingBucket,
          record: merged
        });
        continue;
      }

      const existingDiskDoc = await findExistingDocArchiveBySha256(resolvedProjectRoot, sha256);
      if (existingDiskDoc !== null) {
        const prev = existingIdx >= 0 ? items[existingIdx]! : undefined;
        const baseRecord: SharedReferenceRecord = prev
          ? {
              ...prev,
              fileName: existingDiskDoc.fileName,
              relativePath: existingDiskDoc.relativePath,
              kind: "document",
              mediaKind: "document",
              mime: existingDiskDoc.mimeType,
              mimeType: existingDiskDoc.mimeType,
              sha256,
              bytes: existingDiskDoc.sizeBytes || candidate.sizeBytes,
              sizeBytes: existingDiskDoc.sizeBytes || candidate.sizeBytes,
              sourceId: existingDiskDoc.docId,
              crops: prev.crops ?? [],
              usages: prev.usages ?? [],
              createdAt: prev.createdAt || now,
              updatedAt: now
            }
          : {
              id: `ref_${randomUUID().slice(0, 12)}`,
              fileName: existingDiskDoc.fileName,
              relativePath: existingDiskDoc.relativePath,
              kind: "document",
              mediaKind: "document",
              mime: existingDiskDoc.mimeType,
              mimeType: existingDiskDoc.mimeType,
              sha256,
              dHash: "0000000000000000",
              width: 0,
              height: 0,
              bytes: existingDiskDoc.sizeBytes || candidate.sizeBytes,
              sizeBytes: existingDiskDoc.sizeBytes || candidate.sizeBytes,
              origin: "external",
              sourceId: existingDiskDoc.docId,
              sourceNote: meta.sourceNote ?? "",
              ...(meta.title ? { title: meta.title } : {}),
              ...(meta.sourcePlatform ? { sourcePlatform: meta.sourcePlatform } : {}),
              ...(meta.sourceModel ? { sourceModel: meta.sourceModel } : {}),
              ...(meta.sourcePrompt ? { sourcePrompt: meta.sourcePrompt } : {}),
              ...(meta.sourceUrl ? { sourceUrl: meta.sourceUrl } : {}),
              ...(meta.tags && meta.tags.length > 0 ? { tags: meta.tags } : {}),
              ...(meta.batchNote ? { batchNote: meta.batchNote } : {}),
              crops: [],
              usages: [],
              createdAt: now,
              updatedAt: now
            };
        const record = prev ? mergeMetadataIntoRecord(baseRecord, meta, now) : baseRecord;
        if (existingIdx >= 0) items[existingIdx] = record;
        else items.push(record);
        indexDirty = true;
        if (hasAnyMetadataField(meta)) {
          await syncDocMetadataJsonIfPresent(resolvedProjectRoot, record, now);
        }
        deduplicatedCount += 1;
        results.push({
          deduplicated: true,
          kind: "document",
          storageBucket: "docs",
          record
        });
        continue;
      }

      const docId = await allocateNextDocId(resolvedProjectRoot, items);
      const safeFileName = sanitizeDocumentFileName(candidate.fileName);
      const docDirRel = `${ASSET_LIBRARY_DOCS_DIRECTORY}/${docId}`;
      const rawRel = `${docDirRel}/raw/${safeFileName}`.replaceAll("\\", "/");
      const rawAbs = path.join(resolvedProjectRoot, ASSET_LIBRARY_DOCS_DIRECTORY, docId, "raw", safeFileName);
      const metaAbs = path.join(resolvedProjectRoot, ASSET_LIBRARY_DOCS_DIRECTORY, docId, "metadata.json");
      await assertNoSymlinkInsideRoot(resolvedProjectRoot, rawAbs, "参考文档归档路径");
      await assertNoSymlinkInsideRoot(resolvedProjectRoot, metaAbs, "参考文档元数据路径");

      await copyFileAtomic(candidate.resolvedPath, rawAbs);
      const docMetadata: Record<string, unknown> = {
        schemaVersion: 1,
        docId,
        title: meta.title ?? safeFileName,
        originalFileName: safeFileName,
        relativePath: rawRel,
        mimeType,
        sizeBytes: candidate.sizeBytes,
        sha256,
        ...(meta.sourceNote ? { sourceNote: meta.sourceNote } : {}),
        ...(meta.sourcePlatform ? { sourcePlatform: meta.sourcePlatform } : {}),
        ...(meta.sourceModel ? { sourceModel: meta.sourceModel } : {}),
        ...(meta.sourcePrompt ? { sourcePrompt: meta.sourcePrompt } : {}),
        ...(meta.sourceUrl ? { sourceUrl: meta.sourceUrl } : {}),
        ...(meta.tags && meta.tags.length > 0 ? { tags: meta.tags } : {}),
        ...(meta.batchNote ? { batchNote: meta.batchNote } : {}),
        createdAt: now,
        sourcePathPolicy: "local absolute input path excluded; relativePath points to project-relative raw archive path"
      };
      await writeTextAtomic(metaAbs, `${JSON.stringify(docMetadata, null, 2)}\n`);

      const prevDoc = existingIdx >= 0 ? items[existingIdx]! : undefined;
      const baseDocRecord: SharedReferenceRecord = prevDoc
        ? {
            ...prevDoc,
            fileName: safeFileName,
            relativePath: rawRel,
            kind: "document",
            mediaKind: "document",
            mime: mimeType,
            mimeType,
            sha256,
            bytes: candidate.sizeBytes,
            sizeBytes: candidate.sizeBytes,
            sourceId: docId,
            crops: prevDoc.crops ?? [],
            usages: prevDoc.usages ?? [],
            createdAt: prevDoc.createdAt || now,
            updatedAt: now
          }
        : {
            id: `ref_${randomUUID().slice(0, 12)}`,
            fileName: safeFileName,
            relativePath: rawRel,
            kind: "document",
            mediaKind: "document",
            mime: mimeType,
            mimeType,
            sha256,
            dHash: "0000000000000000",
            width: 0,
            height: 0,
            bytes: candidate.sizeBytes,
            sizeBytes: candidate.sizeBytes,
            origin: "external",
            sourceId: docId,
            sourceNote: meta.sourceNote ?? "",
            ...(meta.title ? { title: meta.title } : {}),
            ...(meta.sourcePlatform ? { sourcePlatform: meta.sourcePlatform } : {}),
            ...(meta.sourceModel ? { sourceModel: meta.sourceModel } : {}),
            ...(meta.sourcePrompt ? { sourcePrompt: meta.sourcePrompt } : {}),
            ...(meta.sourceUrl ? { sourceUrl: meta.sourceUrl } : {}),
            ...(meta.tags && meta.tags.length > 0 ? { tags: meta.tags } : {}),
            ...(meta.batchNote ? { batchNote: meta.batchNote } : {}),
            crops: [],
            usages: [],
            createdAt: now,
            updatedAt: now
          };
      const record = prevDoc ? mergeMetadataIntoRecord(baseDocRecord, meta, now) : baseDocRecord;
      if (existingIdx >= 0) items[existingIdx] = record;
      else items.push(record);
      indexDirty = true;
      importedCount += 1;
      results.push({
        deduplicated: false,
        kind: "document",
        storageBucket: "docs",
        record
      });
    }
    } catch (error) {
      primaryFailed = true;
      throw error;
    } finally {
      if (indexDirty) {
        if (primaryFailed) {
          await writeReferencesIndexAtomic(resolvedProjectRoot, items).catch(() => undefined);
        } else {
          await writeReferencesIndexAtomic(resolvedProjectRoot, items);
        }
      }
    }

    return {
      ok: true,
      projectRoot: resolvedProjectRoot,
      importedCount,
      deduplicatedCount,
      skippedCount: skipped.length,
      items: results,
      skipped,
      warnings
    };
  });
}

export async function listProjectReferences(
  projectRoot: string,
  options: { kind?: "all" | SharedReferenceKind } = {}
): Promise<ListProjectReferencesResult> {
  const resolvedProjectRoot = path.resolve(projectRoot);
  await assertExistingDirectory(resolvedProjectRoot, "Project root");
  const filterKind = options.kind ?? "all";
  const readRes = await readReferencesIndexReadOnly(resolvedProjectRoot);
  if (!readRes.ok) {
    throw new CliUserError(readRes.error, undefined, "references-index-corrupt");
  }

  const allItems: ListedProjectReferenceItem[] = await Promise.all(
    readRes.items.map(async (item) => {
      const kind = resolveReferenceKind(item);
      const missingOnDisk = !(await isTrackedFilePresentReadOnly(resolvedProjectRoot, item.relativePath));
      return {
        ...item,
        kind,
        mediaKind: kind,
        mimeType: item.mimeType ?? item.mime,
        sizeBytes: item.sizeBytes ?? item.bytes,
        missingOnDisk
      };
    })
  );

  const counts = {
    all: allItems.length,
    image: allItems.filter((it) => it.kind === "image").length,
    video: allItems.filter((it) => it.kind === "video").length,
    document: allItems.filter((it) => it.kind === "document").length
  };

  const filtered = filterKind === "all" ? allItems : allItems.filter((it) => it.kind === filterKind);
  return {
    ok: true,
    projectRoot: resolvedProjectRoot,
    kind: filterKind,
    totalCount: filtered.length,
    counts,
    items: filtered
  };
}

export function renderRefIngestSummary(result: ImportProjectReferenceResult): string {
  const lines = [
    `参考资料收编完成：新增 ${result.importedCount} 项，去重复用 ${result.deduplicatedCount} 项，跳过 ${result.skippedCount} 项`
  ];
  for (const item of result.items) {
    const badge = item.record.sourceId ? `[${item.record.sourceId}] ` : "";
    const status = item.deduplicated ? "（去重复用）" : "";
    lines.push(`- [${item.kind}] ${badge}${item.record.title ?? item.record.fileName} -> ${item.record.relativePath}${status}`);
  }
  for (const skip of result.skipped) {
    lines.push(`- [跳过] ${skip.fileName}：${skip.reason}`);
  }
  return lines.join("\n");
}

export function renderRefListSummary(result: ListProjectReferencesResult): string {
  const lines = [
    `参考素材库（筛选：${result.kind}，共 ${result.totalCount} 项 | 全部 ${result.counts.all} / 图片 ${result.counts.image} / 视频 ${result.counts.video} / 文档 ${result.counts.document}）`
  ];
  if (result.items.length === 0) {
    lines.push("- 暂无记录。");
    return lines.join("\n");
  }
  for (const item of result.items) {
    const idTag = item.sourceId ? `${item.sourceId} / ` : "";
    const missing = item.missingOnDisk ? " [文件缺失]" : "";
    const note = item.sourceNote ? ` — ${item.sourceNote}` : "";
    lines.push(`- [${item.kind}] ${idTag}${item.title ?? item.fileName} (${item.relativePath})${missing}${note}`);
  }
  return lines.join("\n");
}
