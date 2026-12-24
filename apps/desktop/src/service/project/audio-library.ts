// Step 6 项目级可移植音频素材库（assets/library/audio/）：
// - 所有导入音频统一落盘到 <项目根>/assets/library/audio/<safe-file>，绝不将宿主机绝对路径写入 .cranefilm/sequence.json；
// - 强制扩展名白名单、纯 Node 魔数验证、100 MB 体积上限、SHA-256 精确去重、原子写盘（atomicWriteFile）、
//   符号链接/越界守卫（verifyNoSymlinkInsideRoot）、跨进程写锁（withProjectWriteLock）与只读保护；
// - 删除严格走安全回收站（OS 回收站 / .cranefilm/trash/），严禁硬删且严禁越出 assets/library/audio/。
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

import {
  AUDIO_MIME_TYPES,
  SUPPORTED_AUDIO_EXTENSIONS,
  audioFormatForExtension,
  normalizeAudioExtension,
  probeAudioBuffer,
  probeAudioFile,
  type AudioFormat,
} from "../export/audio-probe.js";
import {
  DEVICE_PATH_PREFIX_PATTERN,
  isBase64WithinMaxBytes,
  verifyNoSymlinkInsideRoot,
} from "../references/safe-media-ref.js";
import { moveFileToSafeTrash, type TrashItemFn } from "../references/trash.js";
import type { WriteMode } from "../settings/write-mode.js";
import { atomicWriteFile } from "./atomic-write.js";
import { withProjectWriteLock } from "./project-write-lock.js";

export const ASSET_LIBRARY_AUDIO_DIR = "assets/library/audio";
export const MAX_AUDIO_FILE_BYTES = 100 * 1024 * 1024;

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;

export interface ProjectAudioAssetItem {
  fileName: string;
  /** 严格 POSIX 相对路径：assets/library/audio/<safe-file> */
  relativePath: string;
  extension: string;
  format: AudioFormat;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  durationSeconds: number | null;
  sampleRate: number | null;
  channels: number | null;
  bitrateKbps: number | null;
  updatedAt: string;
}

export interface ImportProjectAudioInput {
  /** 桌面端原生文件选择对话框返回的本地绝对路径。 */
  sourcePath?: string;
  /** 浏览器/回退上传：原始文件名。 */
  fileName?: string;
  /** 浏览器/回退上传：Base64 编码的音频字节内容。 */
  contentBase64?: string;
  /** 供程序内/测试直接传入的原始字节缓冲。 */
  contentBuffer?: Buffer;
  /** 可选外部 FFmpeg 路径（纯 Node 无法解析时长时兜底）。 */
  ffmpegPath?: string | null;
}

export type AudioLibraryErrorCode =
  | "invalid-input"
  | "write-mode-readonly"
  | "audio-extension-unsupported"
  | "audio-magic-invalid"
  | "audio-too-large"
  | "audio-empty"
  | "audio-source-unreadable"
  | "audio-path-unsafe"
  | "audio-not-found"
  | "audio-delete-failed";

export type AudioLibraryResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: AudioLibraryErrorCode; message: string } };

export interface ImportProjectAudioData {
  deduplicated: boolean;
  asset: ProjectAudioAssetItem;
}

export interface DeleteProjectAudioData {
  relativePath: string;
  moved: true;
  method: "os-trash" | "avw-trash";
  trashPath?: string;
}

function fail<T>(code: AudioLibraryErrorCode, message: string): AudioLibraryResult<T> {
  return { ok: false, error: { code, message } };
}

