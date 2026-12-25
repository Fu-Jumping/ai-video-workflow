// 项目内自由创作台（生图 + 无声生视频）：
// - 全项目内执行，产出落 assets/library/drafts/ 并记入 .cranefilm/references.json（origin=freeform_gen）；
// - 接入 65 模型目录与独立单价表、占位符有序校验、切换低限额模型时阻塞并提示用户裁剪多余参考；
// - 自由创作视频禁用音频选项；所有生成必须经冻结授权快照与 TaskManager 调度。
import {
  DEFAULT_IMAGE_MODEL_KEY,
  DEFAULT_VIDEO_MODEL_KEY,
  buildNormalizedParams,
  findModelByKey,
  getDefaultVideoMode,
  getImageModeType,
  getVideoRefLimits,
  resolveLegacyVideoModelKey,
  validateModelSettings,
} from "cranefilm/lib/libtv/model-catalog";
import { MODEL_PRICING_UPDATED_AT, estimateGenerationCredits } from "cranefilm/lib/libtv/model-pricing";
import { assetLibraryDraftsDirectory } from "cranefilm/lib/media-records";

import type { TaskManager } from "../tasks/manager.js";
import type { BatchSnapshot, GenerationPlatformName } from "../tasks/batch-authorization.js";
import type { StructuredToolResult } from "../project/read-types.js";
import { checkOfflineAssetCacheHits, computeOrderHash, promptPlaceholders } from "./asset-cache.js";
import {
  readReferencesIndex,
  registerExistingDraftInLibrary,
} from "./library.js";
import { assertSafeProjectMediaReference, SafeMediaRefError } from "./safe-media-ref.js";
import type { ReferenceAdherenceStrength, ReferenceIntentTag, ReferenceViewItem } from "./types.js";

export interface FreeformReferenceSlotInput {
  referenceId?: string;
  cropId?: string;
  path: string;
  sha256: string;
  intent?: ReferenceIntentTag;
  strength?: ReferenceAdherenceStrength;
}

export interface ModelSwitchCheckInput {
  modality: "image" | "video";
  fromModel?: string;
  toModel: string;
  modeType?: string;
  references: FreeformReferenceSlotInput[];
}

export interface ModelSwitchCheckResult {
  allowed: boolean;
  blockedReason?: "model-ref-limit-exceeded" | "unknown-model" | "modality-mismatch";
  toModel: string;
  toModelName?: string;
  maxRefs: number;
  currentCount: number;
  excessCount: number;
  overflowIndexes: number[];
  minRefsWarning?: string;
  message: string;
}

export function normalizeFreeformModeType(modeType: string | undefined): string | undefined {
  if (modeType === "first_last") return "frames2video";
  return modeType;
}

export function getModelMaxImageRefs(modelKey: string, modeType?: string): { found: boolean; modality?: "image" | "video"; maxRefs: number; minRefs: number; name?: string } {
  const model = findModelByKey(modelKey);
  if (model === undefined) return { found: false, maxRefs: 0, minRefs: 0 };
  if (model.modality === "image") {
    return { found: true, modality: "image", maxRefs: model.imageRefMax ?? 0, minRefs: model.imageRefMin ?? 0, name: model.name };
  }
  const normalizedMode = normalizeFreeformModeType(modeType) ?? getDefaultVideoMode(model, "image2video");
  const limits = getVideoRefLimits(model, normalizedMode);
  const maxImage = limits.mixed2videoConfig?.imageMax ?? limits.max ?? 0;
  const minImage = limits.min ?? 0;
  return { found: true, modality: "video", maxRefs: maxImage, minRefs: minImage, name: model.name };
}

