/**
 * 外部素材收编（media ingest）。
 *
 * 用户在别的网页平台手动下载的文件，按稳定编号与当前短标题归档到对应步骤的实体目录或镜头目录，
 * 同时写主记录与生成批次记录。四态契约不变：工具只写平台状态与下载状态，
 * 审核状态固定「未审」、选用固定「否」，绝不替人做判断。
 *
 * 已落盘文件一律原地不动；这里只新增文件，不移动、不重命名历史文件。
 */
import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import fs from "fs-extra";
import path from "node:path";

import { CliUserError } from "./cli-errors.js";
import { researchStepEnabled } from "./constants.js";
import { assertNoSymlinkInsideRoot, copyFileAtomic, isSameOrInsidePath } from "./fs-utils.js";
import { readProjectConfig } from "./project-config.js";
import {
  classifyReferenceExtension,
  importProjectReference,
  MAX_REFERENCE_IMAGE_OR_DOC_BYTES,
  type ImportedProjectReferenceItem
} from "./references-library.js";
import { normalizeSafeExternalHttpUrl } from "./url-safety.js";
import {
  buildLibTvMediaLocations,
  keyframeMediaIdentity,
  referenceMediaIdentity,
  videoMediaIdentity
} from "./libtv/media-bridge.js";
import {
  compareDeterministic,
  listStep2SettingDocuments,
  parseSettingDocument,
  resolveSettingEntityDir,
  validateEntityDirectoryName,
  type Step2SettingDocument,
  type TopLevelSettingKind
} from "./setting-models.js";
import {
  deriveProcessMediaDirectory,
  describeMediaFile,
  existingMediaVersions,
  formatMediaCandidate,
  formatMediaVersion,
  generationBatchesDirectory,
  isSafeMediaSegment,
  listMediaRecords,
  mediaBatchRecordPath,
  mediaCategoryLabels,
  mediaFileStem,
  mediaIdentityCanonicalKey,
  mediaIdentityKey,
  mediaOutputDirectory,
  mediaRecordPath,
  nextMediaVersion,
  parseMediaBatchRecord,
  parseMediaIdentityKey,
  readMediaRecord,
  renderMediaBatchRecord,
  resolveMediaFilePath,
  workRecordsDirectory,
  writeMediaRecord,
  type MediaBatchRecord,
  type MediaCandidateRecord,
  type MediaIdentity,
  type MediaRecord,
  type MediaVariantEntry
} from "./media-records.js";

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"]);
const BATCH_IMAGE_EXTENSIONS = IMAGE_EXTENSIONS;
const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".webm", ".mkv"]);
const ALL_EXTENSIONS = new Set([...IMAGE_EXTENSIONS, ...VIDEO_EXTENSIONS]);

export const MAX_INGEST_IMAGE_BYTES = 50 * 1024 * 1024;
export const MAX_INGEST_VIDEO_BYTES = 500 * 1024 * 1024;

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
const CONTROL_CHAR_GLOBAL_PATTERN = /[\u0000-\u001f\u007f]/gu;
const PROMPT_FORBIDDEN_CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
const OS_ROOT_SYMLINK_ALLOWLIST = new Set(["/tmp", "/var", "/etc"]);
const REFERENCE_TARGET_PATTERN = /^(?:reference|references|ref|参考|参考库|参考素材)$/iu;
const EXPLICIT_BATCH_SHOT_KEYFRAME_PATTERN =
  /(?:^|[\\/_\s-])(?:镜头|shot)[-_ ]?(\d+[a-z]?)[-_ ]*(?:关键帧|keyframe|kf)[-_ ]?(\d+)(?=$|[^0-9a-z])/iu;
const EXPLICIT_BATCH_SHOT_VIDEO_PATTERN = /(?:^|[\\/_\s-])(?:镜头|shot)[-_ ]?(\d+[a-z]?)(?=$|[^0-9a-z])/iu;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MOV_ATOM_TYPES = new Set(["ftyp", "moov", "mdat", "wide", "free", "skip"]);

const MANAGED_TOP_DIRS_LOWER = new Set([
  ".cranefilm",
  ".git",
  "导出",
  "outputs",
  "素材记录",
  "工作记录",
  "内容",
  "00_前期研究",
  "01_概念策划",
  "02_世界设定",
  "03_分镜与镜头",
  "03_分镜脚本",
  "04_关键帧生成",
  "04_图片提示词",
  "05_视频生成",
  "05_视频提示词",
  "06_执行计划",
  "07_发布物料",
  "桌面智能体",
]);

const MANAGED_ANY_SEGMENTS_LOWER = new Set([
  "_媒体",
  "_衔接帧",
  "node_modules",
]);

function normalizePathForCompare(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function hasValidMediaMagicForExtension(headerBytes: Buffer, extWithDot: string): boolean {
  const ext = extWithDot.toLowerCase();
  switch (ext) {
    case ".png":
      return headerBytes.length >= PNG_MAGIC.length && headerBytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC);
    case ".jpg":
    case ".jpeg":
      return headerBytes.length >= 3 && headerBytes[0] === 0xff && headerBytes[1] === 0xd8 && headerBytes[2] === 0xff;
    case ".webp":
      return (
        headerBytes.length >= 12 &&
        headerBytes.subarray(0, 4).toString("ascii") === "RIFF" &&
        headerBytes.subarray(8, 12).toString("ascii") === "WEBP"
      );
    case ".gif": {
      if (headerBytes.length < 6) return false;
      const head = headerBytes.subarray(0, 6).toString("ascii");
      return head === "GIF87a" || head === "GIF89a";
    }
    case ".bmp":
      return headerBytes.length >= 2 && headerBytes[0] === 0x42 && headerBytes[1] === 0x4d;
    case ".mp4":
      return headerBytes.length >= 12 && headerBytes.subarray(4, 8).toString("ascii") === "ftyp";
    case ".mov":
      return headerBytes.length >= 12 && MOV_ATOM_TYPES.has(headerBytes.subarray(4, 8).toString("ascii"));
    case ".webm":
    case ".mkv":
      return (
        headerBytes.length >= 4 &&
        headerBytes[0] === 0x1a &&
        headerBytes[1] === 0x45 &&
        headerBytes[2] === 0xdf &&
        headerBytes[3] === 0xa3
      );
    default:
      return false;
  }
}

async function readFileHeaderBytes(filePath: string, length = 16): Promise<Buffer> {
  const handle = await fsp.open(filePath, "r");
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buf, 0, length, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function validateMediaPayload(
  filePath: string,
  extWithDot: string,
): Promise<{ ok: true; size: number } | { ok: false; reason: string }> {
  const st = await fsp.lstat(filePath).catch(() => null);
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    return { ok: false, reason: "源文件不是普通文件或为符号链接" };
  }
  const maxBytes = VIDEO_EXTENSIONS.has(extWithDot.toLowerCase()) ? MAX_INGEST_VIDEO_BYTES : MAX_INGEST_IMAGE_BYTES;
  if (st.size <= 0) {
    return { ok: false, reason: "媒体文件为空（0 字节）" };
  }
  if (st.size > maxBytes) {
    return {
      ok: false,
      reason: `媒体文件体积（${st.size} 字节）超出上限（${Math.round(maxBytes / (1024 * 1024))} MiB）`,
    };
  }
  const header = await readFileHeaderBytes(filePath, 16).catch(() => Buffer.alloc(0));
  if (!hasValidMediaMagicForExtension(header, extWithDot)) {
    return { ok: false, reason: `文件头魔数与扩展名「${extWithDot}」不匹配` };
  }
  return { ok: true, size: st.size };
}

/**
 * 校验外部收编源路径：
 * - Windows 大小写不敏感路径归一；
 * - 拒绝 projectRoot 本身与所有项目托管/受保护子目录（_媒体、outputs、assets/library、.cranefilm 等），防止自我倍增递归入库；
 * - 拒绝符号链接/非目标类型。
 */
export async function validateExternalSourcePath(
  projectRoot: string,
  rawPath: string,
  expectedKind: "file" | "directory",
): Promise<string | null> {
  if (typeof rawPath !== "string" || typeof projectRoot !== "string") return null;
  const trimmed = rawPath.trim();
  if (!trimmed || CONTROL_CHAR_PATTERN.test(trimmed)) return null;
  const isAbs = path.isAbsolute(trimmed);
  if (!isAbs) {
    const normalizedRel = trimmed.replaceAll("\\", "/");
    if (normalizedRel.split("/").some((seg) => seg === "..")) return null;
  }
  const resolved = isAbs ? path.resolve(trimmed) : path.resolve(projectRoot, trimmed);
  const directStat = await fsp.lstat(resolved).catch(() => null);
  if (!directStat || directStat.isSymbolicLink()) return null;

  // 逐段 lstat 检查祖先目录链，阻断中间目录符号链接（兼容 OS 根级 /tmp /var /etc）。
  const parsedPath = path.parse(resolved);
  const ancestorSegments = resolved.slice(parsedPath.root.length).split(path.sep).filter(Boolean);
  let cursor = parsedPath.root;
  for (const segment of ancestorSegments) {
    cursor = path.join(cursor, segment);
    const segStat = await fsp.lstat(cursor).catch(() => null);
    if (!segStat) return null;
    if (segStat.isSymbolicLink()) {
      const posixCursor = cursor.replace(/\\/gu, "/");
      if (OS_ROOT_SYMLINK_ALLOWLIST.has(posixCursor)) {
        continue;
      }
      return null;
    }
  }

  const realRoot = await fsp.realpath(path.resolve(projectRoot)).catch(() => path.resolve(projectRoot));
  const realTarget = await fsp.realpath(resolved).catch(() => null);
  if (!realTarget) return null;

  const normRoot = normalizePathForCompare(realRoot);
  const normTarget = normalizePathForCompare(realTarget);
  const rel = path.relative(normRoot, normTarget);

  if (rel === "" || rel === ".") {
    return null;
  }
  if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
    const segments = rel.split(path.sep).filter((seg) => seg.length > 0);
    if (segments.length === 0) return null;
    const firstLower = segments[0]!.toLowerCase();
    const secondLower = segments[1]?.toLowerCase();
    if (MANAGED_TOP_DIRS_LOWER.has(firstLower)) return null;
    if (firstLower === "assets" && secondLower === "library") return null;
    for (const seg of segments) {
      const segLower = seg.toLowerCase();
      if (seg.startsWith(".") || MANAGED_ANY_SEGMENTS_LOWER.has(segLower)) {
        return null;
      }
    }
  }

  const st = await fsp.stat(realTarget).catch(() => null);
  if (!st) return null;
  if (expectedKind === "directory" && !st.isDirectory()) return null;
  if (expectedKind === "file" && !st.isFile()) return null;
  return realTarget;
}

