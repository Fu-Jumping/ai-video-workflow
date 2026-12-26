import { existsSync, realpathSync } from "node:fs";
import { realpath } from "node:fs/promises";
import path from "node:path";

import { extractEntityRefs } from "cranefilm/lib/reference-assets";
import {
  acceptReviewFiles,
  applyPartialReviewFile,
  archiveResolvedReviewBatches,
  assessExternalReviewFilePartialCapability,
  AVW_REVIEW_ANNOTATIONS_REL_PATH,
  classifyAutoSummaryFile,
  countArchivedReviewBatches,
  createReviewAnnotation,
  DEFAULT_RESOLVED_PAGE_LIMIT,
  detectUnpushedChanges,
  dismissReviewFiles,
  formatAnnotationClipboardText,
  initReviewBaseline,
  isReviewAnnotationError,
  isReviewQueueError,
  listExternalReviewBatches,
  listReviewAnnotations,
  MAX_RESOLVED_PAGE_LIMIT,
  readReviewAnnotations,
  readReviewBaselineStatus,
  realignAutoSummaryReviewFiles,
  revertReviewFiles,
  REVISION_ANNOTATION_REL_PATH,
  safeResolveProjectPath,
  UNPUSHED_BATCH_ID,
  updateReviewAnnotationStatus,
  type AcceptReviewFilesResult,
  type ApplyPartialReviewFileInput,
  type ApplyPartialReviewFileResult,
  type ArchiveResolvedReviewBatchesOptions,
  type ArchiveResolvedReviewBatchesResult,
  type AutoSummaryFileClassification,
  type AutoSummaryTier,
  type DismissReviewFilesResult,
  type ExternalReviewBatch,
  type ExternalReviewFieldDiff,
  type ExternalReviewFileEntry,
  type ExternalReviewPartialDetail,
  type FilePartialCapability,
  type RealignAutoSummaryFileOutcome,
  type RealignAutoSummaryReviewFilesInput,
  type RealignAutoSummaryReviewFilesResult,
  type ReviewAnnotationRecord,
  type ReviewAnnotationStatus,
  type ReviewFileDriftDetail,
  type ReviewQueueError,
  type RevertReviewFilesResult,
} from "cranefilm/lib/review-queue";
import { readProjectConfig } from "cranefilm/lib/project-config";

import { withProjectWriteLock } from "./project-write-lock.js";
import type { CliProjectDataSource } from "./cli-data-source.js";
import type { ProjectSnapshot } from "./read-model.js";
import type { StructuredToolResult } from "./read-types.js";
import {
  friendlyTargetDescriptor,
  parseMarkdownSections,
  readSafeProjectText,
  sanitizeCreatorText,
  type PeekSection,
  type ReviewPeekResult,
  type ReviewPeekViewMode,
} from "./review-peek-rebase.js";
import { notOpenError, type ProjectSession } from "./session.js";

export type {
  AcceptReviewFilesResult,
  ApplyPartialReviewFileInput,
  ApplyPartialReviewFileResult,
  ArchiveResolvedReviewBatchesOptions,
  ArchiveResolvedReviewBatchesResult,
  AutoSummaryFileClassification,
  AutoSummaryTier,
  DismissReviewFilesResult,
  ExternalReviewBatch,
  ExternalReviewFieldDiff,
  ExternalReviewFileEntry,
  ExternalReviewPartialDetail,
  FilePartialCapability,
  RealignAutoSummaryFileOutcome,
  RealignAutoSummaryReviewFilesInput,
  RealignAutoSummaryReviewFilesResult,
  ReviewAnnotationRecord,
  ReviewAnnotationStatus,
  ReviewFileDriftDetail,
  RevertReviewFilesResult,
};
export { AVW_REVIEW_ANNOTATIONS_REL_PATH, classifyAutoSummaryFile, REVISION_ANNOTATION_REL_PATH, UNPUSHED_BATCH_ID };

export interface ExternalReviewActionError {
  code: string;
  message: string;
  driftedFiles?: ReviewFileDriftDetail[];
  autoSummaryRealignable?: boolean;
  driftedAutoSummaryPaths?: string[];
  manualDriftRelPaths?: string[];
}

function buildReviewQueueActionError(error: ReviewQueueError): ExternalReviewActionError {
  const details = error.details;
  const driftedFiles = details?.driftedFiles;
  const driftedAutoSummaryPaths =
    details?.driftedAutoSummaryPaths ??
    (driftedFiles
      ? driftedFiles.filter((d) => d.autoSummaryTier !== undefined).map((d) => d.relPath)
      : undefined);
  const autoSummaryRealignable =
    details?.autoSummaryRealignable ??
    (driftedFiles && driftedFiles.length > 0 && driftedAutoSummaryPaths !== undefined
      ? driftedAutoSummaryPaths.length === driftedFiles.length
      : undefined);
  return {
    code: error.code,
    message: error.message,
    ...(driftedFiles ? { driftedFiles } : {}),
    ...(autoSummaryRealignable !== undefined ? { autoSummaryRealignable } : {}),
    ...(driftedAutoSummaryPaths && driftedAutoSummaryPaths.length > 0 ? { driftedAutoSummaryPaths } : {}),
    ...(details?.manualDriftRelPaths && details.manualDriftRelPaths.length > 0
      ? { manualDriftRelPaths: details.manualDriftRelPaths }
      : {}),
  };
}

export type ExternalReviewActionResult<T> =
  | { ok: true; data: T; modelView?: string; creatorView?: string }
  | { ok: false; error: ExternalReviewActionError; modelView?: string; creatorView?: string };

export function externalReviewErrorHttpStatus(code: string): number {
  switch (code) {
    case "path-refused":
    case "non-formal-path":
    case "non-file-target":
    case "review-batch-required":
    case "review-batch-not-found":
    case "review-file-not-in-batch":
    case "review-partial-invalid-selection":
    case "review-auto-summary-unsupported":
    case "review-invalid-argument":
      return 400;
    case "review-file-drifted":
    case "review-file-already-resolved":
    case "review-baseline-missing":
    case "review-snapshot-missing":
    case "review-partial-merge-conflict":
    case "review-partial-not-capable":
    case "review-auto-summary-assemble-failed":
    case "content-summary-manual-drift":
    case "project-switched":
      return 409;
    case "review-baseline-corrupt":
      return 500;
    default:
      return 200;
  }
}

