import { createHash, randomUUID } from "node:crypto";
import fs from "fs-extra";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { CONTENT_ROOT_DIRECTORY, SETTING_CATEGORY_DIR_NAMES, researchStepEnabled } from "./constants.js";
import {
  assembleContentTree,
  collectLockedPromptOverrides,
  readShotOverridesForAssemble
} from "./content-assemble.js";
import { storyboardIdFromFileName } from "./content-tree.js";
import { checkProjectFreshness } from "./doctor.js";
import {
  assertExistingNonSymlinkDirectory,
  assertNoSymlinkInsideRoot,
  compareCodePoints,
  isStrictlyInsidePath
} from "./fs-utils.js";
import { readProjectConfig } from "./project-config.js";
import { PROJECT_REVIEW_LOCK_REL_PATH, withProjectFileLock } from "./project-file-lock.js";
import { lintProjectPrompts } from "./prompt-linter.js";
import {
  assertSafeAnnotationWriteTargetsUnlocked,
  commitReviewAnnotationsUnlocked,
  normalizeAnnotationIds,
  planResolveAnnotationsForPushUnlocked,
  readReviewAnnotations,
  reopenAnnotationsForRevertedBatch,
  ReviewAnnotationError,
  REVISION_ANNOTATION_REL_PATH
} from "./review-annotations.js";
import {
  classifyAutoSummaryFile,
  extractManualTextOutsideAutoBlocks,
  verifyAutoSummaryFileSafety,
  type AutoSummaryFileClassification,
  type AutoSummarySafetyCheckResult,
  type AutoSummaryTier,
  type ExtractManualTextResult
} from "./review-auto-summary.js";
import {
  assessFilePartialCapability,
  computeFileFieldDiffs,
  computePartialFieldMerge,
  diffMarkdownFields,
  extractMarkdownFields,
  extractMarkdownFieldSpans,
  isTechnicalFingerprintLabel,
  MAX_PARTIAL_REVIEW_TEXT_BYTES,
  type AutoBlockLineRange,
  type ExternalReviewChangeType,
  type ExternalReviewFieldDiff,
  type ExternalReviewPartialDetail,
  type FilePartialCapability,
  type MarkdownFieldKind,
  type MarkdownFieldSpan,
  type ParsedMarkdownDocument,
  type ParsedMarkdownField,
  type PartialFieldMergeErrorCode,
  type PartialFieldMergeResult,
  type PartialFieldMergeSelection,
  type StructuralHeadingLine
} from "./review-partial.js";
import type { Ide } from "./types.js";
import { verifyProject } from "./verify.js";

export {
  assessFilePartialCapability,
  computeFileFieldDiffs,
  computePartialFieldMerge,
  diffMarkdownFields,
  extractMarkdownFields,
  extractMarkdownFieldSpans,
  isTechnicalFingerprintLabel,
  MAX_PARTIAL_REVIEW_TEXT_BYTES,
  type AutoBlockLineRange,
  type ExternalReviewChangeType,
  type ExternalReviewFieldDiff,
  type ExternalReviewPartialDetail,
  type FilePartialCapability,
  type MarkdownFieldKind,
  type MarkdownFieldSpan,
  type ParsedMarkdownDocument,
  type ParsedMarkdownField,
  type PartialFieldMergeErrorCode,
  type PartialFieldMergeResult,
  type PartialFieldMergeSelection,
  type StructuralHeadingLine
};

export {
  ANNOTATIONS_MANAGED_END,
  ANNOTATIONS_MANAGED_START,
  AVW_REVIEW_ANNOTATIONS_REL_PATH,
  buildAdaptiveCodeFence,
  createReviewAnnotation,
  formatAnnotationClipboardText,
  isReviewAnnotationError,
  LEGACY_NOTES_HEADING,
  listReviewAnnotations,
  normalizeAnnotationIds,
  readReviewAnnotations,
  reopenAnnotationsForRevertedBatch,
  resolveAnnotationsForPush,
  ReviewAnnotationError,
  REVISION_ANNOTATION_REL_PATH,
  toSafeInlineCode,
  updateReviewAnnotationStatus,
  type CreateReviewAnnotationInput,
  type CreateReviewAnnotationResult,
  type ListReviewAnnotationsResult,
  type ReadReviewAnnotationsResult,
  type ReopenAnnotationsForRevertedBatchResult,
  type ResolveAnnotationsForPushResult,
  type ReviewAnnotationErrorCode,
  type ReviewAnnotationRecord,
  type ReviewAnnotationsFile,
  type ReviewAnnotationStatus,
  type UpdateReviewAnnotationStatusInput,
  type UpdateReviewAnnotationStatusResult
} from "./review-annotations.js";

export {
  classifyAutoSummaryFile,
  extractManualTextOutsideAutoBlocks,
  verifyAutoSummaryFileSafety,
  type AutoSummaryFileClassification,
  type AutoSummarySafetyCheckResult,
  type AutoSummaryTier,
  type ExtractManualTextResult
};

export const AVW_REVIEW_BASELINE_REL_DIR = ".cranefilm/review-baseline";
export const AVW_REVIEW_BASELINE_MANIFEST_REL_PATH = ".cranefilm/review-baseline/manifest.json";
export const AVW_REVIEW_BASELINE_FILES_REL_DIR = ".cranefilm/review-baseline/files";
export const AVW_REVIEW_QUEUE_REL_DIR = ".cranefilm/review-queue";
export const AVW_REVIEW_ARCHIVE_REL_DIR = ".cranefilm/review-queue/archive";
export const AVW_REVIEW_LOCK_REL_PATH = PROJECT_REVIEW_LOCK_REL_PATH;
export const UNPUSHED_BATCH_ID = "__unpushed__";
export const MAX_REVIEW_TEXT_BYTES = 1024 * 1024;
export const DEFAULT_RESOLVED_BATCH_KEEP_RECENT = 50;
export const DEFAULT_RESOLVED_PAGE_LIMIT = 20;
export const MAX_RESOLVED_PAGE_LIMIT = 200;
const LARGE_FILE_PREVIEW_CHARS = 4000;

const EXCLUDED_DIR_NAMES = new Set([
  "_媒体",
  "_衔接帧",
  "已迁移",
  ".cranefilm",
  ".git",
  "导出",
  "node_modules",
  "_views",
  ".obsidian",
  ".tmp"
]);
const EXCLUDED_DIR_NAMES_LOWER = new Set([...EXCLUDED_DIR_NAMES].map((name) => name.toLowerCase()));
const RESEARCH_RAW_EXCLUDED_DIR_NAMES_LOWER = new Set([
  "raw",
  "media",
  "full-comments",
  "browser-profile",
  "cookies"
]);

const TOP_LEVEL_FORMAL_DIRS = ["01_概念策划", "04_关键帧生成", "05_视频生成", "06_执行计划", "07_发布物料"] as const;
const TOP_LEVEL_FORMAL_DIRS_LOWER = new Set(TOP_LEVEL_FORMAL_DIRS.map((dir) => dir.toLowerCase()));
const RECURSIVE_FORMAL_DIRS = ["02_世界设定", "03_分镜与镜头"] as const;
const RECURSIVE_FORMAL_DIRS_LOWER = new Set(RECURSIVE_FORMAL_DIRS.map((dir) => dir.toLowerCase()));
const ROOT_FORMAL_FILES = ["project.config.yaml", "deviations.yaml"] as const;
const ROOT_FORMAL_FILES_LOWER = new Set(ROOT_FORMAL_FILES.map((file) => file.toLowerCase()));
const SAFE_BATCH_ID_RE = /^[A-Za-z0-9._-]+$/u;

export interface ReviewBaselineFileEntry {
  sha256: string;
  bytes: number;
  updatedAt: string;
}

export interface ReviewBaselineManifest {
  version: 1;
  initializedAt: string;
  updatedAt: string;
  files: Record<string, ReviewBaselineFileEntry>;
}

export type ExternalReviewFileResolution = "kept" | "reverted" | "superseded" | "dismissed" | "partially-kept";

export interface ExternalReviewFileEntry {
  relPath: string;
  changeType: ExternalReviewChangeType;
  baselineSha256: string | null;
  currentSha256: string | null;
  groupNote?: string;
  renamedFrom?: string;
  renamedTo?: string;
  fieldDiffs: ExternalReviewFieldDiff[];
  lineDiffSummary: { added: number; removed: number };
  resolution?: ExternalReviewFileResolution;
  resolutionReason?: string;
  resolvedAt?: string;
  partialDetail?: ExternalReviewPartialDetail;
}

export interface LockedOverrideConflictItem {
  shotId: string;
  relPaths: string[];
  lockedKeyframeIds: string[];
  videoPromptLocked: boolean;
  reason: string;
}

export interface ExternalReviewBatchChecks {
  verifyIssueCount: number;
  verifyIssues: Array<{ code: string; message: string; path?: string }>;
  lintWarningCount: number;
  lintWarnings: Array<{ code: string; message: string; path?: string }>;
  staleCount: number;
  staleItems: Array<{ relPath: string; reason: string }>;
  lockedOverrideConflictCount?: number;
  lockedOverrideConflicts?: LockedOverrideConflictItem[];
}

export interface ExternalReviewBatch {
  schemaVersion: 1;
  batchId: string;
  source: "external-push" | "unpushed-catchall";
  status: "pending" | "resolved";
  createdAt: string;
  resolvedAt?: string;
  title: string;
  summary: string;
  groupNote?: string;
  resolvedAnnotationIds?: string[];
  checks: ExternalReviewBatchChecks;
  files: ExternalReviewFileEntry[];
}

export interface ReviewBaselineInitResult {
  manifest: ReviewBaselineManifest;
  initialized: boolean;
  fileCount: number;
  manifestRelPath: string;
}

export interface ReviewBaselineStatusSummary {
  baselineStatus: "ready" | "missing";
  baselineFileCount?: number;
  baselineInitializedAt?: string;
}

export interface InitReviewBaselineResult extends ReviewBaselineInitResult {
  alreadyInitialized: boolean;
}

export interface RealignAutoSummaryReviewFilesInput {
  batchId: string;
  relPaths?: string[];
}

export interface RealignAutoSummaryFileOutcome {
  relPath: string;
  tier: AutoSummaryTier;
  label: string;
  status: "updated" | "unchanged" | "matches-baseline";
  previousSha256: string | null;
  currentSha256: string | null;
}

export interface RealignAutoSummaryReviewFilesResult {
  batchId: string;
  realignedRelPaths: string[];
  matchesBaselineRelPaths: string[];
  files: RealignAutoSummaryFileOutcome[];
  batchUpdated: boolean;
}

export interface ArchiveResolvedReviewBatchesOptions {
  keepRecent?: number;
}

export interface ArchiveResolvedReviewBatchesResult {
  archivedCount: number;
  archivedBatchIds: string[];
  remainingResolvedCount: number;
  archivePaths: string[];
}

export interface ListReviewQueueOptions {
  resolvedLimit?: number;
  resolvedOffset?: number;
}

export interface ReviewQueuePageResult {
  pendingBatches: ExternalReviewBatch[];
  resolvedBatches: ExternalReviewBatch[];
  resolvedTotalCount: number;
  resolvedHasMore: boolean;
  archivedCount: number;
  baselineStatus: "ready" | "missing";
  baselineFileCount?: number;
  baselineInitializedAt?: string;
}

export interface PushReviewBatchOptions {
  projectRoot: string;
  title: string;
  summary: string;
  groupNote?: string;
  resolves?: string[];
  pack?: string;
  ide?: Ide;
}

export interface PushReviewBatchResult {
  batch: ExternalReviewBatch;
  batchRelPath: string;
  baselineInitialized: boolean;
  warning?: string;
  resolvedAnnotationIds?: string[];
  annotationWarnings?: string[];
}

export interface AcceptReviewFilesInput {
  batchId: string;
  relPaths: string[];
}

export interface AcceptReviewFilesResult {
  acceptedRelPaths: string[];
  updatedBatchIds: string[];
  resolvedBatchIds: string[];
}

export interface RevertReviewFilesInput {
  batchId: string;
  relPaths: string[];
}

export interface RevertReviewFilesResult {
  revertedRelPaths: string[];
  reassembled: boolean;
  reassembleWarning?: string;
  updatedBatchIds: string[];
  resolvedBatchIds: string[];
  reopenedAnnotationIds?: string[];
}

export interface DismissReviewFilesInput {
  batchId: string;
  relPaths?: string[];
  reason?: string;
}

export interface DismissReviewFilesResult {
  batchId: string;
  dismissedRelPaths: string[];
  batchResolved: boolean;
  reopenedAnnotationIds?: string[];
}

export interface ApplyPartialReviewFileInput {
  batchId: string;
  relPath: string;
  keepFieldKeys: string[];
  revertFieldKeys: string[];
  expectedBaselineSha256?: string | null;
  expectedDiskSha256?: string | null;
}

export interface ApplyPartialReviewFileResult {
  batchId: string;
  relPath: string;
  mode: "partially-kept" | "kept" | "reverted";
  keptFieldKeys: string[];
  revertedFieldKeys: string[];
  reassembled: boolean;
  reassembleWarning?: string;
  syncedAutoPreviewRelPaths?: string[];
  updatedBatchIds: string[];
  resolvedBatchIds: string[];
  reopenedAnnotationIds?: string[];
}

export type SafeProjectPathResult =
  | { ok: true; relPosixPath: string; absolutePath: string }
  | { ok: false; reason: string };

export type ReviewQueueErrorCode =
  | "path-refused"
  | "non-formal-path"
  | "non-file-target"
  | "review-batch-required"
  | "review-batch-not-found"
  | "review-file-not-in-batch"
  | "review-file-already-resolved"
  | "review-file-drifted"
  | "review-baseline-missing"
  | "review-baseline-corrupt"
  | "review-snapshot-missing"
  | "review-invalid-argument"
  | "review-partial-merge-conflict"
  | "review-partial-not-capable"
  | "review-partial-invalid-selection"
  | "review-auto-summary-unsupported"
  | "review-auto-summary-assemble-failed"
  | "content-summary-manual-drift";

export interface ReviewFileDriftDetail {
  relPath: string;
  expectedSha256: string | null;
  actualSha256: string | null;
  expectedBaselineSha256?: string | null;
  actualBaselineSha256?: string | null;
  expectedChangeType?: "added" | "modified" | "deleted";
  autoSummaryTier?: AutoSummaryTier;
  autoSummaryLabel?: string;
}

export interface ReviewQueueErrorDetails {
  batchId?: string;
  relPaths?: string[];
  driftedFiles?: ReviewFileDriftDetail[];
  autoSummaryRealignable?: boolean;
  driftedAutoSummaryPaths?: string[];
  manualDriftRelPaths?: string[];
}

export class ReviewQueueError extends Error {
  readonly code: ReviewQueueErrorCode;
  readonly httpStatus: 400 | 409 | 500;
  readonly details?: ReviewQueueErrorDetails;

  constructor(
    code: ReviewQueueErrorCode,
    httpStatus: 400 | 409 | 500,
    message: string,
    details?: ReviewQueueErrorDetails
  ) {
    super(message);
    this.name = "ReviewQueueError";
    this.code = code;
    this.httpStatus = httpStatus;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

export function isReviewQueueError(error: unknown): error is ReviewQueueError {
  if (error instanceof ReviewQueueError) return true;
  if (!error || typeof error !== "object") return false;
  const candidate = error as { name?: unknown; code?: unknown; httpStatus?: unknown; message?: unknown };
  return (
    candidate.name === "ReviewQueueError" &&
    typeof candidate.code === "string" &&
    (candidate.httpStatus === 400 || candidate.httpStatus === 409) &&
    typeof candidate.message === "string"
  );
}

function normalizePosix(value: string): string {
  return value.replace(/\\/gu, "/").replace(/\/+/gu, "/").replace(/^\.\//u, "");
}

const TRACKED_SHOT_DIR_RE = /^(?:镜头|shot)[-_ ]?(\d{1,4})([a-z])?(?:[_-].*)?$/iu;
const TRACKED_SHOT_FILE_RE = /^(?:00_)?(?:镜头|shot)[-_ ]?(\d{1,4})([a-z])?(?:[_-].*)?$/iu;

/**
 * 从受追踪的 `03_分镜与镜头/` 相对路径提取标准镜头编号（如 `shot-001`、`shot-007a`）。
 *
 * 同时覆盖：
 * - 四级内容树目录：`03_分镜与镜头/场-001/镜头组-001/镜头-001_短标题/分镜-01.md`、`00_镜头-001.md`
 * - 单文件镜头：`03_分镜与镜头/场-001/镜头组-001/镜头-001_短标题.md`、`03_分镜与镜头/镜头组-001/镜头-001.md`
 * 场总览、镜头组总览、顶层总表及非 `03_分镜与镜头/` 路径一律返回 `undefined`。
 */
export function extractShotIdFromTrackedRelPath(relPath: string): string | undefined {
  const withoutAnchor = relPath.includes("#") ? relPath.slice(0, relPath.indexOf("#")) : relPath;
  const norm = normalizePosix(withoutAnchor.trim());
  const segments = norm.split("/").filter((seg) => seg.length > 0);
  if (segments.length < 2 || segments[0] !== CONTENT_ROOT_DIRECTORY) {
    return undefined;
  }

  const leaf = segments[segments.length - 1] ?? "";
  if (!isMarkdownFileName(leaf)) {
    return undefined;
  }

  for (let idx = 1; idx < segments.length - 1; idx += 1) {
    const matched = segments[idx]!.match(TRACKED_SHOT_DIR_RE);
    if (matched?.[1]) {
      const num = String(Number.parseInt(matched[1], 10)).padStart(3, "0");
      const suffix = (matched[2] ?? "").toLowerCase();
      return `shot-${num}${suffix}`;
    }
  }

  const leafBase = leaf.replace(/\.md$/iu, "");
  const leafMatched = leafBase.match(TRACKED_SHOT_FILE_RE);
  if (leafMatched?.[1]) {
    const num = String(Number.parseInt(leafMatched[1], 10)).padStart(3, "0");
    const suffix = (leafMatched[2] ?? "").toLowerCase();
    return `shot-${num}${suffix}`;
  }
  return undefined;
}

async function detectLockedOverrideConflictsForFiles(
  projectRoot: string,
  files: readonly ExternalReviewFileEntry[]
): Promise<LockedOverrideConflictItem[]> {
  const relPathsByShotId = new Map<string, Set<string>>();
  for (const file of files) {
    const shotId = extractShotIdFromTrackedRelPath(file.relPath);
    if (!shotId) continue;
    const set = relPathsByShotId.get(shotId) ?? new Set<string>();
    set.add(file.relPath);
    relPathsByShotId.set(shotId, set);
  }
  if (relPathsByShotId.size === 0) {
    return [];
  }

  const overrides = await readShotOverridesForAssemble(projectRoot);
  const lockedSummaries = collectLockedPromptOverrides(overrides, {
    filterShotIds: new Set(relPathsByShotId.keys())
  });
  if (lockedSummaries.length === 0) {
    return [];
  }

  return lockedSummaries.map((item) => {
    const parts: string[] = [];
    if (item.lockedKeyframeIds.length > 0) {
      parts.push(`关键帧（${item.lockedKeyframeIds.join("、")}）`);
    }
    if (item.videoPromptLocked) {
      parts.push("视频提示词");
    }
    return {
      shotId: item.shotId,
      relPaths: [...(relPathsByShotId.get(item.shotId) ?? [])].sort(),
      lockedKeyframeIds: item.lockedKeyframeIds,
      videoPromptLocked: item.videoPromptLocked,
      reason: `该镜头的${parts.join("和")}已在桌面端手工锁定，本次分镜改动不会自动覆盖锁定文案，请在桌面端核对合并或解锁。`
    };
  });
}

function attachLockedOverrideConflicts(
  checks: ExternalReviewBatchChecks,
  conflicts: LockedOverrideConflictItem[]
): ExternalReviewBatchChecks {
  if (conflicts.length === 0) {
    return checks;
  }
  return {
    ...checks,
    lockedOverrideConflictCount: conflicts.length,
    lockedOverrideConflicts: conflicts
  };
}

function normalizeCompare(target: string): string {
  return process.platform === "win32" ? target.toLowerCase() : target;
}

function isInsideOrSame(parentResolved: string, childResolved: string): boolean {
  const parentNorm = normalizeCompare(path.resolve(parentResolved));
  const childNorm = normalizeCompare(path.resolve(childResolved));
  if (parentNorm === childNorm) return true;
  const rel = path.relative(parentNorm, childNorm);
  return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export function sha256Buffer(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

function sha256ReviewContent(content: Buffer): string {
  if (content.byteLength <= MAX_REVIEW_TEXT_BYTES && !isBinaryBuffer(content)) {
    return sha256Buffer(normalizeTextForDiff(content.toString("utf8")));
  }
  return sha256Buffer(content);
}

function isNormalizedTextEqual(a: Buffer | null, b: Buffer | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  if (a.equals(b)) return true;
  if (isBinaryBuffer(a) || isBinaryBuffer(b)) return false;
  if (a.byteLength > MAX_REVIEW_TEXT_BYTES || b.byteLength > MAX_REVIEW_TEXT_BYTES) return false;
  return normalizeTextForDiff(a.toString("utf8")) === normalizeTextForDiff(b.toString("utf8"));
}

/**
 * 安全解析项目内相对路径，拦截 `..`、盘符/UNC/绝对路径、空字节及逃逸项目根目录的符号链接。
 */
export async function safeResolveProjectPath(projectRoot: string, relPath: string): Promise<SafeProjectPathResult> {
  const trimmed = relPath.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: "relPath 不能为空。" };
  }
  if (trimmed.includes("\0")) {
    return { ok: false, reason: "relPath 包含非法空字节。" };
  }
  if (path.isAbsolute(trimmed) || /^[A-Za-z]:/u.test(trimmed) || trimmed.startsWith("/") || trimmed.startsWith("\\")) {
    return { ok: false, reason: `relPath 必须是项目内的相对路径（收到：${trimmed}）。` };
  }

  const normalizedPosix = normalizePosix(trimmed);
  const segments = normalizedPosix.split("/").filter((seg) => seg.length > 0);
  if (segments.length === 0 || segments.some((seg) => seg === "." || seg === "..")) {
    return { ok: false, reason: `relPath 包含非法路径段：${trimmed}` };
  }

  const resolvedRoot = path.resolve(projectRoot);
  const resolvedTarget = path.resolve(resolvedRoot, ...segments);
  if (resolvedTarget === resolvedRoot || !isInsideOrSame(resolvedRoot, resolvedTarget)) {
    return { ok: false, reason: `relPath 逃逸出项目根目录：${trimmed}` };
  }

  const rootExists = await fs.pathExists(resolvedRoot);
  if (rootExists) {
    const realRoot = await fs.realpath(resolvedRoot);
    let cursor = resolvedRoot;
    let deepestExisting = resolvedRoot;
    for (let i = 0; i < segments.length; i += 1) {
      cursor = path.join(cursor, segments[i]!);
      try {
        const stat = await fs.lstat(cursor);
        if (stat.isSymbolicLink()) {
          const linkReal = await fs.realpath(cursor).catch(() => null);
          if (!linkReal || !isInsideOrSame(realRoot, linkReal)) {
            return { ok: false, reason: `路径包含越界符号链接：${trimmed}` };
          }
        }
        if (i < segments.length - 1) {
          deepestExisting = cursor;
        }
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
          break;
        }
        throw err;
      }
    }
    const realDeepest = await fs.realpath(deepestExisting).catch(() => null);
    if (!realDeepest || !isInsideOrSame(realRoot, realDeepest)) {
      return { ok: false, reason: `路径解析后越出项目根目录：${trimmed}` };
    }
  }

  return { ok: true, relPosixPath: segments.join("/"), absolutePath: resolvedTarget };
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function withReviewFileLock<T>(
  projectRoot: string,
  options: { createAvwIfMissing?: boolean },
  fn: () => Promise<T>
): Promise<T> {
  return withProjectFileLock(projectRoot, "review-queue", fn, {
    createAvwIfMissing: options.createAvwIfMissing === true
  });
}

async function assertSafeWriteTarget(resolvedTarget: string, allowedRoot?: string): Promise<void> {
  const stopDirs = new Set<string>([
    normalizeCompare(path.resolve(os.tmpdir())),
    ...(os.homedir() ? [normalizeCompare(path.resolve(os.homedir()))] : [])
  ]);
  if (allowedRoot !== undefined) {
    const resolvedRoot = path.resolve(allowedRoot);
    if (!isInsideOrSame(resolvedRoot, resolvedTarget)) {
      throw new Error(`目标写入路径越出允许根目录：${resolvedTarget}`);
    }
    const rootStat = await fsp.lstat(resolvedRoot).catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
      throw err;
    });
    if (rootStat?.isSymbolicLink()) {
      throw new Error(`项目根目录为符号链接，已拒绝写入：${resolvedRoot}`);
    }
    if (rootStat) {
      const realRoot = await fsp.realpath(resolvedRoot);
      const rel = path.relative(resolvedRoot, resolvedTarget);
      const segments = rel.split(path.sep).filter((seg) => seg.length > 0);
      let cursor = resolvedRoot;
      let deepestExisting = resolvedRoot;
      for (let idx = 0; idx < segments.length; idx += 1) {
        cursor = path.join(cursor, segments[idx]!);
        const isLast = idx === segments.length - 1;
        const st = await fsp.lstat(cursor).catch((err: unknown) => {
          if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
          throw err;
        });
        if (st !== null) {
          if (st.isSymbolicLink()) {
            throw new Error(`目标写入路径包含符号链接或联接点，已拒绝写入：${cursor}`);
          }
          if (isLast && st.isDirectory()) {
            throw new Error(`目标写入路径是目录而非文件，已拒绝写入：${cursor}`);
          }
          if (!isLast) {
            deepestExisting = cursor;
          }
        }
      }
      const realParent = await fsp.realpath(deepestExisting);
      if (!isInsideOrSame(realRoot, realParent)) {
        throw new Error(`目标父目录解析后越出项目根目录：${resolvedTarget}`);
      }
    }
    return;
  }

  const targetStat = await fsp.lstat(resolvedTarget).catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw err;
  });
  if (targetStat?.isSymbolicLink()) {
    throw new Error(`目标写入路径为符号链接，已拒绝写入：${resolvedTarget}`);
  }
  if (targetStat?.isDirectory()) {
    throw new Error(`目标写入路径是目录而非文件，已拒绝写入：${resolvedTarget}`);
  }
  let cursor = path.dirname(resolvedTarget);
  for (let depth = 0; depth < 8; depth += 1) {
    const parent = path.dirname(cursor);
    if (parent === cursor || stopDirs.has(normalizeCompare(cursor))) break;
    const st = await fsp.lstat(cursor).catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
      throw err;
    });
    if (st?.isSymbolicLink()) {
      throw new Error(`目标父目录包含符号链接，已拒绝写入：${cursor}`);
    }
    cursor = parent;
  }
}

