// AI 生成双对话共享限额闸门 + 65 模型预检 + 队列去重 + 走法 1/走法 2 续做编排 + AI 撤队边界。
import { createHash } from "node:crypto";
import path from "node:path";
import { buildContentTree } from "cranefilm/lib/content-tree";
import { loadMaterialIndex } from "cranefilm/lib/content-assemble";
import {
  DEFAULT_IMAGE_MODEL_KEY,
  DEFAULT_VIDEO_MODEL_KEY,
  findModelByKey,
  validateModelSettings,
} from "cranefilm/lib/libtv/model-catalog";
import { MODEL_PRICING_UPDATED_AT, estimateGenerationCredits } from "cranefilm/lib/libtv/model-pricing";
import { canonicalMediaObjectId, type MediaRecord } from "cranefilm/lib/media-records";
import { primaryMediaCandidate } from "cranefilm/lib/media-human-state";
import { promptPlaceholders } from "../references/asset-cache.js";
import type { StructuredToolResult } from "../project/read-types.js";

import { readMediaReviewStore } from "../persist/media-review-store.js";
import { deriveMediaReviewState } from "../project/media-review-state.js";
import { candidateSha256 } from "../project/read-model.js";
import { DEFAULT_AI_AUTO_GENERATE_LIMITS, type AiAutoGenerateLimits } from "../settings/types.js";
import type { WriteMode } from "../settings/write-mode.js";
import {
  buildModelSettingsInput,
  normalizeModeType,
  resolveCatalogModelKey,
  snapshotFingerprint,
  type BatchItem,
  type BatchReference,
  type BatchSnapshot,
} from "./batch-authorization.js";
import {
  getContinuationBatch,
  listContinuationBatches,
  mutateContinuationBatch,
  upsertContinuationBatch,
  type ContinuationBatchRecord,
} from "./continuations.js";
import type { TaskInitiator, TaskView } from "./types.js";

export interface AiGateHost {
  projectRoot: string;
  listTasks(): TaskView[];
  getTask(id: string): TaskView | null;
  cancelTask(id: string): Promise<StructuredToolResult<TaskView>>;
  prepareGenerationBatch(input: unknown): Promise<StructuredToolResult<BatchSnapshot>>;
  prepareAiPreviewSnapshot?(input: unknown): Promise<StructuredToolResult<BatchSnapshot>>;
  validateBatchSnapshot?(snapshot: BatchSnapshot): StructuredToolResult<BatchSnapshot>;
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
  redownloadTask(taskId: string): Promise<StructuredToolResult<TaskView>>;
  recheckRemoteTask(taskId: string): Promise<StructuredToolResult<TaskView>>;
  retryFailedTask(
    taskId: string,
    options?: { confirmed?: boolean; authorizedBy?: string },
  ): Promise<StructuredToolResult<TaskView>>;
  markTaskRetried?(sourceTaskId: string, newTaskId: string): Promise<void>;
  readWriteMode(): WriteMode;
  readAiAutoGenerate(): boolean;
  readAiAutoGenerateLimits(): AiAutoGenerateLimits;
  readGlobalConcurrency(): number;
}

export interface AiGenerationPreviewResult {
  valid: boolean;
  errors: string[];
  modelKey: string;
  modality: "image" | "video";
  estimatedCredits: number;
  pricingUpdatedAt: string;
  keyframeGate: {
    required: boolean;
    passed: boolean;
    skipped: boolean;
    unreviewedShotIds: string[];
    message?: string;
  };
  placeholderCheck: {
    ok: boolean;
    referencedSlots: number[];
    attachedCount: number;
    message?: string;
  };
  quota: {
    writeMode: WriteMode;
    aiAutoGenerate: boolean;
    limits: AiAutoGenerateLimits;
    inFlightImageItems: number;
    inFlightImageCredits: number;
    inFlightVideoItems: number;
    inFlightVideoCredits: number;
    batchImageItems: number;
    batchImageCredits: number;
    batchVideoItems: number;
    batchVideoCredits: number;
    remainingImageItems: number;
    remainingImageCredits: number;
    remainingVideoItems: number;
    remainingVideoCredits: number;
    withinLimits: boolean;
    confirmVideoRequired: boolean;
    continuationEligible: boolean;
    reason?: string;
  };
}

export interface AiGenerationSubmitInput {
  items: unknown[];
  authorizedBy?: string;
  conversationId?: string;
  concurrencyLimit?: number;
  skipKeyframeGate?: boolean;
  skipKeyframeGateReason?: string;
  retryOfTaskId?: string;
}

export type AiGenerationSubmitResult =
  | {
      mode: "submitted";
      batchId: string;
      tasks: TaskView[];
      preview: AiGenerationPreviewResult;
    }
  | {
      mode: "deduplicated";
      existingTaskIds: string[];
      message: string;
      preview: AiGenerationPreviewResult;
    }
  | {
      mode: "needs-confirmation";
      reason: string;
      snapshot: BatchSnapshot;
      preview: AiGenerationPreviewResult;
      continuationEligible: boolean;
    };

