// 生成任务执行体：
// - 强绑定 idempotencyKey 先落盘后发单；
// - 媒体与批次记录全量走 atomicWriteFile（含 PNG/MP4 容器头校验 + fsync + rename）与 POSIX 相对路径；
// - 细化失败三态（remote-unknown / remote-failed / local-save-failed），远端出图即刻持久 cdnUrl，
//   local-save-failed 走轻量重新保存（0 次 platform.submit）。
import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { assembleContentTree } from "cranefilm/lib/content-assemble";
import {
  buildContentTree,
  sceneDirectoryName,
  shotDirectoryName,
  shotGroupDirectoryName,
} from "cranefilm/lib/content-tree";
import {
  allocateMediaTarget,
  assetLibraryDraftsDirectory,
  canonicalMediaObjectId,
  deriveProcessMediaDirectory,
  describeMediaFile,
  isSafeMediaSegment,
  mediaBatchRecordPath,
  mediaOutputDirectory,
  mediaRecordPath,
  parseMediaBatchRecord,
  readMediaRecord,
  renderMediaBatchRecord,
  reserveMediaBatch,
  resolveSafeProjectRelativePath,
  videoPurpose,
  writeMediaRecord,
  type MediaCategory,
  type MediaIdentity,
  type MediaRecord,
} from "cranefilm/lib/media-records";
import { resolveSettingEntityDir } from "cranefilm/lib/setting-models";

import {
  DEFAULT_IMAGE_MODEL_KEY,
  DEFAULT_VIDEO_MODEL_KEY,
  buildNormalizedParams,
  findModelByKey,
  getDefaultVideoMode,
  getImageModeType,
  resolveLegacyVideoModelKey,
} from "cranefilm/lib/libtv/model-catalog";
import { atomicWriteFile, type AtomicWriteMediaKind } from "../project/atomic-write.js";
import { syncBaselineAfterDesktopWrite } from "../project/external-review-service.js";
import { filterAssembledTouchedPaths } from "../project/keyframe-source-sync.js";
import { withProjectWriteLock } from "../project/project-write-lock.js";
import { registerExistingDraftInLibrary } from "../references/library.js";
import { TaskCancelledError, type StageUpdateHandler } from "./health-check.js";
import {
  GenerationPlatformHttpError,
  normalizeLibTvModeType,
  sanitizeExtraParams,
  type GenerationJobSnapshot,
  type GenerationPlatform,
  type GenerationPlatformArtifact,
  type GenerationScenario,
} from "./platform-types.js";
import type { MockGenerationScenario } from "./mock-platform.js";
import type { StageStatus, TaskResult, TaskStage } from "./types.js";
import type { GenerationCheckpoint, PlatformReceipt } from "./batch-authorization.js";

export const GENERATION_STAGE_NAMES = ["authorize", "submit-platform", "await-platform", "download", "archive"] as const;

export function initialGenerationStages(): TaskStage[] {
  return GENERATION_STAGE_NAMES.map((name) => ({ name, status: "pending" as StageStatus }));
}

export class TaskAbandonedError extends Error {
  readonly platformTaskId: string;

  constructor(platformTaskId: string) {
    super(`任务在提交平台后被取消跟踪（平台任务 ${platformTaskId} 继续在平台侧运行，本端不再轮询与下载）。`);
    this.name = "TaskAbandonedError";
    this.platformTaskId = platformTaskId;
  }
}

export class GenerationRateLimitError extends Error {
  readonly retryAfterMs: number;
  readonly httpStatus: number;
  readonly platformCode?: number;

  constructor(options: { message: string; retryAfterMs?: number; httpStatus: number; platformCode?: number }) {
    super(options.message);
    this.name = "GenerationRateLimitError";
    this.retryAfterMs = options.retryAfterMs ?? 50;
    this.httpStatus = options.httpStatus;
    this.platformCode = options.platformCode;
  }
}

export class GenerationAuthExpiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GenerationAuthExpiredError";
  }
}

export class GenerationSubmissionUncertainError extends Error {
  readonly idempotencyKey?: string;

  constructor(message: string, idempotencyKey?: string) {
    super(message);
    this.name = "GenerationSubmissionUncertainError";
    this.idempotencyKey = idempotencyKey;
  }
}

export const GENERATION_CATEGORY_KEYS = ["character", "scene", "prop", "style", "keyframe", "video"] as const satisfies readonly MediaCategory[];

const SCENARIOS = [
  "success",
  "payment-failed",
  "slow",
  "rate-limit-429",
  "rate-limit-1303",
  "service-unavailable-503",
  "auth-401",
  "submission-uncertain",
  "local-save-failed",
  "remote-unknown",
  "network-drop",
] as const;

export const generationInputSchema = z
  .object({
    authorized: z.boolean().optional(),
    authorizedBy: z.string().min(1, "authorizedBy 不能为空"),
    category: z.enum(GENERATION_CATEGORY_KEYS),
    objectId: z.string().min(1, "objectId 不能为空"),
    purpose: z.string().min(1, "purpose 不能为空"),
    prompt: z.string().min(1, "prompt 不能为空"),
    scenario: z.enum(SCENARIOS).default("success"),
    aspect: z.string().min(1).optional(),
    duration: z.string().min(1).optional(),
    resolution: z.string().min(1).optional(),
    quality: z.string().min(1).optional(),
    modeType: z.string().min(1).optional(),
    model: z.string().min(1).max(120).optional(),
    references: z.array(z.any()).optional(),
    extraParams: z
      .record(z.string(), z.unknown())
      .transform((rec) => sanitizeExtraParams(rec))
      .optional(),
    authorizationSnapshot: z.unknown().optional(),
  })
  .strict();