async function atomicWriteUtf8File(targetPath: string, content: string, boundaryRoot?: string): Promise<void> {
  const resolvedTarget = path.resolve(targetPath);
  if (boundaryRoot !== undefined) {
    await assertNoSymlinkInsideRoot(boundaryRoot, resolvedTarget, "写入目标路径");
  }
  const dir = path.dirname(resolvedTarget);
  await fsp.mkdir(dir, { recursive: true });
  if (boundaryRoot !== undefined) {
    await assertNoSymlinkInsideRoot(boundaryRoot, resolvedTarget, "写入目标路径");
  }
  const existing = await fsp.lstat(resolvedTarget).catch(() => null);
  if (existing?.isSymbolicLink()) {
    throw new CliUserError("拒绝写入符号链接目标：" + resolvedTarget);
  }
  const buf = Buffer.from(content, "utf8");
  const tmpPath = path.join(dir, `.${path.basename(resolvedTarget)}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`);
  let handle: fsp.FileHandle | null = null;
  try {
    handle = await fsp.open(tmpPath, "wx", 0o666);
    let offset = 0;
    while (offset < buf.length) {
      const written = await handle.write(buf, offset, buf.length - offset);
      offset += written.bytesWritten;
    }
    await handle.sync();
    await handle.close();
    handle = null;
    if (boundaryRoot !== undefined) {
      await assertNoSymlinkInsideRoot(boundaryRoot, resolvedTarget, "写入目标路径");
    }
    const retryDelays = [15, 45, 100, 200];
    for (let attempt = 0; ; attempt += 1) {
      try {
        await fsp.rename(tmpPath, resolvedTarget);
        break;
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if ((code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") || attempt === retryDelays.length) {
          throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, retryDelays[attempt]!));
      }
    }
  } catch (error) {
    if (handle !== null) await handle.close().catch(() => undefined);
    await fsp.unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

export function isReferenceLibraryTarget(target: string): boolean {
  return REFERENCE_TARGET_PATTERN.test(target.trim());
}

/** 校验外部来源链接：仅允许 http/https，禁止内嵌凭据、控制字符及敏感签名/令牌查询参数。 */
export function normalizeSafeIngestSourceUrl(raw: string | undefined): string | undefined {
  return normalizeSafeExternalHttpUrl(raw);
}

interface MediaIngestProvenance {
  platform?: string;
  model?: string;
  prompt?: string;
  note?: string;
  sourceUrl?: string;
}

function sanitizeOptionalSingleLineText(raw: string | undefined, maxLen: number): string | undefined {
  if (raw === undefined) return undefined;
  const collapsed = raw.replace(/\r\n|\r|\n/gu, " ").replace(CONTROL_CHAR_GLOBAL_PATTERN, "").trim();
  if (collapsed.length === 0) return undefined;
  return collapsed.slice(0, maxLen);
}

function sanitizeOptionalPromptText(raw: string | undefined, maxLen = 16000): string | undefined {
  if (raw === undefined) return undefined;
  const normalized = raw.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
  if (PROMPT_FORBIDDEN_CONTROL_PATTERN.test(normalized)) {
    throw new CliUserError("提示词包含非法控制字符。", undefined, "invalid-provenance");
  }
  const trimmed = normalized.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.slice(0, maxLen);
}

function normalizeIngestProvenance(input: MediaIngestProvenance): MediaIngestProvenance {
  const platform = sanitizeOptionalSingleLineText(input.platform, 120);
  const model = sanitizeOptionalSingleLineText(input.model, 120);
  const prompt = sanitizeOptionalPromptText(input.prompt, 16000);
  const note = sanitizeOptionalSingleLineText(input.note, 2000);
  const sourceUrl = normalizeSafeIngestSourceUrl(input.sourceUrl);
  return {
    ...(platform ? { platform } : {}),
    ...(model ? { model } : {}),
    ...(prompt ? { prompt } : {}),
    ...(note ? { note } : {}),
    ...(sourceUrl ? { sourceUrl } : {})
  };
}

export interface MediaIngestItem {
  target: string;
  identity: MediaIdentity;
  sourcePath: string;
  version: number;
  candidate: number;
  fileName: string;
  /** 归档文件在项目内的相对路径（POSIX）。 */
  relativePath: string;
  /** 归档文件的绝对路径。dry-run 时只是预期路径，文件并不存在。 */
  archivePath: string;
  recordPath: string;
  batchPath: string;
  bytes?: number;
  sha256?: string;
}

export interface MediaIngestResult {
  dryRun: boolean;
  items: MediaIngestItem[];
  skipped: string[];
  references?: ImportedProjectReferenceItem[];
}

export interface IngestMediaFilesArgs {
  projectRoot: string;
  /** 人读或稳定编号目标，如 镜头-001/关键帧-01、镜头-001、@阿岚三视图、keyframe:镜头-001/关键帧-01、reference。 */
  targets: string[];
  /** 本地源文件；单目标时可以有 2~3 个小批量。 */
  files: string[];
  dryRun?: boolean;
  platform?: string;
  model?: string;
  prompt?: string;
  note?: string;
  sourceUrl?: string;
}

function pad(numberText: string, width: number): string {
  return String(Number.parseInt(numberText, 10)).padStart(width, "0");
}

function padShotToken(token: string): string {
  const matched = token.trim().match(/^(\d+)([a-z]?)$/iu);
  if (!matched) return token;
  return pad(matched[1]!, 3) + (matched[2] ?? "").toLowerCase();
}

function isStep2SettingCategory(category: MediaIdentity["category"]): category is TopLevelSettingKind {
  return category === "character" || category === "scene" || category === "prop" || category === "style";
}

function sanitizeEntityDirectoryFallback(objectId: string): string | undefined {
  const cleaned = objectId
    .replace(/^@/u, "")
    .replace(/<!--|-->/gu, "_")
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f\[\]()]/gu, "_")
    .replace(/^[.\s]+|[.\s]+$/gu, "")
    .slice(0, 80)
    .replace(/[.\s]+$/gu, "");
  if (!cleaned) return undefined;
  const validated = validateEntityDirectoryName(cleaned);
  return validated.ok ? validated.name : undefined;
}

async function resolveSettingEntityMediaDir(
  projectRoot: string,
  category: TopLevelSettingKind,
  objectId: string,
  cachedDocs?: readonly Step2SettingDocument[]
): Promise<string> {
  const cleanId = objectId.replace(/^@/u, "").trim();
  if (cleanId) {
    const resolvedById = await resolveSettingEntityDir(projectRoot, cleanId);
    if (resolvedById && resolvedById.category === category) {
      return resolvedById.relDir;
    }
    const docs = cachedDocs ?? (await listStep2SettingDocuments(projectRoot));
    const categoryDocs = docs.filter((doc) => doc.category === category);
    const parts = cleanId.split("_").filter((part) => part.length > 0);
    const candidates: string[] = [];
    for (let len = parts.length; len >= 1; len -= 1) {
      const candidate = parts.slice(0, len).join("_");
      if (!candidates.includes(candidate)) candidates.push(candidate);
    }
    if (!candidates.includes(cleanId)) candidates.unshift(cleanId);
    for (const candidate of candidates) {
      const dirMatch = categoryDocs.find((doc) => doc.entityDir === candidate);
      if (dirMatch) {
        return deriveProcessMediaDirectory({ category, entityDirectory: dirMatch.entityDir });
      }
      for (const doc of categoryDocs) {
        const parsed = parseSettingDocument(doc.content, doc.relPath);
        if (
          parsed.items.some(
            (item) =>
              item.name === candidate || item.children.some((child) => child.name === candidate)
          )
        ) {
          return deriveProcessMediaDirectory({ category, entityDirectory: doc.entityDir });
        }
      }
    }
    const prefixSortedDirs = [...new Set(categoryDocs.map((doc) => doc.entityDir))].sort(
      (a, b) => b.length - a.length || compareDeterministic(a, b)
    );
    const longestPrefixDir = prefixSortedDirs.find(
      (dir) => cleanId === dir || cleanId.startsWith(`${dir}_`)
    );
    if (longestPrefixDir) {
      return deriveProcessMediaDirectory({ category, entityDirectory: longestPrefixDir });
    }
  }
  const fallbackEntityDir = sanitizeEntityDirectoryFallback(cleanId);
  return fallbackEntityDir
    ? deriveProcessMediaDirectory({ category, entityDirectory: fallbackEntityDir })
    : deriveProcessMediaDirectory({ category });
}