export async function inspectStep4KeyframeGate(
  projectRoot: string,
  items: ReadonlyArray<{ objectId: string; category: string }>,
  skipKeyframeGate = false,
): Promise<AiGenerationPreviewResult["keyframeGate"]> {
  const videoItems = items.filter((item) => item.category === "video");
  if (videoItems.length === 0) {
    return { required: false, passed: true, skipped: false, unreviewedShotIds: [] };
  }
  const index = await loadMaterialIndex(projectRoot);
  const review = await readMediaReviewStore(projectRoot);
  const unreviewedShots = new Set<string>();
  let totalKeyframeRecordsForTargets = 0;

  for (const item of videoItems) {
    const targetShotId = canonicalMediaObjectId(item.objectId);
    const matchingRecords: MediaRecord[] = [];
    for (const record of index.canonicalRecords.values()) {
      if (record.identity.category === "keyframe" && canonicalMediaObjectId(record.identity.objectId) === targetShotId) {
        matchingRecords.push(record);
      }
    }
    if (matchingRecords.length === 0) {
      // 该镜头尚无第 4 步关键帧记录（0 关键帧，例如纯文生/参考生视频路径）默认放行。
      continue;
    }
    totalKeyframeRecordsForTargets += matchingRecords.length;
    for (const record of matchingRecords) {
      const active = primaryMediaCandidate(record);
      if (active === undefined) {
        unreviewedShots.add(targetShotId);
        continue;
      }
      const sha = await candidateSha256(projectRoot, record, active);
      const state = deriveMediaReviewState({ record, candidate: active, currentSha256: sha, review });
      if (state.humanState !== "accepted") {
        unreviewedShots.add(targetShotId);
      }
    }
  }

  if (totalKeyframeRecordsForTargets === 0 || unreviewedShots.size === 0) {
    return { required: totalKeyframeRecordsForTargets > 0, passed: true, skipped: false, unreviewedShotIds: [] };
  }
  if (skipKeyframeGate) {
    return {
      required: true,
      passed: true,
      skipped: true,
      unreviewedShotIds: [...unreviewedShots],
      message: `已由创作者显式跳过第 4 步关键帧审核门禁（未完审镜头：${[...unreviewedShots].join("、")}）。`,
    };
  }
  return {
    required: true,
    passed: false,
    skipped: false,
    unreviewedShotIds: [...unreviewedShots],
    message: `第 4 步关键帧尚未全部审核通过（涉及镜头：${[...unreviewedShots].join("、")}），建议先完成审核确认，或显式勾选跳过门禁后继续第 5 步生视频。`,
  };
}

function canonicalizeForHash(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonicalizeForHash);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    out[key] = canonicalizeForHash((value as Record<string, unknown>)[key]);
  }
  return out;
}

export function dedupeSignatureOf(item: {
  objectId: string;
  category: string;
  purpose: string;
  prompt: string;
  model?: string;
  duration?: string;
  aspect?: string;
  resolution?: string;
  quality?: string;
  count?: number;
  modeType?: string;
  extraParams?: Record<string, unknown>;
  targetOutputDir?: string;
  references?: ReadonlyArray<{ path: string; sha256: string; cropId?: string }>;
}): string {
  let modelKey: string;
  try {
    modelKey = resolveCatalogModelKey(item.category as BatchItem["category"], item.model);
  } catch {
    modelKey = item.model?.trim() ?? "";
  }
  return createHash("sha256")
    .update(
      JSON.stringify({
        objectId: canonicalMediaObjectId(String(item.objectId ?? "")),
        category: item.category,
        purpose: item.purpose,
        prompt: String(item.prompt ?? "").trim(),
        model: modelKey,
        duration: item.duration ?? null,
        aspect: item.aspect ?? null,
        resolution: item.resolution ?? null,
        quality: item.quality ?? null,
        count: item.count ?? 1,
        modeType: normalizeModeType(item.modeType) ?? null,
        extraParams: canonicalizeForHash(item.extraParams ?? null),
        targetOutputDir: item.targetOutputDir ?? null,
        references: (item.references ?? []).map((ref) => ({
          path: ref.path,
          sha256: ref.sha256,
          cropId: ref.cropId ?? null,
        })),
      }),
    )
    .digest("hex");
}

function computeInFlightAiUsage(tasks: readonly TaskView[]): {
  inFlightImageItems: number;
  inFlightImageCredits: number;
  inFlightVideoItems: number;
  inFlightVideoCredits: number;
} {
  let inFlightImageItems = 0;
  let inFlightImageCredits = 0;
  let inFlightVideoItems = 0;
  let inFlightVideoCredits = 0;

  for (const task of tasks) {
    if (task.type !== "generation" || task.generation === undefined) continue;
    // 全项目双对话共享统计口径：凡由 AI 发起且处于排队、运行或发单待核查态，均计入当前在途累计。
    const isAi = task.initiator === "ai";
    if (!isAi) continue;
    const active =
      task.state === "queued"
      || task.state === "running"
      || task.lifecycleState === "submission-uncertain";
    const paused = task.lifecycleState === "paused-for-auth" || task.lifecycleState === "paused-stale";
    if (!active || paused) continue;
    const credits = task.generation.estimatedAmount ?? 0;
    if (task.generation.item.category === "video") {
      inFlightVideoItems += 1;
      inFlightVideoCredits += credits;
    } else {
      inFlightImageItems += 1;
      inFlightImageCredits += credits;
    }
  }
  return { inFlightImageItems, inFlightImageCredits, inFlightVideoItems, inFlightVideoCredits };
}

