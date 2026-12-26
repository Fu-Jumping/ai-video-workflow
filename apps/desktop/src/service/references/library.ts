// 项目内参考素材库核心服务（.cranefilm/references.json）：
// - 导入到项目 assets/library/references/（sha256 精确去重 + dHash 相似非阻断提示）；
// - 聊天临时图（.cranefilm/cache/attachments/）一键收进图库转正；
// - 5 筛选视图（全部 / 外部原图 / 自生素材 / 未引用 / 原图缺失）；
// - 孤儿图清理经 confirmed=true 并走安全回收站（严禁 unlink）；
// - 双视角投影（creatorView 与包裹 <untrusted_content> 的 modelView）。
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import {
  assetLibraryDraftsDirectory,
  assetLibraryReferencesDirectory,
  resolveSafeProjectRelativePath,
} from "cranefilm/lib/media-records";
import {
  classifyReferenceExtension,
  importProjectReference,
  normalizeSafeReferenceUrl,
  readReferencesIndexReadOnly,
  type SharedReferenceRecord,
} from "cranefilm/lib/references-library";

import { cacheAttachmentsDirPath, referencesIndexPath } from "../persist/avw-paths.js";
import { atomicWriteFile } from "../project/atomic-write.js";
import { syncBaselineAfterDesktopWrite } from "../project/external-review-service.js";
import { withProjectWriteLock } from "../project/project-write-lock.js";
import { detectVideoContainer, findSimilarReferences, inspectImageBuffer, type SimilarReferenceHit } from "./dedupe.js";
import {
  DEVICE_PATH_PREFIX_PATTERN,
  isAllowedManagedCropSegments,
  isBase64WithinMaxBytes,
  verifyNoSymlinkInsideRoot,
} from "./safe-media-ref.js";
import { moveFileToSafeTrash, type TrashItemFn } from "./trash.js";
import {
  buildReferenceCreatorView,
  buildReferenceModelView,
  isDocumentReferenceRecord,
  type CharacterReferenceSubtype,
  type ReferenceAdherenceStrength,
  type ReferenceDocumentViewItem,
  type ReferenceFilterTab,
  type ReferenceIntentTag,
  type ReferenceItemRecord,
  type ReferenceKind,
  type ReferenceOrigin,
  type ReferenceSourceMetadataPatch,
  type ReferencesIndexFile,
  type ReferenceUsageBinding,
  type ReferenceViewItem,
} from "./types.js";

const ALLOWED_DATA_URL_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);
const MAX_REFERENCE_DATA_URL_BYTES = 32 * 1024 * 1024;

function normalizePathKey(relPosix: string): string {
  const norm = relPosix.replaceAll("\\", "/");
  return process.platform === "win32" ? norm.toLowerCase() : norm;
}

const DEFAULT_INDEX = (): ReferencesIndexFile => ({
  version: 1,
  schemaVersion: 1,
  items: [],
  updatedAt: new Date().toISOString(),
});

function validateOptionalSourceUrl(
  raw: string | undefined,
): { ok: true; value: string | undefined } | { ok: false; code: string; message: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { ok: true, value: "" };
  try {
    const normalized = normalizeSafeReferenceUrl(trimmed);
    return { ok: true, value: normalized };
  } catch (error: unknown) {
    return {
      ok: false,
      code: "invalid-source-url",
      message: error instanceof Error ? error.message : "来源网址格式不合法，请输入有效的 http:// 或 https:// 网址。",
    };
  }
}

function sanitizeTagsArray(tags: readonly string[] | undefined): string[] | undefined {
  if (tags === undefined) return undefined;
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const tag of tags) {
    const trimmed = tag.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    clean.push(trimmed.slice(0, 60));
    if (clean.length >= 30) break;
  }
  return clean;
}

function normalizeLoadedReferenceItem(raw: Partial<ReferenceItemRecord>): ReferenceItemRecord | null {
  if (typeof raw?.id !== "string" || typeof raw.relativePath !== "string") return null;
  const rawKind = raw.kind ?? raw.mediaKind;
  const rawMime = (raw.mimeType ?? raw.mime ?? "").toLowerCase();
  const extKind = classifyReferenceExtension(raw.relativePath);
  const resolvedKind: ReferenceKind =
    rawKind === "image" || rawKind === "video" || rawKind === "document"
      ? rawKind
      : rawMime.startsWith("video/")
        ? "video"
        : rawMime.startsWith("image/")
          ? "image"
          : extKind !== null
            ? extKind
            : rawMime.length > 0
              ? "document"
              : "image";
  const mime = raw.mime ?? raw.mimeType ?? "application/octet-stream";
  const bytes = typeof raw.bytes === "number" ? raw.bytes : typeof raw.sizeBytes === "number" ? raw.sizeBytes : 0;
  const now = new Date(0).toISOString();
  const createdAt = typeof raw.createdAt === "string" ? raw.createdAt : now;
  const updatedAt = typeof raw.updatedAt === "string" ? raw.updatedAt : createdAt;
  const origin: ReferenceOrigin =
    raw.origin === "freeform_gen" || raw.origin === "promoted_candidate" ? raw.origin : "external";
  return {
    ...raw,
    id: raw.id,
    fileName: typeof raw.fileName === "string" && raw.fileName.length > 0 ? raw.fileName : path.posix.basename(raw.relativePath.replaceAll("\\", "/")),
    relativePath: raw.relativePath.replaceAll("\\", "/"),
    kind: resolvedKind,
    mediaKind: resolvedKind,
    mime,
    mimeType: mime,
    sha256: typeof raw.sha256 === "string" ? raw.sha256 : "",
    dHash: typeof raw.dHash === "string" && raw.dHash.length > 0 ? raw.dHash : "0000000000000000",
    width: typeof raw.width === "number" ? raw.width : 0,
    height: typeof raw.height === "number" ? raw.height : 0,
    bytes,
    sizeBytes: bytes,
    origin,
    sourceNote: typeof raw.sourceNote === "string" ? raw.sourceNote : "",
    crops: Array.isArray(raw.crops) ? raw.crops : [],
    usages: Array.isArray(raw.usages) ? raw.usages : [],
    createdAt,
    updatedAt,
  };
}

function sanitizeFileStem(raw: string): string {
  const base = path.basename(raw, path.extname(raw));
  const clean = base.replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]+/gu, "_").replace(/^_+|_+$/gu, "");
  return clean.length > 0 ? clean.slice(0, 48) : "reference";
}

export class CorruptReferencesIndexError extends Error {
  readonly code = "references-index-corrupt" as const;
  readonly filePath: string;
  readonly backupPath: string;

  constructor(filePath: string, backupPath: string, detail?: string) {
    super(
      backupPath
        ? `参考素材索引文件已损坏，已备份至 ${path.basename(backupPath)} 并阻断静默覆盖${detail ? `：${detail}` : "。"}`
        : `参考素材索引文件已损坏（只读检查未自动写入备份）${detail ? `：${detail}` : "。"}`,
    );
    this.name = "CorruptReferencesIndexError";
    this.filePath = filePath;
    this.backupPath = backupPath;
  }
}