/**
 * 解析人读目标；镜头类目标从内容树推导当前场/组/镜头目录与短标题，
 * 设定类目标解析到 02_世界设定/<类别>/<实体目录>/，旧文件仍由记录里的冻结目录定位。
 */
export async function resolveMediaIngestTarget(projectRoot: string, target: string): Promise<MediaIdentity> {
  const trimmed = target.trim();
  if (!trimmed) throw new CliUserError("目标不能为空；用 --target 指定对象，如 镜头-001/关键帧-01。");

  const locations = await buildLibTvMediaLocations(projectRoot);
  const keyframeMatch = trimmed.match(/^(?:镜头|shot)-(\d+[a-z]?)\/(?:关键帧|keyframe)[-_\s]*(\d+)$/iu);
  if (keyframeMatch) {
    const keyframeId = "keyframe-" + pad(keyframeMatch[2]!, 2);
    return keyframeMediaIdentity("shot-" + padShotToken(keyframeMatch[1]!), keyframeId, locations);
  }
  const videoMatch = trimmed.match(/^(?:镜头|shot)-(\d+[a-z]?)$/iu);
  if (videoMatch) {
    return videoMediaIdentity("shot-" + padShotToken(videoMatch[1]!), locations);
  }
  if (trimmed.startsWith("@")) {
    let refIdentity: MediaIdentity | undefined;
    if (trimmed.endsWith("三视图")) refIdentity = referenceMediaIdentity(trimmed.slice(0, -3), "character-triview");
    else if (trimmed.endsWith("场景图")) refIdentity = referenceMediaIdentity(trimmed.slice(0, -3), "scene-image");
    else if (trimmed.endsWith("参考图")) {
      const baseName = trimmed.slice(1, -3).trim();
      const docs = await listStep2SettingDocuments(projectRoot);
      const parts = baseName.split("_").filter((part) => part.length > 0);
      const candidates: string[] = [];
      for (let len = parts.length; len >= 1; len -= 1) {
        candidates.push(parts.slice(0, len).join("_"));
      }
      let matchedCategory: TopLevelSettingKind | null = null;
      for (const candidate of candidates) {
        const hit = docs.find((doc) => doc.entityDir === candidate);
        if (hit) {
          matchedCategory = hit.category;
          break;
        }
      }
      if (!matchedCategory) {
        for (const candidate of candidates) {
          const hit = docs.find((doc) =>
            parseSettingDocument(doc.content, doc.relPath).items.some(
              (item) => item.name === candidate || item.children.some((child) => child.name === candidate)
            )
          );
          if (hit) {
            matchedCategory = hit.category;
            break;
          }
        }
      }
      const refKind =
        matchedCategory === "character"
          ? "character-triview"
          : matchedCategory === "prop"
            ? "prop-image"
            : matchedCategory === "style"
              ? "style-image"
              : "scene-image";
      refIdentity = referenceMediaIdentity(trimmed.slice(0, -3), refKind);
    }
    else if (trimmed.endsWith("道具图")) refIdentity = referenceMediaIdentity(trimmed.slice(0, -3), "prop-image");
    else if (trimmed.endsWith("风格图")) {
      const cleanName = trimmed.slice(1, -3).trim();
      if (!cleanName) {
        throw new CliUserError("风格图目标名称不能为空，如 @水墨风格图。");
      }
      refIdentity = {
        category: "style",
        objectId: cleanName,
        purpose: "风格图",
        mediaDir: deriveProcessMediaDirectory({ category: "style" })
      };
    } else if (trimmed.endsWith("衔接帧")) {
      refIdentity = referenceMediaIdentity(trimmed.slice(0, -3), "transition-frame");
    }
    if (!refIdentity) {
      throw new CliUserError(
        "无法识别参考素材目标「" +
          trimmed +
          "」；支持 @名称三视图、@名称场景图、@名称参考图、@名称道具图、@名称风格图、@名称衔接帧，或 类别:对象编号/用途。"
      );
    }
    if (!isSafeMediaSegment(refIdentity.objectId) || !isSafeMediaSegment(refIdentity.purpose)) {
      throw new CliUserError("参考素材目标名称包含非法字符或路径段：" + trimmed);
    }
    if (isStep2SettingCategory(refIdentity.category)) {
      refIdentity = {
        ...refIdentity,
        mediaDir: await resolveSettingEntityMediaDir(projectRoot, refIdentity.category, refIdentity.objectId)
      };
    }
    return refIdentity;
  }

  const parsed = parseMediaIdentityKey(trimmed);
  if (parsed) {
    const shotMatch = parsed.objectId.match(/^(?:镜头|shot)-(\d+[a-z]?)$/iu);
    if (shotMatch && (parsed.category === "keyframe" || parsed.category === "video")) {
      const shotId = "shot-" + padShotToken(shotMatch[1]!);
      if (parsed.category === "keyframe") {
        const kfDigits =
          parsed.purpose.trim().match(/^(?:关键帧|keyframe)[\s_-]*(\d+)$/iu)?.[1] ??
          parsed.purpose.replace(/\D/gu, "");
        if (!kfDigits) {
          throw new CliUserError("无法识别关键帧用途「" + parsed.purpose + "」；期望形如 关键帧-01 或 keyframe-01。");
        }
        return keyframeMediaIdentity(shotId, "keyframe-" + pad(kfDigits, 2), locations);
      }
      return videoMediaIdentity(shotId, locations);
    }
    const mediaDir = isStep2SettingCategory(parsed.category)
      ? await resolveSettingEntityMediaDir(projectRoot, parsed.category, parsed.objectId)
      : deriveProcessMediaDirectory({ category: parsed.category });
    return { ...parsed, mediaDir };
  }

  throw new CliUserError(
    "无法识别目标「" + trimmed + "」；支持 镜头-001/关键帧-01、镜头-001、@名称三视图、类别:对象编号/用途。"
  );
}

function groupedTargets(targets: string[], files: string[]): Array<{ target: string; files: string[] }> {
  if (files.length === 0) {
    throw new CliUserError("没有源文件；用 --file 指定本地图片或视频，可重复传入。");
  }
  if (targets.length === 1) {
    return [{ target: targets[0]!, files }];
  }
  if (targets.length === files.length) {
    return targets.map((target, index) => ({ target, files: [files[index]!] }));
  }
  throw new CliUserError(
    "目标数（" + targets.length + "）与文件数（" + files.length + "）不匹配：要么只给一个目标配多个文件，要么两者一一对应。"
  );
}

function safeArchivePath(projectRoot: string, relative: string, allowedRootRel?: string): string {
  if (
    !relative ||
    relative.includes("\\") ||
    /[\u0000-\u001f\u007f]/u.test(relative) ||
    relative.startsWith("/") ||
    /^[A-Za-z]:/u.test(relative) ||
    relative.split("/").some((segment) => segment === "." || segment === "..")
  ) {
    throw new CliUserError("归档路径包含非法字符或目录段：" + relative);
  }
  const root = path.resolve(projectRoot);
  const allowedRoot = allowedRootRel
    ? path.resolve(root, ...allowedRootRel.split("/").filter(Boolean))
    : root;
  const absolute = path.resolve(root, ...relative.split("/").filter(Boolean));
  const normRoot = process.platform === "win32" ? root.toLowerCase() : root;
  const normAllowed = process.platform === "win32" ? allowedRoot.toLowerCase() : allowedRoot;
  const normAbsolute = process.platform === "win32" ? absolute.toLowerCase() : absolute;
  const relToRoot = path.relative(normRoot, normAllowed);
  if (relToRoot === ".." || relToRoot.startsWith(`..${path.sep}`) || path.isAbsolute(relToRoot)) {
    throw new CliUserError("归档根目录越出项目目录：" + (allowedRootRel ?? ""));
  }
  const relToAllowed = path.relative(normAllowed, normAbsolute);
  if (!relToAllowed || relToAllowed === ".." || relToAllowed.startsWith(`..${path.sep}`) || path.isAbsolute(relToAllowed)) {
    throw new CliUserError("归档路径越出允许目录：" + relative);
  }
  return absolute;
}

/** 记录里只留项目相对路径或文件名，绝不写机器绝对路径（verify 会拦绝对路径）。 */
function sourceLabel(projectRoot: string, sourcePath: string): string {
  const relative = path.relative(projectRoot, sourcePath);
  if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) {
    return relative.split(path.sep).join("/");
  }
  return path.basename(sourcePath);
}

function assertExtension(filePath: string, isVideo: boolean): void {
  const extension = path.extname(filePath).toLowerCase();
  if (!ALL_EXTENSIONS.has(extension)) {
    throw new CliUserError("不支持的媒体扩展名「" + extension + "」：" + filePath);
  }
  if (isVideo && !VIDEO_EXTENSIONS.has(extension)) {
    throw new CliUserError("镜头视频需要视频文件（" + [...VIDEO_EXTENSIONS].join(" / ") + "）：" + filePath);
  }
  if (!isVideo && !IMAGE_EXTENSIONS.has(extension)) {
    throw new CliUserError("关键帧与参考图需要图片文件（" + [...IMAGE_EXTENSIONS].join(" / ") + "）：" + filePath);
  }
}

/** 老候选在身份改指新目录前先冻结旧目录，避免改名后失联。 */
function migrateExistingCandidates(existing: MediaRecord | undefined): MediaCandidateRecord[] {
  const previousDir = existing?.identity.mediaDir;
  return (existing?.candidates ?? []).map((candidate) => ({
    ...candidate,
    ...(candidate.mediaDir || !previousDir ? {} : { mediaDir: previousDir })
  }));
}