export interface ResolvedAnnotationSummary {
  id: string;
  relPath: string;
  fieldLabel?: string;
  instruction: string;
}

export type ExternalReviewFileView = ExternalReviewFileEntry & {
  partialCapable?: boolean;
  partialBlockedReason?: string;
  editableFieldKeys?: string[];
  autoBlockFieldKeys?: string[];
};

export type ExternalReviewBatchView = Omit<ExternalReviewBatch, "files"> & {
  files: ExternalReviewFileView[];
  resolvedAnnotations?: ResolvedAnnotationSummary[];
};

export interface ExternalReviewQueueView {
  derivedAt: string;
  pendingBatches: ExternalReviewBatchView[];
  resolvedBatches: ExternalReviewBatchView[];
  pendingCount: number;
  baselineStatus?: "ready" | "missing";
  baselineFileCount?: number;
  baselineInitializedAt?: string;
  resolvedTotalCount?: number;
  resolvedHasMore?: boolean;
  archivedCount?: number;
}

export interface InitExternalReviewBaselineReceipt {
  initialized: boolean;
  alreadyInitialized: boolean;
  fileCount: number;
  initializedAt: string;
  manifestRelPath: string;
}

export interface RevisionAnnotationInput {
  batchId?: string;
  batchTitle?: string;
  relPath: string;
  fieldKey?: string;
  fieldLabel?: string;
  originalExcerpt?: string;
  instruction: string;
}

export interface RevisionAnnotationReceipt {
  annotationId: string;
  status: ReviewAnnotationStatus;
  record: ReviewAnnotationRecord;
  annotationRelPath: string;
  writtenAt: string;
  clipboardText: string;
}

export interface RevisionAnnotationItem extends ReviewAnnotationRecord {
  clipboardText: string;
}

export interface RevisionAnnotationsListView {
  annotations: RevisionAnnotationItem[];
  openCount: number;
  resolvedCount: number;
  totalCount: number;
  hasLegacyNotes: boolean;
  updatedAt: string;
  annotationsRelPath: string;
  markdownRelPath: string;
}

export interface SetRevisionAnnotationStatusInput {
  annotationId: string;
  status: ReviewAnnotationStatus;
  note?: string;
}

export interface SetRevisionAnnotationStatusReceipt {
  record: RevisionAnnotationItem;
  openCount: number;
  resolvedCount: number;
  hasLegacyNotes: boolean;
}

const UNPUSHED_CACHE_TTL_MS = 2000;

interface UnpushedCacheEntry {
  expiresAt: number;
  value: ExternalReviewBatch | null;
}

const unpushedLightCache = new Map<string, UnpushedCacheEntry>();
const unpushedInFlight = new Map<string, Promise<ExternalReviewBatch | null>>();
const cacheGenerationByRoot = new Map<string, number>();
let globalCacheGeneration = 0;

function canonicalizeProjectRootSync(projectRoot: string): string {
  try {
    return realpathSync(projectRoot);
  } catch {
    return path.resolve(projectRoot);
  }
}

async function canonicalizeProjectRoot(projectRoot: string): Promise<string> {
  return realpath(projectRoot).catch(() => path.resolve(projectRoot));
}

