/**
 * 素材库备份与迁移（B6）。
 *
 * 目标：把一个项目里与素材相关的内容原样搬到另一个目录（换电脑／整目录搬迁），
 * 并在还原后能证明“每个文件的字节与 sha256 与清单一致、素材记录里的引用仍然有效”。
 *
 * 约定（沿用 media-records.ts）：
 * - 备份产物是目录树，不是压缩包；清单文件 备份清单.json 逐文件记录相对路径、字节数、sha256。
 * - 缓存、依赖、临时目录、IDE 私有目录与任何凭证类文件一律不进备份。
 * - 不联网、不调用任何平台、不消耗生成额度。
 */

import { randomUUID } from "node:crypto";
import fs from "fs-extra";
import path from "node:path";

import { CliUserError } from "./cli-errors.js";
import { CONTENT_ROOT_DIRECTORY } from "./constants.js";
import {
  assertExistingNonSymlinkDirectory,
  assertNonSymlinkDirectoryIfExists,
  writeTextAtomic
} from "./fs-utils.js";
import { withProjectFileLock } from "./project-file-lock.js";
import {
  assetLibraryDirectory,
  describeMediaFile,
  mediaRecordsDirectory,
  outputsDirectory,
  parseMediaRecord,
  resolveMediaCandidateFilePath,
  resolveMediaFilePath,
  workRecordsDirectory
} from "./media-records.js";

/** 清单文件名，放在备份目录根部。 */
export const backupManifestFileName = "备份清单.json";

/** 清单格式标识，用来拒绝不认识的文件。 */
export const backupFormatId = "avw-media-backup";

export const backupManifestSchemaVersion = 1;

export const projectConfigFileName = "project.config.yaml";

/** 参与备份的根条目：素材库、产出、内容树、各步骤资料、素材记录、工作记录、项目配置。 */
export const backupRootEntries: readonly string[] = [
  assetLibraryDirectory,
  outputsDirectory,
  CONTENT_ROOT_DIRECTORY,
  "00_前期研究",
  "01_概念策划",
  "02_世界设定",
  "04_关键帧生成",
  "05_视频生成",
  "06_执行计划",
  "06_粗剪顺序表",
  "07_发布物料",
  mediaRecordsDirectory,
  workRecordsDirectory,
  projectConfigFileName
];

/** 硬要求：这些目录名在任何层级都不进备份。 */
export const backupExcludedDirectoryNames: readonly string[] = [
  ".libtv",
  "node_modules",
  "dist",
  ".tmp",
  "tmp",
  "_views",
  ".obsidian",
  ".vscode",
  "coverage",
  ".git"
];

/** 硬要求：凭证／密钥类文件不进备份（按文件名判断）。 */
export const backupCredentialNamePatterns: readonly RegExp[] = [
  /^\.env(?:\.|$)/iu,
  /credential/iu,
  /secret/iu,
  /token/iu,
  /passw(?:or)?d/iu,
  /api[-_.]?key/iu,
  /^id_(?:rsa|dsa|ecdsa|ed25519)/iu,
  /\.(?:pem|key|pfx|p12|jks)$/iu
];

export function isBackupExcludedSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  if (backupExcludedDirectoryNames.includes(lower)) return true;
  return backupCredentialNamePatterns.some((pattern) => pattern.test(segment));
}

/** 相对路径里任何一段命中排除规则，或命中任意层级的 .cranefilm/cache（忽略大小写），整条路径都不进备份。 */
export function isBackupExcludedRelativePath(relativePath: string): boolean {
  const segments = relativePath
    .split(/[\\/]+/u)
    .filter((segment) => segment.length > 0);
  if (segments.some(isBackupExcludedSegment)) {
    return true;
  }
  if (
    segments.some(
      (segment, index) =>
        (segment.toLowerCase() === ".cranefilm" || segment.toLowerCase() === ".avw") &&
        segments[index + 1]?.toLowerCase() === "cache"
    )
  ) {
    return true;
  }
  return false;
}