/** 切换模型时若当前挂载参考数超出新模型上限，阻断静默丢图并准确返回超限数量供弹窗勾选删减。 */
export function checkModelSwitchCompatibility(input: ModelSwitchCheckInput): ModelSwitchCheckResult {
  const resolved = input.modality === "video" ? resolveLegacyVideoModelKey(input.toModel) : input.toModel;
  const info = getModelMaxImageRefs(resolved, input.modeType);
  if (!info.found) {
    return {
      allowed: false,
      blockedReason: "unknown-model",
      toModel: resolved,
      maxRefs: 0,
      currentCount: input.references.length,
      excessCount: input.references.length,
      overflowIndexes: input.references.map((_, idx) => idx),
      message: `未知模型标识：${input.toModel}`,
    };
  }
  if (info.modality !== input.modality) {
    return {
      allowed: false,
      blockedReason: "modality-mismatch",
      toModel: resolved,
      toModelName: info.name,
      maxRefs: info.maxRefs,
      currentCount: input.references.length,
      excessCount: input.references.length,
      overflowIndexes: [],
      message: `模型「${info.name}」不支持当前创作类型。`,
    };
  }
  const currentCount = input.references.length;
  if (currentCount > info.maxRefs) {
    const excessCount = currentCount - info.maxRefs;
    const overflowIndexes = Array.from({ length: excessCount }, (_, i) => info.maxRefs + i);
    return {
      allowed: false,
      blockedReason: "model-ref-limit-exceeded",
      toModel: resolved,
      toModelName: info.name,
      maxRefs: info.maxRefs,
      currentCount,
      excessCount,
      overflowIndexes,
      message: `模型「${info.name ?? resolved}」最多支持 ${info.maxRefs} 张参考图，当前已挂载 ${currentCount} 张，超出 ${excessCount} 张；请选择保留或移除多余参考图后再切换。`,
    };
  }
  return {
    allowed: true,
    toModel: resolved,
    toModelName: info.name,
    maxRefs: info.maxRefs,
    currentCount,
    excessCount: 0,
    overflowIndexes: [],
    ...(currentCount < info.minRefs
      ? { minRefsWarning: `新模型「${info.name ?? resolved}」至少需要 ${info.minRefs} 张参考图，生成前请补足参考槽位。` }
      : {}),
    message: currentCount < info.minRefs
      ? `新模型「${info.name ?? resolved}」至少需要 ${info.minRefs} 张参考图，可先切换后再补足。`
      : "新模型兼容当前参考槽位数量。",
  };
}

export interface FreeformOrderPreviewInput {
  modality: "image" | "video";
  model?: string;
  modeType?: string;
  prompt: string;
  count?: number;
  aspect?: string;
  resolution?: string;
  duration?: string;
  enableSound?: boolean;
  references: FreeformReferenceSlotInput[];
  platform?: GenerationPlatformName | "dreamina" | "auto" | string;
  activePlatform?: GenerationPlatformName | "dreamina";
}

function resolveFreeformPlatform(
  requested: string | undefined,
  fallback: string = "mock",
): GenerationPlatformName | "dreamina" {
  const normReq = requested?.trim().toLowerCase();
  if (normReq === "dreamina") return "dreamina";
  if (normReq === "libtv") return "libtv";
  if (normReq === "mock") return "mock";
  if (fallback === "dreamina") return "dreamina";
  if (fallback === "libtv") return "libtv";
  return "mock";
}

export async function previewFreeformOrder(
  projectRoot: string,
  input: FreeformOrderPreviewInput,
): Promise<
  | {
      ok: true;
      modelKey: string;
      modeType: string;
      platform: GenerationPlatformName;
      estimatedCredits: number;
      pricingUpdatedAt: string;
      orderHash: string;
      offlineCache: Awaited<ReturnType<typeof checkOfflineAssetCacheHits>>;
      placeholders: Array<{ kind: string; index: number }>;
      soundOffParam?: unknown;
    }
  | { ok: false; code: string; message: string }