async function backupCorruptReferencesFile(
  projectRoot: string,
  filePath: string,
  rawText: string,
): Promise<string> {
  const dir = path.dirname(filePath);
  const baseName = path.basename(filePath);
  const digest = createHash("sha256").update(rawText, "utf8").digest("hex");
  const existingEntries = await readdir(dir).catch(() => [] as string[]);
  const prefix = `${baseName}.corrupt-`;
  for (const name of existingEntries) {
    if (!name.startsWith(prefix) || !name.endsWith(".bak")) continue;
    const candidatePath = path.join(dir, name);
    try {
      const existingContent = await readFile(candidatePath, "utf8");
      const existingDigest = createHash("sha256").update(existingContent, "utf8").digest("hex");
      if (existingDigest === digest) {
        return candidatePath;
      }
    } catch {
      // Ignore unreadable backup candidate and write a fresh one below.
    }
  }
  const backupPath = `${filePath}.corrupt-${Date.now()}.bak`;
  await atomicWriteFile(backupPath, rawText, {
    encoding: "utf8",
    allowedRoot: path.resolve(projectRoot),
  });
  return backupPath;
}

export async function readReferencesIndexZeroWrite(projectRoot: string): Promise<ReferencesIndexFile> {
  const canonicalRoot = await realpath(projectRoot).catch(() => path.resolve(projectRoot));
  const result = await readReferencesIndexReadOnly(canonicalRoot);
  if (!result.ok && result.corrupt) {
    throw new CorruptReferencesIndexError(referencesIndexPath(projectRoot), "", result.error);
  }
  return {
    version: 1,
    schemaVersion: 1,
    items: result.items
      .map((item) => normalizeLoadedReferenceItem(item as Partial<ReferenceItemRecord>))
      .filter((item): item is ReferenceItemRecord => item !== null),
    updatedAt: result.updatedAt ?? new Date().toISOString(),
  };
}

export async function readReferencesIndex(projectRoot: string): Promise<ReferencesIndexFile> {
  const filePath = referencesIndexPath(projectRoot);
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return DEFAULT_INDEX();
    }
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error: unknown) {
    const backupPath = await backupCorruptReferencesFile(projectRoot, filePath, raw);
    const detail = error instanceof Error ? error.message : String(error);
    throw new CorruptReferencesIndexError(filePath, backupPath, detail);
  }

  if (
    typeof parsed !== "object"
    || parsed === null
    || Array.isArray(parsed)
    || !Array.isArray((parsed as Partial<ReferencesIndexFile>).items)
  ) {
    const backupPath = await backupCorruptReferencesFile(projectRoot, filePath, raw);
    throw new CorruptReferencesIndexError(filePath, backupPath, "顶层结构缺失 items 数组。");
  }

  const typed = parsed as Partial<ReferencesIndexFile>;
  return {
    version: 1,
    schemaVersion: 1,
    items: typed.items!
      .map((item) => normalizeLoadedReferenceItem(item))
      .filter((item): item is ReferenceItemRecord => item !== null),
    updatedAt: typeof typed.updatedAt === "string" ? typed.updatedAt : new Date().toISOString(),
  };
}

export async function writeReferencesIndexUnsafe(projectRoot: string, index: ReferencesIndexFile): Promise<void> {
  const next: ReferencesIndexFile = {
    version: 1,
    schemaVersion: 1,
    items: index.items,
    updatedAt: new Date().toISOString(),
  };
  await atomicWriteFile(referencesIndexPath(projectRoot), `${JSON.stringify(next, null, 2)}\n`, {
    encoding: "utf8",
    allowedRoot: projectRoot,
  });
}

export async function isSafeProjectFilePresent(projectRoot: string, relativePath: string): Promise<{ present: boolean; absolutePath?: string }> {
  const safeAbs = resolveSafeProjectRelativePath(projectRoot, relativePath);
  if (safeAbs === null) return { present: false };
  const verified = await verifyNoSymlinkInsideRoot(projectRoot, safeAbs, { expect: "file" });
  if (!verified.ok || verified.realPath === undefined) {
    return { present: false };
  }
  return { present: true, absolutePath: verified.realPath };
}

export async function toReferenceViewItem(projectRoot: string, item: ReferenceItemRecord): Promise<ReferenceViewItem> {
  const fileCheck = await isSafeProjectFilePresent(projectRoot, item.relativePath);
  const missingOnDisk = !fileCheck.present;
  const unreferenced = item.usages.length === 0;
  return {
    ...item,
    missingOnDisk,
    unreferenced,
    creatorView: buildReferenceCreatorView(item, missingOnDisk),
    modelView: buildReferenceModelView(item),
  };
}

export interface OrphanReferenceFile {
  relativePath: string;
  fileName: string;
  directory: "references" | "drafts";
}

export async function findOrphanReferenceFiles(projectRoot: string, index?: ReferencesIndexFile): Promise<OrphanReferenceFile[]> {
  const currentIndex = index ?? (await readReferencesIndexZeroWrite(projectRoot));
  const trackedPaths = new Set(currentIndex.items.map((item) => normalizePathKey(item.relativePath)));
  const orphans: OrphanReferenceFile[] = [];

  for (const [dirType, relDir] of [
    ["references", assetLibraryReferencesDirectory] as const,
    ["drafts", assetLibraryDraftsDirectory] as const,
  ]) {
    const absDir = path.join(projectRoot, relDir);
    let entries: string[];
    try {
      entries = await readdir(absDir);
    } catch {
      continue;
    }
    for (const fileName of entries) {
      const ext = path.extname(fileName).toLowerCase();
      if (![".png", ".jpg", ".jpeg", ".webp", ".mp4"].includes(ext)) continue;
      const relPosix = `${relDir}/${fileName}`.replaceAll("\\", "/");
      if (!trackedPaths.has(normalizePathKey(relPosix))) {
        orphans.push({ relativePath: relPosix, fileName, directory: dirType });
      }
    }
  }
  return orphans;
}