function normalizePathCompare(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isStrictlyInsideDir(parentDir: string, targetPath: string): boolean {
  const normParent = normalizePathCompare(parentDir);
  const normTarget = normalizePathCompare(targetPath);
  if (normParent === normTarget) return false;
  const rel = path.relative(normParent, normTarget);
  return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** 严格校验相对路径必须落在 assets/library/audio/<safe-audio-file> 下，拒绝穿越、反斜杠、隐藏段与非音频后缀。 */
export function isSafeAudioLibraryRelativePath(relPath: string): boolean {
  if (typeof relPath !== "string" || relPath.length === 0 || relPath.length > 400) return false;
  if (CONTROL_CHAR_PATTERN.test(relPath) || relPath.includes("\\") || relPath.includes("\0")) return false;
  if (relPath.startsWith("/") || relPath.endsWith("/") || /^[A-Za-z]:/u.test(relPath)) return false;
  const segments = relPath.split("/");
  if (segments.length !== 4) return false;
  if (segments[0] !== "assets" || segments[1] !== "library" || segments[2] !== "audio") return false;
  const fileName = segments[3]!;
  if (
    fileName.length === 0 ||
    fileName === "." ||
    fileName === ".." ||
    fileName.startsWith(".") ||
    fileName.includes(":") ||
    /[ .]$/u.test(fileName)
  ) {
    return false;
  }
  const ext = path.posix.extname(fileName).toLowerCase();
  return SUPPORTED_AUDIO_EXTENSIONS.has(ext);
}

function sanitizeAudioStem(rawName: string): string {
  const base = path.basename(rawName, path.extname(rawName));
  const clean = base
    .replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]+/gu, "_")
    .replace(/^[_.\s]+|[_.\s]+$/gu, "")
    .slice(0, 48);
  return clean.length > 0 ? clean : "audio";
}

function hashFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function buildAudioAssetItem(
  fileAbsPath: string,
  fileName: string,
  options: {
    sizeBytes?: number;
    sha256?: string;
    updatedAt?: string;
    ffmpegPath?: string | null;
    probe?: Awaited<ReturnType<typeof probeAudioFile>>;
  } = {},
): Promise<ProjectAudioAssetItem | null> {
  const ext = normalizeAudioExtension(fileName);
  const format = audioFormatForExtension(ext);
  const mimeType = AUDIO_MIME_TYPES[ext];
  if (format === null || mimeType === undefined) return null;

  let sizeBytes = options.sizeBytes;
  let updatedAt = options.updatedAt;
  if (sizeBytes === undefined || updatedAt === undefined) {
    const info = await stat(fileAbsPath).catch(() => null);
    if (!info || !info.isFile()) return null;
    sizeBytes = info.size;
    updatedAt = info.mtime.toISOString();
  }

  const probe =
    options.probe ??
    (await probeAudioFile(fileAbsPath, {
      ffmpegPath: options.ffmpegPath,
      allowFfmpegFallback: options.ffmpegPath !== null,
    }));
  if (!probe.valid || probe.format === null) return null;

  const sha256 = options.sha256 ?? (await hashFileSha256(fileAbsPath));
  return {
    fileName,
    relativePath: `${ASSET_LIBRARY_AUDIO_DIR}/${fileName}`,
    extension: ext,
    format: probe.format,
    mimeType: probe.mimeType ?? mimeType,
    sizeBytes,
    sha256,
    durationSeconds: probe.durationSeconds,
    sampleRate: probe.sampleRate,
    channels: probe.channels,
    bitrateKbps: probe.bitrateKbps,
    updatedAt,
  };
}

async function resolveCanonicalProjectRoot(projectRoot: string): Promise<string | null> {
  const trimmed = projectRoot.trim();
  if (!trimmed || CONTROL_CHAR_PATTERN.test(trimmed) || DEVICE_PATH_PREFIX_PATTERN.test(trimmed)) {
    return null;
  }
  try {
    const resolved = await realpath(path.resolve(trimmed));
    const info = await stat(resolved);
    return info.isDirectory() ? resolved : null;
  } catch {
    return null;
  }
}

