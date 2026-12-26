import fsp from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

import { SETTING_CATEGORY_DIRS } from "../constants.js";
import { checkProjectFreshness, explainIssue, type ExplainIssueOptions } from "../doctor.js";
import {
  DREAMINA_BINDINGS_REL_PATH,
  readDreaminaBindingsReadOnly,
  type DreaminaCanvasBinding
} from "../dreamina-bindings.js";
import { analyzeImageNodeImpact, analyzeImpact } from "../impact.js";
import {
  canonicalMediaObjectId,
  listMediaRecords,
  mediaIdentityKey,
  type MediaCandidateRecord,
  type MediaCategory,
  type MediaRecord
} from "../media-records.js";
import { assertExistingNonSymlinkDirectory } from "../fs-utils.js";
import { readProjectConfig } from "../project-config.js";
import { lintProjectPrompts, PROMPT_LINT_SUGGESTIONS } from "../prompt-linter.js";
import {
  readReferencesIndexReadOnly,
  resolveReferenceKind,
  SUPPORTED_IMAGE_EXTENSIONS,
  type SharedReferenceKind,
  type SharedReferenceOrigin,
  type SharedReferenceRecord
} from "../references-library.js";
import {
  countArchivedReviewBatches,
  DEFAULT_RESOLVED_PAGE_LIMIT,
  detectUnpushedChanges,
  isReviewQueueError,
  listExternalReviewBatches,
  listReviewAnnotations,
  listReviewQueue,
  MAX_RESOLVED_PAGE_LIMIT,
  pushReviewBatch,
  type ExternalReviewBatch,
  type ExternalReviewBatchChecks,
  type ExternalReviewChangeType,
  type ExternalReviewFieldDiff,
  type ExternalReviewFileEntry,
  type ExternalReviewFileResolution,
  type ExternalReviewPartialDetail
} from "../review-queue.js";
import {
  compareDeterministic,
  listStep2SettingDocuments,
  parseSettingDocument,
  type TopLevelSettingKind
} from "../setting-models.js";
import type { Ide, ProjectConfig, PromptLintRuleId, VerificationIssue } from "../types.js";
import { verifyProject } from "../verify.js";
import {
  buildMcpContext,
  buildMcpLibtvContext,
  createMcpPathSanitizer,
  type McpShotContext,
  type McpShotOverridesSummary
} from "./context.js";
import { buildMcpProjectSummary } from "./resources.js";

export interface BuildMcpToolsOptions {
  projectRoot: string;
  pack: string;
  ide: Ide;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  readOnly: boolean;
  inputSchema?: Record<string, z.ZodTypeAny>;
  handler: (input?: Record<string, unknown>) => Promise<unknown>;
}

export interface McpShotListSummaryItem {
  id: string;
  sceneId?: string;
  groupId: string;
  title: string;
  storyboardCount: number;
  keyframeCount: number;
  storyboardPath: string;
  effectiveKeyframeSkipped?: boolean;
  overrides?: McpShotOverridesSummary;
}

export interface McpListShotsResult {
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  items: Array<McpShotListSummaryItem | McpShotContext>;
}

export interface McpPromptLintFinding {
  code: VerificationIssue["code"];
  severity: "error" | "warning";
  message: string;
  path?: string;
  suggestion?: string;
}

export interface McpLintProjectPromptsResult {
  ok: boolean;
  step?: 3 | 4 | 5;
  lintEnabled: boolean;
  configValid: boolean;
  issueCount: number;
  warningCount: number;
  totalCount: number;
  byRule: Record<string, number>;
  issues: McpPromptLintFinding[];
  warnings: McpPromptLintFinding[];
}

export type McpReviewFieldDiffKind = "added" | "removed" | "modified";

export interface McpReviewFieldDiffSummary {
  fieldKey: string;
  label: string;
  kind: McpReviewFieldDiffKind;
}

export interface McpReviewFieldDiffDetail extends McpReviewFieldDiffSummary {
  fieldLabel: string;
  before: string;
  after: string;
}

export interface McpReviewFileEntry {
  relPath: string;
  changeType: ExternalReviewChangeType;
  baselineSha256?: string | null;
  currentSha256?: string | null;
  groupNote?: string;
  renamedFrom?: string;
  renamedTo?: string;
  fieldDiffCount: number;
  fieldDiffs: Array<McpReviewFieldDiffSummary | McpReviewFieldDiffDetail>;
  truncatedFieldDiffCount?: number;
  lineDiffSummary: { added: number; removed: number };
  resolution?: ExternalReviewFileResolution;
  resolutionReason?: string;
  resolvedAt?: string;
  partialDetail?: ExternalReviewPartialDetail;
}

export interface McpReviewBatchChecksSummary {
  verifyIssueCount: number;
  lintWarningCount: number;
  staleCount: number;
  lockedOverrideConflictCount?: number;
  detailsIncluded: false;
}

export interface McpReviewBatchView {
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
  checks: ExternalReviewBatchChecks | McpReviewBatchChecksSummary;
  fileCount: number;
  files: McpReviewFileEntry[];
}

export interface McpReviewQueueStatusResult {
  ok: boolean;
  baselineStatus: "ready" | "missing";
  baselineCorrupt?: boolean;
  baselineError?: string;
  baselineFileCount?: number;
  baselineInitializedAt?: string;
  pendingCount: number;
  resolvedTotalCount: number;
  resolvedHasMore: boolean;
  archivedCount: number;
  unpushedFileCount: number;
  hasUnpushedChanges: boolean;
  includeChecks: boolean;
  includeDiffs: boolean;
  pendingBatches: McpReviewBatchView[];
  resolvedBatches: McpReviewBatchView[];
  unpushedBatch: McpReviewBatchView | null;
}

export interface McpMediaCategoryStats {
  records: number;
  candidates: number;
  selectedRecords: number;
  enabledCount: number;
}

export interface McpMediaLatestCandidateSummary {
  version: number;
  candidate: number;
  fileName: string;
  relativePath?: string;
  platformStatus: MediaCandidateRecord["platformStatus"];
  downloadStatus: MediaCandidateRecord["downloadStatus"];
  reviewStatus: MediaCandidateRecord["reviewStatus"];
  selected: boolean;
  platform?: string;
  model?: string;
  sourceUrl?: string;
  sourceUrlRedacted?: boolean;
}

export interface McpMediaRecordSummary {
  identityKey: string;
  category: MediaCategory;
  objectId: string;
  canonicalObjectId: string;
  purpose: string;
  displayName: string;
  source: MediaRecord["source"];
  candidateCount: number;
  downloadedCount: number;
  acceptedCount: number;
  selectedCount: number;
  enabledVariantCount: number;
  hasSelection: boolean;
  currentSelection: string | null;
  totalCredits?: number;
  latestCandidate: McpMediaLatestCandidateSummary | null;
  updatedAt: string;
}