async function renameWithWindowsRetry(tmpPath: string, targetPath: string): Promise<void> {
  const retryDelays = [20, 40, 80, 160, 250];
  for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
    try {
      await fsp.rename(tmpPath, targetPath);
      return;
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      const retryable = code === "EPERM" || code === "EBUSY" || code === "EACCES";
      if (!retryable || attempt === retryDelays.length) {
        throw error;
      }
      await delayMs(retryDelays[attempt]!);
    }
  }
}

async function atomicWriteUtf8(targetPath: string, content: string | Buffer, allowedRoot?: string): Promise<void> {
  const resolvedTarget = path.resolve(targetPath);
  await assertSafeWriteTarget(resolvedTarget, allowedRoot);
  const dir = path.dirname(resolvedTarget);
  await fsp.mkdir(dir, { recursive: true });
  const buffer = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  const tmpPath = path.join(dir, `.${path.basename(resolvedTarget)}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`);
  let handle: fsp.FileHandle | null = null;
  try {
    handle = await fsp.open(tmpPath, "wx", 0o666);
    let offset = 0;
    while (offset < buffer.length) {
      const written = await handle.write(buffer, offset, buffer.length - offset);
      offset += written.bytesWritten;
    }
    await handle.sync();
    await handle.close();
    handle = null;
    await renameWithWindowsRetry(tmpPath, resolvedTarget);
  } catch (error) {
    if (handle !== null) {
      await handle.close().catch(() => undefined);
    }
    await fsp.unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

function isMarkdownFileName(fileName: string): boolean {
  return /\.md$/iu.test(fileName);
}

function isHiddenOrExcludedSegment(segment: string): boolean {
  if (segment.startsWith(".")) return true;
  return EXCLUDED_DIR_NAMES.has(segment) || EXCLUDED_DIR_NAMES_LOWER.has(segment.toLowerCase());
}

function isExcludedPath(relPosix: string): boolean {
  const segments = relPosix.split("/").filter((seg) => seg.length > 0);
  if (segments.some((seg) => isHiddenOrExcludedSegment(seg))) {
    return true;
  }
  if (
    segments.length >= 4 &&
    segments[0] === "00_前期研究" &&
    segments[1] === "_资料库" &&
    segments.slice(2, -1).some((seg) => RESEARCH_RAW_EXCLUDED_DIR_NAMES_LOWER.has(seg.toLowerCase()))
  ) {
    return true;
  }
  return false;
}

export function isTrackedFormalRelPath(relPath: string, includeResearch = true): boolean {
  const norm = normalizePosix(relPath);
  if (!norm || isExcludedPath(norm)) {
    return false;
  }
  const normLower = norm.toLowerCase();
  const parts = norm.split("/").filter((seg) => seg.length > 0);
  if (parts.length === 1) {
    return ROOT_FORMAL_FILES_LOWER.has(normLower);
  }
  const topLower = (parts[0] ?? "").toLowerCase();
  const leaf = parts[parts.length - 1] ?? "";
  if (!isMarkdownFileName(leaf)) {
    return false;
  }
  if (parts.length === 2 && (TOP_LEVEL_FORMAL_DIRS_LOWER.has(topLower) || (includeResearch && topLower === "00_前期研究"))) {
    return true;
  }
  if (parts.length >= 2 && RECURSIVE_FORMAL_DIRS_LOWER.has(topLower)) {
    return true;
  }
  if (parts.length >= 3 && topLower === "06_执行计划" && (parts[1] ?? "").toLowerCase() === "包装物料") {
    return true;
  }
  if (includeResearch && parts.length >= 3 && topLower === "00_前期研究" && (parts[1] ?? "").toLowerCase() === "_资料库") {
    return true;
  }
  return false;
}

async function listTopLevelMarkdown(projectRoot: string, dirRel: string): Promise<string[]> {
  const absDir = path.join(projectRoot, dirRel);
  if (!(await fs.pathExists(absDir))) {
    return [];
  }
  const entries = await fs.readdir(absDir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    if (entry.isFile() && isMarkdownFileName(entry.name)) {
      results.push(`${dirRel}/${entry.name}`);
    }
  }
  return results.sort();
}

async function listRecursiveMarkdown(
  projectRoot: string,
  rootRel: string,
  extraExcludedDirsLower?: ReadonlySet<string>
): Promise<string[]> {
  const absRoot = path.join(projectRoot, ...rootRel.split("/"));
  try {
    await assertNoSymlinkInsideRoot(projectRoot, absRoot, "审阅扫描目录");
  } catch {
    return [];
  }
  const rootStat = await fs.lstat(absRoot).catch(() => null);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return [];
  }
  const results: string[] = [];
  async function walk(currentAbs: string, currentRel: string): Promise<void> {
    const entries = await fs.readdir(currentAbs, { withFileTypes: true });
    for (const entry of entries) {
      if (isHiddenOrExcludedSegment(entry.name)) continue;
      if (extraExcludedDirsLower?.has(entry.name.toLowerCase())) continue;
      if (entry.isSymbolicLink()) continue;
      const nextRel = `${currentRel}/${entry.name}`;
      const nextAbs = path.join(currentAbs, entry.name);
      if (entry.isDirectory()) {
        await walk(nextAbs, nextRel);
      } else if (entry.isFile() && isMarkdownFileName(entry.name)) {
        results.push(nextRel);
      }
    }
  }
  await walk(absRoot, rootRel);
  return results.sort();
}

async function listTrackedFormalFilesWithMeta(
  projectRoot: string
): Promise<{ files: string[]; includeResearch: boolean }> {
  const { config } = await readProjectConfig(projectRoot);
  const includeResearch = config ? researchStepEnabled(config) : await fs.pathExists(path.join(projectRoot, "00_前期研究"));

  const topDirs = includeResearch ? ["00_前期研究", ...TOP_LEVEL_FORMAL_DIRS] : [...TOP_LEVEL_FORMAL_DIRS];
  const collected: string[] = [];

  const rootEntries = await fs.readdir(projectRoot, { withFileTypes: true }).catch(() => []);
  for (const entry of rootEntries) {
    if (entry.isFile() && ROOT_FORMAL_FILES_LOWER.has(entry.name.toLowerCase())) {
      collected.push(entry.name);
    }
  }

  for (const dir of topDirs) {
    collected.push(...(await listTopLevelMarkdown(projectRoot, dir)));
  }
  for (const dir of RECURSIVE_FORMAL_DIRS) {
    collected.push(...(await listRecursiveMarkdown(projectRoot, dir)));
  }
  collected.push(...(await listRecursiveMarkdown(projectRoot, "06_执行计划/包装物料")));
  if (includeResearch) {
    collected.push(
      ...(await listRecursiveMarkdown(projectRoot, "00_前期研究/_资料库", RESEARCH_RAW_EXCLUDED_DIR_NAMES_LOWER))
    );
  }
  return { files: [...new Set(collected)].sort(), includeResearch };
}

export async function listTrackedFormalFiles(projectRoot: string): Promise<string[]> {
  const { files } = await listTrackedFormalFilesWithMeta(projectRoot);
  return files;
}

function baselineManifestAbsPath(projectRoot: string): string {
  return path.join(projectRoot, ".cranefilm", "review-baseline", "manifest.json");
}

function baselineSnapshotAbsPath(projectRoot: string, relPosixPath: string): string {
  return path.join(projectRoot, ".cranefilm", "review-baseline", "files", ...relPosixPath.split("/"));
}

function queueDirAbsPath(projectRoot: string): string {
  return path.join(projectRoot, ".cranefilm", "review-queue");
}

function queueBatchAbsPath(projectRoot: string, batchId: string): string {
  if (!SAFE_BATCH_ID_RE.test(batchId) || batchId === "." || batchId === "..") {
    throw new Error(`非法的审核批次编号：${batchId}`);
  }
  return path.join(queueDirAbsPath(projectRoot), `${batchId}.json`);
}

async function resolveReadableProjectRoot(projectRoot: string): Promise<string | null> {
  const resolvedRoot = path.resolve(projectRoot);
  const rootStat = await fsp.stat(resolvedRoot).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return null;
    }
    throw error;
  });
  if (!rootStat || !rootStat.isDirectory()) {
    return null;
  }
  return fsp.realpath(resolvedRoot);
}

async function readManifestIfExists(projectRoot: string): Promise<ReviewBaselineManifest | null> {
  const realRoot = await resolveReadableProjectRoot(projectRoot);
  if (!realRoot) {
    return null;
  }
  const manifestPath = baselineManifestAbsPath(realRoot);
  await assertNoSymlinkInsideRoot(realRoot, manifestPath, "审核基线 manifest.json");
  const stat = await fs.lstat(manifestPath).catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw err;
  });
  if (!stat) {
    return null;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new ReviewQueueError("review-baseline-corrupt", 500, "审核基线 manifest.json 不是普通非符号链接文件。");
  }
  let raw: ReviewBaselineManifest;
  try {
    raw = (await fs.readJson(manifestPath)) as ReviewBaselineManifest;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ReviewQueueError("review-baseline-corrupt", 500, `审核基线 manifest.json 无法解析为 JSON：${detail}`);
  }
  if (!raw || raw.version !== 1 || typeof raw.files !== "object" || raw.files === null || Array.isArray(raw.files)) {
    throw new ReviewQueueError("review-baseline-corrupt", 500, "审核基线 manifest.json 格式无效。");
  }
  for (const [key, entry] of Object.entries(raw.files)) {
    if (
      !key ||
      !entry ||
      typeof entry !== "object" ||
      Array.isArray(entry) ||
      typeof entry.sha256 !== "string" ||
      typeof entry.bytes !== "number" ||
      !Number.isSafeInteger(entry.bytes) ||
      entry.bytes < 0 ||
      typeof entry.updatedAt !== "string"
    ) {
      throw new ReviewQueueError("review-baseline-corrupt", 500, "审核基线 manifest.json 条目格式无效。");
    }
  }
  return raw;
}

async function initOrReadReviewBaselineUnlocked(
  projectRoot: string,
  options: { force?: boolean } = {}
): Promise<ReviewBaselineInitResult> {
  const resolvedRoot = path.resolve(projectRoot);
  const manifestPath = baselineManifestAbsPath(resolvedRoot);
  if (!options.force) {
    const existing = await readManifestIfExists(resolvedRoot);
    if (existing) {
      return {
        manifest: existing,
        initialized: false,
        fileCount: Object.keys(existing.files).length,
        manifestRelPath: AVW_REVIEW_BASELINE_MANIFEST_REL_PATH
      };
    }
  }

  const files = await listTrackedFormalFiles(resolvedRoot);
  const now = new Date().toISOString();
  const manifestFiles: Record<string, ReviewBaselineFileEntry> = {};

  for (const relPath of files) {
    const safe = await safeResolveProjectPath(resolvedRoot, relPath);
    if (!safe.ok) continue;
    try {
      await assertNoSymlinkInsideRoot(resolvedRoot, safe.absolutePath, "审核基线源文件");
    } catch {
      continue;
    }
    const stat = await fs.lstat(safe.absolutePath).catch(() => null);
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) continue;
    const buf = await fs.readFile(safe.absolutePath);
    const snapshotAbs = baselineSnapshotAbsPath(resolvedRoot, safe.relPosixPath);
    await atomicWriteUtf8(snapshotAbs, buf, resolvedRoot);
    manifestFiles[safe.relPosixPath] = {
      sha256: sha256ReviewContent(buf),
      bytes: buf.byteLength,
      updatedAt: now
    };
  }

  const manifest: ReviewBaselineManifest = {
    version: 1,
    initializedAt: now,
    updatedAt: now,
    files: manifestFiles
  };
  await atomicWriteUtf8(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, resolvedRoot);
  return {
    manifest,
    initialized: true,
    fileCount: Object.keys(manifestFiles).length,
    manifestRelPath: AVW_REVIEW_BASELINE_MANIFEST_REL_PATH
  };
}

/**
 * 初始化或读取 `.cranefilm/review-baseline/`；若尚不存在则从当前正式文件创建初始基线。
 */
export async function initOrReadReviewBaseline(
  projectRoot: string,
  options: { force?: boolean } = {}
): Promise<ReviewBaselineInitResult> {
  return withReviewFileLock(projectRoot, { createAvwIfMissing: true }, () =>
    initOrReadReviewBaselineUnlocked(projectRoot, options)
  );
}

/**
 * 纯只读探测 `.cranefilm/review-baseline/manifest.json` 状态（绝不写盘、不建锁文件）。
 * 若 `manifest.json` 损坏则显式抛错，绝不静默覆盖或吞错。
 */
export async function readReviewBaselineStatus(projectRoot: string): Promise<ReviewBaselineStatusSummary> {
  const manifest = await readManifestIfExists(path.resolve(projectRoot));
  if (!manifest) {
    return { baselineStatus: "missing" };
  }
  return {
    baselineStatus: "ready",
    baselineFileCount: Object.keys(manifest.files).length,
    baselineInitializedAt: manifest.initializedAt
  };
}

/**
 * 显式初始化审阅基线（遵循 Level 1 `project-write` -> Level 2 `review-queue` 全序锁）。
 * 默认 `force: false` 幂等：若基线已存在则不覆盖并返回 `alreadyInitialized: true`。
 */
export async function initReviewBaseline(
  projectRoot: string,
  options: { force?: boolean } = {}
): Promise<InitReviewBaselineResult> {
  const resolvedRoot = path.resolve(projectRoot);
  return withProjectFileLock(
    resolvedRoot,
    "project-write",
    () =>
      withReviewFileLock(resolvedRoot, { createAvwIfMissing: true }, async () => {
        const res = await initOrReadReviewBaselineUnlocked(resolvedRoot, options);
        return {
          ...res,
          alreadyInitialized: !res.initialized
        };
      }),
    { createAvwIfMissing: true }
  );
}

async function resolveSafeBaselineSnapshotPath(
  projectRoot: string,
  relPosixPath: string
): Promise<{ status: "ok"; realSnap: string } | { status: "missing" } | { status: "unsafe"; reason: string }> {
  const resolvedRoot = path.resolve(projectRoot);
  const baselineFilesRoot = path.join(resolvedRoot, ".cranefilm", "review-baseline", "files");
  const snapAbs = baselineSnapshotAbsPath(resolvedRoot, relPosixPath);
  if (!isInsideOrSame(baselineFilesRoot, snapAbs) || normalizeCompare(path.resolve(baselineFilesRoot)) === normalizeCompare(path.resolve(snapAbs))) {
    return { status: "unsafe", reason: "快照路径越出基线目录。" };
  }
  const relSegments = path.relative(path.resolve(baselineFilesRoot), path.resolve(snapAbs)).split(path.sep).filter(Boolean);
  let cursor = baselineFilesRoot;
  const rootStat = await fs.lstat(baselineFilesRoot).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  if (!rootStat) {
    return { status: "missing" };
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { status: "unsafe", reason: "基线目录包含符号链接或非目录。" };
  }
  for (let i = 0; i < relSegments.length; i += 1) {
    cursor = path.join(cursor, relSegments[i]!);
    const segStat = await fs.lstat(cursor).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return null;
      throw err;
    });
    if (!segStat) {
      return { status: "missing" };
    }
    if (segStat.isSymbolicLink()) {
      return { status: "unsafe", reason: "基线快照路径包含符号链接。" };
    }
    if (i === relSegments.length - 1 && !segStat.isFile()) {
      return { status: "unsafe", reason: "基线快照目标不是普通文件。" };
    }
  }
  const realProjectRoot = await fs.realpath(resolvedRoot).catch(() => null);
  const realBaselineFilesRoot = await fs.realpath(baselineFilesRoot).catch(() => null);
  const realSnap = await fs.realpath(snapAbs).catch(() => null);
  if (
    !realProjectRoot ||
    !realBaselineFilesRoot ||
    !realSnap ||
    !isInsideOrSame(realProjectRoot, realBaselineFilesRoot) ||
    !isInsideOrSame(realBaselineFilesRoot, realSnap) ||
    normalizeCompare(realBaselineFilesRoot) === normalizeCompare(realSnap)
  ) {
    return { status: "unsafe", reason: "基线快照解析后越出基线目录。" };
  }
  return { status: "ok", realSnap };
}

async function readSafeBaselineSnapshotBuffer(projectRoot: string, relPosixPath: string): Promise<Buffer | null> {
  const checked = await resolveSafeBaselineSnapshotPath(projectRoot, relPosixPath);
  if (checked.status !== "ok") {
    return null;
  }
  return fs.readFile(checked.realSnap);
}