/** 只读列举项目内 assets/library/audio/ 中的全部合法音频素材（零写盘纪律）。 */
export async function listProjectAudioAssets(
  projectRoot: string,
  options: { ffmpegPath?: string | null } = {},
): Promise<AudioLibraryResult<{ assets: ProjectAudioAssetItem[] }>> {
  const canonicalRoot = await resolveCanonicalProjectRoot(projectRoot);
  if (canonicalRoot === null) {
    return fail("audio-path-unsafe", "项目根目录无效或不可访问，已拒绝读取音频素材。");
  }
  const audioAbsDir = path.join(canonicalRoot, ASSET_LIBRARY_AUDIO_DIR);
  const dirCheck = await verifyNoSymlinkInsideRoot(canonicalRoot, audioAbsDir, { allowMissing: true, expect: "dir" });
  if (!dirCheck.ok) {
    return fail("audio-path-unsafe", "项目音频素材目录（assets/library/audio）包含符号链接或已越界，已拒绝读取。");
  }
  if (dirCheck.realPath === undefined) {
    return { ok: true, data: { assets: [] } };
  }

  let entries: string[];
  try {
    entries = await readdir(dirCheck.realPath);
  } catch {
    return { ok: true, data: { assets: [] } };
  }

  const assets: ProjectAudioAssetItem[] = [];
  for (const entry of entries.sort((a, b) => a.localeCompare(b))) {
    if (entry.startsWith(".")) continue;
    const relPath = `${ASSET_LIBRARY_AUDIO_DIR}/${entry}`;
    if (!isSafeAudioLibraryRelativePath(relPath)) continue;
    const fileAbs = path.join(audioAbsDir, entry);
    const fileCheck = await verifyNoSymlinkInsideRoot(canonicalRoot, fileAbs, { expect: "file" });
    if (!fileCheck.ok || fileCheck.realPath === undefined) continue;
    const item = await buildAudioAssetItem(fileCheck.realPath, entry, { ffmpegPath: options.ffmpegPath });
    if (item !== null) assets.push(item);
  }

  return { ok: true, data: { assets } };
}