> {
  if (input.modality === "video" && input.enableSound === true) {
    return { ok: false, code: "freeform-audio-disabled", message: "自由创作台视频仅用于静音参考或草稿测试，不支持开启音频。" };
  }

  const rawModel = input.model?.trim() || (input.modality === "video" ? DEFAULT_VIDEO_MODEL_KEY : DEFAULT_IMAGE_MODEL_KEY);
  const modelKey = input.modality === "video" ? resolveLegacyVideoModelKey(rawModel) : rawModel;
  const model = findModelByKey(modelKey);
  if (model === undefined || model.modality !== input.modality) {
    return { ok: false, code: "unknown-model", message: `模型「${rawModel}」与当前类型不匹配或未收录。` };
  }

  const normalizedMode = normalizeFreeformModeType(input.modeType) ?? (
    model.modality === "video"
      ? (input.references.length > 0 ? getDefaultVideoMode(model, "image2video") : getDefaultVideoMode(model, "text2video"))
      : getImageModeType(model, input.references.length)
  );

  const placeholders = promptPlaceholders(input.prompt);
  const invalidSlots = placeholders.filter((slot) => slot.index < 1 || slot.index > input.references.length);
  if (invalidSlots.length > 0) {
    return {
      ok: false,
      code: "placeholder-out-of-range",
      message: `提示词中的参考占位符超出已挂载数量：${invalidSlots.map((s) => `{{${s.kind} ${s.index}}}`).join("、")}（当前仅 ${input.references.length} 张）。`,
    };
  }

  const baseSettings = buildNormalizedParams(model, normalizedMode, {});
  const soundProp = model.properties?.enableSound as { enum?: Array<{ value: unknown }>; default?: unknown } | undefined;
  const soundOffValue = soundProp?.enum?.some((opt) => opt.value === "off")
    ? "off"
    : typeof soundProp?.default === "number"
      ? 0
      : false;
  let durationSeconds: number | undefined;
  if (input.duration !== undefined && input.duration.trim().length > 0) {
    const parsedDuration = Number.parseFloat(input.duration);
    if (!Number.isFinite(parsedDuration) || parsedDuration <= 0) {
      return { ok: false, code: "invalid-duration", message: "视频时长必须是大于 0 的有效秒数。" };
    }
    durationSeconds = Math.ceil(parsedDuration);
  }
  const settings: Record<string, unknown> = {
    ...baseSettings,
    ...(input.aspect ? { ratio: input.aspect } : {}),
    ...(input.resolution ? { resolution: input.resolution } : {}),
    ...(durationSeconds !== undefined ? { duration: durationSeconds } : {}),
    ...(input.modality === "video" && "enableSound" in baseSettings ? { enableSound: soundOffValue } : {}),
  };

  const count = Math.max(1, Math.min(4, Math.trunc(input.count ?? 1)));
  const validated = validateModelSettings(modelKey, normalizedMode, settings, {
    imageCount: input.references.length,
    videoCount: 0,
    audioCount: 0,
  });
  if (!validated.valid) {
    return { ok: false, code: "invalid-model-settings", message: validated.reason ?? "模型参数校验失败。" };
  }

  // 确认每张参考都在项目内通过严格安全校验与魔数验真，不走外呼。
  for (const ref of input.references) {
    try {
      await assertSafeProjectMediaReference(projectRoot, ref.path);
    } catch (error: unknown) {
      if (error instanceof SafeMediaRefError) {
        if (error.code === "media-ref-missing") {
          return { ok: false, code: "reference-file-missing", message: `挂载的参考文件在磁盘缺失：${ref.path}` };
        }
        return { ok: false, code: error.code, message: error.message };
      }
      throw error;
    }
  }

  const estimate = estimateGenerationCredits({
    modelKey,
    count,
    ...(durationSeconds === undefined ? {} : { durationSeconds }),
    settings,
  });
  const orderHash = computeOrderHash(
    "freeform-studio",
    normalizedMode,
    input.modality,
    input.prompt,
    input.references.map((r) => `${r.path}:${r.sha256}`),
  );
  const effectiveActive = input.activePlatform ?? "mock";
  const resolvedPlatform = resolveFreeformPlatform(input.platform, effectiveActive);
  if (resolvedPlatform === "dreamina") {
    return {
      ok: false,
      code: "dreamina-batch-not-supported",
      message: "当前已启用即梦平台；自由创作即梦预览与提交请使用即梦报价确认弹窗（/api/extensions/generation/quote），禁止静默降级为本地模拟。",
    };
  }
  if (resolvedPlatform === "libtv" && effectiveActive !== "libtv") {
    return {
      ok: false,
      code: "generation-platform-not-ready",
      message: "当前未启用或未就绪 LibTV 真实平台（请先在「应用设置 → 画面生成平台」切换为 LibTV 并配齐凭据），拒绝生成真实平台预览。",
    };
  }
  const offlineCache = await checkOfflineAssetCacheHits(projectRoot, input.references, resolvedPlatform);

  return {
    ok: true,
    modelKey,
    modeType: normalizedMode,
    platform: resolvedPlatform,
    estimatedCredits: estimate.credits,
    pricingUpdatedAt: MODEL_PRICING_UPDATED_AT,
    orderHash,
    offlineCache,
    placeholders,
    ...("enableSound" in baseSettings ? { soundOffParam: soundOffValue } : {}),
  };
}

export async function generateFreeformDraft(
  projectRoot: string,
  tasks: TaskManager,
  input: FreeformOrderPreviewInput & {
    title?: string;
    authorized?: boolean;
    authorizedBy?: string;
    snapshot?: BatchSnapshot;
    scenario?: string;
    registerInLibrary?: boolean;
  },
): Promise<
  StructuredToolResult<{
    mode: "preview" | "submitted";
    snapshot: BatchSnapshot;
    tasks?: unknown[];
    registeredItem?: ReferenceViewItem;
  }>
