// 生成批次授权快照：接入 65 模型目录 + 独立单价表（MODEL_PRICING_UPDATED_AT）+ 占位符顺序核对 + 幂等键 + 上游全指纹。
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  DEFAULT_IMAGE_MODEL_KEY,
  DEFAULT_VIDEO_MODEL_KEY,
  MODE_TYPE_LABELS,
  findModelByKey,
  getVideoDurationSpec,
  resolveLegacyVideoModelKey,
  validateModelSettings,
} from "cranefilm/lib/libtv/model-catalog";
import { MODEL_PRICING_UPDATED_AT, estimateGenerationCredits } from "cranefilm/lib/libtv/model-pricing";
import { computeOrderHash, promptPlaceholders } from "../references/asset-cache.js";
import { assertSafeProjectMediaReference } from "../references/safe-media-ref.js";
import { checkVideoDuration } from "../project/model-duration.js";
import { isSafeTargetOutputDir, normalizeCatalogModelSettings, parseGenerationInput, type GenerationRequest } from "./generation.js";
import { sanitizeExtraParams } from "./platform-types.js";
import { DEFAULT_GENERATION_CONCURRENCY } from "./concurrency-policy.js";

const referenceSchema = z
  .object({
    path: z.string().min(1),
    version: z.string().min(1).default("1"),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    referenceId: z.string().min(1).optional(),
    cropId: z.string().min(1).optional(),
    intent: z.enum(["character", "outfit", "scene_mood", "object_shape", "composition", "color_style"]).optional(),
    characterSubtype: z.enum(["face_only", "full_outfit"]).optional(),
    strength: z.enum(["light", "balanced", "strict"]).optional(),
  })
  .strict();

