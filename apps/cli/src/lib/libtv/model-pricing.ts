import {
  findModelByKey,
  getVideoDurationSpec,
  isSwitchOn,
  resolveLegacyVideoModelKey,
  type ModelModality
} from "./model-catalog.js";

/**
 * LibTV（哩布视频平台）独立可维护的 65 模型固定点数参考单价表。
 * 所有估价结果均显式标注 isEstimate: true 与 updatedAt，平台调价时只需更新本文件。
 */
export const MODEL_PRICING_UPDATED_AT = "2026-12-25";

export interface ModelPricingEntry {
  modelKey: string;
  modality: ModelModality;
  unit: "per-image" | "per-second" | "per-generation";
  baseCredits: number;
  resolutionMultipliers?: Record<string, number>;
  qualityMultipliers?: Record<string, number>;
  soundMultiplier?: number;
  isEstimate: true;
  updatedAt: string;
  notes?: string;
}

export interface CreditEstimateInput {
  modelKey: string;
  modality?: ModelModality;
  count?: number;
  durationSeconds?: number;
  settings?: Record<string, unknown>;
}

export interface CreditEstimateResult {
  modelKey: string;
  modality: ModelModality;
  credits: number;
  unitCredits: number;
  isEstimate: true;
  updatedAt: string;
  breakdown: string;
}

function imageEntry(
  modelKey: string,
  baseCredits: number,
  options?: {
    resolutionMultipliers?: Record<string, number>;
    qualityMultipliers?: Record<string, number>;
    notes?: string;
  }
): [string, ModelPricingEntry] {
  return [
    modelKey,
    {
      modelKey,
      modality: "image",
      unit: "per-image",
      baseCredits,
      ...(options?.resolutionMultipliers ? { resolutionMultipliers: options.resolutionMultipliers } : {}),
      ...(options?.qualityMultipliers ? { qualityMultipliers: options.qualityMultipliers } : {}),
      isEstimate: true,
      updatedAt: MODEL_PRICING_UPDATED_AT,
      ...(options?.notes ? { notes: options.notes } : {})
    }
  ];
}

function videoEntry(
  modelKey: string,
  baseCredits: number,
  options?: {
    unit?: "per-second" | "per-generation";
    resolutionMultipliers?: Record<string, number>;
    qualityMultipliers?: Record<string, number>;
    soundMultiplier?: number;
    notes?: string;
  }
): [string, ModelPricingEntry] {
  return [
    modelKey,
    {
      modelKey,
      modality: "video",
      unit: options?.unit ?? "per-second",
      baseCredits,
      ...(options?.resolutionMultipliers ? { resolutionMultipliers: options.resolutionMultipliers } : {}),
      ...(options?.qualityMultipliers ? { qualityMultipliers: options.qualityMultipliers } : {}),
      ...(options?.soundMultiplier !== undefined ? { soundMultiplier: options.soundMultiplier } : {}),
      isEstimate: true,
      updatedAt: MODEL_PRICING_UPDATED_AT,
      ...(options?.notes ? { notes: options.notes } : {})
    }
  ];
}

const STANDARD_IMAGE_RES = { "1K": 1, "2K": 1.2, "4K": 2 };
const STANDARD_IMAGE_QUALITY = { low: 0.8, medium: 1, high: 1.4, xhigh: 1.8, max: 2.2 };
const LIB_IMAGE_2_QUALITY = { low: 0.8, medium: 1, high: 1.4 };
const STANDARD_VIDEO_RES = {
  auto: 1,
  "480p": 0.7,
  "512P": 0.75,
  "540P": 0.8,
  "720p": 1,
  "720P": 1,
  std: 1,
  "768P": 1,
  "1080p": 1.5,
  "1080P": 1.5,
  pro: 1.5,
  "2k": 1.8,
  "4k": 2.4
};
const KLING_QUALITY_4K = { low: 1, high: 1.4, "4k": 2.4 };
const KLING_QUALITY_STD = { low: 1, high: 1.4 };