> {
  const extStatus = tasks.getExtensionPlatformStatus();
  const legacyStatus = tasks.getPlatformStatus();
  const configuredActive = extStatus.extensionEnabled ? extStatus.activePlatform : legacyStatus.activePlatform;
  const effectiveReady = extStatus.extensionEnabled ? extStatus.effectivePlatform : legacyStatus.effectivePlatform;
  const effectiveFallback = input.activePlatform ?? configuredActive;
  const resolvedPlatform = resolveFreeformPlatform(input.platform, effectiveFallback);
  if (resolvedPlatform === "dreamina") {
    return {
      ok: false,
      error: {
        code: "dreamina-batch-not-supported",
        message: "当前已启用即梦平台；自由创作即梦任务请走即梦报价确认弹窗，禁止静默降级为本地模拟。",
      },
    };
  }
  const preview = await previewFreeformOrder(projectRoot, {
    ...input,
    platform: resolvedPlatform,
    activePlatform: input.activePlatform ?? effectiveReady,
  });
  if (!preview.ok) {
    return { ok: false, error: { code: preview.code, message: preview.message } };
  }
  if (preview.platform === "dreamina") {
    return {
      ok: false,
      error: {
        code: "dreamina-batch-not-supported",
        message: "当前已启用即梦平台；自由创作即梦任务请走即梦报价确认弹窗，禁止静默降级为本地模拟。",
      },
    };
  }

  const draftsRelDir = assetLibraryDraftsDirectory.replaceAll("\\", "/");
  const category = input.modality === "video" ? "video" : "keyframe";
  const purpose = input.modality === "video" ? "视频" : "自由创作";
  const objectId = (input.title?.trim() || "自由创作草稿").replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/gu, "_").slice(0, 32) || "自由创作草稿";

  if (input.authorized !== true || input.snapshot === undefined) {
    const prepared = await tasks.prepareGenerationBatch({
      items: [{
        objectId,
        category,
        purpose,
        prompt: input.prompt,
        count: Math.max(1, Math.min(4, Math.trunc(input.count ?? 1))),
        platform: preview.platform,
        model: preview.modelKey,
        modeType: preview.modeType,
        ...(input.aspect ? { aspect: input.aspect } : {}),
        ...(input.resolution ? { resolution: input.resolution } : {}),
        ...(input.duration ? { duration: input.duration } : {}),
        ...(preview.soundOffParam !== undefined ? { extraParams: { enableSound: preview.soundOffParam } } : {}),
        scenario: (input.scenario ?? "success") as "success",
        references: input.references.map((ref) => ({
          path: ref.path,
          version: "1",
          sha256: ref.sha256,
          ...(ref.referenceId ? { referenceId: ref.referenceId } : {}),
          ...(ref.cropId ? { cropId: ref.cropId } : {}),
          ...(ref.intent ? { intent: ref.intent } : {}),
          ...(ref.strength ? { strength: ref.strength } : {}),
        })),
        skipKeyframeGate: true,
        targetOutputDir: draftsRelDir,
      }],
    });
    if (!prepared.ok) return prepared;
    return { ok: true, data: { mode: "preview", snapshot: prepared.data } };
  }

  const authorized = await tasks.authorizeGenerationBatch({
    authorized: true,
    authorizedBy: input.authorizedBy?.trim() || "桌面创作者",
    snapshot: input.snapshot,
    initiator: "creator",
  });
  if (!authorized.ok) return authorized;
  return {
    ok: true,
    data: { mode: "submitted", snapshot: input.snapshot, tasks: authorized.data.tasks },
  };
}

/** 自由创作产出落盘到 drafts/ 后就地登记进 .cranefilm/references.json（origin=freeform_gen）。 */
export async function registerFreeformOutputInLibrary(
  projectRoot: string,
  input: { relativePath: string; fileName: string; sourceNote?: string },
): Promise<ReferenceViewItem | null> {
  const registered = await registerExistingDraftInLibrary(projectRoot, {
    relativePath: input.relativePath,
    fileName: input.fileName,
    sourceNote: input.sourceNote ?? "自由创作台生成草稿",
  });
  return registered.ok ? registered.item : null;
}

export { readReferencesIndex };
