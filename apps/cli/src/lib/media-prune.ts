/**
 * 废弃大文件安全瘦身（media prune）。
 *
 * 只清理「已审不可用（rejected）、已下载（downloaded）、未选用、也不是当前选用，
 * 且位于受控媒体目录内的合法图片/视频文件」。
 * 候选元数据、提示词记录、远端地址与哈希全部保留，下载状态改为「已清理（未本地保留）」，
 * 既不误报缺文件，也不丢失历史。真实删除需要显式确认；dry-run 只读不写。
 */
import fs from "fs-extra";
import fsp from "node:fs/promises";
import path from "node:path";

import { CliUserError } from "./cli-errors.js";
import { TRANSITION_FRAMES_DIR } from "./constants.js";
import { assertNonSymlinkDirectoryIfExists, assertNoSymlinkInsideRoot } from "./fs-utils.js";
import {
  CorruptMediaRecordError,
  formatMediaCandidate,
  formatMediaVersion,
  imageStepDirectory,
  listMediaRecordsWithDiagnostics,
  mediaRecordPath,
  outputsDirectory,
  resolveMediaCandidateFilePath,
  resolveMediaFilePath,
  resolveSafeProjectRelativePath,
  settingMediaDirectory,
  videoStepDirectory,
  writeMediaRecord,
  type MediaCandidateRecord,
  type MediaIdentity,
  type MediaRecord
} from "./media-records.js";
import { withProjectFileLock } from "./project-file-lock.js";
import {
  extractDeclaredTokenFileLinks,
  parseMarkdownLinkDestination,
  safeDecodeUriPath
} from "./reference-assets.js";
import { readReferencesIndexReadOnly } from "./references-library.js";

/** 允许被 media prune 清理的受控媒体目录白名单（不含 assets/library/、文案目录、配置与元数据）。 */
export const PRUNABLE_MEDIA_DIRECTORIES: readonly string[] = [
  settingMediaDirectory,
  imageStepDirectory,
  videoStepDirectory,
  outputsDirectory
];

/** 允许被 media prune 清理的媒体文件扩展名白名单（严格排除 .md/.yaml/.json/.txt 等非媒体文件）。 */
export const PRUNABLE_MEDIA_EXTENSIONS: ReadonlySet<string> = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".bmp",
  ".avif",
  ".mp4",
  ".mov",
  ".webm",
  ".mkv",
  ".m4v",
  ".avi"
]);

const PROJECT_ROOT_MEDIA_PREFIXES: readonly string[] = [
  settingMediaDirectory,
  imageStepDirectory,
  videoStepDirectory,
  outputsDirectory,
  "assets/library"
];

