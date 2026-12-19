import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { avwDirPath, resolveAvwSafePath } from "../persist/avw-paths.js";
import { atomicWriteFile } from "./atomic-write.js";
import { withProjectWriteLock } from "./project-write-lock.js";

const EXTERNAL_REFS_FILE = "external-refs.json";
const MAX_READ_BYTES = 1_500_000;
const MAX_READ_LINES = 400;
const MAX_SCAN_FILES = 400;
const MAX_SCAN_DEPTH = 6;

const TEXT_EXTENSIONS = new Set([
  ".md",
  ".txt",
  ".csv",
  ".tsv",
  ".json",
  ".yaml",
  ".yml",
  ".srt",
  ".ass",
  ".vtt",
  ".lrc",
]);

const IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".bmp",
  ".avif",
]);

const EXECUTABLE_OR_BINARY_EXTENSIONS = new Set([
  ".exe",
  ".dll",
  ".bat",
  ".cmd",
  ".ps1",
  ".sh",
  ".msi",
  ".com",
  ".scr",
  ".so",
  ".dylib",
  ".bin",
  ".vbs",
  ".jar",
  ".app",
  ".dmg",
  ".pkg",
]);

const FORBIDDEN_SECRET_EXTENSIONS = new Set([
  ".key",
  ".pem",
  ".p12",
  ".pfx",
  ".kdbx",
  ".crt",
  ".cer",
  ".jks",
]);

const FORBIDDEN_DIR_NAMES = new Set([
  ".git",
  ".ssh",
  ".aws",
  ".gnupg",
  ".avw",
  "node_modules",
]);

export type ExternalRefGrant = "once" | "persistent";
export type ExternalRefKind = "file" | "directory";
export type ExternalRefSource = "drag" | "selectFiles" | "chat-confirm" | "settings";
export type ExternalFileCategory = "text" | "image";

export interface ExternalRefEntry {
  id: string;
  path: string;
  kind: ExternalRefKind;
  label: string;
  addedAt: string;
  source: ExternalRefSource;
  grant: ExternalRefGrant;
}

export interface ExternalRefView extends ExternalRefEntry {
  exists: boolean;
  resolvedKind?: ExternalRefKind;
  fileCategory?: ExternalFileCategory;
  blockedReason?: string;
}

interface ExternalRefsManifest {
  schemaVersion: 1;
  updatedAt: string;
  entries: ExternalRefEntry[];
}

const entrySchema = z.object({
  id: z.string().min(1),
  path: z.string().min(1),
  kind: z.enum(["file", "directory"]),
  label: z.string().min(1),
  addedAt: z.string().min(1),
  source: z.enum(["drag", "selectFiles", "chat-confirm", "settings"]),
  grant: z.enum(["once", "persistent"]),
});

const manifestSchema = z.object({
  schemaVersion: z.literal(1),
  updatedAt: z.string().min(1),
  entries: z.array(entrySchema),
});

export class ExternalRefError extends Error {
  constructor(
    readonly code:
      | "external-path-invalid"
      | "external-path-forbidden"
      | "external-path-not-found"
      | "external-path-unsupported"
      | "external-path-readonly",
    message: string,
  ) {
    super(message);
    this.name = "ExternalRefError";
  }
}

export interface UntrustedWrapperOptions {
  sourceLabel?: string;
  external?: boolean;
}

/**
 * D59 / 提示词注入隔离：把不可信正文、记忆与项目外文件内容中可能伪造闭合标签的字符中和，
 * 再统一包进 `<untrusted_content>`。
 */
export function neutralizeUntrustedTags(raw: string): string {
  return raw
    .replace(/<\s*\/\s*untrusted_content\s*>/giu, "[/untrusted_content]")
    .replace(/<\s*untrusted_content\b[^>]*>/giu, "[untrusted_content]");
}

