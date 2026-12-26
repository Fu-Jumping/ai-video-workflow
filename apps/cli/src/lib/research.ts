import crypto from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "fs-extra";
import path from "node:path";

import { CliUserError } from "./cli-errors.js";
import { STEP0_FILES, researchStepEnabled } from "./constants.js";
import {
  assertExistingNonSymlinkDirectory,
  assertNoSymlinkInsideRoot,
  compareCodePoints,
  copyFileAtomic,
  isSameOrInsidePath,
  writeTextAtomic
} from "./fs-utils.js";
import { withProjectFileLock } from "./project-file-lock.js";
import { readWorkflowProjectConfig } from "./project-root.js";
import { normalizeSafeExternalHttpUrl } from "./url-safety.js";
import { JSON_SENSITIVE_KEY_PATTERN, SENSITIVE_AUTH_PATTERN } from "./verify.js";
import type { ResearchPlatform, ResearchRuntime } from "./types.js";

export const MAX_RESEARCH_LOCAL_FILE_BYTES = 50 * 1024 * 1024;
const researchDir = "00_前期研究";
const researchLibraryDir = "_资料库";
const researchInboxDir = "_inbox";
const researchIndexFileName = "01_资料索引.md";
const sourceIdPattern = /^SRC-\d{4}$/;
const DEVICE_PATH_PREFIX_PATTERN = /^[\\/]{2}[?.][\\/]/u;
const OS_ROOT_SYMLINK_ALLOWLIST = new Set(["/tmp", "/var", "/etc"]);
const RESEARCH_BLOCKED_PROJECT_DIRS = new Set([
  ".git",
  ".cranefilm",
  ".libtv",
  "node_modules",
  "_views",
  ".obsidian",
  ".tmp"
]);
const RESEARCH_TEXT_SCAN_EXTENSIONS = new Set([
  ".md",
  ".txt",
  ".html",
  ".htm",
  ".json",
  ".csv",
  ".yaml",
  ".yml",
  ".xml",
  ".har",
  ".log",
  ".ini",
  ".conf",
  ".toml"
]);
const RESEARCH_SENSITIVE_FILENAME_PATTERNS: readonly RegExp[] = [
  /^\.env(?:\..+)?$/iu,
  /\.(?:pem|key|p12|pfx|jks)$/iu,
  /^id_(?:rsa|ed25519|ecdsa|dsa)(?:\..+)?$/iu,
  /^\.(?:npmrc|netrc)$/iu,
  /^(?:.*[-_.])?cookies?\.(?:json|txt|sqlite|db|dat|har)$/iu,
  /^(?:.*[-_.])?credentials?\.(?:json|yaml|yml|txt|ini|conf)$/iu,
  /^(?:auth|auth[-_]?token|secrets?|tokens?)\.(?:json|yaml|yml|txt|ini|conf)$/iu
];
const RESEARCH_PRIVATE_KEY_HEADER_PATTERN = new RegExp("-{5}BEGIN [A-Z0-9 ]*PRIVATE KEY-{5}", "u");
const RESEARCH_BEARER_HEADER_PATTERN = /\bAuthorization\s*:\s*Bearer\s+\S+/iu;
const RESEARCH_COOKIE_HEADER_PATTERN = /(?:^|\r?\n)\s*(?:Set-)?Cookie\s*:\s*[^;\r\n]+=[^;\r\n]+/iu;
const RESEARCH_KNOWN_SECRET_PREFIX_PATTERN = new RegExp(
  [
    "\\bsk-[A-Za-z0-9_-]{20,}\\b",
    "\\bAIza[0-9A-Za-z_-]{20,}\\b",
    "\\bghp_[A-Za-z0-9]{20,}\\b",
    "\\bgithub_pat_[A-Za-z0-9_]{20,}\\b",
    "\\bAKIA[0-9A-Z]{16}\\b",
    "\\bLTAI[A-Za-z0-9]{12,}\\b"
  ].join("|"),
  "u"
);
const RESEARCH_INBOX_SUPPORTED_EXTENSIONS = new Set([
  ".md",
  ".txt",
  ".html",
  ".htm",
  ".json",
  ".csv",
  ".pdf",
  ".docx",
  ".doc",
  ".xlsx",
  ".xls",
  ".pptx",
  ".ppt",
  ".rtf",
  ".epub",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp"
]);
const supportedResearchPlatforms: ResearchPlatform[] = [
  "auto",
  "bilibili",
  "douyin",
  "xiaohongshu",
  "weibo",
  "kuaishou",
  "tieba",
  "zhihu",
  "web"
];
const supportedResearchRuntimes: ResearchRuntime[] = ["auto", "toolbox", "ide-inbox"];
const mediaCrawlerPlatformMap: Partial<Record<ResearchPlatform, string>> = {
  bilibili: "bili",
  douyin: "dy",
  xiaohongshu: "xhs",
  weibo: "wb",
  kuaishou: "ks",
  tieba: "tieba",
  zhihu: "zhihu"
};
const toolboxRootPlaceholder = "<research-toolbox>";

export interface ResearchIngestOptions {
  projectRoot: string;
  source: string;
  platform: ResearchPlatform;
  runtime: ResearchRuntime;
  withComments: boolean;
  commentLimit: number;
  dryRun?: boolean;
  title?: string;
  note?: string;
  url?: string;
  tags?: string[];
}

export interface ResearchInboxOptions {
  projectRoot: string;
  dryRun?: boolean;
}

export interface ResearchCreatedFile {
  path: string;
  kind: "metadata" | "source-card" | "comment-sample" | "raw-copy";
}