const MARKDOWN_IMAGE_OR_LINK_PATTERN =
  /!?\[[^\]\r\n]*\]\((<[^>\r\n]+>(?:\s+(?:"[^"\r\n]*"|'[^'\r\n]*'))?|[^)\r\n]+)\)/gu;
const OBSIDIAN_WIKILINK_PATTERN = /!?\[\[([^\]\r\n]+)\]\]/gu;
const INLINE_CODE_IMAGE_PATH_PATTERN = /`([^`\r\n]+?\.(?:png|jpg|jpeg|webp|gif|bmp|avif))`/giu;
const PROTECTED_IMAGE_EXT_PATTERN = /\.(?:png|jpg|jpeg|webp|gif|bmp|avif)$/iu;

export interface MediaPruneItem {
  identity: MediaIdentity;
  recordPath: string;
  candidate: MediaCandidateRecord;
  filePath: string;
  relativePath: string;
  reason: string;
}

export interface MediaPruneResult {
  dryRun: boolean;
  items: MediaPruneItem[];
  /** 因为受保护而跳过的候选说明。 */
  skipped: string[];
}

export interface PruneMediaFilesArgs {
  projectRoot: string;
  dryRun?: boolean;
  /** 每条记录保留最近 N 轮（按版本号），默认 0 表示不额外保留。 */
  keepRecentVersions?: number;
}

function toPosix(value: string): string {
  return value.split(path.sep).join("/");
}

function normalizeForContainment(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isInsideProject(projectRoot: string, filePath: string): boolean {
  const root = normalizeForContainment(projectRoot);
  const absolute = normalizeForContainment(filePath);
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return absolute === root || absolute.startsWith(prefix);
}

function normalizeFileNameForCompare(fileName: string): string {
  return process.platform === "win32" ? fileName.toLowerCase() : fileName;
}

function sameMediaFileName(left: string, right: string): boolean {
  return normalizeFileNameForCompare(left) === normalizeFileNameForCompare(right);
}

export function isInsideControlledMediaDirectory(projectRootReal: string, realFilePath: string): boolean {
  const normRoot = normalizeForContainment(projectRootReal);
  const normFile = normalizeForContainment(realFilePath);
  const rel = path.relative(normRoot, normFile);
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return false;
  }
  const relPosix = toPosix(rel);
  const relCompare = process.platform === "win32" ? relPosix.toLowerCase() : relPosix;
  return PRUNABLE_MEDIA_DIRECTORIES.some((dir) => {
    const prefix = (process.platform === "win32" ? dir.toLowerCase() : dir) + "/";
    return relCompare.startsWith(prefix);
  });
}

export function isPrunableMediaExtension(filePath: string): boolean {
  return PRUNABLE_MEDIA_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

async function resolveRealFileStrictlyInsideProject(
  projectRoot: string,
  projectRootReal: string,
  filePath: string
): Promise<string | null> {
  try {
    await assertNoSymlinkInsideRoot(projectRoot, filePath, "待清理媒体文件");
    const stat = await fs.lstat(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
    const realFile = await fs.realpath(filePath);
    const normFile = normalizeForContainment(realFile);
    const normRoot = normalizeForContainment(projectRootReal);
    const prefix = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
    if (normFile === normRoot || !normFile.startsWith(prefix)) {
      return null;
    }
    return realFile;
  } catch {
    return null;
  }
}

async function addProtectedPath(
  protectedPaths: Set<string>,
  candidateAbsPath: string | undefined | null
): Promise<void> {
  if (!candidateAbsPath) return;
  protectedPaths.add(normalizeForContainment(candidateAbsPath));
  const real = await fs.realpath(candidateAbsPath).catch(() => null);
  if (real) {
    protectedPaths.add(normalizeForContainment(real));
  }
}

function normalizeDocImageTarget(rawTarget: string, baseDir: string): string | null {
  const parsed = parseMarkdownLinkDestination(rawTarget);
  if (!parsed) return null;
  const decoded = safeDecodeUriPath(parsed).replace(/\\/gu, "/").trim();
  if (
    !decoded ||
    decoded.includes("\0") ||
    /^(?:[a-z][a-z0-9+.-]*:|\/|[A-Za-z]:)/iu.test(decoded) ||
    !PROTECTED_IMAGE_EXT_PATTERN.test(decoded)
  ) {
    return null;
  }
  const decodedCompare = process.platform === "win32" ? decoded.toLowerCase() : decoded;
  const isProjectRootRelative = PROJECT_ROOT_MEDIA_PREFIXES.some((prefix) => {
    const p = (process.platform === "win32" ? prefix.toLowerCase() : prefix) + "/";
    return decodedCompare.startsWith(p);
  });
  const basePrefix = baseDir && baseDir !== "." ? `${baseDir}/` : "";
  const hasBasePrefix =
    basePrefix.length > 0 &&
    (process.platform === "win32"
      ? decodedCompare.startsWith(basePrefix.toLowerCase())
      : decoded.startsWith(basePrefix));
  const joined = isProjectRootRelative || hasBasePrefix ? decoded : path.posix.join(baseDir, decoded);
  const normalized = path.posix.normalize(joined);
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized.startsWith("/")) {
    return null;
  }
  return normalized;
}

async function collectNonSymlinkMarkdownFiles(
  absDir: string,
  relDir: string,
  recursive: boolean
): Promise<Array<{ absPath: string; relPath: string }>> {
  const results: Array<{ absPath: string; relPath: string }> = [];
  const rootStat = await fsp.lstat(absDir).catch(() => null);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return results;
  }
  const walk = async (curAbs: string, curRel: string): Promise<void> => {
    let entries;
    try {
      entries = await fsp.readdir(curAbs, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name === b.name ? 0 : a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      if (entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
      const nextAbs = path.join(curAbs, entry.name);
      const nextRel = curRel + "/" + entry.name;
      if (entry.isDirectory()) {
        if (recursive) {
          await walk(nextAbs, nextRel);
        }
        continue;
      }
      if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        results.push({ absPath: nextAbs, relPath: nextRel });
      }
    }
  };
  await walk(absDir, relDir);
  return results;
}

async function collectProtectedDocumentImageLinks(
  projectRoot: string,
  globalProtectedPaths: Set<string>,
  protectedStep2WikiBasenames: Set<string>,
  protectedTransitionWikiBasenames: Set<string>
): Promise<void> {
  const step2Docs = await collectNonSymlinkMarkdownFiles(
    path.join(projectRoot, settingMediaDirectory),
    settingMediaDirectory,
    true
  );
  const transitionDocs = await collectNonSymlinkMarkdownFiles(
    path.join(projectRoot, ...TRANSITION_FRAMES_DIR.split("/")),
    TRANSITION_FRAMES_DIR,
    false
  );

  for (const { doc, wikiBasenames } of [
    ...step2Docs.map((doc) => ({ doc, wikiBasenames: protectedStep2WikiBasenames })),
    ...transitionDocs.map((doc) => ({ doc, wikiBasenames: protectedTransitionWikiBasenames }))
  ]) {
    let content: string;
    try {
      content = await fsp.readFile(doc.absPath, "utf8");
    } catch {
      continue;
    }
    const baseDir = path.posix.dirname(doc.relPath);
    const relTargets = new Set<string>();

    // 1. Markdown 图片与链接：![alt](path.png) / [label](<path with space.png> "title")
    for (const match of content.matchAll(MARKDOWN_IMAGE_OR_LINK_PATTERN)) {
      const normalized = normalizeDocImageTarget(match[1] ?? "", baseDir);
      if (normalized) relTargets.add(normalized);
    }
    // 2. Obsidian 嵌入与双链：![[file.png|300]] / [[dir/file.png#frag]]
    for (const match of content.matchAll(OBSIDIAN_WIKILINK_PATTERN)) {
      const rawInner = (match[1] ?? "").split("|", 1)[0]?.split("#", 1)[0]?.trim() ?? "";
      if (!rawInner) continue;
      const decoded = safeDecodeUriPath(rawInner).replace(/\\/gu, "/").trim();
      if (!PROTECTED_IMAGE_EXT_PATTERN.test(decoded)) continue;
      if (!decoded.includes("/")) {
        wikiBasenames.add(normalizeFileNameForCompare(decoded));
      }
      const normalized = normalizeDocImageTarget(rawInner, baseDir);
      if (normalized) relTargets.add(normalized);
    }
    // 3. 行内代码图片路径：`02_世界设定/角色/林青/xxx.png` 或 `xxx.png`
    for (const match of content.matchAll(INLINE_CODE_IMAGE_PATH_PATTERN)) {
      const normalized = normalizeDocImageTarget(match[1] ?? "", baseDir);
      if (normalized) relTargets.add(normalized);
    }
    // 4. Step 2 @token 显式映射（含表格纯相对路径与 → 写法）
    for (const mediaRel of extractDeclaredTokenFileLinks(content, doc.relPath).values()) {
      relTargets.add(mediaRel);
    }

    for (const relTarget of relTargets) {
      const absTarget = resolveSafeProjectRelativePath(projectRoot, relTarget);
      await addProtectedPath(globalProtectedPaths, absTarget);
    }
  }
}

function isProtectedByWikiBasename(
  projectRootReal: string,
  realFilePath: string,
  protectedStep2WikiBasenames: ReadonlySet<string>,
  protectedTransitionWikiBasenames: ReadonlySet<string>
): boolean {
  if (protectedStep2WikiBasenames.size === 0 && protectedTransitionWikiBasenames.size === 0) {
    return false;
  }
  const relPosix = toPosix(path.relative(projectRootReal, realFilePath));
  const relCompare = process.platform === "win32" ? relPosix.toLowerCase() : relPosix;
  const baseKey = normalizeFileNameForCompare(path.basename(realFilePath));
  const step2Prefix = (process.platform === "win32" ? settingMediaDirectory.toLowerCase() : settingMediaDirectory) + "/";
  if (relCompare.startsWith(step2Prefix) && protectedStep2WikiBasenames.has(baseKey)) {
    return true;
  }
  const transitionPrefix =
    (process.platform === "win32" ? TRANSITION_FRAMES_DIR.toLowerCase() : TRANSITION_FRAMES_DIR) + "/";
  if (relCompare.startsWith(transitionPrefix) && protectedTransitionWikiBasenames.has(baseKey)) {
    return true;
  }
  return false;
}

function eligible(candidate: MediaCandidateRecord, record: MediaRecord): boolean {
  if (candidate.reviewStatus !== "rejected") return false;
  if (candidate.selected) return false;
  if (record.currentSelection && sameMediaFileName(candidate.fileName, record.currentSelection)) return false;
  if (
    record.active_variants?.some(
      (variant) => variant.enabled && sameMediaFileName(variant.fileName, candidate.fileName)
    )
  ) {
    return false;
  }
  if (candidate.downloadStatus !== "downloaded") return false;
  return true;
}

async function pruneMediaFilesInner(
  projectRoot: string,
  dryRun: boolean,
  keepRecent: number
): Promise<MediaPruneResult> {
  const projectRootReal = (await fs.pathExists(projectRoot)) ? await fs.realpath(projectRoot) : projectRoot;

  // 1. Fail-closed：任何损坏/不可读/符号链接素材记录均中止清理（dry-run 与真实清理一致）
  const { records: allRecords, corruptFiles } = await listMediaRecordsWithDiagnostics(projectRoot);
  if (corruptFiles.length > 0) {
    const summary = corruptFiles.map((item) => `${item.relPath}（${item.reason}）`).join("；");
    throw new CorruptMediaRecordError(
      corruptFiles[0]!.filePath,
      `检测到 ${corruptFiles.length} 份损坏或不可读的素材记录，为防止误删受保护素材已中止清理：${summary}`
    );
  }

  // 2. Fail-closed：读取 .cranefilm/references.json（严格零写盘），损坏则中止清理
  const refsIndex = await readReferencesIndexReadOnly(projectRoot);
  if (!refsIndex.ok) {
    throw new CliUserError(
      `参考素材索引 .cranefilm/references.json 已损坏或不可读，为防止误删受保护参考素材已中止清理：${refsIndex.error}`,
      undefined,
      "references-index-corrupt"
    );
  }

  const globalProtectedPaths = new Set<string>();
  const protectedStep2WikiBasenames = new Set<string>();
  const protectedTransitionWikiBasenames = new Set<string>();
  const protectedFileNamesByRecord = new Map<string, Set<string>>();
  const protectedVersionsByRecord = new Map<string, Set<number>>();

  if (refsIndex.exists) {
    for (const item of refsIndex.items) {
      await addProtectedPath(globalProtectedPaths, resolveSafeProjectRelativePath(projectRoot, item.relativePath));
      if (Array.isArray(item.crops)) {
        for (const crop of item.crops) {
          if (crop && typeof crop === "object" && typeof (crop as { relativePath?: unknown }).relativePath === "string") {
            const cropAbs = resolveSafeProjectRelativePath(
              projectRoot,
              (crop as { relativePath: string }).relativePath
            );
            await addProtectedPath(globalProtectedPaths, cropAbs);
          }
        }
      }
    }
  }

  await collectProtectedDocumentImageLinks(
    projectRoot,
    globalProtectedPaths,
    protectedStep2WikiBasenames,
    protectedTransitionWikiBasenames
  );

  for (const record of allRecords) {
    const recPath = mediaRecordPath(record.identity);
    const protectedVersions = new Set(
      [...new Set(record.candidates.map((candidate) => candidate.version))]
        .sort((left, right) => right - left)
        .slice(0, keepRecent)
    );
    protectedVersionsByRecord.set(recPath, protectedVersions);
    const protectedNames = new Set<string>();
    for (const candidate of record.candidates) {
      const isProtected = !eligible(candidate, record) || protectedVersions.has(candidate.version);
      if (!isProtected) continue;
      protectedNames.add(normalizeFileNameForCompare(candidate.fileName));
      const resolvedPath = await resolveMediaFilePath(projectRoot, record.identity, candidate, record.candidates);
      await addProtectedPath(globalProtectedPaths, resolvedPath);
      const explicitTarget = resolveMediaCandidateFilePath(projectRoot, record, candidate);
      await addProtectedPath(globalProtectedPaths, explicitTarget?.absolutePath);
    }
    protectedFileNamesByRecord.set(recPath, protectedNames);
  }

  const items: MediaPruneItem[] = [];
  const skipped: string[] = [];

  for (const record of allRecords) {
    const recPath = mediaRecordPath(record.identity);
    const protectedVersions = protectedVersionsByRecord.get(recPath) ?? new Set<number>();
    const protectedNames = protectedFileNamesByRecord.get(recPath) ?? new Set<string>();
    const recordItems: MediaPruneItem[] = [];

    for (const candidate of record.candidates) {
      if (!eligible(candidate, record)) continue;
      if (protectedVersions.has(candidate.version)) {
        skipped.push(
          recPath + " " + formatMediaVersion(candidate.version) + "：最近轮次，按 --keep-recent 保留。"
        );
        continue;
      }
      if (protectedNames.has(normalizeFileNameForCompare(candidate.fileName))) {
        skipped.push(
          recPath + " " + candidate.fileName + "：与同记录受保护候选同名，跳过清理。"
        );
        continue;
      }
      const filePath = await resolveMediaFilePath(projectRoot, record.identity, candidate, record.candidates);
      if (!filePath || !(await fs.pathExists(filePath))) {
        skipped.push(recPath + " " + candidate.fileName + "：本地文件已不存在，跳过。");
        continue;
      }
      if (!isInsideProject(projectRoot, filePath)) {
        skipped.push(recPath + " " + candidate.fileName + "：路径不在项目内，跳过。");
        continue;
      }
      const realFile = await resolveRealFileStrictlyInsideProject(projectRoot, projectRootReal, filePath);
      if (!realFile) {
        skipped.push(recPath + " " + candidate.fileName + "：不是普通文件、是符号链接或真实路径不在项目内，跳过。");
        continue;
      }
      if (!isInsideControlledMediaDirectory(projectRootReal, realFile)) {
        skipped.push(
          recPath +
            " " +
            candidate.fileName +
            "：路径不在受控媒体目录（02_世界设定/、04_关键帧生成/、05_视频生成/、outputs/）内，跳过清理。"
        );
        continue;
      }
      if (!isPrunableMediaExtension(realFile)) {
        skipped.push(
          recPath + " " + candidate.fileName + "：扩展名不是允许清理的图片/视频媒体类型，跳过清理。"
        );
        continue;
      }
      if (
        globalProtectedPaths.has(normalizeForContainment(filePath)) ||
        globalProtectedPaths.has(normalizeForContainment(realFile)) ||
        isProtectedByWikiBasename(
          projectRootReal,
          realFile,
          protectedStep2WikiBasenames,
          protectedTransitionWikiBasenames
        )
      ) {
        skipped.push(
          recPath + " " + candidate.fileName + "：与受保护候选、参考库或设定文档引用的文件重合，跳过清理。"
        );
        continue;
      }
      recordItems.push({
        identity: record.identity,
        recordPath: recPath,
        candidate,
        filePath,
        relativePath: toPosix(path.relative(projectRoot, filePath)),
        reason: "已审不可用、未选用、非当前选用"
      });
    }

    if (recordItems.length === 0) continue;
    if (dryRun) {
      items.push(...recordItems);
      continue;
    }

    // 逐文件复核并隔离 unlink 异常（如 Windows 文件被播放器占用 EBUSY/EPERM）：
    // 仅将实际删除成功的候选写入 `pruned`，避免记录已标记清理但文件仍残留在盘上，也不中断后续记录清理。
    const prunedItemsForRecord: MediaPruneItem[] = [];
    for (const item of recordItems) {
      const realBeforeUnlink = await resolveRealFileStrictlyInsideProject(projectRoot, projectRootReal, item.filePath);
      if (
        !realBeforeUnlink ||
        !isInsideControlledMediaDirectory(projectRootReal, realBeforeUnlink) ||
        !isPrunableMediaExtension(realBeforeUnlink)
      ) {
        skipped.push(
          item.recordPath +
            " " +
            item.candidate.fileName +
            "：删除前复核发现不是普通文件、是符号链接、非媒体文件或不在受控媒体目录内，跳过删除。"
        );
        continue;
      }
      try {
        await fs.unlink(item.filePath);
        prunedItemsForRecord.push(item);
      } catch (error: unknown) {
        const code = (error as NodeJS.ErrnoException | null)?.code ?? "IO_ERROR";
        const detail = error instanceof Error ? error.message : String(error);
        skipped.push(
          item.recordPath +
            " " +
            item.candidate.fileName +
            `：删除失败（${code}：${detail}），保留原下载状态与文件并继续处理其余候选。`
        );
      }
    }

    if (prunedItemsForRecord.length === 0) continue;

    const prunedSet = new Set<MediaCandidateRecord>(prunedItemsForRecord.map((item) => item.candidate));
    const candidates = record.candidates.map((candidate) => {
      if (!prunedSet.has(candidate)) return candidate;
      const cleanedNote = "media prune 已清理本地文件，元数据与远端地址保留。";
      return {
        ...candidate,
        downloadStatus: "pruned" as const,
        note: candidate.note ? candidate.note + "；" + cleanedNote : cleanedNote
      };
    });
    await writeMediaRecord(projectRoot, {
      ...record,
      candidates,
      updatedAt: new Date().toISOString()
    });
    items.push(...prunedItemsForRecord);
  }

  return { dryRun, items, skipped };
}

/** 预览或执行废片清理；真实清理内置 project-write 跨进程写锁，dry-run 严格零写盘。 */
export async function pruneMediaFiles(args: PruneMediaFilesArgs): Promise<MediaPruneResult> {
  const projectRoot = path.resolve(args.projectRoot);
  const dryRun = args.dryRun === true;
  const keepRecent = args.keepRecentVersions ?? 0;
  if (!Number.isInteger(keepRecent) || keepRecent < 0) {
    throw new CliUserError("--keep-recent 需要非负整数。");
  }
  if (dryRun) {
    return pruneMediaFilesInner(projectRoot, true, keepRecent);
  }
  await assertNonSymlinkDirectoryIfExists(projectRoot, "Project root");
  return withProjectFileLock(projectRoot, "project-write", () =>
    pruneMediaFilesInner(projectRoot, false, keepRecent)
  );
}

export function renderMediaPruneSummary(result: MediaPruneResult): string {
  const lines = [
    result.dryRun ? "废片清理预览（未删除任何文件）：" : "废片清理完成："
  ];
  if (result.items.length === 0) {
    lines.push("- 没有符合清理条件的候选。");
  }
  for (const item of result.items) {
    lines.push(
      "- " +
        item.recordPath +
        " " +
        formatMediaVersion(item.candidate.version) +
        formatMediaCandidate(item.candidate.candidate) +
        "：" +
        item.relativePath +
        "（" +
        item.reason +
        "）"
    );
  }
  for (const line of result.skipped) {
    lines.push("- 跳过：" + line);
  }
  lines.push("- 清理后候选下载状态为「已清理（未本地保留）」；审核结论、选用状态、哈希与远端记录保持不变。");
  if (result.dryRun) {
    lines.push("- 这是预览：没有删除文件，也没有改写素材记录。");
  }
  return lines.join("\n");
}