const PLACEHOLDER_INGEST_PROMPTS = new Set([
  "",
  "（未记录）",
  "（本地文件导入，没有提示词提交）",
  "（批量本地文件导入，没有提示词提交）"
]);

const PLACEHOLDER_INGEST_PLATFORMS = new Set(["", "未知", "本地导入", "批量本地导入"]);
const PLACEHOLDER_INGEST_MODELS = new Set(["", "未知", "本地文件"]);

async function writeImportedRecord(
  projectRoot: string,
  identity: MediaIdentity,
  existing: MediaRecord | undefined,
  items: MediaIngestItem[],
  provenance: MediaIngestProvenance
): Promise<void> {
  const now = new Date().toISOString();
  const candidates: MediaCandidateRecord[] = [
    ...migrateExistingCandidates(existing),
    ...items.map((item) => ({
      version: item.version,
      candidate: item.candidate,
      fileName: item.fileName,
      relativePath: item.relativePath,
      platformStatus: "completed" as const,
      downloadStatus: "downloaded" as const,
      // 审核与选用只由人确认；导入工具绝不写「已审可用」或「是」。
      reviewStatus: "unreviewed" as const,
      selected: false,
      ...(item.bytes !== undefined ? { bytes: item.bytes } : {}),
      ...(item.sha256 ? { sha256: item.sha256 } : {}),
      mediaDir: path.posix.dirname(item.relativePath),
      ...(provenance.platform ? { platform: provenance.platform } : {}),
      ...(provenance.model ? { model: provenance.model } : {}),
      ...(provenance.sourceUrl ? { sourceUrl: provenance.sourceUrl } : {}),
      note: provenance.note
        ? "本地导入：" + sourceLabel(projectRoot, item.sourcePath) + "；" + provenance.note
        : "本地导入：" + sourceLabel(projectRoot, item.sourcePath)
    }))
  ];

  const record: MediaRecord = {
    identity: {
      ...identity,
      mediaDir: identity.mediaDir ?? existing?.identity.mediaDir,
      shortTitle: identity.shortTitle ?? existing?.identity.shortTitle
    },
    displayName: existing?.displayName ?? identity.objectId + (identity.purpose === "视频" ? "" : "_" + identity.purpose),
    // 导入进来的记录以「导入」为来源；旧候选的文件与编号保持不变。
    source: "imported",
    ...(existing?.currentSelection ? { currentSelection: existing.currentSelection } : {}),
    ...(existing?.active_variants ? { active_variants: existing.active_variants } : {}),
    ...(existing?.totalCredits !== undefined ? { totalCredits: existing.totalCredits } : {}),
    candidates,
    ...(existing?.notes ? { notes: existing.notes } : {}),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now
  };
  await writeMediaRecord(projectRoot, record);

  const version = items[0]!.version;
  const batchPath = safeArchivePath(projectRoot, mediaBatchRecordPath(record.identity, version));
  const sources: MediaBatchRecord["sources"] = items.map((item) => ({
    kind: "本地导入文件",
    path: sourceLabel(projectRoot, item.sourcePath)
  }));
  const newCandidates = items.map((item) => ({
    candidate: item.candidate,
    fileName: item.fileName,
    complete: true,
    note: provenance.note ? "手动下载的本地素材；" + provenance.note : "手动下载的本地素材"
  }));

  let batch: MediaBatchRecord = {
    identity: record.identity,
    version,
    mode: "import",
    prompt: provenance.prompt ?? "（本地文件导入，没有提示词提交）",
    references: [],
    platform: provenance.platform ?? "本地导入",
    model: provenance.model ?? "本地文件",
    ...(provenance.sourceUrl ? { sourceUrl: provenance.sourceUrl } : {}),
    ...(provenance.note ? { note: provenance.note } : {}),
    aspect: "未知",
    duration: "未知",
    submittedAt: now,
    taskId: "local-import",
    expectedCount: items.length,
    actualCount: items.length,
    candidates: newCandidates,
    sources,
    createdAt: existing?.createdAt ?? now
  };
  if (await fs.pathExists(batchPath)) {
    const raw = await fs.readFile(batchPath, "utf8");
    const previous = parseMediaBatchRecord(raw);
    if (previous) {
      const resolvedPrompt =
        provenance.prompt ??
        (!PLACEHOLDER_INGEST_PROMPTS.has(previous.prompt.trim())
          ? previous.prompt
          : "（本地文件导入，没有提示词提交）");
      const resolvedPlatform =
        provenance.platform ??
        (previous.platform && !PLACEHOLDER_INGEST_PLATFORMS.has(previous.platform)
          ? previous.platform
          : previous.platform ?? "本地导入");
      const resolvedModel =
        provenance.model ??
        (previous.model && !PLACEHOLDER_INGEST_MODELS.has(previous.model)
          ? previous.model
          : previous.model ?? "本地文件");
      const resolvedSourceUrl = provenance.sourceUrl ?? previous.sourceUrl;
      const resolvedNote = provenance.note ?? previous.note;
      batch = {
        ...previous,
        prompt: resolvedPrompt,
        platform: resolvedPlatform,
        model: resolvedModel,
        ...(resolvedSourceUrl ? { sourceUrl: resolvedSourceUrl } : {}),
        ...(resolvedNote ? { note: resolvedNote } : {}),
        candidates: [...previous.candidates, ...newCandidates],
        sources: [...previous.sources, ...sources],
        actualCount: (previous.actualCount ?? 0) + items.length,
        createdAt: previous.createdAt || batch.createdAt
      };
    }
  }
  await atomicWriteUtf8File(batchPath, renderMediaBatchRecord(batch), projectRoot);
}

