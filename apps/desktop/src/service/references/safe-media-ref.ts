// 项目内参考媒体安全校验（F-P1-34）：
// - 阻断任意以 `.` 开头的路径段（.env / .git / .cranefilm / .hidden 等）；
// - 阻断路径穿越、绝对路径、驱动器盘符、控制字符与 Windows 尾部点/空格/ADS 绕过；
// - 逐段 lstat 禁止符号链接 / Junction + 双重 realpath 项目根遏制 + 常规文件校验；
// - 强制媒体扩展名白名单 + 文件头魔数签名验真 + 文件体积上限。
import { lstatSync, openSync, closeSync, readSync, realpathSync, statSync } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import path from "node:path";

export const DEFAULT_MAX_SAFE_MEDIA_BYTES = 50 * 1024 * 1024;

export const DEFAULT_ALLOWED_MEDIA_EXTENSIONS: ReadonlySet<string> = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".mp4",
  ".mov",
  ".webm",
]);

export type SafeMediaRefErrorCode =
  | "media-ref-path-invalid"
  | "media-ref-hidden-segment"
  | "media-ref-missing"
  | "media-ref-symlink-blocked"
  | "media-ref-escape"
  | "media-ref-not-file"
  | "media-ref-extension-invalid"
  | "media-ref-size-invalid"
  | "media-ref-magic-invalid";

export class SafeMediaRefError extends Error {
  readonly code: SafeMediaRefErrorCode;
  readonly httpStatus: number;