export function normalizeCatalogModelSettings(input: {
  category: MediaCategory;
  model?: string;
  modeType?: string;
  refCount: number;
  count?: number;
  aspect?: string;
  resolution?: string;
  quality?: string;
  duration?: string;
  extraParams?: Record<string, unknown>;
  includeExplicitWhenUnknown?: boolean;
}): { modeType: string; settings: Record<string, unknown>; durationSeconds?: number } {
  const cleanExtra = sanitizeExtraParams(input.extraParams);
  const resolvedKey = input.model
    ? (input.category === "video" ? resolveLegacyVideoModelKey(input.model) : input.model)
    : undefined;
  const catalogModel = resolvedKey ? findModelByKey(resolvedKey) : undefined;
  const rawMode = normalizeLibTvModeType(input.modeType);
  const effectiveMode = rawMode ?? (
    input.category === "video"
      ? (catalogModel?.modality === "video"
          ? (input.refCount > 0 ? getDefaultVideoMode(catalogModel, "image2video") : getDefaultVideoMode(catalogModel, "text2video"))
          : (input.refCount > 0 ? "image2video" : "text2video"))
      : getImageModeType(catalogModel?.modality === "image" ? catalogModel : undefined, input.refCount)
  );
  if (!catalogModel && !input.includeExplicitWhenUnknown) {
    return { modeType: effectiveMode, settings: cleanExtra };
  }
  const rawSettings: Record<string, unknown> = {
    ...cleanExtra,
    ...(input.count !== undefined ? { count: input.count } : {}),
  };
  if (input.aspect) {
    rawSettings.ratio = input.aspect;
    rawSettings.ratio_t2v = input.aspect;
    rawSettings.aspectRatio = input.aspect;
    if (input.aspect === "auto" || input.aspect === "adaptive") rawSettings.ratio_auto = "adaptive";
  }
  if (input.resolution) {
    rawSettings.resolution = input.resolution;
    rawSettings.resolution_txt = input.resolution;
  }
  if (input.quality) {
    rawSettings.quality = input.quality;
    rawSettings.quality_4k = input.quality;
    rawSettings.quality_high = input.quality;
  }
  let durationSeconds: number | undefined;
  if (input.duration) {
    const trimmed = input.duration.trim().toLowerCase();
    if (trimmed === "auto" || trimmed === "0" || trimmed === "0s") {
      rawSettings.duration_auto = 0;
    } else {
      const parsed = Number.parseFloat(input.duration);
      if (Number.isFinite(parsed) && parsed > 0) {
        durationSeconds = Math.ceil(parsed);
        rawSettings.duration = durationSeconds;
        rawSettings.duration_10 = durationSeconds;
      }
    }
  }
  const settings = catalogModel ? buildNormalizedParams(catalogModel, effectiveMode, rawSettings) : rawSettings;
  return { modeType: effectiveMode, settings, ...(durationSeconds === undefined ? {} : { durationSeconds }) };
}

export type GenerationInput = z.infer<typeof generationInputSchema>;

export interface GenerationRequest {
  authorized: true;
  authorizedBy: string;
  category: MediaCategory;
  objectId: string;
  purpose: string;
  prompt: string;
  scenario: MockGenerationScenario;
  aspect?: string;
  duration?: string;
  resolution?: string;
  quality?: string;
  modeType?: string;
  model?: string;
  count?: number;
  references?: Array<{ path: string; version: string; sha256: string }>;
  extraParams?: Record<string, unknown>;
  idempotencyKey?: string;
  estimatedCredits?: number;
  targetOutputDir?: string;
  authorizationSnapshot?: unknown;
}

export function parseGenerationInput(body: unknown): { ok: true; value: GenerationRequest } | { ok: false; code: string; message: string } {
  const parsed = generationInputSchema.safeParse(body);
  if (!parsed.success) {
    return { ok: false, code: "invalid-input", message: `入参不符合要求：${parsed.error.issues.map((issue) => issue.message).join("；")}` };
  }
  const input = parsed.data;
  if (input.authorized !== true) {
    return {
      ok: false,
      code: "generate-unauthorized",
      message: "生成必须先经授权：请在界面上完成授权卡动作后，携带 authorized:true 与授权人标识重新发起。",
    };
  }
  if (input.category === "video" && input.purpose !== videoPurpose) {
    return { ok: false, code: "invalid-input", message: `视频类素材的用途固定为「${videoPurpose}」；其余用途请选择图片类类别。` };
  }
  if (isSafeMediaSegment(input.objectId) === false || isSafeMediaSegment(input.purpose) === false) {
    return {
      ok: false,
      code: "invalid-input",
      message: "objectId 与 purpose 必须是安全路径段（不含路径分隔符与特殊字符，长度 1-60）。",
    };
  }
  const normalizedMode = input.modeType === "first_last" ? "frames2video" : input.modeType;
  return {
    ok: true,
    value: {
      authorized: true,
      authorizedBy: input.authorizedBy,
      category: input.category,
      objectId: input.objectId,
      purpose: input.purpose,
      prompt: input.prompt,
      scenario: input.scenario,
      ...(input.aspect === undefined ? {} : { aspect: input.aspect }),
      ...(input.duration === undefined ? {} : { duration: input.duration }),
      ...(input.resolution === undefined ? {} : { resolution: input.resolution }),
      ...(input.quality === undefined ? {} : { quality: input.quality }),
      ...(normalizedMode === undefined ? {} : { modeType: normalizedMode }),
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.references === undefined ? {} : { references: input.references as Array<{ path: string; version: string; sha256: string }> }),
      ...(input.extraParams === undefined
        ? {}
        : {
            extraParams: normalizeCatalogModelSettings({
              category: input.category,
              ...(input.model === undefined ? {} : { model: input.model }),
              ...(normalizedMode === undefined ? {} : { modeType: normalizedMode }),
              refCount: Array.isArray(input.references) ? input.references.length : 0,
              ...(input.aspect === undefined ? {} : { aspect: input.aspect }),
              ...(input.resolution === undefined ? {} : { resolution: input.resolution }),
              ...(input.quality === undefined ? {} : { quality: input.quality }),
              ...(input.duration === undefined ? {} : { duration: input.duration }),
              extraParams: input.extraParams,
            }).settings,
          }),
      ...(input.authorizationSnapshot === undefined ? {} : { authorizationSnapshot: input.authorizationSnapshot }),
    },
  };
}

export { GenerationPlatformHttpError, type GenerationPlatform, type GenerationJobSnapshot, type GenerationPlatformArtifact, type GenerationScenario } from "./platform-types.js";

export interface GenerationRunContext {
  projectRoot: string;
  taskId: string;
  request: GenerationRequest;
  signal: AbortSignal;
  platform: GenerationPlatform;
  onStageUpdate: StageUpdateHandler;
  pollIntervalMs?: number;
  /** 单任务轮询最长等待时间（毫秒，默认 30 分钟）；超时安全收敛为 remote-unknown 并保留远端任务号。 */
  maxPollDurationMs?: number;
  resume?: GenerationCheckpoint;
  onPlatformReceipt?: (receipt: PlatformReceipt) => Promise<void>;
  onRemoteReady?: (info: { receipt: PlatformReceipt; cdnUrl?: string; actualCredits?: number }) => Promise<void>;
  onCheckpoint?: (checkpoint: { receipt: PlatformReceipt; mediaVersion?: number; summary?: unknown }) => Promise<void>;
}

export interface GenerationSummary {
  platform: string;
  platformTaskId: string;
  scenario: MockGenerationScenario;
  identity: { category: MediaCategory; objectId: string; purpose: string };
  authorizedBy: string;
  version: number;
  candidate: number;
  fileName: string;
  relativePath: string;
  bytes: number;
  sha256: string;
  cdnUrl?: string;
  actualCredits?: number;
  reviewStatus: "unreviewed";
  humanState: "waiting";
  mediaRecordPath: string;
  batchRecordPath: string;
}

function failure(
  code: string,
  message: string,
  extra?: { failureClass?: "remote-unknown" | "remote-failed" | "local-save-failed"; cdnUrl?: string; idempotencyKey?: string },
): TaskResult<GenerationSummary> {
  return { ok: false, error: { code, message, ...(extra ?? {}) } };
}