const ALL_SCENARIOS = [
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

export type GenerationPlatformName = "mock" | "libtv" | "dreamina";

const itemSchema = z
  .object({
    objectId: z.string().min(1),
    category: z.enum(["character", "scene", "prop", "style", "keyframe", "video"]),
    purpose: z.string().min(1),
    prompt: z.string().min(1),
    count: z.number().int().positive().default(1),
    duration: z.string().min(1).optional(),
    aspect: z.string().min(1).optional(),
    resolution: z.string().min(1).optional(),
    quality: z.string().min(1).optional(),
    modeType: z.string().min(1).optional(),
    platform: z.enum(["mock", "libtv", "dreamina", "auto"]).optional(),
    model: z.string().min(1).max(120).optional(),
    scenario: z.enum(ALL_SCENARIOS).default("success"),
    references: z.array(referenceSchema).default([]),
    extraParams: z.record(z.string(), z.unknown()).optional(),
    sourceFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    skipKeyframeGate: z.boolean().optional(),
    targetOutputDir: z
      .string()
      .min(1)
      .refine(isSafeTargetOutputDir, "输出目录不合法：禁止隐藏/系统目录（如 .cranefilm、.git）、绝对路径、路径穿越或非法字符")
      .optional(),
    estimatedCredits: z.number().finite().optional(),
    pricingUpdatedAt: z.string().optional(),
    orderHash: z.string().optional(),
  })
  .strict();

export const batchPrepareSchema = z
  .object({
    items: z.array(itemSchema).min(1),
    concurrencyLimit: z.number().int().positive().default(DEFAULT_GENERATION_CONCURRENCY),
    batchLimit: z.number().int().positive().max(50, "手工单批上限最高 50 项").default(50),
    skipKeyframeGate: z.boolean().optional(),
    skipKeyframeGateReason: z.string().max(240).optional(),
  })
  .strict();

const internalAiContinuationPrepareSchema = batchPrepareSchema.extend({
  batchLimit: z.number().int().positive().max(1000).default(50),
});

export type BatchReference = z.infer<typeof referenceSchema>;
export type BatchItem = Omit<z.infer<typeof itemSchema>, "platform"> & {
  platform: GenerationPlatformName;
  model: string;
  pricingUpdatedAt?: string;
  orderHash?: string;
  estimatedCredits?: number;
};

export interface BatchSnapshot {
  id: string;
  createdAt: string;
  fingerprint: string;
  items: BatchItem[];
  totalCount: number;
  estimatedAmount: number;
  pricingUpdatedAt?: string;
  batchLimit: number;
  concurrencyLimit: number;
  costKind: "simulated" | "estimated";
  costDescription: string;
  skipKeyframeGate?: boolean;
  skipKeyframeGateReason?: string;
}

export interface BatchAuthorization {
  authorizedBy: string;
  authorizedAt: string;
  taskIds: string[];
}

export interface BatchRecord {
  snapshot: BatchSnapshot;
  authorization?: BatchAuthorization;
}

export interface BatchTaskBinding {
  batchId: string;
  snapshotFingerprint: string;
  itemIndex: number;
  ordinal: number;
  item: BatchItem;
  estimatedAmount: number;
  pricingUpdatedAt?: string;
  actualCredits?: number;
  concurrencyLimit: number;
  idempotencyKey?: string;
  attemptNumber?: number;
}

export interface PlatformReceipt {
  platformTaskId: string;
  submittedAt: string;
  platform: string;
  cdnUrl?: string;
  actualCredits?: number;
}

export interface GenerationCheckpoint {
  receipt: PlatformReceipt;
  mediaVersion?: number;
  summary?: unknown;
}

export function normalizeModeType(modeType: string | undefined): string | undefined {
  if (modeType === "first_last") return "frames2video";
  return modeType;
}

export function resolveCatalogModelKey(category: BatchItem["category"], requestedModel?: string): string {
  const raw = requestedModel?.trim();
  if (!raw) {
    return category === "video" ? DEFAULT_VIDEO_MODEL_KEY : DEFAULT_IMAGE_MODEL_KEY;
  }
  if (raw === "mock-v1") {
    throw new Error("mock-v1 已淘汰，请改用 65 模型目录中的正式模型（默认图片 lib-image-2.6-s，默认视频 star-video2.5）。");
  }
  const resolved = category === "video" ? resolveLegacyVideoModelKey(raw) : raw;
  const model = findModelByKey(resolved);
  if (model === undefined) {
    throw new Error(`未收录的模型标识：${raw}（请从 65 模型目录中选择可用模型）。`);
  }
  const expectedModality = category === "video" ? "video" : "image";
  if (model.modality !== expectedModality) {
    throw new Error(`模型「${model.name}」为${model.modality === "video" ? "视频" : "图片"}模型，不能用于当前类别（${category}）。`);
  }
  return model.key;
}

export { sanitizeExtraParams };

export function buildModelSettingsInput(item: {
  category: BatchItem["category"];
  model: string;
  count?: number;
  duration?: string;
  aspect?: string;
  resolution?: string;
  quality?: string;
  modeType?: string;
  references: BatchReference[];
  extraParams?: Record<string, unknown>;
}): { modeType: string; settings: Record<string, unknown>; durationSeconds?: number } {
  return normalizeCatalogModelSettings({
    category: item.category,
    model: item.model,
    refCount: item.references.length,
    ...(item.count !== undefined ? { count: item.count } : {}),
    ...(item.duration !== undefined ? { duration: item.duration } : {}),
    ...(item.aspect !== undefined ? { aspect: item.aspect } : {}),
    ...(item.resolution !== undefined ? { resolution: item.resolution } : {}),
    ...(item.quality !== undefined ? { quality: item.quality } : {}),
    ...(item.modeType !== undefined ? { modeType: item.modeType } : {}),
    ...(item.extraParams !== undefined ? { extraParams: item.extraParams } : {}),
    includeExplicitWhenUnknown: true,
  });
}

export function simulatedUnitCost(item: Pick<BatchItem, "category" | "duration" | "model" | "resolution" | "aspect" | "modeType" | "extraParams" | "references" | "estimatedCredits">): number {
  if (typeof item.estimatedCredits === "number" && Number.isFinite(item.estimatedCredits) && item.estimatedCredits > 0) {
    return item.estimatedCredits;
  }
  const modelKey = resolveCatalogModelKey(item.category, item.model);
  const { settings, durationSeconds } = buildModelSettingsInput({
    category: item.category,
    model: modelKey,
    duration: item.duration,
    aspect: item.aspect,
    resolution: item.resolution,
    modeType: item.modeType,
    references: item.references ?? [],
    extraParams: item.extraParams,
  });
  const catalogModel = findModelByKey(modelKey);
  const effectiveUnitCount = catalogModel?.fixedCount ? (catalogModel.counts[0] ?? 1) : 1;
  const estimate = estimateGenerationCredits({
    modelKey,
    count: effectiveUnitCount,
    ...(durationSeconds === undefined ? {} : { durationSeconds }),
    settings,
  });
  return estimate.credits;
}

export function computeBatchIdempotencyKey(input: {
  batchId: string;
  ordinal: number;
  objectId: string;
  category: string;
  purpose: string;
  model: string;
  prompt: string;
  duration?: string;
  aspect?: string;
  resolution?: string;
  modeType?: string;
  references: BatchReference[];
  attemptNumber?: number;
}): string {
  const payload = {
    batchId: input.batchId,
    ordinal: input.ordinal,
    objectId: input.objectId,
    category: input.category,
    purpose: input.purpose,
    model: input.model,
    prompt: input.prompt,
    duration: input.duration ?? null,
    aspect: input.aspect ?? null,
    resolution: input.resolution ?? null,
    modeType: normalizeModeType(input.modeType) ?? null,
    references: input.references.map((ref) => ({ path: ref.path, sha256: ref.sha256, cropId: ref.cropId ?? null })),
    attemptNumber: input.attemptNumber ?? 1,
  };
  return `avw-idem-${createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 32)}`;
}

export function snapshotFingerprint(snapshot: Omit<BatchSnapshot, "fingerprint"> | BatchSnapshot): string {
  const {
    id,
    createdAt,
    items,
    totalCount,
    estimatedAmount,
    pricingUpdatedAt,
    batchLimit,
    concurrencyLimit,
    costKind,
    costDescription,
    skipKeyframeGate,
    skipKeyframeGateReason,
  } = snapshot;
  return createHash("sha256")
    .update(
      JSON.stringify({
        id,
        createdAt,
        items,
        totalCount,
        estimatedAmount,
        pricingUpdatedAt,
        batchLimit,
        concurrencyLimit,
        costKind,
        costDescription,
        ...(skipKeyframeGate === undefined ? {} : { skipKeyframeGate }),
        ...(skipKeyframeGateReason === undefined ? {} : { skipKeyframeGateReason }),
      }),
    )
    .digest("hex");
}

export function prepareSnapshot(
  input: unknown,
  cap?: number,
  options?: { allowInternalOver50?: boolean; defaultPlatform?: GenerationPlatformName },
): BatchSnapshot {
  const parsed = options?.allowInternalOver50 === true
    ? internalAiContinuationPrepareSchema.parse(input)
    : batchPrepareSchema.parse(input);
  const concurrencyLimit = cap === undefined || !Number.isFinite(cap) || cap < 1
    ? parsed.concurrencyLimit
    : Math.min(parsed.concurrencyLimit, Math.floor(cap));
  const fallbackPlatform: GenerationPlatformName = options?.defaultPlatform ?? "mock";

  const normalizedItems: BatchItem[] = [];
  for (const rawItem of parsed.items) {
    const resolvedModel = resolveCatalogModelKey(rawItem.category, rawItem.model);
    const normalizedMode = normalizeModeType(rawItem.modeType);
    const resolvedPlatform: GenerationPlatformName =
      rawItem.platform === "dreamina"
        ? "dreamina"
        : rawItem.platform === "libtv"
          ? "libtv"
          : rawItem.platform === "mock"
            ? "mock"
            : fallbackPlatform;
    const sanitizedExtra = rawItem.extraParams === undefined ? undefined : sanitizeExtraParams(rawItem.extraParams);
    const item = {
      ...rawItem,
      platform: resolvedPlatform,
      model: resolvedModel,
      ...(normalizedMode === undefined ? {} : { modeType: normalizedMode }),
      ...(sanitizedExtra === undefined ? {} : { extraParams: sanitizedExtra }),
    };

    const checked = parseGenerationInput({
      authorized: true,
      authorizedBy: "快照校验",
      category: item.category,
      objectId: item.objectId,
      purpose: item.purpose,
      prompt: item.prompt,
      scenario: item.scenario,
      ...(item.duration === undefined ? {} : { duration: item.duration }),
      ...(item.aspect === undefined ? {} : { aspect: item.aspect }),
      model: resolvedModel,
      ...(item.modeType === undefined ? {} : { modeType: item.modeType }),
      ...(item.resolution === undefined ? {} : { resolution: item.resolution }),
      ...(item.quality === undefined ? {} : { quality: item.quality }),
    });
    if (!checked.ok) throw new Error(checked.message);
    // 65 模型参数终验。
    const { modeType, settings, durationSeconds } = buildModelSettingsInput(item);
    const catalogModel = findModelByKey(resolvedModel);
    const videoDurationSpec =
      item.category === "video" && catalogModel?.modality === "video"
        ? getVideoDurationSpec(catalogModel, modeType, settings)
        : null;
    if (item.duration !== undefined) {
      const durTrimmed = item.duration.trim().toLowerCase();
      const isAutoDur = durTrimmed === "auto" || durTrimmed === "0" || durTrimmed === "0s";
      if (isAutoDur) {
        if (!(videoDurationSpec !== null && (videoDurationSpec.kind === "auto" || videoDurationSpec.kind === "none"))) {
          throw new Error("时长必须为正数秒。");
        }
      } else if (!/^\d+(?:\.\d+)?(?:秒|s)?$/u.test(durTrimmed) || Number.parseFloat(durTrimmed) <= 0) {
        throw new Error("时长必须为正数秒。");
      }
    }

    // 占位符序检查：提示词中出现的 {{Image N}} / {{Mixed N}} 不能超出已挂载参考槽位数。
    const placeholders = promptPlaceholders(item.prompt);
    const invalidSlots = placeholders.filter((slot) => slot.index < 1 || slot.index > item.references.length);
    if (invalidSlots.length > 0) {
      throw new Error(
        `提示词引用了未挂载的参考槽位：${invalidSlots.map((slot) => `{{${slot.kind} ${slot.index}}}`).join("、")}（当前挂载 ${item.references.length} 张）。`,
      );
    }

    if (item.category === "video" && durationSeconds !== undefined) {
      if (videoDurationSpec !== null && videoDurationSpec.kind === "range" && typeof videoDurationSpec.min === "number" && typeof videoDurationSpec.max === "number") {
        if (durationSeconds < videoDurationSpec.min || durationSeconds > videoDurationSpec.max) {
          throw new Error(
            `所选模型「${resolvedModel}」（${MODE_TYPE_LABELS[modeType] ?? modeType}）不支持 ${durationSeconds} 秒（可用：${videoDurationSpec.min}—${videoDurationSpec.max} 秒）。`,
          );
        }
      } else if (videoDurationSpec !== null && videoDurationSpec.kind === "discrete" && videoDurationSpec.allowed.length > 0) {
        if (!videoDurationSpec.allowed.includes(durationSeconds)) {
          throw new Error(
            `所选模型「${resolvedModel}」（${MODE_TYPE_LABELS[modeType] ?? modeType}）不支持 ${durationSeconds} 秒（可用：${videoDurationSpec.allowed.join(" / ")} 秒）。`,
          );
        }
      } else if (videoDurationSpec === null || (videoDurationSpec.kind !== "auto" && videoDurationSpec.kind !== "none")) {
        const durationCheck = checkVideoDuration(resolvedModel, durationSeconds);
        if (!durationCheck.supported) {
          throw new Error(durationCheck.message);
        }
      }
    }
    const modelCheck = validateModelSettings(resolvedModel, modeType, settings, {
      imageCount: item.references.length,
      videoCount: 0,
      audioCount: 0,
    });
    if (!modelCheck.valid) {
      throw new Error(modelCheck.reason ?? `模型参数不满足 ${resolvedModel}（${MODE_TYPE_LABELS[modeType] ?? modeType}）要求。`);
    }

    const effectiveUnitCount = catalogModel?.fixedCount ? (catalogModel.counts[0] ?? 1) : 1;
    const estimate = estimateGenerationCredits({
      modelKey: resolvedModel,
      count: effectiveUnitCount,
      ...(durationSeconds === undefined ? {} : { durationSeconds }),
      settings,
    });
    const orderHash = computeOrderHash(
      item.objectId,
      modeType,
      item.category,
      item.prompt,
      item.references.map((ref) => `${ref.path}:${ref.sha256}`),
    );
    normalizedItems.push({
      ...item,
      estimatedCredits: estimate.credits,
      pricingUpdatedAt: estimate.updatedAt,
      orderHash,
    });
  }

  const totalCount = normalizedItems.reduce((sum, item) => sum + item.count, 0);
  if (totalCount > parsed.batchLimit) {
    throw new Error(`本批共 ${totalCount} 项，超过单批上限 ${parsed.batchLimit}，请调整清单后重新授权。`);
  }
  const estimatedAmount = normalizedItems.reduce((sum, item) => sum + simulatedUnitCost(item) * item.count, 0);
  if (!Number.isSafeInteger(totalCount) || !Number.isSafeInteger(estimatedAmount)) {
    throw new Error("数量或估算点数超出安全整数范围。");
  }
  const hasRealPlatform = normalizedItems.some((item) => item.platform === "libtv" || item.platform === "dreamina");
  const costKind: BatchSnapshot["costKind"] = hasRealPlatform ? "estimated" : "simulated";
  const fixedCountNotes = [...new Set(
    normalizedItems
      .map((item) => {
        const cm = findModelByKey(item.model);
        return cm?.fixedCount ? `${cm.key} 每项出 ${cm.counts[0] ?? 1} 张` : null;
      })
      .filter((entry): entry is string => entry !== null),
  )];
  const fixedCountSuffix = fixedCountNotes.length > 0 ? `；含固定出图模型（${fixedCountNotes.join("、")}）` : "";
  const costDescription = hasRealPlatform
    ? `真实平台（LibTV）按价目表估算点数（更新日期：${MODEL_PRICING_UPDATED_AT}${fixedCountSuffix}），实际以平台扣费为准。`
    : `本地模拟平台，不产生真实扣费（按 65 模型价目表估算，更新日期：${MODEL_PRICING_UPDATED_AT}${fixedCountSuffix}）。`;
  const base: Omit<BatchSnapshot, "fingerprint"> = {
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    items: normalizedItems,
    totalCount,
    estimatedAmount,
    pricingUpdatedAt: MODEL_PRICING_UPDATED_AT,
    batchLimit: parsed.batchLimit,
    concurrencyLimit,
    costKind,
    costDescription,
    ...(parsed.skipKeyframeGate === undefined ? {} : { skipKeyframeGate: parsed.skipKeyframeGate }),
    ...(parsed.skipKeyframeGateReason === undefined ? {} : { skipKeyframeGateReason: parsed.skipKeyframeGateReason }),
  };
  return { ...base, fingerprint: snapshotFingerprint(base) };
}

export function requestFromBinding(binding: BatchTaskBinding, authorizedBy: string): GenerationRequest {
  const item = binding.item;
  return {
    authorized: true,
    authorizedBy,
    category: item.category,
    objectId: item.objectId,
    purpose: item.purpose,
    prompt: item.prompt,
    scenario: item.scenario,
    ...(item.duration === undefined ? {} : { duration: item.duration }),
    ...(item.aspect === undefined ? {} : { aspect: item.aspect }),
    ...(item.resolution === undefined ? {} : { resolution: item.resolution }),
    ...(item.quality === undefined ? {} : { quality: item.quality }),
    ...(item.modeType === undefined ? {} : { modeType: item.modeType }),
    ...(item.extraParams === undefined ? {} : { extraParams: sanitizeExtraParams(item.extraParams) }),
    model: item.model,
    references: item.references,
    ...(binding.idempotencyKey === undefined ? {} : { idempotencyKey: binding.idempotencyKey }),
    ...(binding.estimatedAmount === undefined ? {} : { estimatedCredits: binding.estimatedAmount }),
    ...(item.targetOutputDir === undefined ? {} : { targetOutputDir: item.targetOutputDir }),
  };
}

export async function verifyReferences(projectRoot: string, references: BatchReference[]): Promise<void> {
  for (const reference of references) {
    const safe = await assertSafeProjectMediaReference(projectRoot, reference.path);
    if (createHash("sha256").update(await readFile(safe.absPath)).digest("hex") !== reference.sha256) {
      throw new Error("参考图版本内容已变化，必须重新授权。");
    }
  }
}