export async function toReferenceDocumentViewItem(
  projectRoot: string,
  item: ReferenceItemRecord | SharedReferenceRecord,
): Promise<ReferenceDocumentViewItem> {
  const relPosix = item.relativePath.replaceAll("\\", "/");
  const fileCheck = await isSafeProjectFilePresent(projectRoot, relPosix);
  const storageBucket: "research" | "docs" = relPosix.startsWith("00_前期研究/") ? "research" : "docs";
  return {
    id: item.id,
    fileName: item.fileName,
    title: item.title?.trim() || item.fileName,
    relativePath: relPosix,
    ...(item.sourceId ? { sourceId: item.sourceId } : {}),
    mimeType: item.mimeType ?? item.mime ?? "application/octet-stream",
    sizeBytes: item.sizeBytes ?? item.bytes ?? 0,
    sha256: item.sha256,
    sourceNote: item.sourceNote ?? "",
    ...(item.sourcePlatform ? { sourcePlatform: item.sourcePlatform } : {}),
    ...(item.sourceModel ? { sourceModel: item.sourceModel } : {}),
    ...(item.sourcePrompt ? { sourcePrompt: item.sourcePrompt } : {}),
    ...(item.sourceUrl ? { sourceUrl: item.sourceUrl } : {}),
    ...(item.tags && item.tags.length > 0 ? { tags: item.tags } : {}),
    ...(item.batchNote ? { batchNote: item.batchNote } : {}),
    storageBucket,
    missingOnDisk: !fileCheck.present,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

export async function listReferences(
  projectRoot: string,
  options: { filter?: ReferenceFilterTab } = {},
): Promise<{
  items: ReferenceViewItem[];
  documents: ReferenceDocumentViewItem[];
  counts: Record<ReferenceFilterTab, number>;
  orphans: OrphanReferenceFile[];
}> {
  const index = await readReferencesIndexZeroWrite(projectRoot);
  const visualRecords = index.items.filter((item) => !isDocumentReferenceRecord(item));
  const documentRecords = index.items.filter((item) => isDocumentReferenceRecord(item));
  const [allViews, documents] = await Promise.all([
    Promise.all(visualRecords.map((item) => toReferenceViewItem(projectRoot, item))),
    Promise.all(documentRecords.map((item) => toReferenceDocumentViewItem(projectRoot, item))),
  ]);
  const counts: Record<ReferenceFilterTab, number> = {
    all: allViews.length,
    external: allViews.filter((item) => item.origin === "external").length,
    freeform_gen: allViews.filter((item) => item.origin === "freeform_gen").length,
    unreferenced: allViews.filter((item) => item.unreferenced).length,
    missing: allViews.filter((item) => item.missingOnDisk).length,
  };
  const filter = options.filter ?? "all";
  const filtered = allViews.filter((item) => {
    if (filter === "external") return item.origin === "external";
    if (filter === "freeform_gen") return item.origin === "freeform_gen";
    if (filter === "unreferenced") return item.unreferenced;
    if (filter === "missing") return item.missingOnDisk;
    return true;
  });
  const orphans = await findOrphanReferenceFiles(projectRoot, index);
  return { items: filtered, documents, counts, orphans };
}

export interface ImportReferenceInput extends ReferenceSourceMetadataPatch {
  sourceFilePath?: string;
  bytesBase64?: string;
  fileName?: string;
  origin?: ReferenceOrigin;
  sourceNote?: string;
  intent?: ReferenceIntentTag;
  characterSubtype?: CharacterReferenceSubtype;
  strength?: ReferenceAdherenceStrength;
  realisticFaceNotice?: boolean;
  /** 支持将外部/自生视频草稿（.mp4）登记入库（自由创作台产出落 drafts）。 */
  allowVideo?: boolean;
}

export type ImportReferenceResult =
  | {
      ok: true;
      deduplicated: boolean;
      item: ReferenceViewItem;
      similarHits: SimilarReferenceHit[];
    }
  | { ok: false; code: string; message: string };

export async function importReferenceAsset(
  projectRoot: string,
  input: ImportReferenceInput,
): Promise<ImportReferenceResult> {
  const validatedUrl = validateOptionalSourceUrl(input.sourceUrl);
  if (!validatedUrl.ok) return validatedUrl;
  const cleanTags = sanitizeTagsArray(input.tags);
  const cleanTitle = input.title?.trim() || undefined;
  const cleanPlatform = input.sourcePlatform?.trim() || undefined;
  const cleanModel = input.sourceModel?.trim() || undefined;
  const cleanPrompt = input.sourcePrompt?.trim() || undefined;
  const cleanBatchNote = input.batchNote?.trim() || undefined;
  const cleanUrl = validatedUrl.value && validatedUrl.value.length > 0 ? validatedUrl.value : undefined;

  let rawBytes: Buffer;
  let originalName = input.fileName?.trim() || "reference.png";

  if (typeof input.bytesBase64 === "string" && input.bytesBase64.length > 0) {
    if (!isBase64WithinMaxBytes(input.bytesBase64, MAX_REFERENCE_DATA_URL_BYTES)) {
      return { ok: false, code: "reference-too-large", message: "待导入的参考文件体积超过 32MB 上限。" };
    }
    rawBytes = Buffer.from(input.bytesBase64, "base64");
    if (rawBytes.length > MAX_REFERENCE_DATA_URL_BYTES) {
      return { ok: false, code: "reference-too-large", message: "待导入的参考文件体积超过 32MB 上限。" };
    }
  } else if (typeof input.sourceFilePath === "string" && input.sourceFilePath.trim().length > 0) {
    const trimmedSource = input.sourceFilePath.trim();
    if (DEVICE_PATH_PREFIX_PATTERN.test(trimmedSource)) {
      return { ok: false, code: "reference-source-unreadable", message: "不支持从设备路径导入参考文件。" };
    }
    const resolvedSource = path.resolve(trimmedSource);
    if (DEVICE_PATH_PREFIX_PATTERN.test(resolvedSource)) {
      return { ok: false, code: "reference-source-unreadable", message: "不支持从设备路径导入参考文件。" };
    }
    try {
      const relToRoot = path.relative(
        process.platform === "win32" ? path.resolve(projectRoot).toLowerCase() : path.resolve(projectRoot),
        process.platform === "win32" ? resolvedSource.toLowerCase() : resolvedSource,
      );
      const isLexInside =
        relToRoot !== "" && relToRoot !== ".." && !relToRoot.startsWith(`..${path.sep}`) && !path.isAbsolute(relToRoot);
      const realRoot = await realpath(projectRoot).catch(() => null);
      const realSource = await realpath(resolvedSource).catch(() => null);
      const relReal =
        realRoot && realSource
          ? path.relative(
              process.platform === "win32" ? realRoot.toLowerCase() : realRoot,
              process.platform === "win32" ? realSource.toLowerCase() : realSource,
            )
          : null;
      const isRealInside =
        relReal !== null
        && relReal !== ""
        && relReal !== ".."
        && !relReal.startsWith(`..${path.sep}`)
        && !path.isAbsolute(relReal);
      if (!isLexInside && isRealInside) {
        return { ok: false, code: "reference-source-unreadable", message: "待导入的参考文件经外部符号链接指向项目内部，已拒绝。" };
      }
      if (isLexInside) {
        const verified = await verifyNoSymlinkInsideRoot(projectRoot, resolvedSource, { expect: "file" });
        if (!verified.ok) {
          return { ok: false, code: "reference-source-unreadable", message: "待导入的参考文件包含不安全符号链接或已越界。" };
        }
      }
      const info = await lstat(resolvedSource);
      if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > MAX_REFERENCE_DATA_URL_BYTES) {
        return { ok: false, code: "reference-source-unreadable", message: "待导入的参考文件必须是不超过 32MB 的常规非链接文件。" };
      }
      rawBytes = await readFile(resolvedSource);
      if (rawBytes.length <= 0 || rawBytes.length > MAX_REFERENCE_DATA_URL_BYTES) {
        return { ok: false, code: "reference-source-unreadable", message: "待导入的参考文件必须是不超过 32MB 的常规非链接文件。" };
      }
    } catch {
      return { ok: false, code: "reference-source-unreadable", message: "无法读取待导入的参考文件，请确认文件存在且未损坏。" };
    }
    if (!input.fileName) originalName = path.basename(resolvedSource);
  } else {
    return { ok: false, code: "invalid-input", message: "导入参考图必须提供文件路径或图片字节数据。" };
  }

  if (rawBytes.length === 0) {
    return { ok: false, code: "invalid-media-format", message: "不能导入空文件（0 字节）。" };
  }

  let mediaKind: "image" | "video" = "image";
  let writeKind: "png" | "jpeg" | "webp" | "mp4" = "png";
  let ext = ".png";
  let mime = "image/png";
  let width = 0;
  let height = 0;
  let sha256 = "";
  let dHash = "0000000000000000";

  const videoContainer = input.allowVideo ? detectVideoContainer(rawBytes) : null;
  if (videoContainer === "mp4") {
    mediaKind = "video";
    writeKind = "mp4";
    ext = ".mp4";
    mime = "video/mp4";
    sha256 = createHash("sha256").update(rawBytes).digest("hex");
  } else {
    try {
      const inspected = inspectImageBuffer(rawBytes);
      writeKind = inspected.format;
      ext = inspected.format === "jpeg" ? ".jpg" : `.${inspected.format}`;
      mime = inspected.mime;
      width = inspected.width;
      height = inspected.height;
      sha256 = inspected.sha256;
      dHash = inspected.dHash;
    } catch (error: unknown) {
      return { ok: false, code: "invalid-media-format", message: error instanceof Error ? error.message : "不支持的图片格式。" };
    }
  }

  return withProjectWriteLock(projectRoot, async () => {
    let index: ReferencesIndexFile;
    try {
      index = await readReferencesIndex(projectRoot);
    } catch (error: unknown) {
      if (error instanceof CorruptReferencesIndexError) {
        return { ok: false as const, code: error.code, message: error.message };
      }
      throw error;
    }
    const exactMatch = index.items.find((entry) => !isDocumentReferenceRecord(entry) && entry.sha256 === sha256);
    if (exactMatch !== undefined) {
      const check = await isSafeProjectFilePresent(projectRoot, exactMatch.relativePath);
      if (check.present) {
        return {
          ok: true as const,
          deduplicated: true,
          item: await toReferenceViewItem(projectRoot, exactMatch),
          similarHits: [],
        };
      }
    }

    const similarHits = mediaKind === "image" ? findSimilarReferences(dHash, index.items, 4) : [];
    const origin: ReferenceOrigin = input.origin ?? exactMatch?.origin ?? "external";
    const targetRelDir = origin === "freeform_gen" ? assetLibraryDraftsDirectory : assetLibraryReferencesDirectory;
    const targetFileName = `${sanitizeFileStem(originalName)}_${sha256.slice(0, 8)}${ext}`;
    const relativePath = `${targetRelDir}/${targetFileName}`.replaceAll("\\", "/");
    const targetAbs = path.join(projectRoot, targetRelDir, targetFileName);
    const dirCheck = await verifyNoSymlinkInsideRoot(projectRoot, path.dirname(targetAbs), { allowMissing: true, expect: "dir" });
    if (!dirCheck.ok) {
      return { ok: false as const, code: "path-unsafe", message: "参考素材目标目录存在符号链接或越界，已拒绝写入。" };
    }
    await mkdir(path.dirname(targetAbs), { recursive: true });
    await atomicWriteFile(targetAbs, rawBytes, { mediaKind: writeKind, allowedRoot: projectRoot });

    const now = new Date().toISOString();
    const record: ReferenceItemRecord = {
      id: `ref_${randomUUID().slice(0, 12)}`,
      fileName: path.basename(originalName),
      relativePath,
      kind: mediaKind,
      mediaKind,
      mime,
      mimeType: mime,
      sha256,
      dHash,
      width,
      height,
      bytes: rawBytes.length,
      sizeBytes: rawBytes.length,
      origin,
      sourceNote: input.sourceNote?.trim() ?? "",
      ...(cleanTitle ? { title: cleanTitle } : {}),
      ...(cleanPlatform ? { sourcePlatform: cleanPlatform } : {}),
      ...(cleanModel ? { sourceModel: cleanModel } : {}),
      ...(cleanPrompt ? { sourcePrompt: cleanPrompt } : {}),
      ...(cleanUrl ? { sourceUrl: cleanUrl } : {}),
      ...(cleanTags && cleanTags.length > 0 ? { tags: cleanTags } : {}),
      ...(cleanBatchNote ? { batchNote: cleanBatchNote } : {}),
      ...(input.intent === undefined ? {} : { intent: input.intent }),
      ...(input.intent === "character" && input.characterSubtype !== undefined ? { characterSubtype: input.characterSubtype } : {}),
      ...(input.strength === undefined ? {} : { strength: input.strength }),
      ...(input.realisticFaceNotice === undefined ? {} : { realisticFaceNotice: input.realisticFaceNotice }),
      crops: [],
      usages: [],
      createdAt: now,
      updatedAt: now,
    };

    const targetId = exactMatch?.id ?? record.id;
    let nextItems: ReferenceItemRecord[];
    if (exactMatch === undefined) {
      nextItems = [...index.items, record];
    } else {
      const mergedIntent = input.intent !== undefined ? input.intent : exactMatch.intent;
      const mergedCharacterSubtype =
        mergedIntent === "character"
          ? (input.characterSubtype !== undefined ? input.characterSubtype : exactMatch.characterSubtype)
          : undefined;
      const explicitSourceNote = input.sourceNote?.trim();
      const mergedRecord: ReferenceItemRecord = {
        ...exactMatch,
        id: exactMatch.id,
        fileName: path.basename(originalName),
        relativePath,
        kind: mediaKind,
        mediaKind,
        mime,
        mimeType: mime,
        sha256,
        dHash,
        width,
        height,
        bytes: rawBytes.length,
        sizeBytes: rawBytes.length,
        origin: input.origin ?? exactMatch.origin,
        sourceNote: explicitSourceNote && explicitSourceNote.length > 0 ? explicitSourceNote : exactMatch.sourceNote,
        ...(cleanTitle !== undefined ? { title: cleanTitle } : {}),
        ...(cleanPlatform !== undefined ? { sourcePlatform: cleanPlatform } : {}),
        ...(cleanModel !== undefined ? { sourceModel: cleanModel } : {}),
        ...(cleanPrompt !== undefined ? { sourcePrompt: cleanPrompt } : {}),
        ...(cleanUrl !== undefined ? { sourceUrl: cleanUrl } : {}),
        ...(cleanTags && cleanTags.length > 0 ? { tags: cleanTags } : {}),
        ...(cleanBatchNote !== undefined ? { batchNote: cleanBatchNote } : {}),
        ...(mergedIntent !== undefined ? { intent: mergedIntent } : {}),
        ...(input.strength !== undefined ? { strength: input.strength } : {}),
        ...(input.realisticFaceNotice !== undefined ? { realisticFaceNotice: input.realisticFaceNotice } : {}),
        crops: exactMatch.crops,
        usages: exactMatch.usages,
        createdAt: exactMatch.createdAt,
        updatedAt: now,
      };
      if (mergedCharacterSubtype !== undefined) {
        mergedRecord.characterSubtype = mergedCharacterSubtype;
      } else {
        delete mergedRecord.characterSubtype;
      }
      nextItems = index.items.map((it) => (it.id === exactMatch.id ? mergedRecord : it));
    }
    await writeReferencesIndexUnsafe(projectRoot, { version: 1, items: nextItems, updatedAt: now });
    const saved = nextItems.find((it) => it.id === targetId)!;
    return {
      ok: true as const,
      deduplicated: false,
      item: await toReferenceViewItem(projectRoot, saved),
      similarHits,
    };
  });
}

/** 聊天临时附件（.cranefilm/cache/attachments/）一键「收进图库」转正到正式参考库。 */
export async function promoteAttachmentToLibrary(
  projectRoot: string,
  input: {
    attachmentRelativePath: string;
    fileName?: string;
    origin?: ReferenceOrigin;
    sourceNote?: string;
    intent?: ReferenceIntentTag;
    characterSubtype?: CharacterReferenceSubtype;
    strength?: ReferenceAdherenceStrength;
  },
): Promise<ImportReferenceResult> {
  const safeAbs = resolveSafeProjectRelativePath(projectRoot, input.attachmentRelativePath);
  if (safeAbs === null) {
    return { ok: false, code: "path-unsafe", message: "临时附件路径超出项目边界，已拒绝转正。" };
  }
  const cacheDir = cacheAttachmentsDirPath(projectRoot);
  const cacheCheck = await verifyNoSymlinkInsideRoot(projectRoot, cacheDir, { expect: "dir" });
  if (!cacheCheck.ok || !cacheCheck.realPath) {
    const isMissing = !cacheCheck.ok && cacheCheck.reason === "missing";
    return {
      ok: false,
      code: isMissing ? "attachment-missing" : "path-unsafe",
      message: isMissing ? "找不到聊天临时附件目录，可能已被清理。" : "聊天临时附件目录包含符号链接或越界，已拒绝转正。",
    };
  }
  const fileCheck = await verifyNoSymlinkInsideRoot(projectRoot, safeAbs, { expect: "file" });
  if (!fileCheck.ok || !fileCheck.realPath) {
    return {
      ok: false,
      code: !fileCheck.ok && fileCheck.reason === "missing" ? "attachment-missing" : "path-unsafe",
      message: !fileCheck.ok && fileCheck.reason === "missing" ? "找不到指定的聊天临时图，可能已被清理。" : "临时附件路径包含符号链接或越界，已拒绝转正。",
    };
  }
  const attachmentsRoot = cacheCheck.realPath;
  const resolvedAttachment = fileCheck.realPath;
  const normRoot = process.platform === "win32" ? attachmentsRoot.toLowerCase() : attachmentsRoot;
  const normTarget = process.platform === "win32" ? resolvedAttachment.toLowerCase() : resolvedAttachment;
  const relToCache = path.relative(normRoot, normTarget);
  if (relToCache === "" || relToCache === ".." || relToCache.startsWith(`..${path.sep}`) || path.isAbsolute(relToCache)) {
    return { ok: false, code: "path-unsafe", message: "只能从聊天临时附件目录收进图库。" };
  }

  return importReferenceAsset(projectRoot, {
    sourceFilePath: resolvedAttachment,
    fileName: input.fileName ?? path.basename(resolvedAttachment),
    origin: input.origin ?? "external",
    sourceNote: input.sourceNote ?? "从对话临时附件收进图库",
    intent: input.intent,
    characterSubtype: input.characterSubtype,
    strength: input.strength,
  });
}

/** 自由创作产出落入 assets/library/drafts/ 后就地登记入 .cranefilm/references.json（不二次拷贝，绝不制造孤立原件）。 */
export async function registerExistingDraftInLibrary(
  projectRoot: string,
  input: {
    relativePath: string;
    fileName?: string;
    sourceNote?: string;
  },
): Promise<ImportReferenceResult> {
  const normRel = input.relativePath.replaceAll("\\", "/");
  const draftsPrefix = `${assetLibraryDraftsDirectory.replaceAll("\\", "/")}/`;
  if (!normRel.startsWith(draftsPrefix)) {
    return { ok: false, code: "path-unsafe", message: "仅允许就地登记自由创作草稿目录内的产物。" };
  }
  const present = await isSafeProjectFilePresent(projectRoot, normRel);
  if (!present.present || present.absolutePath === undefined) {
    return { ok: false, code: "reference-file-missing", message: `找不到自由创作草稿文件：${normRel}` };
  }

  const ext = path.extname(present.absolutePath).toLowerCase();
  const isVideo = ext === ".mp4";
  const fileInfo = await lstat(present.absolutePath).catch(() => null);
  if (!fileInfo || !fileInfo.isFile() || fileInfo.isSymbolicLink() || fileInfo.size <= 0 || fileInfo.size > MAX_REFERENCE_DATA_URL_BYTES) {
    return { ok: false, code: "reference-too-large", message: "生成的自由草稿文件为空、不是常规文件或超过 32MB 上限。" };
  }
  const rawBytes = await readFile(present.absolutePath);
  if (rawBytes.length === 0 || rawBytes.length > MAX_REFERENCE_DATA_URL_BYTES) {
    return { ok: false, code: "empty-file", message: "生成的自由草稿文件为空或超过 32MB 上限。" };
  }

  let mediaKind: "image" | "video" = "image";
  let mime = "image/png";
  let width = 1280;
  let height = 720;
  let sha256: string;
  let dHash = "0".repeat(16);

  if (isVideo) {
    if (detectVideoContainer(rawBytes) !== "mp4") {
      return { ok: false, code: "invalid-media-format", message: "自由创作视频产物不是合法的 MP4 文件。" };
    }
    mediaKind = "video";
    mime = "video/mp4";
    sha256 = createHash("sha256").update(rawBytes).digest("hex");
  } else {
    try {
      const inspected = inspectImageBuffer(rawBytes);
      mediaKind = "image";
      mime = inspected.mime;
      width = inspected.width;
      height = inspected.height;
      sha256 = inspected.sha256;
      dHash = inspected.dHash;
    } catch (error: unknown) {
      return { ok: false, code: "invalid-media-format", message: error instanceof Error ? error.message : "不支持的草稿图片格式。" };
    }
  }

  return withProjectWriteLock(projectRoot, async () => {
    let index: ReferencesIndexFile;
    try {
      index = await readReferencesIndex(projectRoot);
    } catch (error: unknown) {
      if (error instanceof CorruptReferencesIndexError) {
        return { ok: false as const, code: error.code, message: error.message };
      }
      throw error;
    }
    const existingByPath = index.items.find((entry) => normalizePathKey(entry.relativePath) === normalizePathKey(normRel));
    const now = new Date().toISOString();
    if (existingByPath !== undefined) {
      const updatedRecord: ReferenceItemRecord = {
        ...existingByPath,
        kind: mediaKind,
        mediaKind,
        mime,
        mimeType: mime,
        bytes: rawBytes.length,
        sizeBytes: rawBytes.length,
        sha256,
        dHash,
        width,
        height,
        updatedAt: now,
      };
      const nextItems = index.items.map((it) => (it.id === existingByPath.id ? updatedRecord : it));
      await writeReferencesIndexUnsafe(projectRoot, { version: 1, items: nextItems, updatedAt: now });
      return {
        ok: true as const,
        deduplicated: true,
        item: await toReferenceViewItem(projectRoot, updatedRecord),
        similarHits: [],
      };
    }

    const record: ReferenceItemRecord = {
      id: `ref_${randomUUID().slice(0, 12)}`,
      fileName: input.fileName?.trim() || path.basename(present.absolutePath!),
      relativePath: normRel,
      kind: mediaKind,
      mediaKind,
      mime,
      mimeType: mime,
      sha256,
      dHash,
      width,
      height,
      bytes: rawBytes.length,
      sizeBytes: rawBytes.length,
      origin: "freeform_gen",
      sourceNote: input.sourceNote?.trim() ?? "自由创作台生成草稿",
      crops: [],
      usages: [],
      createdAt: now,
      updatedAt: now,
    };
    const nextItems = [...index.items, record];
    await writeReferencesIndexUnsafe(projectRoot, { version: 1, items: nextItems, updatedAt: now });
    return {
      ok: true as const,
      deduplicated: false,
      item: await toReferenceViewItem(projectRoot, record),
      similarHits: [],
    };
  });
}

export interface ImportReferenceDocumentsInput extends ReferenceSourceMetadataPatch {
  filePaths: string[];
}

export type ImportReferenceDocumentsResult =
  | {
      ok: true;
      imported: number;
      deduplicated: number;
      items: ReferenceDocumentViewItem[];
      warnings: string[];
    }
  | { ok: false; code: string; message: string };

/** 委托 CLI 共享模块收编外部参考文档（按 Step 0 开关分流至 00_前期研究/_资料库 或 assets/library/docs）。 */
export async function importReferenceDocuments(
  projectRoot: string,
  input: ImportReferenceDocumentsInput,
): Promise<ImportReferenceDocumentsResult> {
  if (!Array.isArray(input.filePaths) || input.filePaths.length === 0) {
    return { ok: false, code: "invalid-input", message: "请至少选择一个待导入的参考文档文件。" };
  }
  const validatedUrl = validateOptionalSourceUrl(input.sourceUrl);
  if (!validatedUrl.ok) return validatedUrl;
  const cleanTags = sanitizeTagsArray(input.tags);

  return withProjectWriteLock(projectRoot, async () => {
    // 沿用桌面端损坏索引守卫：损坏时备份并阻断写入，返回 409。
    try {
      await readReferencesIndex(projectRoot);
    } catch (error: unknown) {
      if (error instanceof CorruptReferencesIndexError) {
        return { ok: false as const, code: error.code, message: error.message };
      }
      throw error;
    }

    try {
      const canonicalRoot = await realpath(projectRoot).catch(() => path.resolve(projectRoot));
      const res = await importProjectReference(canonicalRoot, {
        sources: input.filePaths,
        allowedKinds: ["document"],
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.sourceNote !== undefined ? { sourceNote: input.sourceNote } : {}),
        ...(input.sourcePlatform !== undefined ? { sourcePlatform: input.sourcePlatform } : {}),
        ...(input.sourceModel !== undefined ? { sourceModel: input.sourceModel } : {}),
        ...(input.sourcePrompt !== undefined ? { sourcePrompt: input.sourcePrompt } : {}),
        ...(validatedUrl.value ? { sourceUrl: validatedUrl.value } : {}),
        ...(cleanTags && cleanTags.length > 0 ? { tags: cleanTags } : {}),
        ...(input.batchNote !== undefined ? { batchNote: input.batchNote } : {}),
      });
      const writtenResearchItems = res.items.filter(
        (entry) => entry.storageBucket === "research" && !entry.deduplicated,
      );
      if (writtenResearchItems.length > 0) {
        const touchedRelPaths: string[] = ["00_前期研究/01_资料索引.md"];
        for (const entry of writtenResearchItems) {
          if (entry.record.sourceId) {
            touchedRelPaths.push(`00_前期研究/_资料库/${entry.record.sourceId}/source-card.md`);
          }
        }
        await syncBaselineAfterDesktopWrite(projectRoot, touchedRelPaths);
      }
      const items = await Promise.all(res.items.map((entry) => toReferenceDocumentViewItem(projectRoot, entry.record)));
      return {
        ok: true as const,
        imported: res.importedCount,
        deduplicated: res.deduplicatedCount,
        items,
        warnings: res.warnings,
      };
    } catch (error: unknown) {
      const errCode = (error as { code?: unknown })?.code;
      const code = typeof errCode === "string" && errCode.length > 0 ? errCode : "reference-doc-import-failed";
      return {
        ok: false as const,
        code,
        message: error instanceof Error ? error.message : "导入参考文档失败。",
      };
    }
  });
}