export function wrapUntrustedContent(raw: string, options: UntrustedWrapperOptions = {}): string {
  const neutralized = neutralizeUntrustedTags(raw);
  const label = options.sourceLabel ? ` source="${options.sourceLabel.replace(/"/gu, "'")}"` : "";
  const origin = options.external ? ' origin="external-readonly"' : "";
  return `<untrusted_content${origin}${label}>\n${neutralized}\n</untrusted_content>`;
}

const WIN_DEVICE_PATH_PREFIX = /^[\\/]{2}[?.][\\/]/u;

function stripWindowsExtendedPrefix(targetPath: string): string {
  if (process.platform !== "win32") return targetPath;
  if (/^[\\/]{2}\?[\\/]UNC[\\/]/iu.test(targetPath)) {
    return `\\\\${targetPath.slice(8)}`;
  }
  if (WIN_DEVICE_PATH_PREFIX.test(targetPath)) {
    return targetPath.slice(4);
  }
  return targetPath;
}

function normalizePathForCompare(targetPath: string): string {
  const normalized = path.resolve(stripWindowsExtendedPrefix(targetPath));
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function isSubOrSamePath(candidatePath: string, rootPath: string): boolean {
  const normCandidate = normalizePathForCompare(candidatePath).replace(/[\\/]+$/u, "");
  const normRoot = normalizePathForCompare(rootPath).replace(/[\\/]+$/u, "");
  if (normRoot === "") return false;
  if (normCandidate === normRoot) return true;
  const sep = process.platform === "win32" ? "\\" : "/";
  const prefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`;
  return normCandidate.startsWith(prefix);
}

function isDriveOrFilesystemRoot(targetPath: string): boolean {
  const resolved = path.resolve(targetPath);
  const parsed = path.parse(resolved);
  return normalizePathForCompare(resolved) === normalizePathForCompare(parsed.root);
}

function buildForbiddenRoots(): string[] {
  const home = os.homedir();
  const roots: string[] = [];
  if (process.platform === "win32") {
    const winDir = process.env.SystemRoot || process.env.windir || "C:\\Windows";
    const programFiles = process.env.ProgramFiles || "C:\\Program Files";
    const programFilesX86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    roots.push(
      winDir,
      path.join(winDir, "System32"),
      programFiles,
      programFilesX86,
      path.join(home, "AppData"),
      appData,
      localAppData,
      "C:\\Windows",
      "C:\\Program Files",
      "C:\\Program Files (x86)",
    );
  }
  roots.push(
    "/etc",
    "/usr",
    "/System",
    "/bin",
    "/sbin",
    "/var",
    "/proc",
    "/dev",
    path.join(home, "Library", "Application Support"),
    path.join(home, ".config"),
    path.join(home, ".ssh"),
    path.join(home, ".aws"),
    path.join(home, ".gnupg"),
  );
  return roots.filter((item) => item.trim().length > 0);
}

export function classifyExternalFileName(filePath: string): {
  allowed: boolean;
  category?: ExternalFileCategory;
  reason?: string;
} {
  const base = path.basename(filePath);
  const lowerBase = base.toLowerCase();
  if (lowerBase === ".env" || lowerBase.startsWith(".env.")) {
    return { allowed: false, reason: "敏感环境变量文件 (.env*) 已自动跳过" };
  }
  const segments = filePath.split(/[\\/]+/u).map((part) => part.toLowerCase());
  for (const part of segments) {
    if (FORBIDDEN_DIR_NAMES.has(part)) {
      return { allowed: false, reason: `敏感或系统目录 (${part}) 已自动跳过` };
    }
  }
  const ext = path.extname(lowerBase);
  if (FORBIDDEN_SECRET_EXTENSIONS.has(ext)) {
    return { allowed: false, reason: `私钥/证书文件 (${ext}) 已自动跳过` };
  }
  if (EXECUTABLE_OR_BINARY_EXTENSIONS.has(ext)) {
    return { allowed: false, reason: `可执行文件或二进制库 (${ext}) 已自动跳过` };
  }
  if (IMAGE_EXTENSIONS.has(ext)) {
    return { allowed: true, category: "image" };
  }
  if (TEXT_EXTENSIONS.has(ext)) {
    return { allowed: true, category: "text" };
  }
  return { allowed: false, reason: `未在只读白名单内的文件类型 (${ext || "无扩展名"})` };
}

export function assertSafeExternalLocation(resolvedRealPath: string): void {
  if (!path.isAbsolute(resolvedRealPath) || WIN_DEVICE_PATH_PREFIX.test(resolvedRealPath)) {
    throw new ExternalRefError("external-path-invalid", "项目外路径必须是绝对路径。");
  }
  if (isDriveOrFilesystemRoot(resolvedRealPath)) {
    throw new ExternalRefError("external-path-forbidden", "禁止直接授权整盘或系统根目录作为参考目录。");
  }
  const forbidden = buildForbiddenRoots();
  for (const root of forbidden) {
    if (isSubOrSamePath(resolvedRealPath, root)) {
      throw new ExternalRefError("external-path-forbidden", "禁止访问系统核心目录或用户敏感配置目录。");
    }
  }
  const segments = resolvedRealPath.split(/[\\/]+/u).map((part) => part.toLowerCase());
  for (const part of segments) {
    if (part === "appdata") {
      throw new ExternalRefError("external-path-forbidden", "禁止访问用户全局应用配置目录。");
    }
    if (FORBIDDEN_DIR_NAMES.has(part)) {
      throw new ExternalRefError("external-path-forbidden", `禁止访问受保护目录 (${part})。`);
    }
  }
}

async function resolveVerifiedExternalPath(
  rawPath: string,
  allowedBaseRealPath?: string,
): Promise<{
  realPath: string;
  kind: ExternalRefKind;
  fileCategory?: ExternalFileCategory;
}> {
  const trimmed = rawPath.trim();
  if (!trimmed || /[\u0000-\u001f]/u.test(trimmed) || WIN_DEVICE_PATH_PREFIX.test(trimmed) || !path.isAbsolute(trimmed)) {
    throw new ExternalRefError("external-path-invalid", "外部参考路径无效，请提供完整绝对路径。");
  }
  let statResult;
  try {
    statResult = await lstat(trimmed);
  } catch {
    throw new ExternalRefError("external-path-not-found", `找不到指定的外部文件或目录：${path.basename(trimmed)}`);
  }
  let real: string;
  try {
    real = await realpath(trimmed);
  } catch {
    throw new ExternalRefError("external-path-not-found", `无法解析外部路径：${path.basename(trimmed)}`);
  }
  assertSafeExternalLocation(real);
  if (allowedBaseRealPath !== undefined && !isSubOrSamePath(real, allowedBaseRealPath)) {
    throw new ExternalRefError("external-path-forbidden", "检测到符号链接越界到未授权目录，已拒绝读取。");
  }
  const realStat = statResult.isSymbolicLink() ? await lstat(real).catch(() => statResult) : statResult;
  if (realStat.isDirectory()) {
    return { realPath: real, kind: "directory" };
  }
  if (!realStat.isFile()) {
    throw new ExternalRefError("external-path-unsupported", "仅支持读取普通文件或文件夹。");
  }
  const checked = classifyExternalFileName(real);
  if (!checked.allowed || !checked.category) {
    throw new ExternalRefError("external-path-forbidden", checked.reason ?? "该外部文件不在允许读取的范围内。");
  }
  return { realPath: real, kind: "file", fileCategory: checked.category };
}

function manifestFilePath(projectRoot: string): string {
  return resolveAvwSafePath(projectRoot, EXTERNAL_REFS_FILE);
}

function emptyManifest(): ExternalRefsManifest {
  return {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    entries: [],
  };
}

async function readManifestState(
  projectRoot: string,
): Promise<{ status: "missing" | "ok" | "corrupt"; manifest: ExternalRefsManifest }> {
  const filePath = manifestFilePath(projectRoot);
  let rawText: string;
  try {
    rawText = await readFile(filePath, "utf8");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return { status: "missing", manifest: emptyManifest() };
    }
    return { status: "corrupt", manifest: emptyManifest() };
  }
  try {
    const parsed = manifestSchema.safeParse(JSON.parse(rawText));
    if (parsed.success) {
      return { status: "ok", manifest: parsed.data };
    }
  } catch {
    // fall through to corrupt
  }
  return { status: "corrupt", manifest: emptyManifest() };
}

async function backupCorruptManifest(projectRoot: string): Promise<void> {
  const filePath = manifestFilePath(projectRoot);
  const rawBytes = await readFile(filePath).catch(() => null);
  if (rawBytes === null) return;
  const backupPath = `${filePath}.corrupt-${Date.now()}.bak`;
  await atomicWriteFile(backupPath, rawBytes, { allowedRoot: avwDirPath(projectRoot) });
}

async function writeManifest(projectRoot: string, manifest: ExternalRefsManifest): Promise<void> {
  const filePath = manifestFilePath(projectRoot);
  await atomicWriteFile(filePath, `${JSON.stringify(manifest, null, 2)}\n`, {
    allowedRoot: avwDirPath(projectRoot),
  });
}

/** 单轮临时授权存放在进程内存中（不污染 .avw/external-refs.json）。 */
const sessionOnceGrants = new Map<string, ExternalRefEntry[]>();

function scopeKey(projectRoot: string, conversationId?: string): string {
  return `${normalizePathForCompare(projectRoot)}::${conversationId ?? "__default__"}`;
}

export function clearOnceExternalRefs(projectRoot: string, conversationId?: string): void {
  if (conversationId !== undefined) {
    sessionOnceGrants.delete(scopeKey(projectRoot, conversationId));
    return;
  }
  const prefix = `${normalizePathForCompare(projectRoot)}::`;
  for (const key of sessionOnceGrants.keys()) {
    if (key.startsWith(prefix)) sessionOnceGrants.delete(key);
  }
}

export async function authorizeExternalRef(input: {
  projectRoot: string;
  targetPath: string;
  grant: ExternalRefGrant;
  source: ExternalRefSource;
  conversationId?: string;
}): Promise<ExternalRefView> {
  const verified = await resolveVerifiedExternalPath(input.targetPath);
  const now = new Date().toISOString();
  const entry: ExternalRefEntry = {
    id: `ext-${randomUUID().slice(0, 8)}`,
    path: verified.realPath,
    kind: verified.kind,
    label: path.basename(verified.realPath) || verified.realPath,
    addedAt: now,
    source: input.source,
    grant: input.grant,
  };

  if (input.grant === "once") {
    const key = scopeKey(input.projectRoot, input.conversationId);
    const list = sessionOnceGrants.get(key) ?? [];
    const existing = list.find((item) => normalizePathForCompare(item.path) === normalizePathForCompare(entry.path));
    if (existing) {
      return {
        ...existing,
        exists: true,
        resolvedKind: verified.kind,
        ...(verified.fileCategory ? { fileCategory: verified.fileCategory } : {}),
      };
    }
    sessionOnceGrants.set(key, [...list, entry]);
    return {
      ...entry,
      exists: true,
      resolvedKind: verified.kind,
      ...(verified.fileCategory ? { fileCategory: verified.fileCategory } : {}),
    };
  }

  return withProjectWriteLock(input.projectRoot, async () => {
    const state = await readManifestState(input.projectRoot);
    const manifest = state.manifest;
    const existing = manifest.entries.find(
      (item) => normalizePathForCompare(item.path) === normalizePathForCompare(entry.path),
    );
    if (existing) {
      return {
        ...existing,
        exists: true,
        resolvedKind: verified.kind,
        ...(verified.fileCategory ? { fileCategory: verified.fileCategory } : {}),
      };
    }
    if (state.status === "corrupt") {
      await backupCorruptManifest(input.projectRoot);
    }
    const next: ExternalRefsManifest = {
      schemaVersion: 1,
      updatedAt: now,
      entries: [...manifest.entries, entry],
    };
    await writeManifest(input.projectRoot, next);
    return {
      ...entry,
      exists: true,
      resolvedKind: verified.kind,
      ...(verified.fileCategory ? { fileCategory: verified.fileCategory } : {}),
    };
  });
}

export async function listExternalRefs(
  projectRoot: string,
  conversationId?: string,
): Promise<ExternalRefView[]> {
  const { manifest } = await readManifestState(projectRoot);
  const onceList = sessionOnceGrants.get(scopeKey(projectRoot, conversationId)) ?? [];
  const merged = [...manifest.entries, ...onceList];
  const views: ExternalRefView[] = [];
  for (const entry of merged) {
    try {
      const verified = await resolveVerifiedExternalPath(entry.path);
      views.push({
        ...entry,
        exists: true,
        resolvedKind: verified.kind,
        ...(verified.fileCategory ? { fileCategory: verified.fileCategory } : {}),
      });
    } catch (error) {
      views.push({
        ...entry,
        exists: false,
        blockedReason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return views;
}

export async function removeExternalRef(
  projectRoot: string,
  id: string,
  conversationId?: string,
): Promise<boolean> {
  const key = scopeKey(projectRoot, conversationId);
  const onceList = sessionOnceGrants.get(key) ?? [];
  if (onceList.some((item) => item.id === id)) {
    sessionOnceGrants.set(
      key,
      onceList.filter((item) => item.id !== id),
    );
    return true;
  }
  return withProjectWriteLock(projectRoot, async () => {
    const state = await readManifestState(projectRoot);
    const remaining = state.manifest.entries.filter((item) => item.id !== id);
    if (remaining.length === state.manifest.entries.length) return false;
    if (state.status === "corrupt") {
      await backupCorruptManifest(projectRoot);
    }
    await writeManifest(projectRoot, {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      entries: remaining,
    });
    return true;
  });
}

export async function relinkExternalRef(
  projectRoot: string,
  id: string,
  newPath: string,
): Promise<ExternalRefView> {
  const verified = await resolveVerifiedExternalPath(newPath);
  return withProjectWriteLock(projectRoot, async () => {
    const state = await readManifestState(projectRoot);
    const manifest = state.manifest;
    const index = manifest.entries.findIndex((item) => item.id === id);
    if (index < 0) {
      throw new ExternalRefError("external-path-not-found", "未找到对应的外部参考条目。");
    }
    if (state.status === "corrupt") {
      await backupCorruptManifest(projectRoot);
    }
    const current = manifest.entries[index]!;
    const updated: ExternalRefEntry = {
      ...current,
      path: verified.realPath,
      kind: verified.kind,
      label: path.basename(verified.realPath) || verified.realPath,
    };
    const nextEntries = [...manifest.entries];
    nextEntries[index] = updated;
    await writeManifest(projectRoot, {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      entries: nextEntries,
    });
    return {
      ...updated,
      exists: true,
      resolvedKind: verified.kind,
      ...(verified.fileCategory ? { fileCategory: verified.fileCategory } : {}),
    };
  });
}

export interface ExternalAuthorizedTarget {
  entry: ExternalRefEntry;
  baseRealPath: string;
  targetRealPath: string;
  kind: ExternalRefKind;
  fileCategory?: ExternalFileCategory;
}

export async function resolveAuthorizedExternalTarget(input: {
  projectRoot: string;
  conversationId?: string;
  refId?: string;
  targetPath?: string;
}): Promise<ExternalAuthorizedTarget> {
  const refs = await listExternalRefs(input.projectRoot, input.conversationId);
  const entry = input.refId
    ? refs.find((item) => item.id === input.refId)
    : input.targetPath
      ? refs.find((item) => isSubOrSamePath(input.targetPath!, item.path))
      : undefined;
  if (!entry) {
    throw new ExternalRefError("external-path-forbidden", "该外部文件或目录尚未获得读取授权。");
  }
  const baseVerified = await resolveVerifiedExternalPath(entry.path);
  const candidate = input.targetPath ?? entry.path;
  if (!isSubOrSamePath(candidate, baseVerified.realPath)) {
    throw new ExternalRefError("external-path-forbidden", "目标路径超出已授权的外部参考范围。");
  }
  const verified = await resolveVerifiedExternalPath(candidate, baseVerified.realPath);
  return {
    entry,
    baseRealPath: baseVerified.realPath,
    targetRealPath: verified.realPath,
    kind: verified.kind,
    ...(verified.fileCategory ? { fileCategory: verified.fileCategory } : {}),
  };
}

export interface ExternalListedItem {
  relPath: string;
  absolutePath: string;
  category: ExternalFileCategory;
  sizeBytes: number;
}

export interface ExternalDirectoryListResult {
  refId: string;
  basePath: string;
  items: ExternalListedItem[];
  skipped: Array<{ relPath: string; reason: string }>;
  truncated: boolean;
}

export async function listAuthorizedExternalDirectory(input: {
  projectRoot: string;
  conversationId?: string;
  refId?: string;
  targetPath?: string;
  maxItems?: number;
}): Promise<ExternalDirectoryListResult> {
  const resolved = await resolveAuthorizedExternalTarget(input);
  const limit = Math.min(Math.max(input.maxItems ?? 120, 1), MAX_SCAN_FILES);
  if (resolved.kind === "file") {
    const fileInfo = await lstat(resolved.targetRealPath);
    return {
      refId: resolved.entry.id,
      basePath: resolved.baseRealPath,
      items: [
        {
          relPath: path.basename(resolved.targetRealPath),
          absolutePath: resolved.targetRealPath,
          category: resolved.fileCategory ?? "text",
          sizeBytes: fileInfo.size,
        },
      ],
      skipped: [],
      truncated: false,
    };
  }

  const items: ExternalListedItem[] = [];
  const skipped: Array<{ relPath: string; reason: string }> = [];
  let truncated = false;

  const walk = async (dirPath: string, depth: number): Promise<void> => {
    if (depth > MAX_SCAN_DEPTH || items.length >= limit) {
      if (items.length >= limit) truncated = true;
      return;
    }
    const entries = await readdir(dirPath, { withFileTypes: true }).catch(() => []);
    for (const dirent of entries) {
      if (items.length >= limit) {
        truncated = true;
        return;
      }
      const fullPath = path.join(dirPath, dirent.name);
      const relPath = path.relative(resolved.baseRealPath, fullPath).replace(/\\/gu, "/");
      const nameLower = dirent.name.toLowerCase();
      const entryStat = await lstat(fullPath).catch(() => null);
      if (entryStat === null) {
        skipped.push({ relPath, reason: "无法读取条目属性" });
        continue;
      }
      if (entryStat.isSymbolicLink()) {
        try {
          const verifiedSym = await resolveVerifiedExternalPath(fullPath, resolved.baseRealPath);
          if (verifiedSym.kind === "directory") {
            skipped.push({ relPath, reason: "目录符号链接已跳过" });
            continue;
          }
        } catch (error) {
          skipped.push({ relPath, reason: error instanceof Error ? error.message : "符号链接越界或不可读" });
          continue;
        }
      }
      if (dirent.isDirectory()) {
        if (FORBIDDEN_DIR_NAMES.has(nameLower)) {
          skipped.push({ relPath, reason: "受保护目录已自动跳过" });
          continue;
        }
        try {
          const verifiedDir = await resolveVerifiedExternalPath(fullPath, resolved.baseRealPath);
          if (verifiedDir.kind === "directory") {
            await walk(verifiedDir.realPath, depth + 1);
          }
        } catch (error) {
          skipped.push({ relPath, reason: error instanceof Error ? error.message : "符号链接越界或不可读" });
        }
        continue;
      }

      const checked = classifyExternalFileName(fullPath);
      if (!checked.allowed || !checked.category) {
        skipped.push({ relPath, reason: checked.reason ?? "不在白名单内" });
        continue;
      }
      try {
        const verifiedFile = await resolveVerifiedExternalPath(fullPath, resolved.baseRealPath);
        const st = await lstat(verifiedFile.realPath);
        items.push({
          relPath,
          absolutePath: verifiedFile.realPath,
          category: checked.category,
          sizeBytes: st.size,
        });
      } catch (error) {
        skipped.push({ relPath, reason: error instanceof Error ? error.message : "读取受阻" });
      }
    }
  };

  await walk(resolved.targetRealPath, 0);
  return {
    refId: resolved.entry.id,
    basePath: resolved.baseRealPath,
    items,
    skipped,
    truncated,
  };
}

export interface ExternalFileReadResult {
  refId: string;
  relPath: string;
  fileName: string;
  category: ExternalFileCategory;
  totalLines: number;
  startLine: number;
  endLine: number;
  wrappedContent: string;
  imageReferenceNotice?: string;
}

export async function readAuthorizedExternalFileRange(input: {
  projectRoot: string;
  conversationId?: string;
  refId?: string;
  targetPath?: string;
  startLine?: number;
  endLine?: number;
}): Promise<ExternalFileReadResult> {
  const resolved = await resolveAuthorizedExternalTarget(input);
  if (resolved.kind !== "file") {
    throw new ExternalRefError("external-path-unsupported", "目标是文件夹，请先检索清单后再指定具体文件读取。");
  }
  const st = await lstat(resolved.targetRealPath);
  if (st.size > MAX_READ_BYTES) {
    throw new ExternalRefError("external-path-unsupported", "外部文件体积过大（超过 1.5MB），请拆分为文本片段后读取。");
  }
  const relPath =
    path.relative(resolved.baseRealPath, resolved.targetRealPath).replace(/\\/gu, "/") ||
    path.basename(resolved.targetRealPath);

  if (resolved.fileCategory === "image") {
    const notice = `图片参考「${path.basename(resolved.targetRealPath)}」当前位于项目外只读区；如需在分镜或设定生成中使用，请先将该图片拷入项目素材库 \`assets/library/references/\`。`;
    return {
      refId: resolved.entry.id,
      relPath,
      fileName: path.basename(resolved.targetRealPath),
      category: "image",
      totalLines: 0,
      startLine: 0,
      endLine: 0,
      wrappedContent: wrapUntrustedContent(notice, { sourceLabel: relPath, external: true }),
      imageReferenceNotice: notice,
    };
  }

  const rawBuffer = await readFile(resolved.targetRealPath);
  if (rawBuffer.includes(0)) {
    throw new ExternalRefError("external-path-unsupported", "检测到二进制空字节内容，拒绝以只读文本文档方式读取。");
  }
  let rawText: string;
  try {
    rawText = new TextDecoder("utf-8", { fatal: true }).decode(rawBuffer);
  } catch {
    throw new ExternalRefError("external-path-unsupported", "外部文件不是有效的 UTF-8 文本编码，已拦截读取。");
  }
  const lines = rawText.split(/\r?\n/u);
  const start = Math.max(1, input.startLine ?? 1);
  const cappedMaxEnd = Math.min(lines.length, start + MAX_READ_LINES - 1);
  const end = Math.min(cappedMaxEnd, input.endLine ?? Math.min(lines.length, start + 199));
  const slice = lines.slice(start - 1, end).join("\n");
  return {
    refId: resolved.entry.id,
    relPath,
    fileName: path.basename(resolved.targetRealPath),
    category: "text",
    totalLines: lines.length,
    startLine: start,
    endLine: Math.max(start, end),
    wrappedContent: wrapUntrustedContent(slice, { sourceLabel: relPath, external: true }),
  };
}

