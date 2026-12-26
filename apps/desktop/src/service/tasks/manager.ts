// 后台任务管理器（TaskManager）：
// - JSONL 坏行/末尾残片容错恢复 + key 提前 fsync 落盘；
// - 封堵 triggerGeneration 无冻结 snapshot 后门；
// - submission-uncertain（按原 idempotencyKey 反查严禁重下新单）、paused-for-auth（401 整批停）、paused-stale（上游变动停）、
//   429/503/1303 退避冷却、local-save-failed（0-submit 轻量补下载）、批内隔离与失败条单条重入队；
// - AI 双对话共享配额门禁、队列去重、走法 1/走法 2 续做与 AI 撤队边界。
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { buildContentTree, shotCreativeDuration, type ContentTreeShot } from "cranefilm/lib/content-tree";
import {
  DEFAULT_IMAGE_MODEL_KEY,
  DEFAULT_VIDEO_MODEL_KEY,
  findModelByKey,
  getDefaultVideoMode,
  getVideoDurationSpec,
  resolveLegacyVideoModelKey,
  type VideoCatalogModel,
} from "cranefilm/lib/libtv/model-catalog";
import { MODEL_PRICING_UPDATED_AT } from "cranefilm/lib/libtv/model-pricing";
import {
  canonicalMediaObjectId,
  isSafeMediaSegment,
  videoPurpose,
} from "cranefilm/lib/media-records";
import { loadMaterialIndex } from "cranefilm/lib/content-assemble";

import type { ProjectionReceipt } from "../persist/human-projection.js";
import type { StructuredToolResult } from "../project/read-types.js";
import { checkVideoDuration } from "../project/model-duration.js";
import { recordGenerationFailure, recordGenerationSuccess } from "../project/failure-streak.js";
import {
  DEFAULT_AI_AUTO_GENERATE_LIMITS,
  type AiAutoGenerateLimits,
  type GenerationExtensionSettings,
  type GenerationPlatformConfig,
  type GenerationPlatformId,
  type LibTvStoredCredentials,
} from "../settings/types.js";
import { validateLibTvEndpointUrl } from "../settings/libtv-connection.js";
import type { WriteMode } from "../settings/write-mode.js";

import { withProjectWriteLock } from "../project/project-write-lock.js";
import { assertSafeProjectMediaReference } from "../references/safe-media-ref.js";
import { appendTaskRecord, readTaskRecords } from "./jsonl.js";
import { createTaskScheduler, type TaskScheduler } from "./scheduler.js";
import { initialHealthCheckStages, runHealthCheck, TaskCancelledError, type HealthCheckRunContext } from "./health-check.js";
import {
  GenerationAuthExpiredError,
  GenerationRateLimitError,
  GenerationSubmissionUncertainError,
  initialGenerationStages,
  inspectArchivedGeneration,
  redownloadGenerationArtifact,
  runGeneration,
  TaskAbandonedError,
  type GenerationPlatform,
  type GenerationRequest,
} from "./generation.js";
import { initialExportStages, runExport, validateExportBinding, type ExportInput, type ExportDraftGenerator } from "./export.js";
import { createRealJianyingDraftGenerator } from "./jianying-draft-runner.js";
import { createLibTvGenerationPlatform } from "./libtv-platform.js";
import { createMockGenerationPlatform } from "./mock-platform.js";
import {
  computeBatchIdempotencyKey,
  normalizeModeType,
  prepareSnapshot,
  requestFromBinding,
  sanitizeExtraParams,
  snapshotFingerprint,
  verifyReferences,
  type BatchAuthorization,
  type BatchItem,
  type BatchRecord,
  type BatchSnapshot,
  type BatchTaskBinding,
} from "./batch-authorization.js";
import { normalizeLibTvModeType, type GenerationLookupContext } from "./platform-types.js";
import { createGenerationFacts, ledgerCsv, projectLedger, taskLedgerRow } from "./generation-facts.js";
import { createConcurrencyPolicy, DEFAULT_GENERATION_CONCURRENCY, type ConcurrencyPolicy } from "./concurrency-policy.js";
import { rebuildTaskProjection } from "./task-projection.js";
import { rebuildLedgerProjection } from "./ledger-projection.js";
import {
  continueContinuationBatchGate,
  executeContinuationPathGate,
  getContinuationBatch,
  inspectStep4KeyframeGate,
  listContinuationBatches,
  manageGenerationTaskGate,
  previewAiGenerationGate,
  submitAiGenerationGate,
  type AiGateHost,
  type AiGenerationPreviewResult,
  type AiGenerationSubmitInput,
  type AiGenerationSubmitResult,
  type ContinuationBatchRecord,
} from "./ai-generation-gate.js";
import type {
  GenerationFailureClass,
  TaskFlag,
  TaskInitiator,
  TaskLifecycleState,
  TaskPauseReason,
  TaskRecordLine,
  TaskStage,
  TaskView,
} from "./types.js";

export type HealthCheckRunner = (ctx: HealthCheckRunContext) => Promise<import("./types.js").TaskResult>;

export interface TaskManagerOptions {
  projectRoot: string;
  runHealthCheckImpl?: HealthCheckRunner;
  generationPlatform?: GenerationPlatform;
  /** 可选由扩展注册表注入共享平台实例（即梦 / LibTV / Mock），实现免重启实时切换。 */
  dreaminaPlatform?: GenerationPlatform;
  libtvPlatform?: GenerationPlatform;
  mockPlatform?: GenerationPlatform;
  generationPollIntervalMs?: number;
  exportDraftGenerator?: ExportDraftGenerator;
  concurrencyPolicy?: ConcurrencyPolicy;
  globalConcurrencyLimit?: () => number | undefined;
  /** 动态读取 SettingsRuntime 配置（供 session.ts 在唯一允许修改处传入）。 */
  readWriteMode?: () => WriteMode;
  readAiAutoGenerate?: () => boolean;
  readAiAutoGenerateLimits?: () => AiAutoGenerateLimits;
  /** 可选直接传 SettingsRuntime 句柄（内部取上面三项 + globalConcurrencyLimit + externalFfmpegPath）。 */
  settings?: {
    writeMode(): WriteMode;
    aiAutoGenerate(): boolean;
    aiAutoGenerateLimits(): AiAutoGenerateLimits;
    generationConcurrency(): number;
    externalFfmpegPath?(): string | null;
    generationExtension?(): GenerationExtensionSettings;
    generationPlatformConfig?(): GenerationPlatformConfig;
    generationPlatformCredential?(platform?: "libtv"): {
      platform: "libtv";
      credentials: LibTvStoredCredentials | null;
      error: { code: string; message: string } | null;
    };
  };
}

export interface TaskHistoryQuery {
  offset?: number;
  limit?: number;
  includeHidden?: boolean;
  type?: TaskRecordLine["type"];
  state?: TaskRecordLine["state"];
  objectId?: string;
}
export interface TaskHistoryPage { tasks: TaskView[]; total: number; offset: number; limit: number }
export interface GenerationLedgerExport { fileName: string; mimeType: "text/csv;charset=utf-8"; content: string }

interface IndexEntry {
  firstAt: string;
  last: TaskRecordLine;
}

export interface TaskPlatformStatus {
  activePlatform: "mock" | "libtv";
  effectivePlatform: "mock" | "libtv";
  libtvReady: boolean;
}

export interface TaskExtensionPlatformStatus {
  extensionEnabled: boolean;
  activePlatform: GenerationPlatformId;
  effectivePlatform: GenerationPlatformId;
  libtvReady: boolean;
  dreaminaReady: boolean;
}

export interface ExtensionGenerationDispatchInput {
  providerId: GenerationPlatformId;
  authorized: boolean;
  authorizedBy: string;
  category: BatchItem["category"];
  objectId: string;
  purpose: string;
  prompt: string;
  title?: string;
  model?: string;
  modeType?: string;
  aspect?: string;
  resolution?: string;
  duration?: string;
  count?: number;
  canvasId?: string;
  quoteId?: string;
  references?: Array<{ path: string; version?: string; sha256?: string; label?: string }>;
  extraParams?: Record<string, unknown>;
  estimatedCredits?: number;
  targetOutputDir?: string;
  skipKeyframeGate?: boolean;
}

/** 为带草稿节点（draftNodeId）的扩展任务派生确定性幂等键，防止并发/重放造新键重复扣费。 */
export function computeDraftIdempotencyKey(
  providerId: string,
  canvasId: string,
  draftNodeId: string,
): string {
  return `avw-draft-${createHash("sha256")
    .update(
      JSON.stringify({
        providerId: providerId.trim().toLowerCase(),
        canvasId: canvasId.trim(),
        draftNodeId: draftNodeId.trim(),
      }),
    )
    .digest("hex")
    .slice(0, 32)}`;
}

export interface TaskManager {
  getPlatformStatus(): TaskPlatformStatus;
  getExtensionPlatformStatus(): TaskExtensionPlatformStatus;
  dispatchExtensionTask(input: ExtensionGenerationDispatchInput): Promise<StructuredToolResult<TaskView>>;
  projectionReceipts(): ProjectionReceipt[];
  rebuildProjections(): Promise<ProjectionReceipt[]>;
  triggerHealthCheck(): Promise<StructuredToolResult<TaskView>>;
  triggerGeneration(request: GenerationRequest): Promise<StructuredToolResult<TaskView>>;
  prepareGenerationBatch(input: unknown): Promise<StructuredToolResult<BatchSnapshot>>;
  authorizeGenerationBatch(input: {
    authorized: boolean;
    authorizedBy: string;
    snapshot: BatchSnapshot;
    initiator?: TaskInitiator;
    conversationId?: string;
    continuationBatchId?: string;
    consumeParentSnapshot?: boolean;
    onBeforeEnqueue?: (authorized: {
      batchId: string;
      authorizationId: string;
      authorizedBy: string;
      authorizedAt: string;
      taskIds: string[];
    }) => Promise<void>;
  }): Promise<StructuredToolResult<{ batchId: string; authorizationId: string; tasks: TaskView[] }>>;
  triggerExport(input?: ExportInput): Promise<StructuredToolResult<TaskView>>;
  listTasks(): TaskView[];
  queryTaskHistory(query?: TaskHistoryQuery): TaskHistoryPage;
  clearTaskHistory(ids: string[]): Promise<StructuredToolResult<{ cleared: number }>>;
  generationLedger(): Promise<ReturnType<typeof projectLedger>>;
  exportGenerationLedger(): Promise<GenerationLedgerExport>;
  getTask(id: string): TaskView | null;
  cancelTask(id: string): Promise<StructuredToolResult<TaskView>>;
  abortAll(): void;
  close(): Promise<void>;
  refreshTimersOnResume(): void;
  whenSettled(): Promise<void>;

  /** B2-B：AI 门禁、续做批清单与任务细粒度管理（供聊天工具与 HTTP 端点复用）。 */
  previewAiGeneration(input: { items: unknown[]; skipKeyframeGate?: boolean }): Promise<StructuredToolResult<AiGenerationPreviewResult>>;
  submitAiGeneration(input: AiGenerationSubmitInput): Promise<StructuredToolResult<AiGenerationSubmitResult>>;
  executeContinuationPath(input: {
    path: "all" | "first-two";
    snapshot: BatchSnapshot;
    authorized: boolean;
    authorizedBy: string;
    initiator?: TaskInitiator;
    conversationId?: string;
  }): Promise<StructuredToolResult<{ mode: "all" | "first-two"; batchId: string; tasks: TaskView[]; continuation: ContinuationBatchRecord | null }>>;
  listContinuations(): Promise<ContinuationBatchRecord[]>;
  getContinuation(batchId: string): Promise<ContinuationBatchRecord | null>;
  continueBatch(input: {
    batchId: string;
    action: "next-two" | "all-remaining" | "refresh-prompts" | "cancel";
    authorizedBy?: string;
    updatedPrompts?: Array<{ index: number; prompt: string }>;
  }): Promise<StructuredToolResult<{ continuation: ContinuationBatchRecord; tasks: TaskView[] }>>;
  manageGenerationTask(input: {
    taskId: string;
    action: "cancel-queued" | "abandon" | "redownload" | "recheck-remote" | "retry-failed";
  }): Promise<StructuredToolResult<TaskView>>;
  redownloadTask(taskId: string): Promise<StructuredToolResult<TaskView>>;
  recheckRemoteTask(taskId: string): Promise<StructuredToolResult<TaskView>>;
  retryFailedTask(
    taskId: string,
    options?: { confirmed?: boolean; authorizedBy?: string },
  ): Promise<StructuredToolResult<TaskView>>;
  markTaskRetried(sourceTaskId: string, newTaskId: string): Promise<void>;
  pauseStaleBatchTasks(reason?: string): Promise<number>;
  getDiagnostics(): {
    tasksCorruptLines: number;
    factsCorruptLines: number;
    scheduler: ReturnType<TaskScheduler["getStats"]>;
  };
}

function viewOf(entry: IndexEntry): TaskView {
  const last = entry.last;
  return structuredClone({
    id: last.id,
    type: last.type,
    state: last.state,
    flags: Array.isArray(last.flags) ? [...last.flags] : [],
    ...(last.authorizedBy === undefined ? {} : { authorizedBy: last.authorizedBy }),
    ...(last.generation === undefined ? {} : { generation: last.generation }),
    ...(last.targetPlatform === undefined ? {} : { targetPlatform: last.targetPlatform }),
    ...(last.platformReceipt === undefined ? {} : { platformReceipt: last.platformReceipt }),
    ...(last.checkpoint === undefined ? {} : { checkpoint: last.checkpoint }),
    ...(last.recovery === undefined ? {} : { recovery: last.recovery }),
    ...(last.lifecycleState === undefined ? {} : { lifecycleState: last.lifecycleState }),
    ...(last.failureClass === undefined ? {} : { failureClass: last.failureClass }),
    ...(last.pauseReason === undefined ? {} : { pauseReason: last.pauseReason }),
    ...(last.idempotencyKey === undefined ? {} : { idempotencyKey: last.idempotencyKey }),
    ...(last.cdnUrl === undefined ? {} : { cdnUrl: last.cdnUrl }),
    ...(last.initiator === undefined ? {} : { initiator: last.initiator }),
    ...(last.conversationId === undefined ? {} : { conversationId: last.conversationId }),
    ...(last.continuationBatchId === undefined ? {} : { continuationBatchId: last.continuationBatchId }),
    ...(last.pricingUpdatedAt === undefined ? {} : { pricingUpdatedAt: last.pricingUpdatedAt }),
    ...(last.actualCredits === undefined ? {} : { actualCredits: last.actualCredits }),
    ...(last.retriedByTaskId === undefined ? {} : { retriedByTaskId: last.retriedByTaskId }),
    stages: Array.isArray(last.stages) ? last.stages.map((stage) => ({ ...stage })) : [],
    ...(last.progressHint === undefined ? {} : { progressHint: last.progressHint }),
    ...(last.result === undefined ? {} : { result: last.result }),
    createdAt: entry.firstAt,
    updatedAt: last.at,
  });
}

function addFlag(current: readonly TaskFlag[] | undefined, flag: TaskFlag): TaskFlag[] {
  return [...new Set([...(Array.isArray(current) ? current : []), flag])];
}

function mergeFlags(current: readonly TaskFlag[] | undefined, added: readonly TaskFlag[] | undefined): TaskFlag[] | undefined {
  const base = Array.isArray(current) ? current : [];
  const extra = Array.isArray(added) ? added : [];
  const merged = [...new Set([...base, ...extra])];
  return merged.length > 0 ? merged : undefined;
}

function isValidStageRecord(stage: unknown): stage is TaskStage {
  if (stage === null || typeof stage !== "object" || Array.isArray(stage)) return false;
  const candidate = stage as { name?: unknown; status?: unknown };
  return (
    typeof candidate.name === "string"
    && candidate.name.length > 0
    && (candidate.status === "pending"
      || candidate.status === "running"
      || candidate.status === "done"
      || candidate.status === "failed")
  );
}