export async function previewAiGenerationGate(
  host: AiGateHost,
  input: { items: unknown[]; skipKeyframeGate?: boolean },
): Promise<StructuredToolResult<AiGenerationPreviewResult>> {
  const rawItems = Array.isArray(input?.items) ? input.items : [];
  if (rawItems.length === 0) {
    return { ok: false, error: { code: "generation-preview-invalid", message: "预览至少需要包含 1 条生成项。" } };
  }

  const errors: string[] = [];
  let batchImageItems = 0;
  let batchImageCredits = 0;
  let batchVideoItems = 0;
  let batchVideoCredits = 0;
  let firstModelKey: string = DEFAULT_IMAGE_MODEL_KEY;
  let firstModality: "image" | "video" = "image";
  let placeholderOk = true;
  let placeholderMsg: string | undefined;
  let referencedSlots: number[] = [];
  let attachedCount = 0;

  const parsedSimpleItems: Array<{ objectId: string; category: string }> = [];

  for (let idx = 0; idx < rawItems.length; idx += 1) {
    const raw = (rawItems[idx] ?? {}) as Record<string, unknown>;
    const category = (typeof raw.category === "string" ? raw.category : "keyframe") as BatchItem["category"];
    const count = typeof raw.count === "number" && Number.isInteger(raw.count) && raw.count > 0 ? raw.count : 1;
    const refs = Array.isArray(raw.references) ? raw.references : [];
    const prompt = typeof raw.prompt === "string" ? raw.prompt : "";
    const objectId = typeof raw.objectId === "string" ? raw.objectId : "";
    if (prompt.trim().length === 0) {
      errors.push(`第 ${idx + 1} 项提示词不能为空。`);
    }
    if (objectId.trim().length === 0) {
      errors.push(`第 ${idx + 1} 项镜头或对象编号（objectId）不能为空。`);
    }
    parsedSimpleItems.push({ objectId, category });

    let modelKey: string;
    try {
      modelKey = resolveCatalogModelKey(category, typeof raw.model === "string" ? raw.model : undefined);
    } catch (error: unknown) {
      errors.push(`第 ${idx + 1} 项模型校验失败：${error instanceof Error ? error.message : String(error)}`);
      modelKey = category === "video" ? DEFAULT_VIDEO_MODEL_KEY : DEFAULT_IMAGE_MODEL_KEY;
    }
    if (idx === 0) {
      firstModelKey = modelKey;
      firstModality = category === "video" ? "video" : "image";
      attachedCount = refs.length;
      referencedSlots = promptPlaceholders(prompt).map((p) => p.index);
    }

    const placeholders = promptPlaceholders(prompt);
    const invalidSlots = placeholders.filter((slot) => slot.index < 1 || slot.index > refs.length);
    if (invalidSlots.length > 0) {
      placeholderOk = false;
      placeholderMsg = `第 ${idx + 1} 项提示词引用了超出参考槽位的占位符：${invalidSlots.map((s) => `{{${s.kind} ${s.index}}}`).join("、")}。`;
      errors.push(placeholderMsg);
    }

    const durationRaw =
      typeof raw.duration === "string"
        ? raw.duration
        : typeof raw.duration === "number" && Number.isFinite(raw.duration)
          ? String(raw.duration)
          : undefined;
    const { modeType: normalizedMode, settings, durationSeconds: builtDurationSeconds } = buildModelSettingsInput({
      category,
      model: modelKey,
      count,
      ...(durationRaw !== undefined ? { duration: durationRaw } : {}),
      ...(typeof raw.aspect === "string" ? { aspect: raw.aspect } : {}),
      ...(typeof raw.resolution === "string" ? { resolution: raw.resolution } : {}),
      ...(typeof raw.quality === "string" ? { quality: raw.quality } : {}),
      ...(typeof raw.modeType === "string" ? { modeType: raw.modeType } : {}),
      references: refs as BatchReference[],
      extraParams: raw.extraParams as Record<string, unknown> | undefined,
    });
    const durationNum = builtDurationSeconds ?? (typeof raw.duration === "string" ? Number.parseFloat(raw.duration) : typeof raw.duration === "number" ? raw.duration : undefined);
    const modelCheck = validateModelSettings(modelKey, normalizedMode, settings, {
      imageCount: refs.length,
      videoCount: 0,
      audioCount: 0,
    });
    if (!modelCheck.valid) {
      errors.push(`第 ${idx + 1} 项参数不匹配模型 ${modelKey}：${modelCheck.reason ?? "参数不合法"}`);
    }
    const catalogModel = findModelByKey(modelKey);
    const effectiveUnitCount = catalogModel?.fixedCount ? (catalogModel.counts[0] ?? 1) : 1;
    const est = estimateGenerationCredits({
      modelKey,
      count: effectiveUnitCount,
      ...(durationNum !== undefined && Number.isFinite(durationNum) && durationNum > 0 ? { durationSeconds: Math.ceil(durationNum) } : {}),
      settings,
    });
    if (category === "video") {
      batchVideoItems += count;
      batchVideoCredits += est.credits * count;
    } else {
      batchImageItems += count;
      batchImageCredits += est.credits * count;
    }
  }

  const keyframeGate = await inspectStep4KeyframeGate(host.projectRoot, parsedSimpleItems, input.skipKeyframeGate === true);
  if (!keyframeGate.passed && keyframeGate.message) {
    errors.push(keyframeGate.message);
  }

  const writeMode = host.readWriteMode();
  const aiAutoGenerate = host.readAiAutoGenerate();
  const limits = host.readAiAutoGenerateLimits() ?? { ...DEFAULT_AI_AUTO_GENERATE_LIMITS };
  const usage = computeInFlightAiUsage(host.listTasks());

  const remainingImageItems = Math.max(0, limits.imageMaxItems - usage.inFlightImageItems);
  const remainingImageCredits = Math.max(0, limits.imageMaxCredits - usage.inFlightImageCredits);
  const remainingVideoItems = Math.max(0, limits.videoMaxItems - usage.inFlightVideoItems);
  const remainingVideoCredits = Math.max(0, limits.videoMaxCredits - usage.inFlightVideoCredits);

  const totalBatchItems = batchImageItems + batchVideoItems;
  const withinBatchCap = totalBatchItems <= 50;
  const confirmVideoRequired = batchVideoItems > 0 && limits.confirmVideoAlways;
  const imageWithin = batchImageItems <= remainingImageItems && batchImageCredits <= remainingImageCredits;
  const videoWithin = !confirmVideoRequired && batchVideoItems <= remainingVideoItems && batchVideoCredits <= remainingVideoCredits;
  const withinLimits = writeMode !== "readonly" && aiAutoGenerate && withinBatchCap && imageWithin && videoWithin;

  let reason: string | undefined;
  if (writeMode === "readonly") {
    reason = "当前写入档位为只读，禁止触发任何生成写操作。";
  } else if (!aiAutoGenerate) {
    reason = "当前未开启「AI 自动触发生成」，需要创作者确认整批清单后再排队。";
  } else if (!withinBatchCap) {
    reason = `单批合计 ${totalBatchItems} 项超过 50 项上限，请先试生成 2 条后再分批续做。`;
  } else if (confirmVideoRequired) {
    reason = "已开启「AI 生视频始终二次确认」，需要创作者明确批准后才能入队。";
  } else if (!imageWithin) {
    reason = `生图超出双对话共享在途限额（当前剩余 ${remainingImageItems} 项 / ${remainingImageCredits} 点，本批需 ${batchImageItems} 项 / ${batchImageCredits} 点）。`;
  } else if (!videoWithin) {
    reason = `生视频超出双对话共享在途限额（当前剩余 ${remainingVideoItems} 条 / ${remainingVideoCredits} 点，本批需 ${batchVideoItems} 条 / ${batchVideoCredits} 点）。`;
  }

  const preview: AiGenerationPreviewResult = {
    valid: errors.length === 0,
    errors,
    modelKey: firstModelKey,
    modality: firstModality,
    estimatedCredits: batchImageCredits + batchVideoCredits,
    pricingUpdatedAt: MODEL_PRICING_UPDATED_AT,
    keyframeGate,
    placeholderCheck: {
      ok: placeholderOk,
      referencedSlots,
      attachedCount,
      ...(placeholderMsg === undefined ? {} : { message: placeholderMsg }),
    },
    quota: {
      writeMode,
      aiAutoGenerate,
      limits,
      ...usage,
      batchImageItems,
      batchImageCredits,
      batchVideoItems,
      batchVideoCredits,
      remainingImageItems,
      remainingImageCredits,
      remainingVideoItems,
      remainingVideoCredits,
      withinLimits,
      confirmVideoRequired,
      continuationEligible: totalBatchItems > 2,
      ...(reason === undefined ? {} : { reason }),
    },
  };
  return { ok: true, data: preview };
}