async function readBaselineSnapshotBuffer(projectRoot: string, relPath: string): Promise<Buffer | null> {
  const safe = await safeResolveProjectPath(projectRoot, relPath);
  if (!safe.ok) return null;
  return readSafeBaselineSnapshotBuffer(projectRoot, safe.relPosixPath);
}

export async function readBaselineSnapshotText(projectRoot: string, relPath: string): Promise<string | null> {
  const buf = await readBaselineSnapshotBuffer(projectRoot, relPath);
  return buf ? buf.toString("utf8") : null;
}

/* ---------------- 轻量行级统计与 Markdown 章节/字段级差异 ---------------- */

function normalizeTextForDiff(text: string): string {
  const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  return withoutBom.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
}

export function computeLineDiffSummary(beforeText: string, afterText: string): { added: number; removed: number } {
  const normBefore = normalizeTextForDiff(beforeText);
  const normAfter = normalizeTextForDiff(afterText);
  const a = normBefore === "" ? [] : normBefore.split("\n");
  const b = normAfter === "" ? [] : normAfter.split("\n");

  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  if (midA.length === 0 && midB.length === 0) {
    return { added: 0, removed: 0 };
  }
  if (midA.length === 0) {
    return { added: midB.length, removed: 0 };
  }
  if (midB.length === 0) {
    return { added: 0, removed: midA.length };
  }

  // 对超大文本改用线性时间行频多重集求交估差，避免 DP 矩阵开销过大且不会把整段误判为全量增删
  if (midA.length * midB.length > 200_000) {
    const freqA = new Map<string, number>();
    for (const line of midA) {
      freqA.set(line, (freqA.get(line) ?? 0) + 1);
    }
    let common = 0;
    for (const line of midB) {
      const remaining = freqA.get(line) ?? 0;
      if (remaining > 0) {
        common += 1;
        freqA.set(line, remaining - 1);
      }
    }
    return {
      removed: midA.length - common,
      added: midB.length - common
    };
  }

  const rows = midA.length + 1;
  const cols = midB.length + 1;
  const dp = new Uint32Array(rows * cols);
  for (let i = midA.length - 1; i >= 0; i -= 1) {
    for (let j = midB.length - 1; j >= 0; j -= 1) {
      dp[i * cols + j] =
        midA[i] === midB[j]
          ? (dp[(i + 1) * cols + (j + 1)] ?? 0) + 1
          : Math.max(dp[(i + 1) * cols + j] ?? 0, dp[i * cols + (j + 1)] ?? 0);
    }
  }
  const lcs = dp[0] ?? 0;
  return {
    removed: midA.length - lcs,
    added: midB.length - lcs
  };
}

function isBinaryBuffer(buf: Buffer): boolean {
  return buf.includes(0);
}

function truncatePreviewText(buf: Buffer): string {
  const snippet = buf.subarray(0, MAX_REVIEW_TEXT_BYTES).toString("utf8");
  const normalized = normalizeTextForDiff(snippet);
  const head = normalized.slice(0, LARGE_FILE_PREVIEW_CHARS);
  return `${head}\n……（文件总体积 ${buf.byteLength} 字节，超出 ${MAX_REVIEW_TEXT_BYTES} 字节差异预览上限，已截断）`;
}

function buildGuardedFileDiff(
  beforeBuf: Buffer | null,
  afterBuf: Buffer | null
): { skip: boolean; fieldDiffs: ExternalReviewFieldDiff[]; lineDiffSummary: { added: number; removed: number } } {
  const beforeBin = beforeBuf !== null && isBinaryBuffer(beforeBuf);
  const afterBin = afterBuf !== null && isBinaryBuffer(afterBuf);
  if (beforeBin || afterBin) {
    return {
      skip: false,
      fieldDiffs: [
        {
          fieldKey: "binary-file",
          fieldLabel: "二进制文件检测",
          before: beforeBuf ? `${beforeBin ? "二进制" : "文本"}内容（${beforeBuf.byteLength} 字节）` : "",
          after: afterBuf ? `${afterBin ? "二进制" : "文本"}内容（${afterBuf.byteLength} 字节，已跳过正文对比）` : ""
        }
      ],
      lineDiffSummary: { added: 0, removed: 0 }
    };
  }

  const beforeLarge = beforeBuf !== null && beforeBuf.byteLength > MAX_REVIEW_TEXT_BYTES;
  const afterLarge = afterBuf !== null && afterBuf.byteLength > MAX_REVIEW_TEXT_BYTES;
  if (beforeLarge || afterLarge) {
    return {
      skip: false,
      fieldDiffs: [
        {
          fieldKey: "large-file",
          fieldLabel: "大文件摘要（已截断）",
          before: beforeBuf ? (beforeLarge ? truncatePreviewText(beforeBuf) : normalizeTextForDiff(beforeBuf.toString("utf8")).slice(0, LARGE_FILE_PREVIEW_CHARS)) : "",
          after: afterBuf ? (afterLarge ? truncatePreviewText(afterBuf) : normalizeTextForDiff(afterBuf.toString("utf8")).slice(0, LARGE_FILE_PREVIEW_CHARS)) : ""
        }
      ],
      lineDiffSummary: { added: 0, removed: 0 }
    };
  }

  const beforeText = beforeBuf !== null ? beforeBuf.toString("utf8") : null;
  const afterText = afterBuf !== null ? afterBuf.toString("utf8") : null;
  if (beforeText !== null && afterText !== null && normalizeTextForDiff(beforeText) === normalizeTextForDiff(afterText)) {
    return {
      skip: true,
      fieldDiffs: [],
      lineDiffSummary: { added: 0, removed: 0 }
    };
  }

  return {
    skip: false,
    fieldDiffs: diffMarkdownFields(beforeText, afterText),
    lineDiffSummary: computeLineDiffSummary(beforeText ?? "", afterText ?? "")
  };
}

function annotateRenamePairs(entries: ExternalReviewFileEntry[]): void {
  const addedBySha = new Map<string, ExternalReviewFileEntry[]>();
  for (const entry of entries) {
    if (entry.changeType === "added" && entry.currentSha256) {
      const list = addedBySha.get(entry.currentSha256) ?? [];
      list.push(entry);
      addedBySha.set(entry.currentSha256, list);
    }
  }
  const pairedAdded = new Set<string>();
  for (const entry of entries) {
    if (entry.changeType !== "deleted" || !entry.baselineSha256) continue;
    const candidates = addedBySha.get(entry.baselineSha256);
    if (!candidates || candidates.length === 0) continue;
    const match = candidates.find((candidate) => !pairedAdded.has(candidate.relPath));
    if (!match) continue;
    pairedAdded.add(match.relPath);
    entry.renamedTo = match.relPath;
    match.renamedFrom = entry.relPath;
    entry.groupNote = entry.groupNote
      ? `${entry.groupNote}；疑似重命名/移动至 ${match.relPath}`
      : `疑似重命名/移动至 ${match.relPath}`;
    match.groupNote = match.groupNote
      ? `${match.groupNote}；疑似重命名/移动自 ${entry.relPath}`
      : `疑似重命名/移动自 ${entry.relPath}`;
  }
}

async function diffAgainstReviewBaselineUnlocked(projectRoot: string): Promise<ExternalReviewFileEntry[]> {
  const manifest = await readManifestIfExists(projectRoot);
  if (!manifest) {
    return [];
  }

  const caseInsensitiveOs = process.platform === "win32" || process.platform === "darwin";
  const { files: currentRelPaths, includeResearch } = await listTrackedFormalFilesWithMeta(projectRoot);
  const manifestIndex = buildCaseInsensitiveIndex(Object.entries(manifest.files));

  // 在 win32/darwin 上使用大小写不敏感索引对齐基线键，避免仅改大小写/扩展名大小写产生矛盾的 deleted + added 死锁
  const currentByCanonical = new Map<string, string>();
  for (const diskRelPath of currentRelPaths) {
    if (caseInsensitiveOs) {
      const matched = lookupCaseInsensitive(manifestIndex, diskRelPath);
      const canonicalKey = matched ? matched.key : diskRelPath;
      if (!currentByCanonical.has(canonicalKey) || diskRelPath === canonicalKey) {
        currentByCanonical.set(canonicalKey, diskRelPath);
      }
    } else {
      currentByCanonical.set(diskRelPath, diskRelPath);
    }
  }

  const allPaths = [...new Set([...Object.keys(manifest.files), ...currentByCanonical.keys()])].sort();
  const entries: ExternalReviewFileEntry[] = [];

  for (const relPath of allPaths) {
    const baselineEntry = manifest.files[relPath];
    const diskRelPath = currentByCanonical.get(relPath);
    const existsNow = diskRelPath !== undefined;

    if (!existsNow && baselineEntry) {
      // 当文件因配置变更（如关闭 workflow.research_step.enabled）被当前列表排除、但磁盘上依然存在时，绝不误报为 deleted
      if (!isTrackedFormalRelPath(relPath, includeResearch)) {
        const safeExcluded = await safeResolveProjectPath(projectRoot, relPath);
        if (safeExcluded.ok) {
          const diskCheck = await resolveDiskCanonicalPath(projectRoot, safeExcluded.relPosixPath);
          if (!diskCheck.symlinkDetected && diskCheck.leafStat !== null && diskCheck.leafStat.isFile()) {
            continue;
          }
        }
      }
      const beforeBuf = (await readBaselineSnapshotBuffer(projectRoot, relPath)) ?? Buffer.alloc(0);
      const diff = buildGuardedFileDiff(beforeBuf, null);
      entries.push({
        relPath,
        changeType: "deleted",
        baselineSha256: baselineEntry.sha256,
        currentSha256: null,
        fieldDiffs: diff.fieldDiffs,
        lineDiffSummary: diff.lineDiffSummary
      });
      continue;
    }

    if (existsNow) {
      const safe = await safeResolveProjectPath(projectRoot, diskRelPath);
      if (!safe.ok) continue;
      try {
        await assertNoSymlinkInsideRoot(projectRoot, safe.absolutePath, "审核差异源文件");
      } catch {
        continue;
      }
      const stat = await fs.lstat(safe.absolutePath).catch(() => null);
      if (!stat || stat.isSymbolicLink() || !stat.isFile()) continue;
      let buf: Buffer;
      try {
        buf = await fs.readFile(safe.absolutePath);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") continue;
        throw err;
      }
      const currentSha = sha256ReviewContent(buf);

      if (!baselineEntry) {
        const diff = buildGuardedFileDiff(null, buf);
        entries.push({
          relPath: safe.relPosixPath,
          changeType: "added",
          baselineSha256: null,
          currentSha256: currentSha,
          fieldDiffs: diff.fieldDiffs,
          lineDiffSummary: diff.lineDiffSummary
        });
      } else if (baselineEntry.sha256 !== currentSha) {
        const beforeBuf = (await readBaselineSnapshotBuffer(projectRoot, relPath)) ?? Buffer.alloc(0);
        const diff = buildGuardedFileDiff(beforeBuf, buf);
        if (diff.skip) {
          continue;
        }
        entries.push({
          relPath,
          changeType: "modified",
          baselineSha256: baselineEntry.sha256,
          currentSha256: currentSha,
          fieldDiffs: diff.fieldDiffs,
          lineDiffSummary: diff.lineDiffSummary
        });
      }
    }
  }

  annotateRenamePairs(entries);
  return entries;
}

/**
 * 纯只读扫描当前正式文件与 `.cranefilm/review-baseline/` 的差异（严格零磁盘写入、不创建 `.review.lock`）。
 * 若基线尚未建立，返回空数组（与刚初始化基线的结果一致）。
 */
export async function diffAgainstReviewBaseline(projectRoot: string): Promise<ExternalReviewFileEntry[]> {
  return diffAgainstReviewBaselineUnlocked(path.resolve(projectRoot));
}

async function runProjectChecks(
  projectRoot: string,
  override?: { pack?: string; ide?: Ide }
): Promise<ExternalReviewBatchChecks> {
  const { config } = await readProjectConfig(projectRoot);
  const pack = override?.pack ?? config?.pack ?? "official-ai-video";
  const ide: Ide = override?.ide ?? config?.ide ?? "codex";

  let verifyIssues: ExternalReviewBatchChecks["verifyIssues"] = [];
  try {
    const verifyRes = await verifyProject({ projectRoot, ide, pack });
    verifyIssues = verifyRes.issues.map((issue) => ({
      code: issue.code,
      message: issue.message,
      ...(issue.path ? { path: issue.path } : {})
    }));
  } catch (error) {
    verifyIssues = [
      {
        code: "verify-failed",
        message: error instanceof Error ? error.message : String(error)
      }
    ];
  }

  let lintWarnings: ExternalReviewBatchChecks["lintWarnings"] = [];
  try {
    const lintRes = await lintProjectPrompts({ projectRoot, config });
    lintWarnings = [...lintRes.issues, ...lintRes.warnings].map((finding) => ({
      code: finding.code,
      message: finding.message,
      ...(finding.path ? { path: finding.path } : {})
    }));
  } catch (error) {
    lintWarnings = [
      {
        code: "prompt-lint-failed",
        message: `提示词体检执行失败：${error instanceof Error ? error.message : String(error)}`
      }
    ];
  }

  let staleItems: ExternalReviewBatchChecks["staleItems"] = [];
  try {
    const freshness = await checkProjectFreshness(projectRoot);
    staleItems = freshness.staleItems.map((item) => ({
      relPath: normalizePosix(item.downstreamPath),
      reason: `${normalizePosix(item.upstreamPath)}：${item.reason}`
    }));
  } catch (error) {
    staleItems = [
      {
        relPath: ".",
        reason: `新鲜度检查执行失败：${error instanceof Error ? error.message : String(error)}`
      }
    ];
  }

  return {
    verifyIssueCount: verifyIssues.length,
    verifyIssues,
    lintWarningCount: lintWarnings.length,
    lintWarnings,
    staleCount: staleItems.length,
    staleItems
  };
}

function generateBatchId(): string {
  const stamp = new Date().toISOString().replace(/[-:.]/gu, "");
  const suffix = randomUUID().slice(0, 8);
  return `batch-${stamp}-${suffix}`;
}

export async function pushReviewBatch(options: PushReviewBatchOptions): Promise<PushReviewBatchResult> {
  const normalizedTitle = typeof options.title === "string" ? options.title.trim() : "";
  const normalizedSummary = typeof options.summary === "string" ? options.summary.trim() : "";
  if (normalizedTitle.length === 0) {
    throw new ReviewQueueError("review-invalid-argument", 400, "推审批次标题（title）不能为空或全空白。");
  }
  if (normalizedSummary.length === 0) {
    throw new ReviewQueueError("review-invalid-argument", 400, "推审批次摘要（summary）不能为空或全空白。");
  }
  const projectRoot = path.resolve(options.projectRoot);
  try {
    await assertExistingNonSymlinkDirectory(projectRoot, "Project root");
    const configPath = path.join(projectRoot, "project.config.yaml");
    await assertNoSymlinkInsideRoot(projectRoot, configPath, "project.config.yaml");
    const configStat = await fsp.lstat(configPath).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        return null;
      }
      throw error;
    });
    if (!configStat || configStat.isSymbolicLink() || !configStat.isFile()) {
      throw new ReviewQueueError(
        "review-invalid-argument",
        400,
        `目标目录缺少有效的 project.config.yaml，已拒绝写入审阅队列：${projectRoot}`
      );
    }
  } catch (error) {
    if (error instanceof ReviewQueueError) {
      throw error;
    }
    throw new ReviewQueueError(
      "review-invalid-argument",
      400,
      error instanceof Error ? error.message : String(error)
    );
  }
  const configRead = await readProjectConfig(projectRoot);
  if (!configRead.config || configRead.issues.length > 0) {
    const detail = configRead.issues[0]?.message ?? "project.config.yaml 无效或已损坏";
    throw new ReviewQueueError(
      "review-invalid-argument",
      400,
      `项目配置无效（${detail}），已拒绝写入审阅队列。`
    );
  }

  const hasResolves =
    Array.isArray(options.resolves) &&
    options.resolves.some((item) => typeof item === "string" && item.trim().length > 0);
  if (hasResolves) {
    // 预检返修工单与写入目标：工单库损坏或目标含软链时，在初始化审阅基线之前直接阻断，避免吞掉既有未推送改动
    const preflightAnnotations = await readReviewAnnotations(projectRoot);
    if (!preflightAnnotations.ok) {
      throw new ReviewAnnotationError("review-annotations-corrupt", 500, preflightAnnotations.error.message);
    }
    await assertSafeAnnotationWriteTargetsUnlocked(projectRoot);
  }

  const baselineManifestExists = await fs.pathExists(baselineManifestAbsPath(projectRoot));
  const initRes = baselineManifestExists
    ? await withReviewFileLock(projectRoot, { createAvwIfMissing: true }, () =>
        initOrReadReviewBaselineUnlocked(projectRoot)
      )
    : await withProjectFileLock(
        projectRoot,
        "project-write",
        () =>
          withReviewFileLock(projectRoot, { createAvwIfMissing: true }, () =>
            initOrReadReviewBaselineUnlocked(projectRoot)
          ),
        { createAvwIfMissing: true }
      );
  // 只读慢检查（verify / lint / freshness）在跨进程锁外执行，避免长耗时撑爆 10s 锁超时
  const checks = await runProjectChecks(projectRoot, {
    ...(options.pack ? { pack: options.pack } : {}),
    ...(options.ide ? { ide: options.ide } : {})
  });

  const runPushWrite = async (): Promise<PushReviewBatchResult> => {
    const files = await diffAgainstReviewBaselineUnlocked(projectRoot);
    const lockedConflicts = await detectLockedOverrideConflictsForFiles(projectRoot, files);
    const batchChecks = attachLockedOverrideConflicts(checks, lockedConflicts);
    const now = new Date().toISOString();
    const batchId = generateBatchId();
    const explicitGroupNote = options.groupNote?.trim();

    const canResolveAnnotations = files.length > 0 && !initRes.initialized;
    let annotationPlan: Awaited<ReturnType<typeof planResolveAnnotationsForPushUnlocked>> | null = null;
    if (hasResolves) {
      if (canResolveAnnotations) {
        annotationPlan = await planResolveAnnotationsForPushUnlocked(projectRoot, batchId, options.resolves!, now);
      } else {
        const { validIds, invalidIds } = normalizeAnnotationIds(options.resolves!);
        const warnings: string[] = [];
        for (const bad of invalidIds) {
          warnings.push(`返修工单编号「${bad}」格式无效（应为 ANN-001 格式），已跳过。`);
        }
        if (validIds.length > 0) {
          warnings.push(
            initRes.initialized
              ? `本次为首次自动初始化审阅基线，未包含此前正式文稿差异，已跳过自动核销返修工单（${validIds.join("、")}），这些工单将保持未解决（open）状态。`
              : `本次推审未检测到任何正式文稿差异（0 个改动文件），已跳过自动核销返修工单（${validIds.join("、")}），这些工单将保持未解决（open）状态。`
          );
        }
        annotationPlan = {
          resolvedAnnotationIds: [],
          warnings,
          nextData: null
        };
      }
    }

    const batch: ExternalReviewBatch = {
      schemaVersion: 1,
      batchId,
      source: "external-push",
      status: files.length > 0 ? "pending" : "resolved",
      createdAt: now,
      ...(files.length === 0 ? { resolvedAt: now } : {}),
      title: normalizedTitle,
      summary: normalizedSummary,
      ...(explicitGroupNote ? { groupNote: explicitGroupNote } : {}),
      ...(annotationPlan && annotationPlan.resolvedAnnotationIds.length > 0
        ? { resolvedAnnotationIds: annotationPlan.resolvedAnnotationIds }
        : {}),
      checks: batchChecks,
      files: files.map((file) => {
        const mergedGroupNote = [explicitGroupNote, file.groupNote?.trim()].filter(Boolean).join("；");
        return {
          ...file,
          ...(mergedGroupNote ? { groupNote: mergedGroupNote } : {})
        };
      })
    };

    const batchAbs = queueBatchAbsPath(projectRoot, batchId);
    if (annotationPlan && annotationPlan.nextData !== null) {
      await assertSafeAnnotationWriteTargetsUnlocked(projectRoot);
    }
    await atomicWriteUtf8(batchAbs, `${JSON.stringify(batch, null, 2)}\n`, projectRoot);

    if (annotationPlan && annotationPlan.nextData !== null) {
      try {
        await commitReviewAnnotationsUnlocked(projectRoot, annotationPlan.nextData);
      } catch (error) {
        await fsp.unlink(batchAbs).catch((unlinkErr: unknown) => {
          if ((unlinkErr as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
            // Preserve the original annotation commit error.
          }
        });
        throw error;
      }
    }

    await maybeAutoArchiveResolvedBatchesUnlocked(projectRoot);

    const warning = initRes.initialized
      ? "该项目此前尚未建立审阅基线（.cranefilm/review-baseline/），本次 review push 已自动将当前磁盘内容初始化为初始基线，因此本批次未包含此前已改稿的差异；若之前已改过正式文稿，请人工核对后再继续。后续改稿可正常使用 review push。"
      : undefined;

    return {
      batch,
      batchRelPath: `${AVW_REVIEW_QUEUE_REL_DIR}/${batchId}.json`,
      baselineInitialized: initRes.initialized,
      ...(warning ? { warning } : {}),
      ...(annotationPlan ? { resolvedAnnotationIds: annotationPlan.resolvedAnnotationIds } : {}),
      ...(annotationPlan && annotationPlan.warnings.length > 0
        ? { annotationWarnings: annotationPlan.warnings }
        : {})
    };
  };

  // 当传入 --resolves 时需重投影工作区明面文档 文档/智能体工作区/待返修批注.md，
  // 必须严格按全序先持 Level 1 (project-write) 再持 Level 2 (review-queue)。
  if (hasResolves) {
    return withProjectFileLock(
      projectRoot,
      "project-write",
      () => withReviewFileLock(projectRoot, { createAvwIfMissing: true }, runPushWrite),
      { createAvwIfMissing: true }
    );
  }
  return withReviewFileLock(projectRoot, { createAvwIfMissing: true }, runPushWrite);
}