function isFoldableLine(line: unknown): line is TaskRecordLine {
  if (line === null || typeof line !== "object" || Array.isArray(line)) return false;
  const candidate = line as Partial<TaskRecordLine>;
  if (typeof candidate.id !== "string" || candidate.id.trim().length === 0) return false;
  if (typeof candidate.at !== "string" || candidate.at.trim().length === 0) return false;
  if (candidate.type !== "health-check" && candidate.type !== "generation" && candidate.type !== "export") return false;
  if (candidate.state !== "queued" && candidate.state !== "running" && candidate.state !== "finished") return false;
  if (candidate.flags !== undefined && (!Array.isArray(candidate.flags) || !candidate.flags.every((flag) => typeof flag === "string"))) {
    return false;
  }
  if (candidate.stages !== undefined && (!Array.isArray(candidate.stages) || !candidate.stages.every(isValidStageRecord))) {
    return false;
  }
  if (
    candidate.generation !== undefined
    && (
      candidate.generation === null
      || typeof candidate.generation !== "object"
      || Array.isArray(candidate.generation)
      || candidate.generation.item === null
      || typeof candidate.generation.item !== "object"
      || Array.isArray(candidate.generation.item)
      || typeof candidate.generation.item.objectId !== "string"
      || typeof candidate.generation.item.category !== "string"
    )
  ) {
    return false;
  }
  return true;
}