function normalizeCacheRoot(projectRoot: string): string {
  const resolved = canonicalizeProjectRootSync(projectRoot);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function normalizeCompareRelPath(relPath: string): string {
  const norm = relPath.replace(/\\/gu, "/").trim();
  return process.platform === "win32" ? norm.toLowerCase() : norm;
}

function currentCacheGeneration(rootKey: string): number {
  return (cacheGenerationByRoot.get(rootKey) ?? 0) + globalCacheGeneration;
}

export function invalidateExternalReviewCache(projectRoot?: string): void {
  if (!projectRoot) {
    globalCacheGeneration += 1;
    unpushedLightCache.clear();
    unpushedInFlight.clear();
    return;
  }
  const rootKey = normalizeCacheRoot(projectRoot);
  cacheGenerationByRoot.set(rootKey, (cacheGenerationByRoot.get(rootKey) ?? 0) + 1);
  unpushedLightCache.delete(rootKey);
  for (const key of [...unpushedInFlight.keys()]) {
    if (key.startsWith(`${rootKey}::`)) {
      unpushedInFlight.delete(key);
    }
  }
}

/**
 * 桌面端自身保存正式文稿后同步推进 `.cranefilm/review-baseline/`（A1-02）：
 * - 若 `.cranefilm/review-baseline/manifest.json` 不存在，立刻返回（绝不为未启用外部审阅的项目新建 `.cranefilm/`）；
 * - 跳过当前仍处于显式待审外部推送批次（`batchId !== __unpushed__`）未处理状态的文件，避免覆盖外部 AI 待审基线；
 * - 仅将确实出现在当前 `__unpushed__` 差异中的本次写入文件通过 `acceptReviewFiles` 推入基线（容错不阻断正常保存）；
 * - 始终失效外部审阅缓存。
 */
export async function syncBaselineAfterDesktopWrite(
  projectRoot: string,
  relPaths: readonly string[],
): Promise<void> {
  const resolvedRoot = await canonicalizeProjectRoot(projectRoot);
  try {
    const manifestAbs = path.join(resolvedRoot, ".cranefilm", "review-baseline", "manifest.json");
    if (!existsSync(manifestAbs)) {
      return;
    }

    const deduped = new Map<string, string>();
    for (const rawRel of relPaths) {
      if (typeof rawRel !== "string") continue;
      const norm = rawRel.replace(/\\/gu, "/").trim().replace(/^\.\/+/u, "");
      if (!norm || norm === ".cranefilm" || norm.startsWith(".cranefilm/")) continue;
      const key = normalizeCompareRelPath(norm);
      if (!deduped.has(key)) {
        deduped.set(key, norm);
      }
    }
    if (deduped.size === 0) {
      return;
    }

    const batches = await listExternalReviewBatches(resolvedRoot).catch(() => []);
    const blockedByExplicitPending = new Set<string>();
    for (const batch of batches) {
      if (batch.status !== "pending" || batch.batchId === UNPUSHED_BATCH_ID) continue;
      for (const file of batch.files) {
        if (file.resolution === undefined) {
          blockedByExplicitPending.add(normalizeCompareRelPath(file.relPath));
        }
      }
    }

    const candidateKeys = new Set<string>();
    for (const key of deduped.keys()) {
      if (!blockedByExplicitPending.has(key)) {
        candidateKeys.add(key);
      }
    }
    if (candidateKeys.size === 0) {
      return;
    }

    const typedDetect = detectUnpushedChanges as (
      root: string,
      opts?: { includeChecks?: boolean },
    ) => ReturnType<typeof detectUnpushedChanges>;
    const unpushed = await typedDetect(resolvedRoot, { includeChecks: false }).catch(() => null);
    if (!unpushed || unpushed.files.length === 0) {
      return;
    }

    const safeRelPaths: string[] = [];
    for (const file of unpushed.files) {
      if (candidateKeys.has(normalizeCompareRelPath(file.relPath))) {
        safeRelPaths.push(file.relPath);
      }
    }
    if (safeRelPaths.length === 0) {
      return;
    }

    try {
      await acceptReviewFiles(resolvedRoot, {
        batchId: UNPUSHED_BATCH_ID,
        relPaths: safeRelPaths,
      });
    } catch {
      // 容错回退：逐文件推进，避免个别文件竞态影响其余已保存文件基线
      for (const relPath of safeRelPaths) {
        await acceptReviewFiles(resolvedRoot, {
          batchId: UNPUSHED_BATCH_ID,
          relPaths: [relPath],
        }).catch(() => undefined);
      }
    }
  } catch {
    // 绝不因基线同步异常打断桌面端正常文稿保存
  } finally {
    invalidateExternalReviewCache(resolvedRoot);
  }
}

async function detectUnpushedCached(
  projectRoot: string,
  options: { includeChecks: boolean },
): Promise<ExternalReviewBatch | null> {
  const canonicalRoot = await canonicalizeProjectRoot(projectRoot);
  const rootKey = normalizeCacheRoot(canonicalRoot);
  const flightKey = `${rootKey}::${options.includeChecks ? "full" : "light"}`;

  if (!options.includeChecks) {
    const cached = unpushedLightCache.get(rootKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }
    const existingFull = unpushedInFlight.get(`${rootKey}::full`);
    if (existingFull) {
      return existingFull;
    }
  }

  const existing = unpushedInFlight.get(flightKey);
  if (existing) {
    return existing;
  }

  const typedDetect = detectUnpushedChanges as (
    root: string,
    opts?: { includeChecks?: boolean },
  ) => ReturnType<typeof detectUnpushedChanges>;

  const startGeneration = currentCacheGeneration(rootKey);
  const promise = typedDetect(canonicalRoot, { includeChecks: options.includeChecks })
    .then((result) => {
      if (currentCacheGeneration(rootKey) === startGeneration) {
        unpushedLightCache.set(rootKey, {
          expiresAt: Date.now() + UNPUSHED_CACHE_TTL_MS,
          value: result,
        });
      }
      return result;
    })
    .finally(() => {
      if (unpushedInFlight.get(flightKey) === promise) {
        unpushedInFlight.delete(flightKey);
      }
    });

  unpushedInFlight.set(flightKey, promise);
  return promise;
}

export async function listExternalReviewQueue(
  projectRoot: string,
  options: { includeChecks?: boolean; resolvedLimit?: number; resolvedOffset?: number } = {},
): Promise<ExternalReviewQueueView> {
  const canonicalRoot = await canonicalizeProjectRoot(projectRoot);
  const includeChecks = options.includeChecks !== false;
  const resolvedLimit =
    options.resolvedLimit !== undefined && Number.isFinite(options.resolvedLimit)
      ? Math.min(MAX_RESOLVED_PAGE_LIMIT, Math.max(1, Math.trunc(options.resolvedLimit)))
      : DEFAULT_RESOLVED_PAGE_LIMIT;
  const resolvedOffset =
    options.resolvedOffset !== undefined && Number.isFinite(options.resolvedOffset)
      ? Math.max(0, Math.trunc(options.resolvedOffset))
      : 0;

  const [batches, unpushed, archivedCount, baselineInfo] = await Promise.all([
    listExternalReviewBatches(canonicalRoot),
    detectUnpushedCached(canonicalRoot, { includeChecks }),
    countArchivedReviewBatches(canonicalRoot),
    readReviewBaselineStatus(canonicalRoot),
  ]);

  let annotationsById: Map<string, ReviewAnnotationRecord> | null = null;
  const hasAnyResolvedAnnotations = batches.some(
    (batch) => Array.isArray(batch.resolvedAnnotationIds) && batch.resolvedAnnotationIds.length > 0,
  );
  if (hasAnyResolvedAnnotations) {
    const annRead = await readReviewAnnotations(canonicalRoot).catch(() => null);
    if (annRead?.ok) {
      annotationsById = new Map(annRead.data.annotations.map((rec) => [rec.id, rec]));
    }
  }

  const enrichBatchMeta = (batch: ExternalReviewBatch): ExternalReviewBatchView => {
    if (!annotationsById || !batch.resolvedAnnotationIds || batch.resolvedAnnotationIds.length === 0) {
      return batch;
    }
    const summaries: ResolvedAnnotationSummary[] = [];
    for (const id of batch.resolvedAnnotationIds) {
      const rec = annotationsById.get(id);
      if (!rec) continue;
      summaries.push({
        id: rec.id,
        relPath: rec.relPath,
        ...(rec.fieldLabel ? { fieldLabel: rec.fieldLabel } : {}),
        instruction: rec.instruction,
      });
    }
    return summaries.length > 0 ? { ...batch, resolvedAnnotations: summaries } : batch;
  };

  // 为所有待审文件只读附加字段级局部保留能力（零写盘、零加锁）
  const enrichPendingBatch = async (batch: ExternalReviewBatchView): Promise<ExternalReviewBatchView> => {
    const enrichedFiles: ExternalReviewFileView[] = await Promise.all(
      batch.files.map(async (file): Promise<ExternalReviewFileView> => {
        if (file.resolution !== undefined) {
          return file;
        }
        try {
          const cap = await assessExternalReviewFilePartialCapability(canonicalRoot, file);
          return {
            ...file,
            partialCapable: cap.partialCapable,
            ...(cap.partialBlockedReason ? { partialBlockedReason: cap.partialBlockedReason } : {}),
            editableFieldKeys: cap.editableFieldKeys,
            autoBlockFieldKeys: cap.autoBlockFieldKeys,
          };
        } catch {
          return {
            ...file,
            partialCapable: false,
            partialBlockedReason: "暂无法解析该文稿字段结构，请直接整份保留或撤销。",
            editableFieldKeys: [],
            autoBlockFieldKeys: [],
          };
        }
      }),
    );
    return { ...batch, files: enrichedFiles };
  };

  const enrichedBatches = batches.map(enrichBatchMeta);
  const pendingPushedRaw = enrichedBatches.filter((b) => b.status === "pending");
  const allResolvedBatches = enrichedBatches.filter((b) => b.status === "resolved");
  const resolvedBatches = allResolvedBatches.slice(resolvedOffset, resolvedOffset + resolvedLimit);
  const resolvedTotalCount = allResolvedBatches.length;
  const resolvedHasMore = resolvedOffset + resolvedBatches.length < resolvedTotalCount;
  const pendingRaw = unpushed ? [...pendingPushedRaw, unpushed] : pendingPushedRaw;
  const pendingBatches = await Promise.all(pendingRaw.map(enrichPendingBatch));
  return {
    derivedAt: new Date().toISOString(),
    pendingBatches,
    resolvedBatches,
    pendingCount: pendingBatches.length,
    baselineStatus: baselineInfo.baselineStatus,
    ...(baselineInfo.baselineFileCount !== undefined ? { baselineFileCount: baselineInfo.baselineFileCount } : {}),
    ...(baselineInfo.baselineInitializedAt !== undefined
      ? { baselineInitializedAt: baselineInfo.baselineInitializedAt }
      : {}),
    resolvedTotalCount,
    resolvedHasMore,
    archivedCount,
  };
}

export async function countPendingExternalReviewBatches(projectRoot: string): Promise<number> {
  const queue = await listExternalReviewQueue(projectRoot, { includeChecks: false });
  return queue.pendingCount;
}

export async function keepExternalReviewItems(
  projectRoot: string,
  input: { batchId: string; relPaths: string[] },
): Promise<ExternalReviewActionResult<AcceptReviewFilesResult>> {
  const canonicalRoot = await canonicalizeProjectRoot(projectRoot);
  return withProjectWriteLock(canonicalRoot, async () => {
    for (const relPath of input.relPaths) {
      const checked = await safeResolveProjectPath(canonicalRoot, relPath);
      if (!checked.ok) {
        return { ok: false, error: { code: "path-refused", message: checked.reason } };
      }
    }
    try {
      const data = await acceptReviewFiles(canonicalRoot, input);
      invalidateExternalReviewCache(canonicalRoot);
      return { ok: true, data };
    } catch (error: unknown) {
      if (isReviewQueueError(error)) {
        return {
          ok: false,
          error: buildReviewQueueActionError(error),
        };
      }
      return {
        ok: false,
        error: {
          code: "external-review-keep-failed",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  });
}

export async function revertExternalReviewItems(
  session: ProjectSession,
  input: { batchId: string; relPaths: string[] },
  options?: { source?: CliProjectDataSource },
): Promise<ExternalReviewActionResult<RevertReviewFilesResult>> {
  const source = options?.source ?? session.dataSource;
  if (source === null) {
    return notOpenError();
  }
  const projectRoot = await canonicalizeProjectRoot(source.snapshot.projectRoot);
  const outcome = await withProjectWriteLock(projectRoot, async (): Promise<ExternalReviewActionResult<RevertReviewFilesResult>> => {
    for (const relPath of input.relPaths) {
      const checked = await safeResolveProjectPath(projectRoot, relPath);
      if (!checked.ok) {
        return { ok: false, error: { code: "path-refused", message: checked.reason } };
      }
    }
    try {
      const data = await revertReviewFiles(projectRoot, input);
      invalidateExternalReviewCache(projectRoot);
      return { ok: true, data };
    } catch (error: unknown) {
      if (isReviewQueueError(error)) {
        return {
          ok: false,
          error: buildReviewQueueActionError(error),
        };
      }
      return {
        ok: false,
        error: {
          code: "external-review-revert-failed",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  });

  if (outcome.ok && session.dataSource === source) {
    await session.refreshProject().catch(() => undefined);
  }
  return outcome;
}

export async function applyPartialExternalReview(
  session: ProjectSession,
  input: ApplyPartialReviewFileInput,
  options?: { source?: CliProjectDataSource },
): Promise<ExternalReviewActionResult<ApplyPartialReviewFileResult>> {
  const source = options?.source ?? session.dataSource;
  if (source === null) {
    return notOpenError();
  }
  const projectRoot = await canonicalizeProjectRoot(source.snapshot.projectRoot);
  const outcome = await withProjectWriteLock(
    projectRoot,
    async (): Promise<ExternalReviewActionResult<ApplyPartialReviewFileResult>> => {
      const checked = await safeResolveProjectPath(projectRoot, input.relPath);
      if (!checked.ok) {
        return { ok: false, error: { code: "path-refused", message: checked.reason } };
      }
      try {
        const data = await applyPartialReviewFile(projectRoot, input);
        invalidateExternalReviewCache(projectRoot);
        return { ok: true, data };
      } catch (error: unknown) {
        if (isReviewQueueError(error)) {
          return {
            ok: false,
            error: buildReviewQueueActionError(error),
          };
        }
        return {
          ok: false,
          error: {
            code: "external-review-partial-failed",
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    },
  );

  if (outcome.ok && session.dataSource === source) {
    await session.refreshProject().catch(() => undefined);
  }
  return outcome;
}

export async function dismissExternalReviewItems(
  session: ProjectSession,
  input: { batchId: string; relPaths?: string[]; reason?: string },
  options?: { source?: CliProjectDataSource },
): Promise<ExternalReviewActionResult<DismissReviewFilesResult>> {
  const source = options?.source ?? session.dataSource;
  if (source === null) {
    return notOpenError();
  }
  const projectRoot = await canonicalizeProjectRoot(source.snapshot.projectRoot);
  const outcome = await withProjectWriteLock(
    projectRoot,
    async (): Promise<ExternalReviewActionResult<DismissReviewFilesResult>> => {
      if (input.relPaths !== undefined) {
        for (const relPath of input.relPaths) {
          const checked = await safeResolveProjectPath(projectRoot, relPath);
          if (!checked.ok) {
            return { ok: false, error: { code: "path-refused", message: checked.reason } };
          }
        }
      }
      try {
        const data = await dismissReviewFiles(projectRoot, {
          batchId: input.batchId,
          ...(input.relPaths !== undefined ? { relPaths: input.relPaths } : {}),
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
        });
        invalidateExternalReviewCache(projectRoot);
        return {
          ok: true,
          data: {
            ...data,
            ...(data.reopenedAnnotationIds && data.reopenedAnnotationIds.length > 0
              ? { reopenedAnnotationIds: data.reopenedAnnotationIds }
              : {}),
          },
        };
      } catch (error: unknown) {
        if (isReviewQueueError(error)) {
          return {
            ok: false,
            error: buildReviewQueueActionError(error),
          };
        }
        return {
          ok: false,
          error: {
            code: "external-review-dismiss-failed",
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    },
  );

  if (outcome.ok && session.dataSource === source) {
    await session.refreshProject().catch(() => undefined);
  }
  return outcome;
}

export async function realignAutoSummaryExternalReview(
  session: ProjectSession,
  input: RealignAutoSummaryReviewFilesInput,
  options?: { source?: CliProjectDataSource },
): Promise<ExternalReviewActionResult<RealignAutoSummaryReviewFilesResult>> {
  const source = options?.source ?? session.dataSource;
  if (source === null) {
    return notOpenError();
  }
  const projectRoot = await canonicalizeProjectRoot(source.snapshot.projectRoot);
  const outcome = await withProjectWriteLock(
    projectRoot,
    async (): Promise<ExternalReviewActionResult<RealignAutoSummaryReviewFilesResult>> => {
      if (input.relPaths !== undefined) {
        for (const relPath of input.relPaths) {
          const checked = await safeResolveProjectPath(projectRoot, relPath);
          if (!checked.ok) {
            return { ok: false, error: { code: "path-refused", message: checked.reason } };
          }
        }
      }
      try {
        const data = await realignAutoSummaryReviewFiles(projectRoot, {
          batchId: input.batchId,
          ...(input.relPaths !== undefined ? { relPaths: input.relPaths } : {}),
        });
        invalidateExternalReviewCache(projectRoot);
        return { ok: true, data };
      } catch (error: unknown) {
        if (isReviewQueueError(error)) {
          return {
            ok: false,
            error: buildReviewQueueActionError(error),
          };
        }
        return {
          ok: false,
          error: {
            code: "external-review-realign-failed",
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    },
  );

  if (outcome.ok && session.dataSource === source) {
    await session.refreshProject().catch(() => undefined);
  }
  return outcome;
}

export async function initExternalReviewBaseline(
  session: ProjectSession,
  options?: { source?: CliProjectDataSource },
): Promise<ExternalReviewActionResult<InitExternalReviewBaselineReceipt>> {
  const source = options?.source ?? session.dataSource;
  if (source === null) {
    return notOpenError();
  }
  const projectRoot = await canonicalizeProjectRoot(source.snapshot.projectRoot);
  const outcome = await withProjectWriteLock(
    projectRoot,
    async (): Promise<ExternalReviewActionResult<InitExternalReviewBaselineReceipt>> => {
      try {
        const res = await initReviewBaseline(projectRoot, { force: false });
        invalidateExternalReviewCache(projectRoot);
        return {
          ok: true,
          data: {
            initialized: res.initialized,
            alreadyInitialized: res.alreadyInitialized,
            fileCount: res.fileCount,
            initializedAt: res.manifest.initializedAt,
            manifestRelPath: res.manifestRelPath,
          },
        };
      } catch (error: unknown) {
        if (isReviewQueueError(error)) {
          return {
            ok: false,
            error: buildReviewQueueActionError(error),
          };
        }
        return {
          ok: false,
          error: {
            code: "external-review-baseline-init-failed",
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    },
  );

  if (outcome.ok && outcome.data.initialized && session.dataSource === source) {
    await session.refreshProject().catch(() => undefined);
  }
  return outcome;
}

export async function archiveExternalReviewBatches(
  session: ProjectSession,
  input: ArchiveResolvedReviewBatchesOptions = {},
  options?: { source?: CliProjectDataSource },
): Promise<ExternalReviewActionResult<ArchiveResolvedReviewBatchesResult>> {
  const source = options?.source ?? session.dataSource;
  if (source === null) {
    return notOpenError();
  }
  const projectRoot = await canonicalizeProjectRoot(source.snapshot.projectRoot);
  return withProjectWriteLock(
    projectRoot,
    async (): Promise<ExternalReviewActionResult<ArchiveResolvedReviewBatchesResult>> => {
      try {
        const data = await archiveResolvedReviewBatches(projectRoot, {
          ...(input.keepRecent !== undefined ? { keepRecent: input.keepRecent } : {}),
        });
        invalidateExternalReviewCache(projectRoot);
        return { ok: true, data };
      } catch (error: unknown) {
        if (isReviewQueueError(error)) {
          return {
            ok: false,
            error: buildReviewQueueActionError(error),
          };
        }
        return {
          ok: false,
          error: {
            code: "external-review-archive-failed",
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    },
  );
}

async function resolveProjectIde(projectRoot: string): Promise<string> {
  const { config } = await readProjectConfig(projectRoot).catch(() => ({ config: null, issues: [] }));
  const rawIde = config?.ide ?? "codex";
  return /^[A-Za-z0-9_-]+$/u.test(rawIde) ? rawIde : "codex";
}

export async function listRevisionAnnotations(
  projectRoot: string,
  options: { includeResolved?: boolean } = {},
): Promise<StructuredToolResult<RevisionAnnotationsListView>> {
  const canonicalRoot = await canonicalizeProjectRoot(projectRoot);
  const listed = await listReviewAnnotations(canonicalRoot, {
    includeResolved: options.includeResolved === true,
  });
  if (!listed.ok) {
    return {
      ok: false,
      error: {
        code: listed.error.code,
        message: listed.error.message,
      },
    };
  }
  const ide = await resolveProjectIde(canonicalRoot);
  return {
    ok: true,
    data: {
      annotations: listed.annotations.map((record) => ({
        ...record,
        clipboardText: formatAnnotationClipboardText(record, { ide }),
      })),
      openCount: listed.openCount,
      resolvedCount: listed.resolvedCount,
      totalCount: listed.totalCount,
      hasLegacyNotes: listed.hasLegacyNotes,
      updatedAt: listed.updatedAt,
      annotationsRelPath: listed.annotationsRelPath,
      markdownRelPath: listed.markdownRelPath,
    },
  };
}

export async function setRevisionAnnotationStatus(
  projectRoot: string,
  input: SetRevisionAnnotationStatusInput,
): Promise<StructuredToolResult<SetRevisionAnnotationStatusReceipt>> {
  const canonicalRoot = await canonicalizeProjectRoot(projectRoot);
  return withProjectWriteLock(canonicalRoot, async () => {
    try {
      const updated = await updateReviewAnnotationStatus(canonicalRoot, {
        annotationId: input.annotationId,
        status: input.status,
        resolvedBy: "manual",
        ...(input.note !== undefined ? { resolutionNote: input.note } : {}),
      });
      const ide = await resolveProjectIde(canonicalRoot);
      return {
        ok: true,
        data: {
          record: {
            ...updated.record,
            clipboardText: formatAnnotationClipboardText(updated.record, { ide }),
          },
          openCount: updated.openCount,
          resolvedCount: updated.resolvedCount,
          hasLegacyNotes: updated.hasLegacyNotes,
        },
      };
    } catch (error: unknown) {
      if (isReviewAnnotationError(error)) {
        return {
          ok: false,
          error: {
            code: error.code,
            message: error.message,
          },
        };
      }
      return {
        ok: false,
        error: {
          code: "annotation-status-failed",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  });
}

export async function writeRevisionAnnotation(
  projectRoot: string,
  input: RevisionAnnotationInput,
): Promise<StructuredToolResult<RevisionAnnotationReceipt>> {
  const canonicalRoot = await canonicalizeProjectRoot(projectRoot);
  const targetSafe = await safeResolveProjectPath(canonicalRoot, input.relPath);
  if (!targetSafe.ok) {
    return { ok: false, error: { code: "path-refused", message: targetSafe.reason } };
  }
  const annotationSafe = await safeResolveProjectPath(canonicalRoot, REVISION_ANNOTATION_REL_PATH);
  if (!annotationSafe.ok) {
    return { ok: false, error: { code: "path-refused", message: annotationSafe.reason } };
  }

  return withProjectWriteLock(canonicalRoot, async () => {
    try {
      const created = await createReviewAnnotation(canonicalRoot, {
        ...(input.batchId !== undefined ? { batchId: input.batchId } : {}),
        ...(input.batchTitle !== undefined ? { batchTitle: input.batchTitle } : {}),
        relPath: targetSafe.relPosixPath,
        ...(input.fieldKey !== undefined ? { fieldKey: input.fieldKey } : {}),
        ...(input.fieldLabel !== undefined ? { fieldLabel: input.fieldLabel } : {}),
        ...(input.originalExcerpt !== undefined ? { originalExcerpt: input.originalExcerpt } : {}),
        instruction: input.instruction,
      });
      return {
        ok: true,
        data: {
          annotationId: created.annotationId,
          status: created.status,
          record: created.record,
          annotationRelPath: created.annotationRelPath,
          writtenAt: created.writtenAt,
          clipboardText: created.clipboardText,
        },
      };
    } catch (error: unknown) {
      if (isReviewAnnotationError(error)) {
        return {
          ok: false,
          error: {
            code: error.code,
            message: error.message,
          },
        };
      }
      return {
        ok: false,
        error: {
          code: "annotation-write-failed",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  });
}

const GENERIC_DIFF_LABELS = new Set(["文稿正文", "本段", "正文"]);
const REF_TOKEN_RE = /@([^@\s，。、；;：:（）()【】\[\]<>《》"'`]+?)(三视图|场景图|道具图|风格图|参考图|衔接帧)/gu;
const ENTITY_REF_SUFFIX_RE = /^(.*?)(三视图|场景图|道具图|风格图|参考图|衔接帧)$/u;

const ENTITY_PREFIX_KIND_LABELS: Record<string, string[]> = {
  chr: ["人物", "三视图"],
  scn: ["场景", "场景图"],
  prop: ["道具", "道具图"],
  sty: ["风格", "风格图"],
  sta: ["角色状态", "三视图"],
  ang: ["场景视角", "场景图"],
};

function normalizeRelPosix(relPath: string): string {
  return relPath.replace(/\\/gu, "/").trim();
}

function resolveBatchFileTargetKeys(
  relPath: string,
  snapshot: ProjectSnapshot | undefined,
): Set<string> {
  const norm = normalizeRelPosix(relPath);
  const keys = new Set<string>([`rel:${norm}`]);
  const desc = friendlyTargetDescriptor(norm, snapshot);
  keys.add(desc.targetKey);

  // Fallback for newly added / unassembled / deleted shot, group, or scene files
  const segs = norm.split("/");
  const isShotScopedDir =
    norm.startsWith("03_") || norm.startsWith("04_") || norm.startsWith("05_");
  if (isShotScopedDir) {
    const shotSeg = segs.find((s) => /^(?:镜头|shot)-(\d+[a-z]?)/iu.test(s)) ?? norm;
    const shotMatch = shotSeg.match(/(?:镜头|shot)-(\d+)([a-z]?)/iu);
    if (shotMatch) {
      const padded = shotMatch[1]!.padStart(3, "0") + (shotMatch[2] ?? "").toLowerCase();
      keys.add(`shot:shot-${padded}`);
    } else {
      const groupSeg = segs.find((s) => /^(?:镜头组|group|grp)-(\d+)/iu.test(s));
      if (groupSeg) {
        const grpMatch = groupSeg.match(/(?:镜头组|group|grp)-(\d+)/iu);
        if (grpMatch) {
          const padded = grpMatch[1]!.padStart(3, "0");
          keys.add(`group:group-${padded}`);
          keys.add(`group:grp-${padded}`);
        }
      } else {
        const sceneMatch = norm.match(/(?:场|scn)-(\d+)/iu);
        if (sceneMatch) {
          keys.add(`scene:scn-${sceneMatch[1]!.padStart(3, "0")}`);
        }
      }
    }
  }
  return keys;
}

function addRefAssetDisplayHints(chunk: string, rawHints: Set<string>): void {
  for (const match of chunk.matchAll(REF_TOKEN_RE)) {
    const name = (match[1] ?? "").trim();
    const suffix = match[2] ?? "";
    if (!name) continue;
    rawHints.add(`@${name}${suffix}`);
    rawHints.add(`${name}（${suffix}）`);
    if (suffix === "参考图") {
      rawHints.add(`${name}（场景图）`);
    }
  }
  for (const ref of extractEntityRefs(chunk)) {
    const displayName = ref.displayName.trim();
    if (!displayName) continue;
    const suffixMatch = displayName.match(ENTITY_REF_SUFFIX_RE);
    if (suffixMatch && suffixMatch[1] && suffixMatch[2]) {
      const base = suffixMatch[1].trim();
      const suffix = suffixMatch[2];
      rawHints.add(`${base}（${suffix}）`);
      if (suffix === "参考图") {
        rawHints.add(`${base}（场景图）`);
      }
    } else {
      const kindLabels = ENTITY_PREFIX_KIND_LABELS[ref.prefix] ?? ["参考"];
      for (const kindLabel of kindLabels) {
        rawHints.add(`${displayName}（${kindLabel}）`);
      }
    }
  }
}

function collectBatchTouchedHints(
  batch: ExternalReviewBatch,
  session: ProjectSession,
  targetKey?: string,
  view: ReviewPeekViewMode = "disk",
  explicitRelPath?: string,
  lockedSource?: CliProjectDataSource,
): string[] {
  const snapshot = (lockedSource ?? session.dataSource)?.snapshot;
  const rawHints = new Set<string>();
  const normalizedExplicit = explicitRelPath ? normalizeCompareRelPath(explicitRelPath) : null;
  let targetFiles: ExternalReviewFileEntry[];
  if (normalizedExplicit) {
    const exactFiles = batch.files.filter((file) => normalizeCompareRelPath(file.relPath) === normalizedExplicit);
    targetFiles =
      exactFiles.length > 0
        ? exactFiles
        : targetKey
          ? batch.files.filter((file) => resolveBatchFileTargetKeys(file.relPath, snapshot).has(targetKey))
          : batch.files;
  } else {
    targetFiles = targetKey
      ? batch.files.filter((file) => resolveBatchFileTargetKeys(file.relPath, snapshot).has(targetKey))
      : batch.files;
  }

  for (const file of targetFiles) {
    for (const fd of file.fieldDiffs) {
      if (fd.fieldLabel.trim().length >= 2) {
        const leaf = fd.fieldLabel.split(" · ").at(-1)?.trim() ?? fd.fieldLabel.trim();
        if (!GENERIC_DIFF_LABELS.has(leaf)) {
          rawHints.add(leaf);
        }
        if (leaf.includes("参考")) {
          rawHints.add("引用参考");
        }
      }
      // 双视角定向高亮：disk 视角优先按改后文本（after）定位，baseline 视角优先按改前文本（before）定位
      const primaryChunk = view === "baseline" ? fd.before : fd.after;
      const fallbackChunk = view === "baseline" ? fd.after : fd.before;
      const chunks = primaryChunk.trim().length > 0 ? [primaryChunk] : fallbackChunk.trim().length > 0 ? [fallbackChunk] : [];
      for (const chunk of chunks) {
        addRefAssetDisplayHints(chunk, rawHints);
        for (const rawLine of chunk.split(/\r?\n/u)) {
          const clean = rawLine.replace(/^[\s#>*`-]+/u, "").trim();
          if (clean.length < 2) continue;
          const colonIdx = clean.search(/[：:]/u);
          if (colonIdx > 0 && colonIdx <= 24) {
            const labelPart = clean.slice(0, colonIdx).replace(/[*_`]/gu, "").trim();
            const valuePart = clean.slice(colonIdx + 1).trim();
            if (labelPart.length >= 2) {
              rawHints.add(labelPart);
              if (labelPart.includes("参考")) {
                rawHints.add("引用参考");
              }
            }
            if (valuePart.length >= 2) {
              rawHints.add(valuePart);
            }
          }
          rawHints.add(clean);
        }
      }
    }
  }
  const out: string[] = [];
  for (const raw of rawHints) {
    const clean = sanitizeCreatorText(raw, snapshot);
    if (clean.length >= 2 && !out.includes(clean)) {
      out.push(clean);
    }
  }
  return out;
}

function matchesHint(text: string, hints: readonly string[]): boolean {
  const clean = text.trim();
  if (!clean || hints.length === 0) return false;
  return hints.some((hint) => clean === hint || (hint.length >= 4 && clean.includes(hint)));
}

const ALLOWED_DRAFT_PEEK_TEXT_EXTENSIONS = new Set([".md", ".markdown", ".yaml", ".yml", ".txt", ".json"]);

function isAllowedDraftPeekRelPath(rawRelPath: string): boolean {
  const normalized = normalizeRelPosix(rawRelPath);
  if (!normalized || normalized.startsWith("/") || /^[A-Za-z]:/u.test(normalized)) return false;
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0) return false;
  if (segments.some((seg) => seg === "." || seg === ".." || seg.startsWith("."))) return false;
  const ext = path.posix.extname(segments[segments.length - 1]!).toLowerCase();
  return ALLOWED_DRAFT_PEEK_TEXT_EXTENSIONS.has(ext);
}

export async function resolveExternalBatchFilePathsForPeek(
  session: ProjectSession,
  batchId: string,
  targetKey?: string,
  options?: { source?: CliProjectDataSource },
): Promise<string[]> {
  const snapshot = (options?.source ?? session.dataSource)?.snapshot;
  const rawProjectRoot = snapshot?.projectRoot;
  if (!rawProjectRoot) return [];
  const projectRoot = await canonicalizeProjectRoot(rawProjectRoot);

  let batch: ExternalReviewBatch | null = null;
  if (batchId === UNPUSHED_BATCH_ID) {
    batch = await detectUnpushedCached(projectRoot, { includeChecks: false }).catch(() => null);
  } else {
    const batches = await listExternalReviewBatches(projectRoot).catch(() => []);
    batch = batches.find((b) => b.batchId === batchId) ?? null;
  }
  if (!batch) return [];

  if (!targetKey) {
    return batch.files.map((f) => f.relPath);
  }
  return batch.files
    .filter((file) => resolveBatchFileTargetKeys(file.relPath, snapshot).has(targetKey))
    .map((f) => f.relPath);
}

export async function applyExternalBatchPeekHighlights(
  session: ProjectSession,
  batchId: string,
  basePeek: ReviewPeekResult,
  options: { view?: ReviewPeekViewMode; relPath?: string; source?: CliProjectDataSource } = {},
): Promise<ReviewPeekResult> {
  const lockedSource = options.source ?? session.dataSource ?? undefined;
  const snapshot = lockedSource?.snapshot;
  const rawProjectRoot = snapshot?.projectRoot;
  const view: ReviewPeekViewMode = options.view ?? basePeek.view ?? "disk";
  if (!rawProjectRoot) return { ...basePeek, view };
  const projectRoot = await canonicalizeProjectRoot(rawProjectRoot);

  let batch: ExternalReviewBatch | null = null;
  if (batchId === UNPUSHED_BATCH_ID) {
    batch = await detectUnpushedCached(projectRoot, { includeChecks: false }).catch(() => null);
  } else {
    const batches = await listExternalReviewBatches(projectRoot).catch(() => []);
    batch = batches.find((b) => b.batchId === batchId) ?? null;
  }
  if (!batch) return { ...basePeek, view };

  const hints = collectBatchTouchedHints(batch, session, basePeek.targetKey, view, options.relPath, lockedSource);
  const touchedFileKeys = new Set<string>();
  const matchingBatchFiles: ExternalReviewFileEntry[] = [];
  for (const file of batch.files) {
    const fileKeys = resolveBatchFileTargetKeys(file.relPath, snapshot);
    for (const k of fileKeys) {
      touchedFileKeys.add(k);
    }
    if (fileKeys.has(basePeek.targetKey)) {
      matchingBatchFiles.push(file);
    }
  }

  // A1-11：仅在 disk 视角且尚未整理入 snapshot 时，直接安全读取磁盘草稿生成速览并高亮。
  let workingPeek = basePeek;
  if (view === "disk" && !basePeek.exists && snapshot && matchingBatchFiles.length > 0) {
    const fallbackSections: PeekSection[] = [];
    for (const file of matchingBatchFiles) {
      if (file.changeType === "deleted") continue;
      if (!isAllowedDraftPeekRelPath(file.relPath)) continue;
      const diskText = await readSafeProjectText(projectRoot, file.relPath);
      if (diskText === null) continue;
      const parsed = parseMarkdownSections(diskText, hints, snapshot);
      const fileTitle = sanitizeCreatorText(path.posix.basename(normalizeRelPosix(file.relPath)), snapshot);
      if (parsed.kvRows.length > 0) {
        fallbackSections.push({ kind: "kv", title: `${fileTitle} · 结构要点`, rows: parsed.kvRows });
      }
      if (parsed.proseLines.length > 0) {
        fallbackSections.push({
          kind: "prose",
          title: fileTitle,
          text: parsed.proseLines.map((l) => l.text).join("\n"),
          lines: parsed.proseLines,
        });
      }
    }
    if (fallbackSections.length > 0) {
      workingPeek = {
        ...basePeek,
        exists: true,
        summary: "磁盘已存在对应草稿文稿（尚未完成内容树整理），以下为当前磁盘原文。",
        sections: fallbackSections,
      };
    }
  }

  if (hints.length === 0 && !workingPeek.sections.some((s) => s.kind === "shots")) {
    return { ...workingPeek, view };
  }

  const sections: PeekSection[] = workingPeek.sections.map((section) => {
    if (section.kind === "kv") {
      return {
        ...section,
        rows: section.rows.map((row) =>
          row.touched || matchesHint(row.label, hints) || matchesHint(row.value, hints)
            ? { ...row, touched: true }
            : row,
        ),
      };
    }
    if (section.kind === "prose" && section.lines) {
      return {
        ...section,
        lines: section.lines.map((line) =>
          line.touched || matchesHint(line.text, hints) ? { ...line, touched: true } : line,
        ),
      };
    }
    if (section.kind === "shots") {
      return {
        ...section,
        items: section.items.map((item) =>
          item.touched || touchedFileKeys.has(item.targetKey) ? { ...item, touched: true } : item,
        ),
      };
    }
    return section;
  });

  return {
    ...workingPeek,
    view,
    touchedHints: [...new Set([...workingPeek.touchedHints, ...hints])],
    sections,
  };
}