export interface ResearchIngestResult {
  projectRoot: string;
  dryRun: boolean;
  deduplicated?: boolean;
  sourceId: string;
  sourceRoot: string;
  source: string;
  rawRelativePath?: string;
  sha256?: string;
  bytes?: number;
  indexUpdated?: boolean;
  platform: ResearchPlatform;
  runtime: ResearchRuntime;
  toolboxCommand?: string;
  createdFiles: ResearchCreatedFile[];
  notes: string[];
}

interface ResearchSourceArchive {
  metadataSource: string;
  sourceKind: "url" | "local-file";
  originalFileName?: string;
  sha256?: string;
  bytes?: number;
  authMaterialVerified: boolean;
  authScanStatus: "verified-url-clean" | "verified-text-clean" | "filename-only-unverified-binary";
  createdFiles: ResearchCreatedFile[];
  notes: string[];
}

export interface ResearchInboxResult {
  projectRoot: string;
  dryRun: boolean;
  inboxRoot: string;
  ingested: ResearchIngestResult[];
  skipped: string[];
}

function parseChoice<T extends string>(value: string | undefined, allowed: readonly T[], label: string): T | undefined {
  if (value === undefined) {
    return undefined;
  }
  if ((allowed as readonly string[]).includes(value)) {
    return value as T;
  }
  throw new CliUserError(`Invalid ${label}: ${value}. Expected one of: ${allowed.join(", ")}.`);
}

export function parseResearchPlatform(value: string | undefined): ResearchPlatform | undefined {
  return parseChoice(value, supportedResearchPlatforms, "research platform");
}

export function parseResearchRuntime(value: string | undefined): ResearchRuntime | undefined {
  return parseChoice(value, supportedResearchRuntimes, "research runtime");
}

function normalizeProjectPath(projectRoot: string, target: string): string {
  return path.relative(projectRoot, target).replace(/\\/g, "/");
}

function isUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function inferPlatform(source: string, platform: ResearchPlatform): ResearchPlatform {
  if (platform !== "auto") {
    return platform;
  }
  // 本地文件不是网页来源：标 local，与 source_kind=local-file 同口径（I7）。
  if (!isUrl(source)) {
    return "local";
  }
  const hostname = new URL(source).hostname.toLowerCase();
  if (hostname.includes("bilibili.com")) return "bilibili";
  if (hostname.includes("douyin.com")) return "douyin";
  if (hostname.includes("xiaohongshu.com") || hostname.includes("xhslink.com")) return "xiaohongshu";
  if (hostname.includes("weibo.com")) return "weibo";
  if (hostname.includes("kuaishou.com")) return "kuaishou";
  if (hostname.includes("tieba.baidu.com")) return "tieba";
  if (hostname.includes("zhihu.com")) return "zhihu";
  return "web";
}

function nextSourceId(existingIds: string[]): string {
  const max = existingIds
    .filter((name) => sourceIdPattern.test(name))
    .map((name) => Number.parseInt(name.slice(4), 10))
    .reduce((current, value) => Math.max(current, value), 0);
  return `SRC-${String(max + 1).padStart(4, "0")}`;
}

async function existingLibrarySourceIds(projectRoot: string): Promise<string[]> {
  const libraryRoot = path.join(projectRoot, researchDir, researchLibraryDir);
  return (await fs.pathExists(libraryRoot)) ? fs.readdir(libraryRoot) : [];
}

/**
 * 资料索引里手工登记的 SRC-xxxx 是已占用的号：来源卡目录可能还没建。
 * 自动编号必须同时避开索引占号与现有目录，否则会与手工登记撞号（K3）。
 */
async function indexReservedSourceIds(projectRoot: string): Promise<string[]> {
  const indexPath = path.join(projectRoot, researchDir, researchIndexFileName);
  if (!(await fs.pathExists(indexPath))) {
    return [];
  }
  const content = await fs.readFile(indexPath, "utf8");
  return [...content.matchAll(/SRC-(\d{4})/g)].map((match) => "SRC-" + match[1]);
}

async function allocateSourceId(projectRoot: string): Promise<string> {
  const reserved = [...(await existingLibrarySourceIds(projectRoot)), ...(await indexReservedSourceIds(projectRoot))];
  return nextSourceId(reserved);
}

async function assertResearchProject(projectRoot: string): Promise<void> {
  const config = await readWorkflowProjectConfig(projectRoot);
  if (!researchStepEnabled(config)) {
    throw new CliUserError("Research step is disabled for this project. Reinitialize with --start-from research or enable workflow.research_step.enabled.");
  }
  for (const file of STEP0_FILES) {
    const fullPath = path.join(projectRoot, researchDir, file);
    if (!(await fs.pathExists(fullPath))) {
      throw new CliUserError(`Research project is missing Step 0 file: ${researchDir}/${file}`);
    }
  }
}

function quoteShellArg(value: string): string {
  return `'${value.replace(/'/gu, "'\\''")}'`;
}

function toolboxCommandFor(source: string, platform: ResearchPlatform, withComments: boolean, commentLimit: number): string | undefined {
  if (!isUrl(source)) {
    return undefined;
  }
  const canonicalUrl = new URL(source).href;
  const quotedUrl = quoteShellArg(canonicalUrl);
  const mediaCrawlerPlatform = mediaCrawlerPlatformMap[platform];
  if (mediaCrawlerPlatform) {
    const sourceArg = `--specified_id ${quotedUrl} --type detail`;
    return [
      `cd ${toolboxRootPlaceholder}/vendor/MediaCrawler && .venv/Scripts/python.exe`,
      "main.py",
      "--platform",
      mediaCrawlerPlatform,
      sourceArg,
      "--lt qrcode",
      "--save_data_option jsonl",
      `--get_comment ${withComments ? "true" : "false"}`,
      `--max_comments_count_singlenote ${commentLimit}`
    ].join(" ");
  }
  if (platform === "web" && isUrl(source)) {
    return `cd ${toolboxRootPlaceholder} && .venv/Scripts/yt-dlp.exe --skip-download --write-info-json --write-subs --sub-langs all ${quotedUrl}`;
  }
  return undefined;
}