export interface ExternalSearchMatch {
  refId: string;
  relPath: string;
  line: number;
  preview: string;
}

export async function searchAuthorizedExternalRefs(input: {
  projectRoot: string;
  conversationId?: string;
  query: string;
  refId?: string;
  maxResults?: number;
}): Promise<{ matches: ExternalSearchMatch[]; truncated: boolean }> {
  const needle = input.query.trim().toLowerCase();
  if (!needle) return { matches: [], truncated: false };
  const refs = await listExternalRefs(input.projectRoot, input.conversationId);
  const targets = input.refId ? refs.filter((item) => item.id === input.refId && item.exists) : refs.filter((item) => item.exists);
  const maxResults = Math.min(Math.max(input.maxResults ?? 30, 1), 60);
  const matches: ExternalSearchMatch[] = [];
  let truncated = false;

  for (const ref of targets) {
    if (matches.length >= maxResults) {
      truncated = true;
      break;
    }
    const listed = await listAuthorizedExternalDirectory({
      projectRoot: input.projectRoot,
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      refId: ref.id,
    }).catch(() => null);
    if (!listed) continue;

    for (const item of listed.items) {
      if (matches.length >= maxResults) {
        truncated = true;
        break;
      }
      if (item.category === "image") {
        if (item.relPath.toLowerCase().includes(needle)) {
          matches.push({
            refId: ref.id,
            relPath: item.relPath,
            line: 0,
            preview: wrapUntrustedContent(`[外部图片名命中] ${item.relPath}`, { sourceLabel: item.relPath, external: true }),
          });
        }
        continue;
      }
      if (item.sizeBytes > MAX_READ_BYTES) continue;
      const raw = await readFile(item.absolutePath, "utf8").catch(() => null);
      if (raw === null) continue;
      const lines = raw.split(/\r?\n/u);
      for (let i = 0; i < lines.length; i += 1) {
        if (lines[i]!.toLowerCase().includes(needle)) {
          matches.push({
            refId: ref.id,
            relPath: item.relPath,
            line: i + 1,
            preview: wrapUntrustedContent(lines[i]!.slice(0, 220), { sourceLabel: item.relPath, external: true }),
          });
          if (matches.length >= maxResults) {
            truncated = true;
            break;
          }
        }
      }
    }
  }
  return { matches, truncated };
}