async function enterStage(
  stages: TaskStage[],
  index: number,
  hint: string,
  onStageUpdate: StageUpdateHandler,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) {
    throw new TaskCancelledError();
  }
  stages[index] = { name: stages[index]!.name, status: "running" as StageStatus };
  await onStageUpdate(stages, hint);
}

function completeStage(stages: TaskStage[], index: number): void {
  stages[index] = { name: stages[index]!.name, status: "done" as StageStatus };
}

function failStage(stages: TaskStage[], index: number): void {
  stages[index] = { name: stages[index]!.name, status: "failed" as StageStatus };
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}

function requestIdentity(request: GenerationRequest): MediaIdentity {
  return { category: request.category, objectId: request.objectId, purpose: request.purpose };
}

async function resolveMediaIdentity(projectRoot: string, request: GenerationRequest): Promise<MediaIdentity> {
  const base = requestIdentity(request);
  if (isFreeformDraftRequest(request)) {
    return base;
  }
  let mediaDir: string | undefined;
  if (
    request.category === "character"
    || request.category === "scene"
    || request.category === "prop"
    || request.category === "style"
  ) {
    const resolved = await resolveSettingEntityDir(projectRoot, request.objectId).catch(() => null);
    if (resolved !== null) {
      mediaDir = resolved.relDir;
    }
  } else if (request.category === "keyframe" || request.category === "video") {
    const tree = await buildContentTree(projectRoot).catch(() => null);
    const canonicalId = canonicalMediaObjectId(request.objectId);
    const shot = tree?.shots.find(
      (item) => item.shotId === request.objectId || canonicalMediaObjectId(item.shotId) === canonicalId,
    );
    if (shot !== undefined) {
      const sceneDirectory = shot.sceneDirectoryName ?? sceneDirectoryName(shot.sceneId);
      const groupDirectory = shot.groupDirectoryName ?? shotGroupDirectoryName(shot.groupId);
      const shotDirectory = shot.directoryName ?? shotDirectoryName(shot.shotId);
      mediaDir = deriveProcessMediaDirectory({
        category: request.category,
        sceneDirectory,
        groupDirectory,
        shotDirectory,
      });
    }
  } else if (request.category === "transition") {
    mediaDir = deriveProcessMediaDirectory({ category: "transition" });
  }
  return mediaDir ? { ...base, mediaDir } : base;
}

function detectWrittenMediaKind(extension: string, category: MediaCategory): AtomicWriteMediaKind {
  const ext = extension.trim().toLowerCase();
  if (ext === ".mp4" || category === "video") return "mp4";
  if (ext === ".jpg" || ext === ".jpeg") return "jpeg";
  if (ext === ".webp") return "webp";
  if (ext === ".gif") return "gif";
  return "png";
}

/** 校验生成输出相对目录：禁止绝对路径、盘符、空段/`.`/`..`、以 `.` 开头的隐藏/系统目录（如 `.cranefilm`/`.git`）、冒号及尾部点/空格。 */
export function isSafeTargetOutputDir(rawPath: string): boolean {
  if (typeof rawPath !== "string") return false;
  if (rawPath !== rawPath.trim()) return false;
  const trimmed = rawPath.trim();
  if (
    trimmed.length === 0
    || trimmed.length > 400
    || /[\u0000-\u001f\u007f]/u.test(trimmed)
    || path.isAbsolute(rawPath)
    || trimmed.startsWith("/")
    || trimmed.startsWith("\\")
    || /^[a-zA-Z]:/u.test(trimmed)
  ) {
    return false;
  }
  const relPosix = trimmed.replaceAll("\\", "/").replace(/\/+$/u, "");
  if (relPosix.length === 0) return false;
  const segments = relPosix.split("/");
  for (const segment of segments) {
    if (
      segment.length === 0
      || segment === "."
      || segment === ".."
      || segment.startsWith(".")
      || segment.includes(":")
      || /[ .]$/u.test(segment)
    ) {
      return false;
    }
  }
  return true;
}

function isFreeformDraftRequest(request: GenerationRequest): boolean {
  if (typeof request.targetOutputDir !== "string" || request.targetOutputDir.trim().length === 0) {
    return false;
  }
  const norm = request.targetOutputDir.replaceAll("\\", "/").replace(/\/+$/u, "");
  return norm === assetLibraryDraftsDirectory.replaceAll("\\", "/");
}

function resolveRequestedCount(request: GenerationRequest): number {
  if (typeof request.count === "number" && Number.isFinite(request.count) && request.count >= 1) {
    return Math.min(16, Math.floor(request.count));
  }
  const extraCount = request.extraParams?.count;
  if (typeof extraCount === "number" && Number.isFinite(extraCount) && extraCount >= 1) {
    return Math.min(16, Math.floor(extraCount));
  }
  return 1;
}

function resolveEffectiveModelForPlatform(platformId: string, request: GenerationRequest): string {
  const explicit = request.model?.trim();
  if (explicit) return explicit;
  if (platformId === "dreamina") {
    return request.category === "video" ? "seedance_2.5" : "seedream_5.5";
  }
  return request.category === "video" ? DEFAULT_VIDEO_MODEL_KEY : DEFAULT_IMAGE_MODEL_KEY;
}

type PlatformWithDownloadAll = GenerationPlatform & {
  downloadAll?: (platformTaskId: string, signal?: AbortSignal) => Promise<GenerationPlatformArtifact[]>;
};