function normalizeOptionalString(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeOptionalTags(tags: readonly string[] | undefined): string[] | undefined {
  if (!Array.isArray(tags) || tags.length === 0) return undefined;
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const tag of tags) {
    const trimmed = tag.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    clean.push(trimmed);
  }
  return clean.length > 0 ? clean : undefined;
}

export function normalizeSafeHttpUrl(raw: string | undefined): string | undefined {
  return normalizeSafeExternalHttpUrl(raw);
}

function sanitizeArchiveFileName(rawName: string): string {
  const base = path.basename(rawName).replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/gu, "_").trim();
  if (!base || base === "." || base === "..") {
    return "source-file";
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

export function isSensitiveResearchFileName(fileName: string): boolean {
  const base = path.basename(fileName).trim();
  if (!base) return false;
  return RESEARCH_SENSITIVE_FILENAME_PATTERNS.some((pattern) => pattern.test(base));
}

async function detectSensitiveResearchContent(
  filePath: string,
  ext: string
): Promise<{ scanned: boolean; reason?: string }> {
  if (!RESEARCH_TEXT_SCAN_EXTENSIONS.has(ext.toLowerCase())) {
    return { scanned: false };
  }
  const content = await fs.readFile(filePath, "utf8");
  if (RESEARCH_PRIVATE_KEY_HEADER_PATTERN.test(content)) {
    return { scanned: true, reason: "检测到私钥区块标记" };
  }
  if (RESEARCH_BEARER_HEADER_PATTERN.test(content)) {
    return { scanned: true, reason: "检测到 Authorization Bearer 鉴权头" };
  }
  if (RESEARCH_COOKIE_HEADER_PATTERN.test(content)) {
    return { scanned: true, reason: "检测到 Cookie/Set-Cookie 登录态头" };
  }
  if (RESEARCH_KNOWN_SECRET_PREFIX_PATTERN.test(content)) {
    return { scanned: true, reason: "检测到云平台或模型服务 API 密钥特征" };
  }
  if (SENSITIVE_AUTH_PATTERN.test(content) || JSON_SENSITIVE_KEY_PATTERN.test(content)) {
    return { scanned: true, reason: "检测到敏感鉴权/凭证键值对" };
  }
  return { scanned: true };
}

async function assertLocalResearchSourceSafe(
  projectRoot: string,
  rawSource: string
): Promise<{ resolvedSource: string; size: number; authMaterialVerified: boolean }> {
  const trimmed = rawSource.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/u.test(trimmed) || DEVICE_PATH_PREFIX_PATTERN.test(trimmed)) {
    throw new CliUserError(`Invalid research source path: ${rawSource}`);
  }
  const resolvedSource = path.resolve(trimmed);
  if (DEVICE_PATH_PREFIX_PATTERN.test(resolvedSource)) {
    throw new CliUserError(`Invalid research source path: ${rawSource}`);
  }
  const stat = await fs.lstat(resolvedSource).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return null;
    }
    throw error;
  });
  if (!stat) {
    throw new CliUserError(`Research source does not exist: ${rawSource}`);
  }
  if (stat.isSymbolicLink()) {
    throw new CliUserError(`Research source must not be a symbolic link: ${path.basename(resolvedSource)}`);
  }
  if (!stat.isFile()) {
    throw new CliUserError(`Research source must be a file: ${path.basename(resolvedSource)}`);
  }
  if (stat.size > MAX_RESEARCH_LOCAL_FILE_BYTES) {
    throw new CliUserError(
      `研究源文件超过单文件 50 MB 上限（${stat.size} 字节 > ${MAX_RESEARCH_LOCAL_FILE_BYTES} 字节）：${path.basename(resolvedSource)}`,
      undefined,
      "research-file-too-large"
    );
  }

  // 逐段检查父目录链中的符号链接（允许 OS 根级 /tmp /var /etc 兼容软链）
  const parsed = path.parse(resolvedSource);
  const relSegments = resolvedSource.slice(parsed.root.length).split(path.sep).filter(Boolean);
  let cursor = parsed.root;
  for (let i = 0; i < relSegments.length; i += 1) {
    cursor = path.join(cursor, relSegments[i]!);
    const segStat = await fs.lstat(cursor).catch(() => null);
    if (!segStat) break;
    if (segStat.isSymbolicLink()) {
      const posixCursor = cursor.replace(/\\/gu, "/");
      if (OS_ROOT_SYMLINK_ALLOWLIST.has(posixCursor)) {
        continue;
      }
      throw new CliUserError(`Research source path contains a symbolic link and was rejected: ${path.basename(resolvedSource)}`);
    }
  }

  const lexInsideProject = isSameOrInsidePath(projectRoot, resolvedSource);
  if (lexInsideProject) {
    await assertNoSymlinkInsideRoot(projectRoot, resolvedSource, "研究源文件");
  }
  const realRoot = await fs.realpath(projectRoot).catch(() => path.resolve(projectRoot));
  const realSource = await fs.realpath(resolvedSource);
  const realInsideProject = isSameOrInsidePath(realRoot, realSource);
  if (!lexInsideProject && realInsideProject) {
    throw new CliUserError("Research source resolves inside project via an external symbolic link and was rejected.");
  }

  // 禁止把项目内部受控目录或已归档在 _资料库/ / assets/library/ 中的文件收编入资料库
  if (realInsideProject) {
    const relInside = path.relative(realRoot, realSource).replace(/\\/gu, "/");
    const innerSegments = relInside.split("/").filter(Boolean);
    if (innerSegments.some((segment) => RESEARCH_BLOCKED_PROJECT_DIRS.has(segment.toLowerCase()))) {
      throw new CliUserError(
        `禁止收编项目内部受控目录中的文件（${innerSegments[0] ?? ""}）：${path.basename(resolvedSource)}`,
        undefined,
        "research-blocked-internal-dir"
      );
    }
  }
  const researchLibRoot = path.join(realRoot, researchDir, researchLibraryDir);
  const assetLibRoot = path.join(realRoot, "assets", "library");
  if (isSameOrInsidePath(researchLibRoot, realSource) || isSameOrInsidePath(assetLibRoot, realSource)) {
    throw new CliUserError("源文件已位于项目参考资料库或研究资料库内，无需重复收编。");
  }

  const baseName = path.basename(resolvedSource);
  if (isSensitiveResearchFileName(baseName)) {
    throw new CliUserError(
      `安全拦截：文件「${baseName}」命中凭证/密钥类文件名规则，严禁收编入研究资料库。`,
      undefined,
      "research-sensitive-auth-material"
    );
  }
  const contentScan = await detectSensitiveResearchContent(resolvedSource, path.extname(resolvedSource));
  if (contentScan.reason) {
    throw new CliUserError(
      `安全拦截：文件「${baseName}」${contentScan.reason}，严禁收编入研究资料库（请先脱敏移除凭证后再导入）。`,
      undefined,
      "research-sensitive-auth-material"
    );
  }

  return { resolvedSource, size: stat.size, authMaterialVerified: contentScan.scanned };
}