export interface McpReferenceItemSummary {
  id: string;
  fileName: string;
  relativePath: string;
  kind: SharedReferenceKind;
  mimeType: string;
  sizeBytes: number;
  origin: SharedReferenceOrigin;
  title?: string;
  sourceId?: string;
  sourcePlatform?: string;
  sourceModel?: string;
  sourceUrl?: string;
  sourceUrlRedacted?: boolean;
  tags?: string[];
  updatedAt: string;
}

export interface McpMediaReferencesStatus {
  ok: boolean;
  exists: boolean;
  corrupt: boolean;
  error?: string;
  updatedAt: string | null;
  totalCount: number;
  counts: {
    image: number;
    video: number;
    document: number;
  };
  items: McpReferenceItemSummary[];
}

export interface McpSettingEntityMediaSummary {
  id: string | null;
  category: TopLevelSettingKind;
  name: string;
  entityDir: string;
  relPath: string;
  variantCount: number;
  mediaRecordCount: number;
  candidateCount: number;
  downloadedCount: number;
  selectedCount: number;
  localImageCount: number;
  localImages: string[];
  hasSettingImage: boolean;
}

export interface McpMediaSettingsStatus {
  totalEntities: number;
  withSettingImageCount: number;
  missingSettingImageCount: number;
  byCategory: Record<TopLevelSettingKind, number>;
  entities: McpSettingEntityMediaSummary[];
}

export interface McpMediaStatusResult {
  ok: boolean;
  records: {
    totalRecords: number;
    totalCandidates: number;
    selectedRecords: number;
    enabledCount: number;
    byCategory: {
      keyframe: McpMediaCategoryStats;
      video: McpMediaCategoryStats;
      transition: McpMediaCategoryStats;
      setting: McpMediaCategoryStats;
      character: McpMediaCategoryStats;
      scene: McpMediaCategoryStats;
      prop: McpMediaCategoryStats;
      style: McpMediaCategoryStats;
    };
    items: McpMediaRecordSummary[];
  };
  references?: McpMediaReferencesStatus;
  settings?: McpMediaSettingsStatus;
}

export interface McpDreaminaReferenceSummary {
  sha256: string;
  canvasId: string;
  resourceId: string;
  nodeId: string;
  mediaType: "image" | "video";
  relativePath?: string;
  uploadedAt: string;
}

export interface McpDreaminaStatusResult {
  ok: boolean;
  exists: boolean;
  corrupt: boolean;
  error?: string;
  bindingsPath: string;
  bound: boolean;
  canvas: DreaminaCanvasBinding | null;
  referenceCount: number;
  references: McpDreaminaReferenceSummary[];
  updatedAt: string | null;
}

const listShotsInputSchema = {
  sceneId: z.string().trim().optional().describe("Optional scene id filter such as scene-001."),
  groupId: z.string().trim().optional().describe("Optional shot group id filter such as group-001."),
  query: z.string().trim().optional().describe("Optional case-insensitive substring match against shot id or title."),
  hasOverrides: z.boolean().optional().describe("Optional filter for shots with Desktop overrides or manual prompt locks."),
  offset: z.number().int().min(0).optional().describe("Pagination offset (default 0)."),
  limit: z.number().int().min(1).max(200).optional().describe("Page size (default 50, max 200)."),
  detail: z.enum(["summary", "full"]).optional().describe("Item detail mode: 'summary' (default) or 'full'.")
};

const runProjectVerifyInputSchema = {
  step: z.number().int().min(0).max(7).optional().describe("Optional step filter 0-7 to verify up to that step."),
  strict: z.boolean().optional().describe("When true, ignore accepted deviations in deviations.yaml."),
  includeAdvice: z.boolean().optional().describe("When true, attach doctor issue group and actionable advice to each issue.")
};

const listOpenAnnotationsInputSchema = {
  includeResolved: z
    .boolean()
    .optional()
    .describe("When true, include resolved annotations in addition to open ones (default false).")
};

const reviewPushInputSchema = {
  title: z.string().trim().min(1, "title must not be blank").describe("Short review batch title summarizing the change."),
  summary: z.string().trim().min(1, "summary must not be blank").describe("Intent summary for the director."),
  groupNote: z.string().optional().describe("Optional group note for this batch."),
  resolves: z
    .array(z.string().trim().min(1))
    .optional()
    .describe("Optional revision annotation IDs (e.g. ['ANN-001']) resolved by this batch.")
};

const analyzeImpactInputSchema = {
  keyword: z
    .string()
    .trim()
    .min(1, "keyword must not be empty")
    .optional()
    .describe("Keyword to trace across project workflow files (e.g. character name, scene, prop, motif)."),
  imageNode: z
    .string()
    .trim()
    .min(1, "imageNode must not be empty")
    .optional()
    .describe("LibTV image node id to trace from .libtv/state.json to downstream Step 4/5 files.")
};

const checkProjectFreshnessInputSchema = {
  thresholdSeconds: z
    .number()
    .finite("thresholdSeconds must be a finite number")
    .min(0, "thresholdSeconds must be >= 0")
    .optional()
    .describe("Minimum upstream-downstream timestamp skew in seconds (default 2).")
};

const lintProjectPromptsInputSchema = {
  step: z
    .union([z.literal(3), z.literal(4), z.literal(5)])
    .optional()
    .describe("Optional step filter: 3, 4, or 5.")
};

const getReviewQueueStatusInputSchema = {
  includeChecks: z
    .boolean()
    .optional()
    .describe(
      "Default false: skips live verify/lint/freshness checks for unpushed changes and compacts batch checks to count summaries only (detailsIncluded: false). Set true to run live checks on unpushed changes and return full check detail arrays on all batches."
    ),
  includeDiffs: z
    .boolean()
    .optional()
    .describe(
      "Default false: omits baselineSha256/currentSha256 and before/after text, returning compact field diff summaries truncated by batch status and file count (pending/unpushed keep up to 5/2/1/0 entries per file for <=5/<=15/<=20/>20 files; resolved keep 0) with truncatedFieldDiffCount. Set true to include hashes and full sanitized before/after field diffs without truncation."
    ),
  resolvedLimit: z
    .number()
    .int()
    .min(1)
    .max(MAX_RESOLVED_PAGE_LIMIT)
    .optional()
    .describe("Page size for resolved batches (1-200, default 20)."),
  resolvedOffset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Pagination offset for resolved batches (default 0).")
};

const listMediaStatusInputSchema = {
  includeReferences: z
    .boolean()
    .optional()
    .describe("When true (default), include read-only .cranefilm/references.json summary (zero disk writes)."),
  includeSettings: z
    .boolean()
    .optional()
    .describe("When true (default), include Step 2 entity setting image summary.")
};