async function listExternalReviewBatchesUnlocked(projectRoot: string): Promise<ExternalReviewBatch[]> {
  const realRoot = await resolveReadableProjectRoot(projectRoot);
  if (!realRoot) {
    return [];
  }
  const dir = queueDirAbsPath(realRoot);
  const dirStat = await fs.lstat(dir).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return null;
    }
    throw error;
  });
  if (dirStat === null) {
    return [];
  }
  await assertNoSymlinkInsideRoot(realRoot, dir, "审核队列目录");
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return [];
  }
  let entries: fs.Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return [];
    }
    throw error;
  }
  const batches: ExternalReviewBatch[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".json")) continue;
    const filenameBase = entry.name.slice(0, -5);
    if (!SAFE_BATCH_ID_RE.test(filenameBase) || filenameBase === "." || filenameBase === ".." || filenameBase === UNPUSHED_BATCH_ID) {
      continue;
    }
    const fileAbs = path.join(dir, entry.name);
    const stat = await fs.lstat(fileAbs).catch(() => null);
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) continue;
    try {
      const parsed = await fs.readJson(fileAbs) as ExternalReviewBatch;
      if (
        parsed &&
        parsed.schemaVersion === 1 &&
        typeof parsed.batchId === "string" &&
        parsed.batchId === filenameBase &&
        parsed.batchId !== UNPUSHED_BATCH_ID &&
        typeof parsed.createdAt === "string" &&
        (parsed.status === "pending" || parsed.status === "resolved") &&
        Array.isArray(parsed.files)
      ) {
        batches.push(parsed);
      } else {
        console.warn(`[review-queue] 跳过格式无效的审核批次文件：${fileAbs}`);
      }
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        continue;
      }
      console.warn(
        `[review-queue] 跳过损坏的审核批次文件：${fileAbs}（${error instanceof Error ? error.message : String(error)}）`
      );
    }
  }
  return batches.sort((left, right) => compareCodePoints(right.createdAt, left.createdAt));
}

export async function listExternalReviewBatches(projectRoot: string): Promise<ExternalReviewBatch[]> {
  return listExternalReviewBatchesUnlocked(path.resolve(projectRoot));
}

function clampResolvedLimit(limit?: number): number {
  if (limit === undefined || !Number.isFinite(limit)) {
    return DEFAULT_RESOLVED_PAGE_LIMIT;
  }
  const intVal = Math.trunc(limit);
  return Math.min(MAX_RESOLVED_PAGE_LIMIT, Math.max(1, intVal));
}

function clampResolvedOffset(offset?: number): number {
  if (offset === undefined || !Number.isFinite(offset)) {
    return 0;
  }
  return Math.max(0, Math.trunc(offset));
}

function queueArchiveDirAbsPath(projectRoot: string): string {
  return path.join(queueDirAbsPath(projectRoot), "archive");
}

function extractValidArchiveMonth(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const candidate = raw.trim();
  if (candidate.length === 0) return null;
  const matched = candidate.match(/^(\d{4})-(\d{2})/u);
  if (!matched?.[1] || !matched[2]) return null;
  const year = Number.parseInt(matched[1], 10);
  const month = Number.parseInt(matched[2], 10);
  if (year < 1970 || year > 9999 || month < 1 || month > 12) return null;
  if (!Number.isFinite(Date.parse(candidate))) return null;
  return `${matched[1]}-${matched[2]}`;
}

function archiveMonthForBatch(batch: ExternalReviewBatch): string {
  const fromResolved = extractValidArchiveMonth(batch.resolvedAt);
  if (fromResolved !== null) return fromResolved;
  const fromCreated = extractValidArchiveMonth(batch.createdAt);
  if (fromCreated !== null) return fromCreated;
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

/**
 * 纯只读统计 `.cranefilm/review-queue/archive/` 下已归档的批次 `.json` 文件数量（缺目录返回 0，绝不写盘）。
 */
export async function countArchivedReviewBatches(projectRoot: string): Promise<number> {
  const resolvedRoot = path.resolve(projectRoot);
  const archiveDir = queueArchiveDirAbsPath(resolvedRoot);
  const rootStat = await fs.lstat(archiveDir).catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw err;
  });
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return 0;
  }

  let count = 0;
  async function walkArchive(currentDir: string, depth: number): Promise<void> {
    if (depth > 2) return;
    const entries = await fs.readdir(currentDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
      const abs = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walkArchive(abs, depth + 1);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".json")) {
        count += 1;
      }
    }
  }

  await walkArchive(archiveDir, 0);
  return count;
}

async function archiveResolvedReviewBatchesUnlocked(
  resolvedRoot: string,
  options: ArchiveResolvedReviewBatchesOptions = {}
): Promise<ArchiveResolvedReviewBatchesResult> {
  const keepRecent = options.keepRecent ?? DEFAULT_RESOLVED_BATCH_KEEP_RECENT;
  if (!Number.isInteger(keepRecent) || keepRecent < 0 || keepRecent > 10_000) {
    throw new ReviewQueueError(
      "review-invalid-argument",
      400,
      `keepRecent 必须是 0 到 10000 之间的整数（收到：${String(options.keepRecent)}）。`
    );
  }

  const allBatches = await listExternalReviewBatchesUnlocked(resolvedRoot);
  const resolvedBatches = allBatches.filter((batch) => batch.status === "resolved");
  if (resolvedBatches.length <= keepRecent) {
    return {
      archivedCount: 0,
      archivedBatchIds: [],
      remainingResolvedCount: resolvedBatches.length,
      archivePaths: []
    };
  }

  const compareIsoDesc = (a: string, b: string): number => {
    const ta = Date.parse(a);
    const tb = Date.parse(b);
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) {
      return tb - ta;
    }
    return b.localeCompare(a);
  };
  const orderedResolvedBatches = [...resolvedBatches].sort((a, b) => {
    const byResolved = compareIsoDesc(a.resolvedAt ?? a.createdAt, b.resolvedAt ?? b.createdAt);
    if (byResolved !== 0) return byResolved;
    const byCreated = compareIsoDesc(a.createdAt, b.createdAt);
    if (byCreated !== 0) return byCreated;
    return b.batchId.localeCompare(a.batchId);
  });
  const toArchive = orderedResolvedBatches.slice(keepRecent);
  const archivedBatchIds: string[] = [];
  const archivePaths: string[] = [];

  for (const batch of toArchive) {
    const sourceAbs = queueBatchAbsPath(resolvedRoot, batch.batchId);
    const sourceStat = await fsp.lstat(sourceAbs).catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
      throw err;
    });
    if (!sourceStat || sourceStat.isSymbolicLink() || !sourceStat.isFile()) {
      continue;
    }
    const month = archiveMonthForBatch(batch);
    const targetDirAbs = path.join(queueArchiveDirAbsPath(resolvedRoot), month);
    let archiveFileName = `${batch.batchId}.json`;
    let targetAbs = path.join(targetDirAbs, archiveFileName);
    await assertSafeWriteTarget(targetAbs, resolvedRoot);
    await fsp.mkdir(targetDirAbs, { recursive: true });
    const existingTargetStat = await fsp.lstat(targetAbs).catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
      throw err;
    });
    if (existingTargetStat !== null) {
      let chosen = false;
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const candidateName = `${batch.batchId}-${randomUUID().slice(0, 8)}.json`;
        const candidateAbs = path.join(targetDirAbs, candidateName);
        const candidateStat = await fsp.lstat(candidateAbs).catch((err: unknown) => {
          if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
          throw err;
        });
        if (candidateStat === null) {
          archiveFileName = candidateName;
          targetAbs = candidateAbs;
          chosen = true;
          break;
        }
      }
      if (!chosen) {
        archiveFileName = `${batch.batchId}-${Date.now()}-${randomUUID().slice(0, 8)}.json`;
        targetAbs = path.join(targetDirAbs, archiveFileName);
      }
      await assertSafeWriteTarget(targetAbs, resolvedRoot);
    }
    await renameWithWindowsRetry(sourceAbs, targetAbs);
    archivedBatchIds.push(batch.batchId);
    archivePaths.push(`${AVW_REVIEW_ARCHIVE_REL_DIR}/${month}/${archiveFileName}`);
  }

  return {
    archivedCount: archivedBatchIds.length,
    archivedBatchIds,
    remainingResolvedCount: Math.max(0, resolvedBatches.length - archivedBatchIds.length),
    archivePaths
  };
}

/**
 * 将 `.cranefilm/review-queue/*.json` 中超出 `keepRecent`（默认 50）条的旧终态批次原子移动至
 * `.cranefilm/review-queue/archive/<YYYY-MM>/<batchId>.json`；绝不删除记录，绝不触碰 `pending` 批次。
 */
export async function archiveResolvedReviewBatches(
  projectRoot: string,
  options: ArchiveResolvedReviewBatchesOptions = {}
): Promise<ArchiveResolvedReviewBatchesResult> {
  const keepRecent = options.keepRecent ?? DEFAULT_RESOLVED_BATCH_KEEP_RECENT;
  if (!Number.isInteger(keepRecent) || keepRecent < 0 || keepRecent > 10_000) {
    throw new ReviewQueueError(
      "review-invalid-argument",
      400,
      `keepRecent 必须是 0 到 10000 之间的整数（收到：${String(options.keepRecent)}）。`
    );
  }
  const resolvedRoot = path.resolve(projectRoot);
  return withReviewFileLock(resolvedRoot, { createAvwIfMissing: false }, () =>
    archiveResolvedReviewBatchesUnlocked(resolvedRoot, { keepRecent })
  );
}

async function maybeAutoArchiveResolvedBatchesUnlocked(resolvedRoot: string): Promise<void> {
  try {
    const batches = await listExternalReviewBatchesUnlocked(resolvedRoot);
    let resolvedCount = 0;
    for (const batch of batches) {
      if (batch.status === "resolved") {
        resolvedCount += 1;
      }
    }
    if (resolvedCount > DEFAULT_RESOLVED_BATCH_KEEP_RECENT) {
      await archiveResolvedReviewBatchesUnlocked(resolvedRoot, {
        keepRecent: DEFAULT_RESOLVED_BATCH_KEEP_RECENT
      });
    }
  } catch (error: unknown) {
    console.warn(
      `[review-queue] 写操作收尾自动归档旧批次失败（已忽略，不影响主操作）：${error instanceof Error ? error.message : String(error)}`
    );
  }
}

/**
 * 纯只读分页读取审核队列（支持 `resolvedLimit` 夹紧 1..200 默认 20、`resolvedOffset` >= 0 默认 0），
 * 跳过 `archive/` 子目录热路径，并附加 `resolvedTotalCount`、`resolvedHasMore`、`archivedCount` 与 `baselineStatus`；
 * 绝不触发任何归档或基线写盘。
 */
export async function listReviewQueue(
  projectRoot: string,
  options: ListReviewQueueOptions = {}
): Promise<ReviewQueuePageResult> {
  const resolvedRoot = path.resolve(projectRoot);
  const limit = clampResolvedLimit(options.resolvedLimit);
  const offset = clampResolvedOffset(options.resolvedOffset);

  const [allBatches, archivedCount, baselineInfo] = await Promise.all([
    listExternalReviewBatchesUnlocked(resolvedRoot),
    countArchivedReviewBatches(resolvedRoot),
    readReviewBaselineStatus(resolvedRoot)
  ]);

  const pendingBatches = allBatches.filter((batch) => batch.status === "pending");
  const allResolved = allBatches.filter((batch) => batch.status === "resolved");
  const resolvedBatches = allResolved.slice(offset, offset + limit);
  const resolvedTotalCount = allResolved.length;
  const resolvedHasMore = offset + resolvedBatches.length < resolvedTotalCount;

  return {
    pendingBatches,
    resolvedBatches,
    resolvedTotalCount,
    resolvedHasMore,
    archivedCount,
    ...baselineInfo
  };
}

async function computeUnpushedDiffEntriesUnlocked(projectRoot: string): Promise<ExternalReviewFileEntry[]> {
  const diffs = await diffAgainstReviewBaselineUnlocked(projectRoot);
  if (diffs.length === 0) {
    return [];
  }

  const caseInsensitiveOs = process.platform === "win32" || process.platform === "darwin";
  const pathKey = (rel: string): string => (caseInsensitiveOs ? rel.toLowerCase() : rel);
  const batches = await listExternalReviewBatchesUnlocked(projectRoot);
  const coveredSignatures = new Set<string>();
  const pendingShasByPath = new Map<string, Set<string>>();
  for (const batch of batches) {
    if (batch.status !== "pending") continue;
    for (const file of batch.files) {
      if (file.resolution !== undefined) continue;
      const pk = pathKey(file.relPath);
      coveredSignatures.add(`${pk}::${file.currentSha256 ?? "null"}`);
      if (file.currentSha256 !== null) {
        const set = pendingShasByPath.get(pk) ?? new Set<string>();
        set.add(file.currentSha256);
        pendingShasByPath.set(pk, set);
      }
    }
  }

  const unpushed: ExternalReviewFileEntry[] = [];
  for (const entry of diffs) {
    const pk = pathKey(entry.relPath);
    if (coveredSignatures.has(`${pk}::${entry.currentSha256 ?? "null"}`)) {
      continue;
    }
    // 兼容历史批次中存储的原始 CRLF 字节哈希：若磁盘原始字节哈希命中待审批次，也不重复生成 __unpushed__
    const candidateShas = pendingShasByPath.get(pk);
    if (candidateShas && entry.currentSha256 !== null) {
      const diskFile = await readDiskFileForReview(projectRoot, entry.relPath);
      if (diskFile && candidateShas.has(sha256Buffer(diskFile.buffer))) {
        continue;
      }
    }
    unpushed.push(entry);
  }
  return unpushed;
}

const EMPTY_BATCH_CHECKS: ExternalReviewBatchChecks = {
  verifyIssueCount: 0,
  verifyIssues: [],
  lintWarningCount: 0,
  lintWarnings: [],
  staleCount: 0,
  staleItems: []
};

/**
 * 漏推兜底检测（纯只读、严格零磁盘写入、不创建 `.review.lock`）：找出相对 `.cranefilm/review-baseline/` 有改动、但当前 sha256
 * 未被任何待审队列批次覆盖的文件，组装为虚拟批次 `__unpushed__`。
 */
export async function detectUnpushedChanges(
  projectRoot: string,
  options?: { includeChecks?: boolean }
): Promise<ExternalReviewBatch | null> {
  const resolvedRoot = path.resolve(projectRoot);
  const unpushedFiles = await computeUnpushedDiffEntriesUnlocked(resolvedRoot);
  if (unpushedFiles.length === 0) {
    return null;
  }

  // 只读慢检查在锁外执行，避免长时间占用跨进程锁
  const includeChecks = options?.includeChecks ?? true;
  const baseChecks = includeChecks ? await runProjectChecks(resolvedRoot) : EMPTY_BATCH_CHECKS;
  const checks = includeChecks
    ? attachLockedOverrideConflicts(
        baseChecks,
        await detectLockedOverrideConflictsForFiles(resolvedRoot, unpushedFiles)
      )
    : baseChecks;
  return {
    schemaVersion: 1,
    batchId: UNPUSHED_BATCH_ID,
    source: "unpushed-catchall",
    status: "pending",
    createdAt: new Date().toISOString(),
    title: "未推送的直接改动",
    summary: `检测到 ${unpushedFiles.length} 份文稿存在未推送的直接修改，已自动兜底纳入集中审核。`,
    checks,
    files: unpushedFiles
  };
}

async function readDiskFileForReview(
  projectRoot: string,
  relPath: string
): Promise<{ buffer: Buffer; sha256: string; rawSha256: string } | null> {
  const safe = await safeResolveProjectPath(projectRoot, relPath);
  if (!safe.ok) {
    return null;
  }
  try {
    const resolved = await resolveDiskCanonicalPath(projectRoot, safe.relPosixPath);
    if (resolved.symlinkDetected || !resolved.leafStat || !resolved.leafStat.isFile()) {
      return null;
    }
    const buf = await fs.readFile(resolved.absolutePath);
    return {
      buffer: buf,
      sha256: sha256ReviewContent(buf),
      rawSha256: sha256Buffer(buf)
    };
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

interface DiskCanonicalResolution {
  relPosixPath: string;
  absolutePath: string;
  leafStat: fs.Stats | null;
  symlinkDetected: boolean;
}

/**
 * 沿项目根逐级扫描磁盘真实目录项，还原真实大小写（防 Windows 大小写差异误判）并拦截路径中的任何符号链接/联接点。
 */
async function resolveDiskCanonicalPath(
  resolvedRoot: string,
  relPosixPath: string
): Promise<DiskCanonicalResolution> {
  const segments = relPosixPath.split("/").filter((seg) => seg.length > 0);
  const canonicalSegments: string[] = [];
  let cursor = resolvedRoot;
  let leafStat: fs.Stats | null = null;
  const caseInsensitiveOs = process.platform === "win32" || process.platform === "darwin";

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    let matchedName: string | null = null;
    try {
      const entries = await fs.readdir(cursor, { withFileTypes: true });
      const exact = entries.find((entry) => entry.name === seg);
      if (exact) {
        matchedName = exact.name;
      } else if (caseInsensitiveOs) {
        const segLower = seg.toLowerCase();
        const ciMatch = entries.find((entry) => entry.name.toLowerCase() === segLower);
        if (ciMatch) {
          matchedName = ciMatch.name;
        }
      }
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        matchedName = null;
      } else {
        throw err;
      }
    }

    if (matchedName === null) {
      canonicalSegments.push(...segments.slice(i));
      leafStat = null;
      break;
    }

    const nextCursor = path.join(cursor, matchedName);
    let stat: fs.Stats;
    try {
      stat = await fs.lstat(nextCursor);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        canonicalSegments.push(...segments.slice(i));
        leafStat = null;
        break;
      }
      throw err;
    }

    if (stat.isSymbolicLink()) {
      canonicalSegments.push(matchedName, ...segments.slice(i + 1));
      return {
        relPosixPath: canonicalSegments.join("/"),
        absolutePath: path.resolve(resolvedRoot, ...canonicalSegments),
        leafStat: stat,
        symlinkDetected: true
      };
    }

    canonicalSegments.push(matchedName);
    cursor = nextCursor;

    if (i === segments.length - 1) {
      leafStat = stat;
    } else if (!stat.isDirectory()) {
      canonicalSegments.push(...segments.slice(i + 1));
      leafStat = null;
      break;
    }
  }

  return {
    relPosixPath: canonicalSegments.join("/"),
    absolutePath: path.resolve(resolvedRoot, ...canonicalSegments),
    leafStat,
    symlinkDetected: false
  };
}

interface CaseInsensitiveIndex<T> {
  exact: Map<string, { key: string; value: T }>;
  lower: Map<string, { key: string; value: T }>;
}

function buildCaseInsensitiveIndex<T>(entries: Iterable<readonly [string, T]>): CaseInsensitiveIndex<T> {
  const exact = new Map<string, { key: string; value: T }>();
  const lower = new Map<string, { key: string; value: T }>();
  for (const [key, value] of entries) {
    const item = { key, value };
    exact.set(key, item);
    const low = key.toLowerCase();
    if (!lower.has(low)) {
      lower.set(low, item);
    }
  }
  return { exact, lower };
}

function lookupCaseInsensitive<T>(
  index: CaseInsensitiveIndex<T>,
  relPosixPath: string
): { key: string; value: T } | undefined {
  const exact = index.exact.get(relPosixPath);
  if (exact) return exact;
  if (process.platform === "win32" || process.platform === "darwin") {
    return index.lower.get(relPosixPath.toLowerCase());
  }
  return undefined;
}

interface PreparedReviewTarget {
  canonicalRelPath: string;
  absolutePath: string;
  existsOnDisk: boolean;
  diskSha256: string | null;
  diskBuffer: Buffer | null;
  baselineEntry: ReviewBaselineFileEntry | undefined;
  batchFileEntry: ExternalReviewFileEntry | undefined;
}

async function readPendingBatchOrThrow(
  resolvedRoot: string,
  batchId: string
): Promise<ExternalReviewBatch> {
  if (!SAFE_BATCH_ID_RE.test(batchId) || batchId === "." || batchId === "..") {
    throw new ReviewQueueError(
      "review-batch-not-found",
      400,
      `非法的审核批次编号：${batchId}`,
      { batchId }
    );
  }
  const readableRoot = await resolveReadableProjectRoot(resolvedRoot);
  if (!readableRoot) {
    throw new ReviewQueueError(
      "review-batch-not-found",
      400,
      `未找到审核批次：${batchId}`,
      { batchId }
    );
  }
  const batchAbs = queueBatchAbsPath(readableRoot, batchId);
  try {
    await assertNoSymlinkInsideRoot(readableRoot, batchAbs, `审核批次 ${batchId}`);
  } catch (error) {
    throw new ReviewQueueError(
      "path-refused",
      400,
      error instanceof Error ? error.message : `审核批次路径不安全：${batchId}`,
      { batchId }
    );
  }
  const batchStat = await fsp.lstat(batchAbs).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return null;
    }
    throw error;
  });
  if (!batchStat) {
    throw new ReviewQueueError(
      "review-batch-not-found",
      400,
      `未找到审核批次：${batchId}`,
      { batchId }
    );
  }
  if (batchStat.isSymbolicLink() || !batchStat.isFile()) {
    throw new ReviewQueueError(
      "path-refused",
      400,
      `审核批次记录包含符号链接或不是普通文件：${batchId}`,
      { batchId }
    );
  }
  const realBatchAbs = await fsp.realpath(batchAbs).catch(() => null);
  if (!realBatchAbs || !isStrictlyInsidePath(readableRoot, realBatchAbs)) {
    throw new ReviewQueueError(
      "path-refused",
      400,
      `审核批次记录解析后超出项目目录：${batchId}`,
      { batchId }
    );
  }
  let parsed: ExternalReviewBatch;
  try {
    parsed = (await fs.readJson(realBatchAbs)) as ExternalReviewBatch;
  } catch {
    throw new ReviewQueueError(
      "review-batch-not-found",
      400,
      `审核批次记录已损坏或无法解析：${batchId}`,
      { batchId }
    );
  }
  if (!parsed || parsed.schemaVersion !== 1 || parsed.batchId !== batchId || !Array.isArray(parsed.files)) {
    throw new ReviewQueueError(
      "review-batch-not-found",
      400,
      `审核批次记录格式无效：${batchId}`,
      { batchId }
    );
  }
  if (parsed.status !== "pending") {
    throw new ReviewQueueError(
      "review-file-already-resolved",
      409,
      `审核批次「${parsed.title || parsed.batchId}」已处理完结，不能重复操作。`,
      { batchId: parsed.batchId }
    );
  }
  return parsed;
}