/** 把本地文件收编进项目；dry-run 时不创建目录、不复制文件、不写记录。 */
export async function ingestMediaFiles(args: IngestMediaFilesArgs): Promise<MediaIngestResult> {
  const projectRoot = path.resolve(args.projectRoot);
  const provenance = normalizeIngestProvenance({
    platform: args.platform,
    model: args.model,
    prompt: args.prompt,
    note: args.note,
    sourceUrl: args.sourceUrl
  });
  const groups = groupedTargets(args.targets, args.files);
  const dryRun = args.dryRun === true;
  const items: MediaIngestItem[] = [];
  const skipped: string[] = [];
  const references: ImportedProjectReferenceItem[] = [];

  for (const group of groups) {
    if (isReferenceLibraryTarget(group.target)) {
      const validatedFiles: Array<{
        rawSourcePath: string;
        sourcePath: string;
        kind: "image" | "video" | "document";
        size: number;
      }> = [];
      for (const file of group.files) {
        const resolvedInput = path.isAbsolute(file)
          ? path.resolve(file)
          : (await fs.pathExists(path.resolve(file)))
            ? path.resolve(file)
            : file;
        const checkPath = path.isAbsolute(resolvedInput)
          ? resolvedInput
          : path.resolve(projectRoot, resolvedInput);
        if (!(await fs.pathExists(checkPath))) {
          throw new CliUserError("源文件不存在：" + file);
        }
        const validatedSource = await validateExternalSourcePath(projectRoot, resolvedInput, "file");
        if (validatedSource === null) {
          throw new CliUserError("源文件不是普通文件、为符号链接，或位于项目受保护/托管目录内：" + file);
        }
        const ext = path.extname(validatedSource).toLowerCase();
        const kind = classifyReferenceExtension(validatedSource);
        if (kind === null) {
          throw new CliUserError("不支持的参考素材扩展名「" + (ext || "无扩展名") + "」：" + file);
        }
        let size = 0;
        if (ALL_EXTENSIONS.has(ext)) {
          const mediaCheck = await validateMediaPayload(validatedSource, ext);
          if (!mediaCheck.ok) {
            throw new CliUserError(`源文件校验失败（${mediaCheck.reason}）：${file}`);
          }
          size = mediaCheck.size;
        } else {
          const st = await fsp.lstat(validatedSource).catch(() => null);
          if (!st || st.isSymbolicLink() || !st.isFile() || st.size <= 0) {
            throw new CliUserError("源文件不是有效普通文件或为空文件：" + file);
          }
          if (st.size > MAX_REFERENCE_IMAGE_OR_DOC_BYTES) {
            const maxMb = Math.round(MAX_REFERENCE_IMAGE_OR_DOC_BYTES / (1024 * 1024));
            throw new CliUserError(
              `文件体积超过 ${maxMb}MB 上限：${path.basename(validatedSource)}`,
              undefined,
              "reference-too-large"
            );
          }
          size = st.size;
        }
        validatedFiles.push({ rawSourcePath: checkPath, sourcePath: validatedSource, kind, size });
      }

      if (dryRun) {
        const { config } = await readProjectConfig(projectRoot);
        const useResearchStep = config !== null && researchStepEnabled(config);
        const now = new Date().toISOString();
        for (const entry of validatedFiles) {
          const fileName = path.basename(entry.sourcePath);
          const storageBucket =
            entry.kind === "document" ? (useResearchStep ? "research" : "docs") : "references";
          const relativePath =
            entry.kind === "document"
              ? useResearchStep
                ? `00_前期研究/_资料库/SRC-0001/raw/${fileName}`
                : `assets/library/docs/DOC-0001/raw/${fileName}`
              : `assets/library/references/${fileName}`;
          references.push({
            deduplicated: false,
            kind: entry.kind,
            storageBucket,
            record: {
              id: "dry-run-preview",
              fileName,
              relativePath,
              kind: entry.kind,
              mediaKind: entry.kind,
              mime: "application/octet-stream",
              mimeType: "application/octet-stream",
              sha256: "",
              dHash: "0000000000000000",
              width: 0,
              height: 0,
              bytes: entry.size,
              sizeBytes: entry.size,
              origin: "external",
              sourceNote: provenance.note ?? "",
              ...(provenance.platform ? { sourcePlatform: provenance.platform } : {}),
              ...(provenance.model ? { sourceModel: provenance.model } : {}),
              ...(provenance.prompt ? { sourcePrompt: provenance.prompt } : {}),
              ...(provenance.sourceUrl ? { sourceUrl: provenance.sourceUrl } : {}),
              crops: [],
              usages: [],
              createdAt: now,
              updatedAt: now
            }
          });
        }
      } else {
        const imported = await importProjectReference(projectRoot, {
          sources: validatedFiles.map((entry) => entry.rawSourcePath),
          ...(provenance.platform ? { sourcePlatform: provenance.platform } : {}),
          ...(provenance.model ? { sourceModel: provenance.model } : {}),
          ...(provenance.prompt ? { sourcePrompt: provenance.prompt } : {}),
          ...(provenance.note ? { sourceNote: provenance.note } : {}),
          ...(provenance.sourceUrl ? { sourceUrl: provenance.sourceUrl } : {})
        });
        references.push(...imported.items);
      }
      continue;
    }

    const identity = await resolveMediaIngestTarget(projectRoot, group.target);
    const existing = await readMediaRecord(projectRoot, identity);
    const version = nextMediaVersion(await existingMediaVersions(projectRoot, identity));
    const targetDir = mediaOutputDirectory(identity);
    const targetDirAbs = safeArchivePath(projectRoot, targetDir);
    // 候选号按主干占号，不能只看完整文件名：同一轮里 a.png 与 a.jpg 不是两个候选。
    const usedStems = new Set(
      (await fs.pathExists(targetDirAbs) ? await fs.readdir(targetDirAbs) : []).map(
        (entry) => entry.slice(0, entry.length - path.extname(entry).length)
      )
    );
    const groupItems: MediaIngestItem[] = [];

    for (const file of group.files) {
      const resolvedInput = path.isAbsolute(file)
        ? path.resolve(file)
        : (await fs.pathExists(path.resolve(file)))
          ? path.resolve(file)
          : file;
      const checkPath = path.isAbsolute(resolvedInput)
        ? resolvedInput
        : path.resolve(projectRoot, resolvedInput);
      if (!(await fs.pathExists(checkPath))) {
        throw new CliUserError("源文件不存在：" + file);
      }
      const validatedSource = await validateExternalSourcePath(projectRoot, resolvedInput, "file");
      if (validatedSource === null) {
        throw new CliUserError("源文件不是普通文件、为符号链接，或位于项目受保护/托管目录内：" + file);
      }
      assertExtension(validatedSource, identity.category === "video");
      const mediaCheck = await validateMediaPayload(validatedSource, path.extname(validatedSource).toLowerCase());
      if (!mediaCheck.ok) {
        throw new CliUserError(`源文件校验失败（${mediaCheck.reason}）：${file}`);
      }
      const sourcePath = validatedSource;

      let candidate = 1;
      let stem = "";
      for (;;) {
        stem = mediaFileStem(identity, version, candidate);
        if (!usedStems.has(stem)) break;
        candidate += 1;
      }
      usedStems.add(stem);
      const fileName = stem + path.extname(sourcePath).toLowerCase();

      const relativePath = targetDir + "/" + fileName;
      const archivePath = safeArchivePath(projectRoot, relativePath, targetDir);
      if (!dryRun) {
        await assertNoSymlinkInsideRoot(projectRoot, archivePath, "媒体归档目标路径");
        await fs.ensureDir(targetDirAbs);
        await assertNoSymlinkInsideRoot(projectRoot, archivePath, "媒体归档目标路径");
        await copyFileAtomic(sourcePath, archivePath);
      }
      const described = dryRun ? undefined : await describeMediaFile(archivePath);
      const item: MediaIngestItem = {
        target: group.target,
        identity,
        sourcePath,
        version,
        candidate,
        fileName,
        relativePath,
        archivePath,
        recordPath: mediaRecordPath(identity),
        batchPath: safeArchivePath(projectRoot, mediaBatchRecordPath(identity, version), generationBatchesDirectory),
        ...(described ? { bytes: described.bytes, sha256: described.sha256 } : {})
      };
      items.push(item);
      groupItems.push(item);
    }

    if (!dryRun) {
      await writeImportedRecord(projectRoot, identity, existing, groupItems, provenance);
    }
  }

  return {
    dryRun,
    items,
    skipped,
    ...(references.length > 0 ? { references } : {})
  };
}

export function renderMediaIngestSummary(result: MediaIngestResult): string {
  const lines = [
    result.dryRun ? "媒体收编预览（未写入任何文件）：" : "媒体收编完成："
  ];
  const refItems = result.references ?? [];
  if (result.items.length === 0 && refItems.length === 0) {
    lines.push("- 没有可收编的文件。");
    return lines.join("\n");
  }
  for (const item of result.items) {
    lines.push(
      "- " +
        item.target +
        " → " +
        item.relativePath +
        "（" +
        formatMediaVersion(item.version) +
        formatMediaCandidate(item.candidate) +
        (item.bytes !== undefined ? "，" + item.bytes + " 字节" : "") +
        (item.sha256 ? "，sha256 " + item.sha256.slice(0, 12) + "…" : "") +
        "）"
    );
  }
  for (const ref of refItems) {
    lines.push(
      "- 参考库 → " +
        ref.record.relativePath +
        "（" +
        (ref.deduplicated ? "已去重复用" : "新增入库") +
        "，已登记至 .cranefilm/references.json）"
    );
  }
  if (result.items.length > 0) {
    const recordPaths = [...new Set(result.items.map((item) => item.recordPath.split(/[\\/]/u).pop() ?? item.recordPath))];
    const batchPaths = [...new Set(result.items.map((item) => item.batchPath.split(/[\\/]/u).pop() ?? item.batchPath))];
    lines.push("- 素材记录：" + recordPaths.join("、"));
    lines.push("- 生成批次：" + batchPaths.join("、"));
    lines.push("- 来源记为「导入」，平台状态「平台已完成」、下载状态「已下载」；审核仍为「未审」、选用仍为「否」。");
    lines.push("- 下一步：到 05_素材审阅 看新候选，人工确认审核与选用后再重新整理内容树。");
  }
  if (result.dryRun) {
    lines.push("- 这是预览：没有复制文件，也没有写素材记录。");
  }
  return lines.join("\n");
}

/** 供与人读身份键核对：导入目标落到的规范身份。 */
export function ingestIdentityKey(identity: MediaIdentity): string {
  return mediaIdentityCanonicalKey(identity);
}

export type BatchMediaCategoryOption = "auto" | "character" | "scene" | "prop" | "style" | "transition";
export type BatchMediaResolvedCategory = Exclude<BatchMediaCategoryOption, "auto">;

export interface ImportBatchMediaArgs {
  projectRoot: string;
  sourceDir: string;
  category?: BatchMediaCategoryOption;
  approve?: boolean;
  enable?: boolean;
  dryRun?: boolean;
  reportPath?: string;
  platform?: string;
  model?: string;
  prompt?: string;
  note?: string;
  sourceUrl?: string;
  skipDuplicates?: boolean;
}

export interface ImportBatchItem extends MediaIngestItem {
  category: BatchMediaResolvedCategory | "keyframe" | "video";
  subtag: string;
  classificationSource: "explicit" | "keyword" | "fallback";
  needsReview: boolean;
  duplicateOf?: string;
}

export interface ImportBatchDuplicateHit {
  file: string;
  duplicateOf: string;
  sha256: string;
}

export interface ImportBatchSkippedDuplicate {
  file: string;
  targetIdentity: string;
  duplicateOf: string;
  sha256: string;
  reason: "已去重跳过";
}

export interface ImportBatchResult {
  dryRun: boolean;
  sourceDir: string;
  items: ImportBatchItem[];
  skipped: string[];
  duplicates: ImportBatchDuplicateHit[];
  skippedDuplicates: ImportBatchSkippedDuplicate[];
  reportPath?: string;
  reportMarkdown: string;
}

const batchCategorySuffix: Record<BatchMediaResolvedCategory, string> = {
  character: "三视图",
  scene: "场景图",
  prop: "道具图",
  style: "风格图",
  transition: "衔接帧"
};

async function buildBatchMediaIdentity(
  projectRoot: string,
  objectId: string,
  category: BatchMediaResolvedCategory,
  cachedDocs?: readonly Step2SettingDocument[]
): Promise<MediaIdentity> {
  if (category === "style") {
    const cleanObjectId = objectId.replace(/^@/u, "");
    const mediaDir = await resolveSettingEntityMediaDir(projectRoot, "style", cleanObjectId, cachedDocs);
    return {
      category: "style",
      objectId: cleanObjectId,
      purpose: "风格图",
      mediaDir
    };
  }
  const kind =
    category === "character"
      ? "character-triview"
      : category === "scene"
        ? "scene-image"
        : category === "prop"
          ? "prop-image"
          : "transition-frame";
  const base = referenceMediaIdentity(objectId, kind);
  if (isStep2SettingCategory(base.category)) {
    return {
      ...base,
      mediaDir: await resolveSettingEntityMediaDir(projectRoot, base.category, base.objectId, cachedDocs)
    };
  }
  return base;
}