export async function updateReferenceMetadata(
  projectRoot: string,
  referenceId: string,
  patch: {
    intent?: ReferenceIntentTag;
    characterSubtype?: CharacterReferenceSubtype;
    strength?: ReferenceAdherenceStrength;
    sourceNote?: string;
    realisticFaceNotice?: boolean;
    title?: string;
    sourcePlatform?: string;
    sourceModel?: string;
    sourcePrompt?: string;
    sourceUrl?: string;
    tags?: string[];
    batchNote?: string;
  },
): Promise<{ ok: true; item: ReferenceViewItem } | { ok: false; code: string; message: string }> {
  const validatedUrl = validateOptionalSourceUrl(patch.sourceUrl);
  if (!validatedUrl.ok) return validatedUrl;
  const cleanTags = sanitizeTagsArray(patch.tags);

  return withProjectWriteLock(projectRoot, async () => {
    let index: ReferencesIndexFile;
    try {
      index = await readReferencesIndex(projectRoot);
    } catch (error: unknown) {
      if (error instanceof CorruptReferencesIndexError) {
        return { ok: false as const, code: error.code, message: error.message };
      }
      throw error;
    }
    const targetIdx = index.items.findIndex((item) => item.id === referenceId);
    if (targetIdx < 0) {
      return { ok: false as const, code: "reference-not-found", message: `未找到参考素材记录：${referenceId}` };
    }
    const curr = index.items[targetIdx]!;
    const isDocument = isDocumentReferenceRecord(curr);
    const updated: ReferenceItemRecord = {
      ...curr,
      ...(!isDocument && patch.intent !== undefined ? { intent: patch.intent } : {}),
      ...(!isDocument && patch.characterSubtype !== undefined ? { characterSubtype: patch.characterSubtype } : {}),
      ...(!isDocument && patch.strength !== undefined ? { strength: patch.strength } : {}),
      ...(patch.sourceNote !== undefined ? { sourceNote: patch.sourceNote.trim() } : {}),
      ...(!isDocument && patch.realisticFaceNotice !== undefined ? { realisticFaceNotice: patch.realisticFaceNotice } : {}),
      updatedAt: new Date().toISOString(),
    };

    const setOrClearOptionalString = (
      key: "title" | "sourcePlatform" | "sourceModel" | "sourcePrompt" | "batchNote",
      raw: string | undefined,
    ) => {
      if (raw === undefined) return;
      const trimmed = raw.trim();
      if (trimmed.length === 0) {
        delete updated[key];
      } else {
        updated[key] = trimmed;
      }
    };

    setOrClearOptionalString("title", patch.title);
    setOrClearOptionalString("sourcePlatform", patch.sourcePlatform);
    setOrClearOptionalString("sourceModel", patch.sourceModel);
    setOrClearOptionalString("sourcePrompt", patch.sourcePrompt);
    setOrClearOptionalString("batchNote", patch.batchNote);

    if (validatedUrl.value !== undefined) {
      if (validatedUrl.value.length === 0) {
        delete updated.sourceUrl;
      } else {
        updated.sourceUrl = validatedUrl.value;
      }
    }
    if (cleanTags !== undefined) {
      if (cleanTags.length === 0) {
        delete updated.tags;
      } else {
        updated.tags = cleanTags;
      }
    }

    if (isDocument) {
      delete updated.intent;
      delete updated.characterSubtype;
      delete updated.strength;
      delete updated.realisticFaceNotice;
    } else if (updated.intent !== "character") {
      delete updated.characterSubtype;
    }
    const nextItems = index.items.slice();
    nextItems[targetIdx] = updated;
    await writeReferencesIndexUnsafe(projectRoot, { version: 1, schemaVersion: 1, items: nextItems, updatedAt: updated.updatedAt });
    return { ok: true as const, item: await toReferenceViewItem(projectRoot, updated) };
  });
}