/**
 * 统一写前原子预检：白名单校验 + Windows 大小写规范化 + 符号链接/目录阻断 + 批次归属 + 磁盘 SHA256 乐观锁。
 * 任一校验失败立即抛 ReviewQueueError，绝不产生半截写盘或删文件副作用。
 */
async function prepareReviewTargets(
  resolvedRoot: string,
  manifest: ReviewBaselineManifest | null,
  input: { batchId?: string; relPaths: string[] },
  mode: "keep" | "revert"
): Promise<{
  targets: PreparedReviewTarget[];
  targetBatch: ExternalReviewBatch | null;
  normalizedBatchId: string;
}> {
  if (!Array.isArray(input.relPaths) || input.relPaths.length === 0) {
    throw new ReviewQueueError("path-refused", 400, "至少需要指定一份待审核的正式文稿。");
  }

  const manifestIndex = manifest
    ? buildCaseInsensitiveIndex(Object.entries(manifest.files))
    : null;

  // 第一阶段：先做全量路径安全、正式文件白名单、Windows 大小写规范化与目录/符号链接阻断
  const resolvedItems: Array<{
    canonicalRelPath: string;
    absolutePath: string;
    leafStat: fs.Stats | null;
    baselineEntry: ReviewBaselineFileEntry | undefined;
  }> = [];
  const seenCanonical = new Set<string>();

  for (const rawRelPath of input.relPaths) {
    const safe = await safeResolveProjectPath(resolvedRoot, rawRelPath);
    if (!safe.ok) {
      throw new ReviewQueueError("path-refused", 400, safe.reason, { relPaths: [rawRelPath] });
    }

    const diskResolved = await resolveDiskCanonicalPath(resolvedRoot, safe.relPosixPath);
    if (diskResolved.symlinkDetected) {
      throw new ReviewQueueError(
        "non-file-target",
        400,
        `目标路径包含符号链接或目录联接点，出于安全保护已拒绝操作：${safe.relPosixPath}`,
        { relPaths: [safe.relPosixPath] }
      );
    }

    let canonicalRelPath = diskResolved.relPosixPath;
    let absolutePath = diskResolved.absolutePath;
    let leafStat = diskResolved.leafStat;

    // 大小写不敏感索引查找基线，确保 Windows 下如 `故事内核.MD` 命中基线中的 `故事内核.md`，绝不误落入 `!baseEntry`
    const manifestMatch = manifestIndex ? lookupCaseInsensitive(manifestIndex, canonicalRelPath) : undefined;
    if (manifestMatch) {
      canonicalRelPath = manifestMatch.key;
      const reResolved = await resolveDiskCanonicalPath(resolvedRoot, canonicalRelPath);
      if (reResolved.symlinkDetected) {
        throw new ReviewQueueError(
          "non-file-target",
          400,
          `目标路径包含符号链接或目录联接点，出于安全保护已拒绝操作：${canonicalRelPath}`,
          { relPaths: [canonicalRelPath] }
        );
      }
      absolutePath = reResolved.absolutePath;
      leafStat = reResolved.leafStat;
    }

    if (!isTrackedFormalRelPath(canonicalRelPath, true)) {
      throw new ReviewQueueError(
        "non-formal-path",
        400,
        `路径「${rawRelPath}」不是受审阅追踪的正式文稿文件，已拒绝操作。`,
        { relPaths: [rawRelPath] }
      );
    }

    if (leafStat !== null) {
      if (leafStat.isSymbolicLink() || leafStat.isDirectory() || !leafStat.isFile()) {
        throw new ReviewQueueError(
          "non-file-target",
          400,
          `目标「${canonicalRelPath}」不是普通文件（目录或符号链接禁止操作）。`,
          { relPaths: [canonicalRelPath] }
        );
      }
    }

    if (seenCanonical.has(canonicalRelPath)) {
      continue;
    }
    seenCanonical.add(canonicalRelPath);

    resolvedItems.push({
      canonicalRelPath,
      absolutePath,
      leafStat,
      baselineEntry: manifestMatch?.value
    });
  }

  // 第二阶段：强制批次编号、基线存在性、批次归属、未完结校验与磁盘/基线 SHA256 乐观锁预检
  const normalizedBatchId = typeof input.batchId === "string" ? input.batchId.trim() : "";
  if (normalizedBatchId.length === 0) {
    throw new ReviewQueueError(
      "review-batch-required",
      400,
      "必须提供有效的审核批次编号（batchId，或未推送改动批次 __unpushed__），禁止省略批次直接执行保留或撤销。"
    );
  }

  if (!manifest && (mode === "revert" || (mode === "keep" && normalizedBatchId !== UNPUSHED_BATCH_ID))) {
    throw new ReviewQueueError(
      "review-baseline-missing",
      409,
      mode === "revert"
        ? "尚未建立审核基线（.cranefilm/review-baseline/manifest.json 不存在），无法撤销改动。"
        : "尚未建立审核基线（.cranefilm/review-baseline/manifest.json 不存在），无法按指定批次保留改动。"
    );
  }

  let targetBatch: ExternalReviewBatch | null = null;
  let batchFileIndex: CaseInsensitiveIndex<ExternalReviewFileEntry> | null = null;
  let unpushedIndex: CaseInsensitiveIndex<ExternalReviewFileEntry> | null = null;

  if (normalizedBatchId === UNPUSHED_BATCH_ID) {
    const unpushedEntries = await computeUnpushedDiffEntriesUnlocked(resolvedRoot);
    unpushedIndex = buildCaseInsensitiveIndex(unpushedEntries.map((entry) => [entry.relPath, entry] as const));
  } else {
    targetBatch = await readPendingBatchOrThrow(resolvedRoot, normalizedBatchId);
    batchFileIndex = buildCaseInsensitiveIndex(targetBatch.files.map((entry) => [entry.relPath, entry] as const));
  }

  const targets: PreparedReviewTarget[] = [];
  for (const item of resolvedItems) {
    let batchFileEntry: ExternalReviewFileEntry | undefined;
    if (batchFileIndex !== null && targetBatch !== null) {
      const matched = lookupCaseInsensitive(batchFileIndex, item.canonicalRelPath);
      if (!matched) {
        throw new ReviewQueueError(
          "review-file-not-in-batch",
          400,
          `文稿「${item.canonicalRelPath}」不属于审核批次「${targetBatch.title || targetBatch.batchId}」。`,
          { batchId: targetBatch.batchId, relPaths: [item.canonicalRelPath] }
        );
      }
      if (matched.value.resolution !== undefined) {
        throw new ReviewQueueError(
          "review-file-already-resolved",
          409,
          `文稿「${item.canonicalRelPath}」在当前批次中已被处理，不能重复操作。`,
          { batchId: targetBatch.batchId, relPaths: [item.canonicalRelPath] }
        );
      }
      batchFileEntry = matched.value;
    } else if (unpushedIndex !== null) {
      const matched = lookupCaseInsensitive(unpushedIndex, item.canonicalRelPath);
      if (!matched) {
        throw new ReviewQueueError(
          "review-file-not-in-batch",
          400,
          `文稿「${item.canonicalRelPath}」当前不在未推送改动清单中，请刷新审核队列后重试。`,
          { batchId: UNPUSHED_BATCH_ID, relPaths: [item.canonicalRelPath] }
        );
      }
      batchFileEntry = matched.value;
    }

    let diskBuffer: Buffer | null = null;
    let diskSha256: string | null = null;
    if (item.leafStat !== null) {
      diskBuffer = await fs.readFile(item.absolutePath);
      diskSha256 = sha256ReviewContent(diskBuffer);
    }

    targets.push({
      canonicalRelPath: item.canonicalRelPath,
      absolutePath: item.absolutePath,
      existsOnDisk: item.leafStat !== null,
      diskSha256,
      diskBuffer,
      baselineEntry: item.baselineEntry,
      batchFileEntry
    });
  }

  // 磁盘与基线 SHA256 乐观锁预检：在写盘/删文件之前整批核对，任一文件漂移即整批拒绝（409 Conflict）
  const driftedFiles: ReviewFileDriftDetail[] = [];
  for (const target of targets) {
    const entry = target.batchFileEntry;
    if (!entry) continue;
    const expectedSha = entry.changeType === "deleted" ? null : entry.currentSha256;
    const actualBaselineSha = target.baselineEntry?.sha256 ?? null;
    const diskRawSha256 = target.diskBuffer !== null ? sha256Buffer(target.diskBuffer) : null;
    const diskMatchesExpected =
      target.diskSha256 === expectedSha || (expectedSha !== null && diskRawSha256 === expectedSha);
    const diskDrifted = !diskMatchesExpected;
    const baselineDrifted = targetBatch !== null && actualBaselineSha !== entry.baselineSha256;
    if (diskDrifted || baselineDrifted) {
      const autoSummary = classifyAutoSummaryFile(target.canonicalRelPath);
      driftedFiles.push({
        relPath: target.canonicalRelPath,
        expectedSha256: expectedSha,
        actualSha256: target.diskSha256,
        ...(targetBatch !== null
          ? {
              expectedBaselineSha256: entry.baselineSha256,
              actualBaselineSha256: actualBaselineSha
            }
          : {}),
        expectedChangeType: entry.changeType,
        ...(autoSummary
          ? {
              autoSummaryTier: autoSummary.tier,
              autoSummaryLabel: autoSummary.label
            }
          : {})
      });
    }
  }
  if (driftedFiles.length > 0) {
    const actionLabel = mode === "keep" ? "保留" : "撤销";
    const fileList = driftedFiles.map((item) => item.relPath).join("、");
    const driftedAutoSummaryPaths = driftedFiles
      .filter((item) => item.autoSummaryTier !== undefined)
      .map((item) => item.relPath);
    const autoSummaryRealignable = driftedAutoSummaryPaths.length === driftedFiles.length;
    throw new ReviewQueueError(
      "review-file-drifted",
      409,
      `以下文稿自本批次推送后已被外部修改或审阅基线已演进（与批次记录不一致），已拦截「${actionLabel}」操作以防静默覆盖：${fileList}。请刷新审核队列并核对最新批次。`,
      {
        batchId: normalizedBatchId,
        relPaths: driftedFiles.map((item) => item.relPath),
        driftedFiles,
        autoSummaryRealignable,
        driftedAutoSummaryPaths
      }
    );
  }

  // 撤销模式下预检所有待恢复文件的基线快照是否完好，避免中途失败留下半截状态
  if (mode === "revert") {
    for (const target of targets) {
      if (target.baselineEntry) {
        const checked = await resolveSafeBaselineSnapshotPath(resolvedRoot, target.canonicalRelPath);
        if (checked.status !== "ok") {
          throw new ReviewQueueError(
            "review-snapshot-missing",
            409,
            checked.status === "unsafe"
              ? `审核基线快照不安全（${checked.reason}），无法恢复：${target.canonicalRelPath}`
              : `审核基线快照缺失，无法恢复：${target.canonicalRelPath}`,
            { relPaths: [target.canonicalRelPath] }
          );
        }
      }
    }
  }

  return { targets, targetBatch, normalizedBatchId };
}

/**
 * 向上清理因撤销新增文稿而变为完全空的子目录（仅限递归正式目录下的子目录，绝不删除顶层正式目录本身）。
 */
async function cleanupEmptyAncestorDirs(resolvedRoot: string, deletedCanonicalRelPath: string): Promise<void> {
  const parts = deletedCanonicalRelPath.split("/");
  const topDir = parts[0] ?? "";
  let stopRoot: string | null = null;
  if (
    topDir === "02_世界设定" &&
    parts.length >= 4 &&
    (SETTING_CATEGORY_DIR_NAMES as readonly string[]).includes(parts[1] ?? "")
  ) {
    stopRoot = path.resolve(resolvedRoot, topDir, parts[1]!);
  } else if ((RECURSIVE_FORMAL_DIRS as readonly string[]).includes(topDir)) {
    stopRoot = path.resolve(resolvedRoot, topDir);
  } else if (
    (topDir === "00_前期研究" && parts[1] === "_资料库" && parts.length >= 4) ||
    (topDir === "06_执行计划" && parts[1] === "包装物料" && parts.length >= 4)
  ) {
    stopRoot = path.resolve(resolvedRoot, topDir, parts[1]!);
  }
  if (!stopRoot) {
    return;
  }

  let cursor = path.dirname(path.resolve(resolvedRoot, ...parts));

  while (
    normalizeCompare(path.resolve(cursor)) !== normalizeCompare(stopRoot) &&
    isInsideOrSame(stopRoot, cursor)
  ) {
    let stat: fs.Stats;
    try {
      stat = await fs.lstat(cursor);
    } catch {
      break;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      break;
    }
    let entries: string[];
    try {
      entries = await fs.readdir(cursor);
    } catch {
      break;
    }
    if (entries.length > 0) {
      break;
    }
    try {
      await fs.rmdir(cursor);
    } catch {
      break;
    }
    const parent = path.dirname(cursor);
    if (normalizeCompare(parent) === normalizeCompare(cursor)) {
      break;
    }
    cursor = parent;
  }
}

function isBatchFullyResolved(batch: ExternalReviewBatch, manifest: ReviewBaselineManifest): boolean {
  if (batch.files.length === 0) return true;
  const manifestIndex =
    process.platform === "win32" || process.platform === "darwin"
      ? buildCaseInsensitiveIndex(Object.entries(manifest.files))
      : null;
  return batch.files.every((file) => {
    if (file.resolution !== undefined) return true;
    // 重拼回基准的无差异待确认条目（baselineSha256 === currentSha256）须由导演显式保留，不得随同批次其他文件自动结案
    if (file.baselineSha256 === file.currentSha256) {
      return false;
    }
    const base = manifestIndex
      ? lookupCaseInsensitive(manifestIndex, file.relPath)?.value
      : manifest.files[file.relPath];
    // 若基线已推进到该条目推送时的目标哈希，则视为已并入
    if (file.currentSha256 === null) {
      return base === undefined;
    }
    return base?.sha256 === file.currentSha256;
  });
}

interface ResolveQueueOptions {
  checkDerivedReverted?: boolean;
  preKeepBaselineByPath?: ReadonlyMap<string, string | null>;
  targetBatchCreatedAt?: string;
  reassembledChangedPaths?: ReadonlySet<string>;
  preReassembleShasByPath?: ReadonlyMap<string, { sha256: string | null; rawSha256: string | null }>;
  partialDetailByPath?: ReadonlyMap<string, ExternalReviewPartialDetail>;
}

async function resolveQueueEntries(
  projectRoot: string,
  manifest: ReviewBaselineManifest,
  relPathsSet: ReadonlySet<string>,
  decision: "kept" | "reverted" | "partially-kept",
  batchId?: string,
  options: ResolveQueueOptions = {}
): Promise<{
  updatedBatchIds: string[];
  resolvedBatchIds: string[];
  fullyRevertedBatchIds: string[];
  partiallyRevertedFilesByBatch: Map<string, Set<string>>;
}> {
  const batches = await listExternalReviewBatchesUnlocked(projectRoot);
  const now = new Date().toISOString();
  const updatedBatchIds: string[] = [];
  const resolvedBatchIds: string[] = [];
  const fullyRevertedBatchIds: string[] = [];
  const partiallyRevertedFilesByBatch = new Map<string, Set<string>>();
  const caseInsensitiveOs = process.platform === "win32" || process.platform === "darwin";
  const pathKey = (rel: string): string => (caseInsensitiveOs ? rel.toLowerCase() : rel);
  const relPathKeys = new Set([...relPathsSet].map(pathKey));
  const reassembledKeys = options.reassembledChangedPaths
    ? new Set([...options.reassembledChangedPaths].map(pathKey))
    : null;
  const manifestIndex = caseInsensitiveOs
    ? buildCaseInsensitiveIndex(Object.entries(manifest.files))
    : null;
  const preKeepByKey = options.preKeepBaselineByPath
    ? new Map([...options.preKeepBaselineByPath.entries()].map(([k, v]) => [pathKey(k), v]))
    : null;
  const preReassembleByKey = options.preReassembleShasByPath
    ? new Map([...options.preReassembleShasByPath.entries()].map(([k, v]) => [pathKey(k), v]))
    : null;
  const partialDetailByKey = options.partialDetailByPath
    ? new Map([...options.partialDetailByPath.entries()].map(([k, v]) => [pathKey(k), v]))
    : null;
  const isExplicitTargetBatchOp = Boolean(batchId && batchId !== UNPUSHED_BATCH_ID);
  const checkDerivedReverted = options.checkDerivedReverted === true;

  for (const batch of batches) {
    if (batch.status !== "pending") continue;
    // 严格限定目标批次：不再把 __unpushed__ 或缺省 batchId 无条件视为所有待审批次的目标
    const isTargetBatch = Boolean(
      isExplicitTargetBatchOp && batch.batchId === batchId
    );
    let changed = false;

    const nextFiles: ExternalReviewFileEntry[] = [];
    const revertedFilesInBatch = new Set<string>();
    const markFileReverted = (entry: ExternalReviewFileEntry): void => {
      changed = true;
      revertedFilesInBatch.add(entry.relPath);
      nextFiles.push({ ...entry, resolution: "reverted", resolvedAt: now });
    };
    for (const file of batch.files) {
      if (file.resolution !== undefined) {
        nextFiles.push(file);
        continue;
      }
      const pk = pathKey(file.relPath);
      const manifestMatch = manifestIndex
        ? lookupCaseInsensitive(manifestIndex, file.relPath)
        : manifest.files[file.relPath]
          ? { key: file.relPath, value: manifest.files[file.relPath]! }
          : undefined;
      const baseSha = manifestMatch?.value.sha256 ?? null;
      const matchesTargetRel = relPathKeys.has(pk);

      if (decision === "kept") {
        if (matchesTargetRel && (isTargetBatch || baseSha === file.currentSha256)) {
          changed = true;
          nextFiles.push({ ...file, resolution: "kept", resolvedAt: now });
          continue;
        }
        // 显式推送批次执行「保留」推进基线后，将同基线或更早的待审批次中同路径未处理条目标记为 superseded，
        // 避免 push B1 -> 提修改 -> push B2 -> 保留 B2 导致 B1 永久卡死；__unpushed__ 保留绝不触发此分支。
        if (matchesTargetRel && isExplicitTargetBatchOp && !isTargetBatch) {
          const samePreBaseline = preKeepByKey !== null && preKeepByKey.has(pk) && file.baselineSha256 === preKeepByKey.get(pk);
          const isOlderOrSameTime = options.targetBatchCreatedAt !== undefined && batch.createdAt <= options.targetBatchCreatedAt;
          if (samePreBaseline || isOlderOrSameTime) {
            changed = true;
            nextFiles.push({ ...file, resolution: "superseded", resolvedAt: now });
            continue;
          }
        }
      } else if (decision === "partially-kept") {
        if (matchesTargetRel && isTargetBatch) {
          changed = true;
          const partialDetail = partialDetailByKey?.get(pk);
          nextFiles.push({
            ...file,
            resolution: "partially-kept",
            ...(partialDetail ? { partialDetail } : {}),
            resolvedAt: now
          });
          continue;
        }
        // 显式推送批次局部保留推进基线后，同 A1-01 收敛同基线或更早的待审批次；__unpushed__ 绝不触发此分支。
        if (matchesTargetRel && isExplicitTargetBatchOp && !isTargetBatch) {
          const samePreBaseline = preKeepByKey !== null && preKeepByKey.has(pk) && file.baselineSha256 === preKeepByKey.get(pk);
          const isOlderOrSameTime = options.targetBatchCreatedAt !== undefined && batch.createdAt <= options.targetBatchCreatedAt;
          if (samePreBaseline || isOlderOrSameTime) {
            changed = true;
            nextFiles.push({ ...file, resolution: "superseded", resolvedAt: now });
            continue;
          }
        }
        // 上游局部保留触发重拼后，若波及同批/其他待审批次中尚未漂移的共享派生文件，则同步刷新其派生快照
        if (
          !matchesTargetRel &&
          checkDerivedReverted &&
          reassembledKeys !== null &&
          reassembledKeys.has(pk) &&
          file.baselineSha256 === baseSha
        ) {
          const diskFile = await readDiskFileForReview(projectRoot, file.relPath);
          const diskSha = diskFile?.sha256 ?? null;
          const preReassemble = preReassembleByKey?.get(pk);
          const trackedPreState =
            preReassemble !== undefined &&
            (file.currentSha256 === preReassemble.sha256 ||
              (preReassemble.rawSha256 !== null && file.currentSha256 === preReassemble.rawSha256));
          if (trackedPreState) {
            const beforeBuf =
              baseSha !== null
                ? await readBaselineSnapshotBuffer(projectRoot, manifestMatch?.key ?? file.relPath)
                : null;
            const diff = buildGuardedFileDiff(beforeBuf, diskFile?.buffer ?? null);
            if (diff.skip) {
              markFileReverted(file);
              continue;
            }
            if (diskSha !== file.currentSha256) {
              changed = true;
              nextFiles.push({
                ...file,
                changeType: baseSha === null ? "added" : diskFile === null ? "deleted" : "modified",
                currentSha256: diskSha,
                fieldDiffs: diff.fieldDiffs,
                lineDiffSummary: diff.lineDiffSummary
              });
              continue;
            }
          }
        }
      } else {
        if (matchesTargetRel && isTargetBatch) {
          markFileReverted(file);
          continue;
        }
        // 无论是否触发重拼，只要同路径（或重拼波及的衍生文件）磁盘真实状态已回到该条目对应的基线，则同步收敛避免幽灵批次
        if (matchesTargetRel || checkDerivedReverted) {
          const diskFile = await readDiskFileForReview(projectRoot, file.relPath);
          const diskSha = diskFile?.sha256 ?? null;
          let diskMatchesBaseline = diskSha === baseSha;
          if (!diskMatchesBaseline && diskFile !== null && baseSha !== null) {
            const baselineSnap = await readBaselineSnapshotBuffer(projectRoot, manifestMatch?.key ?? file.relPath);
            if (baselineSnap !== null && isNormalizedTextEqual(diskFile.buffer, baselineSnap)) {
              diskMatchesBaseline = true;
            }
          }
          if (diskMatchesBaseline && file.baselineSha256 === baseSha) {
            markFileReverted(file);
            continue;
          }
          // 局部撤销上游 03_分镜与镜头/ 或 02_世界设定/ 后重跑 assembleContentTree 改写了共享派生文件（如 01_分镜总表.md）：
          // 仅当该条目在重拼前尚未漂移（trackedPreState === true）时才同步刷新其派生快照，
          // 绝不覆写用户在推审后手改过的混合文件条目，确保乐观锁 409 review-file-drifted 保护不被绕过。
          if (
            reassembledKeys !== null &&
            reassembledKeys.has(pk) &&
            file.baselineSha256 === baseSha
          ) {
            const preReassemble = preReassembleByKey?.get(pk);
            const trackedPreState =
              preReassemble !== undefined &&
              (file.currentSha256 === preReassemble.sha256 ||
                (preReassemble.rawSha256 !== null && file.currentSha256 === preReassemble.rawSha256));
            if (trackedPreState) {
              const beforeBuf =
                baseSha !== null
                  ? await readBaselineSnapshotBuffer(projectRoot, manifestMatch?.key ?? file.relPath)
                  : null;
              const diff = buildGuardedFileDiff(beforeBuf, diskFile?.buffer ?? null);
              if (diff.skip) {
                markFileReverted(file);
                continue;
              }
              if (diskSha !== file.currentSha256) {
                changed = true;
                nextFiles.push({
                  ...file,
                  changeType: baseSha === null ? "added" : diskFile === null ? "deleted" : "modified",
                  currentSha256: diskSha,
                  fieldDiffs: diff.fieldDiffs,
                  lineDiffSummary: diff.lineDiffSummary
                });
                continue;
              }
            }
          }
        }
      }
      nextFiles.push(file);
    }

    const nextBatch: ExternalReviewBatch = { ...batch, files: nextFiles };
    const fullyResolved = isBatchFullyResolved(nextBatch, manifest);
    if (fullyResolved) {
      nextBatch.status = "resolved";
      nextBatch.resolvedAt = now;
      changed = true;
      resolvedBatchIds.push(batch.batchId);
      if (
        decision === "reverted" &&
        nextFiles.length > 0 &&
        nextFiles.every((entry) => entry.resolution === "reverted")
      ) {
        fullyRevertedBatchIds.push(batch.batchId);
      }
    }

    if (revertedFilesInBatch.size > 0) {
      partiallyRevertedFilesByBatch.set(batch.batchId, revertedFilesInBatch);
    }

    if (changed) {
      updatedBatchIds.push(batch.batchId);
      await atomicWriteUtf8(
        queueBatchAbsPath(projectRoot, batch.batchId),
        `${JSON.stringify(nextBatch, null, 2)}\n`,
        projectRoot
      );
    }
  }

  return { updatedBatchIds, resolvedBatchIds, fullyRevertedBatchIds, partiallyRevertedFilesByBatch };
}

