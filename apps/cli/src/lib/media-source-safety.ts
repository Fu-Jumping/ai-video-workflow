/**
 * 媒体外部来源与落盘路径安全原语（零循环依赖的底层模块）：
 * - 统一图片/视频文件头魔数签名验真（供 media-ingest 与 references-library 共享）；
 * - 统一项目受保护/托管目录自收编拦截表；
 * - 统一外部输出路径的祖先目录链 lstat 符号链接校验（兼容 OS 根级 /tmp /var /etc）。
 */
import fsp from "node:fs/promises";
import path from "node:path";

import { CliUserError } from "./cli-errors.js";

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MOV_ATOM_TYPES = new Set(["ftyp", "moov", "mdat"]);

export const OS_ROOT_SYMLINK_ALLOWLIST: ReadonlySet<string> = new Set(["/tmp", "/var", "/etc"]);

export const MANAGED_TOP_DIRS_LOWER: ReadonlySet<string> = new Set([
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
  "桌面智能体"
]);

export const MANAGED_ANY_SEGMENTS_LOWER: ReadonlySet<string> = new Set([
  "_媒体",
  "_衔接帧",
  "node_modules"
]);

const MANAGED_ROOT_FILES_LOWER: ReadonlySet<string> = new Set([
  "agents.md",
  "claude.md",
  "project.config.yaml"
]);

function normalizePathForCompare(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** 校验常见图片/视频容器文件头魔数签名是否与扩展名匹配（含 MP4/MOV boxSize 基本边界）。 */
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

export async function readFileHeaderBytes(filePath: string, length = 16): Promise<Buffer> {
  const handle = await fsp.open(filePath, "r");
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buf, 0, length, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * 判断规范化后的真实路径是否命中项目根本身或任意项目托管/受保护子目录，
 * 防止 `media ingest` / `ref ingest` 自我套娃收编项目配置、步骤文稿、设定图或内部状态目录。
 */
export async function isManagedProjectSourcePath(projectRoot: string, realCandidate: string): Promise<boolean> {
  const realRoot = await fsp.realpath(path.resolve(projectRoot)).catch(() => path.resolve(projectRoot));
  const normRoot = normalizePathForCompare(realRoot);
  const normTarget = normalizePathForCompare(realCandidate);
  const rel = path.relative(normRoot, normTarget);
  if (rel === "" || rel === ".") {
    return true;
  }
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return false;
  }
  const segments = rel.split(path.sep).filter((seg) => seg.length > 0);
  if (segments.length === 0) return true;
  const firstLower = segments[0]!.toLowerCase();
  const secondLower = segments[1]?.toLowerCase();
  if (segments.length === 1 && MANAGED_ROOT_FILES_LOWER.has(firstLower)) return true;
  if (MANAGED_TOP_DIRS_LOWER.has(firstLower)) return true;
  if (firstLower === "assets" && secondLower === "library") return true;
  for (const seg of segments) {
    const segLower = seg.toLowerCase();
    if (seg.startsWith(".") || MANAGED_ANY_SEGMENTS_LOWER.has(segLower)) {
      return true;
    }
  }
  return false;
}

/**
 * 逐段 lstat 检查绝对路径的祖先链与目标自身，拒绝任意中间目录或目标为符号链接（兼容 OS 根级 /tmp /var /etc）。
 * 遇到尚不存在的路径段（ENOENT）立即停止，便于在 mkdir / ensureDir 之前安全预检尚未创建的新路径。
 */
export async function assertAncestorsNonSymlink(targetPath: string, label = "目标路径"): Promise<void> {
  const resolved = path.resolve(targetPath);
  const parsed = path.parse(resolved);
  const segments = resolved.slice(parsed.root.length).split(path.sep).filter(Boolean);
  let cursor = parsed.root;
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    let stat;
    try {
      stat = await fsp.lstat(cursor);
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") {
        break;
      }
      throw new CliUserError(`无法校验${label}安全边界（${code ?? "IO_ERROR"}）：${resolved}`);
    }
    if (stat.isSymbolicLink()) {
      const posixCursor = cursor.replace(/\\/gu, "/");
      if (OS_ROOT_SYMLINK_ALLOWLIST.has(posixCursor)) {
        continue;
      }
      throw new CliUserError(`安全拦截：${label}包含符号链接（${cursor}），已拒绝操作。`);
    }
  }
}