function classifyBatchImage(
  relSourcePath: string,
  explicitCategory: BatchMediaCategoryOption | undefined
): {
  category: BatchMediaResolvedCategory;
  classificationSource: "explicit" | "keyword" | "fallback";
  needsReview: boolean;
} {
  if (explicitCategory && explicitCategory !== "auto") {
    return { category: explicitCategory, classificationSource: "explicit", needsReview: false };
  }
  const normalized = relSourcePath.toLowerCase();
  if (/(?:衔接帧|尾帧|首帧|过渡帧|transition)/iu.test(normalized)) {
    return { category: "transition", classificationSource: "keyword", needsReview: false };
  }
  if (/(?:角色|三视图|人物|character)/iu.test(normalized)) {
    return { category: "character", classificationSource: "keyword", needsReview: false };
  }
  if (/(?:场景|环境|外景|内景|scene)/iu.test(normalized)) {
    return { category: "scene", classificationSource: "keyword", needsReview: false };
  }
  if (/(?:风格|画风|style)/iu.test(normalized)) {
    return { category: "style", classificationSource: "keyword", needsReview: false };
  }
  if (/(?:道具|物件|prop)/iu.test(normalized)) {
    return { category: "prop", classificationSource: "keyword", needsReview: false };
  }
  return { category: "prop", classificationSource: "fallback", needsReview: true };
}

const batchCategoryLeadingPrefixPattern: Record<BatchMediaResolvedCategory, RegExp> = {
  character: /^(?:角色|人物|character)[_-]+/iu,
  scene: /^(?:场景|环境|scene)[_-]+/iu,
  prop: /^(?:道具|物件|prop)[_-]+/iu,
  style: /^(?:风格|画风|style)[_-]+/iu,
  transition: /^(?:衔接帧|transition)[_-]+/iu
};

const batchCategoryShortSuffix: Partial<Record<BatchMediaResolvedCategory, string>> = {
  scene: "场景",
  prop: "道具",
  style: "风格"
};

interface ParsedBatchImageName {
  fullObjectId: string;
  subjectPrefix: string;
  subtag: string;
}

function parseBatchImageName(fileName: string, category: BatchMediaResolvedCategory): ParsedBatchImageName {
  let stem = path.basename(fileName, path.extname(fileName)).replace(CONTROL_CHAR_GLOBAL_PATTERN, "").trim();
  stem = stem.replace(/^@/u, "");
  stem = stem.replace(/_v[0-9]{3,}_c[0-9]{2,}$/u, "");

  // 剥离前导分类前缀（如 `角色_`、`场景_`、`道具_`、`衔接帧_`），避免生成 `@角色_老周_...`
  const strippedPrefix = stem.replace(batchCategoryLeadingPrefixPattern[category], "");
  if (strippedPrefix.length > 0) {
    stem = strippedPrefix;
  }

  const suffix = batchCategorySuffix[category];
  const shortSuffix = batchCategoryShortSuffix[category];
  let underscoreBeforeSuffix = false;
  if (stem.endsWith("_" + suffix) && stem.length > suffix.length + 1) {
    stem = stem.slice(0, -(suffix.length + 1));
    underscoreBeforeSuffix = true;
  } else if (stem.endsWith(suffix) && stem.length > suffix.length) {
    stem = stem.slice(0, -suffix.length);
  } else if (shortSuffix && stem.endsWith("_" + shortSuffix) && stem.length > shortSuffix.length + 1) {
    stem = stem.slice(0, -(shortSuffix.length + 1));
    underscoreBeforeSuffix = true;
  } else if (shortSuffix && stem.endsWith(shortSuffix) && stem.length > shortSuffix.length) {
    stem = stem.slice(0, -shortSuffix.length);
  }

  let fullObjectId = stem
    .replace(CONTROL_CHAR_GLOBAL_PATTERN, "")
    .replace(/[\\/:*?"<>|\s]+/gu, "_")
    .replace(/^_+|_+$/gu, "");
  if (!fullObjectId || fullObjectId === "." || fullObjectId === "..") {
    fullObjectId = "未命名素材";
  }
  const codePoints = [...fullObjectId];
  if (codePoints.length > 60) {
    fullObjectId = codePoints.slice(0, 60).join("").replace(/^_+|_+$/gu, "");
    if (!fullObjectId || fullObjectId === "." || fullObjectId === "..") {
      fullObjectId = "未命名素材";
    }
  }
  const subtag = `@${fullObjectId}${underscoreBeforeSuffix ? "_" : ""}${suffix}`;
  const sepIndex = fullObjectId.indexOf("_");
  const rawSubjectPrefix = sepIndex > 0 ? fullObjectId.slice(0, sepIndex) : fullObjectId;
  const subjectPrefix =
    !rawSubjectPrefix || rawSubjectPrefix === "." || rawSubjectPrefix === ".." ? fullObjectId : rawSubjectPrefix;
  return { fullObjectId, subjectPrefix, subtag };
}

async function collectFilesRecursively(rootDir: string): Promise<string[]> {
  const collected: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) =>
      compareDeterministic(a.name, b.name)
    );
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const lower = entry.name.toLowerCase();
      if (entry.name.startsWith(".") || MANAGED_ANY_SEGMENTS_LOWER.has(lower)) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        collected.push(fullPath);
      }
    }
  };
  await walk(rootDir);
  return collected;
}

function escapeBatchMarkdownCell(value: string): string {
  return value.replace(/\r?\n/gu, " ").replace(/\|/gu, "｜").trim();
}

function renderBatchReconciliationReport(input: {
  sourceDirLabel: string;
  dryRun: boolean;
  items: readonly ImportBatchItem[];
  skipped: readonly string[];
  duplicates: readonly ImportBatchDuplicateHit[];
  skippedDuplicates: readonly ImportBatchSkippedDuplicate[];
}): string {
  const needsReviewCount = input.items.filter((item) => item.needsReview).length;
  const lines = [
    "# 批量入库图文冲突对账清单",
    "",
    `- 模式：${input.dryRun ? "预览（dry-run，未写入媒体文件与记录）" : "已执行入库"}`,
    `- 来源目录：${input.sourceDirLabel}`,
    `- 入库文件数：${input.items.length}`,
    `- SHA-256 重复命中：${input.duplicates.length}`,
    ...(input.skippedDuplicates.length > 0 ? [`- 已去重跳过：${input.skippedDuplicates.length}`] : []),
    `- 待人工确认类别：${needsReviewCount}`,
    `- 跳过不支持文件：${input.skipped.length}`,
    "",
    "## 入库明细与视觉核对清单",
    "",
    "| 源文件 | 类别 | 分配身份键 | @子标签建议 | 归档路径 | SHA-256 去重命中提示 | 待人工核对（视觉差异/瑕疵） |",
    "| --- | --- | --- | --- | --- | --- | --- |"
  ];

  if (input.items.length === 0) {
    lines.push("| （无可入库文件） | - | - | - | - | - | - |");
  } else {
    for (const item of input.items) {
      const categoryLabel =
        mediaCategoryLabels[item.category] + (item.needsReview ? "（未识别，默认归入道具/待确认）" : "");
      const shaHint = item.duplicateOf
        ? `命中重复：${item.duplicateOf}（${item.sha256?.slice(0, 8) ?? ""}）`
        : item.sha256
          ? `无重复（${item.sha256.slice(0, 8)}）`
          : "未计算";
      lines.push(
        "| " +
          [
            escapeBatchMarkdownCell(item.target),
            escapeBatchMarkdownCell(categoryLabel),
            escapeBatchMarkdownCell(mediaIdentityKey(item.identity)),
            escapeBatchMarkdownCell(item.subtag || "-"),
            escapeBatchMarkdownCell(item.relativePath),
            escapeBatchMarkdownCell(shaHint),
            "待人工核对：主视觉一致 / 需补已知瑕疵"
          ].join(" | ") +
          " |"
      );
    }
  }

  if (input.skippedDuplicates.length > 0) {
    lines.push(
      "",
      "## 已去重跳过",
      "",
      "| 源文件 | 目标身份键 | 已有重复候选 | SHA-256 | 状态 |",
      "| --- | --- | --- | --- | --- |"
    );
    for (const skippedItem of input.skippedDuplicates) {
      lines.push(
        "| " +
          [
            escapeBatchMarkdownCell(skippedItem.file),
            escapeBatchMarkdownCell(skippedItem.targetIdentity),
            escapeBatchMarkdownCell(skippedItem.duplicateOf),
            escapeBatchMarkdownCell(skippedItem.sha256.slice(0, 12)),
            skippedItem.reason
          ].join(" | ") +
          " |"
      );
    }
  }

  if (input.skipped.length > 0) {
    lines.push("", "## 跳过的不支持文件", "");
    for (const file of input.skipped) {
      lines.push(`- ${file}`);
    }
  }

  lines.push("");
  return lines.join("\n");
}

/**
 * 批量逆向入库外部图片/显式镜头视频目录（`media import-batch <dir>`）：
 * 递归扫描图片（及 auto 模式下显式匹配镜头编号的视频文件）、按关键词自动归类（角色/场景/道具/风格/衔接帧/镜头视频）、
 * 按单资产独立 `vNNN` 递增落盘、可选 `--approve` / `--enable` / `--skip-duplicates`，并生成 Markdown 图文冲突对账清单。
 */