function compareText(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function compareName(left: { name: string }, right: { name: string }): number {
  return compareText(left.name, right.name);
}

function normalizePathForCompare(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** child 是否就是 parent 或在 parent 之下（Windows 大小写不敏感）。 */
function isInsideDirectory(child: string, parent: string): boolean {
  const relative = path.relative(normalizePathForCompare(parent), normalizePathForCompare(child));
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

async function resolveRealForOverlapCheck(targetPath: string): Promise<string> {
  let cursor = path.resolve(targetPath);
  const trailing: string[] = [];
  while (true) {
    try {
      const realAncestor = await fs.realpath(cursor);
      return trailing.length > 0 ? path.join(realAncestor, ...trailing.reverse()) : realAncestor;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw err;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return path.resolve(targetPath);
      }
      trailing.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

const BACKUP_DRIVE_PREFIX_RE = /^[A-Za-z]:/u;
const BACKUP_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u;
const BACKUP_WINDOWS_FORBIDDEN_CHAR_RE = /[<>:"|?*]/u;
const BACKUP_WINDOWS_RESERVED_NAMES = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "COM0",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "LPT0",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9"
]);

const backupDirectoryRoots: readonly string[] = backupRootEntries.filter(
  (entry) => entry !== projectConfigFileName
);

/** 严格校验备份清单中的相对路径，拒绝首尾空白、`..`、`.`、绝对路径、盘符、UNC、控制字符、Windows 禁用字符/尾点尾空格及保留设备名（防 Zip-Slip）。 */
export function sanitizeBackupRelativePath(rawRelativePath: string): string | null {
  if (rawRelativePath.length === 0 || rawRelativePath.trim() !== rawRelativePath) return null;
  if (BACKUP_CONTROL_CHAR_RE.test(rawRelativePath)) return null;
  if (
    path.isAbsolute(rawRelativePath) ||
    BACKUP_DRIVE_PREFIX_RE.test(rawRelativePath) ||
    rawRelativePath.startsWith("/") ||
    rawRelativePath.startsWith("\\")
  ) {
    return null;
  }
  const normalized = rawRelativePath.replace(/\\/gu, "/");
  const segments = normalized.split("/");
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment === "." ||
      segment === ".." ||
      BACKUP_WINDOWS_FORBIDDEN_CHAR_RE.test(segment) ||
      segment.endsWith(".") ||
      segment.endsWith(" ")
    ) {
      return null;
    }
    const baseName = segment.split(".")[0]!.trimEnd().toUpperCase();
    if (BACKUP_WINDOWS_RESERVED_NAMES.has(baseName)) {
      return null;
    }
  }
  return segments.join("/");
}

/**
 * 校验备份条目相对路径是否落在允许的白名单根路径内，且不命中任何排除目录或凭证文件名规则。
 * - 单文件根 `project.config.yaml` 仅允许精确匹配；
 * - 目录根（含双段 `assets/library`）严格要求以 `<root>/` 为前缀；
 * - 显式拒绝 `备份清单.json` 及 `isBackupExcludedRelativePath` 命中路径。
 */
export function isAllowedBackupEntryRelativePath(rawRelativePath: string): boolean {
  const safeRel = sanitizeBackupRelativePath(rawRelativePath);
  if (!safeRel) return false;
  if (safeRel === backupManifestFileName || safeRel.toLowerCase() === backupManifestFileName.toLowerCase()) {
    return false;
  }
  if (isBackupExcludedRelativePath(safeRel)) {
    return false;
  }
  if (safeRel === projectConfigFileName) {
    return true;
  }
  return backupDirectoryRoots.some((root) => safeRel.startsWith(`${root}/`));
}

/** 将受校验的相对路径解析到 rootDir 内，并沿现有路径段拒绝任何符号链接/联接点逃逸。 */
async function resolveSafeBackupFilePath(rootDir: string, rawRelativePath: string): Promise<string | null> {
  const safeRel = sanitizeBackupRelativePath(rawRelativePath);
  if (!safeRel) return null;
  const resolvedRoot = path.resolve(rootDir);
  const segments = safeRel.split("/");
  const resolvedTarget = path.resolve(resolvedRoot, ...segments);
  if (normalizePathForCompare(resolvedTarget) === normalizePathForCompare(resolvedRoot) || !isInsideDirectory(resolvedTarget, resolvedRoot)) {
    return null;
  }
  if (await fs.pathExists(resolvedRoot)) {
    const rootStat = await fs.lstat(resolvedRoot).catch(() => null);
    if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return null;
    }
    const realRoot = await fs.realpath(resolvedRoot).catch(() => null);
    if (!realRoot) return null;
    let cursor = resolvedRoot;
    let deepestExisting = resolvedRoot;
    for (let i = 0; i < segments.length; i += 1) {
      cursor = path.join(cursor, segments[i]!);
      const stat = await fs.lstat(cursor).catch((err: unknown) => {
        if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
        throw err;
      });
      if (stat === null) break;
      if (stat.isSymbolicLink()) return null;
      if (i < segments.length - 1) {
        if (!stat.isDirectory()) return null;
        deepestExisting = cursor;
      } else if (!stat.isFile()) {
        return null;
      }
    }
    const realDeepest = await fs.realpath(deepestExisting).catch(() => null);
    if (!realDeepest || !isInsideDirectory(realDeepest, realRoot)) {
      return null;
    }
  }
  return resolvedTarget;
}

/** 仅允许备份清单白名单条目（且不命中排除规则）解析到 rootDir 内并拒绝符号链接逃逸。 */
async function resolveSafeBackupEntryPath(rootDir: string, rawRelativePath: string): Promise<string | null> {
  const safeRel = sanitizeBackupRelativePath(rawRelativePath);
  if (!safeRel || !isAllowedBackupEntryRelativePath(safeRel)) {
    return null;
  }
  return resolveSafeBackupFilePath(rootDir, safeRel);
}

export interface BackupScanEntry {
  /** 相对项目根目录的路径，统一用 / 分隔。 */
  relativePath: string;
  bytes: number;
  sha256: string;
}

export interface BackupScanResult {
  entries: BackupScanEntry[];
  /** 被排除规则挡下的相对路径（目录以 / 结尾）。 */
  excluded: string[];
  /** 应该备份但源项目里不存在的根条目。 */
  missingRoots: string[];
  /** 符号链接、设备文件等不参与备份的条目。 */
  skipped: string[];
}

/**
 * 扫描项目里需要备份的文件，逐个算出字节数与 sha256。
 * 空项目（一个根条目都没有）返回空清单，不报错。
 */
export async function scanBackupEntries(
  projectRoot: string,
  options: { roots?: readonly string[] } = {}
): Promise<BackupScanResult> {
  const roots = options.roots ?? backupRootEntries;
  const entries: BackupScanEntry[] = [];
  const excluded: string[] = [];
  const missingRoots: string[] = [];
  const skipped: string[] = [];

  async function walkDirectory(absoluteDirectory: string, relativeDirectory: string): Promise<void> {
    const children = await fs.readdir(absoluteDirectory, { withFileTypes: true });
    children.sort(compareName);
    for (const child of children) {
      const relativePath = relativeDirectory + "/" + child.name;
      if (isBackupExcludedRelativePath(relativePath)) {
        excluded.push(child.isDirectory() ? relativePath + "/" : relativePath);
        continue;
      }
      const absolutePath = path.join(absoluteDirectory, child.name);
      if (child.isDirectory()) {
        await walkDirectory(absolutePath, relativePath);
        continue;
      }
      if (!child.isFile()) {
        skipped.push(relativePath);
        continue;
      }
      const described = await describeMediaFile(absolutePath);
      if (!described) {
        skipped.push(relativePath);
        continue;
      }
      entries.push({ relativePath, bytes: described.bytes, sha256: described.sha256 });
    }
  }

  const realProjectRoot = await fs.realpath(projectRoot).catch(() => null);
  for (const root of roots) {
    const absoluteRoot = path.join(projectRoot, root);
    const stat = await fs.lstat(absoluteRoot).catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
      throw err;
    });
    if (!stat) {
      missingRoots.push(root);
      continue;
    }
    if (stat.isSymbolicLink()) {
      skipped.push(root);
      continue;
    }
    if (realProjectRoot) {
      const realRoot = await fs.realpath(absoluteRoot).catch(() => null);
      if (!realRoot || !isInsideDirectory(realRoot, realProjectRoot)) {
        skipped.push(root);
        continue;
      }
    }
    if (stat.isDirectory()) {
      await walkDirectory(absoluteRoot, root);
      continue;
    }
    if (!stat.isFile()) {
      skipped.push(root);
      continue;
    }
    const described = await describeMediaFile(absoluteRoot);
    if (described) {
      entries.push({ relativePath: root, bytes: described.bytes, sha256: described.sha256 });
    } else {
      skipped.push(root);
    }
  }

  entries.sort((left, right) => compareText(left.relativePath, right.relativePath));
  excluded.sort(compareText);
  skipped.sort(compareText);
  return { entries, excluded, missingRoots, skipped };
}