/**
 * 「保留」：先全量预检（正式文件白名单、批次归属、磁盘哈希乐观锁），通过后再写入 `.cranefilm/review-baseline/` 并更新队列批次状态。
 */
export async function acceptReviewFiles(
  projectRoot: string,
  input: AcceptReviewFilesInput
): Promise<AcceptReviewFilesResult> {
  const resolvedRoot = path.resolve(projectRoot);
  return withReviewFileLock(resolvedRoot, { createAvwIfMissing: false }, async () => {
    const existingManifest = await readManifestIfExists(resolvedRoot);
    const { targets, targetBatch, normalizedBatchId } = await prepareReviewTargets(resolvedRoot, existingManifest, input, "keep");

    const preKeepBaselineByPath = new Map<string, string | null>();
    for (const target of targets) {
      preKeepBaselineByPath.set(target.canonicalRelPath, target.baselineEntry?.sha256 ?? null);
    }

    if (!existingManifest) {
      throw new ReviewQueueError(
        "review-baseline-missing",
        409,
        "尚未建立审核基线（.cranefilm/review-baseline/manifest.json 不存在），无法保留改动。"
      );
    }
    const manifest = existingManifest;
    const acceptedRelPaths: string[] = [];
    const now = new Date().toISOString();
    const snapshotRollbacks: Array<{ snapAbs: string; prevBuffer: Buffer | null }> = [];

    for (const target of targets) {
      const snapAbs = baselineSnapshotAbsPath(resolvedRoot, target.canonicalRelPath);
      const checked = await resolveSafeBaselineSnapshotPath(resolvedRoot, target.canonicalRelPath);
      if (checked.status === "unsafe") {
        throw new ReviewQueueError(
          "review-snapshot-missing",
          409,
          `基线快照「${target.canonicalRelPath}」不安全（${checked.reason}），已拒绝保留。`,
          { relPaths: [target.canonicalRelPath] }
        );
      }
      const prevBuffer = checked.status === "ok" ? await fs.readFile(checked.realSnap) : null;
      snapshotRollbacks.push({ snapAbs, prevBuffer });
    }

    try {
      for (const target of targets) {
        const snapAbs = baselineSnapshotAbsPath(resolvedRoot, target.canonicalRelPath);
        if (target.existsOnDisk && target.diskBuffer !== null && target.diskSha256 !== null) {
          await atomicWriteUtf8(snapAbs, target.diskBuffer, resolvedRoot);
          manifest.files[target.canonicalRelPath] = {
            sha256: target.diskSha256,
            bytes: target.diskBuffer.byteLength,
            updatedAt: now
          };
        } else {
          const checked = await resolveSafeBaselineSnapshotPath(resolvedRoot, target.canonicalRelPath);
          if (checked.status === "unsafe") {
            throw new ReviewQueueError(
              "review-snapshot-missing",
              409,
              `基线快照「${target.canonicalRelPath}」不安全（${checked.reason}），已拒绝删除。`,
              { relPaths: [target.canonicalRelPath] }
            );
          }
          if (checked.status === "ok") {
            await fs.unlink(checked.realSnap).catch(() => undefined);
          }
          delete manifest.files[target.canonicalRelPath];
        }
        acceptedRelPaths.push(target.canonicalRelPath);
      }

      manifest.updatedAt = now;
      await atomicWriteUtf8(
        baselineManifestAbsPath(resolvedRoot),
        `${JSON.stringify(manifest, null, 2)}\n`,
        resolvedRoot
      );
    } catch (error) {
      for (let i = snapshotRollbacks.length - 1; i >= 0; i -= 1) {
        const item = snapshotRollbacks[i]!;
        if (item.prevBuffer !== null) {
          await atomicWriteUtf8(item.snapAbs, item.prevBuffer, resolvedRoot).catch(() => undefined);
        } else {
          await fs.unlink(item.snapAbs).catch(() => undefined);
        }
      }
      throw error;
    }

    const { updatedBatchIds, resolvedBatchIds } = await resolveQueueEntries(
      resolvedRoot,
      manifest,
      new Set(acceptedRelPaths),
      "kept",
      normalizedBatchId,
      {
        preKeepBaselineByPath,
        ...(targetBatch?.createdAt ? { targetBatchCreatedAt: targetBatch.createdAt } : {})
      }
    );

    await maybeAutoArchiveResolvedBatchesUnlocked(resolvedRoot);

    return { acceptedRelPaths, updatedBatchIds, resolvedBatchIds };
  });
}

/**
 * 「归档/忽略」显式推送批次中已过期或漂移的条目：不修改磁盘正式文件，也不推进审阅基线，
 * 仅将目标条目标记为 `"dismissed"` 并在全批次处理完毕时将批次状态更新为 `"resolved"`。
 */
export async function dismissReviewFiles(
  projectRoot: string,
  input: DismissReviewFilesInput
): Promise<DismissReviewFilesResult> {
  const resolvedRoot = path.resolve(projectRoot);
  // 严格两级全序：先持 Level 1 (project-write) 再进 Level 2 (review-queue)，
  // 因为归档/忽略批次可能触发返修工单自动重开并重投影 待返修批注.md。
  return withProjectFileLock(
    resolvedRoot,
    "project-write",
    () =>
      withReviewFileLock(resolvedRoot, { createAvwIfMissing: false }, async () => {
    const normalizedBatchId = typeof input.batchId === "string" ? input.batchId.trim() : "";
    if (normalizedBatchId.length === 0) {
      throw new ReviewQueueError(
        "review-batch-required",
        400,
        "必须提供有效的审核批次编号（batchId），不能省略批次执行归档。"
      );
    }
    if (normalizedBatchId === UNPUSHED_BATCH_ID) {
      throw new ReviewQueueError(
        "review-batch-not-found",
        400,
        "未推送改动虚拟批次（__unpushed__）无法归档，请直接执行保留或撤销。",
        { batchId: normalizedBatchId }
      );
    }

    const batch = await readPendingBatchOrThrow(resolvedRoot, normalizedBatchId);
    const batchFileIndex = buildCaseInsensitiveIndex(batch.files.map((entry) => [entry.relPath, entry] as const));
    const targetRelPaths = new Set<string>();

    if (input.relPaths !== undefined) {
      if (!Array.isArray(input.relPaths) || input.relPaths.length === 0) {
        throw new ReviewQueueError("path-refused", 400, "至少需要指定一份待归档的文件路径。");
      }
      for (const rawRelPath of input.relPaths) {
        const safe = await safeResolveProjectPath(resolvedRoot, rawRelPath);
        if (!safe.ok) {
          throw new ReviewQueueError("path-refused", 400, safe.reason, { relPaths: [rawRelPath] });
        }
        const matched = lookupCaseInsensitive(batchFileIndex, safe.relPosixPath);
        if (!matched) {
          throw new ReviewQueueError(
            "review-file-not-in-batch",
            400,
            `文稿「${safe.relPosixPath}」不属于审核批次「${batch.title || batch.batchId}」。`,
            { batchId: batch.batchId, relPaths: [safe.relPosixPath] }
          );
        }
        if (matched.value.resolution !== undefined) {
          throw new ReviewQueueError(
            "review-file-already-resolved",
            409,
            `文稿「${matched.key}」在当前批次中已被处理，不能重复归档。`,
            { batchId: batch.batchId, relPaths: [matched.key] }
          );
        }
        targetRelPaths.add(matched.key);
      }
    } else {
      for (const entry of batch.files) {
        if (entry.resolution === undefined) {
          targetRelPaths.add(entry.relPath);
        }
      }
      if (targetRelPaths.size === 0) {
        throw new ReviewQueueError(
          "review-file-already-resolved",
          409,
          `审核批次「${batch.title || batch.batchId}」已无未处理条目。`,
          { batchId: batch.batchId }
        );
      }
    }

    const now = new Date().toISOString();
    const trimmedReason = input.reason?.trim();
    const dismissedRelPaths: string[] = [];
    const nextFiles = batch.files.map((entry) => {
      if (!targetRelPaths.has(entry.relPath) || entry.resolution !== undefined) {
        return entry;
      }
      dismissedRelPaths.push(entry.relPath);
      return {
        ...entry,
        resolution: "dismissed" as const,
        ...(trimmedReason ? { resolutionReason: trimmedReason } : {}),
        resolvedAt: now
      };
    });

    const manifest = await readManifestIfExists(resolvedRoot);
    const nextBatch: ExternalReviewBatch = { ...batch, files: nextFiles };
    const batchResolved = manifest
      ? isBatchFullyResolved(nextBatch, manifest)
      : nextFiles.every((entry) => entry.resolution !== undefined);
    if (batchResolved) {
      nextBatch.status = "resolved";
      nextBatch.resolvedAt = now;
    }

    await atomicWriteUtf8(
      queueBatchAbsPath(resolvedRoot, batch.batchId),
      `${JSON.stringify(nextBatch, null, 2)}\n`,
      resolvedRoot
    );

    const reopenedAnnotationIds: string[] = [];
    const zeroKeptFullDismiss =
      batchResolved &&
      nextFiles.length > 0 &&
      nextFiles.every((entry) => entry.resolution === "dismissed" || entry.resolution === "reverted");
    if (zeroKeptFullDismiss || dismissedRelPaths.length > 0) {
      try {
        const reopened = zeroKeptFullDismiss
          ? await reopenAnnotationsForRevertedBatch(resolvedRoot, batch.batchId)
          : await reopenAnnotationsForRevertedBatch(resolvedRoot, batch.batchId, {
              relPaths: new Set(dismissedRelPaths)
            });
        reopenedAnnotationIds.push(...reopened.reopenedAnnotationIds);
      } catch (error: unknown) {
        console.warn(
          `[review-queue] 归档批次 ${batch.batchId} 后自动重开返修工单失败：${error instanceof Error ? error.message : String(error)}`
        );
      }
    }

    await maybeAutoArchiveResolvedBatchesUnlocked(resolvedRoot);

    return {
      batchId: batch.batchId,
      dismissedRelPaths,
      batchResolved,
      ...(reopenedAnnotationIds.length > 0 ? { reopenedAnnotationIds } : {})
    };
      }),
    { createAvwIfMissing: false }
  );
}

/**
 * 「撤销」：先全量预检（正式文件白名单、Windows 大小写规范化、目录/符号链接阻断、批次归属、磁盘哈希乐观锁），
 * 恢复基线快照或通过 `fs.unlink` 删除新增普通文件并清理残留空子目录；
 * 仅当本次撤销包含上游 `03_分镜与镜头/` 或 `02_世界设定/` 文件时才以非破坏模式（`force: false`，保留备份）重跑 `assembleContentTree`。
 */