  constructor(code: SafeMediaRefErrorCode, message: string, httpStatus = 400) {
    super(message);
    this.name = "SafeMediaRefError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
export const DEVICE_PATH_PREFIX_PATTERN = /^[\\/]{2}[?.][\\/]/u;
export const UNC_OR_DEVICE_PATH_PREFIX_PATTERN = /^[\\/]{2}/u;
export const MANAGED_CROP_FILENAME_PATTERN = /^[0-9a-f]{64}\.png$/u;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MOV_ATOM_TYPES = new Set(["ftyp", "moov", "mdat"]);
const WINDOWS_RESERVED_NAME_PATTERN = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/iu;

/** 仅对系统受管的非破坏局部裁切精确形态 `.cranefilm/cache/crops/<64位小写hex>.png` 放行隐藏首段。 */
export function isAllowedManagedCropSegments(segments: readonly string[]): boolean {
  return (
    segments.length === 4
    && segments[0] === ".cranefilm"
    && segments[1] === "cache"
    && segments[2] === "crops"
    && MANAGED_CROP_FILENAME_PATTERN.test(segments[3]!)
  );
}

/** 校验 Base64 字符串按解码体积（含预估及扣除尾部 `=` 填充）不超过指定字节上限。 */
export function isBase64WithinMaxBytes(rawBase64: string, maxBytes: number): boolean {
  const compactLen = rawBase64.replace(/\s+/gu, "").length;
  const trimmedEnd = rawBase64.trimEnd();
  const padding = trimmedEnd.endsWith("==") ? 2 : trimmedEnd.endsWith("=") ? 1 : 0;
  return Math.ceil((compactLen * 3) / 4) - padding <= maxBytes;
}

/**
 * 校验目标路径位于 projectRoot 内且从 projectRoot 到目标（含已存在中间段）无符号链接 / Junction。
 * 与 assertSafeProjectMediaReference 不同，本函数允许合法的 `.cranefilm` 等以点开头的受管目录段。
 */
export async function verifyNoSymlinkInsideRoot(
  projectRoot: string,
  targetPath: string,
  options: { allowMissing?: boolean; expect?: "file" | "dir" | "any" } = {},
): Promise<
  | { ok: true; realRoot: string; realPath?: string; resolvedTarget: string }
  | { ok: false; reason: "invalid" | "missing" | "symlink" | "escape" | "type-mismatch" }
> {
  const allowMissing = options.allowMissing === true;
  const expect = options.expect ?? "any";
  if (typeof projectRoot !== "string" || typeof targetPath !== "string" || !projectRoot.trim() || !targetPath.trim()) {
    return { ok: false, reason: "invalid" };
  }
  if (CONTROL_CHAR_PATTERN.test(projectRoot) || CONTROL_CHAR_PATTERN.test(targetPath)) {
    return { ok: false, reason: "invalid" };
  }
  if (UNC_OR_DEVICE_PATH_PREFIX_PATTERN.test(projectRoot.trim()) || UNC_OR_DEVICE_PATH_PREFIX_PATTERN.test(targetPath.trim())) {
    return { ok: false, reason: "invalid" };
  }
  const resolvedRoot = path.resolve(projectRoot);
  const resolvedTarget = path.resolve(targetPath);
  let rootStat: Awaited<ReturnType<typeof stat>>;
  try {
    rootStat = await stat(resolvedRoot);
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return { ok: false, reason: code === "ENOENT" ? "missing" : "invalid" };
  }
  if (!rootStat.isDirectory()) {
    return { ok: false, reason: "type-mismatch" };
  }
  let realRoot: string;
  try {
    realRoot = await realpath(resolvedRoot);
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return { ok: false, reason: code === "ENOENT" ? "missing" : "invalid" };
  }

  const relativeInside = (baseDir: string, candidate: string): string | null => {
    const rel = path.relative(normalizePathCompare(baseDir), normalizePathCompare(candidate));
    if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      return null;
    }
    return path.relative(baseDir, candidate);
  };

  const relFromBase = relativeInside(resolvedRoot, resolvedTarget) ?? relativeInside(realRoot, resolvedTarget);
  if (relFromBase === null) {
    return { ok: false, reason: "escape" };
  }
  if (relFromBase === "") {
    if (expect === "file") {
      return { ok: false, reason: "type-mismatch" };
    }
    return { ok: true, realRoot, realPath: realRoot, resolvedTarget: realRoot };
  }
  const segments = relFromBase.split(path.sep).filter(Boolean);
  let cursor = realRoot;
  let deepestExisting = realRoot;
  let targetStat: Awaited<ReturnType<typeof lstat>> | null = null;
  for (let i = 0; i < segments.length; i += 1) {
    cursor = path.join(cursor, segments[i]!);
    let info: Awaited<ReturnType<typeof lstat>> | null = null;
    try {
      info = await lstat(cursor);
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") {
        info = null;
      } else if (code === "ENOTDIR") {
        return { ok: false, reason: "type-mismatch" };
      } else {
        return { ok: false, reason: "invalid" };
      }
    }
    if (!info) {
      if (!allowMissing) {
        return { ok: false, reason: "missing" };
      }
      break;
    }
    if (info.isSymbolicLink()) {
      return { ok: false, reason: "symlink" };
    }
    const isLast = i === segments.length - 1;
    if (!isLast && !info.isDirectory()) {
      return { ok: false, reason: "type-mismatch" };
    }
    deepestExisting = cursor;
    if (isLast) {
      targetStat = info;
    }
  }
  let realDeepest: string;
  try {
    realDeepest = await realpath(deepestExisting);
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return { ok: false, reason: code === "ENOENT" ? "missing" : "invalid" };
  }
  if (
    normalizePathCompare(realDeepest) !== normalizePathCompare(realRoot)
    && !isStrictlyInsideRoot(realRoot, realDeepest)
  ) {
    return { ok: false, reason: "escape" };
  }
  if (targetStat === null) {
    return { ok: true, realRoot, resolvedTarget: path.join(realRoot, ...segments) };
  }
  if (expect === "file" && !targetStat.isFile()) {
    return { ok: false, reason: "type-mismatch" };
  }
  if (expect === "dir" && !targetStat.isDirectory()) {
    return { ok: false, reason: "type-mismatch" };
  }
  let realTarget: string;
  try {
    realTarget = await realpath(cursor);
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return { ok: false, reason: code === "ENOENT" ? "missing" : "invalid" };
  }
  if (!isStrictlyInsideRoot(realRoot, realTarget)) {
    return { ok: false, reason: "escape" };
  }
  return { ok: true, realRoot, realPath: realTarget, resolvedTarget: cursor };
}