export interface MediaBackupManifest {
  format: string;
  schemaVersion: number;
  createdAt: string;
  /** 备份时的项目绝对目录，还原时用来改写记录里的绝对路径。 */
  sourceProjectRoot: string;
  entries: BackupScanEntry[];
  excluded: string[];
  totalBytes: number;
}

export function renderBackupManifest(manifest: MediaBackupManifest): string {
  const payload = {
    备份格式: manifest.format,
    清单版本: manifest.schemaVersion,
    生成时间: manifest.createdAt,
    源项目目录: manifest.sourceProjectRoot,
    文件数: manifest.entries.length,
    总字节: manifest.totalBytes,
    说明: "相对路径以项目根目录为基准、统一用 / 分隔；sha256 用于还原后逐文件校验。",
    文件: manifest.entries.map((entry) => ({
      相对路径: entry.relativePath,
      字节: entry.bytes,
      sha256: entry.sha256
    })),
    已排除: manifest.excluded
  };
  return JSON.stringify(payload, null, 2) + "\n";
}

function manifestText(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key];
  if (typeof value === "string" && value.trim()) return value.trim();
  return undefined;
}

function manifestNumber(source: Record<string, unknown>, key: string): number | undefined {
  const value = source[key];
  if (typeof value === "number") {
    return Number.isSafeInteger(value) ? value : undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^\d+$/u.test(trimmed)) return undefined;
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(parsed) ? parsed : undefined;
  }
  return undefined;
}

export function parseBackupManifest(text: string): MediaBackupManifest | undefined {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const record = data as Record<string, unknown>;
  if (manifestText(record, "备份格式") !== backupFormatId) return undefined;

  let schemaVersion = backupManifestSchemaVersion;
  if ("清单版本" in record && record["清单版本"] !== undefined) {
    const parsedVersion = manifestNumber(record, "清单版本");
    if (parsedVersion !== backupManifestSchemaVersion) return undefined;
    schemaVersion = parsedVersion;
  }

  if (!Array.isArray(record["文件"])) return undefined;
  const rawFiles = record["文件"];
  const entries: BackupScanEntry[] = [];
  const seenPaths = new Set<string>();
  for (const item of rawFiles) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
    const file = item as Record<string, unknown>;
    // 保留原始相对路径字符串，避免先 trim 掩盖尾空格等非法路径段
    const rawRelativePath = typeof file["相对路径"] === "string" ? file["相对路径"] : undefined;
    const bytes = manifestNumber(file, "字节");
    const sha256 = manifestText(file, "sha256");
    if (!rawRelativePath || bytes === undefined || bytes < 0 || !Number.isInteger(bytes) || !sha256) {
      return undefined;
    }
    const safeRelativePath = sanitizeBackupRelativePath(rawRelativePath);
    if (!safeRelativePath || !isAllowedBackupEntryRelativePath(safeRelativePath)) {
      // 任何非法相对路径、白名单外路径或排除目录/凭证条目直接判定整份备份清单无效，防止静默跳过或越权写入
      return undefined;
    }
    // 全平台统一按小写去重，确保备份在 Windows / macOS / Linux 跨端还原时不会出现大小写碰撞
    const dedupKey = safeRelativePath.toLowerCase();
    if (seenPaths.has(dedupKey)) {
      return undefined;
    }
    seenPaths.add(dedupKey);
    entries.push({ relativePath: safeRelativePath, bytes, sha256 });
  }

  const rawExcluded = Array.isArray(record["已排除"]) ? record["已排除"] : [];
  const excluded: string[] = [];
  for (const item of rawExcluded) {
    if (typeof item === "string" && item.trim()) excluded.push(item.trim());
  }

  const computedTotalBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  let totalBytes = computedTotalBytes;
  if ("总字节" in record && record["总字节"] !== undefined) {
    const parsedTotal = manifestNumber(record, "总字节");
    if (parsedTotal === undefined || parsedTotal !== computedTotalBytes) {
      return undefined;
    }
    totalBytes = parsedTotal;
  }

  return {
    format: backupFormatId,
    schemaVersion,
    createdAt: manifestText(record, "生成时间") ?? "",
    sourceProjectRoot: manifestText(record, "源项目目录") ?? "",
    entries,
    excluded,
    totalBytes
  };
}

export async function readBackupManifest(backupRoot: string): Promise<MediaBackupManifest | undefined> {
  const manifestPath = path.join(backupRoot, backupManifestFileName);
  const stat = await fs.lstat(manifestPath).catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw err;
  });
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return undefined;
  return parseBackupManifest(await fs.readFile(manifestPath, "utf8"));
}