export async function revertReviewFiles(
  projectRoot: string,
  input: RevertReviewFilesInput
): Promise<RevertReviewFilesResult> {
  const resolvedRoot = path.resolve(projectRoot);
  // 严格两级全序：先持 Level 1 (project-write) 再进 Level 2 (review-queue)，
  // 因为内部会改写正式文稿并重跑 assembleContentTree，消除与桌面端的 AB-BA 死锁。
  return withProjectFileLock(
    resolvedRoot,
    "project-write",
    () =>
      withReviewFileLock(resolvedRoot, { createAvwIfMissing: false }, async () => {
        const manifest = await readManifestIfExists(resolvedRoot);
    const { targets, normalizedBatchId } = await prepareReviewTargets(resolvedRoot, manifest, input, "revert");
    if (!manifest) {
      throw new ReviewQueueError(
        "review-baseline-missing",
        409,
        "尚未建立审核基线（.cranefilm/review-baseline/manifest.json 不存在），无法撤销改动。"
      );
    }

    const snapBuffers = new Map<string, Buffer>();
    for (const target of targets) {
      if (target.baselineEntry) {
        const buf = await readSafeBaselineSnapshotBuffer(resolvedRoot, target.canonicalRelPath);
        if (!buf) {
          throw new ReviewQueueError(
            "review-snapshot-missing",
            409,
            `基线快照「${target.canonicalRelPath}」缺失、不是普通文件或越出基线目录，已拒绝恢复。`,
            { relPaths: [target.canonicalRelPath] }
          );
        }
        snapBuffers.set(target.canonicalRelPath, buf);
      }
    }

    const revertedRelPaths: string[] = [];
    const deletedRelPaths: string[] = [];
    const fileRollbacks: Array<{ absPath: string; prevBuffer: Buffer | null }> = [];
    let affectedUpstreamContent = false;

    try {
      for (const target of targets) {
        if (target.baselineEntry) {
          const buf = snapBuffers.get(target.canonicalRelPath)!;
          await atomicWriteUtf8(target.absolutePath, buf, resolvedRoot);
          fileRollbacks.push({ absPath: target.absolutePath, prevBuffer: target.diskBuffer });
        } else {
          // 撤销新增文件：删除前再次用 lstat 核实确为普通文件且非符号链接/目录，严格使用 fs.unlink，绝不递归删除
          let stat: fs.Stats | null = null;
          try {
            stat = await fs.lstat(target.absolutePath);
          } catch (err: unknown) {
            if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
              throw err;
            }
          }
          if (stat !== null) {
            if (!stat.isFile() || stat.isSymbolicLink() || stat.isDirectory()) {
              throw new ReviewQueueError(
                "non-file-target",
                400,
                `目标「${target.canonicalRelPath}」不是普通文件，已拒绝删除。`,
                { relPaths: [target.canonicalRelPath] }
              );
            }
            await fs.unlink(target.absolutePath);
            fileRollbacks.push({ absPath: target.absolutePath, prevBuffer: target.diskBuffer });
          }
          deletedRelPaths.push(target.canonicalRelPath);
        }

        if (
          target.canonicalRelPath.startsWith("03_分镜与镜头/") ||
          target.canonicalRelPath.startsWith("02_世界设定/")
        ) {
          affectedUpstreamContent = true;
        }
        revertedRelPaths.push(target.canonicalRelPath);
      }
    } catch (error) {
      for (let i = fileRollbacks.length - 1; i >= 0; i -= 1) {
        const rb = fileRollbacks[i]!;
        if (rb.prevBuffer !== null) {
          await atomicWriteUtf8(rb.absPath, rb.prevBuffer, resolvedRoot).catch(() => undefined);
        } else {
          await fs.unlink(rb.absPath).catch(() => undefined);
        }
      }
      throw error;
    }

    for (const deletedRel of deletedRelPaths) {
      await cleanupEmptyAncestorDirs(resolvedRoot, deletedRel);
    }

    let reassembled = false;
    let reassembleWarning: string | undefined;
    let reassembledChangedPaths: ReadonlySet<string> | undefined;
    let preReassembleShasByPath: Map<string, { sha256: string | null; rawSha256: string | null }> | undefined;
    if (affectedUpstreamContent) {
      // 在重拼改写派生文件前记录各待审未处理文件的当前磁盘哈希，以便重拼后精准刷新仍受影响的共享派生条目
      const caseInsensitiveOs = process.platform === "win32" || process.platform === "darwin";
      const pathKey = (rel: string): string => (caseInsensitiveOs ? rel.toLowerCase() : rel);
      const pendingBeforeReassemble = await listExternalReviewBatchesUnlocked(resolvedRoot);
      const revertedSet = new Set(revertedRelPaths.map(pathKey));
      preReassembleShasByPath = new Map();
      for (const pendingBatch of pendingBeforeReassemble) {
        if (pendingBatch.status !== "pending") continue;
        for (const entry of pendingBatch.files) {
          if (entry.resolution !== undefined || revertedSet.has(pathKey(entry.relPath))) continue;
          if (preReassembleShasByPath.has(entry.relPath)) continue;
          const diskInfo = await readDiskFileForReview(resolvedRoot, entry.relPath);
          preReassembleShasByPath.set(entry.relPath, {
            sha256: diskInfo?.sha256 ?? null,
            rawSha256: diskInfo?.rawSha256 ?? null
          });
        }
      }
      // 严格非破坏重拼：不传 force: true、不传 skipBackup: true，确保无关镜头的人工精修 100% 完好保留
      try {
        const assembleRes = await assembleContentTree(resolvedRoot, { force: false });
        const failedKeySet = new Set(
          assembleRes.writeFailures.map((f) => pathKey(normalizePosix(f.relPath)))
        );
        if (!assembleRes.ok || assembleRes.writeFailures.length > 0) {
          reassembleWarning =
            assembleRes.writeFailures.length > 0
              ? assembleRes.writeFailures.map((f) => `${normalizePosix(f.relPath)}（${f.message}）`).join("；")
              : assembleRes.issues.map((issue) => issue.message).filter((m) => m.length > 0).join("；") ||
                `内容树重拼未成功（模式：${assembleRes.mode}）。`;
          console.warn(`[review-queue] 撤销后自动重拼内容树未完全成功：${reassembleWarning}`);
        }
        reassembled = assembleRes.mode === "content-tree" && assembleRes.writeFailures.length === 0;
        reassembledChangedPaths = new Set(
          assembleRes.changes
            .filter(
              (change) =>
                change.kind !== "unchanged" && !failedKeySet.has(pathKey(normalizePosix(change.relPath)))
            )
            .map((change) => normalizePosix(change.relPath))
        );
      } catch (error: unknown) {
        reassembleWarning = error instanceof Error ? error.message : String(error);
        console.warn(`[review-queue] 撤销后自动重拼内容树失败：${reassembleWarning}`);
      }
    }

    const { updatedBatchIds, resolvedBatchIds, fullyRevertedBatchIds, partiallyRevertedFilesByBatch } =
      await resolveQueueEntries(
        resolvedRoot,
        manifest,
        new Set(revertedRelPaths),
        "reverted",
        normalizedBatchId,
        {
          checkDerivedReverted: reassembled,
          ...(reassembledChangedPaths ? { reassembledChangedPaths } : {}),
          ...(preReassembleShasByPath ? { preReassembleShasByPath } : {})
        }
      );

    const reopenedAnnotationIds: string[] = [];
    const seenReopened = new Set<string>();
    const fullyRevertedSet = new Set(fullyRevertedBatchIds);
    for (const revertedBatchId of fullyRevertedBatchIds) {
      try {
        const reopened = await reopenAnnotationsForRevertedBatch(resolvedRoot, revertedBatchId);
        for (const id of reopened.reopenedAnnotationIds) {
          if (!seenReopened.has(id)) {
            seenReopened.add(id);
            reopenedAnnotationIds.push(id);
          }
        }
      } catch (error: unknown) {
        console.warn(
          `[review-queue] 撤销批次 ${revertedBatchId} 后自动重开返修工单失败：${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
    for (const [revertedBatchId, revertedFiles] of partiallyRevertedFilesByBatch.entries()) {
      if (fullyRevertedSet.has(revertedBatchId) || revertedFiles.size === 0) {
        continue;
      }
      try {
        const reopened = await reopenAnnotationsForRevertedBatch(resolvedRoot, revertedBatchId, {
          relPaths: revertedFiles
        });
        for (const id of reopened.reopenedAnnotationIds) {
          if (!seenReopened.has(id)) {
            seenReopened.add(id);
            reopenedAnnotationIds.push(id);
          }
        }
      } catch (error: unknown) {
        console.warn(
          `[review-queue] 局部撤销批次 ${revertedBatchId} 后自动重开返修工单失败：${error instanceof Error ? error.message : String(error)}`
        );
      }
    }

    await maybeAutoArchiveResolvedBatchesUnlocked(resolvedRoot);

    return {
      revertedRelPaths,
      reassembled,
      ...(reassembleWarning ? { reassembleWarning } : {}),
      updatedBatchIds,
      resolvedBatchIds,
      ...(reopenedAnnotationIds.length > 0 ? { reopenedAnnotationIds } : {})
    };
      }),
    { createAvwIfMissing: false }
  );
}

/**
 * 纯只读判定待审队列中单份文件是否支持字段级局部保留/撤回（零写入、零加锁）。
 */
export async function assessExternalReviewFilePartialCapability(
  projectRoot: string,
  file: ExternalReviewFileEntry
): Promise<FilePartialCapability> {
  if (file.changeType !== "modified") {
    return assessFilePartialCapability("", "", file.relPath, file.changeType);
  }
  if (!isMarkdownFileName(file.relPath.trim())) {
    return assessFilePartialCapability("", "", file.relPath, file.changeType);
  }

  const resolvedRoot = path.resolve(projectRoot);
  const [beforeBuf, diskFile] = await Promise.all([
    readBaselineSnapshotBuffer(resolvedRoot, file.relPath),
    readDiskFileForReview(resolvedRoot, file.relPath)
  ]);

  if (!beforeBuf || !diskFile) {
    return {
      partialCapable: false,
      partialBlockedReason: "缺少改前基线快照或当前文稿，暂不支持按字段局部保留，请直接整份保留或撤销。",
      editableFieldKeys: [],
      nonEditableFieldKeys: [],
      autoBlockFieldKeys: []
    };
  }

  if (
    isBinaryBuffer(beforeBuf) ||
    isBinaryBuffer(diskFile.buffer) ||
    beforeBuf.byteLength > MAX_REVIEW_TEXT_BYTES ||
    diskFile.buffer.byteLength > MAX_REVIEW_TEXT_BYTES
  ) {
    return {
      partialCapable: false,
      partialBlockedReason: "二进制内容或超过 1MB 的大文件不支持按字段局部保留，请直接整份保留或撤销。",
      editableFieldKeys: [],
      nonEditableFieldKeys: [],
      autoBlockFieldKeys: []
    };
  }

  const baselineSha = sha256ReviewContent(beforeBuf);
  const baselineRawSha = sha256Buffer(beforeBuf);
  const baselineMatches =
    file.baselineSha256 === null || file.baselineSha256 === baselineSha || file.baselineSha256 === baselineRawSha;
  if (!baselineMatches) {
    return {
      partialCapable: false,
      partialBlockedReason: "审阅基线已推进，该旧批次条目已过期，请刷新队列核对或归档。",
      editableFieldKeys: [],
      nonEditableFieldKeys: [],
      autoBlockFieldKeys: []
    };
  }

  const diskMatches =
    file.currentSha256 === null || file.currentSha256 === diskFile.sha256 || file.currentSha256 === diskFile.rawSha256;
  if (!diskMatches) {
    return {
      partialCapable: false,
      partialBlockedReason: "本地文稿自本批次推送后已再次变动，请刷新队列核对最新改动。",
      editableFieldKeys: [],
      nonEditableFieldKeys: [],
      autoBlockFieldKeys: []
    };
  }

  return assessFilePartialCapability(
    beforeBuf.toString("utf8"),
    diskFile.buffer.toString("utf8"),
    file.relPath,
    file.changeType
  );
}

/**
 * 外部审核单文件字段级局部保留 / 撤回（一次勾选定案）：
 * - 严格遵守 Level 1 (`project-write`) → Level 2 (`review-queue`) 全序锁；
 * - 复用 `prepareReviewTargets` 双 SHA256 乐观锁（并校验调用方可选传入的 expectedBaselineSha256/expectedDiskSha256）；
 * - 执行 `computePartialFieldMerge` 4 道护栏（任一失败零写盘）；全留/全撤等价复用整文件 `acceptReviewFiles` / `revertReviewFiles`；
 * - 混合态原子写混合稿并推进该文件基线，若位于 `03_分镜与镜头/` 或 `02_世界设定/` 则安全执行 `assembleContentTree({ force: false })`
 *   并将随之刷新且此前干净的自动预览/派生文件同步回基线快照，杜绝刚局部审完立刻冒出 `__unpushed__` 幽灵改动；
 * - 记录 `resolution: "partially-kept"` + `partialDetail` 并执行 A1-01 `superseded` 跨批次收敛（严守 `__unpushed__` 不消掉显式批次）。
 */
export async function applyPartialReviewFile(
  projectRoot: string,
  input: ApplyPartialReviewFileInput
): Promise<ApplyPartialReviewFileResult> {
  const normalizedBatchIdInput = typeof input.batchId === "string" ? input.batchId.trim() : "";
  const normalizedRelPathInput = typeof input.relPath === "string" ? input.relPath.trim() : "";
  if (normalizedBatchIdInput.length === 0) {
    throw new ReviewQueueError(
      "review-batch-required",
      400,
      "必须提供有效的审核批次编号（batchId，或未推送改动批次 __unpushed__）。"
    );
  }
  if (normalizedRelPathInput.length === 0) {
    throw new ReviewQueueError("path-refused", 400, "relPath 不能为空。");
  }
  if (!Array.isArray(input.keepFieldKeys) || !Array.isArray(input.revertFieldKeys)) {
    throw new ReviewQueueError(
      "review-partial-invalid-selection",
      400,
      "keepFieldKeys 与 revertFieldKeys 必须为字符串数组。"
    );
  }

  const resolvedRoot = path.resolve(projectRoot);
  return withProjectFileLock(
    resolvedRoot,
    "project-write",
    () =>
      withReviewFileLock(resolvedRoot, { createAvwIfMissing: false }, async () => {
        const existingManifest = await readManifestIfExists(resolvedRoot);
        const { targets, targetBatch, normalizedBatchId } = await prepareReviewTargets(
          resolvedRoot,
          existingManifest,
          { batchId: normalizedBatchIdInput, relPaths: [normalizedRelPathInput] },
          "revert"
        );
        if (!existingManifest) {
          throw new ReviewQueueError(
            "review-baseline-missing",
            409,
            "尚未建立审核基线（.cranefilm/review-baseline/manifest.json 不存在），无法执行字段级局部保留。"
          );
        }
        const manifest = existingManifest;
        const target = targets[0]!;
        const batchEntry = target.batchFileEntry;

        // 额外核对调用方显式传入的双 SHA256 乐观锁（防界面过期视图误覆盖）
        const actualBaselineSha = target.baselineEntry?.sha256 ?? null;
        const actualDiskSha = target.diskSha256;
        const actualDiskRawSha = target.diskBuffer !== null ? sha256Buffer(target.diskBuffer) : null;
        const callerBaselineDrifted =
          input.expectedBaselineSha256 !== undefined && actualBaselineSha !== input.expectedBaselineSha256;
        const callerDiskDrifted =
          input.expectedDiskSha256 !== undefined &&
          actualDiskSha !== input.expectedDiskSha256 &&
          !(input.expectedDiskSha256 !== null && actualDiskRawSha === input.expectedDiskSha256);
        if (callerBaselineDrifted || callerDiskDrifted) {
          const autoSummary = classifyAutoSummaryFile(target.canonicalRelPath);
          const driftedAutoSummaryPaths = autoSummary ? [target.canonicalRelPath] : [];
          throw new ReviewQueueError(
            "review-file-drifted",
            409,
            `文稿「${target.canonicalRelPath}」在提交局部保留前已发生外部变更或基线推进，已拦截写入以防静默覆盖，请刷新审核队列后重试。`,
            {
              batchId: normalizedBatchId,
              relPaths: [target.canonicalRelPath],
              driftedFiles: [
                {
                  relPath: target.canonicalRelPath,
                  expectedSha256: input.expectedDiskSha256 ?? batchEntry?.currentSha256 ?? null,
                  actualSha256: actualDiskSha,
                  expectedBaselineSha256: input.expectedBaselineSha256 ?? batchEntry?.baselineSha256 ?? null,
                  actualBaselineSha256: actualBaselineSha,
                  ...(batchEntry?.changeType ? { expectedChangeType: batchEntry.changeType } : {}),
                  ...(autoSummary
                    ? {
                        autoSummaryTier: autoSummary.tier,
                        autoSummaryLabel: autoSummary.label
                      }
                    : {})
                }
              ],
              autoSummaryRealignable: autoSummary !== null,
              driftedAutoSummaryPaths
            }
          );
        }

        if (
          !batchEntry ||
          batchEntry.changeType !== "modified" ||
          !target.existsOnDisk ||
          target.diskBuffer === null ||
          !target.baselineEntry
        ) {
          throw new ReviewQueueError(
            "review-partial-not-capable",
            409,
            "仅支持对已修改的现有文稿执行字段级局部保留，请改用整份保留或撤销。",
            { batchId: normalizedBatchId, relPaths: [target.canonicalRelPath] }
          );
        }

        const beforeBuf = await readSafeBaselineSnapshotBuffer(resolvedRoot, target.canonicalRelPath);
        if (!beforeBuf) {
          throw new ReviewQueueError(
            "review-snapshot-missing",
            409,
            `审核基线快照缺失或越界，无法执行局部保留：${target.canonicalRelPath}`,
            { batchId: normalizedBatchId, relPaths: [target.canonicalRelPath] }
          );
        }
        const afterBuf = target.diskBuffer;
        if (
          isBinaryBuffer(beforeBuf) ||
          isBinaryBuffer(afterBuf) ||
          beforeBuf.byteLength > MAX_REVIEW_TEXT_BYTES ||
          afterBuf.byteLength > MAX_REVIEW_TEXT_BYTES
        ) {
          throw new ReviewQueueError(
            "review-partial-not-capable",
            409,
            "二进制内容或超过 1MB 的大文件不支持按字段局部保留，请直接整份保留或撤销。",
            { batchId: normalizedBatchId, relPaths: [target.canonicalRelPath] }
          );
        }

        const beforeText = beforeBuf.toString("utf8");
        const afterText = afterBuf.toString("utf8");
        const mergeRes = computePartialFieldMerge(beforeText, afterText, target.canonicalRelPath, {
          keepFieldKeys: input.keepFieldKeys,
          revertFieldKeys: input.revertFieldKeys
        });

        if (!mergeRes.ok) {
          const httpStatus: 400 | 409 = mergeRes.code === "review-partial-invalid-selection" ? 400 : 409;
          throw new ReviewQueueError(mergeRes.code, httpStatus, mergeRes.message, {
            batchId: normalizedBatchId,
            relPaths: [target.canonicalRelPath]
          });
        }

        if (mergeRes.mode === "keep-all") {
          const accepted = await acceptReviewFiles(resolvedRoot, {
            batchId: normalizedBatchId,
            relPaths: [target.canonicalRelPath]
          });
          return {
            batchId: normalizedBatchId,
            relPath: target.canonicalRelPath,
            mode: "kept",
            keptFieldKeys: mergeRes.keptFieldKeys,
            revertedFieldKeys: [],
            reassembled: false,
            updatedBatchIds: accepted.updatedBatchIds,
            resolvedBatchIds: accepted.resolvedBatchIds
          };
        }

        if (mergeRes.mode === "revert-all") {
          const reverted = await revertReviewFiles(resolvedRoot, {
            batchId: normalizedBatchId,
            relPaths: [target.canonicalRelPath]
          });
          return {
            batchId: normalizedBatchId,
            relPath: target.canonicalRelPath,
            mode: "reverted",
            keptFieldKeys: [],
            revertedFieldKeys: mergeRes.revertedFieldKeys,
            reassembled: reverted.reassembled,
            ...(reverted.reassembleWarning ? { reassembleWarning: reverted.reassembleWarning } : {}),
            updatedBatchIds: reverted.updatedBatchIds,
            resolvedBatchIds: reverted.resolvedBatchIds,
            ...(reverted.reopenedAnnotationIds ? { reopenedAnnotationIds: reverted.reopenedAnnotationIds } : {})
          };
        }

        // 混合态：内存备份 -> 原子写混合稿 -> 推进该文件基线快照与 manifest.json（任一步失败立即回滚原内容）
        const now = new Date().toISOString();
        const prevManifestSnapshot = `${JSON.stringify(manifest, null, 2)}\n`;
        const preKeepBaselineByPath = new Map<string, string | null>([
          [target.canonicalRelPath, target.baselineEntry.sha256]
        ]);
        const snapAbs = baselineSnapshotAbsPath(resolvedRoot, target.canonicalRelPath);
        const snapChecked = await resolveSafeBaselineSnapshotPath(resolvedRoot, target.canonicalRelPath);
        if (snapChecked.status === "unsafe") {
          throw new ReviewQueueError(
            "review-snapshot-missing",
            409,
            `基线快照「${target.canonicalRelPath}」不安全（${snapChecked.reason}），已拒绝局部保留。`,
            { batchId: normalizedBatchId, relPaths: [target.canonicalRelPath] }
          );
        }

        const mergedBuf = Buffer.from(mergeRes.mergedText, "utf8");
        const mergedSha = sha256ReviewContent(mergedBuf);
        let diskWritten = false;
        let snapWritten = false;

        try {
          await atomicWriteUtf8(target.absolutePath, mergedBuf, resolvedRoot);
          diskWritten = true;
          await atomicWriteUtf8(snapAbs, mergedBuf, resolvedRoot);
          snapWritten = true;
          manifest.files[target.canonicalRelPath] = {
            sha256: mergedSha,
            bytes: mergedBuf.byteLength,
            updatedAt: now
          };
          manifest.updatedAt = now;
          await atomicWriteUtf8(
            baselineManifestAbsPath(resolvedRoot),
            `${JSON.stringify(manifest, null, 2)}\n`,
            resolvedRoot
          );
        } catch (error) {
          if (snapWritten) {
            await atomicWriteUtf8(snapAbs, beforeBuf, resolvedRoot).catch(() => undefined);
          }
          if (diskWritten) {
            await atomicWriteUtf8(target.absolutePath, afterBuf, resolvedRoot).catch(() => undefined);
          }
          await atomicWriteUtf8(
            baselineManifestAbsPath(resolvedRoot),
            prevManifestSnapshot,
            resolvedRoot
          ).catch(() => undefined);
          throw error;
        }

        // 若目标位于 03_分镜与镜头/ 或 02_世界设定/，写盘后安全运行 assembleContentTree({ force: false })，
        // 并将随之刷新的 00_镜头-*.md 自动预览区块及其他原本干净的派生汇总同步回基线，杜绝 __unpushed__ 幽灵改动。
        const affectedUpstreamContent =
          target.canonicalRelPath.startsWith("03_分镜与镜头/") ||
          target.canonicalRelPath.startsWith("02_世界设定/");
        let reassembled = false;
        let reassembleWarning: string | undefined;
        let pendingReassembledChangedPaths: Set<string> | undefined;
        let preReassembleShasByPath: Map<string, { sha256: string | null; rawSha256: string | null }> | undefined;
        const syncedAutoPreviewRelPaths: string[] = [];

        if (affectedUpstreamContent) {
          const caseInsensitiveOs = process.platform === "win32" || process.platform === "darwin";
          const pathKey = (rel: string): string => (caseInsensitiveOs ? rel.toLowerCase() : rel);
          const targetPk = pathKey(target.canonicalRelPath);

          const pendingBeforeReassemble = await listExternalReviewBatchesUnlocked(resolvedRoot);
          const unresolvedPendingKeys = new Set<string>();
          preReassembleShasByPath = new Map();
          for (const pendingBatch of pendingBeforeReassemble) {
            if (pendingBatch.status !== "pending") continue;
            for (const entry of pendingBatch.files) {
              if (entry.resolution !== undefined) continue;
              const pk = pathKey(entry.relPath);
              if (pk === targetPk) continue;
              unresolvedPendingKeys.add(pk);
              if (!preReassembleShasByPath.has(entry.relPath)) {
                const diskInfo = await readDiskFileForReview(resolvedRoot, entry.relPath);
                preReassembleShasByPath.set(entry.relPath, {
                  sha256: diskInfo?.sha256 ?? null,
                  rawSha256: diskInfo?.rawSha256 ?? null
                });
              }
            }
          }

          // 重拼前检查项目内所有其他受追踪上游源文件（02_世界设定/** 与 03_分镜与镜头/** 中排除 target 与全部自动汇总文件）
          // 相对基线是否全部干净（含变更、新增与删除），防止把其他脏上游驱动的内容误同步进基线吞掉真实未审改动。
          const isUpstreamSourceRelPath = (rel: string): boolean => {
            const norm = normalizePosix(rel);
            const lower = norm.toLowerCase();
            if (!lower.startsWith("02_世界设定/") && !lower.startsWith("03_分镜与镜头/")) {
              return false;
            }
            return classifyAutoSummaryFile(norm) === null;
          };
          const isShotSummaryTargetRelPath = (rel: string): boolean => {
            const norm = normalizePosix(rel);
            if (!norm.toLowerCase().startsWith("03_分镜与镜头/")) return false;
            const base = path.posix.basename(norm);
            return /^00_(?:镜头|shot)[-_ ]?\d{1,4}[a-z]?(?:[_-].*)?\.md$/iu.test(base);
          };

          const manifestIndexBefore = buildCaseInsensitiveIndex(Object.entries(manifest.files));
          const currentUpstreamDiskFiles = [
            ...(await listRecursiveMarkdown(resolvedRoot, "02_世界设定")),
            ...(await listRecursiveMarkdown(resolvedRoot, "03_分镜与镜头"))
          ].filter((rel) => isUpstreamSourceRelPath(rel));

          const currentUpstreamByCanonical = new Map<string, string>();
          for (const diskRel of currentUpstreamDiskFiles) {
            if (caseInsensitiveOs) {
              const matched = lookupCaseInsensitive(manifestIndexBefore, diskRel);
              const canonicalKey = matched ? matched.key : diskRel;
              if (!currentUpstreamByCanonical.has(canonicalKey) || diskRel === canonicalKey) {
                currentUpstreamByCanonical.set(canonicalKey, diskRel);
              }
            } else {
              currentUpstreamByCanonical.set(diskRel, diskRel);
            }
          }

          const allUpstreamKeys = new Set<string>(currentUpstreamByCanonical.keys());
          for (const mRel of Object.keys(manifest.files)) {
            if (isUpstreamSourceRelPath(mRel)) {
              allUpstreamKeys.add(mRel);
            }
          }

          const dirtyOtherUpstreamRelPaths: string[] = [];
          for (const rel of allUpstreamKeys) {
            if (pathKey(rel) === targetPk) continue;
            const mEntry = manifest.files[rel];
            const diskRel = currentUpstreamByCanonical.get(rel);
            if (!mEntry) {
              dirtyOtherUpstreamRelPaths.push(diskRel ?? rel);
              continue;
            }
            if (diskRel === undefined) {
              dirtyOtherUpstreamRelPaths.push(rel);
              continue;
            }
            const diskInfo = await readDiskFileForReview(resolvedRoot, diskRel);
            if (!diskInfo) {
              dirtyOtherUpstreamRelPaths.push(rel);
              continue;
            }
            if (diskInfo.sha256 === mEntry.sha256) {
              continue;
            }
            const snapBuf = await readSafeBaselineSnapshotBuffer(resolvedRoot, rel);
            if (snapBuf !== null && isNormalizedTextEqual(diskInfo.buffer, snapBuf)) {
              continue;
            }
            dirtyOtherUpstreamRelPaths.push(rel);
          }

          const hasDirtyOtherUpstream = dirtyOtherUpstreamRelPaths.length > 0;
          const cleanBaselineKeysBeforeReassemble = new Set<string>();
          if (!hasDirtyOtherUpstream) {
            // 所有其他上游源文件均干净：允许同步由本次 target 变更唯一驱动的自动预览与原本干净的非待审派生汇总回基线
            cleanBaselineKeysBeforeReassemble.add(targetPk);
            for (const [mRel, mEntry] of Object.entries(manifest.files)) {
              const pk = pathKey(mRel);
              if (pk === targetPk || unresolvedPendingKeys.has(pk)) continue;
              const diskInfo = await readDiskFileForReview(resolvedRoot, mRel);
              if (!diskInfo) continue;
              if (diskInfo.sha256 === mEntry.sha256) {
                cleanBaselineKeysBeforeReassemble.add(pk);
                continue;
              }
              const snapBuf = await readSafeBaselineSnapshotBuffer(resolvedRoot, mRel);
              if (snapBuf !== null && isNormalizedTextEqual(diskInfo.buffer, snapBuf)) {
                cleanBaselineKeysBeforeReassemble.add(pk);
              }
            }
          } else if (isShotSummaryTargetRelPath(target.canonicalRelPath)) {
            // 存在其他脏上游源文件：禁止同步其他派生汇总文件回基线；
            // 对 target（00_镜头-*.md）本身，仅当同镜头目录下所有 分镜-*.md 相对基线均干净（含无新增/删除分镜）时才允许同步刷新后的 target 回基线。
            const targetDirKey = pathKey(path.posix.dirname(target.canonicalRelPath));
            const hasDirtySameShotStoryboard = dirtyOtherUpstreamRelPaths.some((dirtyRel) => {
              const normDirty = normalizePosix(dirtyRel);
              if (pathKey(path.posix.dirname(normDirty)) !== targetDirKey) return false;
              return storyboardIdFromFileName(path.posix.basename(normDirty)) !== null;
            });
            if (!hasDirtySameShotStoryboard) {
              cleanBaselineKeysBeforeReassemble.add(targetPk);
            }
          }

          try {
            const assembleRes = await assembleContentTree(resolvedRoot, { force: false });
            const failedKeySet = new Set(
              assembleRes.writeFailures.map((f) => pathKey(normalizePosix(f.relPath)))
            );
            if (!assembleRes.ok || assembleRes.writeFailures.length > 0) {
              reassembleWarning =
                assembleRes.writeFailures.length > 0
                  ? assembleRes.writeFailures.map((f) => `${normalizePosix(f.relPath)}（${f.message}）`).join("；")
                  : assembleRes.issues.map((issue) => issue.message).filter((m) => m.length > 0).join("；") ||
                    `内容树重拼未成功（模式：${assembleRes.mode}）。`;
              console.warn(`[review-queue] 局部保留后自动重拼内容树未完全成功：${reassembleWarning}`);
            }
            reassembled = assembleRes.mode === "content-tree" && assembleRes.writeFailures.length === 0;
            pendingReassembledChangedPaths = new Set<string>();
            const manifestIndex = caseInsensitiveOs
              ? buildCaseInsensitiveIndex(Object.entries(manifest.files))
              : null;
            let manifestDirty = false;
            const syncNow = new Date().toISOString();

            for (const change of assembleRes.changes) {
              if (change.kind === "unchanged") continue;
              const changedRel = normalizePosix(change.relPath);
              const pk = pathKey(changedRel);
              if (failedKeySet.has(pk)) continue;
              if (cleanBaselineKeysBeforeReassemble.has(pk)) {
                const refreshed = await readDiskFileForReview(resolvedRoot, changedRel);
                if (!refreshed) continue;
                const canonicalKey =
                  (manifestIndex ? lookupCaseInsensitive(manifestIndex, changedRel)?.key : undefined) ?? changedRel;
                const safeSnap = await resolveSafeBaselineSnapshotPath(resolvedRoot, canonicalKey);
                if (safeSnap.status === "unsafe") continue;
                await atomicWriteUtf8(
                  baselineSnapshotAbsPath(resolvedRoot, canonicalKey),
                  refreshed.buffer,
                  resolvedRoot
                );
                manifest.files[canonicalKey] = {
                  sha256: refreshed.sha256,
                  bytes: refreshed.buffer.byteLength,
                  updatedAt: syncNow
                };
                manifestDirty = true;
                syncedAutoPreviewRelPaths.push(canonicalKey);
              } else {
                pendingReassembledChangedPaths.add(changedRel);
              }
            }

            if (manifestDirty) {
              manifest.updatedAt = syncNow;
              await atomicWriteUtf8(
                baselineManifestAbsPath(resolvedRoot),
                `${JSON.stringify(manifest, null, 2)}\n`,
                resolvedRoot
              );
            }
          } catch (error: unknown) {
            reassembleWarning = error instanceof Error ? error.message : String(error);
            console.warn(`[review-queue] 局部保留后自动重拼内容树失败：${reassembleWarning}`);
          }
        }

        const partialDetail: ExternalReviewPartialDetail = {
          keptFieldKeys: mergeRes.keptFieldKeys,
          revertedFieldKeys: mergeRes.revertedFieldKeys
        };
        const { updatedBatchIds, resolvedBatchIds } = await resolveQueueEntries(
          resolvedRoot,
          manifest,
          new Set([target.canonicalRelPath]),
          "partially-kept",
          normalizedBatchId,
          {
            preKeepBaselineByPath,
            ...(targetBatch?.createdAt ? { targetBatchCreatedAt: targetBatch.createdAt } : {}),
            checkDerivedReverted: reassembled,
            ...(pendingReassembledChangedPaths && pendingReassembledChangedPaths.size > 0
              ? { reassembledChangedPaths: pendingReassembledChangedPaths }
              : {}),
            ...(preReassembleShasByPath ? { preReassembleShasByPath } : {}),
            partialDetailByPath: new Map([[target.canonicalRelPath, partialDetail]])
          }
        );

        await maybeAutoArchiveResolvedBatchesUnlocked(resolvedRoot);

        return {
          batchId: normalizedBatchId,
          relPath: target.canonicalRelPath,
          mode: "partially-kept",
          keptFieldKeys: mergeRes.keptFieldKeys,
          revertedFieldKeys: mergeRes.revertedFieldKeys,
          reassembled,
          ...(reassembleWarning ? { reassembleWarning } : {}),
          ...(syncedAutoPreviewRelPaths.length > 0 ? { syncedAutoPreviewRelPaths } : {}),
          updatedBatchIds,
          resolvedBatchIds
        };
      }),
    { createAvwIfMissing: false }
  );
}

/**
 * 自动汇总总单安全重拼对齐（遵循第 4 题 = 1 拍板）：
 * - 严格遵守 Level 1 (`project-write`) -> Level 2 (`review-queue`) 全序锁；
 * - 仅接受 Tier 1（4 份整文件总单）与 Tier 2（4 类目录级混合总表）；`00_镜头-*.md` 等主文稿一律拒绝
 *   并返回 `review-auto-summary-unsupported`；
 * - 执行 fail-closed 逐文件安全校验（Tier 1 哈希完整；Tier 2 区块无损坏、自动区无漂移且自动区外手写正文与基线逐字节一致）；
 *   任一文件检出人工改动即在写盘前拒绝并返回 `content-summary-manual-drift`，绝不覆盖手写内容；
 * - 全部校验通过后运行 `assembleContentTree({ force: false })`，仅刷新目标批次 JSON 中对应文件的当前哈希、
 *   变更摘要与字段 diff，**绝不提前推进 `.cranefilm/review-baseline/` 基线**，最终确认权留给导演。
 */
export async function realignAutoSummaryReviewFiles(
  projectRoot: string,
  input: RealignAutoSummaryReviewFilesInput
): Promise<RealignAutoSummaryReviewFilesResult> {
  const normalizedBatchId = typeof input.batchId === "string" ? input.batchId.trim() : "";
  if (normalizedBatchId.length === 0) {
    throw new ReviewQueueError("review-batch-required", 400, "必须提供有效的审核批次编号（batchId）。");
  }
  if (input.relPaths !== undefined && (!Array.isArray(input.relPaths) || input.relPaths.length === 0)) {
    throw new ReviewQueueError("review-invalid-argument", 400, "relPaths 如提供则必须是非空数组。");
  }

  const resolvedRoot = path.resolve(projectRoot);
  return withProjectFileLock(
    resolvedRoot,
    "project-write",
    () =>
      withReviewFileLock(resolvedRoot, { createAvwIfMissing: false }, async () => {
        const manifest = await readManifestIfExists(resolvedRoot);
        const manifestIndex = manifest
          ? buildCaseInsensitiveIndex(Object.entries(manifest.files))
          : null;
        const caseInsensitiveOs = process.platform === "win32" || process.platform === "darwin";
        const pathKey = (rel: string): string => (caseInsensitiveOs ? rel.toLowerCase() : rel);

        let targetBatch: ExternalReviewBatch | null = null;
        let batchFileIndex: CaseInsensitiveIndex<ExternalReviewFileEntry> | null = null;
        let sourceEntries: ExternalReviewFileEntry[];

        if (normalizedBatchId === UNPUSHED_BATCH_ID) {
          sourceEntries = await computeUnpushedDiffEntriesUnlocked(resolvedRoot);
          batchFileIndex = buildCaseInsensitiveIndex(sourceEntries.map((entry) => [entry.relPath, entry] as const));
        } else {
          targetBatch = await readPendingBatchOrThrow(resolvedRoot, normalizedBatchId);
          sourceEntries = targetBatch.files;
          batchFileIndex = buildCaseInsensitiveIndex(targetBatch.files.map((entry) => [entry.relPath, entry] as const));
        }

        interface RealignTarget {
          canonicalRelPath: string;
          classification: AutoSummaryFileClassification;
          previousSha256: string | null;
        }

        const targets: RealignTarget[] = [];
        const seenKeys = new Set<string>();

        if (input.relPaths !== undefined) {
          for (const rawRelPath of input.relPaths) {
            const safe = await safeResolveProjectPath(resolvedRoot, rawRelPath);
            if (!safe.ok) {
              throw new ReviewQueueError("path-refused", 400, safe.reason, {
                batchId: normalizedBatchId,
                relPaths: [rawRelPath]
              });
            }
            const classification = classifyAutoSummaryFile(safe.relPosixPath);
            if (!classification) {
              throw new ReviewQueueError(
                "review-auto-summary-unsupported",
                400,
                `文稿「${safe.relPosixPath}」不是自动汇总总单（主分镜镜头与人工正文禁止自动重拼），已拒绝操作。`,
                { batchId: normalizedBatchId, relPaths: [safe.relPosixPath] }
              );
            }
            const matched = lookupCaseInsensitive(batchFileIndex, safe.relPosixPath);
            if (!matched) {
              throw new ReviewQueueError(
                "review-file-not-in-batch",
                400,
                `文稿「${safe.relPosixPath}」不属于审核批次「${targetBatch?.title || normalizedBatchId}」。`,
                { batchId: normalizedBatchId, relPaths: [safe.relPosixPath] }
              );
            }
            if (matched.value.resolution !== undefined) {
              throw new ReviewQueueError(
                "review-file-already-resolved",
                409,
                `文稿「${matched.key}」在当前批次中已被处理，无需重新拼装。`,
                { batchId: normalizedBatchId, relPaths: [matched.key] }
              );
            }
            const pk = pathKey(matched.key);
            if (seenKeys.has(pk)) continue;
            seenKeys.add(pk);
            targets.push({
              canonicalRelPath: matched.key,
              classification,
              previousSha256: matched.value.currentSha256
            });
          }
        } else {
          for (const entry of sourceEntries) {
            if (entry.resolution !== undefined) continue;
            const classification = classifyAutoSummaryFile(entry.relPath);
            if (!classification) continue;
            const pk = pathKey(entry.relPath);
            if (seenKeys.has(pk)) continue;
            seenKeys.add(pk);
            targets.push({
              canonicalRelPath: entry.relPath,
              classification,
              previousSha256: entry.currentSha256
            });
          }
          if (targets.length === 0) {
            throw new ReviewQueueError(
              "review-auto-summary-unsupported",
              400,
              "当前批次的待处理项中不包含可安全重拼的自动汇总总单。",
              { batchId: normalizedBatchId }
            );
          }
        }

        // 第一阶段：逐文件 fail-closed 安全核验（有任何人工手写改动或标记受损即刻拒绝，绝不覆盖）
        const manualDriftRelPaths: string[] = [];
        const manualDriftReasons: string[] = [];

        for (const target of targets) {
          const diskResolved = await resolveDiskCanonicalPath(resolvedRoot, target.canonicalRelPath);
          if (diskResolved.symlinkDetected) {
            throw new ReviewQueueError(
              "non-file-target",
              400,
              `目标路径包含符号链接或目录联接点，已拒绝操作：${target.canonicalRelPath}`,
              { batchId: normalizedBatchId, relPaths: [target.canonicalRelPath] }
            );
          }
          if (diskResolved.leafStat !== null && !diskResolved.leafStat.isFile()) {
            throw new ReviewQueueError(
              "non-file-target",
              400,
              `目标「${target.canonicalRelPath}」不是普通文件，已拒绝操作。`,
              { batchId: normalizedBatchId, relPaths: [target.canonicalRelPath] }
            );
          }

          let diskText: string | null = null;
          if (diskResolved.leafStat !== null) {
            const diskBuf = await fs.readFile(diskResolved.absolutePath);
            if (isBinaryBuffer(diskBuf) || diskBuf.byteLength > MAX_REVIEW_TEXT_BYTES) {
              manualDriftRelPaths.push(target.canonicalRelPath);
              manualDriftReasons.push(`「${target.canonicalRelPath}」体积过大或包含二进制内容，已拒绝自动重拼。`);
              continue;
            }
            diskText = diskBuf.toString("utf8");
          }

          const baselineMatch = manifestIndex
            ? lookupCaseInsensitive(manifestIndex, target.canonicalRelPath)
            : undefined;
          const baselineKey = baselineMatch?.key ?? target.canonicalRelPath;
          const baselineBuf = baselineMatch
            ? await readSafeBaselineSnapshotBuffer(resolvedRoot, baselineKey)
            : null;
          const baselineText =
            baselineBuf !== null && !isBinaryBuffer(baselineBuf) && baselineBuf.byteLength <= MAX_REVIEW_TEXT_BYTES
              ? baselineBuf.toString("utf8")
              : null;

          const safety = verifyAutoSummaryFileSafety({
            relPath: target.canonicalRelPath,
            tier: target.classification.tier,
            diskText,
            baselineText,
            hasBaselineEntry: baselineMatch !== undefined
          });
          if (!safety.ok) {
            manualDriftRelPaths.push(target.canonicalRelPath);
            manualDriftReasons.push(safety.reason);
          }
        }

        if (manualDriftRelPaths.length > 0) {
          throw new ReviewQueueError(
            "content-summary-manual-drift",
            409,
            manualDriftReasons.join("；"),
            {
              batchId: normalizedBatchId,
              relPaths: manualDriftRelPaths,
              manualDriftRelPaths
            }
          );
        }

        // 第二阶段：安全非破坏重拼内容树（force: false，且仅允许落盘本次通过安全核验的 targets 集合，防止波及其他文件）
        const allowedRealignRelPaths = new Set(targets.map((t) => t.canonicalRelPath));
        const assembleRes = await assembleContentTree(resolvedRoot, {
          force: false,
          onlyRelPaths: allowedRealignRelPaths
        });
        const targetKeySet = new Set(targets.map((t) => pathKey(t.canonicalRelPath)));
        const blockingIssues = assembleRes.issues.filter((issue) => {
          if (
            issue.code !== "content-summary-manual-drift" &&
            issue.code !== "content-block-marker-invalid"
          ) {
            return false;
          }
          return Boolean(issue.path && targetKeySet.has(pathKey(normalizePosix(issue.path))));
        });
        if (blockingIssues.length > 0) {
          const blockedPaths = blockingIssues
            .map((issue) => (issue.path ? normalizePosix(issue.path) : ""))
            .filter((p) => p.length > 0);
          throw new ReviewQueueError(
            "content-summary-manual-drift",
            409,
            blockingIssues.map((issue) => issue.message).join("；"),
            {
              batchId: normalizedBatchId,
              relPaths: blockedPaths.length > 0 ? blockedPaths : targets.map((t) => t.canonicalRelPath),
              manualDriftRelPaths: blockedPaths.length > 0 ? blockedPaths : targets.map((t) => t.canonicalRelPath)
            }
          );
        }
        if (assembleRes.writeFailures.length > 0) {
          const failedPaths = assembleRes.writeFailures.map((f) => normalizePosix(f.relPath));
          const detail = assembleRes.writeFailures
            .map((f) => `${normalizePosix(f.relPath)}（${f.message}）`)
            .join("；");
          throw new ReviewQueueError(
            "review-auto-summary-assemble-failed",
            409,
            `自动汇总总单重拼写入失败：${detail}`,
            {
              batchId: normalizedBatchId,
              relPaths: failedPaths.length > 0 ? failedPaths : targets.map((t) => t.canonicalRelPath)
            }
          );
        }
        if (!assembleRes.ok) {
          const detail =
            assembleRes.issues.map((issue) => issue.message).filter((m) => m.length > 0).join("；") ||
            `内容树重拼未成功（模式：${assembleRes.mode}）。`;
          throw new ReviewQueueError(
            "review-auto-summary-assemble-failed",
            409,
            `自动汇总总单重拼失败：${detail}`,
            {
              batchId: normalizedBatchId,
              relPaths: targets.map((t) => t.canonicalRelPath)
            }
          );
        }

        // 第三阶段：按最新磁盘结果刷新目标批次对比视图（绝不推进 .cranefilm/review-baseline/ 基线）
        const outcomes: RealignAutoSummaryFileOutcome[] = [];
        const realignedRelPaths: string[] = [];
        const matchesBaselineRelPaths: string[] = [];
        const refreshedEntriesByKey = new Map<
          string,
          {
            changeType: ExternalReviewChangeType;
            baselineSha256: string | null;
            currentSha256: string | null;
            fieldDiffs: ExternalReviewFieldDiff[];
            lineDiffSummary: { added: number; removed: number };
            matchesBaseline: boolean;
          }
        >();

        for (const target of targets) {
          const diskFile = await readDiskFileForReview(resolvedRoot, target.canonicalRelPath);
          const baselineMatch = manifestIndex
            ? lookupCaseInsensitive(manifestIndex, target.canonicalRelPath)
            : undefined;
          const baselineSha = baselineMatch?.value.sha256 ?? null;
          const beforeBuf =
            baselineMatch !== undefined
              ? await readSafeBaselineSnapshotBuffer(resolvedRoot, baselineMatch.key)
              : null;
          const diff = buildGuardedFileDiff(beforeBuf, diskFile?.buffer ?? null);
          const matchesBaseline =
            diff.skip ||
            (baselineSha === null && diskFile === null) ||
            (baselineSha !== null && diskFile !== null && diskFile.sha256 === baselineSha);
          const currentSha = diskFile?.sha256 ?? null;
          const nextChangeType: ExternalReviewChangeType =
            baselineMatch === undefined ? "added" : diskFile === null ? "deleted" : "modified";

          const status: RealignAutoSummaryFileOutcome["status"] = matchesBaseline
            ? "matches-baseline"
            : currentSha !== target.previousSha256
              ? "updated"
              : "unchanged";

          outcomes.push({
            relPath: target.canonicalRelPath,
            tier: target.classification.tier,
            label: target.classification.label,
            status,
            previousSha256: target.previousSha256,
            currentSha256: currentSha
          });
          realignedRelPaths.push(target.canonicalRelPath);
          if (matchesBaseline) {
            matchesBaselineRelPaths.push(target.canonicalRelPath);
          }
          refreshedEntriesByKey.set(pathKey(target.canonicalRelPath), {
            changeType: nextChangeType,
            baselineSha256: baselineSha,
            currentSha256: currentSha,
            fieldDiffs: matchesBaseline ? [] : diff.fieldDiffs,
            lineDiffSummary: matchesBaseline ? { added: 0, removed: 0 } : diff.lineDiffSummary,
            matchesBaseline
          });
        }

        let batchUpdated = false;
        if (targetBatch !== null) {
          const nextFiles = targetBatch.files.map((entry) => {
            if (entry.resolution !== undefined) return entry;
            const refreshed = refreshedEntriesByKey.get(pathKey(entry.relPath));
            if (!refreshed) return entry;
            batchUpdated = true;
            const noDiffNote = "重拼后与当前基准一致（无差异），确认后点击保留即可完成";
            const baseNote = entry.groupNote
              ? entry.groupNote.replace(/；?重拼后与当前基准一致（无差异），确认后点击保留即可完成/gu, "").trim()
              : "";
            const nextGroupNote = refreshed.matchesBaseline
              ? baseNote
                ? `${baseNote}；${noDiffNote}`
                : noDiffNote
              : baseNote || undefined;
            const { groupNote: _prevNote, ...rest } = entry;
            return {
              ...rest,
              changeType: refreshed.changeType,
              baselineSha256: refreshed.baselineSha256,
              currentSha256: refreshed.currentSha256,
              fieldDiffs: refreshed.fieldDiffs,
              lineDiffSummary: refreshed.lineDiffSummary,
              ...(nextGroupNote ? { groupNote: nextGroupNote } : {})
            };
          });

          if (batchUpdated) {
            const nextBatch: ExternalReviewBatch = {
              ...targetBatch,
              files: nextFiles
            };
            await atomicWriteUtf8(
              queueBatchAbsPath(resolvedRoot, targetBatch.batchId),
              `${JSON.stringify(nextBatch, null, 2)}\n`,
              resolvedRoot
            );
          }
        }

        return {
          batchId: normalizedBatchId,
          realignedRelPaths,
          matchesBaselineRelPaths,
          files: outcomes,
          batchUpdated
        };
      }),
    { createAvwIfMissing: false }
  );
}