const MANAGED_REFERENCE_MEDIA_PREFIXES = [
  `${assetLibraryReferencesDirectory.replaceAll("\\", "/").replace(/\/+$/u, "")}/`,
  `${assetLibraryDraftsDirectory.replaceAll("\\", "/").replace(/\/+$/u, "")}/`,
] as const;

function isInsideManagedReferenceMediaDir(relPath: string): boolean {
  const norm = relPath.replaceAll("\\", "/").trim();
  if (!norm || norm.startsWith("/") || /^[a-zA-Z]:/u.test(norm)) return false;
  const segments = norm.split("/");
  if (segments.some((seg) => seg.length === 0 || seg === "." || seg === "..")) {
    return false;
  }
  const compareNorm = process.platform === "win32" ? norm.toLowerCase() : norm;
  return MANAGED_REFERENCE_MEDIA_PREFIXES.some((prefix) => {
    const comparePrefix = process.platform === "win32" ? prefix.toLowerCase() : prefix;
    return compareNorm.startsWith(comparePrefix) && compareNorm.length > comparePrefix.length;
  });
}

export async function bindReferenceUsage(
  projectRoot: string,
  referenceId: string,
  binding: ReferenceUsageBinding,
): Promise<ReferenceItemRecord | null> {
  return withProjectWriteLock(projectRoot, async () => {
    const index = await readReferencesIndex(projectRoot);
    const idx = index.items.findIndex((item) => item.id === referenceId);
    if (idx < 0) return null;
    const curr = index.items[idx]!;
    const filtered = curr.usages.filter(
      (u) =>
        !(
          u.targetType === binding.targetType
          && u.targetId === binding.targetId
          && u.slotIndex === binding.slotIndex
          && (u.purpose ?? "") === (binding.purpose ?? "")
        ),
    );
    const updated: ReferenceItemRecord = {
      ...curr,
      usages: [...filtered, binding],
      updatedAt: new Date().toISOString(),
    };
    const nextItems = index.items.slice();
    nextItems[idx] = updated;
    await writeReferencesIndexUnsafe(projectRoot, { version: 1, schemaVersion: 1, items: nextItems, updatedAt: updated.updatedAt });
    return updated;
  });
}