export interface CreateMediaBackupOptions {
  roots?: readonly string[];
  /** 便于测试固定生成时间。 */
  now?: Date;
  /** 默认 false：目标备份目录非空时拒绝写入，避免混入旧文件。 */
  allowNonEmpty?: boolean;
}

export interface CreateMediaBackupResult {
  backupRoot: string;
  manifestPath: string;
  manifest: MediaBackupManifest;
  missingRoots: string[];
  excluded: string[];
  skipped: string[];
}

async function copyFileVerifiedAtomic(
  source: string,
  destination: string,
  expected: { relativePath: string; bytes: number; sha256: string }
): Promise<void> {
  await fs.ensureDir(path.dirname(destination));
  const tempDestination = path.join(
    path.dirname(destination),
    `.${path.basename(destination)}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`
  );
  try {
    await fs.copyFile(source, tempDestination);
    const verifiedCopy = await describeMediaFile(tempDestination);
    if (!verifiedCopy || verifiedCopy.bytes !== expected.bytes || verifiedCopy.sha256 !== expected.sha256) {
      throw new Error(`备份文件指纹校验失败（源内容在复制期间发生变化或写入不完整）：${expected.relativePath}`);
    }
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await fs.rename(tempDestination, destination);
        break;
      } catch (renameErr: unknown) {
        const code = (renameErr as NodeJS.ErrnoException | undefined)?.code;
        if ((code === "EPERM" || code === "EBUSY" || code === "EACCES") && attempt < 4) {
          await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
          continue;
        }
        throw renameErr;
      }
    }
  } catch (error) {
    await fs.unlink(tempDestination).catch(() => undefined);
    throw error;
  }
}

/**
 * 把一个项目的素材相关内容复制到 backupRoot，并写清单。
 * 备份目录不能放在项目里，也不能包含项目，避免自己复制自己。
 */
export async function createMediaBackup(
  projectRoot: string,
  backupRoot: string,
  options: CreateMediaBackupOptions = {}
): Promise<CreateMediaBackupResult> {
  const sourceRoot = path.resolve(projectRoot);
  const targetRoot = path.resolve(backupRoot);
  if (!(await fs.pathExists(sourceRoot))) {
    throw new Error("源项目目录不存在：" + sourceRoot);
  }
  const realSourceRoot = await resolveRealForOverlapCheck(sourceRoot);
  const realTargetRoot = await resolveRealForOverlapCheck(targetRoot);
  if (
    isInsideDirectory(targetRoot, sourceRoot) ||
    isInsideDirectory(sourceRoot, targetRoot) ||
    isInsideDirectory(realTargetRoot, realSourceRoot) ||
    isInsideDirectory(realSourceRoot, realTargetRoot)
  ) {
    throw new Error("备份目录不能放在源项目目录里，也不能包含源项目目录：" + targetRoot);
  }
  await assertExistingNonSymlinkDirectory(sourceRoot, "源项目目录");
  await assertNonSymlinkDirectoryIfExists(targetRoot, "备份目标目录");

  if (await fs.pathExists(targetRoot)) {
    // 优先检测目标目录内是否存在符号链接清单（保留 D13a-08 符号链接报错优先序），再拦截非空目录。
    const precheckManifestPath = await resolveSafeBackupFilePath(targetRoot, backupManifestFileName);
    if (!precheckManifestPath) {
      throw new Error(`拒绝写入越界或符号链接备份清单：${backupManifestFileName}`);
    }
    const existingEntries = await fs.readdir(targetRoot);
    if (existingEntries.length > 0 && options.allowNonEmpty !== true) {
      throw new CliUserError(
        "备份目标目录非空，为避免混入旧文件已拒绝写入（请指定空目录或传入 --allow-non-empty）：" + targetRoot,
        undefined,
        "backup-target-not-empty"
      );
    }
  }

  return withProjectFileLock(sourceRoot, "project-write", async () => {
    const scan = await scanBackupEntries(sourceRoot, { roots: options.roots });
    const manifest: MediaBackupManifest = {
      format: backupFormatId,
      schemaVersion: backupManifestSchemaVersion,
      createdAt: (options.now ?? new Date()).toISOString(),
      sourceProjectRoot: sourceRoot,
      entries: scan.entries,
      excluded: scan.excluded,
      totalBytes: scan.entries.reduce((sum, entry) => sum + entry.bytes, 0)
    };

    for (const entry of scan.entries) {
      const source = await resolveSafeBackupFilePath(sourceRoot, entry.relativePath);
      if (!source) {
        throw new Error(`拒绝备份越界或符号链接条目：${entry.relativePath}`);
      }
      const destination = await resolveSafeBackupFilePath(targetRoot, entry.relativePath);
      if (!destination) {
        throw new Error(`拒绝写入越界或符号链接备份目标：${entry.relativePath}`);
      }
      await copyFileVerifiedAtomic(source, destination, entry);
    }

    await fs.ensureDir(targetRoot);
    const manifestPath = await resolveSafeBackupFilePath(targetRoot, backupManifestFileName);
    if (!manifestPath) {
      throw new Error(`拒绝写入越界或符号链接备份清单：${backupManifestFileName}`);
    }
    await writeTextAtomic(manifestPath, renderBackupManifest(manifest));

    return {
      backupRoot: targetRoot,
      manifestPath,
      manifest,
      missingRoots: scan.missingRoots,
      excluded: scan.excluded,
      skipped: scan.skipped
    };
  });
}

async function collectRelativeFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  async function walk(absoluteDirectory: string, relativeDirectory: string): Promise<void> {
    const children = await fs.readdir(absoluteDirectory, { withFileTypes: true });
    children.sort(compareName);
    for (const child of children) {
      const relativePath = relativeDirectory ? relativeDirectory + "/" + child.name : child.name;
      const absolutePath = path.join(absoluteDirectory, child.name);
      if (child.isDirectory()) {
        await walk(absolutePath, relativePath);
        continue;
      }
      if (child.isFile()) files.push(relativePath);
    }
  }
  if (await fs.pathExists(root)) await walk(root, "");
  return files;
}