const aiGateQueues = new Map<string, Promise<unknown>>();

function withAiGateLock<T>(projectRoot: string, operation: () => Promise<T>): Promise<T> {
  const key = process.platform === "win32" ? path.resolve(projectRoot).toLowerCase() : path.resolve(projectRoot);
  const prev = aiGateQueues.get(key) ?? Promise.resolve();
  const next = prev.then(operation, operation);
  const settled = next.catch(() => undefined);
  aiGateQueues.set(key, settled);
  void settled.finally(() => {
    if (aiGateQueues.get(key) === settled) aiGateQueues.delete(key);
  });
  return next;
}

export async function submitAiGenerationGate(
  host: AiGateHost,
  input: AiGenerationSubmitInput,
): Promise<StructuredToolResult<AiGenerationSubmitResult>> {
  return withAiGateLock(host.projectRoot, async () => {
  if (host.readWriteMode() === "readonly") {
    return {
      ok: false,
      error: { code: "readonly-mode-forbidden", message: "当前处于只读保护模式，禁止发起 AI 生成任务。" },
    };
  }
  if (input.retryOfTaskId !== undefined) {
    const src = host.getTask(input.retryOfTaskId);
    if (src === null) {
      return {
        ok: false,
        error: { code: "task-not-found", message: `待重跑的原任务不存在：${input.retryOfTaskId}` },
      };
    }
    if (src.lifecycleState === "submission-uncertain" || src.failureClass === "remote-unknown") {
      return {
        ok: false,
        error: {
          code: "recheck-required-before-retry",
          message: "发单状态尚未核清前严禁重下新单，请先使用「重查远端」按原幂等键确认结果。",
        },
      };
    }
    if (src.failureClass === "local-save-failed") {
      return {
        ok: false,
        error: {
          code: "redownload-unavailable",
          message: "该任务处于本地保存失败，严禁重下新单扣费；请先核查远端直链后执行补下载。",
        },
      };
    }
    if (src.state !== "finished" || src.lifecycleState !== "failed") {
      return {
        ok: false,
        error: {
          code: "retry-not-allowed",
          message: "只有已终结且确认失败的生成任务才允许重跑；排队中、运行中、已暂停或已成功的任务严禁重复下单。",
        },
      };
    }
    const retryErrCode = src.result?.ok === false ? src.result.error.code : undefined;
    const isConfirmedTerminalFailure =
      retryErrCode === "generation-payment-failed" || retryErrCode === "generation-remote-failed";
    if (src.platformReceipt !== undefined && (src.failureClass !== "remote-failed" || !isConfirmedTerminalFailure)) {
      return {
        ok: false,
        error: {
          code: "recheck-required-before-retry",
          message: "该任务已受理但失败原因未确认为远端失败，请先核查远端结果，严禁直接重下新单。",
        },
      };
    }
    if (src.retriedByTaskId !== undefined) {
      return {
        ok: false,
        error: {
          code: "retry-already-submitted",
          message: `该失败任务已重跑过（新任务 ${src.retriedByTaskId}），禁止对同一失败记录重复下单扣费。`,
        },
      };
    }
    const originalPlatform = src.platformReceipt?.platform ?? src.targetPlatform ?? src.generation?.item.platform;
    if (originalPlatform === "dreamina") {
      return {
        ok: false,
        error: {
          code: "dreamina-retry-requires-requote",
          message: "即梦生成任务必须先重新核对实时报价并确认积分上限，不可直接静默重试。",
        },
      };
    }
  }

  const previewResult = await previewAiGenerationGate(host, {
    items: input.items,
    skipKeyframeGate: input.skipKeyframeGate,
  });
  if (!previewResult.ok) return previewResult;
  const preview = previewResult.data;

  if (!preview.keyframeGate.passed) {
    return {
      ok: false,
      error: { code: "keyframe-review-required", message: preview.keyframeGate.message ?? "第 4 步关键帧尚未全审通过。" },
    };
  }
  if (!preview.valid) {
    return {
      ok: false,
      error: { code: "generation-validation-failed", message: preview.errors.join("；") },
    };
  }

  // 全项目队列级去重：检查全部活跃任务中是否已有同镜头同模型同提示词同参考的未终结任务。
  const activeTasks = host.listTasks().filter(
    (task) =>
      task.type === "generation"
      && task.generation !== undefined
      && (task.state === "queued" || task.state === "running" || task.lifecycleState === "submission-uncertain")
      && task.lifecycleState !== "paused-for-auth"
      && task.lifecycleState !== "paused-stale",
  );
  const existingSignatures = new Map<string, string>();
  for (const task of activeTasks) {
    existingSignatures.set(dedupeSignatureOf(task.generation!.item), task.id);
  }
  const duplicateIds: string[] = [];
  const seenBatchSignatures = new Set<string>();
  const freshItems: AiGenerationSubmitInput["items"] = [];
  for (const raw of input.items) {
    const obj = (raw ?? {}) as Parameters<typeof dedupeSignatureOf>[0];
    const sig = dedupeSignatureOf(obj);
    const hitId = existingSignatures.get(sig);
    if (hitId !== undefined) {
      duplicateIds.push(hitId);
    } else if (seenBatchSignatures.has(sig)) {
      duplicateIds.push("intra-batch-duplicate");
    } else {
      seenBatchSignatures.add(sig);
      freshItems.push(raw);
    }
  }
  if (freshItems.length === 0 && duplicateIds.length > 0) {
    return {
      ok: true,
      data: {
        mode: "deduplicated",
        existingTaskIds: duplicateIds,
        message: "项目队列中已存在完全相同的在途生成任务，已直接复用跟踪，未重复下单扣费。",
        preview,
      },
    };
  }

  let effectiveItems = input.items;
  let effectivePreview = preview;
  if (duplicateIds.length > 0 && freshItems.length > 0) {
    effectiveItems = freshItems;
    const filteredPreview = await previewAiGenerationGate(host, {
      items: effectiveItems,
      skipKeyframeGate: input.skipKeyframeGate,
    });
    if (!filteredPreview.ok) return filteredPreview;
    effectivePreview = filteredPreview.data;
  }

  const totalExpandedCount = effectiveItems.reduce<number>((sum, raw) => {
    const c = Number((raw as { count?: unknown } | null)?.count ?? 1);
    return sum + (Number.isFinite(c) && c > 0 ? Math.trunc(c) : 1);
  }, 0);
  const prepareFn = host.prepareAiPreviewSnapshot ?? host.prepareGenerationBatch;
  const prepared = await prepareFn({
    items: effectiveItems,
    concurrencyLimit: input.concurrencyLimit ?? host.readGlobalConcurrency(),
    batchLimit: Math.max(50, totalExpandedCount),
    ...(input.skipKeyframeGate === undefined ? {} : { skipKeyframeGate: input.skipKeyframeGate }),
    ...(input.skipKeyframeGateReason === undefined ? {} : { skipKeyframeGateReason: input.skipKeyframeGateReason }),
  });
  if (!prepared.ok) return prepared;

  if (!effectivePreview.quota.withinLimits) {
    return {
      ok: true,
      data: {
        mode: "needs-confirmation",
        reason: effectivePreview.quota.reason ?? "需要创作者确认后才能继续生成。",
        snapshot: prepared.data,
        preview: effectivePreview,
        continuationEligible: effectivePreview.quota.continuationEligible,
      },
    };
  }

  const authorized = await host.authorizeGenerationBatch({
    authorized: true,
    authorizedBy: input.authorizedBy?.trim() || "AI 助手（在限额内自动触发）",
    snapshot: prepared.data,
    initiator: "ai",
    ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
  });
  if (!authorized.ok) return authorized;
  if (input.retryOfTaskId !== undefined && authorized.data.tasks[0]?.id !== undefined) {
    await host.markTaskRetried?.(input.retryOfTaskId, authorized.data.tasks[0].id);
  }
  return {
    ok: true,
    data: {
      mode: "submitted",
      batchId: authorized.data.batchId,
      tasks: authorized.data.tasks,
      preview: effectivePreview,
    },
  };
  });
}