/**
 * 严格脱敏外部媒体/参考来源链接：
 * - 仅允许 http/https 协议；
 * - 剥离内嵌账号密码、查询参数（含各类对象存储签名/令牌参数）与片段，仅保留 `protocol//host/pathname`；
 * - 非法 URL 或非 http(s) 协议直接置空并标记 `redacted: true`。
 */
export function sanitizeExternalUrlForMcp(raw: string | undefined): { url?: string; redacted: boolean } {
  if (typeof raw !== "string") {
    return { redacted: false };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { redacted: false };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { redacted: true };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { redacted: true };
  }
  const hadSensitiveParts =
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0;
  return {
    url: `${parsed.protocol}//${parsed.host}${parsed.pathname}`,
    redacted: hadSensitiveParts
  };
}

function toShotSummaryItem(shot: McpShotContext): McpShotListSummaryItem {
  const storyboardCount = shot.storyboards ? shot.storyboards.length : 0;
  const keyframeCount = shot.storyboards
    ? shot.storyboards.reduce((sum, sb) => sum + sb.keyframes.length, 0)
    : shot.sourcePaths.imagePrompts.length;
  return {
    id: shot.id,
    ...(shot.sceneId ? { sceneId: shot.sceneId } : {}),
    groupId: shot.groupId,
    title: shot.title,
    storyboardCount,
    keyframeCount,
    storyboardPath: shot.sourcePaths.storyboard,
    ...(shot.effectiveKeyframeSkipped ? { effectiveKeyframeSkipped: shot.effectiveKeyframeSkipped } : {}),
    ...(shot.overrides ? { overrides: shot.overrides } : {})
  };
}

function classifyFieldDiffKind(diff: ExternalReviewFieldDiff): McpReviewFieldDiffKind {
  if (diff.before.length === 0 && diff.after.length > 0) return "added";
  if (diff.before.length > 0 && diff.after.length === 0) return "removed";
  return "modified";
}

function resolveCompactFieldDiffLimit(batch: ExternalReviewBatch): number {
  if (batch.status === "resolved") {
    return 0;
  }
  const fileCount = batch.files.length;
  if (fileCount <= 5) return 5;
  if (fileCount <= 15) return 2;
  if (fileCount <= 20) return 1;
  return 0;
}

function mapReviewBatchChecksForMcp(
  checks: ExternalReviewBatchChecks,
  includeChecks: boolean
): ExternalReviewBatchChecks | McpReviewBatchChecksSummary {
  if (includeChecks) {
    return checks;
  }
  return {
    verifyIssueCount: checks.verifyIssueCount,
    lintWarningCount: checks.lintWarningCount,
    staleCount: checks.staleCount,
    ...(checks.lockedOverrideConflictCount !== undefined
      ? { lockedOverrideConflictCount: checks.lockedOverrideConflictCount }
      : {}),
    detailsIncluded: false
  };
}

function mapReviewFileEntryForMcp(
  file: ExternalReviewFileEntry,
  includeDiffs: boolean,
  maxCompactFieldDiffs: number
): McpReviewFileEntry {
  const sourceDiffs = includeDiffs ? file.fieldDiffs : file.fieldDiffs.slice(0, maxCompactFieldDiffs);
  const mappedDiffs: Array<McpReviewFieldDiffSummary | McpReviewFieldDiffDetail> = sourceDiffs.map((diff) => {
    const kind = classifyFieldDiffKind(diff);
    if (!includeDiffs) {
      return {
        fieldKey: diff.fieldKey,
        label: diff.fieldLabel,
        kind
      };
    }
    return {
      fieldKey: diff.fieldKey,
      fieldLabel: diff.fieldLabel,
      label: diff.fieldLabel,
      kind,
      before: diff.before,
      after: diff.after
    };
  });
  const truncatedFieldDiffCount = file.fieldDiffs.length - mappedDiffs.length;

  return {
    relPath: file.relPath,
    changeType: file.changeType,
    ...(includeDiffs
      ? {
          baselineSha256: file.baselineSha256,
          currentSha256: file.currentSha256
        }
      : {}),
    ...(file.groupNote !== undefined ? { groupNote: file.groupNote } : {}),
    ...(file.renamedFrom !== undefined ? { renamedFrom: file.renamedFrom } : {}),
    ...(file.renamedTo !== undefined ? { renamedTo: file.renamedTo } : {}),
    fieldDiffCount: file.fieldDiffs.length,
    fieldDiffs: mappedDiffs,
    ...(truncatedFieldDiffCount > 0 ? { truncatedFieldDiffCount } : {}),
    lineDiffSummary: {
      added: file.lineDiffSummary.added,
      removed: file.lineDiffSummary.removed
    },
    ...(file.resolution !== undefined ? { resolution: file.resolution } : {}),
    ...(file.resolutionReason !== undefined ? { resolutionReason: file.resolutionReason } : {}),
    ...(file.resolvedAt !== undefined ? { resolvedAt: file.resolvedAt } : {}),
    ...(file.partialDetail !== undefined ? { partialDetail: file.partialDetail } : {})
  };
}

function mapReviewBatchForMcp(
  batch: ExternalReviewBatch,
  includeDiffs: boolean,
  includeChecks: boolean
): McpReviewBatchView {
  const maxCompactFieldDiffs = includeDiffs ? Number.MAX_SAFE_INTEGER : resolveCompactFieldDiffLimit(batch);
  return {
    schemaVersion: batch.schemaVersion,
    batchId: batch.batchId,
    source: batch.source,
    status: batch.status,
    createdAt: batch.createdAt,
    ...(batch.resolvedAt !== undefined ? { resolvedAt: batch.resolvedAt } : {}),
    title: batch.title,
    summary: batch.summary,
    ...(batch.groupNote !== undefined ? { groupNote: batch.groupNote } : {}),
    ...(batch.resolvedAnnotationIds !== undefined ? { resolvedAnnotationIds: batch.resolvedAnnotationIds } : {}),
    checks: mapReviewBatchChecksForMcp(batch.checks, includeChecks),
    fileCount: batch.files.length,
    files: batch.files.map((file) => mapReviewFileEntryForMcp(file, includeDiffs, maxCompactFieldDiffs))
  };
}