async function saveAndArchiveArtifacts(input: {
  projectRoot: string;
  taskId: string;
  identity: MediaIdentity;
  request: GenerationRequest;
  platformId: string;
  platformTaskId: string;
  cdnUrl?: string;
  actualCredits?: number;
  batchVersion: number;
  artifacts: readonly GenerationPlatformArtifact[];
  batch?: ReturnType<typeof parseMediaBatchRecord> extends infer R ? NonNullable<R> : never;
  existingCandidate?: number;
  existingFileName?: string;
}): Promise<GenerationSummary> {
  const { projectRoot, taskId, identity, request, platformId, platformTaskId, cdnUrl, actualCredits, artifacts, batch } = input;
  if (artifacts.length === 0) {
    throw new Error("平台未返回可下载的产物文件。");
  }
  const isFreeform = isFreeformDraftRequest(request);

  if (isFreeform) {
    const draftsRelDir = assetLibraryDraftsDirectory.replaceAll("\\", "/");
    const safeDir = resolveSafeProjectRelativePath(projectRoot, draftsRelDir);
    if (safeDir === null) {
      throw new Error(`自由创作目录不合法：${draftsRelDir}`);
    }
    await mkdir(safeDir, { recursive: true });
    let primarySummary: GenerationSummary | undefined;
    for (let idx = 0; idx < artifacts.length; idx += 1) {
      const artifact = artifacts[idx]!;
      const mediaKind = detectWrittenMediaKind(artifact.extension, request.category);
      const contentBuffer = Buffer.isBuffer(artifact.content) ? artifact.content : Buffer.from(artifact.content, "utf8");
      const cleanStem = `${request.objectId}_${request.purpose}_${taskId.slice(0, 8)}`.replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/gu, "_");
      const targetFileName =
        idx === 0 && artifacts.length === 1 && input.existingFileName
          ? input.existingFileName
          : `${cleanStem}_${idx + 1}_${randomUUID().slice(0, 6)}${artifact.extension}`;
      const targetFilePath = path.join(safeDir, targetFileName);
      const targetRelativePath = `${draftsRelDir}/${targetFileName}`;

      await atomicWriteFile(targetFilePath, contentBuffer, { mediaKind, allowedRoot: projectRoot });
      const described = await describeMediaFile(targetFilePath);
      if (described === undefined || described.bytes <= 0) {
        throw new Error(`自由草稿落盘后校验为空或损坏：${targetRelativePath}`);
      }

      // 自由创作产物仅登记入 .cranefilm/references.json，绝不写入正式 素材记录/ 避免污染 Step 2/4 门禁。
      await registerExistingDraftInLibrary(projectRoot, {
        relativePath: targetRelativePath,
        fileName: targetFileName,
        sourceNote: `自由创作台：${request.objectId}`,
      });

      if (!primarySummary) {
        primarySummary = {
          platform: platformId,
          platformTaskId,
          scenario: request.scenario,
          identity: { category: request.category, objectId: request.objectId, purpose: request.purpose },
          authorizedBy: request.authorizedBy,
          version: 0,
          candidate: idx + 1,
          fileName: targetFileName,
          relativePath: targetRelativePath,
          bytes: described.bytes,
          sha256: described.sha256,
          ...(cdnUrl === undefined ? {} : { cdnUrl }),
          ...(actualCredits === undefined ? {} : { actualCredits }),
          reviewStatus: "unreviewed",
          humanState: "waiting",
          mediaRecordPath: ".cranefilm/references.json",
          batchRecordPath: "",
        };
      }
    }
    return primarySummary!;
  }

  interface ArchivedItem {
    targetFilePath: string;
    targetRelativePath: string;
    targetFileName: string;
    targetCandidate: number;
    bytes: number;
    sha256: string;
  }

  const archivedItems: ArchivedItem[] = [];
  for (let idx = 0; idx < artifacts.length; idx += 1) {
    const artifact = artifacts[idx]!;
    const mediaKind = detectWrittenMediaKind(artifact.extension, request.category);
    const contentBuffer = Buffer.isBuffer(artifact.content) ? artifact.content : Buffer.from(artifact.content, "utf8");

    let targetFilePath: string;
    let targetRelativePath: string;
    let targetFileName: string;
    let targetCandidate: number;

    if (typeof request.targetOutputDir === "string" && request.targetOutputDir.trim().length > 0) {
      if (!isSafeTargetOutputDir(request.targetOutputDir)) {
        throw new Error(`输出目录不合法：${request.targetOutputDir}`);
      }
      const safeDir = resolveSafeProjectRelativePath(projectRoot, request.targetOutputDir);
      if (safeDir === null) {
        throw new Error(`输出目录不合法：${request.targetOutputDir}`);
      }
      await mkdir(safeDir, { recursive: true });
      targetCandidate = idx === 0 && artifacts.length === 1 && input.existingCandidate !== undefined ? input.existingCandidate : idx + 1;
      const cleanStem = `${request.objectId}_${request.purpose}_${taskId.slice(0, 8)}`.replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/gu, "_");
      targetFileName =
        idx === 0 && artifacts.length === 1 && input.existingFileName !== undefined
          ? input.existingFileName
          : `${cleanStem}_${idx + 1}_${randomUUID().slice(0, 6)}${artifact.extension}`;
      targetFilePath = path.join(safeDir, targetFileName);
      targetRelativePath = `${request.targetOutputDir.replaceAll("\\", "/").replace(/\/+$/u, "")}/${targetFileName}`;
    } else if (idx === 0 && artifacts.length === 1 && input.existingCandidate !== undefined && input.existingFileName !== undefined) {
      const outDir = mediaOutputDirectory(identity);
      const safeOutDir = resolveSafeProjectRelativePath(projectRoot, outDir);
      if (safeOutDir === null) throw new Error(`输出目录不合法：${outDir}`);
      await mkdir(safeOutDir, { recursive: true });
      targetCandidate = input.existingCandidate;
      targetFileName = input.existingFileName;
      targetFilePath = path.join(safeOutDir, targetFileName);
      targetRelativePath = `${outDir}/${targetFileName}`.replaceAll("\\", "/");
    } else {
      const canonicalRoot = await realpath(projectRoot).catch(() => path.resolve(projectRoot));
      const allocated = await allocateMediaTarget(canonicalRoot, identity, input.batchVersion, artifact.extension);
      targetRelativePath = allocated.relativePath.replaceAll("\\", "/");
      const safeTargetPath = resolveSafeProjectRelativePath(projectRoot, targetRelativePath);
      if (safeTargetPath === null) {
        throw new Error(`输出文件路径不合法：${targetRelativePath}`);
      }
      targetFilePath = safeTargetPath;
      targetFileName = allocated.fileName;
      targetCandidate = allocated.candidate;
    }

    await atomicWriteFile(targetFilePath, contentBuffer, {
      mediaKind,
      allowedRoot: projectRoot,
    });

    const described = await describeMediaFile(targetFilePath);
    if (described === undefined || described.bytes <= 0) {
      throw new Error(`文件落盘后校验为空或损坏：${targetRelativePath}`);
    }

    archivedItems.push({
      targetFilePath,
      targetRelativePath,
      targetFileName,
      targetCandidate,
      bytes: described.bytes,
      sha256: described.sha256,
    });
  }

  const effectiveBatch = batch!;
  const batchFilePath = path.join(projectRoot, mediaBatchRecordPath(identity, effectiveBatch.version));
  const replacedCandidateNums = new Set(archivedItems.map((item) => item.targetCandidate));
  const nextBatchCandidates = [
    ...effectiveBatch.candidates.filter((c) => !replacedCandidateNums.has(c.candidate)),
    ...archivedItems.map((item) => ({ candidate: item.targetCandidate, fileName: item.targetFileName, complete: true })),
  ];
  await atomicWriteFile(
    batchFilePath,
    renderMediaBatchRecord({
      ...effectiveBatch,
      actualCount: nextBatchCandidates.length,
      candidates: nextBatchCandidates,
    }),
    { encoding: "utf8", allowedRoot: projectRoot },
  );

  const now = new Date().toISOString();
  await withProjectWriteLock(projectRoot, async () => {
    const canonicalRoot = await realpath(projectRoot).catch(() => path.resolve(projectRoot));
    const existing: MediaRecord | undefined = await readMediaRecord(canonicalRoot, identity);
    const effectiveIdentity: MediaIdentity =
      identity.mediaDir !== undefined
        ? identity
        : existing?.identity.mediaDir !== undefined
          ? { ...identity, mediaDir: existing.identity.mediaDir }
          : identity;
    const baseCandidates = (existing?.candidates ?? [])
      .filter((c) => !(c.version === effectiveBatch.version && replacedCandidateNums.has(c.candidate)))
      .map((candidate) => (candidate.selected ? { ...candidate, selected: false } : candidate));
    for (let idx = 0; idx < archivedItems.length; idx += 1) {
      const item = archivedItems[idx]!;
      const normRel = item.targetRelativePath.replaceAll("\\", "/");
      const slashIdx = normRel.lastIndexOf("/");
      const candidateMediaDir = slashIdx > 0 ? normRel.slice(0, slashIdx) : effectiveIdentity.mediaDir;
      baseCandidates.push({
        version: effectiveBatch.version,
        candidate: item.targetCandidate,
        fileName: item.targetFileName,
        relativePath: normRel,
        ...(candidateMediaDir ? { mediaDir: candidateMediaDir } : {}),
        platformStatus: "completed",
        downloadStatus: "downloaded",
        reviewStatus: "unreviewed",
        selected: idx === 0,
        taskId,
        bytes: item.bytes,
        sha256: item.sha256,
      });
    }
    await writeMediaRecord(canonicalRoot, {
      identity: effectiveIdentity,
      displayName: existing?.displayName ?? `${request.objectId}·${request.purpose}`,
      source: existing?.source ?? "generated",
      currentSelection: archivedItems[0]!.targetFileName,
      candidates: baseCandidates,
      ...(existing?.notes === undefined ? {} : { notes: existing.notes }),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });
    try {
      const assembled = await assembleContentTree(projectRoot, { skipBackup: true });
      const filtered = filterAssembledTouchedPaths({
        modifiedSourceRelPaths: [mediaRecordPath(effectiveIdentity)],
        deletedDerivedRelPaths: [],
        assembleResult: assembled,
      });
      for (const failure of filtered.writeFailures) {
        console.warn(`[tasks/generation] summary write failure (${failure.relPath}): ${failure.message}`);
      }
      if (filtered.touchedRelPaths.length > 0) {
        await syncBaselineAfterDesktopWrite(projectRoot, filtered.touchedRelPaths);
      }
    } catch (error: unknown) {
      console.warn(
        `[tasks/generation] assembleContentTree failed for ${projectRoot}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  });

  const primary = archivedItems[0]!;
  return {
    platform: platformId,
    platformTaskId,
    scenario: request.scenario,
    identity: { category: request.category, objectId: request.objectId, purpose: request.purpose },
    authorizedBy: request.authorizedBy,
    version: effectiveBatch.version,
    candidate: primary.targetCandidate,
    fileName: primary.targetFileName,
    relativePath: primary.targetRelativePath,
    bytes: primary.bytes,
    sha256: primary.sha256,
    ...(cdnUrl === undefined ? {} : { cdnUrl }),
    ...(actualCredits === undefined ? {} : { actualCredits }),
    reviewStatus: "unreviewed",
    humanState: "waiting",
    mediaRecordPath: mediaRecordPath(identity),
    batchRecordPath: mediaBatchRecordPath(identity, effectiveBatch.version),
  };
}

export async function runGeneration(ctx: GenerationRunContext): Promise<TaskResult<GenerationSummary>> {
  const stages = initialGenerationStages();
  const { projectRoot, taskId, request, signal, platform, onStageUpdate } = ctx;
  const pollIntervalMs = ctx.pollIntervalMs ?? (platform.platformId === "mock" ? 100 : 2_000);
  const maxPollDurationMs = ctx.maxPollDurationMs ?? 30 * 60 * 1_000;
  const identity = await resolveMediaIdentity(projectRoot, request);

  let acceptedTaskId: string | undefined = ctx.resume?.receipt.platformTaskId;
  let persistedCdnUrl: string | undefined = ctx.resume?.receipt.cdnUrl;
  let persistedActualCredits: number | undefined = ctx.resume?.receipt.actualCredits;

  try {
    /* -------- 阶段 1：授权（校验 + 留痕） -------- */
    await enterStage(stages, 0, `正在校验授权（授权人：${request.authorizedBy}）`, onStageUpdate, signal);
    if (request.authorized !== true || request.authorizedBy.trim().length === 0) {
      failStage(stages, 0);
      await onStageUpdate(stages, "授权校验未通过");
      return failure("generate-unauthorized", "生成任务缺少有效授权，已终止。", { failureClass: "remote-failed" });
    }
    completeStage(stages, 0);

    /* -------- 阶段 2：提交平台（受理 + 预占素材版本号） -------- */
    await enterStage(stages, 1, "正在提交到生成平台", onStageUpdate, signal);
    const effectiveModelKey = resolveEffectiveModelForPlatform(platform.platformId, request);
    const requestedCount = resolveRequestedCount(request);
    const submittedInput = {
      model: effectiveModelKey,
      ...(requestedCount > 1 ? { count: requestedCount } : {}),
      references: request.references ?? [],
      projectRoot,
      scenario: request.scenario,
      category: request.category,
      objectId: request.objectId,
      purpose: request.purpose,
      prompt: request.prompt,
      ...(request.aspect === undefined ? {} : { aspect: request.aspect }),
      ...(request.duration === undefined ? {} : { duration: request.duration }),
      ...(request.resolution === undefined ? {} : { resolution: request.resolution }),
      ...(request.quality === undefined ? {} : { quality: request.quality }),
      ...(request.modeType === undefined ? {} : { modeType: request.modeType }),
      ...(request.extraParams === undefined
        ? {}
        : {
            // 即梦平台跳过 LibTV 65 模型目录参数裁剪，完整保留 approvedCreditCeiling / draftNodeId / canvasId / canvasWebUrl / submitId / dreaminaModel 等控制参数。
            extraParams:
              platform.platformId === "dreamina"
                ? sanitizeExtraParams(request.extraParams)
                : normalizeCatalogModelSettings({
                    category: request.category,
                    model: effectiveModelKey,
                    ...(request.modeType === undefined ? {} : { modeType: request.modeType }),
                    refCount: (request.references ?? []).length,
                    ...(request.aspect === undefined ? {} : { aspect: request.aspect }),
                    ...(request.resolution === undefined ? {} : { resolution: request.resolution }),
                    ...(request.quality === undefined ? {} : { quality: request.quality }),
                    ...(request.duration === undefined ? {} : { duration: request.duration }),
                    extraParams: request.extraParams,
                  }).settings,
          }),
      ...(request.idempotencyKey === undefined ? {} : { idempotencyKey: request.idempotencyKey }),
      ...(request.estimatedCredits === undefined ? {} : { estimatedCredits: request.estimatedCredits }),
    };

    let job: GenerationJobSnapshot;
    if (ctx.resume !== undefined) {
      // 断点续传严禁重新调用 submit，也不在阶段 2 提前调用 poll；直接沿用已持久化的受理回执进入阶段 3 统一轮询。
      job = {
        platformTaskId: ctx.resume.receipt.platformTaskId,
        platform: ctx.resume.receipt.platform,
        status: "generating",
        submittedAt: ctx.resume.receipt.submittedAt,
        ...(ctx.resume.receipt.cdnUrl === undefined ? {} : { cdnUrl: ctx.resume.receipt.cdnUrl }),
        ...(ctx.resume.receipt.actualCredits === undefined ? {} : { actualCredits: ctx.resume.receipt.actualCredits }),
        ...(request.idempotencyKey === undefined ? {} : { idempotencyKey: request.idempotencyKey }),
      };
    } else {
      try {
        job = await platform.submit(submittedInput, signal);
      } catch (submitError: unknown) {
        if (submitError instanceof TaskCancelledError) throw submitError;
        if (submitError instanceof GenerationPlatformHttpError) {
          if (submitError.httpStatus === 401 || submitError.httpStatus === 403) {
            throw new GenerationAuthExpiredError(submitError.message);
          }
          if (
            submitError.code === "dreamina-credit-approval-required"
            || submitError.code === "dreamina-credit-ceiling-exceeded"
          ) {
            failStage(stages, 1);
            await onStageUpdate(stages, "需要重新确认即梦积分上限，任务未提交（可重报确认后再发起）");
            const res = failure(
              submitError.code,
              submitError.message,
              { failureClass: "remote-failed" },
            );
            const ceiling = (submitError as { minimumCreditCeiling?: unknown }).minimumCreditCeiling;
            if (!res.ok && typeof ceiling === "number" && Number.isFinite(ceiling)) {
              Object.assign(res.error, { minimumCreditCeiling: ceiling });
            }
            return res;
          }
          if (submitError.httpStatus === 402 || submitError.code === "generation-payment-failed") {
            failStage(stages, 1);
            await onStageUpdate(stages, "平台付费失败，任务终止（不自动重试）");
            const reason = submitError.message.replace(/。$/u, "");
            return failure(
              "generation-payment-failed",
              `平台付费失败：${reason}。已按口径不自动重试，等重新授权后再发起（失败轮次的版本号已占用，不回收）。`,
              { failureClass: "remote-failed" },
            );
          }
          if (submitError.httpStatus === 429 || submitError.httpStatus === 503 || submitError.platformCode === 1303) {
            throw new GenerationRateLimitError({
              message: submitError.message,
              retryAfterMs: submitError.retryAfterMs,
              httpStatus: submitError.httpStatus,
              platformCode: submitError.platformCode,
            });
          }
          if (submitError.uncertainSubmission) {
            throw new GenerationSubmissionUncertainError(submitError.message, request.idempotencyKey);
          }
          const isDefiniteClientOrPolicyRejection =
            submitError.httpStatus >= 400 && submitError.httpStatus < 500;
          failStage(stages, 1);
          await onStageUpdate(stages, `提交失败：${submitError.message}`);
          return failure(submitError.code, submitError.message, {
            failureClass: isDefiniteClientOrPolicyRejection ? "remote-failed" : "remote-unknown",
            ...(request.idempotencyKey === undefined ? {} : { idempotencyKey: request.idempotencyKey }),
          });
        }
        throw submitError;
      }
    }

    acceptedTaskId = job.platformTaskId;
    persistedCdnUrl = job.cdnUrl;
    persistedActualCredits = job.actualCredits;
    const receipt: PlatformReceipt = ctx.resume !== undefined
      ? ctx.resume.receipt
      : {
          platformTaskId: job.platformTaskId,
          submittedAt: job.submittedAt,
          platform: platform.platformId,
          ...(job.cdnUrl === undefined ? {} : { cdnUrl: job.cdnUrl }),
          ...(job.actualCredits === undefined ? {} : { actualCredits: job.actualCredits }),
        };
    if (ctx.resume === undefined) {
      await ctx.onPlatformReceipt?.(receipt);
    }

    const isFreeform = isFreeformDraftRequest(request);
    const previousBatch = !isFreeform && ctx.resume?.mediaVersion !== undefined
      ? parseMediaBatchRecord(await readFile(path.join(projectRoot, mediaBatchRecordPath(identity, ctx.resume.mediaVersion)), "utf8"))
      : undefined;
    if (!isFreeform && ctx.resume !== undefined && (previousBatch === undefined || previousBatch.taskId !== taskId)) {
      throw new Error("续传批次记录缺失或与任务不一致，不能自动重新提交。");
    }
    const batch = isFreeform
      ? undefined
      : previousBatch ?? await reserveMediaBatch(
          await realpath(projectRoot).catch(() => path.resolve(projectRoot)),
          {
          identity,
          mode: "generate",
          prompt: request.prompt,
          references: (request.references ?? []).map((reference, position) => ({ order: position + 1, fileName: reference.path, purpose: reference.version })),
          platform: platform.platformId,
          model: effectiveModelKey,
          ...(request.aspect === undefined ? {} : { aspect: request.aspect }),
          ...(request.duration === undefined ? {} : { duration: request.duration }),
          submittedAt: new Date().toISOString(),
          taskId,
          expectedCount: requestedCount,
          candidates: [],
          sources: [],
        });
    await ctx.onCheckpoint?.({ receipt, ...(batch !== undefined ? { mediaVersion: batch.version } : {}) });
    completeStage(stages, 1);

    /* -------- 阶段 3：等平台（轮询到 完成 / 付费失败 / 远端失败 / 远端未知） -------- */
    await enterStage(stages, 2, `等待平台生成（平台任务 ${job.platformTaskId}）`, onStageUpdate, signal);
    let finalSnapshot: GenerationJobSnapshot = job;
    const pollStartedAt = Date.now();
    for (;;) {
      if (signal.aborted) throw new TaskAbandonedError(job.platformTaskId);
      if (Date.now() - pollStartedAt >= maxPollDurationMs) {
        failStage(stages, 2);
        await onStageUpdate(stages, "远端轮询超时，等待人工核查结果");
        return failure(
          "remote-unknown",
          `平台已受理任务（${job.platformTaskId}），轮询等待超时，请使用「重查远端」按原幂等键确认结果，切勿直接重下新单。`,
          {
            failureClass: "remote-unknown",
            ...(request.idempotencyKey === undefined ? {} : { idempotencyKey: request.idempotencyKey }),
          },
        );
      }
      let snapshot: GenerationJobSnapshot;
      try {
        snapshot = await platform.poll(job.platformTaskId, signal);
      } catch (pollError: unknown) {
        if (pollError instanceof TaskCancelledError || pollError instanceof TaskAbandonedError) {
          throw pollError;
        }
        if (pollError instanceof GenerationPlatformHttpError && (pollError.httpStatus === 401 || pollError.httpStatus === 403)) {
          throw new GenerationAuthExpiredError(pollError.message);
        }
        const reason = pollError instanceof Error ? pollError.message : String(pollError);
        failStage(stages, 2);
        await onStageUpdate(stages, "远端状态未知，等待核查结果");
        return failure(
          "remote-unknown",
          `平台已受理任务（${job.platformTaskId}），轮询进度时遭遇限流或服务异常（${reason}），请使用「重查远端」按原幂等键确认结果，切勿直接重下新单。`,
          {
            failureClass: "remote-unknown",
            ...(request.idempotencyKey === undefined ? {} : { idempotencyKey: request.idempotencyKey }),
          },
        );
      }
      finalSnapshot = snapshot;
      if (snapshot.status === "completed") break;
      if (snapshot.status === "payment-failed") {
        failStage(stages, 2);
        await onStageUpdate(stages, "平台付费失败，任务终止（不自动重试）");
        const reason = (snapshot.message ?? "未知原因").replace(/。$/u, "");
        return failure(
          "generation-payment-failed",
          `平台付费失败：${reason}。已按口径不自动重试，等重新授权后再发起（失败轮次的版本号已占用，不回收）。`,
          { failureClass: "remote-failed" },
        );
      }
      if (snapshot.status === "failed") {
        failStage(stages, 2);
        await onStageUpdate(stages, "平台生成失败，任务终止（不自动重试）");
        const reason = (snapshot.message ?? "未知原因").replace(/。$/u, "");
        return failure(
          "generation-remote-failed",
          `平台生成失败：${reason}。`,
          { failureClass: "remote-failed" },
        );
      }
      if (snapshot.status === "unknown") {
        failStage(stages, 2);
        await onStageUpdate(stages, "远端状态未知，等待核查结果");
        return failure(
          "remote-unknown",
          snapshot.message ?? "平台状态未知，请使用「重查远端」按原幂等键确认结果，切勿直接重下新单。",
          {
            failureClass: "remote-unknown",
            ...(request.idempotencyKey === undefined ? {} : { idempotencyKey: request.idempotencyKey }),
          },
        );
      }
      await abortableSleep(pollIntervalMs, signal);
    }

    persistedCdnUrl = finalSnapshot.cdnUrl ?? persistedCdnUrl;
    persistedActualCredits = finalSnapshot.actualCredits ?? persistedActualCredits;
    const completedReceipt: PlatformReceipt = {
      ...receipt,
      ...(persistedCdnUrl === undefined ? {} : { cdnUrl: persistedCdnUrl }),
      ...(persistedActualCredits === undefined ? {} : { actualCredits: persistedActualCredits }),
    };
    // 远端出图后立刻把 cdnUrl + platformTaskId + 实扣点数落盘，再执行本地下载，防止断电丢产出。
    await ctx.onRemoteReady?.({
      receipt: completedReceipt,
      ...(persistedCdnUrl === undefined ? {} : { cdnUrl: persistedCdnUrl }),
      ...(persistedActualCredits === undefined ? {} : { actualCredits: persistedActualCredits }),
    });
    completeStage(stages, 2);

    /* -------- 阶段 4 & 5：下载校验（atomicWriteFile + 容器头校验） + 归档 -------- */
    await enterStage(stages, 3, "正在下载生成结果", onStageUpdate, signal);
    if (signal.aborted) throw new TaskAbandonedError(job.platformTaskId);
    const platformWithAll = platform as PlatformWithDownloadAll;
    let artifacts: GenerationPlatformArtifact[];
    try {
      artifacts = platformWithAll.downloadAll
        ? await platformWithAll.downloadAll(job.platformTaskId, signal)
        : [await platform.download(job.platformTaskId, signal)];
    } catch (error) {
      if (signal.aborted) throw new TaskAbandonedError(job.platformTaskId);
      failStage(stages, 3);
      await onStageUpdate(stages, "远端已出图，本地下载保存失败（可免费重新保存）");
      return failure(
        "local-save-failed",
        `平台已完成生成，但本地保存失败（${error instanceof Error ? error.message : String(error)}）；已保留直链，点击「重新保存」可免费补下载。`,
        {
          failureClass: "local-save-failed",
          ...(persistedCdnUrl === undefined ? {} : { cdnUrl: persistedCdnUrl }),
          ...(request.idempotencyKey === undefined ? {} : { idempotencyKey: request.idempotencyKey }),
        },
      );
    }
    if (signal.aborted) throw new TaskAbandonedError(job.platformTaskId);

    try {
      completeStage(stages, 3);
      await enterStage(stages, 4, "正在归档并标记待审核", onStageUpdate, signal);
      const summary = await saveAndArchiveArtifacts({
        projectRoot,
        taskId,
        identity,
        request,
        platformId: platform.platformId,
        platformTaskId: job.platformTaskId,
        cdnUrl: persistedCdnUrl,
        actualCredits: persistedActualCredits,
        batchVersion: batch?.version ?? 0,
        artifacts,
        batch,
      });
      completeStage(stages, 4);
      await onStageUpdate(stages, isFreeform ? "自由创作已保存并自动收录参考库" : "生成完成，已归档并标记待审核");
      await ctx.onCheckpoint?.({ receipt: completedReceipt, ...(batch !== undefined ? { mediaVersion: batch.version } : {}), summary });
      return { ok: true, data: summary };
    } catch (archiveError: unknown) {
      if (signal.aborted && acceptedTaskId !== undefined) throw new TaskAbandonedError(acceptedTaskId);
      failStage(stages, 4);
      await onStageUpdate(stages, "本地写盘或校验失败（可免费重新保存）");
      return failure(
        "local-save-failed",
        `平台已完成生成，但本地校验落盘失败：${archiveError instanceof Error ? archiveError.message : String(archiveError)}；可点击「重新保存」免费补写。`,
        {
          failureClass: "local-save-failed",
          ...(persistedCdnUrl === undefined ? {} : { cdnUrl: persistedCdnUrl }),
          ...(request.idempotencyKey === undefined ? {} : { idempotencyKey: request.idempotencyKey }),
        },
      );
    }
  } catch (error: unknown) {
    if (error instanceof GenerationRateLimitError || error instanceof GenerationAuthExpiredError || error instanceof GenerationSubmissionUncertainError) {
      throw error;
    }
    if (signal.aborted && acceptedTaskId !== undefined) throw new TaskAbandonedError(acceptedTaskId);
    if (error instanceof TaskCancelledError || error instanceof TaskAbandonedError) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    if (acceptedTaskId !== undefined) {
      return failure(
        "remote-unknown",
        `平台已受理任务（${acceptedTaskId}），但后续追踪发生异常（${message}）；请使用「重查远端」按原幂等键确认结果，切勿直接重下新单。`,
        {
          failureClass: "remote-unknown",
          ...(request.idempotencyKey === undefined ? {} : { idempotencyKey: request.idempotencyKey }),
        },
      );
    }
    return failure("generation-failed", `生成执行失败：${message}`, { failureClass: "remote-failed" });
  }
}

/** 0 扣费补下载（针对 local-save-failed，复用已有 mediaVersion 与批次记录，绝不重复 reserveMediaBatch）。 */
export async function redownloadGenerationArtifact(ctx: {
  projectRoot: string;
  taskId: string;
  request: GenerationRequest;
  platform: GenerationPlatform;
  receipt: PlatformReceipt;
  cdnUrl: string;
  signal: AbortSignal;
  existingMediaVersion?: number;
  existingCandidate?: number;
  existingFileName?: string;
}): Promise<TaskResult<GenerationSummary>> {
  const { projectRoot, taskId, request, platform, receipt, cdnUrl, signal } = ctx;
  const identity = await resolveMediaIdentity(projectRoot, request);
  const isFreeform = isFreeformDraftRequest(request);
  const requestedCount = resolveRequestedCount(request);
  const effectiveModelKey = resolveEffectiveModelForPlatform(platform.platformId, request);
  const platformWithAll = platform as PlatformWithDownloadAll;
  try {
    let artifacts: GenerationPlatformArtifact[];
    if (requestedCount > 1 && ctx.existingCandidate === undefined && platformWithAll.downloadAll) {
      try {
        artifacts = await platformWithAll.downloadAll(receipt.platformTaskId, signal);
      } catch (err) {
        if (platform.downloadFromUrl) {
          artifacts = [await platform.downloadFromUrl(cdnUrl, signal)];
        } else {
          throw err;
        }
      }
    } else {
      const single = platform.downloadFromUrl
        ? await platform.downloadFromUrl(cdnUrl, signal)
        : await platform.download(receipt.platformTaskId, signal);
      artifacts = [single];
    }

    let reusedBatch: ReturnType<typeof parseMediaBatchRecord> = undefined;
    if (!isFreeform && ctx.existingMediaVersion !== undefined) {
      const existingRaw = await readFile(path.join(projectRoot, mediaBatchRecordPath(identity, ctx.existingMediaVersion)), "utf8").catch(() => undefined);
      const parsed = existingRaw === undefined ? undefined : parseMediaBatchRecord(existingRaw);
      if (parsed !== undefined && parsed.taskId === taskId) {
        reusedBatch = parsed;
      }
    }

    const batch = isFreeform
      ? undefined
      : reusedBatch ?? await reserveMediaBatch(
          await realpath(projectRoot).catch(() => path.resolve(projectRoot)),
          {
          identity,
          mode: "generate",
          prompt: request.prompt,
          references: (request.references ?? []).map((reference, position) => ({ order: position + 1, fileName: reference.path, purpose: reference.version })),
          platform: platform.platformId,
          model: effectiveModelKey,
          ...(request.aspect === undefined ? {} : { aspect: request.aspect }),
          ...(request.duration === undefined ? {} : { duration: request.duration }),
          submittedAt: receipt.submittedAt,
          taskId,
          expectedCount: requestedCount,
          candidates: [],
          sources: [],
        });

    const summary = await saveAndArchiveArtifacts({
      projectRoot,
      taskId,
      identity,
      request,
      platformId: platform.platformId,
      platformTaskId: receipt.platformTaskId,
      cdnUrl,
      actualCredits: receipt.actualCredits,
      batchVersion: batch?.version ?? 0,
      artifacts,
      batch,
      ...(ctx.existingCandidate === undefined ? {} : { existingCandidate: ctx.existingCandidate }),
      ...(ctx.existingFileName === undefined ? {} : { existingFileName: ctx.existingFileName }),
    });
    return { ok: true, data: summary };
  } catch (error: unknown) {
    return failure(
      "local-save-failed",
      `补下载失败：${error instanceof Error ? error.message : String(error)}`,
      {
        failureClass: "local-save-failed",
        cdnUrl,
        ...(request.idempotencyKey === undefined ? {} : { idempotencyKey: request.idempotencyKey }),
      },
    );
  }
}

export async function inspectArchivedGeneration(
  projectRoot: string,
  taskId: string,
  request: GenerationRequest,
  receipt: GenerationCheckpoint["receipt"],
): Promise<GenerationSummary | undefined> {
  const identity = await resolveMediaIdentity(projectRoot, request);
  const canonicalRoot = await realpath(projectRoot).catch(() => path.resolve(projectRoot));
  const record = await readMediaRecord(canonicalRoot, identity);
  const candidate = record?.candidates.find(
    (entry) => entry.taskId === taskId && entry.platformStatus === "completed" && entry.downloadStatus === "downloaded",
  );
  if (candidate === undefined) return undefined;
  const fallbackDir = candidate.mediaDir ?? record?.identity.mediaDir ?? mediaOutputDirectory(identity);
  const relativePath = candidate.relativePath?.replaceAll("\\", "/") || `${fallbackDir}/${candidate.fileName}`;
  try {
    const root = await realpath(projectRoot);
    const resolved = resolveSafeProjectRelativePath(projectRoot, relativePath);
    if (resolved === null) return undefined;
    const target = await realpath(resolved);
    const relative = path.relative(root, target);
    if (relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
    const described = await describeMediaFile(target);
    if (described === undefined || described.bytes <= 0 || described.sha256 !== candidate.sha256 || described.bytes !== candidate.bytes) {
      return undefined;
    }
    return {
      platform: receipt.platform,
      platformTaskId: receipt.platformTaskId,
      scenario: request.scenario,
      identity,
      authorizedBy: request.authorizedBy,
      version: candidate.version,
      candidate: candidate.candidate,
      fileName: candidate.fileName,
      relativePath,
      ...described,
      ...(receipt.cdnUrl === undefined ? {} : { cdnUrl: receipt.cdnUrl }),
      ...(receipt.actualCredits === undefined ? {} : { actualCredits: receipt.actualCredits }),
      reviewStatus: "unreviewed",
      humanState: "waiting",
      mediaRecordPath: mediaRecordPath(identity),
      batchRecordPath: mediaBatchRecordPath(identity, candidate.version),
    };
  } catch {
    return undefined;
  }
}

export function resumeInterruptedGeneration(): { ok: false; error: { code: "resume-not-supported"; message: string } };
export function resumeInterruptedGeneration(ctx: GenerationRunContext & { resume: GenerationCheckpoint }): Promise<TaskResult<GenerationSummary>>;
export function resumeInterruptedGeneration(ctx?: GenerationRunContext & { resume: GenerationCheckpoint }) {
  if (ctx === undefined) {
    return {
      ok: false as const,
      error: { code: "resume-not-supported" as const, message: "缺少可核验的平台受理证据和原批次检查点，不能自动续传或重新提交。" },
    };
  }
  return runGeneration(ctx);
}