export type BackupIssueKind = "missing-manifest" | "unsafe-path" | "missing" | "size-mismatch" | "hash-mismatch";

export interface BackupVerificationIssue {
  kind: BackupIssueKind;
  relativePath: string;
  message: string;
}

export interface BackupVerificationReport {
  backupRoot: string;
  manifestPath: string;
  manifest?: MediaBackupManifest;
  checked: number;
  issues: BackupVerificationIssue[];
  /** 清单里没有、但备份目录里多出来的文件。 */
  extraFiles: string[];
  lines: string[];
  ok: boolean;
}

/** 逐文件核对备份目录与清单：缺文件、字节数不符、哈希不符都单独列一条。 */
export async function verifyBackup(backupRoot: string): Promise<BackupVerificationReport> {
  const root = path.resolve(backupRoot);
  const manifestPath = path.join(root, backupManifestFileName);
  const issues: BackupVerificationIssue[] = [];
  const lines: string[] = [];

  const manifest = await readBackupManifest(root);
  if (!manifest) {
    issues.push({
      kind: "missing-manifest",
      relativePath: backupManifestFileName,
      message: "备份目录里没有可用的清单文件 " + backupManifestFileName + "，无法校验"
    });
    lines.push("备份清单：" + manifestPath + "（不存在或无法解析）");
    lines.push("结论：校验不通过，缺少清单文件");
    return {
      backupRoot: root,
      manifestPath,
      checked: 0,
      issues,
      extraFiles: [],
      lines,
      ok: false
    };
  }

  lines.push("备份清单：" + manifestPath);
  lines.push("清单记录：" + manifest.entries.length + " 个文件，共 " + manifest.totalBytes + " 字节");

  let checked = 0;
  for (const entry of manifest.entries) {
    checked += 1;
    const absolutePath = await resolveSafeBackupEntryPath(root, entry.relativePath);
    if (!absolutePath) {
      issues.push({
        kind: "unsafe-path",
        relativePath: entry.relativePath,
        message: "非法路径、不在允许范围或符号链接：" + entry.relativePath + "（已拒绝越界读取）"
      });
      continue;
    }
    const described = await describeMediaFile(absolutePath);
    if (!described) {
      issues.push({
        kind: "missing",
        relativePath: entry.relativePath,
        message: "缺文件：" + entry.relativePath + "（清单有记录，备份里找不到）"
      });
      continue;
    }
    if (described.bytes !== entry.bytes) {
      issues.push({
        kind: "size-mismatch",
        relativePath: entry.relativePath,
        message:
          "字节数不符：" + entry.relativePath + "（清单 " + entry.bytes + "，实际 " + described.bytes + "）"
      });
      continue;
    }
    if (described.sha256 !== entry.sha256) {
      issues.push({
        kind: "hash-mismatch",
        relativePath: entry.relativePath,
        message:
          "哈希不符：" +
          entry.relativePath +
          "（清单 " +
          entry.sha256 +
          "，实际 " +
          described.sha256 +
          "）"
      });
    }
  }

  const manifestKey = (rel: string): string =>
    process.platform === "win32" || process.platform === "darwin" ? rel.toLowerCase() : rel;
  const manifestPaths = new Set(manifest.entries.map((entry) => manifestKey(entry.relativePath)));
  const manifestFileKey = manifestKey(backupManifestFileName);
  const extraFiles = (await collectRelativeFiles(root)).filter(
    (relativePath) => manifestKey(relativePath) !== manifestFileKey && !manifestPaths.has(manifestKey(relativePath))
  );

  for (const issue of issues) {
    lines.push("[" + backupIssueKindLabels[issue.kind] + "] " + issue.message);
  }
  if (extraFiles.length > 0) {
    lines.push("提示：备份目录里有 " + extraFiles.length + " 个清单未记录的文件（不影响还原）");
    for (const relativePath of extraFiles) lines.push("  [额外文件] " + relativePath);
  }
  lines.push(
    issues.length === 0
      ? "结论：校验通过，" + checked + " 个文件与清单一致"
      : "结论：发现 " + issues.length + " 处问题，未通过校验"
  );

  return {
    backupRoot: root,
    manifestPath,
    manifest,
    checked,
    issues,
    extraFiles,
    lines,
    ok: issues.length === 0
  };
}

export const backupIssueKindLabels: Record<BackupIssueKind, string> = {
  "missing-manifest": "缺少清单",
  "unsafe-path": "非法路径",
  missing: "缺文件",
  "size-mismatch": "字节数不符",
  "hash-mismatch": "哈希不符"
};

export interface RestoreMediaBackupOptions {
  /** 默认 false：目标目录已有同名文件时跳过并逐条报告，不覆盖。 */
  allowOverwrite?: boolean;
  /** 默认 true：还原后把记录里指向旧位置的绝对路径改写成新位置。 */
  rewriteReferences?: boolean;
}

export interface RestoreReport {
  backupRoot: string;
  targetRoot: string;
  verification: BackupVerificationReport;
  /** 校验不通过时为 true，此时一个文件都不会写。 */
  aborted: boolean;
  restored: string[];
  skippedExisting: string[];
  rewrittenReferences: { relativePath: string; replacements: number }[];
  lines: string[];
  ok: boolean;
}

/**
 * 还原到另一个目录（模拟换电脑）。
 * 先校验再写：校验不通过直接中止，不做半截还原。
 */