function isBaselineCorruptionError(error: unknown): boolean {
  if (isReviewQueueError(error) && error.code === "review-baseline-corrupt") {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /审核基线\s*manifest\.json/u.test(message);
}

/**
 * 严格零写盘读取审阅队列与未推送改动摘要（供 MCP 工具 `get_review_queue_status` 与动态资源 `review/queue` 共享）。
 */
export async function buildMcpReviewQueueStatus(
  projectRoot: string,
  options: {
    includeChecks?: boolean;
    includeDiffs?: boolean;
    resolvedLimit?: number;
    resolvedOffset?: number;
  } = {}
): Promise<McpReviewQueueStatusResult> {
  const resolvedRoot = path.resolve(projectRoot);
  await assertExistingNonSymlinkDirectory(resolvedRoot, "Project root");
  const sanitizer = createMcpPathSanitizer(resolvedRoot);
  const includeChecks = options.includeChecks === true;
  const includeDiffs = options.includeDiffs === true;
  const rawLimit = options.resolvedLimit;
  const rawOffset = options.resolvedOffset;
  const resolvedLimit =
    typeof rawLimit === "number" && Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(MAX_RESOLVED_PAGE_LIMIT, Math.trunc(rawLimit)))
      : DEFAULT_RESOLVED_PAGE_LIMIT;
  const resolvedOffset =
    typeof rawOffset === "number" && Number.isFinite(rawOffset)
      ? Math.max(0, Math.trunc(rawOffset))
      : 0;

  const [queueSettled, unpushedSettled] = await Promise.allSettled([
    listReviewQueue(resolvedRoot, { resolvedLimit, resolvedOffset }),
    detectUnpushedChanges(resolvedRoot, { includeChecks })
  ]);

  if (queueSettled.status === "fulfilled" && unpushedSettled.status === "fulfilled") {
    const queuePage = queueSettled.value;
    const unpushed = unpushedSettled.value;
    const pendingBatches = queuePage.pendingBatches.map((batch) =>
      mapReviewBatchForMcp(batch, includeDiffs, includeChecks)
    );
    const resolvedBatches = queuePage.resolvedBatches.map((batch) =>
      mapReviewBatchForMcp(batch, includeDiffs, includeChecks)
    );
    const unpushedBatch = unpushed ? mapReviewBatchForMcp(unpushed, includeDiffs, includeChecks) : null;
    const unpushedFileCount = unpushedBatch ? unpushedBatch.fileCount : 0;

    return sanitizer.sanitizeUnknownDeep({
      ok: true,
      baselineStatus: queuePage.baselineStatus,
      ...(queuePage.baselineFileCount !== undefined ? { baselineFileCount: queuePage.baselineFileCount } : {}),
      ...(queuePage.baselineInitializedAt !== undefined
        ? { baselineInitializedAt: queuePage.baselineInitializedAt }
        : {}),
      pendingCount: pendingBatches.length,
      resolvedTotalCount: queuePage.resolvedTotalCount,
      resolvedHasMore: queuePage.resolvedHasMore,
      archivedCount: queuePage.archivedCount,
      unpushedFileCount,
      hasUnpushedChanges: unpushedFileCount > 0,
      includeChecks,
      includeDiffs,
      pendingBatches,
      resolvedBatches,
      unpushedBatch
    });
  }

  const failureReason =
    queueSettled.status === "rejected"
      ? queueSettled.reason
      : (unpushedSettled as PromiseRejectedResult).reason;
  const baselineCorrupt = isBaselineCorruptionError(failureReason);
  const errorMessage = failureReason instanceof Error ? failureReason.message : String(failureReason);

  if (queueSettled.status === "fulfilled") {
    const queuePage = queueSettled.value;
    const pendingBatches = queuePage.pendingBatches.map((batch) =>
      mapReviewBatchForMcp(batch, includeDiffs, includeChecks)
    );
    const resolvedBatches = queuePage.resolvedBatches.map((batch) =>
      mapReviewBatchForMcp(batch, includeDiffs, includeChecks)
    );
    return sanitizer.sanitizeUnknownDeep({
      ok: false,
      baselineStatus: queuePage.baselineStatus,
      ...(queuePage.baselineFileCount !== undefined ? { baselineFileCount: queuePage.baselineFileCount } : {}),
      ...(queuePage.baselineInitializedAt !== undefined
        ? { baselineInitializedAt: queuePage.baselineInitializedAt }
        : {}),
      baselineCorrupt,
      baselineError: errorMessage,
      pendingCount: pendingBatches.length,
      resolvedTotalCount: queuePage.resolvedTotalCount,
      resolvedHasMore: queuePage.resolvedHasMore,
      archivedCount: queuePage.archivedCount,
      unpushedFileCount: 0,
      hasUnpushedChanges: false,
      includeChecks,
      includeDiffs,
      pendingBatches,
      resolvedBatches,
      unpushedBatch: null
    });
  }

  // 若读取审阅队列失败（例如基线 manifest.json 损坏），只读回退返回已有批次并用已夹紧分页参数切片，绝不写盘。
  const [allBatches, archivedCount] = await Promise.all([
    listExternalReviewBatches(resolvedRoot).catch(() => [] as ExternalReviewBatch[]),
    countArchivedReviewBatches(resolvedRoot).catch(() => 0)
  ]);
  const pendingBatches = allBatches
    .filter((batch) => batch.status === "pending")
    .map((batch) => mapReviewBatchForMcp(batch, includeDiffs, includeChecks));
  const allResolved = allBatches.filter((batch) => batch.status === "resolved");
  const resolvedBatches = allResolved
    .slice(resolvedOffset, resolvedOffset + resolvedLimit)
    .map((batch) => mapReviewBatchForMcp(batch, includeDiffs, includeChecks));
  const resolvedTotalCount = allResolved.length;
  const resolvedHasMore = resolvedOffset + resolvedBatches.length < resolvedTotalCount;

  return sanitizer.sanitizeUnknownDeep({
    ok: false,
    baselineStatus: "missing",
    baselineCorrupt,
    baselineError: errorMessage,
    pendingCount: pendingBatches.length,
    resolvedTotalCount,
    resolvedHasMore,
    archivedCount,
    unpushedFileCount: 0,
    hasUnpushedChanges: false,
    includeChecks,
    includeDiffs,
    pendingBatches,
    resolvedBatches,
    unpushedBatch: null
  });
}

function emptyCategoryStats(): McpMediaCategoryStats {
  return { records: 0, candidates: 0, selectedRecords: 0, enabledCount: 0 };
}

function pickLatestCandidate(candidates: readonly MediaCandidateRecord[]): MediaCandidateRecord | null {
  if (candidates.length === 0) return null;
  let latest = candidates[0]!;
  for (let i = 1; i < candidates.length; i += 1) {
    const candidate = candidates[i]!;
    if (
      candidate.version > latest.version ||
      (candidate.version === latest.version && candidate.candidate > latest.candidate)
    ) {
      latest = candidate;
    }
  }
  return latest;
}

function extractRawExternalUrl(entry: object): string | undefined {
  const record = entry as { sourceUrl?: unknown; remoteUrl?: unknown };
  if (typeof record.sourceUrl === "string" && record.sourceUrl.trim().length > 0) {
    return record.sourceUrl;
  }
  if (typeof record.remoteUrl === "string" && record.remoteUrl.trim().length > 0) {
    return record.remoteUrl;
  }
  return undefined;
}