export const MODEL_PRICING_TABLE: Record<string, ModelPricingEntry> = Object.fromEntries([
  // 26 个图像模型
  imageEntry("lib-prism", 10, { resolutionMultipliers: STANDARD_IMAGE_RES, notes: "AutoPic 智能优化生图参考估算" }),
  imageEntry("lib-image-2.6-a", 6, { resolutionMultipliers: STANDARD_IMAGE_RES, qualityMultipliers: STANDARD_IMAGE_QUALITY }),
  imageEntry("lib-image-2.6-s", 10, { resolutionMultipliers: STANDARD_IMAGE_RES, qualityMultipliers: STANDARD_IMAGE_QUALITY }),
  imageEntry("kling-image-4.0", 12, { resolutionMultipliers: { "2k": 1, "4k": 1.6, "8k": 2.4 } }),
  imageEntry("doubao-seedream-5-5", 10, { qualityMultipliers: { "1.5K": 0.9, "2K": 1, "3K": 1.4 } }),
  imageEntry("minimax-h3-image", 10, { qualityMultipliers: { "1K": 0.8, "2K": 1, "4K": 1.6 } }),
  imageEntry("minimax-h3-image-hs", 6, { qualityMultipliers: { "1K": 0.8, "2K": 1, "4K": 1.5 } }),
  imageEntry("mj-niji8", 12, { qualityMultipliers: { auto: 1, hd: 1.4 }, notes: "固定 4 张拼版计价参考" }),
  imageEntry("lib-image-2.5-s", 10, { resolutionMultipliers: STANDARD_IMAGE_RES, qualityMultipliers: STANDARD_IMAGE_QUALITY }),
  imageEntry("lib-image-2.5-f", 6, { resolutionMultipliers: STANDARD_IMAGE_RES, qualityMultipliers: STANDARD_IMAGE_QUALITY }),
  imageEntry("lib-image-2", 8, { resolutionMultipliers: STANDARD_IMAGE_RES, qualityMultipliers: LIB_IMAGE_2_QUALITY }),
  imageEntry("nebula-ultra", 12, { qualityMultipliers: { "1K": 1, "2K": 1.3, "4K": 2 } }),
  imageEntry("nebula-2.1", 10, { qualityMultipliers: { "1K": 1, "2K": 1.3, "4K": 2 } }),
  imageEntry("nebula-2-flash", 5, { qualityMultipliers: { "1K": 1, "2K": 1.2, "4K": 1.8 } }),
  imageEntry("doubao-seedream-5-0-pro", 10, { qualityMultipliers: { "1K": 0.8, "2K": 1 } }),
  imageEntry("flux-3-image", 8, { qualityMultipliers: { auto: 1, "1k": 0.8, "2k": 1, "4k": 1.6 } }),
  imageEntry("qwen-image-3", 8, { resolutionMultipliers: { "1K": 1, "2K": 1.2 }, qualityMultipliers: { std: 1, pro: 1.4 } }),
  imageEntry("mj-v8.2", 12, { qualityMultipliers: { auto: 1 } }),
  imageEntry("mj-v8.1", 10, { qualityMultipliers: { auto: 1 } }),
  imageEntry("mj-v7", 10, { qualityMultipliers: { auto: 1 } }),
  imageEntry("mj-niji7", 10, { qualityMultipliers: { auto: 1 } }),
  imageEntry("jimeng-4.6", 8, { qualityMultipliers: { "2K": 1, "4K": 1.6 } }),
  imageEntry("z-image", 4, { qualityMultipliers: { "1K": 1, "2K": 1.3, "4K": 1.8 } }),
  imageEntry("qwen", 6, { qualityMultipliers: { auto: 1 } }),
  imageEntry("qwen-edit", 8, { qualityMultipliers: { auto: 1 } }),
  imageEntry("seedream-4", 8, { qualityMultipliers: { "2K": 1, "4K": 1.6 } }),

  // 39 个视频模型
  videoEntry("star-video2.5-flash", 8, { resolutionMultipliers: STANDARD_VIDEO_RES, soundMultiplier: 1.2 }),
  videoEntry("star-video2.5", 12, { resolutionMultipliers: STANDARD_VIDEO_RES, soundMultiplier: 1.2 }),
  videoEntry("star-video2.5-draft", 5, { resolutionMultipliers: STANDARD_VIDEO_RES, soundMultiplier: 1.2 }),
  videoEntry("star-video2", 10, { resolutionMultipliers: STANDARD_VIDEO_RES, soundMultiplier: 1.2 }),
  videoEntry("magi-2", 12, { resolutionMultipliers: STANDARD_VIDEO_RES }),
  videoEntry("wanx3.0", 12, { resolutionMultipliers: STANDARD_VIDEO_RES, soundMultiplier: 1.2 }),
  videoEntry("kling-v4", 14, { resolutionMultipliers: STANDARD_VIDEO_RES }),
  videoEntry("kling-v4-flash", 9, { resolutionMultipliers: STANDARD_VIDEO_RES }),
  videoEntry("MiniMax-Hailuo-H3", 10, { resolutionMultipliers: STANDARD_VIDEO_RES }),
  videoEntry("minimax-h3-hs", 6, { resolutionMultipliers: STANDARD_VIDEO_RES }),
  videoEntry("star-video2-fast", 7, { resolutionMultipliers: STANDARD_VIDEO_RES, soundMultiplier: 1.2 }),
  videoEntry("wanx3.0-prime", 14, { resolutionMultipliers: STANDARD_VIDEO_RES, soundMultiplier: 1.2 }),
  videoEntry("vidu-q4", 12, { resolutionMultipliers: STANDARD_VIDEO_RES, soundMultiplier: 1.15 }),
  videoEntry("MiniMax-Hailuo-H3-Max", 14, { resolutionMultipliers: STANDARD_VIDEO_RES }),
  videoEntry("star-video2-mini", 5, { resolutionMultipliers: STANDARD_VIDEO_RES, soundMultiplier: 1.2 }),
  videoEntry("happy-horse-1.1", 10, { resolutionMultipliers: STANDARD_VIDEO_RES }),
  videoEntry("happy-horse-1", 8, { resolutionMultipliers: STANDARD_VIDEO_RES }),
  videoEntry("kling-v3-omni", 12, { qualityMultipliers: KLING_QUALITY_4K, soundMultiplier: 1.2 }),
  videoEntry("kling-v3-turbo", 8, { resolutionMultipliers: STANDARD_VIDEO_RES, soundMultiplier: 1.2 }),
  videoEntry("kling-video-o3", 12, { qualityMultipliers: KLING_QUALITY_4K, soundMultiplier: 1.2 }),
  videoEntry("wanx2.7-video", 10, { resolutionMultipliers: STANDARD_VIDEO_RES, soundMultiplier: 1.2 }),
  videoEntry("kling-video-o1", 10, { resolutionMultipliers: { auto: 1 }, qualityMultipliers: KLING_QUALITY_STD }),
  videoEntry("wanxiang-v2-6", 9, { resolutionMultipliers: STANDARD_VIDEO_RES, soundMultiplier: 1.15 }),
  videoEntry("MiniMax-Hailuo-2.3-Fast", 6, { resolutionMultipliers: STANDARD_VIDEO_RES }),
  videoEntry("MiniMax-Hailuo-2.3", 10, { resolutionMultipliers: STANDARD_VIDEO_RES }),
  videoEntry("kling-v2-6", 10, { qualityMultipliers: KLING_QUALITY_STD, soundMultiplier: 1.2 }),
  videoEntry("kling-v3-motion-control", 12, { qualityMultipliers: KLING_QUALITY_STD }),
  videoEntry("midjourney-video", 40, {
    unit: "per-generation",
    resolutionMultipliers: { "480P": 0.7, "720P": 1 },
    notes: "Midjourney 视频按每次生成固定档位估算（默认 720P=40 点）"
  }),
  videoEntry("MiniMax-Hailuo-o2", 8, { resolutionMultipliers: STANDARD_VIDEO_RES }),
  videoEntry("viduq2", 8, { resolutionMultipliers: STANDARD_VIDEO_RES }),
  videoEntry("viduq2-pro", 10, { resolutionMultipliers: STANDARD_VIDEO_RES }),
  videoEntry("viduq2-turbo", 6, { resolutionMultipliers: STANDARD_VIDEO_RES }),
  videoEntry("viduq3-pro", 12, { resolutionMultipliers: STANDARD_VIDEO_RES, soundMultiplier: 1.15 }),
  videoEntry("omnihuman-1.5", 12, { resolutionMultipliers: { auto: 1 } }),
  videoEntry("kling-v2-5-turbo-pro", 8, { qualityMultipliers: KLING_QUALITY_STD }),
  videoEntry("wanxiang-plus", 10, { resolutionMultipliers: STANDARD_VIDEO_RES }),
  videoEntry("wanxiang-preview", 8, { resolutionMultipliers: STANDARD_VIDEO_RES, soundMultiplier: 1.15 }),
  videoEntry("pixverse-v5.5", 9, { resolutionMultipliers: STANDARD_VIDEO_RES, soundMultiplier: 1.2 }),
  videoEntry("pixverse-v5", 8, { resolutionMultipliers: STANDARD_VIDEO_RES, soundMultiplier: 1.2 })
]);