function normalizePathCompare(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isStrictlyInsideRoot(realRoot: string, realTarget: string): boolean {
  const normRoot = normalizePathCompare(realRoot);
  const normTarget = normalizePathCompare(realTarget);
  if (normRoot === normTarget) return false;
  const rel = path.relative(normRoot, normTarget);
  return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** 校验媒体文件头魔数签名是否与目标扩展名匹配。 */
export function hasValidMediaMagicForExtension(headerBytes: Buffer, extWithDot: string): boolean {
  const ext = extWithDot.toLowerCase();
  switch (ext) {
    case ".png":
      return headerBytes.length >= PNG_MAGIC.length && headerBytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC);
    case ".jpg":
    case ".jpeg":
      return (
        headerBytes.length >= 3
        && headerBytes[0] === 0xff
        && headerBytes[1] === 0xd8
        && headerBytes[2] === 0xff
      );
    case ".webp":
      return (
        headerBytes.length >= 12
        && headerBytes.subarray(0, 4).toString("ascii") === "RIFF"
        && headerBytes.subarray(8, 12).toString("ascii") === "WEBP"
      );
    case ".gif": {
      if (headerBytes.length < 6) return false;
      const head = headerBytes.subarray(0, 6).toString("ascii");
      return head === "GIF87a" || head === "GIF89a";
    }
    case ".mp4": {
      if (headerBytes.length < 12) return false;
      if (headerBytes.subarray(4, 8).toString("ascii") !== "ftyp") return false;
      const boxSize = headerBytes.readUInt32BE(0);
      return boxSize === 0 || boxSize === 1 || boxSize >= 12;
    }
    case ".mov": {
      if (headerBytes.length < 12) return false;
      const atom = headerBytes.subarray(4, 8).toString("ascii");
      if (!MOV_ATOM_TYPES.has(atom)) return false;
      const boxSize = headerBytes.readUInt32BE(0);
      const minSize = atom === "ftyp" ? 12 : 8;
      return boxSize === 0 || boxSize === 1 || boxSize >= minSize;
    }
    case ".webm":
      return (
        headerBytes.length >= 4
        && headerBytes[0] === 0x1a
        && headerBytes[1] === 0x45
        && headerBytes[2] === 0xdf
        && headerBytes[3] === 0xa3
      );
    default:
      return false;
  }
}

export function validateRawRelativeMediaPath(
  rawPath: string,
  allowedExtensions: ReadonlySet<string> = DEFAULT_ALLOWED_MEDIA_EXTENSIONS,
): { relPath: string; segments: string[]; ext: string } {
  if (typeof rawPath !== "string") {
    throw new SafeMediaRefError("media-ref-path-invalid", "参考媒体路径必须为字符串。", 400);
  }
  if (CONTROL_CHAR_PATTERN.test(rawPath)) {
    throw new SafeMediaRefError("media-ref-path-invalid", `参考媒体必须为项目内安全相对路径：${rawPath}`, 400);
  }
  const trimmed = rawPath.trim();
  if (
    trimmed.length === 0
    || trimmed.length > 600
    || path.isAbsolute(rawPath)
    || trimmed.startsWith("/")
    || trimmed.startsWith("\\")
    || /^[a-zA-Z]:/u.test(trimmed)
  ) {
    throw new SafeMediaRefError("media-ref-path-invalid", `参考媒体必须为项目内安全相对路径：${rawPath}`, 400);
  }

  const relPosix = trimmed.replaceAll("\\", "/");
  const segments = relPosix.split("/");
  const allowedManagedCrop = isAllowedManagedCropSegments(segments);
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    if (segment.length === 0 || segment === "." || segment === "..") {
      throw new SafeMediaRefError("media-ref-path-invalid", `参考媒体路径包含非法相对段：${rawPath}`, 400);
    }
    if (segment.startsWith(".") && !(allowedManagedCrop && i === 0)) {
      throw new SafeMediaRefError(
        "media-ref-hidden-segment",
        `安全拦截：参考媒体路径禁止包含隐藏目录或隐藏文件（${segment}）。`,
        400,
      );
    }
    if (segment.includes(":") || /[ .]$/u.test(segment)) {
      throw new SafeMediaRefError("media-ref-path-invalid", `参考媒体路径包含非法字符或尾缀：${rawPath}`, 400);
    }
    if (WINDOWS_RESERVED_NAME_PATTERN.test(segment)) {
      throw new SafeMediaRefError("media-ref-path-invalid", `参考媒体路径包含保留设备名，已拒绝访问：${rawPath}`, 400);
    }
  }

  const ext = path.extname(relPosix).toLowerCase();
  if (!ext || !allowedExtensions.has(ext)) {
    throw new SafeMediaRefError(
      "media-ref-extension-invalid",
      `不支持的参考媒体文件扩展名（${ext || "无扩展名"}），仅允许常见图片/视频媒体格式。`,
      400,
    );
  }

  return { relPath: relPosix, segments, ext };
}