function summarizeMediaRecordForMcp(record: MediaRecord): McpMediaRecordSummary {
  const enabledVariantCount = (record.active_variants ?? []).filter((variant) => variant.enabled).length;
  const selectedCandidatesCount = record.candidates.filter((candidate) => candidate.selected).length;
  const selectedCount =
    enabledVariantCount > 0
      ? enabledVariantCount
      : selectedCandidatesCount > 0
        ? selectedCandidatesCount
        : record.currentSelection
          ? 1
          : 0;
  const hasSelection = selectedCount > 0;
  const downloadedCount = record.candidates.filter((candidate) => candidate.downloadStatus === "downloaded").length;
  const acceptedCount = record.candidates.filter((candidate) => candidate.reviewStatus === "accepted").length;
  const latest = pickLatestCandidate(record.candidates);

  let latestCandidate: McpMediaLatestCandidateSummary | null = null;
  if (latest) {
    const urlCheck = sanitizeExternalUrlForMcp(extractRawExternalUrl(latest));
    latestCandidate = {
      version: latest.version,
      candidate: latest.candidate,
      fileName: latest.fileName,
      ...(latest.relativePath ? { relativePath: latest.relativePath } : {}),
      platformStatus: latest.platformStatus,
      downloadStatus: latest.downloadStatus,
      reviewStatus: latest.reviewStatus,
      selected: latest.selected,
      ...(latest.platform ? { platform: latest.platform } : {}),
      ...(latest.model ? { model: latest.model } : {}),
      ...(urlCheck.url ? { sourceUrl: urlCheck.url } : {}),
      ...(urlCheck.redacted ? { sourceUrlRedacted: true } : {})
    };
  }

  return {
    identityKey: mediaIdentityKey(record.identity),
    category: record.identity.category,
    objectId: record.identity.objectId,
    canonicalObjectId: canonicalMediaObjectId(record.identity.objectId),
    purpose: record.identity.purpose,
    displayName: record.displayName,
    source: record.source,
    candidateCount: record.candidates.length,
    downloadedCount,
    acceptedCount,
    selectedCount,
    enabledVariantCount,
    hasSelection,
    currentSelection: record.currentSelection ?? null,
    ...(record.totalCredits !== undefined ? { totalCredits: record.totalCredits } : {}),
    latestCandidate,
    updatedAt: record.updatedAt
  };
}

async function listEntityLocalImagesReadOnly(projectRoot: string, entityRelDir: string): Promise<string[]> {
  const segments = entityRelDir.split("/").filter(Boolean);
  let cursor = path.resolve(projectRoot);
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    const segStat = await fsp.lstat(cursor).catch(() => null);
    if (!segStat || segStat.isSymbolicLink() || !segStat.isDirectory()) {
      return [];
    }
  }
  const entries = await fsp.readdir(cursor, { withFileTypes: true }).catch(() => []);
  const images: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.isSymbolicLink() || !entry.isFile()) {
      continue;
    }
    const ext = path.extname(entry.name).toLowerCase();
    if (!SUPPORTED_IMAGE_EXTENSIONS.has(ext)) {
      continue;
    }
    images.push(`${entityRelDir}/${entry.name}`);
  }
  return images.sort(compareDeterministic);
}

function summarizeReferenceItemForMcp(item: SharedReferenceRecord): McpReferenceItemSummary {
  const kind = resolveReferenceKind(item);
  const urlCheck = sanitizeExternalUrlForMcp(extractRawExternalUrl(item));
  return {
    id: item.id,
    fileName: item.fileName,
    relativePath: item.relativePath,
    kind,
    mimeType: item.mimeType ?? item.mime,
    sizeBytes: item.sizeBytes ?? item.bytes,
    origin: item.origin,
    ...(item.title ? { title: item.title } : {}),
    ...(item.sourceId ? { sourceId: item.sourceId } : {}),
    ...(item.sourcePlatform ? { sourcePlatform: item.sourcePlatform } : {}),
    ...(item.sourceModel ? { sourceModel: item.sourceModel } : {}),
    ...(urlCheck.url ? { sourceUrl: urlCheck.url } : {}),
    ...(urlCheck.redacted ? { sourceUrlRedacted: true } : {}),
    ...(item.tags && item.tags.length > 0 ? { tags: item.tags } : {}),
    updatedAt: item.updatedAt
  };
}

/**
 * 严格零写盘汇总项目媒体记录、跨端参考素材库（`.cranefilm/references.json`）与 Step 2 实体设定图状态
 * （供 MCP 工具 `list_media_status` 与静态资源 `media/status` 共享）。
 */