function expandItemsForExecution(items: readonly BatchItem[]): BatchItem[] {
  const expanded: BatchItem[] = [];
  for (const item of items) {
    const count = item.count ?? 1;
    for (let i = 0; i < count; i += 1) {
      expanded.push({ ...structuredClone(item), count: 1 });
    }
  }
  return expanded;
}

export async function executeContinuationPathGate(
  host: AiGateHost,
  input: {
    path: "all" | "first-two";
    snapshot: BatchSnapshot;
    authorized: boolean;
    authorizedBy: string;
    initiator?: TaskInitiator;
    conversationId?: string;
  },
): Promise<StructuredToolResult<{ mode: "all" | "first-two"; batchId: string; tasks: TaskView[]; continuation: ContinuationBatchRecord | null }>> {
  if (input.authorized !== true || input.authorizedBy.trim().length === 0) {
    return { ok: false, error: { code: "generate-unauthorized", message: "执行生成必须由创作者确认授权。" } };
  }
  if (host.readWriteMode() === "readonly") {
    return { ok: false, error: { code: "readonly-mode-forbidden", message: "当前处于只读保护模式，禁止发起生成。" } };
  }

  const expanded = expandItemsForExecution(input.snapshot.items);
  const guardKey = continuationGuardKey(host.projectRoot, input.snapshot.id);
  if (continuingBatchIds.has(guardKey)) {
    return {
      ok: false,
      error: { code: "generation-authorization-stale", message: "该授权快照正在提交中，请勿重复点击。" },
    };
  }
  continuingBatchIds.add(guardKey);
  try {
    if (input.path === "all") {
      if (expanded.length > 50) {
        return {
          ok: false,
          error: { code: "batch-limit-exceeded", message: `走法 1「全部生成」单批最多 50 项（当前共 ${expanded.length} 项）；请改用「先做前 2 条」分批执行。` },
        };
      }
      const existingContinuation = await getContinuationBatch(host.projectRoot, input.snapshot.id);
      if (existingContinuation !== null) {
        return {
          ok: false,
          error: { code: "generation-authorization-stale", message: "该授权快照已创建续做批次，禁止重复使用。" },
        };
      }
      const authorized = await host.authorizeGenerationBatch({
        authorized: true,
        authorizedBy: input.authorizedBy,
        snapshot: input.snapshot,
        initiator: input.initiator ?? "creator",
        ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
      });
      if (!authorized.ok) return authorized;
      return {
        ok: true,
        data: { mode: "all", batchId: authorized.data.batchId, tasks: authorized.data.tasks, continuation: null as ContinuationBatchRecord | null },
      };
    }

    // 走法 2：先做前 2 条，剩余全部落盘至 .cranefilm/batch-continuations.json。
    if (host.validateBatchSnapshot) {
      const checked = host.validateBatchSnapshot(input.snapshot);
      if (!checked.ok) return checked;
    } else if (snapshotFingerprint(input.snapshot) !== input.snapshot.fingerprint) {
      return {
        ok: false,
        error: { code: "generation-authorization-stale", message: "授权快照指纹校验失败，请重新预览并授权。" },
      };
    }
    const existingContinuation = await getContinuationBatch(host.projectRoot, input.snapshot.id);
    if (existingContinuation !== null) {
      return {
        ok: false,
        error: { code: "generation-authorization-stale", message: "该授权快照已创建续做批次，禁止重复使用。" },
      };
    }

    const firstTwo = expanded.slice(0, 2);
    const remaining = expanded.slice(2);
    const subPrepared = await host.prepareGenerationBatch({
      items: firstTwo.map((item) => stripPreparedItem(item)),
      concurrencyLimit: input.snapshot.concurrencyLimit,
      batchLimit: 50,
      ...(input.snapshot.skipKeyframeGate === undefined ? {} : { skipKeyframeGate: input.snapshot.skipKeyframeGate }),
      ...(input.snapshot.skipKeyframeGateReason === undefined ? {} : { skipKeyframeGateReason: input.snapshot.skipKeyframeGateReason }),
    });
    if (!subPrepared.ok) return subPrepared;

    const continuationBatchId = input.snapshot.id;
    let persistedContinuation: ContinuationBatchRecord | null = null;
    const persistContinuationRecord = async (taskIds: string[]): Promise<ContinuationBatchRecord> => {
      const now = new Date().toISOString();
      const continuationRecord: ContinuationBatchRecord = {
        batchId: continuationBatchId,
        mode: "first-two",
        status: remaining.length === 0 ? "completed" : "active",
        authorizedBy: input.authorizedBy.trim(),
        initiator: input.initiator ?? "creator",
        ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
        totalCount: expanded.length,
        enqueuedTaskIds: taskIds,
        remainingItems: remaining,
        concurrencyLimit: input.snapshot.concurrencyLimit,
        pricingUpdatedAt: input.snapshot.pricingUpdatedAt,
        ...(input.snapshot.skipKeyframeGate === undefined ? {} : { skipKeyframeGate: input.snapshot.skipKeyframeGate }),
        ...(input.snapshot.skipKeyframeGateReason === undefined ? {} : { skipKeyframeGateReason: input.snapshot.skipKeyframeGateReason }),
        createdAt: now,
        updatedAt: now,
      };
      await upsertContinuationBatch(host.projectRoot, continuationRecord, { createOnly: true });
      persistedContinuation = continuationRecord;
      return continuationRecord;
    };

    const authorized = await host.authorizeGenerationBatch({
      authorized: true,
      authorizedBy: input.authorizedBy,
      snapshot: subPrepared.data,
      initiator: input.initiator ?? "creator",
      ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
      continuationBatchId,
      consumeParentSnapshot: true,
      onBeforeEnqueue: async ({ taskIds }) => {
        await persistContinuationRecord(taskIds);
      },
    });
    if (!authorized.ok) return authorized;

    let finalContinuation: ContinuationBatchRecord | null = persistedContinuation;
    if (finalContinuation === null) {
      try {
        finalContinuation = await persistContinuationRecord(authorized.data.tasks.map((t: TaskView) => t.id));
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
    return {
      ok: true,
      data: {
        mode: "first-two",
        batchId: continuationBatchId,
        tasks: authorized.data.tasks,
        continuation: finalContinuation,
      },
    };
  } finally {
    continuingBatchIds.delete(guardKey);
  }
}

function stripPreparedItem(item: BatchItem): Record<string, unknown> {
  return {
    objectId: item.objectId,
    category: item.category,
    purpose: item.purpose,
    prompt: item.prompt,
    count: item.count ?? 1,
    ...(item.duration === undefined ? {} : { duration: item.duration }),
    ...(item.aspect === undefined ? {} : { aspect: item.aspect }),
    ...(item.resolution === undefined ? {} : { resolution: item.resolution }),
    ...(item.modeType === undefined ? {} : { modeType: item.modeType }),
    platform: item.platform,
    model: item.model,
    scenario: item.scenario,
    references: item.references,
    ...(item.extraParams === undefined ? {} : { extraParams: item.extraParams }),
    ...(item.skipKeyframeGate === undefined ? {} : { skipKeyframeGate: item.skipKeyframeGate }),
    ...(item.targetOutputDir === undefined ? {} : { targetOutputDir: item.targetOutputDir }),
  };
}

const continuingBatchIds = new Set<string>();

function continuationGuardKey(projectRoot: string, batchId: string): string {
  const normalizedRoot = process.platform === "win32" ? path.resolve(projectRoot).toLowerCase() : path.resolve(projectRoot);
  return `${normalizedRoot}::${batchId}`;
}

export async function continueContinuationBatchGate(
  host: AiGateHost,
  input: {
    batchId: string;
    action: "next-two" | "all-remaining" | "refresh-prompts" | "cancel";
    authorizedBy?: string;
    updatedPrompts?: Array<{ index: number; prompt: string }>;
  },
): Promise<StructuredToolResult<{ continuation: ContinuationBatchRecord; tasks: TaskView[] }>> {
  if (host.readWriteMode() === "readonly") {
    return { ok: false, error: { code: "readonly-mode-forbidden", message: "当前处于只读保护模式，禁止变更续做清单或任务队列。" } };
  }
  const guardKey = continuationGuardKey(host.projectRoot, input.batchId);
  if (continuingBatchIds.has(guardKey)) {
    return {
      ok: false,
      error: { code: "continuation-in-flight", message: "该续做批次正在处理中，请勿重复点击提交。" },
    };
  }
  continuingBatchIds.add(guardKey);
  try {
  const existing = await getContinuationBatch(host.projectRoot, input.batchId);
  if (existing === null) {
    return { ok: false, error: { code: "continuation-not-found", message: `未找到待续做清单：${input.batchId}` } };
  }

  if (input.action === "cancel") {
    const cancelled = (await mutateContinuationBatch(host.projectRoot, input.batchId, (curr) => ({
      ...curr,
      status: "cancelled",
      remainingItems: [],
    })))!;
    return { ok: true, data: { continuation: cancelled, tasks: [] } };
  }

  if (input.action === "refresh-prompts") {
    if (existing.status === "cancelled") {
      return { ok: false, error: { code: "continuation-cancelled", message: "该续做批次已取消，禁止刷新提示词或恢复执行。" } };
    }
    const promptUpdates = input.updatedPrompts ?? [];
    for (const u of promptUpdates) {
      if (typeof u.prompt !== "string" || u.prompt.trim().length === 0) {
        return { ok: false, error: { code: "invalid-input", message: `第 ${u.index + 1} 项提示词不能为空。` } };
      }
    }
    const updatedMap = new Map(promptUpdates.map((u) => [u.index, u.prompt.trim()]));
    const refreshed = (await mutateContinuationBatch(host.projectRoot, input.batchId, (curr) => ({
      ...curr,
      status: curr.remainingItems.length === 0 ? "completed" : "active",
      pausedReason: undefined,
      remainingItems: curr.remainingItems.map((item, idx) =>
        updatedMap.has(idx) ? { ...item, prompt: updatedMap.get(idx)! } : item,
      ),
    })))!;
    return { ok: true, data: { continuation: refreshed, tasks: [] } };
  }

  if (existing.status === "cancelled" || existing.status === "completed" || existing.remainingItems.length === 0) {
    return { ok: false, error: { code: "continuation-empty", message: "该批次待续做清单已全部完成或已取消。" } };
  }

  // 检查前序已触发任务是否存在失败/需核查/停顿，或是否被人工标记重看：若存在则自动暂停续跑！
  const reviewStore = await readMediaReviewStore(host.projectRoot);
  const predecessorIssues: string[] = [];
  if (reviewStore.status === "invalid" && existing.enqueuedTaskIds.length > 0) {
    predecessorIssues.push(reviewStore.warning);
  }
  for (const tid of existing.enqueuedTaskIds) {
    let t = host.getTask(tid);
    if (t === null) continue;
    const visited = new Set<string>([tid]);
    while (t.retriedByTaskId !== undefined && !visited.has(t.retriedByTaskId)) {
      visited.add(t.retriedByTaskId);
      const replacement = host.getTask(t.retriedByTaskId);
      if (replacement === null) break;
      t = replacement;
    }
    if (
      t.lifecycleState === "paused-for-auth"
      || t.lifecycleState === "paused-stale"
      || t.lifecycleState === "submission-uncertain"
      || t.failureClass !== undefined
      || (t.state === "finished" && t.result?.ok === false)
    ) {
      predecessorIssues.push(`${t.generation?.item.objectId ?? tid}（${t.result?.ok === false ? t.result.error.message : t.progressHint ?? "异常"}）`);
    } else if (t.generation !== undefined) {
      const targetShotId = canonicalMediaObjectId(t.generation.item.objectId);
      if (reviewStore.needsRecheck.some((marker) => marker.identityKey.includes(`:${targetShotId}/`))) {
        predecessorIssues.push(`${targetShotId} 被标记需重看`);
      }
    }
  }
  if (predecessorIssues.length > 0) {
    const reason = `前序批次存在异常或需重看（${predecessorIssues[0]}），已自动暂停续跑；处理或刷新清单后方可继续。`;
    await mutateContinuationBatch(host.projectRoot, input.batchId, (curr) => ({
      ...curr,
      status: "paused",
      pausedReason: reason,
    }));
    return { ok: false, error: { code: "continuation-paused", message: reason } };
  }

  if (input.action === "all-remaining" && existing.remainingItems.length > 50) {
    return {
      ok: false,
      error: {
        code: "batch-limit-exceeded",
        message: `待续做剩余共 ${existing.remainingItems.length} 项，超过单批 50 项授权上限；请先点「续做 2 条」推进至 50 项以内后再点「其余全做」。`,
      },
    };
  }
  const sliceCount = input.action === "next-two" ? 2 : existing.remainingItems.length;
  const nextSlice = existing.remainingItems.slice(0, sliceCount);
  const nextRemaining = existing.remainingItems.slice(sliceCount);

  const subPrepared = await host.prepareGenerationBatch({
    items: nextSlice.map((item) => stripPreparedItem(item)),
    concurrencyLimit: existing.concurrencyLimit,
    batchLimit: 50,
    ...(existing.skipKeyframeGate === undefined ? {} : { skipKeyframeGate: existing.skipKeyframeGate }),
    ...(existing.skipKeyframeGateReason === undefined ? {} : { skipKeyframeGateReason: existing.skipKeyframeGateReason }),
  });
  if (!subPrepared.ok) return subPrepared;

  const authorized = await host.authorizeGenerationBatch({
    authorized: true,
    authorizedBy: input.authorizedBy?.trim() || existing.authorizedBy,
    snapshot: subPrepared.data,
    initiator: existing.initiator,
    ...(existing.conversationId === undefined ? {} : { conversationId: existing.conversationId }),
    continuationBatchId: existing.batchId,
  });
  if (!authorized.ok) return authorized;

  const updated = (await mutateContinuationBatch(host.projectRoot, input.batchId, (curr) => ({
    ...curr,
    status: nextRemaining.length === 0 ? "completed" : "active",
    pausedReason: undefined,
    enqueuedTaskIds: [...curr.enqueuedTaskIds, ...authorized.data.tasks.map((t: TaskView) => t.id)],
    remainingItems: nextRemaining,
  })))!;

  return { ok: true, data: { continuation: updated, tasks: authorized.data.tasks } };
  } finally {
    continuingBatchIds.delete(guardKey);
  }
}

export async function manageGenerationTaskGate(
  host: AiGateHost,
  input: {
    taskId: string;
    action: "cancel-queued" | "abandon" | "redownload" | "recheck-remote" | "retry-failed";
  },
): Promise<StructuredToolResult<TaskView>> {
  if (host.readWriteMode() === "readonly") {
    return { ok: false, error: { code: "readonly-mode-forbidden", message: "当前处于只读保护模式，禁止变更续做清单或任务队列。" } };
  }
  const task = host.getTask(input.taskId);
  if (task === null) {
    return { ok: false, error: { code: "task-not-found", message: `任务不存在：${input.taskId}` } };
  }
  switch (input.action) {
    case "cancel-queued": {
      if (task.initiator !== "ai" || task.state !== "queued" || task.platformReceipt !== undefined) {
        return {
          ok: false,
          error: {
            code: "cancel-queued-not-allowed",
            message: "仅支持对本地排队中且尚未提交平台的 AI 发起任务执行免费撤队；已提交平台请改用放弃跟踪。",
          },
        };
      }
      return host.cancelTask(input.taskId);
    }
    case "abandon":
      return host.cancelTask(input.taskId);
    case "redownload":
      return host.redownloadTask(input.taskId);
    case "recheck-remote":
      return host.recheckRemoteTask(input.taskId);
    case "retry-failed":
      // AI 管理门禁严禁为真实付费平台自动附带 confirmed: true，防止绕过创作者二次扣费确认。
      return host.retryFailedTask(input.taskId);
  }
}

export { listContinuationBatches, getContinuationBatch };
export type { ContinuationBatchRecord };