export async function restoreMediaBackup(
  backupRoot: string,
  targetRoot: string,
  options: RestoreMediaBackupOptions = {}
): Promise<RestoreReport> {
  const sourceRoot = path.resolve(backupRoot);
  const destinationRoot = path.resolve(targetRoot);
  const allowOverwrite = options.allowOverwrite === true;
  const rewriteReferences = options.rewriteReferences !== false;

  const realSourceRoot = await resolveRealForOverlapCheck(sourceRoot);
  const realDestinationRoot = await resolveRealForOverlapCheck(destinationRoot);
  if (
    isInsideDirectory(destinationRoot, sourceRoot) ||
    isInsideDirectory(sourceRoot, destinationRoot) ||
    isInsideDirectory(realDestinationRoot, realSourceRoot) ||
    isInsideDirectory(realSourceRoot, realDestinationRoot)
  ) {
    throw new Error("还原目标目录不能与备份目录相同或互相包含：" + destinationRoot);
  }
  await assertNonSymlinkDirectoryIfExists(destinationRoot, "还原目标目录");

  const verification = await verifyBackup(sourceRoot);
  const lines: string[] = [];
  lines.push("备份目录：" + sourceRoot);
  lines.push("还原到：" + destinationRoot);

  if (!verification.ok) {
    lines.push("还原前校验未通过，已中止，目标目录没有写入任何文件：");
    for (const issue of verification.issues) {
      lines.push("  [" + backupIssueKindLabels[issue.kind] + "] " + issue.message);
    }
    return {
      backupRoot: sourceRoot,
      targetRoot: destinationRoot,
      verification,
      aborted: true,
      restored: [],
      skippedExisting: [],
      rewrittenReferences: [],
      lines,
      ok: false
    };
  }

  const manifest = verification.manifest as MediaBackupManifest;
  await fs.ensureDir(destinationRoot);
  await assertExistingNonSymlinkDirectory(destinationRoot, "还原目标目录");

  return withProjectFileLock(destinationRoot, "project-write", async () => {
    const restored: string[] = [];
    const skippedExisting: string[] = [];

    for (const entry of manifest.entries) {
      const source = await resolveSafeBackupEntryPath(sourceRoot, entry.relativePath);
      const destination = await resolveSafeBackupEntryPath(destinationRoot, entry.relativePath);
      if (!source || !destination) {
        throw new Error(`拒绝还原非法路径、非白名单条目或符号链接条目：${entry.relativePath}`);
      }
      if (await fs.pathExists(destination)) {
        if (!allowOverwrite) {
          skippedExisting.push(entry.relativePath);
          continue;
        }
      }
      await fs.ensureDir(path.dirname(destination));
      const tempDestination = path.join(
        path.dirname(destination),
        `.${path.basename(destination)}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`
      );
      try {
        await fs.copyFile(source, tempDestination);
        const verifiedCopy = await describeMediaFile(tempDestination);
        if (!verifiedCopy || verifiedCopy.bytes !== entry.bytes || verifiedCopy.sha256 !== entry.sha256) {
          throw new Error(`还原文件指纹校验失败：${entry.relativePath}`);
        }
        for (let attempt = 0; attempt < 5; attempt += 1) {
          try {
            await fs.rename(tempDestination, destination);
            break;
          } catch (renameErr: unknown) {
            const code = (renameErr as NodeJS.ErrnoException | undefined)?.code;
            if ((code === "EPERM" || code === "EBUSY" || code === "EACCES") && attempt < 4) {
              await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
              continue;
            }
            throw renameErr;
          }
        }
      } catch (error) {
        await fs.unlink(tempDestination).catch(() => undefined);
        throw error;
      }
      restored.push(entry.relativePath);
    }

    const rewrittenReferences = rewriteReferences
      ? (
          await rewriteRestoredReferences(destinationRoot, [manifest.sourceProjectRoot], destinationRoot, {
            ...(skippedExisting.length > 0 || !allowOverwrite ? { onlyRelativePaths: restored } : {})
          })
        ).changed
      : [];

    lines.push("还原文件：" + restored.length + " 个");
    if (skippedExisting.length > 0) {
      lines.push(
        "已存在未覆盖：" + skippedExisting.length + " 个（默认不覆盖已有文件，需要覆盖请显式允许）"
      );
      for (const relativePath of skippedExisting) lines.push("  [已存在] " + relativePath);
    }
    if (rewrittenReferences.length > 0) {
      lines.push("改写引用：" + rewrittenReferences.length + " 份记录");
      for (const item of rewrittenReferences) {
        lines.push("  [已改写] " + item.relativePath + "（" + item.replacements + " 处）");
      }
    }
    lines.push(
      skippedExisting.length === 0
        ? "结论：还原完成，全部文件已写入"
        : "结论：还原完成，" + skippedExisting.length + " 个已存在文件保持原样"
    );

    return {
      backupRoot: sourceRoot,
      targetRoot: destinationRoot,
      verification,
      aborted: false,
      restored,
      skippedExisting,
      rewrittenReferences,
      lines,
      ok: true
    };
  });
}