function lookupMultiplier(table: Record<string, number> | undefined, rawValue: unknown): number {
  if (!table || rawValue === undefined || rawValue === null) {
    return 1;
  }
  const str = String(rawValue).trim();
  if (table[str] !== undefined) {
    return table[str]!;
  }
  const lower = str.toLowerCase();
  for (const [key, value] of Object.entries(table)) {
    if (key.toLowerCase() === lower) {
      return value;
    }
  }
  return 1;
}

export function getModelPricing(modelKey: string): ModelPricingEntry | undefined {
  const direct = MODEL_PRICING_TABLE[modelKey];
  if (direct) return direct;
  const resolved = resolveLegacyVideoModelKey(modelKey);
  return MODEL_PRICING_TABLE[resolved];
}

function parsePositiveDuration(raw: unknown): number | undefined {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw > 0 ? raw : undefined;
  }
  if (typeof raw === "string") {
    const cleaned = raw.trim().replace(/(?:s|sec|secs|second|seconds|秒)$/iu, "").trim();
    if (!cleaned) return undefined;
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }
  return undefined;
}

export function estimateGenerationCredits(input: CreditEstimateInput): CreditEstimateResult {
  const pricing = getModelPricing(input.modelKey);
  if (!pricing) {
    throw new Error(`未找到模型单价配置: ${input.modelKey}`);
  }
  const catalogModel = findModelByKey(pricing.modelKey);
  const settings = input.settings ?? {};
  const resolutionValue =
    settings.resolution ??
    settings.resolution_txt ??
    catalogModel?.properties?.resolution?.default ??
    catalogModel?.properties?.resolution_txt?.default ??
    catalogModel?.resolutionDefault;
  const qualityValue =
    settings.quality_4k ??
    settings.quality_high ??
    settings.quality ??
    catalogModel?.properties?.quality_4k?.default ??
    catalogModel?.properties?.quality_high?.default ??
    catalogModel?.properties?.quality?.default ??
    catalogModel?.qualityDefault;
  const resMultiplier = lookupMultiplier(pricing.resolutionMultipliers, resolutionValue);
  const qualMultiplier = lookupMultiplier(pricing.qualityMultipliers, qualityValue);
  const rawCount: unknown = input.count;
  const hasExplicitCount =
    rawCount !== undefined && rawCount !== null && rawCount !== "" && typeof rawCount !== "boolean";
  const parsedCount = hasExplicitCount ? Number(rawCount) : Number.NaN;
  const count = catalogModel?.fixedCount
    ? Math.max(1, Math.ceil(catalogModel.counts[0] ?? 4))
    : Math.max(1, Number.isFinite(parsedCount) && parsedCount > 0 ? Math.ceil(parsedCount) : 1);

  if (pricing.modality === "image") {
    const unitCredits = Math.max(1, Math.ceil(pricing.baseCredits * resMultiplier * qualMultiplier));
    const credits = Math.ceil(unitCredits * count);
    return {
      modelKey: pricing.modelKey,
      modality: "image",
      credits,
      unitCredits,
      isEstimate: true,
      updatedAt: pricing.updatedAt,
      breakdown: `${pricing.modelKey} 预估 ${unitCredits} 点/张 × ${count} 张 = ${credits} 点（按单价表估算，以平台实际扣费为准）`
    };
  }

  const defaultDuration =
    catalogModel?.modality === "video"
      ? getVideoDurationSpec(catalogModel, catalogModel.supportedModes[0] ?? "text2video", settings).defaultVal || 5
      : 5;
  const resolvedDuration =
    parsePositiveDuration(input.durationSeconds) ??
    parsePositiveDuration(settings.duration) ??
    (Number.isFinite(defaultDuration) && defaultDuration > 0 ? defaultDuration : 5);
  const durationSeconds = pricing.unit === "per-generation" ? 1 : Math.max(1, Math.ceil(resolvedDuration));
  const rawSoundSetting =
    settings.enableSound !== undefined
      ? settings.enableSound
      : settings.soundEffect !== undefined
        ? settings.soundEffect
        : catalogModel?.properties?.enableSound !== undefined
          ? catalogModel.properties.enableSound.default
          : catalogModel?.properties?.soundEffect?.default;
  const soundMult =
    pricing.soundMultiplier && isSwitchOn(rawSoundSetting) ? pricing.soundMultiplier : 1;
  const unitCredits = Math.max(
    1,
    Math.ceil(pricing.baseCredits * resMultiplier * qualMultiplier * soundMult)
  );
  const credits =
    pricing.unit === "per-generation"
      ? Math.ceil(unitCredits * count)
      : Math.ceil(unitCredits * durationSeconds * count);
  const unitDesc =
    pricing.unit === "per-generation"
      ? `${unitCredits} 点/次 × ${count} 条`
      : `${unitCredits} 点/秒 × ${durationSeconds} 秒 × ${count} 条`;

  return {
    modelKey: pricing.modelKey,
    modality: "video",
    credits,
    unitCredits,
    isEstimate: true,
    updatedAt: pricing.updatedAt,
    breakdown: `${pricing.modelKey} 预估 ${unitDesc} = ${credits} 点（按单价表估算，以平台实际扣费为准）`
  };
}