/** 从用户输入文本中提取疑似尚未授权的外部绝对路径（用于弹极简外部只读确认卡，不直接使用正则 exec 接口）。 */
export function detectCandidateExternalPathsInText(
  message: string,
  projectRoot: string,
  authorizedPaths: readonly string[],
): string[] {
  const found = new Set<string>();
  const winMatches = message.matchAll(/[A-Za-z]:[\\/][^\s"'`<>|*?]+/gu);
  for (const match of winMatches) {
    const candidate = match[0].replace(/[，。！？、；：）\]】]+$/u, "");
    if (candidate) found.add(candidate);
  }
  const unixMatches = message.matchAll(/(?:^|[\s"'`(：:])((?:\/(?:Users|home|mnt|Volumes|opt|srv|data|tmp)|~)\/[^\s"'`<>]+)/gu);
  for (const match of unixMatches) {
    const raw = match[1]?.replace(/[，。！？、；：）\]】]+$/u, "");
    if (raw) {
      found.add(raw.startsWith("~/") ? path.join(os.homedir(), raw.slice(2)) : raw);
    }
  }

  const result: string[] = [];
  for (const raw of found) {
    if (isSubOrSamePath(raw, projectRoot)) continue;
    if (authorizedPaths.some((auth) => isSubOrSamePath(raw, auth))) continue;
    result.push(raw);
  }
  return result;
}

/** 禁止把项目外磁盘路径直接写入正式 .md 文档。 */
export function findExternalPathLeaksInDocumentContent(
  content: string,
  projectRoot: string,
  authorizedExternalPaths: readonly string[],
): string[] {
  const candidates = detectCandidateExternalPathsInText(content, projectRoot, []);
  const leaks: string[] = [];
  for (const item of candidates) {
    const isWinAbs = /^[A-Za-z]:[\\/]/u.test(item);
    const isExtAuthorized = authorizedExternalPaths.some((ext) => isSubOrSamePath(item, ext));
    if (isExtAuthorized || isWinAbs || /^\/(?:Users|home|mnt|Volumes)\//u.test(item)) {
      leaks.push(item);
    }
  }
  return leaks;
}