interface ExistingResearchDuplicate {
  sourceId: string;
  sourceRoot: string;
  rawRelativePath: string;
  platform: ResearchPlatform;
  runtime: ResearchRuntime;
  createdFiles: ResearchCreatedFile[];
  bytes: number;
}

async function findExistingResearchSourceBySha256(
  projectRoot: string,
  sha256: string
): Promise<ExistingResearchDuplicate | null> {
  const libraryRoot = path.join(projectRoot, researchDir, researchLibraryDir);
  if (!(await fs.pathExists(libraryRoot))) {
    return null;
  }
  const entries = (await fs.readdir(libraryRoot, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && sourceIdPattern.test(entry.name))
    .map((entry) => entry.name)
    .sort(compareCodePoints);

  for (const sourceId of entries) {
    const sourceRoot = path.join(libraryRoot, sourceId);
    const metadataPath = path.join(sourceRoot, "metadata.json");
    if (!(await fs.pathExists(metadataPath))) continue;
    let metadata: Record<string, unknown>;
    try {
      metadata = (await fs.readJson(metadataPath)) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (metadata.source_kind !== "local-file" || typeof metadata.source !== "string") {
      continue;
    }
    const rawRel = metadata.source.replace(/\\/gu, "/");
    const rawAbs = path.resolve(projectRoot, ...rawRel.split("/"));
    if (!isSameOrInsidePath(sourceRoot, rawAbs)) {
      continue;
    }
    const rawStat = await fs.lstat(rawAbs).catch(() => null);
    if (!rawStat || !rawStat.isFile() || rawStat.isSymbolicLink()) {
      continue;
    }
    const existingSha =
      typeof metadata.sha256 === "string" && metadata.sha256.length === 64
        ? metadata.sha256
        : await computeFileSha256(rawAbs).catch(() => "");
    if (existingSha !== sha256) {
      continue;
    }
    const createdFiles: ResearchCreatedFile[] = [
      { path: normalizeProjectPath(projectRoot, metadataPath), kind: "metadata" }
    ];
    const sourceCardPath = path.join(sourceRoot, "source-card.md");
    if (await fs.pathExists(sourceCardPath)) {
      createdFiles.push({ path: normalizeProjectPath(projectRoot, sourceCardPath), kind: "source-card" });
    }
    createdFiles.push({ path: rawRel, kind: "raw-copy" });
    return {
      sourceId,
      sourceRoot: normalizeProjectPath(projectRoot, sourceRoot),
      rawRelativePath: rawRel,
      platform: (typeof metadata.platform === "string" ? metadata.platform : "local") as ResearchPlatform,
      runtime: (typeof metadata.runtime === "string" ? metadata.runtime : "ide-inbox") as ResearchRuntime,
      createdFiles,
      bytes: rawStat.size
    };
  }
  return null;
}

function escapeMarkdownTableCell(value: string): string {
  return value.replace(/[\r\n]+/gu, " ").replace(/\|/gu, "\\|").trim();
}

async function appendToResearchIndexIfMissing(
  projectRoot: string,
  entry: {
    sourceId: string;
    sourceKind: "url" | "local-file";
    title: string;
    platform: ResearchPlatform;
    collectedAt: string;
    location: string;
    note?: string;
    tags?: string[];
  }
): Promise<boolean> {
  const indexPath = path.join(projectRoot, researchDir, researchIndexFileName);
  await assertNoSymlinkInsideRoot(projectRoot, indexPath, "研究资料索引路径");
  if (!(await fs.pathExists(indexPath))) {
    return false;
  }
  const raw = await fs.readFile(indexPath, "utf8");
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.split(/\r?\n/u);
  const sectionIdx = lines.findIndex((line) => /^##\s+资料索引\s*$/u.test(line.trim()));

  const escapedId = entry.sourceId.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const existingPattern = new RegExp(`(?:^|\\|\\s*)${escapedId}(?:\\s*\\||\\b)`, "u");

  let insertAt = -1;
  if (sectionIdx >= 0) {
    let seenTable = false;
    let tableEnded = false;
    for (let i = sectionIdx + 1; i < lines.length; i += 1) {
      const line = lines[i]!;
      const trimmed = line.trim();
      if (/^##\s+/u.test(trimmed)) {
        break;
      }
      if (existingPattern.test(line)) {
        return false;
      }
      if (!tableEnded) {
        if (trimmed.startsWith("|")) {
          seenTable = true;
          insertAt = i + 1;
        } else if (seenTable) {
          tableEnded = true;
        }
      }
    }
  }

  const sourceTypeLabel = entry.sourceKind === "local-file" ? "本地文件" : "网页";
  const collectedDate = entry.collectedAt.slice(0, 10);
  const purposeParts = [entry.note, entry.tags && entry.tags.length > 0 ? `标签：${entry.tags.join("、")}` : undefined].filter(
    (part): part is string => Boolean(part && part.trim().length > 0)
  );
  const purposeCell = purposeParts.length > 0 ? escapeMarkdownTableCell(purposeParts.join("；")) : "外部参考资料";
  const row = `| ${entry.sourceId} | ${sourceTypeLabel} | ${escapeMarkdownTableCell(entry.title)} | 待补充 | ${escapeMarkdownTableCell(entry.platform)} | 待补充 | ${collectedDate} | ${escapeMarkdownTableCell(entry.location)} | 待核验 | ${purposeCell} |`;

  let nextContent: string;
  if (insertAt >= 0) {
    lines.splice(insertAt, 0, row);
    nextContent = lines.join(eol);
  } else {
    const suffix = raw.endsWith("\n") ? "" : eol;
    const appendedSection = [
      "",
      "## 资料索引",
      "",
      "| 来源 ID | 来源类型 | 标题 | 作者/机构 | 平台 | 发布日期 | 采集日期 | 链接或相对路径 | 可信度 | 创作用途 |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      row,
      ""
    ].join(eol);
    nextContent = `${raw}${suffix}${appendedSection}`;
  }
  await writeTextAtomic(indexPath, nextContent);
  return true;
}

function metadataFor({
  sourceId,
  source,
  sourceKind,
  originalFileName,
  sha256,
  bytes,
  title,
  note,
  sourceUrl,
  tags,
  platform,
  runtime,
  withComments,
  commentLimit,
  toolboxCommand,
  authMaterialVerified,
  authScanStatus
}: {
  sourceId: string;
  source: string;
  sourceKind: "url" | "local-file";
  originalFileName?: string;
  sha256?: string;
  bytes?: number;
  title?: string;
  note?: string;
  sourceUrl?: string;
  tags?: string[];
  platform: ResearchPlatform;
  runtime: ResearchRuntime;
  withComments: boolean;
  commentLimit: number;
  toolboxCommand?: string;
  authMaterialVerified: boolean;
  authScanStatus: "verified-url-clean" | "verified-text-clean" | "filename-only-unverified-binary";
}): Record<string, unknown> {
  return {
    source_id: sourceId,
    source,
    source_kind: sourceKind,
    original_file_name: originalFileName ?? null,
    ...(sha256 ? { sha256 } : {}),
    ...(typeof bytes === "number" ? { bytes } : {}),
    ...(title ? { title } : {}),
    ...(note ? { note } : {}),
    ...(sourceUrl ? { source_url: sourceUrl } : {}),
    ...(tags && tags.length > 0 ? { tags } : {}),
    platform,
    runtime,
    collected_at: new Date().toISOString(),
    comments_requested: withComments,
    comment_limit: commentLimit,
    auth_material_excluded: authMaterialVerified,
    auth_scan_status: authScanStatus,
    source_path_policy: sourceKind === "local-file" ? "local absolute input path excluded; source points to project-relative raw archive path" : "url recorded as provided",
    privacy_policy: "comments anonymized; cookies, tokens, private messages and browser profiles are not stored in project truth",
    toolbox_command: toolboxCommand ?? null,
    status: runtime === "ide-inbox" ? "archived-from-inbox" : "archived-metadata"
  };
}

function renderSourceCard(metadata: Record<string, unknown>): string {
  const sourceId = String(metadata.source_id);
  const titleText =
    typeof metadata.title === "string" && metadata.title.trim().length > 0
      ? metadata.title.trim()
      : typeof metadata.original_file_name === "string" && metadata.original_file_name.trim().length > 0
        ? metadata.original_file_name.trim()
        : "待补充";
  const locationText =
    typeof metadata.source_url === "string" && metadata.source_url.trim().length > 0
      ? metadata.source_url.trim()
      : typeof metadata.source === "string" && metadata.source.trim().length > 0
        ? metadata.source.trim()
        : "待补充";
  const noteLine =
    typeof metadata.note === "string" && metadata.note.trim().length > 0
      ? [`- 来源说明：${metadata.note.trim()}`]
      : [];
  const tagsLine =
    Array.isArray(metadata.tags) && metadata.tags.length > 0
      ? [`- 标签：${(metadata.tags as string[]).join("、")}`]
      : [];
  return [
    `# ${sourceId} 来源卡`,
    "",
    "## 基础信息",
    "",
    `- 来源 ID：${sourceId}`,
    `- 来源：${metadata.source}`,
    `- 来源类型：${metadata.source_kind}`,
    `- 平台：${metadata.platform}`,
    `- 采集运行层：${metadata.runtime}`,
    `- 采集时间：${metadata.collected_at}`,
    `- 评论采集：${metadata.comments_requested ? "是" : "否"}`,
    "",
    "## 可复查信息",
    "",
    `- 标题：${titleText}`,
    "- 作者/机构：待补充",
    "- 发布日期：待补充",
    `- 链接或相对路径：${locationText}`,
    "- 可信度：待核验",
    ...noteLine,
    ...tagsLine,
    "",
    "## 短摘录",
    "",
    "> 待补充必要短摘录。不要整篇搬运受版权保护内容。",
    "",
    "## 保守整理",
    "",
    "- 已验证事实：",
    "- 合理推断：",
    "- 创作改编：",
    "",
    "## 画面和声音细节",
    "",
    "- 可用于画面生成的细节：",
    "- 可用于声音或采访语感的细节：",
    "",
    "## 限制说明",
    "",
    "- 不保存 cookie、token、账号、手机号、私信、平台缓存或浏览器登录态。",
    "- 评论样本如存在，必须匿名化。",
    metadata.toolbox_command ? `- 建议 toolbox 命令：\`${metadata.toolbox_command}\`` : "- 未生成 toolbox 命令。",
    ""
  ].join("\n");
}

function hashAnonymousUser(seed: string): string {
  return crypto.createHash("sha256").update(seed).digest("hex").slice(0, 12);
}

function renderCommentSample(sourceId: string, commentLimit: number): string {
  const anonymousHash = hashAnonymousUser(`${sourceId}:sample`);
  return [
    `# ${sourceId} 匿名评论样本`,
    "",
    "## 采样说明",
    "",
    `- 样本上限：${commentLimit}`,
    "- 用户名、主页 ID、手机号、私信和账号标识默认不保存。",
    "- 本文件只保留匿名化小样本、主题标签和可用于创作的公众反馈观察。",
    "",
    "## 评论样本",
    "",
    "| 匿名用户 | 时间 | 互动量 | 评论内容 | 主题标签 | 可用于创作的观察 |",
    "| --- | --- | --- | --- | --- | --- |",
    `| user_${anonymousHash} | 待补充 | 待补充 | 待补充 | 待补充 | 待补充 |`,
    "",
    "## 不可保存内容",
    "",
    "- 真实用户名或平台 ID",
    "- 手机号、私信、地址、账号资料",
    "- cookie、token、浏览器登录态",
    ""
  ].join("\n");
}

async function archiveSourceInput(
  projectRoot: string,
  sourceRoot: string,
  source: string,
  dryRun: boolean,
  prechecked?: { resolvedSource: string; size: number; sha256: string; authMaterialVerified: boolean }
): Promise<ResearchSourceArchive> {
  if (isUrl(source)) {
    return {
      metadataSource: source,
      sourceKind: "url",
      authMaterialVerified: true,
      authScanStatus: "verified-url-clean",
      createdFiles: [],
      notes: []
    };
  }
  const checked = prechecked ?? (async () => {
    const safe = await assertLocalResearchSourceSafe(projectRoot, source);
    const sha256 = await computeFileSha256(safe.resolvedSource);
    return { ...safe, sha256 };
  })();
  const resolved = await checked;
  const safeFileName = sanitizeArchiveFileName(path.basename(resolved.resolvedSource));
  const rawDir = path.join(sourceRoot, "raw");
  const target = path.join(rawDir, safeFileName);
  await assertNoSymlinkInsideRoot(projectRoot, target, "研究资料归档路径");
  if (!dryRun) {
    await fs.ensureDir(rawDir);
    await assertNoSymlinkInsideRoot(projectRoot, target, "研究资料归档路径");
    await copyFileAtomic(resolved.resolvedSource, target);
  }
  const rawCopyPath = normalizeProjectPath(projectRoot, target);
  return {
    metadataSource: rawCopyPath,
    sourceKind: "local-file",
    originalFileName: safeFileName,
    sha256: resolved.sha256,
    bytes: resolved.size,
    authMaterialVerified: resolved.authMaterialVerified,
    authScanStatus: resolved.authMaterialVerified ? "verified-text-clean" : "filename-only-unverified-binary",
    createdFiles: [{ path: rawCopyPath, kind: "raw-copy" }],
    notes: [
      "Original local absolute source path is excluded from versioned research files; use the project-relative raw archive path.",
      ...(!resolved.authMaterialVerified
        ? ["Binary file content was not text-scanned for credentials (filename check passed only); verify it contains no private auth screenshots or secrets."]
        : [])
    ]
  };
}

async function ingestResearchSourceWithId(
  options: ResearchIngestOptions,
  allocatedSourceId?: string,
  dryRunSeenBySha256?: Map<string, ResearchIngestResult>
): Promise<ResearchIngestResult> {
  const projectRoot = path.resolve(options.projectRoot);
  await assertResearchProject(projectRoot);
  const title = normalizeOptionalString(options.title);
  const note = normalizeOptionalString(options.note);
  const sourceUrl = normalizeSafeHttpUrl(options.url);
  const tags = normalizeOptionalTags(options.tags);
  const normalizedSource = isUrl(options.source) ? normalizeSafeHttpUrl(options.source)! : options.source;
  const platform = inferPlatform(normalizedSource, options.platform);
  const runtime = options.runtime === "auto" ? "toolbox" : options.runtime;
  const dryRun = options.dryRun === true;

  let precheckedLocal: { resolvedSource: string; size: number; sha256: string; authMaterialVerified: boolean } | undefined;
  if (!isUrl(normalizedSource)) {
    const safe = await assertLocalResearchSourceSafe(projectRoot, normalizedSource);
    const sha256 = await computeFileSha256(safe.resolvedSource);
    precheckedLocal = { ...safe, sha256 };
    const existing = await findExistingResearchSourceBySha256(projectRoot, sha256);
    if (existing !== null) {
      let indexUpdated = false;
      if (!dryRun) {
        indexUpdated = await appendToResearchIndexIfMissing(projectRoot, {
          sourceId: existing.sourceId,
          sourceKind: "local-file",
          title: title ?? sanitizeArchiveFileName(path.basename(safe.resolvedSource)),
          platform: existing.platform,
          collectedAt: new Date().toISOString(),
          location: sourceUrl ?? existing.rawRelativePath,
          note,
          tags
        });
      }
      return {
        projectRoot,
        dryRun,
        deduplicated: true,
        sourceId: existing.sourceId,
        sourceRoot: existing.sourceRoot,
        source: existing.rawRelativePath,
        rawRelativePath: existing.rawRelativePath,
        sha256,
        bytes: existing.bytes,
        indexUpdated,
        platform: existing.platform,
        runtime: existing.runtime,
        createdFiles: existing.createdFiles,
        notes: [
          `Deduplicated by SHA-256: reused existing ${existing.sourceId} archive without duplicating files.`
        ]
      };
    }
    if (dryRun && dryRunSeenBySha256?.has(sha256)) {
      const plannedExisting = dryRunSeenBySha256.get(sha256)!;
      return {
        projectRoot,
        dryRun: true,
        deduplicated: true,
        sourceId: plannedExisting.sourceId,
        sourceRoot: plannedExisting.sourceRoot,
        source: plannedExisting.source,
        ...(plannedExisting.rawRelativePath ? { rawRelativePath: plannedExisting.rawRelativePath } : {}),
        sha256,
        bytes: plannedExisting.bytes ?? safe.size,
        indexUpdated: false,
        platform: plannedExisting.platform,
        runtime: plannedExisting.runtime,
        createdFiles: plannedExisting.createdFiles,
        notes: [
          `Deduplicated by SHA-256 (dry-run preview): would reuse planned ${plannedExisting.sourceId} archive without duplicating files.`
        ]
      };
    }
  }

  const sourceId = allocatedSourceId ?? (await allocateSourceId(projectRoot));
  const sourceRoot = path.join(projectRoot, researchDir, researchLibraryDir, sourceId);
  const toolboxCommand =
    runtime === "toolbox" && isUrl(normalizedSource)
      ? toolboxCommandFor(normalizedSource, platform, options.withComments, options.commentLimit)
      : undefined;
  const archivedSource = await archiveSourceInput(projectRoot, sourceRoot, normalizedSource, dryRun, precheckedLocal);
  const metadata = metadataFor({
    sourceId,
    source: archivedSource.metadataSource,
    sourceKind: archivedSource.sourceKind,
    originalFileName: archivedSource.originalFileName,
    sha256: archivedSource.sha256,
    bytes: archivedSource.bytes,
    title,
    note,
    sourceUrl,
    tags,
    platform,
    runtime,
    withComments: options.withComments,
    commentLimit: options.commentLimit,
    toolboxCommand,
    authMaterialVerified: archivedSource.authMaterialVerified,
    authScanStatus: archivedSource.authScanStatus
  });
  const metadataPath = path.join(sourceRoot, "metadata.json");
  const sourceCardPath = path.join(sourceRoot, "source-card.md");
  const commentPath = path.join(sourceRoot, "comment-sample.md");
  const createdFiles: ResearchCreatedFile[] = [
    { path: normalizeProjectPath(projectRoot, metadataPath), kind: "metadata" },
    { path: normalizeProjectPath(projectRoot, sourceCardPath), kind: "source-card" }
  ];
  createdFiles.push(...archivedSource.createdFiles);
  if (options.withComments) {
    createdFiles.push({ path: normalizeProjectPath(projectRoot, commentPath), kind: "comment-sample" });
  }
  let indexUpdated = false;
  if (!dryRun) {
    await assertNoSymlinkInsideRoot(projectRoot, metadataPath, "研究资料元数据路径");
    await assertNoSymlinkInsideRoot(projectRoot, sourceCardPath, "研究来源卡路径");
    if (options.withComments) {
      await assertNoSymlinkInsideRoot(projectRoot, commentPath, "研究评论样本路径");
    }
    await fs.ensureDir(sourceRoot);
    await writeTextAtomic(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`);
    await writeTextAtomic(sourceCardPath, renderSourceCard(metadata));
    if (options.withComments) {
      await writeTextAtomic(commentPath, renderCommentSample(sourceId, options.commentLimit));
    }
    indexUpdated = await appendToResearchIndexIfMissing(projectRoot, {
      sourceId,
      sourceKind: archivedSource.sourceKind,
      title: title ?? archivedSource.originalFileName ?? archivedSource.metadataSource,
      platform,
      collectedAt: String(metadata.collected_at),
      location: sourceUrl ?? archivedSource.metadataSource,
      note,
      tags
    });
  }
  const notes = [
    "Research archive stores metadata and short notes only; raw/media/full-comments/browser profiles/cookies are gitignored.",
    "Do not bypass CAPTCHA, login restrictions, paywalls, privacy permissions, or platform access controls."
  ];
  notes.push(...archivedSource.notes);
  if (toolboxCommand) {
    notes.push("Toolbox command recorded for operator-run collection; CLI archive does not store cookies or browser login state.");
  }
  if (runtime === "ide-inbox") {
    notes.push("Source was archived from IDE/manual inbox material.");
  }
  return {
    projectRoot,
    dryRun,
    deduplicated: false,
    sourceId,
    sourceRoot: normalizeProjectPath(projectRoot, sourceRoot),
    source: archivedSource.metadataSource,
    ...(archivedSource.sourceKind === "local-file" ? { rawRelativePath: archivedSource.metadataSource } : {}),
    ...(archivedSource.sha256 ? { sha256: archivedSource.sha256 } : {}),
    ...(typeof archivedSource.bytes === "number" ? { bytes: archivedSource.bytes } : {}),
    indexUpdated,
    platform,
    runtime,
    toolboxCommand,
    createdFiles,
    notes
  };
}

export async function ingestResearchSource(options: ResearchIngestOptions): Promise<ResearchIngestResult> {
  const projectRoot = path.resolve(options.projectRoot);
  await assertExistingNonSymlinkDirectory(projectRoot, "Project root");
  if (options.dryRun === true) {
    return ingestResearchSourceWithId(options);
  }
  return withProjectFileLock(projectRoot, "project-write", () => ingestResearchSourceWithId(options));
}

async function listInboxFiles(inboxRoot: string): Promise<string[]> {
  if (!(await fs.pathExists(inboxRoot))) {
    return [];
  }
  const entries = await fs.readdir(inboxRoot, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && !entry.isSymbolicLink() && !entry.name.startsWith("."))
    .map((entry) => path.join(inboxRoot, entry.name))
    .sort(compareCodePoints);
}

async function ingestResearchInboxUnlocked(projectRoot: string, dryRun: boolean): Promise<ResearchInboxResult> {
  await assertResearchProject(projectRoot);
  const inboxRoot = path.join(projectRoot, researchDir, researchInboxDir);
  await assertNoSymlinkInsideRoot(projectRoot, inboxRoot, "研究收件箱目录");
  const files = await listInboxFiles(inboxRoot);
  const ingested: ResearchIngestResult[] = [];
  const skipped: string[] = [];
  // 预演分配的起点同样要含索引占号：否则 dry-run 报的号会与真实分配口径不一致（K3）。
  const simulatedNames = [...(await existingLibrarySourceIds(projectRoot)), ...(await indexReservedSourceIds(projectRoot))];
  const seenSha256 = new Map<string, ResearchIngestResult>();
  for (const file of files) {
    const ext = path.extname(file).toLowerCase();
    if (!RESEARCH_INBOX_SUPPORTED_EXTENSIONS.has(ext)) {
      skipped.push(normalizeProjectPath(projectRoot, file));
      continue;
    }
    const plannedSourceId = dryRun ? nextSourceId(simulatedNames) : undefined;
    const item = await ingestResearchSourceWithId(
      {
        projectRoot,
        source: file,
        // 收件箱导入的都是本地文件：platform 标 local，与 source_kind=local-file 同口径（I7）。
        platform: "local",
        runtime: "ide-inbox",
        withComments: false,
        commentLimit: 0,
        dryRun
      },
      plannedSourceId,
      dryRun ? seenSha256 : undefined
    );
    if (!item.deduplicated) {
      if (plannedSourceId) {
        simulatedNames.push(plannedSourceId);
      }
      if (dryRun && item.sha256 && !seenSha256.has(item.sha256)) {
        seenSha256.set(item.sha256, item);
      }
    }
    ingested.push(item);
  }
  return {
    projectRoot,
    dryRun,
    inboxRoot: normalizeProjectPath(projectRoot, inboxRoot),
    ingested,
    skipped
  };
}

export async function ingestResearchInbox(options: ResearchInboxOptions): Promise<ResearchInboxResult> {
  const projectRoot = path.resolve(options.projectRoot);
  await assertExistingNonSymlinkDirectory(projectRoot, "Project root");
  const dryRun = options.dryRun === true;
  if (dryRun) {
    return ingestResearchInboxUnlocked(projectRoot, true);
  }
  return withProjectFileLock(projectRoot, "project-write", () => ingestResearchInboxUnlocked(projectRoot, false));
}

export function renderResearchIngestSummary(result: ResearchIngestResult): string {
  const lines = [
    result.dryRun ? "Research ingest dry-run:" : "Research ingest:",
    `- source id: ${result.sourceId}`,
    `- source root: ${result.sourceRoot}`,
    `- platform: ${result.platform}`,
    `- runtime: ${result.runtime}`,
    `- source: ${result.source}`,
    "- files:"
  ];
  for (const file of result.createdFiles) {
    lines.push(`  - ${file.kind}: ${file.path}`);
  }
  if (result.toolboxCommand) {
    lines.push(`- toolbox command: ${result.toolboxCommand}`);
  }
  lines.push("- notes:");
  for (const note of result.notes) {
    lines.push(`  - ${note}`);
  }
  return lines.join("\n");
}

export function renderResearchInboxSummary(result: ResearchInboxResult): string {
  const lines = [
    result.dryRun ? "Research inbox dry-run:" : "Research inbox:",
    `- inbox: ${result.inboxRoot}`,
    `- ingested: ${result.ingested.length}`,
    `- skipped: ${result.skipped.length}`
  ];
  for (const item of result.ingested) {
    lines.push(`  - ${item.sourceId}: ${item.source}`);
  }
  if (result.skipped.length > 0) {
    lines.push("- skipped files:");
    for (const file of result.skipped) {
      lines.push(`  - ${file}`);
    }
  }
  return lines.join("\n");
}