export interface ReferenceRewriteResult {
  scannedFiles: number;
  changed: { relativePath: string; replacements: number }[];
  lines: string[];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function replacePathVariant(
  content: string,
  from: string,
  to: string,
  caseInsensitive: boolean
): { text: string; count: number } {
  if (!from || from === to) return { text: content, count: 0 };
  const flags = caseInsensitive ? "giu" : "gu";
  // 只替换路径前缀本体，不误伤 `/tmp/proj-2` 这类更长同名目录。
  const pattern = new RegExp(
    `${escapeRegExp(from)}(?=$|[\\\\/"'\\s.,;:)<\\]}>、，。；：）】」』\\u0060])`,
    flags
  );
  let count = 0;
  const text = content.replace(pattern, () => {
    count += 1;
    return to;
  });
  return { text, count };
}

const referenceRewriteDirectories: readonly string[] = [
  mediaRecordsDirectory,
  workRecordsDirectory,
  CONTENT_ROOT_DIRECTORY,
  "00_前期研究",
  "01_概念策划",
  "02_世界设定",
  "04_关键帧生成",
  "05_视频生成",
  "06_执行计划",
  "06_粗剪顺序表",
  "07_发布物料"
];

const referenceRewriteExtensions = new Set([".md", ".json", ".jsonl", ".yaml"]);

const UNSAFE_POSIX_REWRITE_ROOTS = new Set(["/", "/tmp", "/var", "/etc", "/usr", "/home", "/Users"]);

/** 仅允许真实绝对目录路径参与批量引用改写，防止清单里的相对词（如 outputs、shot）污染全文。 */
export function isSafeAbsoluteRewriteRoot(value: string): boolean {
  const trimmed = value.trim().replace(/[\\/]+$/u, "");
  if (trimmed.length <= 3 || BACKUP_CONTROL_CHAR_RE.test(trimmed)) return false;
  if (/^[A-Za-z]:[\\/][^\\/\s]+/u.test(trimmed)) {
    return true;
  }
  if (/^\\\\[^\\/\s]+[\\/][^\\/\s]+/u.test(trimmed)) {
    return true;
  }
  if (/^\/[^/\s]+(?:\/.*)?$/u.test(trimmed) && !UNSAFE_POSIX_REWRITE_ROOTS.has(trimmed)) {
    return true;
  }
  return false;
}

/**
 * 把项目文档与记录里指向旧位置的绝对路径改写成新位置。
 * 支持 Windows 盘符大小写不敏感、正反斜杠、JSON 转义斜杠及 macOS/Linux `/Users/` `/home/` 路径。
 */
export async function rewriteRestoredReferences(
  projectRoot: string,
  fromRoots: readonly string[],
  toRoot: string = projectRoot,
  options: { onlyRelativePaths?: readonly string[] } = {}
): Promise<ReferenceRewriteResult> {
  const variants: Array<{ from: string; to: string; caseInsensitive: boolean }> = [];
  const seenFrom = new Set<string>();
  const nativeTo = path.normalize(toRoot).replace(/[\\/]+$/u, "");
  const forwardTo = nativeTo.replace(/\\/gu, "/");
  const jsonEscapedTo = nativeTo.replace(/\\/gu, "\\\\");

  const pushVariant = (from: string, to: string, caseInsensitive: boolean): void => {
    const normalizedKey = `${caseInsensitive ? from.toLowerCase() : from}::${to}`;
    if (!from || from.length <= 3 || from === to || seenFrom.has(normalizedKey)) return;
    seenFrom.add(normalizedKey);
    variants.push({ from, to, caseInsensitive });
  };

  for (const fromRoot of fromRoots) {
    if (!fromRoot || !isSafeAbsoluteRewriteRoot(fromRoot)) continue;
    const trimmed = fromRoot.trim().replace(/[\\/]+$/u, "");
    const nativeFrom = path.normalize(trimmed);
    const forwardFrom = trimmed.replace(/\\/gu, "/");
    const backFrom = trimmed.replace(/\//gu, "\\");
    const jsonEscapedFrom = backFrom.replace(/\\/gu, "\\\\");
    const windowsDrive = /^[A-Za-z]:/u.test(trimmed);
    pushVariant(jsonEscapedFrom, jsonEscapedTo, windowsDrive);
    pushVariant(backFrom, nativeTo, windowsDrive);
    pushVariant(nativeFrom, nativeTo, windowsDrive);
    pushVariant(forwardFrom, forwardTo, windowsDrive);
  }
  if (variants.length === 0) {
    return { scannedFiles: 0, changed: [], lines: [] };
  }

  const caseInsensitiveFs = process.platform === "win32" || process.platform === "darwin";
  const normalizeRelKey = (rel: string): string => {
    const posix = rel.replace(/\\/gu, "/");
    return caseInsensitiveFs ? posix.toLowerCase() : posix;
  };
  const allowedPaths = options.onlyRelativePaths
    ? new Set(options.onlyRelativePaths.map(normalizeRelKey))
    : null;
  const scanned: string[] = [];
  const rootConfig = await resolveSafeBackupFilePath(projectRoot, projectConfigFileName);
  if (rootConfig && (await fs.pathExists(rootConfig))) {
    const configKey = normalizeRelKey(projectConfigFileName);
    if (!allowedPaths || allowedPaths.has(configKey)) {
      scanned.push(projectConfigFileName);
    }
  }
  for (const directory of referenceRewriteDirectories) {
    const absoluteDirectory = path.join(projectRoot, directory);
    const dirStat = await fs.lstat(absoluteDirectory).catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
      throw err;
    });
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
    for (const relativePath of await collectRelativeFiles(absoluteDirectory)) {
      const ext = path.extname(relativePath).toLowerCase();
      if (!referenceRewriteExtensions.has(ext)) continue;
      const fullRelPath = directory + "/" + relativePath;
      const relKey = normalizeRelKey(fullRelPath);
      if (allowedPaths && !allowedPaths.has(relKey)) continue;
      scanned.push(fullRelPath);
    }
  }

  const changed: { relativePath: string; replacements: number }[] = [];
  for (const relativePath of scanned) {
    const absolutePath = await resolveSafeBackupFilePath(projectRoot, relativePath);
    if (!absolutePath) continue;
    const fileStat = await fs.lstat(absolutePath).catch(() => null);
    if (!fileStat || fileStat.isSymbolicLink() || !fileStat.isFile()) continue;
    const original = await fs.readFile(absolutePath, "utf8");
    let text = original;
    let replacements = 0;
    for (const variant of variants) {
      const result = replacePathVariant(text, variant.from, variant.to, variant.caseInsensitive);
      text = result.text;
      replacements += result.count;
    }
    if (replacements > 0 && text !== original) {
      await writeTextAtomic(absolutePath, text);
      changed.push({ relativePath, replacements });
    }
  }

  const lines: string[] = [];
  lines.push("扫描记录文件：" + scanned.length + " 份，改写 " + changed.length + " 份");
  for (const item of changed) {
    lines.push("  [已改写] " + item.relativePath + "（" + item.replacements + " 处）");
  }
  return { scannedFiles: scanned.length, changed, lines };
}