/** 导入音频文件到 assets/library/audio/：扩展名白名单 + 魔数验证 + 100 MB 限制 + SHA-256 去重 + 原子写入 + 写锁。 */
export async function importProjectAudioAsset(
  projectRoot: string,
  input: ImportProjectAudioInput,
  options: { writeMode?: WriteMode } = {},
): Promise<AudioLibraryResult<ImportProjectAudioData>> {
  if (options.writeMode === "readonly") {
    return fail(
      "write-mode-readonly",
      "当前处于只读保护模式，已禁止导入音频素材；请切换写入模式后再试。",
    );
  }
  const canonicalRoot = await resolveCanonicalProjectRoot(projectRoot);
  if (canonicalRoot === null) {
    return fail("audio-path-unsafe", "项目根目录无效或不可访问，已拒绝导入音频素材。");
  }

  let rawBytes: Buffer;
  let originalFileName: string;

  if (Buffer.isBuffer(input.contentBuffer)) {
    if (!input.fileName || input.fileName.trim().length === 0) {
      return fail("invalid-input", "上传音频内容时必须提供文件名（fileName）。");
    }
    originalFileName = path.basename(input.fileName.trim());
    const ext = normalizeAudioExtension(originalFileName);
    if (!SUPPORTED_AUDIO_EXTENSIONS.has(ext)) {
      return fail(
        "audio-extension-unsupported",
        `不支持的音频格式（${ext || "无扩展名"}），仅支持 .mp3、.wav、.m4a、.aac、.ogg、.flac。`,
      );
    }
    if (input.contentBuffer.length === 0) {
      return fail("audio-empty", "音频文件为空（0 字节），无法导入。");
    }
    if (input.contentBuffer.length > MAX_AUDIO_FILE_BYTES) {
      return fail("audio-too-large", "音频文件超过 100 MB 体积上限，已拒绝导入。");
    }
    rawBytes = input.contentBuffer;
  } else if (typeof input.contentBase64 === "string" && input.contentBase64.length > 0) {
    if (!input.fileName || input.fileName.trim().length === 0) {
      return fail("invalid-input", "上传音频内容时必须提供文件名（fileName）。");
    }
    originalFileName = path.basename(input.fileName.trim());
    const ext = normalizeAudioExtension(originalFileName);
    if (!SUPPORTED_AUDIO_EXTENSIONS.has(ext)) {
      return fail(
        "audio-extension-unsupported",
        `不支持的音频格式（${ext || "无扩展名"}），仅支持 .mp3、.wav、.m4a、.aac、.ogg、.flac。`,
      );
    }
    if (!isBase64WithinMaxBytes(input.contentBase64, MAX_AUDIO_FILE_BYTES)) {
      return fail("audio-too-large", "音频文件超过 100 MB 体积上限，已拒绝导入。");
    }
    rawBytes = Buffer.from(input.contentBase64, "base64");
    if (rawBytes.length === 0) {
      return fail("audio-empty", "音频文件为空（0 字节），无法导入。");
    }
    if (rawBytes.length > MAX_AUDIO_FILE_BYTES) {
      return fail("audio-too-large", "音频文件超过 100 MB 体积上限，已拒绝导入。");
    }
  } else if (typeof input.sourcePath === "string" && input.sourcePath.trim().length > 0) {
    const trimmedSource = input.sourcePath.trim();
    if (CONTROL_CHAR_PATTERN.test(trimmedSource) || DEVICE_PATH_PREFIX_PATTERN.test(trimmedSource)) {
      return fail("audio-source-unreadable", "不支持从非法或设备路径导入音频文件。");
    }
    const resolvedSource = path.resolve(trimmedSource);
    if (DEVICE_PATH_PREFIX_PATTERN.test(resolvedSource)) {
      return fail("audio-source-unreadable", "不支持从设备路径导入音频文件。");
    }
    originalFileName = input.fileName?.trim() ? path.basename(input.fileName.trim()) : path.basename(resolvedSource);
    const ext = normalizeAudioExtension(originalFileName);
    if (!SUPPORTED_AUDIO_EXTENSIONS.has(ext)) {
      return fail(
        "audio-extension-unsupported",
        `不支持的音频格式（${ext || "无扩展名"}），仅支持 .mp3、.wav、.m4a、.aac、.ogg、.flac。`,
      );
    }

    try {
      const resolvedLexRoot = path.resolve(projectRoot);
      const isLexInside = isStrictlyInsideDir(resolvedLexRoot, resolvedSource);
      const isCanonicalInside = isStrictlyInsideDir(canonicalRoot, resolvedSource);
      const realSource = await realpath(resolvedSource).catch(() => null);
      const isRealInside = realSource !== null && isStrictlyInsideDir(canonicalRoot, realSource);
      if (!isLexInside && !isCanonicalInside && isRealInside) {
        return fail("audio-source-unreadable", "待导入音频经外部符号链接指向项目内部，已拒绝。");
      }
      if (isLexInside || isCanonicalInside) {
        const mappedSource = isCanonicalInside
          ? resolvedSource
          : path.join(canonicalRoot, path.relative(resolvedLexRoot, resolvedSource));
        const verified = await verifyNoSymlinkInsideRoot(canonicalRoot, mappedSource, { expect: "file" });
        if (!verified.ok) {
          return fail("audio-source-unreadable", "待导入音频路径包含不安全符号链接或已越界。");
        }
      }
      const info = await lstat(resolvedSource);
      if (!info.isFile() || info.isSymbolicLink()) {
        return fail("audio-source-unreadable", "待导入音频必须是常规非链接文件。");
      }
      if (info.size === 0) {
        return fail("audio-empty", "音频文件为空（0 字节），无法导入。");
      }
      if (info.size > MAX_AUDIO_FILE_BYTES) {
        return fail("audio-too-large", "音频文件超过 100 MB 体积上限，已拒绝导入。");
      }
      rawBytes = await readFile(resolvedSource);
      if (rawBytes.length === 0) {
        return fail("audio-empty", "音频文件为空（0 字节），无法导入。");
      }
      if (rawBytes.length > MAX_AUDIO_FILE_BYTES) {
        return fail("audio-too-large", "音频文件超过 100 MB 体积上限，已拒绝导入。");
      }
    } catch {
      return fail("audio-source-unreadable", "无法读取待导入的音频文件，请确认文件存在且有读取权限。");
    }
  } else {
    return fail("invalid-input", "导入音频必须提供本地路径（sourcePath）或上传内容（fileName 与 contentBase64）。");
  }

  const ext = normalizeAudioExtension(originalFileName);
  const bufferProbe = probeAudioBuffer(rawBytes, ext);
  if (!bufferProbe.valid || bufferProbe.format === null) {
    return fail(
      "audio-magic-invalid",
      `安全拦截：音频文件头魔数签名与扩展名（${ext}）不匹配或文件已损坏。`,
    );
  }
  const verifiedFormat: AudioFormat = bufferProbe.format;
  const verifiedMimeType: string = bufferProbe.mimeType ?? AUDIO_MIME_TYPES[ext]!;

  const sha256 = createHash("sha256").update(rawBytes).digest("hex");

  return withProjectWriteLock(canonicalRoot, async () => {
    const audioAbsDir = path.join(canonicalRoot, ASSET_LIBRARY_AUDIO_DIR);
    const dirCheck = await verifyNoSymlinkInsideRoot(canonicalRoot, audioAbsDir, { allowMissing: true, expect: "dir" });
    if (!dirCheck.ok) {
      return fail("audio-path-unsafe", "音频素材目录（assets/library/audio）包含符号链接或越界，已拒绝写入。");
    }

    // SHA-256 精确去重：若库内已存在相同字节内容的合法音频文件，直接复用不重复复制。
    if (dirCheck.realPath !== undefined) {
      const existingNames = await readdir(dirCheck.realPath).catch(() => [] as string[]);
      for (const existingName of existingNames.sort((a, b) => a.localeCompare(b))) {
        if (existingName.startsWith(".")) continue;
        const candidateRel = `${ASSET_LIBRARY_AUDIO_DIR}/${existingName}`;
        if (!isSafeAudioLibraryRelativePath(candidateRel)) continue;
        const candidateAbs = path.join(audioAbsDir, existingName);
        const fileCheck = await verifyNoSymlinkInsideRoot(canonicalRoot, candidateAbs, { expect: "file" });
        if (!fileCheck.ok || fileCheck.realPath === undefined) continue;
        const existingStat = await stat(fileCheck.realPath).catch(() => null);
        if (!existingStat || existingStat.size !== rawBytes.length) continue;
        const existingHash = await hashFileSha256(fileCheck.realPath).catch(() => null);
        if (existingHash === sha256) {
          const existingItem = await buildAudioAssetItem(fileCheck.realPath, existingName, {
            sizeBytes: existingStat.size,
            sha256,
            updatedAt: existingStat.mtime.toISOString(),
            ffmpegPath: input.ffmpegPath,
            probe: bufferProbe.durationSeconds !== null ? bufferProbe : undefined,
          });
          if (existingItem !== null) {
            return {
              ok: true,
              data: {
                deduplicated: true,
                asset: existingItem,
              },
            };
          }
        }
      }
    }

    await mkdir(audioAbsDir, { recursive: true });
    const postDirCheck = await verifyNoSymlinkInsideRoot(canonicalRoot, audioAbsDir, { expect: "dir" });
    if (!postDirCheck.ok || postDirCheck.realPath === undefined) {
      return fail("audio-path-unsafe", "音频素材目录校验失败，已拒绝写入。");
    }

    const stem = sanitizeAudioStem(originalFileName);
    const shortHash = sha256.slice(0, 8);
    let targetFileName = `${stem}_${shortHash}${ext}`;
    let collisionSuffix = 2;
    while (true) {
      const candidatePath = path.join(audioAbsDir, targetFileName);
      const existsInfo = await lstat(candidatePath).catch(() => null);
      if (existsInfo === null) break;
      targetFileName = `${stem}_${shortHash}_${collisionSuffix}${ext}`;
      collisionSuffix += 1;
    }

    const relativePath = `${ASSET_LIBRARY_AUDIO_DIR}/${targetFileName}`;
    if (!isSafeAudioLibraryRelativePath(relativePath)) {
      return fail("audio-path-unsafe", "生成的目标音频路径不符合安全规范，已拒绝写入。");
    }

    const targetAbs = path.join(audioAbsDir, targetFileName);
    const targetCheck = await verifyNoSymlinkInsideRoot(canonicalRoot, targetAbs, { allowMissing: true, expect: "file" });
    if (!targetCheck.ok) {
      return fail("audio-path-unsafe", "目标音频路径存在符号链接或越界，已拒绝写入。");
    }

    await atomicWriteFile(targetAbs, rawBytes, { allowedRoot: canonicalRoot });

    const finalProbe =
      bufferProbe.durationSeconds !== null
        ? bufferProbe
        : await probeAudioFile(targetAbs, {
            ffmpegPath: input.ffmpegPath,
            allowFfmpegFallback: input.ffmpegPath !== null,
          });
    const writtenStat = await stat(targetAbs);
    const asset: ProjectAudioAssetItem = {
      fileName: targetFileName,
      relativePath,
      extension: ext,
      format: finalProbe.format ?? verifiedFormat,
      mimeType: finalProbe.mimeType ?? verifiedMimeType,
      sizeBytes: writtenStat.size,
      sha256,
      durationSeconds: finalProbe.durationSeconds,
      sampleRate: finalProbe.sampleRate,
      channels: finalProbe.channels,
      bitrateKbps: finalProbe.bitrateKbps,
      updatedAt: writtenStat.mtime.toISOString(),
    };

    return {
      ok: true,
      data: {
        deduplicated: false,
        asset,
      },
    };
  });
}