export async function buildMcpMediaStatus(
  projectRoot: string,
  options: { includeReferences?: boolean; includeSettings?: boolean } = {}
): Promise<McpMediaStatusResult> {
  const resolvedRoot = path.resolve(projectRoot);
  await assertExistingNonSymlinkDirectory(resolvedRoot, "Project root");
  const sanitizer = createMcpPathSanitizer(resolvedRoot);
  const includeReferences = options.includeReferences !== false;
  const includeSettings = options.includeSettings !== false;

  const [mediaRecords, refReadResult, settingDocs] = await Promise.all([
    listMediaRecords(resolvedRoot),
    includeReferences ? readReferencesIndexReadOnly(resolvedRoot) : Promise.resolve(null),
    includeSettings ? listStep2SettingDocuments(resolvedRoot) : Promise.resolve(null)
  ]);

  const byCategory: McpMediaStatusResult["records"]["byCategory"] = {
    keyframe: emptyCategoryStats(),
    video: emptyCategoryStats(),
    transition: emptyCategoryStats(),
    setting: emptyCategoryStats(),
    character: emptyCategoryStats(),
    scene: emptyCategoryStats(),
    prop: emptyCategoryStats(),
    style: emptyCategoryStats()
  };

  let totalCandidates = 0;
  let selectedRecords = 0;
  let enabledCount = 0;
  const recordSummaries: McpMediaRecordSummary[] = [];

  for (const record of mediaRecords) {
    const summary = summarizeMediaRecordForMcp(record);
    recordSummaries.push(summary);
    totalCandidates += summary.candidateCount;
    if (summary.hasSelection) {
      selectedRecords += 1;
    }
    enabledCount += summary.selectedCount;

    const bucket = byCategory[summary.category];
    bucket.records += 1;
    bucket.candidates += summary.candidateCount;
    if (summary.hasSelection) bucket.selectedRecords += 1;
    bucket.enabledCount += summary.selectedCount;

    if (
      summary.category === "character" ||
      summary.category === "scene" ||
      summary.category === "prop" ||
      summary.category === "style"
    ) {
      byCategory.setting.records += 1;
      byCategory.setting.candidates += summary.candidateCount;
      if (summary.hasSelection) byCategory.setting.selectedRecords += 1;
      byCategory.setting.enabledCount += summary.selectedCount;
    }
  }

  let referencesStatus: McpMediaReferencesStatus | undefined;
  if (includeReferences && refReadResult !== null) {
    const refItems = refReadResult.items.map(summarizeReferenceItemForMcp);
    const counts = { image: 0, video: 0, document: 0 };
    for (const item of refItems) {
      counts[item.kind] += 1;
    }
    referencesStatus = {
      ok: refReadResult.ok,
      exists: refReadResult.exists,
      corrupt: refReadResult.corrupt,
      ...(!refReadResult.ok ? { error: refReadResult.error } : {}),
      updatedAt: refReadResult.ok ? refReadResult.updatedAt : null,
      totalCount: refItems.length,
      counts,
      items: refItems
    };
  }

  let settingsStatus: McpMediaSettingsStatus | undefined;
  if (includeSettings && settingDocs !== null) {
    const primaryDocsByFolder = new Map<string, (typeof settingDocs)[number]>();
    for (const doc of settingDocs) {
      const folderKey = `${doc.category}:${doc.entityDir}`;
      const existing = primaryDocsByFolder.get(folderKey);
      if (!existing || (doc.fileName.startsWith("00_") && !existing.fileName.startsWith("00_"))) {
        primaryDocsByFolder.set(folderKey, doc);
      }
    }

    const entities: McpSettingEntityMediaSummary[] = [];
    const bySettingCategory: Record<TopLevelSettingKind, number> = {
      character: 0,
      scene: 0,
      prop: 0,
      style: 0
    };

    const primaryDocs = [...primaryDocsByFolder.values()].sort((left, right) =>
      compareDeterministic(left.relPath, right.relPath)
    );
    for (const doc of primaryDocs) {
      const parsed = parseSettingDocument(doc.content, doc.relPath);
      const categoryDir = SETTING_CATEGORY_DIRS[doc.category];
      const entityRelDir = `02_世界设定/${categoryDir}/${doc.entityDir}`;
      const localImages = await listEntityLocalImagesReadOnly(resolvedRoot, entityRelDir);

      for (const item of parsed.items) {
        const matchedSummaries = recordSummaries.filter((rec, idx) => {
          if (rec.category !== item.kind) return false;
          const rawRecord = mediaRecords[idx]!;
          const rawDir = rawRecord.identity.mediaDir?.replace(/\\/gu, "/").replace(/\/+$/u, "");
          if (rawDir && rawDir === entityRelDir) return true;
          if (item.id && rec.objectId === item.id) return true;
          if (rec.objectId === item.name || rec.objectId === doc.entityDir) return true;
          if (rec.displayName === item.name || rec.displayName === doc.entityDir) return true;
          return false;
        });

        const candidateCount = matchedSummaries.reduce((sum, rec) => sum + rec.candidateCount, 0);
        const downloadedCount = matchedSummaries.reduce((sum, rec) => sum + rec.downloadedCount, 0);
        const selectedCount = matchedSummaries.reduce((sum, rec) => sum + rec.selectedCount, 0);
        const hasSettingImage = selectedCount > 0 || downloadedCount > 0 || localImages.length > 0;
        bySettingCategory[item.kind] += 1;

        entities.push({
          id: item.id || null,
          category: item.kind,
          name: item.name,
          entityDir: doc.entityDir,
          relPath: doc.relPath,
          variantCount: item.children.length,
          mediaRecordCount: matchedSummaries.length,
          candidateCount,
          downloadedCount,
          selectedCount,
          localImageCount: localImages.length,
          localImages,
          hasSettingImage
        });
      }
    }

    const withSettingImageCount = entities.filter((entity) => entity.hasSettingImage).length;
    settingsStatus = {
      totalEntities: entities.length,
      withSettingImageCount,
      missingSettingImageCount: entities.length - withSettingImageCount,
      byCategory: bySettingCategory,
      entities
    };
  }

  return sanitizer.sanitizeUnknownDeep({
    ok: referencesStatus ? referencesStatus.ok : true,
    records: {
      totalRecords: recordSummaries.length,
      totalCandidates,
      selectedRecords,
      enabledCount,
      byCategory,
      items: recordSummaries
    },
    ...(referencesStatus !== undefined ? { references: referencesStatus } : {}),
    ...(settingsStatus !== undefined ? { settings: settingsStatus } : {})
  });
}

/**
 * 严格零写盘只读获取即梦画布绑定与参考图去重状态（供 MCP 工具 `get_dreamina_status` 与静态资源 `dreamina/status` 共享）。
 */
export async function buildMcpDreaminaStatus(projectRoot: string): Promise<McpDreaminaStatusResult> {
  const resolvedRoot = path.resolve(projectRoot);
  await assertExistingNonSymlinkDirectory(resolvedRoot, "Project root");
  const sanitizer = createMcpPathSanitizer(resolvedRoot);
  const readRes = await readDreaminaBindingsReadOnly(resolvedRoot);

  if (!readRes.ok) {
    return sanitizer.sanitizeUnknownDeep({
      ok: false,
      exists: true,
      corrupt: true,
      error: readRes.error,
      bindingsPath: DREAMINA_BINDINGS_REL_PATH,
      bound: false,
      canvas: null,
      referenceCount: 0,
      references: [],
      updatedAt: null
    });
  }

  const bindings = readRes.bindings;
  const references: McpDreaminaReferenceSummary[] = bindings
    ? Object.values(bindings.references)
        .map((entry) => ({
          sha256: entry.sha256,
          canvasId: entry.canvasId,
          resourceId: entry.resourceId,
          nodeId: entry.nodeId,
          mediaType: entry.mediaType,
          ...(entry.relativePath !== undefined ? { relativePath: entry.relativePath } : {}),
          uploadedAt: entry.uploadedAt
        }))
        .sort((left, right) => compareDeterministic(left.sha256, right.sha256))
    : [];

  const sanitizedCanvas: DreaminaCanvasBinding | null = bindings?.canvas
    ? {
        ...bindings.canvas,
        webUrl:
          bindings.canvas.webUrl !== null
            ? (sanitizeExternalUrlForMcp(bindings.canvas.webUrl).url ?? null)
            : null
      }
    : null;

  return sanitizer.sanitizeUnknownDeep({
    ok: true,
    exists: readRes.exists,
    corrupt: false,
    bindingsPath: DREAMINA_BINDINGS_REL_PATH,
    bound: Boolean(sanitizedCanvas),
    canvas: sanitizedCanvas,
    referenceCount: references.length,
    references,
    updatedAt: bindings?.updatedAt ?? null
  });
}