export async function cleanOrphanReferences(
  projectRoot: string,
  options: {
    confirmed: boolean;
    relativePaths?: string[];
    includeUnreferencedItems?: boolean;
    trashItem?: TrashItemFn;
  },
): Promise<
  | {
      ok: true;
      trashed: Array<{ relativePath: string; method: "os-trash" | "avw-trash"; trashPath?: string }>;
      trashedCrops?: Array<{ relativePath: string; method: "os-trash" | "avw-trash"; trashPath?: string }>;
      unlinkedOutsideLibrary?: string[];
    }
  | { ok: false; code: string; message: string }
> {
  if (options.confirmed !== true) {
    return { ok: false, code: "confirm-required", message: "清理孤图前必须由创作者二次确认（不会直接永久删除，将移入回收站）。" };
  }

  return withProjectWriteLock(projectRoot, async () => {
    let index: ReferencesIndexFile;
    try {
      index = await readReferencesIndex(projectRoot);
    } catch (error: unknown) {
      if (error instanceof CorruptReferencesIndexError) {
        return { ok: false as const, code: error.code, message: error.message };
      }
      throw error;
    }
    const orphans = await findOrphanReferenceFiles(projectRoot, index);
    const targetsByKey = new Map<string, string>();
    for (const o of orphans) {
      const rel = o.relativePath.replaceAll("\\", "/");
      targetsByKey.set(normalizePathKey(rel), rel);
    }

    const protectedPathKeys = new Set<string>();
    const eligibleItemsByKey = new Map<string, string[]>();
    if (options.includeUnreferencedItems) {
      for (const item of index.items) {
        const key = normalizePathKey(item.relativePath);
        if (isDocumentReferenceRecord(item) || item.usages.length > 0) {
          protectedPathKeys.add(key);
        } else {
          const list = eligibleItemsByKey.get(key) ?? [];
          list.push(item.id);
          eligibleItemsByKey.set(key, list);
        }
      }
      for (const item of index.items) {
        if (!isDocumentReferenceRecord(item) && item.usages.length === 0) {
          const rel = item.relativePath.replaceAll("\\", "/");
          const key = normalizePathKey(rel);
          if (!protectedPathKeys.has(key)) {
            targetsByKey.set(key, rel);
          }
        }
      }
    }

    const selectedTargets = options.relativePaths && options.relativePaths.length > 0
      ? options.relativePaths
          .map((p) => targetsByKey.get(normalizePathKey(p)))
          .filter((p): p is string => p !== undefined)
      : [...targetsByKey.values()];

    const trashed: Array<{ relativePath: string; method: "os-trash" | "avw-trash"; trashPath?: string }> = [];
    const trashedCrops: Array<{ relativePath: string; method: "os-trash" | "avw-trash"; trashPath?: string }> = [];
    const unlinkedOutsideLibrary: string[] = [];
    try {
      for (const rel of selectedTargets) {
        const key = normalizePathKey(rel);
        if (protectedPathKeys.has(key)) continue;
        if (!isInsideManagedReferenceMediaDir(rel)) {
          if (options.includeUnreferencedItems && eligibleItemsByKey.has(key)) {
            unlinkedOutsideLibrary.push(rel);
          }
          continue;
        }
        const safeAbs = resolveSafeProjectRelativePath(projectRoot, rel);
        if (safeAbs === null) continue;
        const check = await isSafeProjectFilePresent(projectRoot, rel);
        if (!check.present || check.absolutePath === undefined) continue;
        const moved = await moveFileToSafeTrash(projectRoot, check.absolutePath, options.trashItem);
        trashed.push({ relativePath: rel, method: moved.method, ...(moved.trashPath === undefined ? {} : { trashPath: moved.trashPath }) });
      }
    } finally {
      if (options.includeUnreferencedItems && (trashed.length > 0 || unlinkedOutsideLibrary.length > 0)) {
        const removedIds = new Set<string>();
        for (const t of trashed) {
          const key = normalizePathKey(t.relativePath);
          if (protectedPathKeys.has(key)) continue;
          for (const id of eligibleItemsByKey.get(key) ?? []) {
            removedIds.add(id);
          }
        }
        for (const rel of unlinkedOutsideLibrary) {
          const key = normalizePathKey(rel);
          if (protectedPathKeys.has(key)) continue;
          for (const id of eligibleItemsByKey.get(key) ?? []) {
            removedIds.add(id);
          }
        }
        if (removedIds.size > 0) {
          const removedItems = index.items.filter((item) => removedIds.has(item.id));
          const nextItems = index.items.filter((item) => !removedIds.has(item.id));
          await writeReferencesIndexUnsafe(projectRoot, {
            version: 1,
            schemaVersion: 1,
            items: nextItems,
            updatedAt: new Date().toISOString(),
          });
          // 回收仅被已移除参考条目引用的孤儿局部裁切缓存（跨条目内容寻址共享时保留）。
          const liveCropKeys = new Set<string>();
          for (const surviving of nextItems) {
            for (const crop of surviving.crops) {
              liveCropKeys.add(normalizePathKey(crop.relativePath));
            }
          }
          const seenOrphanCropKeys = new Set<string>();
          for (const removed of removedItems) {
            for (const crop of removed.crops) {
              const normalizedCropRel = crop.relativePath.replaceAll("\\", "/");
              const cropKey = normalizePathKey(normalizedCropRel);
              if (liveCropKeys.has(cropKey) || seenOrphanCropKeys.has(cropKey)) continue;
              seenOrphanCropKeys.add(cropKey);
              const segments = normalizedCropRel.split("/").filter(Boolean);
              if (!isAllowedManagedCropSegments(segments)) continue;
              const cropAbs = resolveSafeProjectRelativePath(projectRoot, normalizedCropRel);
              if (cropAbs === null) continue;
              const cropCheck = await verifyNoSymlinkInsideRoot(projectRoot, cropAbs, { expect: "file" });
              if (!cropCheck.ok || !cropCheck.realPath) continue;
              try {
                const movedCrop = await moveFileToSafeTrash(projectRoot, cropCheck.realPath, options.trashItem);
                trashedCrops.push({
                  relativePath: normalizedCropRel,
                  method: movedCrop.method,
                  ...(movedCrop.trashPath === undefined ? {} : { trashPath: movedCrop.trashPath }),
                });
              } catch {
                // 局部裁切缓存清理失败不影响主索引一致性。
              }
            }
          }
        }
      }
    }

    return {
      ok: true as const,
      trashed,
      ...(trashedCrops.length > 0 ? { trashedCrops } : {}),
      ...(unlinkedOutsideLibrary.length > 0 ? { unlinkedOutsideLibrary } : {}),
    };
  });
}