/** 安全删除音频素材：严格限定在 assets/library/audio/ 内，移入系统回收站或 .cranefilm/trash/，绝不硬删。 */
export async function deleteProjectAudioAssetToTrash(
  projectRoot: string,
  relativePath: string,
  options: { writeMode?: WriteMode; trashItem?: TrashItemFn } = {},
): Promise<AudioLibraryResult<DeleteProjectAudioData>> {
  if (options.writeMode === "readonly") {
    return fail(
      "write-mode-readonly",
      "当前处于只读保护模式，已禁止删除音频素材；请切换写入模式后再试。",
    );
  }
  if (!isSafeAudioLibraryRelativePath(relativePath)) {
    return fail(
      "audio-path-unsafe",
      "仅允许删除项目音频库（assets/library/audio/）内的合法音频文件，已拦截越界或非法路径。",
    );
  }

  const canonicalRoot = await resolveCanonicalProjectRoot(projectRoot);
  if (canonicalRoot === null) {
    return fail("audio-path-unsafe", "项目根目录无效或不可访问，已拒绝删除音频素材。");
  }

  return withProjectWriteLock(canonicalRoot, async () => {
    const audioAbsDir = path.join(canonicalRoot, ASSET_LIBRARY_AUDIO_DIR);
    const dirCheck = await verifyNoSymlinkInsideRoot(canonicalRoot, audioAbsDir, { expect: "dir" });
    if (!dirCheck.ok || dirCheck.realPath === undefined) {
      if (!dirCheck.ok && dirCheck.reason === "missing") {
        return fail("audio-not-found", `找不到指定的音频素材：${relativePath}`);
      }
      return fail("audio-path-unsafe", "音频素材目录包含符号链接或越界，已拒绝删除。");
    }

    const candidateAbs = path.resolve(canonicalRoot, relativePath);
    const fileCheck = await verifyNoSymlinkInsideRoot(canonicalRoot, candidateAbs, { expect: "file" });
    if (!fileCheck.ok || fileCheck.realPath === undefined) {
      if (!fileCheck.ok && dirCheck.realPath !== undefined && fileCheck.reason === "missing") {
        return fail("audio-not-found", `找不到指定的音频素材：${relativePath}`);
      }
      return fail("audio-path-unsafe", "待删除音频文件包含符号链接或越界，已拒绝删除。");
    }

    if (!isStrictlyInsideDir(dirCheck.realPath, fileCheck.realPath)) {
      return fail("audio-path-unsafe", "待删除音频文件解析路径不在 assets/library/audio/ 内，已拒绝删除。");
    }

    try {
      const trashed = await moveFileToSafeTrash(canonicalRoot, fileCheck.realPath, options.trashItem);
      return {
        ok: true,
        data: {
          relativePath,
          moved: true,
          method: trashed.method,
          ...(trashed.trashPath === undefined ? {} : { trashPath: trashed.trashPath }),
        },
      };
    } catch (error: unknown) {
      return fail(
        "audio-delete-failed",
        error instanceof Error ? error.message : "将音频文件移入回收站失败。",
      );
    }
  });
}
