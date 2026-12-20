/**
 * 废弃大文件安全瘦身（media prune）。
 *
 * 只清理「已审不可用（rejected）且未选用、也不是当前选用」的本地文件。
 * 候选元数据、提示词记录、远端地址与哈希全部保留，下载状态改为「已清理（未本地保留）」，
 * 既不误报缺文件，也不丢失历史。真实删除需要显式确认；dry-run 只读不写。
 */
import fs from "fs-extra";
import path from "node:path";

import { CliUserError } from "./cli-errors.js";
import { assertNoSymlinkInsideRoot } from "./fs-utils.js";
import {
  formatMediaCandidate,
  formatMediaVersion,
  listMediaRecords,
  mediaRecordPath,
  resolveMediaFilePath,
  writeMediaRecord,
  type MediaCandidateRecord,
  type MediaIdentity,
  type MediaRecord
} from "./media-records.js";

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

async function isStrictlyInsideRealProject(
  projectRoot: string,
  projectRootReal: string,
  filePath: string
): Promise<boolean> {
  try {
    await assertNoSymlinkInsideRoot(projectRoot, filePath, "待清理媒体文件");
    const stat = await fs.lstat(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) return false;
    const realFile = normalizeForContainment(await fs.realpath(filePath));
    const realRoot = normalizeForContainment(projectRootReal);
    const prefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
    return realFile !== realRoot && realFile.startsWith(prefix);
  } catch {
    return false;
  }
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
  if (candidate.downloadStatus === "pruned") return false;
  return true;
}

function candidatePruneKey(candidate: Pick<MediaCandidateRecord, "version" | "candidate">): string {
  return `${candidate.version}:${candidate.candidate}`;
}

/** 预览或执行废片清理；返回可追溯的清理清单。 */
export async function pruneMediaFiles(args: PruneMediaFilesArgs): Promise<MediaPruneResult> {
  const projectRoot = path.resolve(args.projectRoot);
  const projectRootReal = (await fs.pathExists(projectRoot)) ? await fs.realpath(projectRoot) : projectRoot;
  const dryRun = args.dryRun === true;
  const keepRecent = args.keepRecentVersions ?? 0;
  if (!Number.isInteger(keepRecent) || keepRecent < 0) {
    throw new CliUserError("--keep-recent 需要非负整数。");
  }

  const allRecords = await listMediaRecords(projectRoot);
  const globalProtectedPaths = new Set<string>();
  const protectedFileNamesByRecord = new Map<string, Set<string>>();
  const protectedVersionsByRecord = new Map<string, Set<number>>();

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
      if (resolvedPath) {
        globalProtectedPaths.add(normalizeForContainment(resolvedPath));
      }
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
      if (globalProtectedPaths.has(normalizeForContainment(filePath))) {
        skipped.push(
          recPath + " " + candidate.fileName + "：与受保护候选指向同一文件路径，跳过清理。"
        );
        continue;
      }
      if (!isInsideProject(projectRoot, filePath)) {
        skipped.push(recPath + " " + candidate.fileName + "：路径不在项目内，跳过。");
        continue;
      }
      if (!(await isStrictlyInsideRealProject(projectRoot, projectRootReal, filePath))) {
        skipped.push(recPath + " " + candidate.fileName + "：不是普通文件、是符号链接或真实路径不在项目内，跳过。");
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
    items.push(...recordItems);
    if (dryRun) continue;

    // 先写记录再删文件：中途失败时最坏是「已清理但文件还在」，不会反过来误报缺文件。
    const toPrune = new Set(recordItems.map((item) => candidatePruneKey(item.candidate)));
    const candidates = record.candidates.map((candidate) => {
      if (!toPrune.has(candidatePruneKey(candidate))) return candidate;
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
    for (const item of recordItems) {
      if (!(await isStrictlyInsideRealProject(projectRoot, projectRootReal, item.filePath))) {
        skipped.push(item.recordPath + " " + item.candidate.fileName + "：删除前复核发现不是普通文件、是符号链接或真实路径不在项目内，跳过删除。");
        continue;
      }
      await fs.unlink(item.filePath);
    }
  }

  return { dryRun, items, skipped };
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