/** 以与渲染层同源 JSON DataURL 形式受控读取单张参考图片字节，规避 Electron 自定义协议跨域画布污染。 */
export async function readReferenceImageDataUrl(
  projectRoot: string,
  referenceId: string,
): Promise<{ ok: true; dataUrl: string; mime: string } | { ok: false; code: string; message: string }> {
  let index: ReferencesIndexFile;
  try {
    index = await readReferencesIndexZeroWrite(projectRoot);
  } catch (error: unknown) {
    if (error instanceof CorruptReferencesIndexError) {
      return { ok: false, code: error.code, message: error.message };
    }
    throw error;
  }
  const item = index.items.find((entry) => entry.id === referenceId);
  if (!item) {
    return { ok: false, code: "reference-not-found", message: `未找到参考素材：${referenceId}` };
  }
  if (isDocumentReferenceRecord(item)) {
    return { ok: false, code: "invalid-media-format", message: "参考文档不支持作为图片数据读取。" };
  }
  const safeAbs = resolveSafeProjectRelativePath(projectRoot, item.relativePath);
  if (safeAbs === null) {
    return { ok: false, code: "path-unsafe", message: "参考图相对路径超出项目边界，已拒绝读取。" };
  }
  const check = await isSafeProjectFilePresent(projectRoot, item.relativePath);
  if (!check.present || !check.absolutePath) {
    return { ok: false, code: "reference-missing", message: "参考图文件不存在或越界，无法读取。" };
  }
  const info = await lstat(check.absolutePath).catch(() => null);
  if (!info || !info.isFile()) {
    return { ok: false, code: "reference-missing", message: "参考图目标不是常规文件，已拒绝读取。" };
  }
  if (info.size <= 0 || info.size > MAX_REFERENCE_DATA_URL_BYTES) {
    return { ok: false, code: "reference-too-large", message: "参考图体积超过 32MB 上限或为空文件。" };
  }
  const buf = await readFile(check.absolutePath);
  try {
    const inspected = inspectImageBuffer(buf);
    if (!ALLOWED_DATA_URL_MIMES.has(inspected.mime)) {
      return { ok: false, code: "invalid-media-format", message: "仅支持 PNG / JPEG / WebP 参考图读取。" };
    }
    return {
      ok: true,
      mime: inspected.mime,
      dataUrl: `data:${inspected.mime};base64,${buf.toString("base64")}`,
    };
  } catch {
    return { ok: false, code: "invalid-media-format", message: "参考图文件头校验未通过，无法用于裁切读取。" };
  }
}