export async function assertSafeProjectMediaReference(
  projectRoot: string,
  rawPath: string,
  options: { maxBytes?: number; allowedExtensions?: ReadonlySet<string> } = {},
): Promise<{ absPath: string; relPath: string; size: number }> {
  if (typeof projectRoot !== "string" || projectRoot.trim().length === 0 || CONTROL_CHAR_PATTERN.test(projectRoot)) {
    throw new SafeMediaRefError("media-ref-path-invalid", "项目根目录路径无效，无法校验参考媒体。", 400);
  }
  const allowedExtensions = options.allowedExtensions ?? DEFAULT_ALLOWED_MEDIA_EXTENSIONS;
  const maxBytes =
    typeof options.maxBytes === "number" && Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.floor(options.maxBytes)
      : DEFAULT_MAX_SAFE_MEDIA_BYTES;

  const { relPath, segments, ext } = validateRawRelativeMediaPath(rawPath, allowedExtensions);

  const resolvedRoot = path.resolve(projectRoot);
  const rootStat = await stat(resolvedRoot).catch(() => null);
  if (!rootStat) {
    throw new SafeMediaRefError("media-ref-missing", "项目根目录不存在，无法校验参考媒体。", 400);
  }
  if (!rootStat.isDirectory()) {
    throw new SafeMediaRefError("media-ref-not-file", "项目根目录不是有效文件夹，无法校验参考媒体。", 400);
  }
  const realRoot = await realpath(resolvedRoot);

  // 逐段 lstat 检查：允许 projectRoot 本身经软链接/目录联结解析，但严格拦截项目内部中间目录或目标文件为符号链接 / NTFS Junction
  let cursor = realRoot;
  let targetStat: Awaited<ReturnType<typeof lstat>> | null = null;
  for (let i = 0; i < segments.length; i += 1) {
    cursor = path.join(cursor, segments[i]!);
    const info = await lstat(cursor).catch(() => null);
    if (!info) {
      throw new SafeMediaRefError("media-ref-missing", `参考媒体文件不存在：${relPath}`, 400);
    }
    if (info.isSymbolicLink()) {
      throw new SafeMediaRefError(
        "media-ref-symlink-blocked",
        `安全拦截：参考媒体路径包含符号链接，已拒绝读取：${relPath}`,
        403,
      );
    }
    const isLast = i === segments.length - 1;
    if (!isLast && !info.isDirectory()) {
      throw new SafeMediaRefError("media-ref-not-file", `参考媒体父路径不是目录：${relPath}`, 400);
    }
    if (isLast) {
      targetStat = info;
    }
  }

  if (!targetStat || !targetStat.isFile()) {
    throw new SafeMediaRefError("media-ref-not-file", `参考媒体路径不是常规文件：${relPath}`, 400);
  }

  const realTarget = await realpath(cursor).catch(() => null);
  if (!realTarget || !isStrictlyInsideRoot(realRoot, realTarget)) {
    throw new SafeMediaRefError(
      "media-ref-escape",
      `安全拦截：参考媒体解析路径越出当前项目根目录：${relPath}`,
      403,
    );
  }
  const realRelSegments = path.relative(realRoot, realTarget).split(path.sep).filter(Boolean);
  const realAllowedManagedCrop = isAllowedManagedCropSegments(realRelSegments);
  const blockedRealSegment = realRelSegments.find(
    (segment, idx) =>
      segment.length === 0
      || segment === "."
      || segment === ".."
      || (segment.startsWith(".") && !(realAllowedManagedCrop && idx === 0)),
  );
  if (blockedRealSegment !== undefined) {
    throw new SafeMediaRefError(
      "media-ref-hidden-segment",
      `安全拦截：参考媒体路径禁止包含隐藏目录或隐藏文件（${blockedRealSegment}）。`,
      400,
    );
  }

  const realExt = path.extname(realTarget).toLowerCase();
  if (!realExt || !allowedExtensions.has(realExt)) {
    throw new SafeMediaRefError(
      "media-ref-extension-invalid",
      `不支持的参考媒体文件扩展名（${realExt || "无扩展名"}）。`,
      400,
    );
  }

  if (targetStat.size <= 0 || targetStat.size > maxBytes) {
    throw new SafeMediaRefError(
      "media-ref-size-invalid",
      `参考媒体文件为空或超出大小上限（${Math.round(maxBytes / (1024 * 1024))} MiB）：${relPath}`,
      400,
    );
  }

  // 读取文件头做魔数签名校验（仅读前 32 字节，避免大文件冗余 I/O）
  const headerBuf = Buffer.alloc(32);
  let bytesRead = 0;
  const fh = await open(realTarget, "r").catch(() => null);
  if (!fh) {
    throw new SafeMediaRefError("media-ref-missing", `无法打开参考媒体文件：${relPath}`, 400);
  }
  try {
    const res = await fh.read(headerBuf, 0, 32, 0);
    bytesRead = res.bytesRead;
  } finally {
    await fh.close().catch(() => undefined);
  }

  const magicSlice = headerBuf.subarray(0, bytesRead);
  if (!hasValidMediaMagicForExtension(magicSlice, ext)) {
    throw new SafeMediaRefError(
      "media-ref-magic-invalid",
      `安全拦截：参考媒体文件头魔数签名与扩展名（${ext}）不匹配：${relPath}`,
      400,
    );
  }

  return {
    absPath: realTarget,
    relPath,
    size: targetStat.size,
  };
}