export async function importBatchMediaFiles(args: ImportBatchMediaArgs): Promise<ImportBatchResult> {
  const projectRoot = path.resolve(args.projectRoot);
  const provenance = normalizeIngestProvenance({
    platform: args.platform,
    model: args.model,
    prompt: args.prompt,
    note: args.note,
    sourceUrl: args.sourceUrl
  });
  const sourceDir = await validateExternalSourcePath(projectRoot, args.sourceDir, "directory");
  if (sourceDir === null) {
    const rawSourceDir = path.isAbsolute(args.sourceDir)
      ? path.resolve(args.sourceDir)
      : path.resolve(projectRoot, args.sourceDir);
    if (!(await fs.pathExists(rawSourceDir))) {
      throw new CliUserError("批量导入目录不存在：" + args.sourceDir);
    }
    throw new CliUserError("批量导入目录为项目根目录、符号链接或受保护托管目录，禁止自我倍增入库：" + args.sourceDir);
  }

  const dryRun = args.dryRun === true;
  const approve = args.approve === true;
  const enable = args.enable === true;
  const skipDuplicates = args.skipDuplicates === true;
  const allFiles = await collectFilesRecursively(sourceDir);

  const knownSha256 = new Map<string, string>();
  const sha256ByTargetKey = new Map<string, Map<string, string>>();
  for (const record of await listMediaRecords(projectRoot)) {
    const key = mediaIdentityKey(record.identity);
    const canonicalKey = mediaIdentityCanonicalKey(record.identity);
    let targetMap = sha256ByTargetKey.get(canonicalKey);
    if (!targetMap) {
      targetMap = new Map<string, string>();
      sha256ByTargetKey.set(canonicalKey, targetMap);
    }
    for (const candidate of record.candidates) {
      if (candidate.sha256) {
        const refLabel = `${key}/${candidate.fileName}`;
        if (!knownSha256.has(candidate.sha256)) {
          knownSha256.set(candidate.sha256, refLabel);
        }
        if (
          candidate.downloadStatus !== "pruned" &&
          candidate.downloadStatus !== "not-downloaded" &&
          !targetMap.has(candidate.sha256)
        ) {
          const candidatePath = await resolveMediaFilePath(projectRoot, record.identity, candidate, record.candidates);
          if (candidatePath && (await fs.pathExists(candidatePath))) {
            targetMap.set(candidate.sha256, refLabel);
          }
        }
      }
    }
  }

  const items: ImportBatchItem[] = [];
  const skipped: string[] = [];
  const duplicates: ImportBatchDuplicateHit[] = [];
  const skippedDuplicates: ImportBatchSkippedDuplicate[] = [];

  const versionByIdentityKey = new Map<string, number>();
  const usedStemsByDir = new Map<string, Set<string>>();
  const groupedByIdentity = new Map<
    string,
    { identity: MediaIdentity; existing: MediaRecord | undefined; items: ImportBatchItem[] }
  >();

  // 第一遍扫描：完成分类、去前缀与主体归组统计（同主体多视角/多装束合并入同一 `素材记录/<主体>_<用途>.md`）
  const candidateImages: Array<{
    filePath: string;
    relFromSource: string;
    ext: string;
    category: BatchMediaResolvedCategory;
    classificationSource: "explicit" | "keyword" | "fallback";
    needsReview: boolean;
    parsed: ParsedBatchImageName;
  }> = [];
  const candidateKeyframes: Array<{
    filePath: string;
    relFromSource: string;
    ext: string;
    shotId: string;
    keyframeId: string;
  }> = [];
  const candidateVideos: Array<{
    filePath: string;
    relFromSource: string;
    ext: string;
    shotId: string;
  }> = [];
  const subjectCounts = new Map<string, number>();

  for (const filePath of allFiles) {
    const relFromSource = path.relative(sourceDir, filePath).split(path.sep).join("/");
    const ext = path.extname(filePath).toLowerCase();
    const isImage = BATCH_IMAGE_EXTENSIONS.has(ext);
    const isVideo = VIDEO_EXTENSIONS.has(ext);
    if (!isImage && !isVideo) {
      skipped.push(relFromSource);
      continue;
    }
    if (isVideo) {
      // 仅在自动分类模式且文件名显式包含镜头编号（镜头-001 / shot-001）时才识别为镜头视频，不破坏普通视频跳过行为。
      const stem = path.basename(filePath, ext);
      const shotMatch =
        !args.category || args.category === "auto" ? stem.match(EXPLICIT_BATCH_SHOT_VIDEO_PATTERN) : null;
      if (!shotMatch) {
        skipped.push(relFromSource);
        continue;
      }
      const safeFile = await validateExternalSourcePath(projectRoot, filePath, "file");
      if (safeFile === null) {
        skipped.push(`${relFromSource}（位于受保护目录或符号链接，已跳过）`);
        continue;
      }
      const payloadCheck = await validateMediaPayload(safeFile, ext);
      if (!payloadCheck.ok) {
        skipped.push(`${relFromSource}（${payloadCheck.reason}）`);
        continue;
      }
      candidateVideos.push({
        filePath: safeFile,
        relFromSource,
        ext,
        shotId: "shot-" + padShotToken(shotMatch[1]!)
      });
      continue;
    }

    const safeFile = await validateExternalSourcePath(projectRoot, filePath, "file");
    if (safeFile === null) {
      skipped.push(`${relFromSource}（位于受保护目录或符号链接，已跳过）`);
      continue;
    }
    const payloadCheck = await validateMediaPayload(safeFile, ext);
    if (!payloadCheck.ok) {
      skipped.push(`${relFromSource}（${payloadCheck.reason}）`);
      continue;
    }
    if (!args.category || args.category === "auto") {
      const stem = path.basename(safeFile, ext);
      const keyframeMatch = stem.match(EXPLICIT_BATCH_SHOT_KEYFRAME_PATTERN);
      if (keyframeMatch) {
        candidateKeyframes.push({
          filePath: safeFile,
          relFromSource,
          ext,
          shotId: "shot-" + padShotToken(keyframeMatch[1]!),
          keyframeId: "keyframe-" + pad(keyframeMatch[2]!, 2)
        });
        continue;
      }
    }
    const { category, classificationSource, needsReview } = classifyBatchImage(relFromSource, args.category);
    const parsed = parseBatchImageName(path.basename(safeFile), category);
    candidateImages.push({ filePath: safeFile, relFromSource, ext, category, classificationSource, needsReview, parsed });
    if (category !== "transition") {
      const subjectKey = `${category}::${parsed.subjectPrefix}`;
      subjectCounts.set(subjectKey, (subjectCounts.get(subjectKey) ?? 0) + 1);
    }
  }

  const processBatchCandidate = async (params: {
    filePath: string;
    relFromSource: string;
    ext: string;
    identity: MediaIdentity;
    category: BatchMediaResolvedCategory | "keyframe" | "video";
    subtag: string;
    classificationSource: "explicit" | "keyword" | "fallback";
    needsReview: boolean;
  }): Promise<void> => {
    const { filePath, relFromSource, ext, identity, category, subtag, classificationSource, needsReview } = params;
    const idKey = mediaIdentityKey(identity);
    const canonicalKey = mediaIdentityCanonicalKey(identity);

    const described = await describeMediaFile(filePath);
    const sha256 = described?.sha256;
    const bytes = described?.bytes;
    const sameTargetDuplicateOf = sha256 ? sha256ByTargetKey.get(canonicalKey)?.get(sha256) : undefined;
    if (skipDuplicates && sha256 && sameTargetDuplicateOf) {
      duplicates.push({ file: relFromSource, duplicateOf: sameTargetDuplicateOf, sha256 });
      skippedDuplicates.push({
        file: relFromSource,
        targetIdentity: idKey,
        duplicateOf: sameTargetDuplicateOf,
        sha256,
        reason: "已去重跳过"
      });
      return;
    }

    let group = groupedByIdentity.get(idKey);
    if (!group) {
      const existing = await readMediaRecord(projectRoot, identity);
      group = { identity, existing, items: [] };
      groupedByIdentity.set(idKey, group);
    }

    let version = versionByIdentityKey.get(idKey);
    if (version === undefined) {
      version = nextMediaVersion(await existingMediaVersions(projectRoot, identity));
      versionByIdentityKey.set(idKey, version);
    }

    const targetDir = mediaOutputDirectory(identity);
    const targetDirAbs = safeArchivePath(projectRoot, targetDir);
    let usedStems = usedStemsByDir.get(targetDir);
    if (!usedStems) {
      usedStems = new Set(
        ((await fs.pathExists(targetDirAbs)) ? await fs.readdir(targetDirAbs) : []).map((entry) =>
          entry.slice(0, entry.length - path.extname(entry).length)
        )
      );
      usedStemsByDir.set(targetDir, usedStems);
    }

    let candidate = 1;
    let stem = "";
    for (;;) {
      stem = mediaFileStem(identity, version, candidate);
      if (!usedStems.has(stem)) break;
      candidate += 1;
    }
    usedStems.add(stem);
    const fileName = stem + ext;
    const relativePath = targetDir + "/" + fileName;
    const archivePath = safeArchivePath(projectRoot, relativePath);

    const duplicateOf = sha256 ? knownSha256.get(sha256) : undefined;
    if (sha256) {
      const refLabel = `${idKey}/${fileName}`;
      if (duplicateOf) {
        duplicates.push({ file: relFromSource, duplicateOf, sha256 });
      } else {
        knownSha256.set(sha256, refLabel);
      }
      let targetMap = sha256ByTargetKey.get(canonicalKey);
      if (!targetMap) {
        targetMap = new Map<string, string>();
        sha256ByTargetKey.set(canonicalKey, targetMap);
      }
      if (!targetMap.has(sha256)) {
        targetMap.set(sha256, refLabel);
      }
    }

    if (!dryRun) {
      await assertNoSymlinkInsideRoot(projectRoot, archivePath, "媒体归档目标路径");
      await fs.ensureDir(targetDirAbs);
      await assertNoSymlinkInsideRoot(projectRoot, archivePath, "媒体归档目标路径");
      await copyFileAtomic(filePath, archivePath);
    }

    const item: ImportBatchItem = {
      target: relFromSource,
      identity,
      sourcePath: filePath,
      version,
      candidate,
      fileName,
      relativePath,
      archivePath,
      recordPath: mediaRecordPath(identity),
      batchPath: safeArchivePath(projectRoot, mediaBatchRecordPath(identity, version)),
      ...(bytes !== undefined ? { bytes } : {}),
      ...(sha256 ? { sha256 } : {}),
      category,
      subtag,
      classificationSource,
      needsReview,
      ...(duplicateOf ? { duplicateOf } : {})
    };
    items.push(item);
    group.items.push(item);
  };

  const settingDocs = await listStep2SettingDocuments(projectRoot);
  for (const entry of candidateImages) {
    const { filePath, relFromSource, ext, category, classificationSource, needsReview, parsed } = entry;
    const subjectKey = `${category}::${parsed.subjectPrefix}`;
    const subjectIdentity = await buildBatchMediaIdentity(projectRoot, parsed.subjectPrefix, category, settingDocs);
    const hasExistingSubjectRecord =
      category !== "transition" &&
      parsed.subjectPrefix !== parsed.fullObjectId &&
      (await fs.pathExists(path.join(projectRoot, mediaRecordPath(subjectIdentity))));
    const shouldGroupBySubject =
      category !== "transition" && ((subjectCounts.get(subjectKey) ?? 0) >= 2 || hasExistingSubjectRecord);
    const objectId = shouldGroupBySubject ? parsed.subjectPrefix : parsed.fullObjectId;
    const identity = await buildBatchMediaIdentity(projectRoot, objectId, category, settingDocs);
    await processBatchCandidate({
      filePath,
      relFromSource,
      ext,
      identity,
      category,
      subtag: parsed.subtag,
      classificationSource,
      needsReview
    });
  }

  if (candidateKeyframes.length > 0 || candidateVideos.length > 0) {
    const locations = await buildLibTvMediaLocations(projectRoot);
    for (const entry of candidateKeyframes) {
      const identity = keyframeMediaIdentity(entry.shotId, entry.keyframeId, locations);
      await processBatchCandidate({
        filePath: entry.filePath,
        relFromSource: entry.relFromSource,
        ext: entry.ext,
        identity,
        category: "keyframe",
        subtag: "",
        classificationSource: "explicit",
        needsReview: false
      });
    }
    for (const entry of candidateVideos) {
      const identity = videoMediaIdentity(entry.shotId, locations);
      await processBatchCandidate({
        filePath: entry.filePath,
        relFromSource: entry.relFromSource,
        ext: entry.ext,
        identity,
        category: "video",
        subtag: "",
        classificationSource: "explicit",
        needsReview: false
      });
    }
  }

  if (!dryRun) {
    const now = new Date().toISOString();
    for (const group of groupedByIdentity.values()) {
      if (group.items.length === 0) continue;
      const { identity, existing } = group;
      const reviewStatus = approve ? ("accepted" as const) : ("unreviewed" as const);
      // enable: true 仅将设定/衔接帧多视角参考图登记进 active_variants[]；
      // 镜头关键帧与镜头视频沿用单选 currentSelection，绝不对未审候选或镜头产物越权标 selected: true。
      const isSingleSelectionShotMedia = identity.category === "video" || identity.category === "keyframe";
      const selected = approve && enable && !isSingleSelectionShotMedia;

      const candidates: MediaCandidateRecord[] = [
        ...migrateExistingCandidates(existing),
        ...group.items.map((item) => ({
          version: item.version,
          candidate: item.candidate,
          fileName: item.fileName,
          relativePath: item.relativePath,
          platformStatus: "completed" as const,
          downloadStatus: "downloaded" as const,
          reviewStatus,
          selected,
          ...(item.subtag ? { subtag: item.subtag } : {}),
          ...(item.bytes !== undefined ? { bytes: item.bytes } : {}),
          ...(item.sha256 ? { sha256: item.sha256 } : {}),
          mediaDir: path.posix.dirname(item.relativePath),
          ...(provenance.platform ? { platform: provenance.platform } : {}),
          ...(provenance.model ? { model: provenance.model } : {}),
          ...(provenance.sourceUrl ? { sourceUrl: provenance.sourceUrl } : {}),
          note:
            "批量导入：" +
            item.target +
            (item.duplicateOf ? `（SHA-256 重复：${item.duplicateOf}）` : "") +
            (provenance.note ? `；${provenance.note}` : "")
        }))
      ];

      let activeVariants = existing?.active_variants ? [...existing.active_variants] : undefined;
      if (enable && !isSingleSelectionShotMedia) {
        activeVariants = activeVariants ?? [];
        for (const item of group.items) {
          const entry: MediaVariantEntry = {
            fileName: item.fileName,
            ...(item.subtag ? { subtag: item.subtag } : {}),
            enabled: true,
            status: reviewStatus
          };
          const idx = activeVariants.findIndex((existingEntry) => existingEntry.fileName === item.fileName);
          if (idx >= 0) {
            activeVariants[idx] = entry;
          } else {
            activeVariants.push(entry);
          }
        }
      }

      const record: MediaRecord = {
        identity: {
          ...identity,
          mediaDir: identity.mediaDir ?? existing?.identity.mediaDir,
          shortTitle: identity.shortTitle ?? existing?.identity.shortTitle
        },
        displayName:
          existing?.displayName ??
          (identity.purpose === "视频" ? identity.objectId : identity.objectId + "_" + identity.purpose),
        source: "imported",
        ...(existing?.currentSelection ? { currentSelection: existing.currentSelection } : {}),
        ...(activeVariants && activeVariants.length > 0 ? { active_variants: activeVariants } : {}),
        ...(existing?.totalCredits !== undefined ? { totalCredits: existing.totalCredits } : {}),
        candidates,
        ...(existing?.notes ? { notes: existing.notes } : {}),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now
      };
      await writeMediaRecord(projectRoot, record);

      const version = group.items[0]!.version;
      const batchPath = safeArchivePath(projectRoot, mediaBatchRecordPath(record.identity, version));
      const batch: MediaBatchRecord = {
        identity: record.identity,
        version,
        mode: "import",
        prompt: provenance.prompt ?? "（批量本地文件导入，没有提示词提交）",
        references: [],
        platform: provenance.platform ?? "批量本地导入",
        model: provenance.model ?? "本地文件",
        ...(provenance.sourceUrl ? { sourceUrl: provenance.sourceUrl } : {}),
        ...(provenance.note ? { note: provenance.note } : {}),
        aspect: "未知",
        duration: "未知",
        submittedAt: now,
        taskId: "local-batch-import",
        expectedCount: group.items.length,
        actualCount: group.items.length,
        candidates: group.items.map((item) => ({
          candidate: item.candidate,
          fileName: item.fileName,
          complete: true,
          note:
            (item.subtag
              ? `批量导入（${item.subtag}）`
              : item.category === "keyframe"
                ? "批量导入（镜头关键帧）"
                : "批量导入（镜头视频）") +
            (provenance.note ? `；${provenance.note}` : "")
        })),
        sources: group.items.map((item) => ({
          kind: "批量导入文件",
          path: sourceLabel(projectRoot, item.sourcePath)
        })),
        createdAt: existing?.createdAt ?? now
      };
      await atomicWriteUtf8File(batchPath, renderMediaBatchRecord(batch), projectRoot);
    }
  }

  const sourceDirLabel = sourceLabel(projectRoot, sourceDir);
  const reportMarkdown = renderBatchReconciliationReport({
    sourceDirLabel,
    dryRun,
    items,
    skipped,
    duplicates,
    skippedDuplicates
  });

  let reportRelPath: string | undefined;
  if (!dryRun && (args.reportPath || items.length > 0 || skippedDuplicates.length > 0)) {
    const resolvedReportAbs = args.reportPath
      ? path.isAbsolute(args.reportPath)
        ? path.resolve(args.reportPath)
        : path.resolve(projectRoot, args.reportPath)
      : path.join(projectRoot, workRecordsDirectory, "批量入库对账清单.md");
    const reportBoundary = isSameOrInsidePath(projectRoot, resolvedReportAbs) ? projectRoot : undefined;
    await atomicWriteUtf8File(resolvedReportAbs, reportMarkdown, reportBoundary);
    const rel = path.relative(projectRoot, resolvedReportAbs);
    reportRelPath = rel && !rel.startsWith("..") && !path.isAbsolute(rel)
      ? rel.split(path.sep).join("/")
      : resolvedReportAbs;
  }

  return {
    dryRun,
    sourceDir,
    items,
    skipped,
    duplicates,
    skippedDuplicates,
    ...(reportRelPath ? { reportPath: reportRelPath } : {}),
    reportMarkdown
  };
}

export function renderBatchImportSummary(result: ImportBatchResult): string {
  const lines = [result.dryRun ? "批量媒体入库预览（未写入任何文件）：" : "批量媒体入库完成："];
  if (result.items.length === 0 && result.skippedDuplicates.length === 0) {
    lines.push("- 未扫描到可入库的媒体文件。");
  } else {
    for (const item of result.items) {
      lines.push(
        `- ${item.target} → ${item.relativePath}（${item.subtag ? `${item.subtag}，` : ""}${formatMediaVersion(item.version)}${formatMediaCandidate(item.candidate)}${item.duplicateOf ? `，重复提示：${item.duplicateOf}` : ""}）`
      );
    }
  }
  if (result.skippedDuplicates.length > 0) {
    lines.push(`- 已去重跳过：${result.skippedDuplicates.length} 个`);
  }
  if (result.reportPath) {
    lines.push(`- 对账清单：${result.reportPath}`);
  }
  if (result.skipped.length > 0) {
    lines.push(`- 已跳过不支持文件：${result.skipped.length} 个`);
  }
  return lines.join("\n");
}