const windowsAbsolutePathPattern = /(?<![A-Za-z])[A-Za-z]:[\\/][^\s"'\u0060|<>]+/gu;
const posixAbsolutePathPattern =
  /(?<![A-Za-z0-9_./-])(?<![A-Za-z]:)\/(?:Users|home|tmp|var|private|opt|mnt|Volumes|srv|media|data)\/[^\s"'\u0060|<>]+/gu;

function stripTrailingPunctuation(value: string): string {
  return value.replace(/[.,;:)\]}>、，。；：）】」』]+$/u, "");
}

/** 从一段文本里取出所有 Windows 与 macOS/Linux 常见绝对路径（去重）。 */
export function collectAbsolutePaths(content: string): string[] {
  const found = new Set<string>();
  for (const pattern of [windowsAbsolutePathPattern, posixAbsolutePathPattern]) {
    for (const match of content.matchAll(pattern)) {
      const cleaned = stripTrailingPunctuation(match[0]);
      if (cleaned.length > 3) found.add(cleaned);
    }
  }
  return [...found].sort(compareText);
}

export interface ProjectReferenceIssue {
  /** 出问题的记录文件相对路径。 */
  recordPath: string;
  /** 记录里写的引用目标。 */
  target: string;
  kind: "missing" | "outside";
  message: string;
}

export interface ProjectReferenceInspection {
  projectRoot: string;
  recordsScanned: number;
  referencesChecked: number;
  okCount: number;
  issues: ProjectReferenceIssue[];
  lines: string[];
  valid: boolean;
}

/**
 * 检查项目里素材记录的引用是否还成立（整目录搬走后用）。
 * 相对路径按当前项目根解析；绝对路径若指向项目外，直接判为断链。
 */
export async function inspectProjectReferences(projectRoot: string): Promise<ProjectReferenceInspection> {
  const root = path.resolve(projectRoot);
  const issues: ProjectReferenceIssue[] = [];
  const lines: string[] = [];
  lines.push("素材引用检查：" + root);

  const recordsRoot = path.join(root, mediaRecordsDirectory);
  if (!(await fs.pathExists(recordsRoot))) {
    lines.push("项目里没有 " + mediaRecordsDirectory + "/ 目录，没有可检查的引用。");
    return {
      projectRoot: root,
      recordsScanned: 0,
      referencesChecked: 0,
      okCount: 0,
      issues,
      lines,
      valid: true
    };
  }

  let recordsScanned = 0;
  let referencesChecked = 0;
  let okCount = 0;

  const recordFiles = (await collectRelativeFiles(recordsRoot)).filter((relativePath) =>
    relativePath.toLowerCase().endsWith(".md")
  );

  for (const relativePath of recordFiles) {
    const recordPath = mediaRecordsDirectory + "/" + relativePath;
    const absolutePath = path.join(recordsRoot, relativePath);
    const content = await fs.readFile(absolutePath, "utf8");
    const record = parseMediaRecord(content);
    if (record) {
      recordsScanned += 1;
      for (const candidate of record.candidates) {
        if (candidate.downloadStatus === "pruned") {
          lines.push("[已清理] " + recordPath + " → " + candidate.fileName + "（未本地保留）");
          continue;
        }
        if (candidate.downloadStatus === "not-downloaded") {
          lines.push("[远端/轻量] " + recordPath + " → " + candidate.fileName + "（未下载本地文件，仅记录平台进度）");
          continue;
        }
        referencesChecked += 1;
        const resolved = resolveMediaCandidateFilePath(root, record, candidate);
        if (!resolved) {
          const rawTarget = candidate.relativePath ?? candidate.fileName;
          issues.push({
            recordPath,
            target: rawTarget,
            kind: "outside",
            message: "越界引用：" + recordPath + " → " + rawTarget + "（路径越出当前项目目录）"
          });
          continue;
        }
        if (await fs.pathExists(resolved.absolutePath)) {
          okCount += 1;
          lines.push("[正常] " + recordPath + " → " + resolved.relativePath);
        } else {
          const fallbackAbsolute = await resolveMediaFilePath(root, record.identity, candidate, record.candidates);
          if (fallbackAbsolute && (await fs.pathExists(fallbackAbsolute))) {
            okCount += 1;
            lines.push("[正常] " + recordPath + " → " + path.relative(root, fallbackAbsolute).split(path.sep).join("/"));
          } else {
            issues.push({
              recordPath,
              target: resolved.relativePath,
              kind: "missing",
              message: "断链：" + recordPath + " → " + resolved.relativePath + "（文件不存在）"
            });
          }
        }
      }
    }

    for (const absoluteReference of collectAbsolutePaths(content)) {
      const resolved = path.resolve(absoluteReference);
      if (!isInsideDirectory(resolved, root)) {
        issues.push({
          recordPath,
          target: absoluteReference,
          kind: "outside",
          message: "外部引用：" + recordPath + " → " + absoluteReference + "（不在当前项目目录内，搬走后失效）"
        });
        continue;
      }
      referencesChecked += 1;
      if (await fs.pathExists(resolved)) {
        okCount += 1;
        lines.push("[正常] " + recordPath + " → " + absoluteReference);
      } else {
        issues.push({
          recordPath,
          target: absoluteReference,
          kind: "missing",
          message: "断链：" + recordPath + " → " + absoluteReference + "（文件不存在）"
        });
      }
    }
  }

  for (const issue of issues) {
    lines.push("[" + (issue.kind === "missing" ? "断链" : "外部引用") + "] " + issue.message);
  }

  const missingCount = issues.filter((issue) => issue.kind === "missing").length;
  const outsideCount = issues.filter((issue) => issue.kind === "outside").length;
  lines.push("记录文件：" + recordsScanned + " 份，引用：" + referencesChecked + " 条，正常：" + okCount + " 条");
  lines.push(
    issues.length === 0
      ? "结论：全部引用有效"
      : "结论：断链 " + missingCount + " 条，外部引用 " + outsideCount + " 条"
  );

  return {
    projectRoot: root,
    recordsScanned,
    referencesChecked,
    okCount,
    issues,
    lines,
    valid: issues.length === 0
  };
}