/** 扩展指纹覆盖分镜、关键帧、设定图、视频状态、模型与计价参数，任何上游变动均触发 paused-stale / 重新预览。 */
async function shotSourceFingerprint(root: string, shot: ContentTreeShot, item?: { model?: string; resolution?: string; aspect?: string; duration?: string }): Promise<string> {
  const files = [shot.relPath, ...shot.storyboards.map((storyboard) => storyboard.relPath)];
  const parts: Array<[string, string]> = [];
  for (const relPath of files) {
    parts.push([relPath, await readFile(path.join(root, relPath), "utf8")]);
  }
  try {
    const index = await loadMaterialIndex(root);
    const shotId = canonicalMediaObjectId(shot.shotId);
    const mediaState: Array<{ key: string; currentSelection?: string; updatedAt: string; candidates: unknown[] }> = [];
    for (const [key, record] of index.canonicalRecords) {
      if (
        record.identity.category === "character"
        || record.identity.category === "scene"
        || record.identity.category === "prop"
        || record.identity.category === "style"
        || canonicalMediaObjectId(record.identity.objectId) === shotId
      ) {
        mediaState.push({
          key,
          currentSelection: record.currentSelection,
          updatedAt: record.updatedAt,
          candidates: record.candidates.map((c) => ({ v: c.version, c: c.candidate, sha: c.sha256, r: c.reviewStatus, s: c.selected })),
        });
      }
    }
    mediaState.sort((a, b) => a.key.localeCompare(b.key));
    parts.push(["media-state", JSON.stringify(mediaState)]);
  } catch {
    // 索引不可读时保留分镜文件内容指纹。
  }
  if (item !== undefined) {
    parts.push(["order-params", JSON.stringify(item)]);
  }
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function requestedVideoSeconds(item: { duration?: string; extraParams?: Record<string, unknown> }): number | null {
  const raw = item.duration?.trim();
  if (raw !== undefined && raw.length > 0) {
    if (raw.toLowerCase() === "auto" || raw === "0" || raw.toLowerCase() === "0s") return 0;
    const seconds = Number.parseFloat(raw);
    return Number.isInteger(seconds) && seconds > 0 ? seconds : null;
  }
  const extraDur = item.extraParams?.duration ?? item.extraParams?.duration_10;
  if (typeof extraDur === "number" && Number.isInteger(extraDur) && extraDur > 0) return extraDur;
  if (item.extraParams?.duration_auto === 0) return 0;
  return null;
}

function validateVideoItemAgainstShot(
  item: { category: string; duration?: string; model: string; modeType?: string; extraParams?: Record<string, unknown> },
  shot: ContentTreeShot,
): string | null {
  const duration = shotCreativeDuration(shot.document, shot.storyboards.map((storyboard) => storyboard.document));
  if (!duration.complete || duration.seconds === null) {
    return "本镜头分镜时长不完整，不能进入视频生成；请先补齐各段时长。";
  }

  const resolvedModelKey = resolveLegacyVideoModelKey(item.model);
  const catalogModel = findModelByKey(resolvedModelKey);
  const videoModel = catalogModel?.modality === "video" ? (catalogModel as VideoCatalogModel) : undefined;
  const effectiveMode = normalizeLibTvModeType(item.modeType)
    ?? (videoModel ? getDefaultVideoMode(videoModel, "image2video") : "image2video");
  const spec = videoModel ? getVideoDurationSpec(videoModel, effectiveMode, item.extraParams ?? {}) : null;

  const requested = requestedVideoSeconds(item);
  if (spec !== null && (spec.kind === "none" || spec.kind === "auto")) {
    if (requested === null || requested === 0) return null;
  }

  if (requested === null || requested === 0) {
    return `当前视频模型要求明确生成时长（可用：${spec?.label ?? "正整数秒"}），请先确认 Step 5 目标生成时长后重新预览。`;
  }

  // 允许 Step 3 创意时长与 Step 5 模型适配生成时长一致或合法适配（等比分配至模型支持档位）
  if (spec !== null && spec.kind === "range" && typeof spec.min === "number" && typeof spec.max === "number") {
    if (requested < spec.min || requested > spec.max) {
      return `当前模型「${item.model}」（${effectiveMode}）仅支持 ${spec.min}—${spec.max} 秒，不支持 ${requested} 秒。`;
    }
  } else if (spec !== null && spec.kind === "discrete" && spec.allowed.length > 0) {
    if (!spec.allowed.includes(requested)) {
      return `当前模型「${item.model}」（${effectiveMode}）仅支持 ${spec.allowed.join(" / ")} 秒，不支持 ${requested} 秒。`;
    }
  } else {
    const check = checkVideoDuration(item.model, requested);
    if (!check.supported) return check.message;
  }
  if (
    spec !== null
    && spec.kind === "range"
    && ((spec.min !== undefined && requested < spec.min) || (spec.max !== undefined && requested > spec.max))
  ) {
    return `当前模型「${item.model}」（${effectiveMode}）时长范围为 ${spec.min ?? 1}—${spec.max ?? 15} 秒，不支持 ${requested} 秒。`;
  }
  return null;
}

export async function createTaskManager(options: TaskManagerOptions): Promise<TaskManager> {
  const { projectRoot } = options;
  const runHealthCheckImpl = options.runHealthCheckImpl ?? runHealthCheck;
  const injectedPlatform = options.generationPlatform;
  const mockGenerationPlatform =
    options.mockPlatform
    ?? (injectedPlatform?.platformId === "mock" ? injectedPlatform : createMockGenerationPlatform());
  const libtvGenerationPlatform =
    options.libtvPlatform
    ?? (options.settings?.generationPlatformConfig && options.settings?.generationPlatformCredential
      ? createLibTvGenerationPlatform({
          getConfig: () => options.settings!.generationPlatformConfig!(),
          getCredentials: () => options.settings!.generationPlatformCredential!("libtv"),
        })
      : undefined);
  const dreaminaGenerationPlatform =
    options.dreaminaPlatform
    ?? (injectedPlatform?.platformId === "dreamina" ? injectedPlatform : undefined);

  function hasValidLibTvSettings(): boolean {
    const config = options.settings?.generationPlatformConfig?.();
    if (!config) return false;
    if (!validateLibTvEndpointUrl(config.accountBaseUrl, { allowInsecureLocalHttp: config.allowInsecureLocalHttp }).ok) {
      return false;
    }
    if (!validateLibTvEndpointUrl(config.canvasBaseUrl, { allowInsecureLocalHttp: config.allowInsecureLocalHttp }).ok) {
      return false;
    }
    const cred = options.settings?.generationPlatformCredential?.("libtv");
    return cred !== undefined && cred.error === null && cred.credentials !== null;
  }

  function getPlatformStatus(): TaskPlatformStatus {
    if (injectedPlatform !== undefined) {
      const id: "mock" | "libtv" = injectedPlatform.platformId === "libtv" ? "libtv" : "mock";
      return { activePlatform: id, effectivePlatform: id, libtvReady: id === "libtv" };
    }
    const config = options.settings?.generationPlatformConfig?.();
    const activePlatform: "mock" | "libtv" = config?.activePlatform === "libtv" ? "libtv" : "mock";
    const libtvReady = libtvGenerationPlatform !== undefined && hasValidLibTvSettings();
    const effectivePlatform: "mock" | "libtv" = activePlatform === "libtv" && libtvReady ? "libtv" : "mock";
    return { activePlatform, effectivePlatform, libtvReady };
  }

  function getExtensionPlatformStatus(): TaskExtensionPlatformStatus {
    const ext = options.settings?.generationExtension?.();
    const extensionEnabled = ext ? ext.enabled : injectedPlatform !== undefined;
    const libtvReady = libtvGenerationPlatform !== undefined && hasValidLibTvSettings();
    const dreaminaReady = dreaminaGenerationPlatform !== undefined;
    if (injectedPlatform !== undefined) {
      const id: GenerationPlatformId =
        injectedPlatform.platformId === "dreamina"
          ? "dreamina"
          : injectedPlatform.platformId === "libtv"
            ? "libtv"
            : "mock";
      return {
        extensionEnabled: true,
        activePlatform: id,
        effectivePlatform: id,
        libtvReady: id === "libtv" || libtvReady,
        dreaminaReady: id === "dreamina" || dreaminaReady,
      };
    }
    const activePlatform: GenerationPlatformId = ext
      ? (ext.enabled ? ext.provider : "mock")
      : (options.settings?.generationPlatformConfig?.().activePlatform ?? "mock");
    let effectivePlatform: GenerationPlatformId = "mock";
    if (activePlatform === "dreamina" && dreaminaReady) {
      effectivePlatform = "dreamina";
    } else if (activePlatform === "libtv" && libtvReady) {
      effectivePlatform = "libtv";
    }
    return { extensionEnabled, activePlatform, effectivePlatform, libtvReady, dreaminaReady };
  }

  function resolveConfiguredPlatformId(): GenerationPlatformId {
    if (injectedPlatform !== undefined) {
      return injectedPlatform.platformId === "dreamina"
        ? "dreamina"
        : injectedPlatform.platformId === "libtv"
          ? "libtv"
          : "mock";
    }
    const ext = options.settings?.generationExtension?.();
    if (ext && ext.enabled) {
      return ext.provider;
    }
    return options.settings?.generationPlatformConfig?.().activePlatform ?? "mock";
  }

  function resolveActivePlatform(): GenerationPlatform | undefined {
    if (injectedPlatform !== undefined) return injectedPlatform;
    const configured = resolveConfiguredPlatformId();
    if (configured === "dreamina") {
      return dreaminaGenerationPlatform;
    }
    if (configured === "libtv") {
      return libtvGenerationPlatform !== undefined && hasValidLibTvSettings() ? libtvGenerationPlatform : undefined;
    }
    return mockGenerationPlatform;
  }

  function resolvePlatformForReceipt(persistedPlatform?: string): GenerationPlatform | undefined {
    if (injectedPlatform !== undefined) return injectedPlatform;
    if (persistedPlatform === "dreamina") {
      return dreaminaGenerationPlatform;
    }
    if (persistedPlatform === "libtv") {
      return libtvGenerationPlatform;
    }
    if (persistedPlatform === "mock") {
      return mockGenerationPlatform;
    }
    return resolveActivePlatform();
  }

  const taskTargetPlatforms = new Map<string, string>();
  const generationPollIntervalMs = options.generationPollIntervalMs;
  const exportDraftGenerator = options.exportDraftGenerator ?? createRealJianyingDraftGenerator();

  const readWriteMode = options.readWriteMode ?? options.settings?.writeMode.bind(options.settings) ?? (() => "approval" as WriteMode);
  const readAiAutoGenerate = options.readAiAutoGenerate ?? options.settings?.aiAutoGenerate.bind(options.settings) ?? (() => false);
  const readAiAutoGenerateLimits =
    options.readAiAutoGenerateLimits
    ?? options.settings?.aiAutoGenerateLimits.bind(options.settings)
    ?? (() => ({ ...DEFAULT_AI_AUTO_GENERATE_LIMITS }));
  const readGlobalConcurrency =
    options.globalConcurrencyLimit
    ?? (options.settings ? () => options.settings!.generationConcurrency() : undefined);

  const concurrencyPolicy =
    options.concurrencyPolicy
    ?? createConcurrencyPolicy(readGlobalConcurrency === undefined ? {} : { globalLimit: readGlobalConcurrency });
  const scheduler: TaskScheduler = createTaskScheduler({ policy: concurrencyPolicy });
  const projectionResults = new Map<string, ProjectionReceipt>();
  const observeProjection = (receipt: ProjectionReceipt): void => { projectionResults.set(receipt.path, receipt); };
  const facts = await createGenerationFacts(projectRoot, observeProjection, { readWriteMode });

  const failureModalityOf = (category: BatchItem["category"]): "image" | "video" =>
    category === "video" ? "video" : "image";

  async function noteStreakSuccess(item: BatchItem): Promise<void> {
    if (readWriteMode() === "readonly") return;
    await recordGenerationSuccess({
      projectRoot,
      shotId: canonicalMediaObjectId(item.objectId),
      modality: failureModalityOf(item.category),
    }).catch(() => undefined);
  }

  async function noteStreakFailure(
    item: BatchItem,
    errorCode: string,
    summary: string,
    taskId: string,
    httpStatus?: number,
  ): Promise<void> {
    if (readWriteMode() === "readonly") return;
    await recordGenerationFailure({
      projectRoot,
      shotId: canonicalMediaObjectId(item.objectId),
      modality: failureModalityOf(item.category),
      errorCode,
      summary,
      taskId,
      ...(httpStatus === undefined ? {} : { httpStatus }),
    }).catch(() => undefined);
  }

  let projectionQueue = Promise.resolve();
  let closed = false;
  let closePromise: Promise<void> | null = null;
  async function persistTaskRecord(line: TaskRecordLine): Promise<void> {
    if (readWriteMode() === "readonly") return;
    await withProjectWriteLock(projectRoot, async () => {
      if (readWriteMode() === "readonly") return;
      await appendTaskRecord(projectRoot, line, { repairTrailingPartial: true });
    });
    const work = projectionQueue.then(async () => {
      if (readWriteMode() === "readonly") return;
      observeProjection(await rebuildTaskProjection(projectRoot));
    });
    projectionQueue = work.catch(() => undefined);
    await projectionQueue;
  }

  const index = new Map<string, IndexEntry>();
  const resumable: string[] = [];
  const writes = new Map<string, Promise<void>>();
  const rateLimitAttempts = new Map<string, number>();
  const platformConsecutiveNetworkErrors = new Map<string, number>();
  const dispatchedDraftKeys = new Set<string>();

  function draftLockKeyOf(providerId: string, canvasId: string, draftNodeId: string): string {
    return `${providerId.trim().toLowerCase()}::${canvasId.trim()}::${draftNodeId.trim()}`;
  }

  function recordDispatchedDraftFromTask(task: TaskRecordLine): void {
    const extra = task.generation?.item.extraParams;
    const draftNodeId = typeof extra?.draftNodeId === "string" ? extra.draftNodeId.trim() : "";
    if (!draftNodeId) return;
    const providerId = task.platformReceipt?.platform ?? task.targetPlatform ?? task.generation?.item.platform ?? "";
    const canvasId = typeof extra?.canvasId === "string" ? extra.canvasId.trim() : "";
    dispatchedDraftKeys.add(draftLockKeyOf(providerId, canvasId, draftNodeId));
  }

  /* -------- 重启重放：读记录（纯只读容错坏行与尾部残片）→ 折叠索引 → 未完结任务安全处置 -------- */
  const { lines, corruptLineCount: initialCorruptLines } = await readTaskRecords(projectRoot);
  let tasksCorruptLines = initialCorruptLines;
  for (const line of lines) {
    if (!isFoldableLine(line)) {
      tasksCorruptLines += 1;
      console.warn("[tasks.jsonl] 已跳过结构不完整或字段类型异常的任务记录行");
      continue;
    }
    const existing = index.get(line.id);
    if (existing === undefined) {
      index.set(line.id, { firstAt: line.at, last: line });
    } else {
      existing.last = line;
    }
  }
  for (const entry of index.values()) {
    recordDispatchedDraftFromTask(entry.last);
  }
  for (const record of facts.batches.values()) {
    if (record.authorization === undefined) continue;
    const items = record.snapshot.items.flatMap((item, itemIndex) => Array.from({ length: item.count }, () => ({ item, itemIndex })));
    for (const [position, id] of record.authorization.taskIds.entries()) {
      if (index.has(id) || items[position] === undefined) continue;
      const { item, itemIndex } = items[position]!;
      const at = record.authorization.authorizedAt;
      const estimatedAmount = item.estimatedCredits ?? (record.snapshot.id.startsWith("ext-") ? 0 : 10);
      const itemDraftNodeId = typeof item.extraParams?.draftNodeId === "string" ? item.extraParams.draftNodeId.trim() : "";
      const itemCanvasId = typeof item.extraParams?.canvasId === "string" ? item.extraParams.canvasId.trim() : "";
      const idempotencyKey =
        itemDraftNodeId.length > 0
          ? computeDraftIdempotencyKey(item.platform, itemCanvasId, itemDraftNodeId)
          : computeBatchIdempotencyKey({
              batchId: record.snapshot.id,
              ordinal: position + 1,
              objectId: item.objectId,
              category: item.category,
              purpose: item.purpose,
              model: item.model,
              prompt: item.prompt,
              duration: item.duration,
              aspect: item.aspect,
              resolution: item.resolution,
              modeType: item.modeType,
              references: item.references,
              attemptNumber: 1,
            });
      const line: TaskRecordLine = {
        id,
        at,
        type: "generation",
        state: "queued",
        lifecycleState: "queued",
        authorizedBy: record.authorization.authorizedBy,
        targetPlatform: item.platform,
        idempotencyKey,
        stages: initialGenerationStages(),
        generation: {
          batchId: record.snapshot.id,
          snapshotFingerprint: record.snapshot.fingerprint,
          ordinal: position + 1,
          itemIndex,
          item,
          estimatedAmount,
          ...(item.pricingUpdatedAt === undefined ? {} : { pricingUpdatedAt: item.pricingUpdatedAt }),
          concurrencyLimit: record.snapshot.concurrencyLimit,
          idempotencyKey,
        },
      };
      index.set(id, { firstAt: at, last: line });
      recordDispatchedDraftFromTask(line);
    }
  }

  function validBinding(task: TaskRecordLine): boolean {
    const binding = task.generation;
    if (binding === undefined) return false;
    const record = facts.batches.get(binding.batchId);
    if (
      record?.authorization === undefined
      || snapshotFingerprint(record.snapshot) !== record.snapshot.fingerprint
      || binding.snapshotFingerprint !== record.snapshot.fingerprint
      || task.authorizedBy !== record.authorization.authorizedBy
    ) {
      return false;
    }
    const items = record.snapshot.items.flatMap((item, itemIndex) => Array.from({ length: item.count }, () => ({ item, itemIndex })));
    const expected = items[binding.ordinal - 1];
    if (expected === undefined) return false;
    const expectedCost = expected.item.estimatedCredits ?? binding.estimatedAmount;
    return (
      record.authorization.taskIds.length === items.length
      && record.authorization.taskIds[binding.ordinal - 1] === task.id
      && expected.itemIndex === binding.itemIndex
      && JSON.stringify(expected.item) === JSON.stringify(binding.item)
      && binding.estimatedAmount === expectedCost
      && binding.concurrencyLimit === record.snapshot.concurrencyLimit
    );
  }

  for (const entry of index.values()) {
    if (entry.last.state === "finished") continue;
    // paused-for-auth / paused-stale 本就处于暂停态，重启后保留暂停态不自动重跑。
    if (entry.last.lifecycleState === "paused-for-auth" || entry.last.lifecycleState === "paused-stale") {
      continue;
    }
    const binding = entry.last.generation;
    const receipt = entry.last.platformReceipt;
    const trusted = validBinding(entry.last);
    const archived = !trusted || binding === undefined || receipt === undefined
      ? undefined
      : await inspectArchivedGeneration(projectRoot, entry.last.id, requestFromBinding(binding, entry.last.authorizedBy ?? ""), receipt);
    if (entry.last.cancelRequested && archived === undefined) {
      const flag = entry.last.platformReceipt === undefined ? "cancelled" : "abandoned";
      entry.last = {
        ...entry.last,
        at: new Date().toISOString(),
        state: "finished",
        lifecycleState: flag,
        flags: addFlag(entry.last.flags, flag),
        progressHint: flag === "abandoned" ? "重启保留放弃跟踪：平台继续运行，本端不再轮询下载。" : "重启保留提交前撤队。",
        result: { ok: false, error: { code: flag === "abandoned" ? "generation-abandoned" : "task-cancelled", message: "用户取消意图已落盘，重启后不恢复执行。" } },
      };
      await persistTaskRecord(entry.last);
      continue;
    }
    const hasCompletedCheckpoint = archived !== undefined;
    const resumePlatform = receipt === undefined ? undefined : resolvePlatformForReceipt(receipt.platform);
    const resumePlatformVerified = resumePlatform !== undefined
      && resumePlatform.platformId === receipt!.platform
      && (resumePlatform.platformId === "libtv"
        ? (injectedPlatform !== undefined ? true : hasValidLibTvSettings())
        : resumePlatform.platformId === "dreamina"
          ? true
          : resumePlatform.listJobs().some((job) => job.platformTaskId === receipt!.platformTaskId && job.submittedAt === receipt!.submittedAt));
    if (
      !hasCompletedCheckpoint
      && trusted
      && binding !== undefined
      && receipt !== undefined
      && entry.last.checkpoint?.mediaVersion !== undefined
      && JSON.stringify(entry.last.checkpoint.receipt) === JSON.stringify(receipt)
      && resumePlatformVerified
    ) {
      entry.last = { ...entry.last, state: "queued", lifecycleState: "queued", progressHint: "平台受理证据已核对，沿原任务续传，不重新提交。" };
      resumable.push(entry.last.id);
      continue;
    }
    const recovery = entry.last.type !== "generation"
      ? undefined
      : hasCompletedCheckpoint
        ? ("completed-from-checkpoint" as const)
        : !trusted || entry.last.platformReceipt === undefined
          ? ("reauthorization-required" as const)
          : ("accepted-interrupted" as const);
    const interruptedLine: TaskRecordLine = {
      at: new Date().toISOString(),
      id: entry.last.id,
      type: entry.last.type,
      state: "finished",
      lifecycleState: hasCompletedCheckpoint ? "succeeded" : "interrupted",
      flags: hasCompletedCheckpoint ? entry.last.flags : addFlag(entry.last.flags, "interrupted"),
      ...(entry.last.authorizedBy === undefined ? {} : { authorizedBy: entry.last.authorizedBy }),
      ...(entry.last.generation === undefined ? {} : { generation: entry.last.generation }),
      ...(entry.last.targetPlatform === undefined ? {} : { targetPlatform: entry.last.targetPlatform }),
      ...(entry.last.platformReceipt === undefined ? {} : { platformReceipt: entry.last.platformReceipt }),
      ...(entry.last.checkpoint === undefined ? {} : { checkpoint: entry.last.checkpoint }),
      ...(entry.last.idempotencyKey === undefined ? {} : { idempotencyKey: entry.last.idempotencyKey }),
      ...(entry.last.cdnUrl === undefined ? {} : { cdnUrl: entry.last.cdnUrl }),
      ...(entry.last.initiator === undefined ? {} : { initiator: entry.last.initiator }),
      ...(entry.last.conversationId === undefined ? {} : { conversationId: entry.last.conversationId }),
      ...(entry.last.continuationBatchId === undefined ? {} : { continuationBatchId: entry.last.continuationBatchId }),
      ...(recovery === undefined ? {} : { recovery }),
      stages: hasCompletedCheckpoint ? initialGenerationStages().map((stage) => ({ ...stage, status: "done" as const })) : entry.last.stages ?? [],
      progressHint: hasCompletedCheckpoint
        ? "归档结果已落盘，已从完整检查点恢复为完成。"
        : recovery === "accepted-interrupted"
          ? "平台已受理；本端未安全恢复轮询，任务标记为中断且不会自动重试。"
          : recovery === "reauthorization-required"
            ? "原授权或提交检查点无法核验；保留已有受理事实，需要重新授权，本端不会自动重新提交。"
            : "应用重启时任务未完成，已标记为中断。",
      ...(hasCompletedCheckpoint
        ? { result: { ok: true as const, data: archived } }
        : recovery === undefined
          ? { result: entry.last.result }
          : {
              result: {
                ok: false as const,
                error: {
                  code: recovery === "reauthorization-required" ? "generation-reauthorization-required" : "generation-interrupted",
                  message: recovery === "reauthorization-required"
                    ? "原授权或提交检查点无法核验，需要重新授权；已有平台受理事实保留，不自动重新提交。"
                    : "平台已受理，但缺少安全续传证据，本端标记中断且不自动重试；平台任务可能继续运行。",
                },
              },
            }),
    };
    try {
      await persistTaskRecord(interruptedLine);
    } catch {
      // 保留内存态标记。
    }
    entry.last = interruptedLine;
  }

  for (const entry of index.values()) {
    if (entry.last.type !== "generation" || entry.last.generation === undefined) continue;
    try {
      const row = taskLedgerRow(viewOf(entry), entry.last.generation);
      if (readWriteMode() !== "readonly" && JSON.stringify(facts.ledger.get(entry.last.id)) !== JSON.stringify(row)) {
        await facts.append({ kind: "ledger", row });
      }
    } catch (error: unknown) {
      console.warn(
        `[tasks.jsonl] 跳过无法对账账本的异常任务 ${entry.last.id}：`,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  const suppressDropIds = new Set<string>();
  const pauseIntents = new Map<string, { lifecycleState: TaskLifecycleState; pauseReason: TaskPauseReason; hint: string }>();
  const pendingDropPromises = new Set<Promise<void>>();

  async function appendLine(id: string, patch: Partial<TaskRecordLine>): Promise<void> {
    const write = (writes.get(id) ?? Promise.resolve()).then(() => writeLine(id, patch));
    writes.set(id, write.catch(() => undefined));
    await write;
  }

  async function writeLine(id: string, patch: Partial<TaskRecordLine>): Promise<void> {
    const entry = index.get(id);
    if (entry === undefined) return;
    const last = entry.last;
    if (patch.cancelRequested === true && last.state === "finished") return;
    if (patch.state === "queued" && last.state === "finished") return;
    const mergedFlags = mergeFlags(last.flags, patch.flags);
    const resolvedFlags =
      patch.lifecycleState === "succeeded"
        ? mergedFlags?.filter((flag) => flag !== "interrupted")
        : mergedFlags;
    const line: TaskRecordLine = {
      at: new Date().toISOString(),
      id,
      type: last.type,
      state: patch.state ?? last.state,
      flags: resolvedFlags && resolvedFlags.length > 0 ? resolvedFlags : undefined,
      authorizedBy: patch.authorizedBy ?? last.authorizedBy,
      generation: patch.generation ?? last.generation,
      targetPlatform: patch.targetPlatform ?? last.targetPlatform,
      platformReceipt: patch.platformReceipt ?? last.platformReceipt,
      checkpoint: patch.checkpoint ?? last.checkpoint,
      cancelRequested: patch.cancelRequested ?? last.cancelRequested,
      recovery: "recovery" in patch ? patch.recovery : last.recovery,
      lifecycleState: patch.lifecycleState ?? last.lifecycleState,
      failureClass: "failureClass" in patch ? patch.failureClass : last.failureClass,
      pauseReason: "pauseReason" in patch ? patch.pauseReason : last.pauseReason,
      idempotencyKey: patch.idempotencyKey ?? last.idempotencyKey,
      cdnUrl: patch.cdnUrl ?? last.cdnUrl,
      initiator: patch.initiator ?? last.initiator,
      conversationId: patch.conversationId ?? last.conversationId,
      continuationBatchId: patch.continuationBatchId ?? last.continuationBatchId,
      pricingUpdatedAt: patch.pricingUpdatedAt ?? last.pricingUpdatedAt,
      actualCredits: patch.actualCredits ?? last.actualCredits,
      retriedByTaskId: patch.retriedByTaskId ?? last.retriedByTaskId,
      stages: patch.stages ?? last.stages,
      progressHint: patch.progressHint ?? last.progressHint,
      result: patch.result ?? last.result,
    };
    if (readWriteMode() === "readonly") {
      // 只读保护模式下严格零落盘，但允许已在途任务在内存中收敛至终态，防止僵尸 running 占位锁死配额或体检。
      entry.last =
        line.state === "finished"
          ? {
              ...line,
              progressHint: line.progressHint
                ? `${line.progressHint}（当前处于只读保护模式，终态仅在内存中收敛，未写入磁盘）`
                : "当前处于只读保护模式，终态仅在内存中收敛，未写入磁盘。",
            }
          : line;
      return;
    }
    await persistTaskRecord(line);
    entry.last = line;
    if (line.type === "generation" && line.generation !== undefined) {
      await facts.append({ kind: "ledger", row: taskLedgerRow(viewOf(entry), line.generation) });
    }
  }

  async function finalizeCancelled(id: string, beforeStart: boolean): Promise<void> {
    await appendLine(id, {
      state: "finished",
      lifecycleState: "cancelled",
      flags: ["cancelled"],
      progressHint: beforeStart ? "任务在开始执行前被取消。" : "任务在执行中被取消（取消在阶段边界生效）。",
      result: {
        ok: false,
        error: {
          code: "task-cancelled",
          message: beforeStart ? "任务在开始执行前被取消。" : "任务在执行中被取消（取消在阶段边界生效）。",
        },
      },
    });
  }

  async function finalizeAbandoned(id: string, platformTaskId: string): Promise<void> {
    await appendLine(id, {
      state: "finished",
      lifecycleState: "abandoned",
      flags: ["abandoned"],
      progressHint: `任务在提交平台后被取消跟踪（平台任务 ${platformTaskId}），本端不再轮询与下载。`,
      result: {
        ok: false,
        error: {
          code: "generation-abandoned",
          message: `任务在提交平台后被取消跟踪（平台任务 ${platformTaskId}）。平台侧任务将继续运行，本端不再轮询与下载、不归档素材；如需结果请重新发起生成。`,
        },
      },
    });
  }

  function handleSchedulerDrop(id: string): void {
    if (closed) return;
    if (suppressDropIds.has(id) || pauseIntents.has(id)) return;
    const entry = index.get(id);
    if (entry === undefined || entry.last.state === "finished") return;
    if (entry.last.lifecycleState === "paused-for-auth" || entry.last.lifecycleState === "paused-stale") return;
    const dropPromise = finalizeCancelled(id, true)
      .catch(() => undefined)
      .finally(() => {
        pendingDropPromises.delete(dropPromise);
      });
    pendingDropPromises.add(dropPromise);
  }

  async function pauseSiblingQueuedTasks(batchId: string, excludingTaskId: string, lifecycleState: TaskLifecycleState, pauseReason: TaskPauseReason, hint: string): Promise<void> {
    for (const entry of index.values()) {
      if (entry.last.id === excludingTaskId) continue;
      if (entry.last.generation?.batchId !== batchId) continue;
      if (entry.last.state !== "queued" || entry.last.platformReceipt !== undefined) continue;
      if (entry.last.lifecycleState === "paused-for-auth" || entry.last.lifecycleState === "paused-stale") continue;
      const tid = entry.last.id;
      suppressDropIds.add(tid);
      let outcome: ReturnType<typeof scheduler.requestCancel>;
      try {
        outcome = scheduler.requestCancel(tid);
      } finally {
        suppressDropIds.delete(tid);
      }
      if (outcome === "running") {
        pauseIntents.set(tid, { lifecycleState, pauseReason, hint });
        continue;
      }
      if (index.get(tid)?.last.state === "finished") continue;
      await appendLine(tid, {
        state: "queued",
        lifecycleState,
        pauseReason,
        recovery: "reauthorization-required",
        progressHint: hint,
      });
    }
  }

  function inFlightHealthCheck(): boolean {
    for (const entry of index.values()) {
      if (entry.last.type === "health-check" && entry.last.state !== "finished") return true;
    }
    return false;
  }

  function taskHistoryRows(): TaskView[] {
    return [...index.values()].map(viewOf);
  }

  async function enqueueGeneration(
    binding: BatchTaskBinding,
    authorizedBy: string,
    id: string,
    meta?: { initiator?: TaskInitiator; conversationId?: string; continuationBatchId?: string },
  ): Promise<TaskView> {
    const now = new Date().toISOString();
    const idempotencyKey = binding.idempotencyKey ?? computeBatchIdempotencyKey({
      batchId: binding.batchId,
      ordinal: binding.ordinal,
      objectId: binding.item.objectId,
      category: binding.item.category,
      purpose: binding.item.purpose,
      model: binding.item.model,
      prompt: binding.item.prompt,
      duration: binding.item.duration,
      aspect: binding.item.aspect,
      resolution: binding.item.resolution,
      modeType: binding.item.modeType,
      references: binding.item.references,
      attemptNumber: binding.attemptNumber ?? 1,
    });
    const enrichedBinding: BatchTaskBinding = { ...binding, idempotencyKey };
    const targetPlatform = binding.item.platform;
    taskTargetPlatforms.set(id, targetPlatform);
    const line: TaskRecordLine = {
      at: now,
      id,
      type: "generation",
      state: "queued",
      lifecycleState: "queued",
      flags: [],
      authorizedBy,
      generation: enrichedBinding,
      targetPlatform,
      idempotencyKey,
      ...(enrichedBinding.pricingUpdatedAt === undefined ? {} : { pricingUpdatedAt: enrichedBinding.pricingUpdatedAt }),
      initiator: meta?.initiator ?? "creator",
      ...(meta?.conversationId === undefined ? {} : { conversationId: meta.conversationId }),
      ...(meta?.continuationBatchId === undefined ? {} : { continuationBatchId: meta.continuationBatchId }),
      stages: initialGenerationStages(),
      progressHint: "已签发幂等键并落盘排队，等待调度执行。",
    };
    await persistTaskRecord(line);
    const entry: IndexEntry = { firstAt: now, last: line };
    index.set(id, entry);
    return viewOf(entry);
  }

  function scheduleGeneration(binding: BatchTaskBinding, authorizedBy: string, id: string, resume = false): void {
    const request = requestFromBinding(binding, authorizedBy);
    const existing = index.get(id)?.last;
    const requestedPlatformHint =
      existing?.platformReceipt?.platform ?? existing?.targetPlatform ?? taskTargetPlatforms.get(id) ?? binding.item.platform;
    const prePlatform = resolvePlatformForReceipt(requestedPlatformHint);
    const prePlatformKey = prePlatform?.platformId ?? requestedPlatformHint;
    taskTargetPlatforms.set(id, prePlatformKey);
    scheduler.submit(
      id,
      "network-parallel",
      async (signal) => {
        const current = index.get(id);
        if (current === undefined || current.last.state === "finished" || current.last.cancelRequested) return;
        if (current.last.lifecycleState === "paused-for-auth" || current.last.lifecycleState === "paused-stale") return;
        const initialPauseIntent = pauseIntents.get(id);
        if (initialPauseIntent !== undefined && current.last.platformReceipt === undefined) {
          pauseIntents.delete(id);
          await appendLine(id, {
            state: "queued",
            lifecycleState: initialPauseIntent.lifecycleState,
            pauseReason: initialPauseIntent.pauseReason,
            recovery: "reauthorization-required",
            progressHint: initialPauseIntent.hint,
          });
          return;
        }
        const targetPlatformHint =
          current.last.platformReceipt?.platform ?? current.last.targetPlatform ?? taskTargetPlatforms.get(id) ?? binding.item.platform;
        const activeTaskPlatform = resolvePlatformForReceipt(targetPlatformHint);
        if (
          activeTaskPlatform === undefined
          || (targetPlatformHint === "libtv" && injectedPlatform === undefined && !hasValidLibTvSettings())
        ) {
          await appendLine(id, {
            state: "finished",
            lifecycleState: "failed",
            failureClass: "remote-failed",
            result: {
              ok: false,
              error: {
                code: "generation-platform-not-ready",
                message: `目标生成平台「${targetPlatformHint}」当前未就绪或未挂载，已拒绝降级执行模拟任务。`,
                failureClass: "remote-failed",
              },
            },
          });
          return;
        }
        const activePlatformKey = activeTaskPlatform.platformId;
        taskTargetPlatforms.set(id, activePlatformKey);
        if (current.last.targetPlatform !== activePlatformKey) {
          await appendLine(id, { targetPlatform: activePlatformKey });
        }
        let settledNormally = false;
        try {
          if (signal.aborted) throw new TaskCancelledError();
          await appendLine(id, { state: "running", lifecycleState: "running", progressHint: "开始执行。" });
          try {
            if (!validBinding(current.last)) throw new Error("任务绑定与原批次授权不一致。");
            await verifyReferences(projectRoot, binding.item.references);
          } catch (error) {
            await appendLine(id, {
              state: "finished",
              lifecycleState: "paused-stale",
              pauseReason: "upstream-changed",
              recovery: "reauthorization-required",
              result: {
                ok: false,
                error: {
                  code: "generation-authorization-stale",
                  message: `授权清单失效，必须重新授权：${error instanceof Error ? error.message : String(error)}`,
                },
              },
            });
            settledNormally = true;
            return;
          }

          // 确保幂等键与发单前状态已通过 fsync 落盘后再触碰平台 submit。
          if (!current.last.idempotencyKey && binding.idempotencyKey) {
            await appendLine(id, { idempotencyKey: binding.idempotencyKey });
          }

          const result = await runGeneration({
            projectRoot,
            taskId: id,
            request,
            signal,
            platform: activeTaskPlatform,
            ...(resume && current.last.checkpoint !== undefined ? { resume: current.last.checkpoint } : {}),
            onStageUpdate: (stages: TaskStage[], progressHint: string) =>
              appendLine(id, { state: "running", lifecycleState: "running", stages: stages.map((stage) => ({ ...stage })), progressHint }),
            onPlatformReceipt: (receipt) =>
              appendLine(id, {
                platformReceipt: receipt,
                ...(receipt.cdnUrl === undefined ? {} : { cdnUrl: receipt.cdnUrl }),
                ...(receipt.actualCredits === undefined ? {} : { actualCredits: receipt.actualCredits }),
                progressHint: `平台已受理：${receipt.platformTaskId}`,
              }),
            onRemoteReady: (info) =>
              appendLine(id, {
                platformReceipt: info.receipt,
                checkpoint: {
                  ...(index.get(id)?.last.checkpoint ?? {}),
                  receipt: info.receipt,
                },
                ...(info.cdnUrl === undefined ? {} : { cdnUrl: info.cdnUrl }),
                ...(info.actualCredits === undefined ? {} : { actualCredits: info.actualCredits }),
                progressHint: "平台已出图并锁存直链，正在保存到本地…",
              }),
            onCheckpoint: (checkpoint) => appendLine(id, { checkpoint }),
            ...(generationPollIntervalMs === undefined ? {} : { pollIntervalMs: generationPollIntervalMs }),
          });

          platformConsecutiveNetworkErrors.set(activePlatformKey, 0);

          if (result.ok) {
            await appendLine(id, {
              state: "finished",
              lifecycleState: "succeeded",
              failureClass: undefined,
              pauseReason: undefined,
              result,
              ...(result.data.cdnUrl === undefined ? {} : { cdnUrl: result.data.cdnUrl }),
              ...(result.data.actualCredits === undefined ? {} : { actualCredits: result.data.actualCredits }),
            });
            await noteStreakSuccess(binding.item);
            settledNormally = true;
            return;
          }

          const errCode = result.error.code;
          const failureClass: GenerationFailureClass = result.error.failureClass
            ?? (errCode === "local-save-failed" ? "local-save-failed" : errCode === "remote-unknown" ? "remote-unknown" : "remote-failed");

          if (errCode === "generation-payment-failed") {
            await appendLine(id, {
              state: "finished",
              lifecycleState: "failed",
              failureClass: "remote-failed",
              result,
            });
            await pauseSiblingQueuedTasks(
              binding.batchId,
              id,
              "paused-for-auth",
              "balance-insufficient",
              "检测到账户余额不足，已自动暂停同批其余待发单任务。",
            );
            await noteStreakFailure(binding.item, errCode, result.error.message, id);
            settledNormally = true;
            return;
          }

          if (errCode === "generation-network-error") {
            const streak = (platformConsecutiveNetworkErrors.get(activePlatformKey) ?? 0) + 1;
            platformConsecutiveNetworkErrors.set(activePlatformKey, streak);
            await appendLine(id, {
              state: "finished",
              lifecycleState: "failed",
              failureClass: "remote-unknown",
              result,
            });
            if (streak >= 3) {
              await pauseSiblingQueuedTasks(
                binding.batchId,
                id,
                "paused-for-auth",
                "network-offline",
                "平台网络连续断开，已暂停同批其余待发单任务，网络恢复后可继续。",
              );
            }
            await noteStreakFailure(binding.item, "network-timeout", result.error.message, id);
            settledNormally = true;
            return;
          }

          await appendLine(id, {
            state: "finished",
            lifecycleState: "failed",
            failureClass,
            ...(result.error.cdnUrl === undefined ? {} : { cdnUrl: result.error.cdnUrl }),
            ...(result.error.idempotencyKey === undefined ? {} : { idempotencyKey: result.error.idempotencyKey }),
            result,
          });
          await noteStreakFailure(binding.item, errCode, result.error.message, id);
          settledNormally = true;
        } catch (error: unknown) {
          if (error instanceof GenerationAuthExpiredError) {
            await appendLine(id, {
              state: "queued",
              lifecycleState: "paused-for-auth",
              pauseReason: "auth-expired",
              recovery: "reauthorization-required",
              progressHint: error.message,
              result: { ok: false, error: { code: "generation-auth-expired", message: error.message, failureClass: "remote-unknown" } },
            });
            await pauseSiblingQueuedTasks(
              binding.batchId,
              id,
              "paused-for-auth",
              "auth-expired",
              "平台返回 401 鉴权失效，已暂停整批其余待发单任务；请重新登录后恢复。",
            );
            await noteStreakFailure(binding.item, "401", error.message, id, 401);
            settledNormally = true;
          } else if (error instanceof GenerationRateLimitError) {
            const latestBeforeRetry = index.get(id)?.last;
            const hasReceipt = latestBeforeRetry?.platformReceipt !== undefined;
            const attempts = (rateLimitAttempts.get(id) ?? 0) + 1;
            rateLimitAttempts.set(id, attempts);
            if (attempts <= 4 && (!hasReceipt || latestBeforeRetry.checkpoint?.mediaVersion !== undefined)) {
              const backoffMs = Math.min(5_000, error.retryAfterMs * 2 ** (attempts - 1));
              scheduler.notePlatformCooldown(activePlatformKey, backoffMs);
              await appendLine(id, {
                state: "queued",
                lifecycleState: "queued",
                progressHint: hasReceipt
                  ? `平台触发限流（${error.platformCode ?? error.httpStatus}），冷却退避 ${backoffMs}ms 后沿原任务续传追踪…`
                  : `平台触发限流（${error.platformCode ?? error.httpStatus}），冷却退避 ${backoffMs}ms 后按原幂等键重试…`,
              });
              const latestAfterWait = index.get(id)?.last;
              const retryPauseIntent = pauseIntents.get(id);
              if (retryPauseIntent !== undefined && !hasReceipt) {
                pauseIntents.delete(id);
                await appendLine(id, {
                  state: "queued",
                  lifecycleState: retryPauseIntent.lifecycleState,
                  pauseReason: retryPauseIntent.pauseReason,
                  recovery: "reauthorization-required",
                  progressHint: retryPauseIntent.hint,
                });
                settledNormally = true;
              } else if (signal.aborted || latestAfterWait?.cancelRequested) {
                if (hasReceipt) {
                  await finalizeAbandoned(id, latestAfterWait?.platformReceipt?.platformTaskId ?? latestBeforeRetry?.platformReceipt?.platformTaskId ?? id);
                } else {
                  await finalizeCancelled(id, true);
                }
                settledNormally = true;
              } else {
                scheduleGeneration(binding, authorizedBy, id, hasReceipt);
                settledNormally = true;
              }
            } else {
              const exhaustedFailureClass: GenerationFailureClass = hasReceipt ? "remote-unknown" : "remote-failed";
              const taskIdempotencyKey = latestBeforeRetry?.idempotencyKey ?? binding.idempotencyKey;
              await appendLine(id, {
                state: "finished",
                lifecycleState: "failed",
                failureClass: exhaustedFailureClass,
                result: {
                  ok: false,
                  error: {
                    code: "generation-rate-limited",
                    message: hasReceipt
                      ? `平台已受理任务但追踪时持续限流，已终止并禁止自动重下新单，请使用「重查远端」确认结果：${error.message}`
                      : `平台持续限流，已暂停重试：${error.message}`,
                    failureClass: exhaustedFailureClass,
                    ...(taskIdempotencyKey === undefined ? {} : { idempotencyKey: taskIdempotencyKey }),
                  },
                },
              });
              await noteStreakFailure(binding.item, "generation-rate-limited", error.message, id, error.httpStatus);
              settledNormally = true;
            }
          } else if (error instanceof GenerationSubmissionUncertainError) {
            await appendLine(id, {
              state: "finished",
              lifecycleState: "submission-uncertain",
              failureClass: "remote-unknown",
              recovery: "accepted-interrupted",
              ...(error.idempotencyKey === undefined ? {} : { idempotencyKey: error.idempotencyKey }),
              progressHint: "发单响应失联：已锁定原幂等键，禁止重复下单；点击「重查远端」可安全确认结果。",
              result: {
                ok: false,
                error: {
                  code: "generation-submission-uncertain",
                  message: error.message,
                  failureClass: "remote-unknown",
                  ...(error.idempotencyKey === undefined ? {} : { idempotencyKey: error.idempotencyKey }),
                },
              },
            });
            settledNormally = true;
          } else if (error instanceof TaskAbandonedError) {
            await finalizeAbandoned(id, error.platformTaskId);
            settledNormally = true;
          } else if (signal.aborted && current.last.platformReceipt !== undefined) {
            await finalizeAbandoned(id, current.last.platformReceipt.platformTaskId);
            settledNormally = true;
          } else if (error instanceof TaskCancelledError || signal.aborted) {
            const pauseIntent = pauseIntents.get(id);
            if (pauseIntent !== undefined && index.get(id)?.last.platformReceipt === undefined) {
              pauseIntents.delete(id);
              await appendLine(id, {
                state: "queued",
                lifecycleState: pauseIntent.lifecycleState,
                pauseReason: pauseIntent.pauseReason,
                recovery: "reauthorization-required",
                progressHint: pauseIntent.hint,
              });
            } else {
              await finalizeCancelled(id, false);
            }
            settledNormally = true;
          } else {
            const message = error instanceof Error ? error.message : String(error);
            await appendLine(id, {
              state: "finished",
              lifecycleState: "failed",
              failureClass: "remote-failed",
              result: { ok: false, error: { code: "generation-failed", message: `生成执行失败：${message}`, failureClass: "remote-failed" } },
            });
            await noteStreakFailure(binding.item, "generation-failed", message, id);
            settledNormally = true;
          }
        } finally {
          pauseIntents.delete(id);
          // 无论何种意外路径退出，绝不留下既不在排队也不在收尾状态的僵尸 running 记录。
          const latest = index.get(id)?.last;
          if (!settledNormally && latest !== undefined && latest.state === "running") {
            await appendLine(id, {
              state: "finished",
              lifecycleState: "failed",
              failureClass: "remote-unknown",
              progressHint: "执行通道异常结束，已保底收尾防止僵尸占位。",
              result: { ok: false, error: { code: "generation-aborted-unexpectedly", message: "执行异常终止，请核查任务状态。", failureClass: "remote-unknown" } },
            }).catch(() => undefined);
          }
        }
      },
      {
        platformId: prePlatformKey,
        userLimit: binding.concurrencyLimit,
        batchId: binding.batchId,
        onDrop: () => handleSchedulerDrop(id),
      },
    );
  }

  for (const id of resumable) {
    const task = index.get(id)!.last;
    scheduleGeneration(task.generation!, task.authorizedBy!, id, true);
  }

  const authorizing = new Set<string>();
  const retryingTaskIds = new Set<string>();
  const redownloadingTaskIds = new Set<string>();
  const recheckingTaskIds = new Set<string>();

  async function prepareGenerationBatch(input: unknown): Promise<StructuredToolResult<BatchSnapshot>> {
    return prepareBatchInternal(input, false);
  }

  async function prepareAiPreviewSnapshot(input: unknown): Promise<StructuredToolResult<BatchSnapshot>> {
    return prepareBatchInternal(input, true);
  }

  async function prepareBatchInternal(input: unknown, allowInternalOver50: boolean): Promise<StructuredToolResult<BatchSnapshot>> {
    try {
      const cap = readGlobalConcurrency?.();
      const configuredPlatformId = resolveConfiguredPlatformId();
      const libtvReady =
        injectedPlatform?.platformId === "libtv"
        || (libtvGenerationPlatform !== undefined && hasValidLibTvSettings());
      const defaultBatchPlatform: "mock" | "libtv" | "dreamina" =
        configuredPlatformId === "dreamina"
          ? "dreamina"
          : resolveActivePlatform()?.platformId === "libtv"
            ? "libtv"
            : "mock";
      const snapshot = prepareSnapshot(input, cap, {
        allowInternalOver50,
        defaultPlatform: defaultBatchPlatform,
      });
      if (snapshot.items.some((item) => item.platform === "dreamina")) {
        return {
          ok: false,
          error: {
            code: "dreamina-batch-not-supported",
            message: "即梦生成涉及实时报价与积分上限确认，请回到对应创作步骤通过报价确认弹窗发起。",
          },
        };
      }
      if (snapshot.items.some((item) => item.platform === "libtv") && (configuredPlatformId !== "libtv" || !libtvReady)) {
        return {
          ok: false,
          error: {
            code: "generation-platform-not-ready",
            message: "当前未启用或未就绪 LibTV 真实平台（请先在「应用设置 → 画面生成平台」切换为 LibTV 并配齐凭据），拒绝生成真实平台预览。",
          },
        };
      }
      const tree = await buildContentTree(projectRoot);

      // 第 5 步视频门禁：第 4 步存在关键帧且未全部审核通过时默认拦截（除非 0 关键帧或显式 skipKeyframeGate=true）。
      const keyframeGate = await inspectStep4KeyframeGate(
        projectRoot,
        snapshot.items,
        snapshot.skipKeyframeGate === true || snapshot.items.every((item) => item.skipKeyframeGate === true),
      );
      if (!keyframeGate.passed) {
        return {
          ok: false,
          error: { code: "keyframe-review-required", message: keyframeGate.message ?? "第 4 步关键帧尚未全部审核通过。" },
        };
      }

      for (const item of snapshot.items) {
        const shotId = canonicalMediaObjectId(item.objectId);
        const shot = tree.shots.find((entry) => entry.shotId === shotId);
        if (shot !== undefined && shot.storyboards.length === 0) {
          throw new Error(`镜头 ${shotId} 还没有分镜；补齐第一段分镜前不能进入生成。`);
        }
        if (shot !== undefined && item.category === "video") {
          const problem = validateVideoItemAgainstShot(item, shot);
          if (problem !== null) throw new Error(problem);
          const duration = shotCreativeDuration(shot.document, shot.storyboards.map((storyboard) => storyboard.document));
          if (duration.complete) {
            item.sourceFingerprint = await shotSourceFingerprint(projectRoot, shot, {
              model: item.model,
              resolution: item.resolution,
              aspect: item.aspect,
              duration: item.duration,
            });
          }
        }
      }
      snapshot.fingerprint = snapshotFingerprint(snapshot);
      for (const item of snapshot.items) await verifyReferences(projectRoot, item.references);
      await facts.append({ kind: "batch", record: { snapshot } });
      return { ok: true, data: structuredClone(snapshot) };
    } catch (error: unknown) {
      return { ok: false, error: { code: "generation-batch-invalid", message: error instanceof Error ? error.message : String(error) } };
    }
  }

  async function authorizeGenerationBatch(input: {
    authorized: boolean;
    authorizedBy: string;
    snapshot: BatchSnapshot;
    initiator?: TaskInitiator;
    conversationId?: string;
    continuationBatchId?: string;
    consumeParentSnapshot?: boolean;
    onBeforeEnqueue?: (authorized: {
      batchId: string;
      authorizationId: string;
      authorizedBy: string;
      authorizedAt: string;
      taskIds: string[];
    }) => Promise<void>;
  }): Promise<StructuredToolResult<{ batchId: string; authorizationId: string; tasks: TaskView[] }>> {
    if (closed) {
      return { ok: false, error: { code: "task-manager-closed", message: "项目会话正在关闭，已停止发起新任务。" } };
    }
    if (input.authorized !== true || typeof input.authorizedBy !== "string" || input.authorizedBy.trim().length === 0) {
      return { ok: false, error: { code: "generate-unauthorized", message: "批量生成必须先确认整批授权并填写授权人。" } };
    }
    if (readWriteMode() === "readonly") {
      return { ok: false, error: { code: "readonly-mode-forbidden", message: "当前处于只读保护模式，禁止发起批量生成。" } };
    }
    const supplied = structuredClone(input.snapshot);
    if (supplied.totalCount > 50) {
      return {
        ok: false,
        error: { code: "batch-limit-exceeded", message: "单批授权提交上限为 50 项，超出请改用「先做前 2 条」分批续做。" },
      };
    }
    const parentBatchId =
      input.consumeParentSnapshot === true
      && input.continuationBatchId !== undefined
      && input.continuationBatchId !== supplied.id
        ? input.continuationBatchId
        : undefined;
    const record = facts.batches.get(supplied?.id);
    const parentRecord = parentBatchId !== undefined ? facts.batches.get(parentBatchId) : undefined;
    if (
      record === undefined
      || record.authorization !== undefined
      || authorizing.has(supplied.id)
      || (parentBatchId !== undefined && (parentRecord === undefined || parentRecord.authorization !== undefined || authorizing.has(parentBatchId)))
      || snapshotFingerprint(supplied) !== supplied.fingerprint
      || record.snapshot.fingerprint !== supplied.fingerprint
      || JSON.stringify(record.snapshot) !== JSON.stringify(supplied)
    ) {
      return { ok: false, error: { code: "generation-authorization-stale", message: "授权清单已变化、未准备或已使用，必须重新预览并授权。" } };
    }

    const configuredPlatformId = resolveConfiguredPlatformId();
    if (configuredPlatformId === "dreamina") {
      return {
        ok: false,
        error: {
          code: "dreamina-batch-not-supported",
          message: "当前已切换至即梦平台，批量授权不支持直接提交即梦，请重新使用即梦报价弹窗确认。",
        },
      };
    }
    const currentPlatformId: "mock" | "libtv" = resolveActivePlatform()?.platformId === "libtv" ? "libtv" : "mock";
    if (record.snapshot.items.some((item) => item.platform !== currentPlatformId)) {
      return {
        ok: false,
        error: {
          code: "generation-authorization-stale",
          message: "生成平台已切换，请重新预览再确认。",
        },
      };
    }

    authorizing.add(supplied.id);
    if (parentBatchId !== undefined) authorizing.add(parentBatchId);
    const created: TaskView[] = [];
    const taskIds: string[] = [];
    try {
      let tree: Awaited<ReturnType<typeof buildContentTree>>;
      try {
        tree = await buildContentTree(projectRoot);
      } catch (error: unknown) {
        return {
          ok: false,
          error: {
            code: "generation-authorization-stale",
            message: `正式镜头当前读取失败：${error instanceof Error ? error.message : String(error)}；请重新读取分镜并重新预览。`,
          },
        };
      }
      for (const item of record.snapshot.items) {
        if (item.category !== "video" || item.sourceFingerprint === undefined) continue;
        const shotId = canonicalMediaObjectId(item.objectId);
        const shot = tree.shots.find((entry) => entry.shotId === shotId);
        if (shot === undefined) {
          return { ok: false, error: { code: "generation-authorization-stale", message: `正式镜头 ${shotId} 当前不可定位；请重新读取分镜后重新预览。` } };
        }
        let currentFingerprint: string;
        try {
          currentFingerprint = await shotSourceFingerprint(projectRoot, shot, {
            model: item.model,
            resolution: item.resolution,
            aspect: item.aspect,
            duration: item.duration,
          });
        } catch (error: unknown) {
          return {
            ok: false,
            error: {
              code: "generation-authorization-stale",
              message: `正式镜头 ${shotId} 的源文件当前读取失败：${error instanceof Error ? error.message : String(error)}；请重新读取分镜并重新预览。`,
            },
          };
        }
        if (currentFingerprint !== item.sourceFingerprint) {
          return {
            ok: false,
            error: { code: "generation-authorization-stale", message: "正式镜头或上游素材/参数在预览后发生变化；请重新预览授权。" },
          };
        }
        const problem = validateVideoItemAgainstShot(item, shot);
        if (problem !== null) return { ok: false, error: { code: "generation-authorization-stale", message: problem } };
      }

      try {
        for (const item of record.snapshot.items) await verifyReferences(projectRoot, item.references);
        const bindings: BatchTaskBinding[] = [];
        record.snapshot.items.forEach((item, itemIndex) => {
          for (let count = 0; count < item.count; count++) {
            const ordinal = bindings.length + 1;
            const idempotencyKey = computeBatchIdempotencyKey({
              batchId: supplied.id,
              ordinal,
              objectId: item.objectId,
              category: item.category,
              purpose: item.purpose,
              model: item.model,
              prompt: item.prompt,
              duration: item.duration,
              aspect: item.aspect,
              resolution: item.resolution,
              modeType: item.modeType,
              references: item.references,
              attemptNumber: 1,
            });
            bindings.push({
              batchId: supplied.id,
              snapshotFingerprint: supplied.fingerprint,
              itemIndex,
              ordinal,
              item: structuredClone(item),
              estimatedAmount: item.estimatedCredits ?? 10,
              ...(item.pricingUpdatedAt === undefined ? {} : { pricingUpdatedAt: item.pricingUpdatedAt }),
              concurrencyLimit: supplied.concurrencyLimit,
              idempotencyKey,
              attemptNumber: 1,
            });
          }
        });
        taskIds.push(...bindings.map(() => randomUUID()));
        const latestRecord = facts.batches.get(supplied.id);
        const latestParentRecord = parentBatchId !== undefined ? facts.batches.get(parentBatchId) : undefined;
        if (
          latestRecord === undefined
          || latestRecord.authorization !== undefined
          || (parentBatchId !== undefined && (latestParentRecord === undefined || latestParentRecord.authorization !== undefined))
        ) {
          return { ok: false, error: { code: "generation-authorization-stale", message: "授权清单已变化、未准备或已使用，必须重新预览并授权。" } };
        }
        const authorization = { authorizedBy: input.authorizedBy.trim(), authorizedAt: new Date().toISOString(), taskIds };
        if (input.onBeforeEnqueue !== undefined) {
          try {
            await input.onBeforeEnqueue({
              batchId: supplied.id,
              authorizationId: supplied.fingerprint,
              authorizedBy: authorization.authorizedBy,
              authorizedAt: authorization.authorizedAt,
              taskIds: [...taskIds],
            });
          } catch (error: unknown) {
            return {
              ok: false,
              error: {
                code: "generation-authorization-stale",
                message: error instanceof Error ? error.message : String(error),
              },
            };
          }
        }
        await facts.append({ kind: "batch", record: { ...latestRecord, authorization } });
        if (parentBatchId !== undefined && latestParentRecord !== undefined) {
          await facts.append({
            kind: "batch",
            record: {
              ...latestParentRecord,
              authorization: { authorizedBy: authorization.authorizedBy, authorizedAt: authorization.authorizedAt, taskIds },
            },
          });
        }
        for (const [position, binding] of bindings.entries()) {
          created.push(
            await enqueueGeneration(binding, authorization.authorizedBy, taskIds[position]!, {
              initiator: input.initiator,
              conversationId: input.conversationId,
              continuationBatchId: input.continuationBatchId,
            }),
          );
        }
        for (const task of created) {
          const binding = index.get(task.id)!.last.generation!;
          await facts.append({ kind: "ledger", row: taskLedgerRow(task, binding) });
        }
        for (const [position, binding] of bindings.entries()) {
          scheduleGeneration(binding, authorization.authorizedBy, taskIds[position]!);
        }
        return { ok: true, data: { batchId: supplied.id, authorizationId: supplied.fingerprint, tasks: created } };
      } catch (error: unknown) {
        for (const id of taskIds) {
          if (index.has(id) && index.get(id)!.last.state !== "finished") {
            await appendLine(id, {
              state: "finished",
              lifecycleState: "interrupted",
              flags: ["interrupted"],
              recovery: "reauthorization-required",
              result: { ok: false, error: { code: "generation-batch-enqueue-failed", message: "整批未完整入队，未提交平台，需要重新授权。" } },
              progressHint: "整批未完整入队，未提交平台，需要重新授权。",
            });
          }
        }
        return { ok: false, error: { code: "generation-batch-enqueue-failed", message: error instanceof Error ? error.message : String(error) } };
      }
    } finally {
      authorizing.delete(supplied.id);
      if (parentBatchId !== undefined) authorizing.delete(parentBatchId);
    }
  }

  async function redownloadTask(taskId: string): Promise<StructuredToolResult<TaskView>> {
    if (readWriteMode() === "readonly") {
      return { ok: false, error: { code: "write-mode-readonly", message: "当前处于只读保护模式，禁止补下载写入项目文件。" } };
    }
    if (closed) {
      return { ok: false, error: { code: "task-manager-closed", message: "任务管理器已关闭，无法执行补下载。" } };
    }
    const entry = index.get(taskId);
    if (entry === undefined) {
      return { ok: false, error: { code: "task-not-found", message: `任务不存在：${taskId}` } };
    }
    const last = entry.last;
    if (last.type !== "generation" || last.generation === undefined) {
      return { ok: false, error: { code: "redownload-not-supported", message: "仅支持对生成任务执行补下载。" } };
    }
    if (last.state === "running" || (last.state === "queued" && last.lifecycleState === "queued")) {
      return { ok: false, error: { code: "invalid-task-state", message: "任务仍在排队或运行中，请等待结束后再补下载。" } };
    }
    if (redownloadingTaskIds.has(taskId)) {
      return { ok: false, error: { code: "redownload-in-flight", message: "该任务正在补下载中，请勿重复操作。" } };
    }
    const cdnUrl = last.cdnUrl ?? last.platformReceipt?.cdnUrl;
    const receipt = last.platformReceipt;
    if (!cdnUrl || receipt === undefined) {
      return { ok: false, error: { code: "redownload-unavailable", message: "该任务缺少已确认的远端下载直链，无法直接补下载。" } };
    }

    const req = requestFromBinding(last.generation, last.authorizedBy ?? "补下载");
    const prevSummary = last.result?.ok ? (last.result.data as { version?: number; candidate?: number; fileName?: string }) : undefined;
    const existingMediaVersion = last.checkpoint?.mediaVersion ?? prevSummary?.version;
    const requestedRedownloadPlatform = receipt.platform ?? last.targetPlatform ?? taskTargetPlatforms.get(taskId);
    const redownloadPlatform = resolvePlatformForReceipt(requestedRedownloadPlatform);
    if (redownloadPlatform === undefined) {
      return {
        ok: false,
        error: {
          code: "generation-platform-not-ready",
          message: `原任务所属生成平台（${requestedRedownloadPlatform ?? "未知"}）当前未就绪，无法执行补下载（严禁回退为本地模拟）。`,
        },
      };
    }
    redownloadingTaskIds.add(taskId);
    return new Promise<StructuredToolResult<TaskView>>((resolve) => {
      let settled = false;
      const finish = (outcome: StructuredToolResult<TaskView>): void => {
        if (settled) return;
        settled = true;
        redownloadingTaskIds.delete(taskId);
        resolve(outcome);
      };
      scheduler.submit(
        `${taskId}-redownload-${randomUUID().slice(0, 6)}`,
        "lightweight-poll",
        async (signal) => {
          try {
            const result = await redownloadGenerationArtifact({
              projectRoot,
              taskId,
              request: req,
              platform: redownloadPlatform,
              receipt,
              cdnUrl,
              signal,
              ...(existingMediaVersion === undefined ? {} : { existingMediaVersion }),
              ...(prevSummary?.candidate === undefined ? {} : { existingCandidate: prevSummary.candidate }),
              ...(prevSummary?.fileName === undefined ? {} : { existingFileName: prevSummary.fileName }),
            });
            if (result.ok) {
              await appendLine(taskId, {
                state: "finished",
                lifecycleState: "succeeded",
                failureClass: undefined,
                checkpoint: {
                  receipt,
                  ...(result.data.version > 0 ? { mediaVersion: result.data.version } : {}),
                  summary: result.data,
                },
                progressHint: "已通过免费补下载重新保存并归档。",
                result,
              });
              await noteStreakSuccess(last.generation!.item);
              finish({ ok: true, data: viewOf(index.get(taskId)!) });
            } else {
              await appendLine(taskId, {
                state: "finished",
                lifecycleState: "failed",
                failureClass: "local-save-failed",
                progressHint: result.error.message,
                result,
              });
              await noteStreakFailure(last.generation!.item, "local-save-failed", result.error.message, taskId);
              finish({ ok: false, error: result.error });
            }
          } catch (error: unknown) {
            finish({
              ok: false,
              error: {
                code: "redownload-failed",
                message: `补下载失败请稍后再试：${error instanceof Error ? error.message : String(error)}`,
              },
            });
          }
        },
        {
          onDrop: () =>
            finish({
              ok: false,
              error: { code: "task-manager-closed", message: "任务管理器已关闭，补下载任务已取消。" },
            }),
        },
      );
    });
  }

  function resolveTaskLookupContext(task: TaskRecordLine): GenerationLookupContext {
    const extra = task.generation?.item.extraParams;
    const batchRecord = task.generation ? facts.batches.get(task.generation.batchId) : undefined;
    const batchItemExtra = batchRecord?.snapshot.items[task.generation?.itemIndex ?? 0]?.extraParams;
    const canvasId =
      (typeof extra?.canvasId === "string" && extra.canvasId.trim().length > 0 ? extra.canvasId.trim() : undefined)
      ?? (typeof batchItemExtra?.canvasId === "string" && batchItemExtra.canvasId.trim().length > 0
        ? batchItemExtra.canvasId.trim()
        : undefined);
    const nodeId =
      (typeof extra?.draftNodeId === "string" && extra.draftNodeId.trim().length > 0
        ? extra.draftNodeId.trim()
        : undefined)
      ?? (typeof batchItemExtra?.draftNodeId === "string" && batchItemExtra.draftNodeId.trim().length > 0
        ? batchItemExtra.draftNodeId.trim()
        : undefined);
    return {
      projectRoot,
      ...(canvasId === undefined ? {} : { canvasId }),
      ...(nodeId === undefined ? {} : { nodeId }),
      ...(task.platformReceipt?.platformTaskId ? { platformTaskId: task.platformReceipt.platformTaskId } : {}),
    };
  }

  async function recheckRemoteTask(taskId: string): Promise<StructuredToolResult<TaskView>> {
    if (readWriteMode() === "readonly") {
      return { ok: false, error: { code: "write-mode-readonly", message: "当前处于只读保护模式，禁止重查远端并写入任务或归档文件。" } };
    }
    if (closed) {
      return { ok: false, error: { code: "task-manager-closed", message: "任务管理器已关闭，无法执行重查远端。" } };
    }
    const entry = index.get(taskId);
    if (entry === undefined) {
      return { ok: false, error: { code: "task-not-found", message: `任务不存在：${taskId}` } };
    }
    const last = entry.last;
    if (last.type !== "generation" || last.generation === undefined) {
      return { ok: false, error: { code: "recheck-not-supported", message: "仅支持对生成任务核查远端状态。" } };
    }
    if (last.state === "running" || (last.state === "queued" && last.lifecycleState === "queued") || last.lifecycleState === "succeeded") {
      return {
        ok: false,
        error: {
          code: "invalid-task-state",
          message:
            last.lifecycleState === "succeeded"
              ? "任务已成功归档，禁止重查远端覆盖已完成记录。"
              : "任务仍在排队或运行中，请等待结束后再核查远端状态。",
        },
      };
    }
    if (recheckingTaskIds.has(taskId)) {
      return { ok: false, error: { code: "recheck-in-flight", message: "该任务正在核查远端状态中，请勿重复操作。" } };
    }
    const idempotencyKey = last.idempotencyKey ?? last.generation.idempotencyKey;
    const persistedPlatform =
      last.platformReceipt?.platform
      ?? last.targetPlatform
      ?? taskTargetPlatforms.get(taskId)
      ?? last.generation.item.platform;
    const recheckPlatform = resolvePlatformForReceipt(persistedPlatform);
    if (recheckPlatform === undefined || (persistedPlatform === "dreamina" && recheckPlatform.platformId !== "dreamina")) {
      return {
        ok: false,
        error: {
          code: "generation-platform-not-ready",
          message: `目标平台（${persistedPlatform}）当前未挂载或未就绪，无法核查远端任务状态（严禁回退为本地模拟）。`,
        },
      };
    }
    const lookupContext = resolveTaskLookupContext(last);

    recheckingTaskIds.add(taskId);
    return new Promise<StructuredToolResult<TaskView>>((resolve) => {
      let settled = false;
      const finish = (outcome: StructuredToolResult<TaskView>): void => {
        if (settled) return;
        settled = true;
        recheckingTaskIds.delete(taskId);
        resolve(outcome);
      };
      scheduler.submit(
        `${taskId}-recheck-${randomUUID().slice(0, 6)}`,
        "lightweight-poll",
        async (signal) => {
          try {
            let remoteSnapshot = undefined;
            let definitiveIdempotencyMiss = false;
            if (idempotencyKey && recheckPlatform.lookupByIdempotencyKey) {
              const found = await recheckPlatform.lookupByIdempotencyKey(idempotencyKey, signal, lookupContext);
              if (found.found && found.snapshot) {
                remoteSnapshot = found.snapshot;
              } else if (!found.found) {
                definitiveIdempotencyMiss = true;
              }
            }
            if (remoteSnapshot === undefined && last.platformReceipt?.platformTaskId && (recheckPlatform.platformId !== "mock" || !idempotencyKey)) {
              remoteSnapshot = await recheckPlatform.poll(last.platformReceipt.platformTaskId, signal);
            }

            if (remoteSnapshot === undefined) {
              const nextFailureClass: GenerationFailureClass =
                definitiveIdempotencyMiss && last.platformReceipt === undefined ? "remote-failed" : "remote-unknown";
              await appendLine(taskId, {
                state: "finished",
                lifecycleState: "failed",
                failureClass: nextFailureClass,
                progressHint: "远端未查到对应幂等键记录，可由创作者确认后重新下新单。",
                result: {
                  ok: false,
                  error: { code: "remote-not-found", message: "平台未检索到该幂等键订单。", failureClass: nextFailureClass },
                },
              });
              finish({ ok: true, data: viewOf(index.get(taskId)!) });
              return;
            }

            if (remoteSnapshot.status === "completed") {
              const receipt = {
                platform: recheckPlatform.platformId,
                platformTaskId: remoteSnapshot.platformTaskId,
                submittedAt: remoteSnapshot.submittedAt,
                ...(remoteSnapshot.cdnUrl === undefined ? {} : { cdnUrl: remoteSnapshot.cdnUrl }),
                ...(remoteSnapshot.actualCredits === undefined ? {} : { actualCredits: remoteSnapshot.actualCredits }),
              };
              await appendLine(taskId, {
                platformReceipt: receipt,
                ...(remoteSnapshot.cdnUrl === undefined ? {} : { cdnUrl: remoteSnapshot.cdnUrl }),
                ...(remoteSnapshot.actualCredits === undefined ? {} : { actualCredits: remoteSnapshot.actualCredits }),
              });
              if (remoteSnapshot.cdnUrl) {
                const req = requestFromBinding(last.generation!, last.authorizedBy ?? "重查恢复");
                const prevSummary = last.result?.ok ? (last.result.data as { version?: number; candidate?: number; fileName?: string }) : undefined;
                const existingMediaVersion = last.checkpoint?.mediaVersion ?? prevSummary?.version;
                const dlResult = await redownloadGenerationArtifact({
                  projectRoot,
                  taskId,
                  request: req,
                  platform: recheckPlatform,
                  receipt,
                  cdnUrl: remoteSnapshot.cdnUrl,
                  signal,
                  ...(existingMediaVersion === undefined ? {} : { existingMediaVersion }),
                  ...(prevSummary?.candidate === undefined ? {} : { existingCandidate: prevSummary.candidate }),
                  ...(prevSummary?.fileName === undefined ? {} : { existingFileName: prevSummary.fileName }),
                });
                await appendLine(taskId, {
                  state: "finished",
                  lifecycleState: dlResult.ok ? "succeeded" : "failed",
                  ...(dlResult.ok
                    ? {
                        failureClass: undefined,
                        pauseReason: undefined,
                        recovery: "completed-from-checkpoint" as const,
                        checkpoint: {
                          receipt,
                          ...(dlResult.data.version > 0 ? { mediaVersion: dlResult.data.version } : {}),
                          summary: dlResult.data,
                        },
                      }
                    : { failureClass: "local-save-failed" }),
                  progressHint: dlResult.ok ? "已按原幂等键反查到远端产出并保存归档。" : dlResult.error.message,
                  result: dlResult,
                });
                if (dlResult.ok) {
                  await noteStreakSuccess(last.generation!.item);
                } else {
                  await noteStreakFailure(last.generation!.item, "local-save-failed", dlResult.error.message, taskId);
                }
              } else {
                await appendLine(taskId, {
                  state: "finished",
                  lifecycleState: "failed",
                  failureClass: "remote-unknown",
                  progressHint: "平台返回任务已完成，但缺少可下载直链，请稍后再次重查或联系平台确认。",
                  result: {
                    ok: false,
                    error: {
                      code: "remote-missing-url",
                      message: "平台返回任务已完成，但缺少可下载直链。",
                      failureClass: "remote-unknown",
                    },
                  },
                });
              }
              finish({ ok: true, data: viewOf(index.get(taskId)!) });
              return;
            }

            if (remoteSnapshot.status === "payment-failed" || remoteSnapshot.status === "failed") {
              const errCode = remoteSnapshot.status === "payment-failed" ? "generation-payment-failed" : "generation-remote-failed";
              await appendLine(taskId, {
                state: "finished",
                lifecycleState: "failed",
                failureClass: "remote-failed",
                progressHint: remoteSnapshot.message ?? "远端核查返回失败。",
                result: { ok: false, error: { code: errCode, message: remoteSnapshot.message ?? "远端核查确认失败。", failureClass: "remote-failed" } },
              });
              await noteStreakFailure(last.generation!.item, errCode, remoteSnapshot.message ?? "远端核查确认失败。", taskId);
              finish({ ok: true, data: viewOf(index.get(taskId)!) });
              return;
            }

            const discoveredReceipt =
              last.platformReceipt === undefined && remoteSnapshot.platformTaskId
                ? {
                    platform: recheckPlatform.platformId,
                    platformTaskId: remoteSnapshot.platformTaskId,
                    submittedAt: remoteSnapshot.submittedAt,
                    ...(remoteSnapshot.cdnUrl === undefined ? {} : { cdnUrl: remoteSnapshot.cdnUrl }),
                    ...(remoteSnapshot.actualCredits === undefined ? {} : { actualCredits: remoteSnapshot.actualCredits }),
                  }
                : undefined;
            await appendLine(taskId, {
              ...(discoveredReceipt === undefined ? {} : { platformReceipt: discoveredReceipt }),
              progressHint: `远端状态仍为「${remoteSnapshot.status}」，稍后可再次核查。`,
            });
            finish({ ok: true, data: viewOf(index.get(taskId)!) });
          } catch (error: unknown) {
            finish({
              ok: false,
              error: {
                code: "recheck-failed",
                message: `重查失败请稍后再试（原任务状态已保留）：${error instanceof Error ? error.message : String(error)}`,
              },
            });
          }
        },
        {
          onDrop: () =>
            finish({
              ok: false,
              error: { code: "task-manager-closed", message: "任务管理器已关闭，重查远端任务已取消。" },
            }),
        },
      );
    });
  }

  async function retryFailedTask(
    taskId: string,
    options?: { confirmed?: boolean; authorizedBy?: string },
  ): Promise<StructuredToolResult<TaskView>> {
    if (readWriteMode() === "readonly") {
      return { ok: false, error: { code: "write-mode-readonly", message: "当前处于只读保护模式，禁止重跑生成任务。" } };
    }
    const entry = index.get(taskId);
    if (entry === undefined) {
      return { ok: false, error: { code: "task-not-found", message: `任务不存在：${taskId}` } };
    }
    const last = entry.last;
    if (last.type !== "generation" || last.generation === undefined) {
      return { ok: false, error: { code: "retry-not-supported", message: "仅支持对失败的生成任务重新入队。" } };
    }
    if (last.lifecycleState === "submission-uncertain" || last.failureClass === "remote-unknown") {
      return {
        ok: false,
        error: {
          code: "recheck-required-before-retry",
          message: "发单状态尚未核清前严禁重下新单，请先使用「重查远端」按原幂等键确认结果。",
        },
      };
    }
    if (last.failureClass === "local-save-failed") {
      if (last.cdnUrl ?? last.platformReceipt?.cdnUrl) {
        return redownloadTask(taskId);
      }
      const rechecked = await recheckRemoteTask(taskId);
      if (rechecked.ok && rechecked.data.state === "finished" && rechecked.data.lifecycleState === "succeeded") {
        return rechecked;
      }
      return {
        ok: false,
        error: {
          code: "redownload-unavailable",
          message: "该任务处于本地保存失败，严禁重下新单扣费；请先核查远端直链后执行补下载。",
        },
      };
    }
    if (last.state !== "finished" || last.lifecycleState !== "failed") {
      return {
        ok: false,
        error: {
          code: "retry-not-allowed",
          message: "只有已终结且确认失败的生成任务才允许单条重跑；排队中、运行中、已暂停或已成功的任务严禁重复下单。",
        },
      };
    }
    const retryErrCode = last.result?.ok === false ? last.result.error.code : undefined;
    const isConfirmedTerminalFailure =
      retryErrCode === "generation-payment-failed" || retryErrCode === "generation-remote-failed";
    if (last.platformReceipt !== undefined && (last.failureClass !== "remote-failed" || !isConfirmedTerminalFailure)) {
      return {
        ok: false,
        error: {
          code: "recheck-required-before-retry",
          message: "该任务已受理但失败原因未确认为远端失败，请先核查远端结果，严禁直接重下新单。",
        },
      };
    }
    if (last.retriedByTaskId !== undefined) {
      return {
        ok: false,
        error: {
          code: "retry-already-submitted",
          message: `该失败任务已重跑过（新任务 ${last.retriedByTaskId}），禁止对同一失败记录重复下单扣费。`,
        },
      };
    }

    const originalPlatform =
      last.platformReceipt?.platform
      ?? last.targetPlatform
      ?? taskTargetPlatforms.get(taskId)
      ?? last.generation.item.platform;
    if (originalPlatform === "dreamina") {
      return {
        ok: false,
        error: {
          code: "dreamina-retry-requires-requote",
          message: "即梦生成任务必须先重新核对实时报价并确认积分上限，不可直接静默重试；请回到原创作步骤重新报价后再确认生成。",
        },
      };
    }

    const normalizedOriginalPlatform = typeof originalPlatform === "string" ? originalPlatform.trim().toLowerCase() : "";
    const isPaidRealPlatform = normalizedOriginalPlatform.length > 0 && normalizedOriginalPlatform !== "mock";
    if (isPaidRealPlatform && options?.confirmed !== true) {
      return {
        ok: false,
        error: {
          code: "retry-confirmation-required",
          message: "真实付费平台任务重试可能再次扣除积分，必须先由创作者二次确认后再重新提交。",
        },
      };
    }

    if (retryingTaskIds.has(taskId)) {
      return {
        ok: false,
        error: {
          code: "retry-in-flight",
          message: "该失败任务正在重试提交中，请勿重复操作。",
        },
      };
    }
    retryingTaskIds.add(taskId);
    try {
      const prepared = await prepareGenerationBatch({
        items: [{
          objectId: last.generation.item.objectId,
          category: last.generation.item.category,
          purpose: last.generation.item.purpose,
          prompt: last.generation.item.prompt,
          count: 1,
          duration: last.generation.item.duration,
          aspect: last.generation.item.aspect,
          resolution: last.generation.item.resolution,
          modeType: last.generation.item.modeType,
          platform: last.generation.item.platform,
          model: last.generation.item.model,
          scenario: last.generation.item.scenario,
          references: last.generation.item.references,
          ...(last.generation.item.extraParams === undefined ? {} : { extraParams: last.generation.item.extraParams }),
          ...(last.generation.item.skipKeyframeGate === undefined ? {} : { skipKeyframeGate: last.generation.item.skipKeyframeGate }),
          ...(last.generation.item.targetOutputDir === undefined ? {} : { targetOutputDir: last.generation.item.targetOutputDir }),
        }],
        concurrencyLimit: last.generation.concurrencyLimit,
      });
      if (!prepared.ok) return prepared;
      if (prepared.data.items.some((item) => item.platform !== "mock") && options?.confirmed !== true) {
        return {
          ok: false,
          error: {
            code: "retry-confirmation-required",
            message: "真实付费平台任务重试可能再次扣除积分，必须先由创作者二次确认后再重新提交。",
          },
        };
      }
      const resolvedAuthorizedBy = options?.authorizedBy?.trim() || last.authorizedBy || "单条失败重试";
      const authorized = await authorizeGenerationBatch({
        authorized: true,
        authorizedBy: resolvedAuthorizedBy,
        snapshot: prepared.data,
        initiator: last.initiator,
        conversationId: last.conversationId,
        continuationBatchId: last.continuationBatchId,
      });
      if (!authorized.ok) return authorized;
      const newTask = authorized.data.tasks[0]!;
      await markTaskRetried(taskId, newTask.id);
      return { ok: true, data: newTask };
    } finally {
      retryingTaskIds.delete(taskId);
    }
  }

  async function markTaskRetried(sourceTaskId: string, newTaskId: string): Promise<void> {
    if (readWriteMode() === "readonly") return;
    if (index.get(sourceTaskId) === undefined) return;
    await appendLine(sourceTaskId, { retriedByTaskId: newTaskId });
  }

  async function pauseStaleBatchTasks(reason = "上游分镜/设定/素材已变动，已暂停等待重新确认"): Promise<number> {
    if (readWriteMode() === "readonly") return 0;
    let pausedCount = 0;
    for (const entry of index.values()) {
      if (entry.last.type !== "generation") continue;
      if (entry.last.state !== "queued" || entry.last.platformReceipt !== undefined) continue;
      if (entry.last.lifecycleState === "paused-stale") continue;
      const tid = entry.last.id;
      suppressDropIds.add(tid);
      let outcome: ReturnType<typeof scheduler.requestCancel>;
      try {
        outcome = scheduler.requestCancel(tid);
      } finally {
        suppressDropIds.delete(tid);
      }
      if (outcome === "running") {
        pauseIntents.set(tid, {
          lifecycleState: "paused-stale",
          pauseReason: "upstream-changed",
          hint: reason,
        });
        pausedCount += 1;
        continue;
      }
      if (index.get(tid)?.last.state === "finished") continue;
      await appendLine(tid, {
        state: "queued",
        lifecycleState: "paused-stale",
        pauseReason: "upstream-changed",
        recovery: "reauthorization-required",
        progressHint: reason,
      });
      pausedCount += 1;
    }
    return pausedCount;
  }

  function stripSensitiveExtraParams(raw: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
    if (!raw) return undefined;
    const clean = sanitizeExtraParams(raw);
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(clean)) {
      if (/(?:token|secret|password|cookie|signedurl|signed_url|authorization)/iu.test(key)) continue;
      if (key === "creditAuthorized" || key === "requiresConfirmation") continue;
      out[key] = value;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }

  async function resolveExtensionReferences(
    references: ExtensionGenerationDispatchInput["references"],
  ): Promise<Array<{ path: string; version: string; sha256: string; label?: string }>> {
    if (!references || references.length === 0) return [];
    const resolvedList: Array<{ path: string; version: string; sha256: string; label?: string }> = [];
    for (const ref of references) {
      const safe = await assertSafeProjectMediaReference(projectRoot, ref.path);
      const bytes = await readFile(safe.absPath);
      const actualSha = createHash("sha256").update(bytes).digest("hex");
      if (ref.sha256 && ref.sha256.trim().toLowerCase() !== actualSha) {
        throw new Error(`参考图内容已变化，请重新报价后再提交：${safe.relPath}`);
      }
      resolvedList.push({
        path: safe.relPath,
        version: ref.version?.trim() || "1",
        sha256: actualSha,
        ...(ref.label === undefined ? {} : { label: ref.label }),
      });
    }
    return resolvedList;
  }

  async function dispatchExtensionTask(input: ExtensionGenerationDispatchInput): Promise<StructuredToolResult<TaskView>> {
    if (closed) {
      return { ok: false, error: { code: "task-manager-closed", message: "项目会话正在关闭，已停止发起新任务。" } };
    }
    if (readWriteMode() === "readonly") {
      return { ok: false, error: { code: "write-mode-readonly", message: "当前处于只读保护模式，禁止发起生成任务。" } };
    }
    if (input.authorized !== true || typeof input.authorizedBy !== "string" || input.authorizedBy.trim().length === 0) {
      return { ok: false, error: { code: "generate-unauthorized", message: "生成任务必须先经创作者明确确认并填写授权人。" } };
    }
    if (input.category === "video" && input.purpose !== videoPurpose) {
      return { ok: false, error: { code: "invalid-input", message: `视频类素材的用途固定为「${videoPurpose}」。` } };
    }
    if (!isSafeMediaSegment(input.objectId) || !isSafeMediaSegment(input.purpose)) {
      return { ok: false, error: { code: "invalid-input", message: "objectId 与 purpose 必须是安全路径段（不含路径分隔符与特殊字符）。" } };
    }
    if (typeof input.prompt !== "string" || input.prompt.trim().length === 0) {
      return { ok: false, error: { code: "invalid-input", message: "提示词不能为空。" } };
    }

    let targetPlatform: GenerationPlatform;
    if (input.providerId === "dreamina") {
      if (dreaminaGenerationPlatform === undefined) {
        return { ok: false, error: { code: "generation-platform-not-ready", message: "即梦扩展平台尚未挂载，请先在设置中启用生成扩展。" } };
      }
      const extra = input.extraParams ?? {};
      const hasCeiling =
        typeof extra.approvedCreditCeiling === "number"
        && Number.isFinite(extra.approvedCreditCeiling)
        && extra.approvedCreditCeiling >= 0;
      if (!hasCeiling) {
        return {
          ok: false,
          error: {
            code: "dreamina-credit-approval-required",
            message: "即梦生成必须先报价并显式确认积分上限（approvedCreditCeiling，0 积分任务须传 0）后才可派发。",
          },
        };
      }
      targetPlatform = dreaminaGenerationPlatform;
    } else if (input.providerId === "libtv") {
      if (libtvGenerationPlatform === undefined || !hasValidLibTvSettings()) {
        return {
          ok: false,
          error: {
            code: "generation-platform-not-ready",
            message: "LibTV 平台未就绪：请先在应用设置中配齐 LibTV 地址与加密凭据。",
          },
        };
      }
      targetPlatform = libtvGenerationPlatform;
    } else if (input.providerId === "mock") {
      targetPlatform = mockGenerationPlatform;
    } else {
      return {
        ok: false,
        error: {
          code: "generation-platform-not-ready",
          message: `未知或未挂载的生成平台：${input.providerId}，禁止回退至本地模拟。`,
        },
      };
    }

    const mergedRawExtra: Record<string, unknown> = { ...(input.extraParams ?? {}) };
    if (input.canvasId && input.canvasId.trim().length > 0 && typeof mergedRawExtra.canvasId !== "string") {
      mergedRawExtra.canvasId = input.canvasId.trim();
    }
    if (input.quoteId && input.quoteId.trim().length > 0 && typeof mergedRawExtra.quoteId !== "string") {
      mergedRawExtra.quoteId = input.quoteId.trim();
    }
    if (
      typeof input.count === "number"
      && Number.isFinite(input.count)
      && Math.floor(input.count) >= 1
      && typeof mergedRawExtra.count !== "number"
    ) {
      mergedRawExtra.count = Math.floor(input.count);
    }
    const sanitizedExtra = stripSensitiveExtraParams(
      Object.keys(mergedRawExtra).length > 0 ? mergedRawExtra : undefined,
    );
    const effectiveCanvasId =
      input.canvasId?.trim()
      || (typeof sanitizedExtra?.canvasId === "string" ? sanitizedExtra.canvasId.trim() : "");
    const draftNodeId =
      typeof sanitizedExtra?.draftNodeId === "string" ? sanitizedExtra.draftNodeId.trim() : "";

    let resolvedRefs: Array<{ path: string; version: string; sha256: string; label?: string }>;
    try {
      resolvedRefs = await resolveExtensionReferences(input.references);
      await verifyReferences(
        projectRoot,
        resolvedRefs.map((ref) => ({ path: ref.path, version: ref.version, sha256: ref.sha256 })),
      );
    } catch (error: unknown) {
      return {
        ok: false,
        error: { code: "invalid-reference", message: error instanceof Error ? error.message : String(error) },
      };
    }

    const modelName = input.model?.trim() || (
      targetPlatform.platformId === "dreamina"
        ? (input.category === "video" ? "seedance_2.5" : "seedream_5.5")
        : (input.category === "video" ? DEFAULT_VIDEO_MODEL_KEY : DEFAULT_IMAGE_MODEL_KEY)
    );

    const isFreeformTarget =
      typeof input.targetOutputDir === "string"
      && input.targetOutputDir.replaceAll("\\", "/").replace(/\/+$/u, "") === "assets/library/drafts";

    // Step 4 关键帧审核门禁：第 4 步存在关键帧且未全部审核通过时，默认拦截视频生成（除非 0 关键帧或显式 skipKeyframeGate=true）
    const keyframeGate = await inspectStep4KeyframeGate(
      projectRoot,
      [{ objectId: input.objectId, category: input.category }],
      input.skipKeyframeGate === true || isFreeformTarget,
    );
    if (!keyframeGate.passed) {
      return {
        ok: false,
        error: {
          code: "keyframe-review-required",
          message: keyframeGate.message ?? "第 4 步关键帧尚未全部审核通过。",
        },
      };
    }

    // Step 5 分镜存在性 / 时长完整性 / 模型适配校验 + 源文件指纹计算
    let tree: Awaited<ReturnType<typeof buildContentTree>>;
    try {
      tree = await buildContentTree(projectRoot);
    } catch (error: unknown) {
      return {
        ok: false,
        error: {
          code: "generation-batch-invalid",
          message: `读取项目内容树失败：${error instanceof Error ? error.message : String(error)}`,
        },
      };
    }
    const shotId = canonicalMediaObjectId(input.objectId);
    const shot = isFreeformTarget ? undefined : tree.shots.find((entry) => entry.shotId === shotId);
    if (shot !== undefined && shot.storyboards.length === 0) {
      return {
        ok: false,
        error: {
          code: "generation-batch-invalid",
          message: `镜头 ${shotId} 还没有分镜；补齐第一段分镜前不能进入生成。`,
        },
      };
    }
    let sourceFingerprint: string | undefined;
    if (shot !== undefined && input.category === "video") {
      const duration = shotCreativeDuration(shot.document, shot.storyboards.map((storyboard) => storyboard.document));
      if (!duration.complete || duration.seconds === null) {
        return {
          ok: false,
          error: {
            code: "generation-batch-invalid",
            message: "本镜头分镜时长不完整，不能进入视频生成；请先补齐各段时长。",
          },
        };
      }
      if (targetPlatform.platformId !== "dreamina") {
        const problem = validateVideoItemAgainstShot(
          {
            category: input.category,
            model: modelName,
            ...(input.duration === undefined ? {} : { duration: input.duration }),
            ...(input.modeType === undefined ? {} : { modeType: input.modeType }),
            ...(sanitizedExtra === undefined ? {} : { extraParams: sanitizedExtra }),
          },
          shot,
        );
        if (problem !== null) {
          return { ok: false, error: { code: "generation-batch-invalid", message: problem } };
        }
      } else {
        const requestedSec = requestedVideoSeconds({
          ...(input.duration === undefined ? {} : { duration: input.duration }),
          ...(sanitizedExtra === undefined ? {} : { extraParams: sanitizedExtra }),
        });
        if (requestedSec !== null && requestedSec > 0) {
          const lower = modelName.toLowerCase();
          const validDreaminaDuration =
            lower.includes("1.0") ? (requestedSec === 5 || requestedSec === 10) : (requestedSec >= 4 && requestedSec <= 30);
          if (!validDreaminaDuration) {
            return {
              ok: false,
              error: {
                code: "generation-batch-invalid",
                message: `即梦模型「${modelName}」不支持 ${requestedSec} 秒生成时长。`,
              },
            };
          }
        }
      }
      sourceFingerprint = await shotSourceFingerprint(projectRoot, shot, {
        model: modelName,
        resolution: input.resolution,
        aspect: input.aspect,
        duration: input.duration,
      });
    }

    // 在所有前置门禁通过后，同步锁定 (providerId, canvasId, draftNodeId)，防止并发/跨重启重复派发扣费。
    let lockedDraftKey: string | null = null;
    if (draftNodeId.length > 0) {
      const draftLockKey = draftLockKeyOf(targetPlatform.platformId, effectiveCanvasId, draftNodeId);
      if (dispatchedDraftKeys.has(draftLockKey)) {
        return {
          ok: false,
          error: {
            code: "dreamina-quote-already-consumed",
            message: "该草稿节点已派发过生成任务，禁止重复派发扣费；请重新获取报价。",
          },
        };
      }
      dispatchedDraftKeys.add(draftLockKey);
      lockedDraftKey = draftLockKey;
    }

    const id = randomUUID();
    const batchId = `ext-${randomUUID().slice(0, 8)}`;
    const nowIso = new Date().toISOString();
    const idempotencyKey =
      draftNodeId.length > 0
        ? computeDraftIdempotencyKey(targetPlatform.platformId, effectiveCanvasId, draftNodeId)
        : computeBatchIdempotencyKey({
            batchId,
            ordinal: 1,
            objectId: input.objectId,
            category: input.category,
            purpose: input.purpose,
            model: modelName,
            prompt: input.prompt,
            duration: input.duration,
            aspect: input.aspect,
            resolution: input.resolution,
            modeType: input.modeType,
            references: resolvedRefs.map((ref) => ({ path: ref.path, version: ref.version, sha256: ref.sha256 })),
            attemptNumber: 1,
          });

    const resolvedPlatformName: BatchItem["platform"] =
      targetPlatform.platformId === "dreamina"
        ? "dreamina"
        : targetPlatform.platformId === "libtv"
          ? "libtv"
          : "mock";

    const bindingItem: BatchItem = {
      objectId: input.objectId,
      category: input.category,
      purpose: input.purpose,
      prompt: input.prompt,
      count: 1,
      ...(input.duration === undefined ? {} : { duration: input.duration }),
      ...(input.aspect === undefined ? {} : { aspect: input.aspect }),
      ...(input.resolution === undefined ? {} : { resolution: input.resolution }),
      ...(input.modeType === undefined ? {} : { modeType: input.modeType }),
      platform: resolvedPlatformName,
      model: modelName,
      scenario: "success",
      references: resolvedRefs.map((ref) => ({ path: ref.path, version: ref.version, sha256: ref.sha256 })),
      ...(sanitizedExtra === undefined ? {} : { extraParams: sanitizedExtra }),
      ...(input.targetOutputDir === undefined ? {} : { targetOutputDir: input.targetOutputDir }),
      ...(input.estimatedCredits === undefined ? {} : { estimatedCredits: input.estimatedCredits }),
      ...(resolvedPlatformName === "libtv" ? { pricingUpdatedAt: MODEL_PRICING_UPDATED_AT } : {}),
      ...(sourceFingerprint === undefined ? {} : { sourceFingerprint }),
    };

    const concurrencyLimit = clampConcurrencySafe(readGlobalConcurrency?.());
    const estimatedAmount = input.estimatedCredits ?? 0;
    const isRealPlatform = resolvedPlatformName === "dreamina" || resolvedPlatformName === "libtv";
    const snapshotBase: Omit<BatchSnapshot, "fingerprint"> = {
      id: batchId,
      createdAt: nowIso,
      items: [structuredClone(bindingItem)],
      totalCount: 1,
      estimatedAmount,
      ...(resolvedPlatformName === "libtv" ? { pricingUpdatedAt: MODEL_PRICING_UPDATED_AT } : {}),
      batchLimit: 1,
      concurrencyLimit,
      costKind: isRealPlatform ? "estimated" : "simulated",
      costDescription:
        resolvedPlatformName === "dreamina"
          ? `即梦扩展实时报价生成（预估 ${estimatedAmount} 积分，最终以平台实扣为准）。`
          : resolvedPlatformName === "libtv"
            ? `LibTV 扩展生成（预估 ${estimatedAmount} 点，最终以平台实扣为准）。`
            : "本地模拟扩展生成（不产生真实扣费）。",
      ...(input.skipKeyframeGate === undefined ? {} : { skipKeyframeGate: input.skipKeyframeGate }),
    };
    const snapshot: BatchSnapshot = {
      ...snapshotBase,
      fingerprint: snapshotFingerprint(snapshotBase),
    };
    const authorization: BatchAuthorization = {
      authorizedBy: input.authorizedBy.trim(),
      authorizedAt: nowIso,
      taskIds: [id],
    };

    const binding: BatchTaskBinding = {
      batchId,
      snapshotFingerprint: snapshot.fingerprint,
      itemIndex: 0,
      ordinal: 1,
      item: bindingItem,
      estimatedAmount,
      ...(resolvedPlatformName === "libtv" ? { pricingUpdatedAt: MODEL_PRICING_UPDATED_AT } : {}),
      concurrencyLimit,
      idempotencyKey,
      attemptNumber: 1,
    };

    // 持久化 batch 与 authorization 事实，确保重启后 validBinding() 校验通过并打通断点续传与归档恢复。
    let entry: IndexEntry;
    let taskPersisted = false;
    try {
      await facts.append({ kind: "batch", record: { snapshot, authorization } });

      taskTargetPlatforms.set(id, targetPlatform.platformId);
      const line: TaskRecordLine = {
        at: nowIso,
        id,
        type: "generation",
        state: "queued",
        lifecycleState: "queued",
        flags: [],
        authorizedBy: authorization.authorizedBy,
        generation: binding,
        targetPlatform: targetPlatform.platformId,
        idempotencyKey,
        initiator: "creator",
        stages: initialGenerationStages(),
        progressHint: "扩展生成任务已授权并排队，等待执行。",
      };
      await persistTaskRecord(line);
      taskPersisted = true;
      entry = { firstAt: nowIso, last: line };
      index.set(id, entry);
      await facts.append({ kind: "ledger", row: taskLedgerRow(viewOf(entry), binding) });
    } catch (error: unknown) {
      if (!taskPersisted) {
        if (lockedDraftKey !== null) {
          dispatchedDraftKeys.delete(lockedDraftKey);
        }
        taskTargetPlatforms.delete(id);
        index.delete(id);
      }
      throw error;
    }

    // 统一通过 scheduleGeneration 调度执行：复用 validBinding / verifyReferences、429/503/1303 限流退避、401 鉴权暂停与断点续传。
    scheduleGeneration(binding, authorization.authorizedBy, id);

    return { ok: true, data: viewOf(entry) };
  }

  const gateHost: AiGateHost = {
    projectRoot,
    // AI 在途配额与队列去重必须读取包含已隐藏条目在内的全量任务记录，防止隐藏后漏计。
    listTasks: () => taskHistoryRows(),
    getTask: (id) => {
      const entry = index.get(id);
      return entry === undefined ? null : viewOf(entry);
    },
    cancelTask: async (id) => manager.cancelTask(id),
    prepareGenerationBatch,
    prepareAiPreviewSnapshot,
    validateBatchSnapshot(snapshot) {
      const supplied = structuredClone(snapshot);
      const record = facts.batches.get(supplied?.id);
      if (
        record === undefined
        || record.authorization !== undefined
        || authorizing.has(supplied.id)
        || snapshotFingerprint(supplied) !== supplied.fingerprint
        || record.snapshot.fingerprint !== supplied.fingerprint
        || JSON.stringify(record.snapshot) !== JSON.stringify(supplied)
      ) {
        return { ok: false, error: { code: "generation-authorization-stale", message: "授权清单已变化、未准备或已使用，必须重新预览并授权。" } };
      }
      return { ok: true, data: record.snapshot };
    },
    authorizeGenerationBatch,
    redownloadTask,
    recheckRemoteTask,
    retryFailedTask,
    markTaskRetried,
    readWriteMode,
    readAiAutoGenerate,
    readAiAutoGenerateLimits,
    readGlobalConcurrency: () => clampConcurrencySafe(readGlobalConcurrency?.()),
  };

  const manager: TaskManager = {
    projectionReceipts: () => [...projectionResults.values()],
    async rebuildProjections() {
      const receipts = [await rebuildTaskProjection(projectRoot), await rebuildLedgerProjection(projectRoot)];
      receipts.forEach(observeProjection);
      return receipts;
    },
    prepareGenerationBatch,
    authorizeGenerationBatch,

    async triggerHealthCheck(): Promise<StructuredToolResult<TaskView>> {
      if (readWriteMode() === "readonly") {
        return { ok: false, error: { code: "write-mode-readonly", message: "当前处于只读保护模式，禁止发起体检任务。" } };
      }
      if (closed) {
        return { ok: false, error: { code: "task-manager-closed", message: "项目会话正在关闭，已停止发起新任务。" } };
      }
      if (inFlightHealthCheck()) {
        return { ok: false, error: { code: "health-check-in-progress", message: "已有一次体检在排队或执行中，请等它完成后再触发。" } };
      }
      const id = randomUUID();
      const now = new Date().toISOString();
      const line: TaskRecordLine = {
        at: now,
        id,
        type: "health-check",
        state: "queued",
        flags: [],
        stages: initialHealthCheckStages(),
        progressHint: "已排队，等待执行。",
      };
      await persistTaskRecord(line);
      const entry: IndexEntry = { firstAt: now, last: line };
      index.set(id, entry);

      scheduler.submit(
        id,
        "serial-local",
        async (signal) => {
          const current = index.get(id);
          if (current === undefined || current.last.state === "finished") return;
          try {
            if (signal.aborted) throw new TaskCancelledError();
            await appendLine(id, { state: "running", progressHint: "开始执行。" });
            const result = await runHealthCheckImpl({
              projectRoot,
              signal,
              onStageUpdate: (stages: TaskStage[], progressHint: string) =>
                appendLine(id, { state: "running", stages: stages.map((stage) => ({ ...stage })), progressHint }),
            });
            await appendLine(id, { state: "finished", result });
          } catch (error: unknown) {
            if (error instanceof TaskCancelledError || signal.aborted) {
              await finalizeCancelled(id, false);
            } else {
              const message = error instanceof Error ? error.message : String(error);
              await appendLine(id, {
                state: "finished",
                result: { ok: false, error: { code: "health-check-failed", message: `体检执行失败：${message}` } },
              });
            }
          }
        },
        { onDrop: () => handleSchedulerDrop(id) },
      );

      return { ok: true, data: viewOf(entry) };
    },

    async triggerGeneration(request: GenerationRequest): Promise<StructuredToolResult<TaskView>> {
      if (request.authorized !== true || request.authorizedBy.trim().length === 0) {
        return {
          ok: false,
          error: { code: "generate-unauthorized", message: "生成必须先经授权（authorized:true 与授权人标识必填）。" },
        };
      }
      // 彻底封死无冻结 authorizationSnapshot 直接生成后门！
      if (request.authorizationSnapshot === undefined || request.authorizationSnapshot === null) {
        return {
          ok: false,
          error: {
            code: "generate-snapshot-required",
            message: "已关闭直发生成后门：必须先预览生成冻结 authorizationSnapshot（snapshotFingerprint），再提交授权执行。",
          },
        };
      }
      const snapshot = request.authorizationSnapshot as Partial<BatchSnapshot>;
      if (typeof snapshot.fingerprint !== "string" || typeof snapshot.id !== "string" || !Array.isArray(snapshot.items)) {
        return {
          ok: false,
          error: { code: "snapshot-mismatch", message: "授权快照格式不完整或缺少快照指纹。" },
        };
      }
      const computedFp = snapshotFingerprint(snapshot as BatchSnapshot);
      if (computedFp !== snapshot.fingerprint) {
        return {
          ok: false,
          error: { code: "snapshot-mismatch", message: "授权快照指纹校验失败（snapshot-mismatch），请重新预览生成。" },
        };
      }
      const item = snapshot.items[0];
      const normalizedReqMode = normalizeModeType(request.modeType);
      if (
        snapshot.totalCount !== 1
        || item === undefined
        || snapshot.items.length !== 1
        || item.count !== 1
        || item.objectId !== request.objectId
        || item.category !== request.category
        || item.purpose !== request.purpose
        || item.prompt !== request.prompt
        || item.scenario !== request.scenario
        || item.duration !== request.duration
        || item.aspect !== request.aspect
        || (request.resolution !== undefined && item.resolution !== request.resolution)
        || (normalizedReqMode !== undefined && normalizeModeType(item.modeType) !== normalizedReqMode)
        || (request.model !== undefined && item.model !== request.model)
        || (request.references !== undefined && JSON.stringify(item.references) !== JSON.stringify(request.references))
      ) {
        return {
          ok: false,
          error: { code: "snapshot-mismatch", message: "请求参数与冻结授权快照不一致（snapshot-mismatch），请重新预览授权。" },
        };
      }
      const accepted = await authorizeGenerationBatch({
        authorized: request.authorized,
        authorizedBy: request.authorizedBy,
        snapshot: snapshot as BatchSnapshot,
      });
      return accepted.ok ? { ok: true, data: accepted.data.tasks[0]! } : accepted;
    },

    async triggerExport(input: ExportInput = {}): Promise<StructuredToolResult<TaskView>> {
      if (readWriteMode() === "readonly") {
        return { ok: false, error: { code: "write-mode-readonly", message: "当前处于只读保护模式，禁止发起导出任务。" } };
      }
      if (closed) {
        return { ok: false, error: { code: "task-manager-closed", message: "项目会话正在关闭，已停止发起新任务。" } };
      }
      const configuredFfmpeg = options.settings?.externalFfmpegPath?.() ?? null;
      const request: ExportInput =
        input.ffmpegPath === undefined && configuredFfmpeg !== null
          ? { ...input, ffmpegPath: configuredFfmpeg }
          : { ...input };
      const binding = await validateExportBinding(projectRoot, request);
      if (!binding.ok) return binding;
      const id = randomUUID();
      const now = new Date().toISOString();
      const line: TaskRecordLine = {
        at: now,
        id,
        type: "export",
        state: "queued",
        flags: [],
        stages: initialExportStages(),
        progressHint: "已排队，等待执行。",
      };
      await persistTaskRecord(line);
      const entry: IndexEntry = { firstAt: now, last: line };
      index.set(id, entry);

      scheduler.submit(
        id,
        "serial-local",
        async (signal) => {
          const current = index.get(id);
          if (current === undefined || current.last.state === "finished") return;
          try {
            if (signal.aborted) throw new TaskCancelledError();
            await appendLine(id, { state: "running", progressHint: "开始执行。" });
            const result = await runExport({
              projectRoot,
              input: request,
              signal,
              draftGenerator: exportDraftGenerator,
              onStageUpdate: (stages: TaskStage[], progressHint: string) =>
                appendLine(id, { state: "running", stages: stages.map((stage) => ({ ...stage })), progressHint }),
            });
            await appendLine(id, { state: "finished", result });
          } catch (error: unknown) {
            if (error instanceof TaskCancelledError || signal.aborted) {
              await finalizeCancelled(id, false);
            } else {
              const message = error instanceof Error ? error.message : String(error);
              await appendLine(id, {
                state: "finished",
                result: { ok: false, error: { code: "export-failed", message: `导出执行失败：${message}` } },
              });
            }
          }
        },
        { onDrop: () => handleSchedulerDrop(id) },
      );

      return { ok: true, data: viewOf(entry) };
    },

    listTasks(): TaskView[] {
      return taskHistoryRows().filter((task) => !facts.hidden.has(task.id));
    },

    queryTaskHistory(query: TaskHistoryQuery = {}): TaskHistoryPage {
      const offset = Math.max(0, Math.floor(query.offset ?? 0));
      const limit = Math.min(500, Math.max(1, Math.floor(query.limit ?? 100)));
      const rows = taskHistoryRows().filter(
        (task) =>
          (query.includeHidden === true || !facts.hidden.has(task.id))
          && (query.type === undefined || task.type === query.type)
          && (query.state === undefined || task.state === query.state)
          && (query.objectId === undefined || task.generation?.item.objectId === query.objectId),
      );
      return { tasks: rows.slice(offset, offset + limit), total: rows.length, offset, limit };
    },

    async clearTaskHistory(ids: string[]): Promise<StructuredToolResult<{ cleared: number }>> {
      if (readWriteMode() === "readonly") {
        return { ok: false, error: { code: "write-mode-readonly", message: "当前处于只读保护模式，禁止清理任务记录。" } };
      }
      const uniqueIds = new Set(ids);
      const selected = [...uniqueIds].filter((id) => {
        const last = index.get(id)?.last;
        return (
          last !== undefined
          && last.state === "finished"
          && last.lifecycleState !== "submission-uncertain"
          && !facts.hidden.has(id)
        );
      });
      if (selected.length !== uniqueIds.size) {
        return {
          ok: false,
          error: {
            code: "history-clear-invalid",
            message: "只能清理已完结且非待核查（submission-uncertain）的任务展示记录；发单未知任务与审计账本保留。",
          },
        };
      }
      await facts.append({ kind: "hide", ids: selected, at: new Date().toISOString() });
      return { ok: true, data: { cleared: selected.length } };
    },

    async generationLedger() {
      return projectLedger([...facts.ledger.values()].sort((a, b) => a.at.localeCompare(b.at)), facts.corruptLineCount);
    },

    async exportGenerationLedger() {
      const view = projectLedger([...facts.ledger.values()].sort((a, b) => a.at.localeCompare(b.at)), facts.corruptLineCount);
      const hasDreamina = view.rows.some((row) => row.platform === "dreamina");
      const hasLibTv = view.rows.some((row) => row.platform === "libtv");
      const fileName = view.costKind === "real"
        ? (hasDreamina && !hasLibTv ? "生成成本账本-即梦.csv" : "生成成本账本-真实平台.csv")
        : view.costKind === "estimated"
          ? "生成成本账本-libtv.csv"
          : view.costKind === "mixed"
            ? "生成成本账本-混合.csv"
            : "生成成本账本-模拟.csv";
      return { fileName, mimeType: "text/csv;charset=utf-8", content: ledgerCsv(view) };
    },

    getTask(id: string): TaskView | null {
      const entry = index.get(id);
      return entry === undefined ? null : viewOf(entry);
    },

    async cancelTask(id: string): Promise<StructuredToolResult<TaskView>> {
      if (readWriteMode() === "readonly") {
        return { ok: false, error: { code: "write-mode-readonly", message: "当前处于只读保护模式，禁止取消或修改任务状态。" } };
      }
      const entry = index.get(id);
      if (entry === undefined) {
        return { ok: false, error: { code: "task-not-found", message: `任务不存在：${id}` } };
      }
      if (entry.last.state === "finished") {
        return { ok: false, error: { code: "not-cancellable", message: "任务已完结，无法取消。" } };
      }
      if (entry.last.lifecycleState === "paused-for-auth" || entry.last.lifecycleState === "paused-stale") {
        if (entry.last.platformReceipt !== undefined) {
          await finalizeAbandoned(id, entry.last.platformReceipt.platformTaskId);
        } else {
          await finalizeCancelled(id, true);
        }
        return { ok: true, data: viewOf(entry) };
      }
      await appendLine(id, { cancelRequested: true });
      if (index.get(id)?.last.state === "finished") {
        return { ok: false, error: { code: "not-cancellable", message: "任务已完结，无法取消。" } };
      }
      suppressDropIds.add(id);
      let outcome: ReturnType<typeof scheduler.requestCancel>;
      try {
        outcome = scheduler.requestCancel(id);
      } finally {
        suppressDropIds.delete(id);
      }
      if (outcome === "queued") {
        await finalizeCancelled(id, true);
        return { ok: true, data: viewOf(entry) };
      }
      if (outcome === "running") {
        return { ok: true, data: viewOf(entry) };
      }
      return { ok: false, error: { code: "not-cancellable", message: "任务已完结，无法取消。" } };
    },

    abortAll(): void {
      scheduler.abortAll();
    },

    async close(): Promise<void> {
      if (closePromise !== null) return closePromise;
      closed = true;
      closePromise = (async () => {
        await scheduler.close();
        await Promise.allSettled([...writes.values(), projectionQueue]);
      })();
      return closePromise;
    },

    refreshTimersOnResume(): void {
      if (!closed) {
        scheduler.refreshTimersOnResume();
      }
    },

    async whenSettled(): Promise<void> {
      await scheduler.whenSettled();
      while (pendingDropPromises.size > 0) {
        await Promise.allSettled([...pendingDropPromises]);
      }
    },

    getPlatformStatus,
    getExtensionPlatformStatus,
    dispatchExtensionTask,
    previewAiGeneration: (input) => previewAiGenerationGate(gateHost, input),
    submitAiGeneration: (input) => submitAiGenerationGate(gateHost, input),
    executeContinuationPath: (input) => executeContinuationPathGate(gateHost, input),
    listContinuations: () => listContinuationBatches(projectRoot),
    getContinuation: (batchId) => getContinuationBatch(projectRoot, batchId),
    continueBatch: (input) => continueContinuationBatchGate(gateHost, input),
    manageGenerationTask: (input) => manageGenerationTaskGate(gateHost, input),
    redownloadTask,
    recheckRemoteTask,
    retryFailedTask,
    markTaskRetried,
    pauseStaleBatchTasks,
    getDiagnostics: () => ({
      tasksCorruptLines,
      factsCorruptLines: facts.corruptLineCount,
      scheduler: scheduler.getStats(),
    }),
  };

  return manager;
}

function clampConcurrencySafe(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_GENERATION_CONCURRENCY;
  return Math.max(1, Math.min(6, Math.floor(value)));
}