export function buildMcpTools(options: BuildMcpToolsOptions): McpToolDefinition[] {
  const tools: McpToolDefinition[] = [
    {
      name: "get_project_summary",
      description: "Return the lightweight read-only MCP project summary matching cranefilm://project/summary.",
      readOnly: true,
      handler: async () => {
        const context = await buildMcpContext({ projectRoot: options.projectRoot, pack: options.pack });
        return buildMcpProjectSummary(context);
      }
    },
    {
      name: "get_libtv_status",
      description: "Return read-only LibTV execution status from .libtv/state.json.",
      readOnly: true,
      handler: async () => buildMcpLibtvContext(options.projectRoot)
    },
    {
      name: "list_shots",
      description: "List project shots with optional filtering, pagination, and summary/full detail views.",
      readOnly: true,
      inputSchema: listShotsInputSchema,
      handler: async (input): Promise<McpListShotsResult> => {
        const parsed = z.object(listShotsInputSchema).parse(input ?? {});
        const context = await buildMcpContext({ projectRoot: options.projectRoot, pack: options.pack });

        const sceneFilter = parsed.sceneId?.toLowerCase();
        const groupFilter = parsed.groupId?.toLowerCase();
        const queryFilter = parsed.query?.toLowerCase();

        const filtered = context.shots.filter((shot) => {
          if (sceneFilter && shot.sceneId?.toLowerCase() !== sceneFilter) {
            return false;
          }
          if (groupFilter && shot.groupId.toLowerCase() !== groupFilter) {
            return false;
          }
          if (
            queryFilter &&
            !shot.id.toLowerCase().includes(queryFilter) &&
            !shot.title.toLowerCase().includes(queryFilter)
          ) {
            return false;
          }
          if (parsed.hasOverrides !== undefined && Boolean(shot.overrides) !== parsed.hasOverrides) {
            return false;
          }
          return true;
        });

        const total = filtered.length;
        const offset = parsed.offset ?? 0;
        const limit = parsed.limit ?? 50;
        const detail = parsed.detail ?? "summary";
        const page = filtered.slice(offset, offset + limit);
        const hasMore = offset + page.length < total;
        const items = detail === "full" ? page : page.map(toShotSummaryItem);

        return { total, offset, limit, hasMore, items };
      }
    },
    {
      name: "get_shot_context",
      description: "Return read-only context for one shot.",
      readOnly: true,
      inputSchema: {
        shotId: z.string().trim().min(1).describe("Shot id such as shot-001.")
      },
      handler: async (input) => {
        const parsed = z.object({ shotId: z.string().trim().min(1) }).parse(input ?? {});
        const shotId = parsed.shotId;
        const context = await buildMcpContext({ projectRoot: options.projectRoot, pack: options.pack });
        const shot = context.shots.find((candidate) => candidate.id === shotId);
        if (!shot) {
          throw new Error(`Unknown shotId: ${shotId}`);
        }
        return shot;
      }
    },
    {
      name: "run_project_verify",
      description: "Run project verification and return issues without repairing files.",
      readOnly: true,
      inputSchema: runProjectVerifyInputSchema,
      handler: async (input) => {
        const parsed = z.object(runProjectVerifyInputSchema).parse(input ?? {});
        const resolvedRoot = path.resolve(options.projectRoot);
        await assertExistingNonSymlinkDirectory(resolvedRoot, "Project root");
        const result = await verifyProject({
          projectRoot: resolvedRoot,
          ide: options.ide,
          pack: options.pack,
          ...(parsed.step !== undefined ? { step: parsed.step } : {}),
          ...(parsed.strict !== undefined ? { strict: parsed.strict } : {})
        });
        const sanitizer = createMcpPathSanitizer(options.projectRoot);
        const includeAdvice = parsed.includeAdvice === true;
        let explainOptions: ExplainIssueOptions | undefined;
        if (includeAdvice) {
          const { config } = await readProjectConfig(options.projectRoot);
          if (config?.platforms?.video) {
            explainOptions = {
              defaultVideoPlatform: config.platforms.video.default,
              ...(config.platforms.video.model ? { defaultVideoModel: config.platforms.video.model } : {})
            };
          }
        }
        const sanitizeIssue = (
          issue: VerificationIssue
        ): VerificationIssue & { group?: string; advice?: string[] } => {
          const base: VerificationIssue = {
            ...issue,
            ...(issue.path !== undefined ? { path: sanitizer.sanitizePath(issue.path) } : {}),
            message: sanitizer.sanitizeText(issue.message)
          };
          if (!includeAdvice) {
            return base;
          }
          const explanation = explainIssue(base, explainOptions);
          return {
            ...base,
            group: sanitizer.sanitizeText(explanation.group),
            advice: explanation.advice.map((line) => sanitizer.sanitizeText(line))
          };
        };
        return {
          ...result,
          issues: result.issues.map(sanitizeIssue),
          ...(result.warnings ? { warnings: result.warnings.map(sanitizeIssue) } : {}),
          ...(result.acceptedDeviations ? { acceptedDeviations: result.acceptedDeviations.map(sanitizeIssue) } : {})
        };
      }
    },
    {
      name: "list_open_annotations",
      description:
        "Read structured director revision annotations directly from .cranefilm/review-annotations.json without scanning the content tree.",
      readOnly: true,
      inputSchema: listOpenAnnotationsInputSchema,
      handler: async (input) => {
        const parsed = z.object(listOpenAnnotationsInputSchema).parse(input ?? {});
        const resolvedRoot = path.resolve(options.projectRoot);
        await assertExistingNonSymlinkDirectory(resolvedRoot, "Project root");
        const listed = await listReviewAnnotations(resolvedRoot, {
          includeResolved: parsed.includeResolved === true
        });
        if (!listed.ok) {
          throw new Error(listed.error.message);
        }
        const sanitizer = createMcpPathSanitizer(options.projectRoot);
        return sanitizer.sanitizeUnknownDeep({
          openCount: listed.openCount,
          resolvedCount: listed.resolvedCount,
          totalCount: listed.totalCount,
          hasLegacyNotes: listed.hasLegacyNotes,
          updatedAt: listed.updatedAt,
          annotationsRelPath: listed.annotationsRelPath,
          markdownRelPath: listed.markdownRelPath,
          annotations: listed.annotations
        });
      }
    },
    {
      name: "analyze_impact",
      description:
        "Trace downstream affected files and shots for a keyword or a LibTV image node id (read-only, zero disk writes).",
      readOnly: true,
      inputSchema: analyzeImpactInputSchema,
      handler: async (input) => {
        const parsed = z.object(analyzeImpactInputSchema).parse(input ?? {});
        if (!parsed.keyword && !parsed.imageNode) {
          throw new Error("请至少提供 keyword 或 imageNode 之一。");
        }
        if (parsed.keyword && parsed.imageNode) {
          throw new Error("keyword 与 imageNode 不能同时传入，请二选一。");
        }
        const resolvedRoot = path.resolve(options.projectRoot);
        await assertExistingNonSymlinkDirectory(resolvedRoot, "Project root");
        const sanitizer = createMcpPathSanitizer(resolvedRoot);
        const result = parsed.imageNode
          ? await analyzeImageNodeImpact(resolvedRoot, parsed.imageNode)
          : await analyzeImpact(resolvedRoot, parsed.keyword!);
        return sanitizer.sanitizeUnknownDeep(result);
      }
    },
    {
      name: "check_project_freshness",
      description:
        "Check upstream-to-downstream document freshness across Step 1/2/3 and Obsidian projection without reading project.config.yaml or scanning the content tree (read-only).",
      readOnly: true,
      inputSchema: checkProjectFreshnessInputSchema,
      handler: async (input) => {
        const parsed = z.object(checkProjectFreshnessInputSchema).parse(input ?? {});
        const resolvedRoot = path.resolve(options.projectRoot);
        await assertExistingNonSymlinkDirectory(resolvedRoot, "Project root");
        const sanitizer = createMcpPathSanitizer(resolvedRoot);
        const report = await checkProjectFreshness(
          resolvedRoot,
          parsed.thresholdSeconds !== undefined ? { thresholdSeconds: parsed.thresholdSeconds } : undefined
        );
        return sanitizer.sanitizeUnknownDeep(report);
      }
    },
    {
      name: "lint_project_prompts",
      description:
        "Run read-only prompt linter checks across Step 3/4/5 with rule suggestions; falls back safely when project.config.yaml is damaged.",
      readOnly: true,
      inputSchema: lintProjectPromptsInputSchema,
      handler: async (input): Promise<McpLintProjectPromptsResult> => {
        const parsed = z.object(lintProjectPromptsInputSchema).parse(input ?? {});
        const resolvedRoot = path.resolve(options.projectRoot);
        await assertExistingNonSymlinkDirectory(resolvedRoot, "Project root");
        const sanitizer = createMcpPathSanitizer(resolvedRoot);

        let config: ProjectConfig | null = null;
        let configValid = false;
        try {
          const readCfg = await readProjectConfig(resolvedRoot);
          config = readCfg.config;
          configValid = readCfg.config !== null && readCfg.issues.length === 0;
        } catch {
          config = null;
          configValid = false;
        }

        const lintEnabled = config?.lint?.enabled !== false;
        const lintRes = await lintProjectPrompts({
          projectRoot: resolvedRoot,
          config,
          ...(parsed.step !== undefined ? { step: parsed.step } : {})
        });

        const byRule: Record<string, number> = {};
        const mapFinding = (finding: VerificationIssue, severity: "error" | "warning"): McpPromptLintFinding => {
          byRule[finding.code] = (byRule[finding.code] ?? 0) + 1;
          const suggestion =
            finding.code in PROMPT_LINT_SUGGESTIONS
              ? PROMPT_LINT_SUGGESTIONS[finding.code as PromptLintRuleId]
              : undefined;
          return {
            code: finding.code,
            severity,
            message: finding.message,
            ...(finding.path !== undefined ? { path: finding.path } : {}),
            ...(suggestion !== undefined ? { suggestion } : {})
          };
        };

        const issues = lintRes.issues.map((item) => mapFinding(item, "error"));
        const warnings = lintRes.warnings.map((item) => mapFinding(item, "warning"));

        return sanitizer.sanitizeUnknownDeep({
          ok: issues.length === 0,
          ...(parsed.step !== undefined ? { step: parsed.step } : {}),
          lintEnabled,
          configValid,
          issueCount: issues.length,
          warningCount: warnings.length,
          totalCount: issues.length + warnings.length,
          byRule,
          issues,
          warnings
        });
      }
    },
    {
      name: "get_review_queue_status",
      description:
        "Read external review queue batches and unpushed formal file changes with optional checks and diff detail (strictly zero disk writes).",
      readOnly: true,
      inputSchema: getReviewQueueStatusInputSchema,
      handler: async (input) => {
        const parsed = z.object(getReviewQueueStatusInputSchema).parse(input ?? {});
        return buildMcpReviewQueueStatus(options.projectRoot, {
          includeChecks: parsed.includeChecks === true,
          includeDiffs: parsed.includeDiffs === true,
          ...(parsed.resolvedLimit !== undefined ? { resolvedLimit: parsed.resolvedLimit } : {}),
          ...(parsed.resolvedOffset !== undefined ? { resolvedOffset: parsed.resolvedOffset } : {})
        });
      }
    },
    {
      name: "list_media_status",
      description:
        "Summarize shot keyframes, shot videos, setting images, transition frames, shared reference library (.cranefilm/references.json), and Step 2 entity setting image status (strictly zero disk writes, URL-sanitized).",
      readOnly: true,
      inputSchema: listMediaStatusInputSchema,
      handler: async (input) => {
        const parsed = z.object(listMediaStatusInputSchema).parse(input ?? {});
        return buildMcpMediaStatus(options.projectRoot, {
          includeReferences: parsed.includeReferences !== false,
          includeSettings: parsed.includeSettings !== false
        });
      }
    },
    {
      name: "get_dreamina_status",
      description:
        "Read project-level Dreamina canvas binding and uploaded reference fingerprint registry from .cranefilm/dreamina-bindings.json (strictly zero disk writes, offline, no secrets).",
      readOnly: true,
      handler: async () => buildMcpDreaminaStatus(options.projectRoot)
    },
    {
      name: "review_push",
      description:
        "Push formal file edits against .cranefilm/review-baseline/ into .cranefilm/review-queue/ with verify, prompt-linter, and freshness checks for Desktop review; optionally mark matching open revision annotations resolved via resolves.",
      readOnly: false,
      inputSchema: reviewPushInputSchema,
      handler: async (input) => {
        const parsed = z.object(reviewPushInputSchema).parse(input ?? {});
        const result = await pushReviewBatch({
          projectRoot: options.projectRoot,
          pack: options.pack,
          ide: options.ide,
          title: parsed.title,
          summary: parsed.summary,
          ...(parsed.groupNote ? { groupNote: parsed.groupNote } : {}),
          ...(parsed.resolves && parsed.resolves.length > 0 ? { resolves: parsed.resolves } : {})
        });
        const sanitizer = createMcpPathSanitizer(options.projectRoot);
        return sanitizer.sanitizeUnknownDeep(result);
      }
    }
  ];

  return tools.sort((a, b) => a.name.localeCompare(b.name));
}