/** 同步安全路径与魔数校验（供报价消费前同步防篡改复核使用）。 */
export function assertSafeProjectMediaReferenceSync(
  projectRoot: string,
  rawPath: string,
  options: { maxBytes?: number; allowedExtensions?: ReadonlySet<string> } = {},
): { absPath: string; relPath: string; size: number } {
  if (typeof projectRoot !== "string" || projectRoot.trim().length === 0 || CONTROL_CHAR_PATTERN.test(projectRoot)) {
    throw new SafeMediaRefError("media-ref-path-invalid", "项目根目录路径无效，无法校验参考媒体。", 400);
  }
  const allowedExtensions = options.allowedExtensions ?? DEFAULT_ALLOWED_MEDIA_EXTENSIONS;
  const maxBytes =
    typeof options.maxBytes === "number" && Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.floor(options.maxBytes)
      : DEFAULT_MAX_SAFE_MEDIA_BYTES;

  const { relPath, segments, ext } = validateRawRelativeMediaPath(rawPath, allowedExtensions);
  const resolvedRoot = path.resolve(projectRoot);
  let rootStat;
  try {
    rootStat = statSync(resolvedRoot);
  } catch {
    throw new SafeMediaRefError("media-ref-missing", "项目根目录不存在，无法校验参考媒体。", 400);
  }
  if (!rootStat.isDirectory()) {
    throw new SafeMediaRefError("media-ref-not-file", "项目根目录不是有效文件夹，无法校验参考媒体。", 400);
  }
  let realRoot: string;
  try {
    realRoot = realpathSync(resolvedRoot);
  } catch {
    throw new SafeMediaRefError("media-ref-missing", "项目根目录不存在或无法解析，无法校验参考媒体。", 400);
  }

  let cursor = realRoot;
  let targetStat: ReturnType<typeof lstatSync> | null = null;
  for (let i = 0; i < segments.length; i += 1) {
    cursor = path.join(cursor, segments[i]!);
    let info;
    try {
      info = lstatSync(cursor);
    } catch {
      throw new SafeMediaRefError("media-ref-missing", `参考媒体文件不存在：${relPath}`, 400);
    }
    if (info.isSymbolicLink()) {
      throw new SafeMediaRefError("media-ref-symlink-blocked", `安全拦截：参考媒体路径包含符号链接：${relPath}`, 403);
    }
    const isLast = i === segments.length - 1;
    if (!isLast && !info.isDirectory()) {
      throw new SafeMediaRefError("media-ref-not-file", `参考媒体父路径不是目录：${relPath}`, 400);
    }
    if (isLast) targetStat = info;
  }

  if (!targetStat || !targetStat.isFile()) {
    throw new SafeMediaRefError("media-ref-not-file", `参考媒体路径不是常规文件：${relPath}`, 400);
  }
  let realTarget: string;
  try {
    realTarget = realpathSync(cursor);
  } catch {
    throw new SafeMediaRefError("media-ref-escape", `安全拦截：无法解析参考媒体真实路径：${relPath}`, 403);
  }
  if (!isStrictlyInsideRoot(realRoot, realTarget)) {
    throw new SafeMediaRefError("media-ref-escape", `安全拦截：参考媒体解析路径越出当前项目根目录：${relPath}`, 403);
  }
  const realRelSegments = path.relative(realRoot, realTarget).split(path.sep).filter(Boolean);
  const realAllowedManagedCrop = isAllowedManagedCropSegments(realRelSegments);
  const blockedRealSegment = realRelSegments.find(
    (segment, idx) =>
      segment.length === 0
      || segment === "."
      || segment === ".."
      || (segment.startsWith(".") && !(realAllowedManagedCrop && idx === 0)),
  );
  if (blockedRealSegment !== undefined) {
    throw new SafeMediaRefError(
      "media-ref-hidden-segment",
      `安全拦截：参考媒体路径禁止包含隐藏目录或隐藏文件（${blockedRealSegment}）。`,
      400,
    );
  }
  const realExt = path.extname(realTarget).toLowerCase();
  if (!realExt || !allowedExtensions.has(realExt)) {
    throw new SafeMediaRefError(
      "media-ref-extension-invalid",
      `不支持的参考媒体文件扩展名（${realExt || "无扩展名"}）。`,
      400,
    );
  }
  if (targetStat.size <= 0 || targetStat.size > maxBytes) {
    throw new SafeMediaRefError("media-ref-size-invalid", `参考媒体文件为空或超出大小上限：${relPath}`, 400);
  }
  const headerBuf = Buffer.alloc(32);
  let bytesRead = 0;
  let fd: number;
  try {
    fd = openSync(realTarget, "r");
  } catch {
    throw new SafeMediaRefError("media-ref-missing", `无法打开参考媒体文件：${relPath}`, 400);
  }
  try {
    bytesRead = readSync(fd, headerBuf, 0, 32, 0);
  } catch {
    throw new SafeMediaRefError("media-ref-missing", `无法读取参考媒体文件：${relPath}`, 400);
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore close errors
    }
  }
  if (!hasValidMediaMagicForExtension(headerBuf.subarray(0, bytesRead), ext)) {
    throw new SafeMediaRefError("media-ref-magic-invalid", `安全拦截：参考媒体文件头魔数签名与扩展名不匹配：${relPath}`, 400);
  }
  return { absPath: realTarget, relPath, size: targetStat.size };
}
