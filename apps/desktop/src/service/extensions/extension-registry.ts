// V6-M5 动态生成扩展注册表：
// - 统一管理即梦（Dreamina Canvas CLI）/ LibTV / 本地模拟平台（Mock）三大生成平台实例；
// - 实时读取 SettingsRuntime.generationExtension()：
//   * enabled=false：对外一律返回「外部创作模式」（mounted=false），零侵入 V6 核心主干；
//   * enabled=true：免重启实时切换 provider（dreamina / libtv / mock），同时向 TaskManager 与 GenerationExtensionProvider 提供统一平台句柄。
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  DEFAULT_IMAGE_MODEL_KEY,
  DEFAULT_VIDEO_MODEL_KEY,
  LIBTV_IMAGE_MODELS,
  LIBTV_VIDEO_MODELS,
} from "cranefilm/lib/libtv/model-catalog";
import { MODEL_PRICING_UPDATED_AT, estimateGenerationCredits } from "cranefilm/lib/libtv/model-pricing";
import { videoPurpose } from "cranefilm/lib/media-records";
import type { BatchItem } from "../tasks/batch-authorization.js";
import { validateLibTvEndpointUrl } from "../settings/libtv-connection.js";
import type {
  GenerationExtensionSettings,
  GenerationPlatformId,
  SettingsRuntime,
} from "../settings/types.js";
import { createLibTvGenerationPlatform } from "../tasks/libtv-platform.js";
import { createMockGenerationPlatform } from "../tasks/mock-platform.js";
import type { TaskManager } from "../tasks/manager.js";
import type { GenerationPlatform } from "../tasks/platform-types.js";
import { assertSafeProjectMediaReferenceSync } from "../references/safe-media-ref.js";
import { CorruptDreaminaBindingsError, readDreaminaBindingsReadOnly } from "./dreamina-bindings.js";
import type { DreaminaCliRunner } from "./dreamina-cli-runner.js";
import {
  computeDreaminaQuotePayloadSha256,
  createDreaminaGenerationPlatform,
  DREAMINA_QUOTE_TTL_MS,
  type DreaminaGenerationPlatform,
} from "./dreamina-platform.js";
import {
  UNMOUNTED_GENERATION_EXTENSION,
  type GenerationCostEstimate,
  type GenerationDispatchReceipt,
  type GenerationExtensionContext,
  type GenerationExtensionProvider,
  type GenerationModelConfigSummary,
  type GenerationPlatformSummary,
  type GenerationSlotModality,
} from "./generation-slot.js";

export interface GenerationExtensionProjectContext {
  projectRoot: string | null;
  tasks: TaskManager | null;
}

/** 仅在入队前即被本地门禁确定性拒绝、且从未触达远端发单时允许释放已锁定的报价单，防止死锁。 */
export const RELEASABLE_PRE_ENQUEUE_ERROR_CODES: ReadonlySet<string> = new Set([
  "keyframe-review-required",
  "generation-batch-invalid",
  "invalid-reference",
  "write-mode-readonly",
  "not-open",
  "task-manager-closed",
  "generation-platform-not-ready",
  "invalid-input",
  "generate-unauthorized",
  "generation-extension-unmounted",
  "generation-provider-changed",
]);

export interface ExtensionQuoteRecord {
  quoteId: string;
  providerId: string;
  projectRoot: string;
  canvasId: string;
  canvasWebUrl: string | null;
  draftNodeId: string;
  payloadSha256: string;
  resolvedModel: string;
  resolvedMode: string;
  estimatedCredits: number;
  minimumCreditCeiling: number;
  requiresConfirmation: boolean;
  expiresAt: number;
  consumed: boolean;
}

export interface ExtensionQuoteRegisterInput {
  quoteId?: string;
  providerId: string;
  projectRoot: string;
  modality: GenerationSlotModality;
  category: BatchItem["category"];
  targetId: string;
  purpose: string;
  prompt: string;
  modelKey?: string;
  modeType?: string;
  resolvedModel?: string;
  resolvedMode?: string;
  aspect?: string;
  resolution?: string;
  duration?: string;
  count?: number;
  references?: ReadonlyArray<{ path: string; sha256?: string }>;
  targetOutputDir?: string;
  canvasId?: string;
  canvasWebUrl?: string | null;
  draftNodeId?: string;
  estimatedCredits: number;
  minimumCreditCeiling: number;
  requiresConfirmation: boolean;
  extraParams?: Record<string, unknown>;
}

export interface ExtensionQuoteConsumeInput {
  quoteId?: string;
  providerId: string;
  projectRoot: string;
  modality: GenerationSlotModality;
  category: BatchItem["category"];
  targetId: string;
  purpose: string;
  prompt: string;
  modelKey?: string;
  modeType?: string;
  aspect?: string;
  resolution?: string;
  duration?: string;
  count?: number;
  references?: ReadonlyArray<{ path: string; sha256?: string; version?: string; label?: string }>;
  targetOutputDir?: string;
  canvasId?: string;
  draftNodeId?: string;
  approvedCreditCeiling?: number;
  extraParams?: Record<string, unknown>;
}

export type ExtensionQuoteConsumeResult =
  | { ok: true; record: ExtensionQuoteRecord }
  | { ok: false; httpStatus: number; code: string; message: string };

export interface GenerationExtensionRegistryOptions {
  settings: SettingsRuntime;
  env?: NodeJS.ProcessEnv;
  /** 测试可选注入即梦 CLI Runner。 */
  dreaminaRunner?: DreaminaCliRunner;
  /** 测试可选注入即梦平台实例。 */
  dreaminaPlatform?: DreaminaGenerationPlatform;
  /** 测试可选注入 LibTV HTTP fetch 实现。 */
  libtvFetchImpl?: typeof fetch;
  /** 测试可选注入 LibTV 平台实例。 */
  libtvPlatform?: GenerationPlatform;
  /** 测试可选注入 Mock 平台实例。 */
  mockPlatform?: GenerationPlatform;
  /** 读取当前打开项目的根目录与任务管理器。 */
  getProjectContext?: () => GenerationExtensionProjectContext;
  /** 报价凭证有效期（默认 15 分钟）。 */
  quoteTtlMs?: number;
  /** 测试可选时间源。 */
  now?: () => number;
}

export interface GenerationExtensionRegistry {
  getSettings(): GenerationExtensionSettings;
  isEnabled(): boolean;
  getActiveProviderId(): GenerationPlatformId | null;
  getDreaminaPlatform(): DreaminaGenerationPlatform;
  getLibTvPlatform(): GenerationPlatform;
  getMockPlatform(): GenerationPlatform;
  getPlatform(providerId?: GenerationPlatformId): GenerationPlatform;
  resolveActivePlatform(): GenerationPlatform | null;
  registerQuote(input: ExtensionQuoteRegisterInput): ExtensionQuoteRecord;
  consumeQuoteForDispatch(input: ExtensionQuoteConsumeInput): ExtensionQuoteConsumeResult;
  releaseUnqueuedQuote(quoteId: string): void;
  dispatchAuthorizedGeneration(
    ctx: GenerationExtensionContext & { authorized: boolean; authorizedBy: string },
    options?: { quoteId?: string; consumedRecord?: ExtensionQuoteRecord },
  ): Promise<GenerationDispatchReceipt>;
  readonly provider: GenerationExtensionProvider;
}

function resolveTargetOutputDir(ctx: GenerationExtensionContext): string | undefined {
  const direct = (ctx as { targetOutputDir?: unknown }).targetOutputDir;
  const fromParams = ctx.params?.targetOutputDir;
  const raw = typeof direct === "string" ? direct : typeof fromParams === "string" ? fromParams : "";
  const trimmed = raw.trim().replaceAll("\\", "/").replace(/\/+$/u, "");
  if (trimmed === "assets/library/drafts") return "assets/library/drafts";
  return undefined;
}

function defaultCategoryFor(ctx: GenerationExtensionContext): BatchItem["category"] {
  if (ctx.category && ctx.category !== "transition") return ctx.category;
  return ctx.modality === "video" ? "video" : "keyframe";
}

function defaultPurposeFor(ctx: GenerationExtensionContext, category: BatchItem["category"]): string {
  if (category === "video") return videoPurpose;
  if (ctx.purpose && ctx.purpose.trim().length > 0) return ctx.purpose.trim();
  return category === "keyframe" ? "关键帧-01" : "主图";
}

function parseOptionalSeconds(duration: string | undefined): number | undefined {
  if (!duration) return undefined;
  const parsed = Number.parseFloat(duration.trim());
  return Number.isFinite(parsed) && parsed > 0 ? Math.ceil(parsed) : undefined;
}

function normalizeProjectRootKey(projectRoot: string): string {
  const trimmed = projectRoot.trim();
  if (!trimmed) return "";
  const resolved = path.resolve(trimmed);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function draftKeyOf(providerId: string, canvasId: string, draftNodeId: string): string {
  return `${providerId.trim().toLowerCase()}::${canvasId.trim()}::${draftNodeId.trim()}`;
}

const MAX_EXTENSION_QUOTES = 2000;
const MAX_EXTENSION_CONSUMED_DRAFTS = 10_000;

function catalogModelsForModality(modality: GenerationSlotModality): GenerationModelConfigSummary[] {
  if (modality === "image") {
    return LIBTV_IMAGE_MODELS.map((model) => ({
      key: model.key,
      name: model.name,
      maxRefs: model.imageRefMax,
      modes: [...model.supportedModes],
      ratios: [...model.ratios],
      resolutions: [...model.resolution],
    }));
  }
  return LIBTV_VIDEO_MODELS.map((model) => ({
    key: model.key,
    name: model.name,
    maxRefs: model.mixed2videoConfig?.imageMax ?? 2,
    modes: [...model.supportedModes],
    ratios: [...model.ratios],
    resolutions: [...model.resolution],
    ...(model.values ? { durations: [...model.values] } : {}),
  }));
}

export function createGenerationExtensionRegistry(
  options: GenerationExtensionRegistryOptions,
): GenerationExtensionRegistry {
  const { settings } = options;
  const now = options.now ?? (() => Date.now());
  const quoteTtlMs =
    typeof options.quoteTtlMs === "number" && Number.isFinite(options.quoteTtlMs) && options.quoteTtlMs > 0
      ? Math.floor(options.quoteTtlMs)
      : DREAMINA_QUOTE_TTL_MS;

  const quoteRecords = new Map<string, ExtensionQuoteRecord>();
  const consumedDraftKeys = new Map<string, number>();
  const enqueuedQuoteIds = new Set<string>();

  function resolveLibTvRefsWithDiskSha256(
    providerId: string,
    projectRoot: string,
    refs: ReadonlyArray<{ path: string; sha256?: string }> | undefined,
  ): ReadonlyArray<{ path: string; sha256?: string }> | undefined {
    if (!refs || refs.length === 0) return refs;
    if (providerId.trim().toLowerCase() !== "libtv") return refs;
    return refs.map((ref) => {
      const provided = ref.sha256?.trim().toLowerCase() ?? "";
      if (provided.length > 0) return { ...ref, sha256: provided };
      const safe = assertSafeProjectMediaReferenceSync(projectRoot, ref.path, { maxBytes: 32 * 1024 * 1024 });
      const bytes = readFileSync(safe.absPath);
      if (bytes.length === 0 || bytes.length > 32 * 1024 * 1024) {
        throw new Error(`参考文件体积异常，无法计算指纹：${safe.relPath}`);
      }
      return { ...ref, sha256: createHash("sha256").update(bytes).digest("hex") };
    });
  }

  const dreaminaPlatform: DreaminaGenerationPlatform =
    options.dreaminaPlatform
    ?? createDreaminaGenerationPlatform({
      runner: options.dreaminaRunner,
      getCliPath: () => settings.generationExtension().dreaminaCliPath,
      getProfile: () => settings.generationExtension().dreaminaProfile,
      env: options.env,
      quoteTtlMs,
      now,
    });

  const libtvPlatform: GenerationPlatform =
    options.libtvPlatform
    ?? createLibTvGenerationPlatform({
      getConfig: () => settings.generationPlatformConfig(),
      getCredentials: () => settings.generationPlatformCredential("libtv"),
      ...(options.libtvFetchImpl === undefined ? {} : { fetchImpl: options.libtvFetchImpl }),
    });

  const mockPlatform: GenerationPlatform = options.mockPlatform ?? createMockGenerationPlatform();

  function pruneExpiredQuotes(): void {
    const currentMs = now();
    for (const [id, record] of quoteRecords) {
      if (currentMs > record.expiresAt) {
        quoteRecords.delete(id);
        enqueuedQuoteIds.delete(id);
      }
    }
    if (quoteRecords.size > MAX_EXTENSION_QUOTES) {
      const overflow = quoteRecords.size - MAX_EXTENSION_QUOTES;
      let removed = 0;
      for (const id of quoteRecords.keys()) {
        quoteRecords.delete(id);
        enqueuedQuoteIds.delete(id);
        removed += 1;
        if (removed >= overflow) break;
      }
    }
    if (consumedDraftKeys.size > MAX_EXTENSION_CONSUMED_DRAFTS) {
      const retentionMs = Math.max(quoteTtlMs * 4, 60 * 60 * 1000);
      for (const [key, consumedAt] of consumedDraftKeys) {
        if (currentMs - consumedAt > retentionMs) {
          consumedDraftKeys.delete(key);
        }
      }
    }
  }

  function registerQuote(input: ExtensionQuoteRegisterInput): ExtensionQuoteRecord {
    pruneExpiredQuotes();
    const quoteId = input.quoteId?.trim() || `gq_${randomUUID()}`;
    const resolvedModel = input.resolvedModel?.trim() || input.modelKey?.trim() || "";
    const resolvedMode = input.resolvedMode?.trim() || input.modeType?.trim() || "";
    const effectiveModel = input.modelKey?.trim() || resolvedModel;
    const effectiveMode = input.modeType?.trim() || resolvedMode;
    const durationSeconds = input.modality === "video" ? (parseOptionalSeconds(input.duration) ?? null) : null;
    const resolvedRefs = resolveLibTvRefsWithDiskSha256(input.providerId, input.projectRoot, input.references);
    const payloadSha256 = computeDreaminaQuotePayloadSha256({
      providerId: input.providerId,
      kind: input.modality,
      category: input.category,
      targetId: input.targetId,
      purpose: input.purpose,
      mode: effectiveMode,
      model: effectiveModel,
      prompt: input.prompt,
      aspectRatio: input.aspect,
      resolution: input.resolution,
      durationSeconds,
      count: input.count ?? 1,
      references: resolvedRefs,
      targetOutputDir: input.targetOutputDir,
      includeReferenceSha256: true,
      ...(input.providerId.trim().toLowerCase() === "libtv" && input.extraParams !== undefined
        ? { extraParams: input.extraParams }
        : {}),
    });
    const record: ExtensionQuoteRecord = {
      quoteId,
      providerId: input.providerId.trim().toLowerCase(),
      projectRoot: normalizeProjectRootKey(input.projectRoot),
      canvasId: input.canvasId?.trim() ?? "",
      canvasWebUrl: input.canvasWebUrl ?? null,
      draftNodeId: input.draftNodeId?.trim() ?? "",
      payloadSha256,
      resolvedModel,
      resolvedMode,
      estimatedCredits: input.estimatedCredits,
      minimumCreditCeiling: input.minimumCreditCeiling,
      requiresConfirmation: input.requiresConfirmation,
      expiresAt: now() + quoteTtlMs,
      consumed: false,
    };
    quoteRecords.set(quoteId, record);
    return { ...record };
  }

  function consumeQuoteForDispatch(input: ExtensionQuoteConsumeInput): ExtensionQuoteConsumeResult {
    const providerId = input.providerId.trim().toLowerCase();
    const quoteId = typeof input.quoteId === "string" ? input.quoteId.trim() : "";
    const reqDraftNodeId = typeof input.draftNodeId === "string" ? input.draftNodeId.trim() : "";
    const reqCanvasId = typeof input.canvasId === "string" ? input.canvasId.trim() : "";

    if (!quoteId) {
      pruneExpiredQuotes();
      if (reqDraftNodeId && consumedDraftKeys.has(draftKeyOf(providerId, reqCanvasId, reqDraftNodeId))) {
        return {
          ok: false,
          httpStatus: 409,
          code: "dreamina-quote-already-consumed",
          message: "该草稿节点已被消费执行，禁止重复派发扣费；请重新获取报价。",
        };
      }
      return {
        ok: false,
        httpStatus: 400,
        code: "dreamina-quote-invalid",
        message: "缺少服务端签发的有效报价凭证（quoteId），请先重新获取报价后再派发。",
      };
    }

    const record = quoteRecords.get(quoteId);
    const currentMs = now();
    if (!record) {
      pruneExpiredQuotes();
      if (reqDraftNodeId && consumedDraftKeys.has(draftKeyOf(providerId, reqCanvasId, reqDraftNodeId))) {
        return {
          ok: false,
          httpStatus: 409,
          code: "dreamina-quote-already-consumed",
          message: "该报价凭证或草稿节点已被消费，禁止重复派发扣费；请重新报价。",
        };
      }
      return {
        ok: false,
        httpStatus: 400,
        code: "dreamina-quote-invalid",
        message: "服务端报价凭证（quoteId）无效或不存在，请先重新获取报价。",
      };
    }

    if (currentMs > record.expiresAt) {
      quoteRecords.delete(quoteId);
      pruneExpiredQuotes();
      return {
        ok: false,
        httpStatus: 409,
        code: "dreamina-quote-expired",
        message: "报价凭证已过期，请重新获取最新报价后再派发。",
      };
    }
    pruneExpiredQuotes();

    const draftKey = record.draftNodeId ? draftKeyOf(record.providerId, record.canvasId, record.draftNodeId) : "";
    if (record.consumed || (draftKey.length > 0 && consumedDraftKeys.has(draftKey))) {
      return {
        ok: false,
        httpStatus: 409,
        code: "dreamina-quote-already-consumed",
        message: "该报价凭证或草稿节点已被消费，严禁并发双击或重放二次扣费；请重新获取报价。",
      };
    }

    if (record.providerId !== providerId) {
      return {
        ok: false,
        httpStatus: 400,
        code: "dreamina-quote-invalid",
        message: "当前生成平台已切换，原报价凭证已失效，请重新获取报价。",
      };
    }

    const normalizedRoot = normalizeProjectRootKey(input.projectRoot);
    if (!normalizedRoot || normalizedRoot !== record.projectRoot) {
      return {
        ok: false,
        httpStatus: 400,
        code: "dreamina-quote-invalid",
        message: "报价凭证与当前打开的创作项目不匹配，已拦截派发。",
      };
    }

    if (record.draftNodeId.length > 0) {
      if (!reqDraftNodeId || reqDraftNodeId !== record.draftNodeId) {
        return {
          ok: false,
          httpStatus: 400,
          code: "dreamina-quote-invalid",
          message: "草稿节点（draftNodeId）与服务端报价单不一致，已拦截派发。",
        };
      }
    } else if (reqDraftNodeId.length > 0) {
      return {
        ok: false,
        httpStatus: 400,
        code: "dreamina-quote-invalid",
        message: "派发请求携带了未在服务端报价单登记的 draftNodeId，已拦截派发。",
      };
    }

    if (reqCanvasId.length > 0 && record.canvasId.length > 0 && reqCanvasId !== record.canvasId) {
      return {
        ok: false,
        httpStatus: 400,
        code: "dreamina-quote-invalid",
        message: "目标画布（canvasId）与服务端报价单不一致，已拦截派发。",
      };
    }

    const effectiveModel = input.modelKey?.trim() || record.resolvedModel;
    const effectiveMode = input.modeType?.trim() || record.resolvedMode;
    const durationSeconds = input.modality === "video" ? (parseOptionalSeconds(input.duration) ?? null) : null;
    let resolvedRefs: ReadonlyArray<{ path: string; sha256?: string }> | undefined;
    try {
      resolvedRefs = resolveLibTvRefsWithDiskSha256(providerId, input.projectRoot, input.references);
    } catch (error: unknown) {
      return {
        ok: false,
        httpStatus: 400,
        code: "dreamina-quote-invalid",
        message: `无法校验参考图磁盘指纹：${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const currentPayloadSha = computeDreaminaQuotePayloadSha256({
      providerId,
      kind: input.modality,
      category: input.category,
      targetId: input.targetId,
      purpose: input.purpose,
      mode: effectiveMode,
      model: effectiveModel,
      prompt: input.prompt,
      aspectRatio: input.aspect,
      resolution: input.resolution,
      durationSeconds,
      count: input.count ?? 1,
      references: resolvedRefs,
      targetOutputDir: input.targetOutputDir,
      includeReferenceSha256: true,
      ...(providerId === "libtv" && input.extraParams !== undefined
        ? { extraParams: input.extraParams }
        : {}),
    });
    if (currentPayloadSha !== record.payloadSha256) {
      return {
        ok: false,
        httpStatus: 400,
        code: "dreamina-quote-invalid",
        message: "派发参数与服务端报价单不一致（提示词、模型、模式、规格、时长或参考图已被修改），请重新获取报价。",
      };
    }

    const requiredFloor = Math.max(record.minimumCreditCeiling, record.estimatedCredits);
    const needsCeilingCheck = providerId === "dreamina" || record.requiresConfirmation || requiredFloor > 0;
    if (needsCeilingCheck) {
      const rawCeiling = input.approvedCreditCeiling;
      if (typeof rawCeiling !== "number" || !Number.isFinite(rawCeiling) || rawCeiling < 0) {
        return {
          ok: false,
          httpStatus: 402,
          code: "dreamina-credit-approval-required",
          message: "付费生成必须提供合法的非负积分上限（approvedCreditCeiling）。",
        };
      }
      if (Math.floor(rawCeiling) < requiredFloor) {
        return {
          ok: false,
          httpStatus: 402,
          code: "dreamina-credit-ceiling-exceeded",
          message: `已批准积分上限（${Math.floor(rawCeiling)}）低于服务端报价最低要求（${requiredFloor}），请重新确认报价。`,
        };
      }
      if (record.requiresConfirmation && Math.floor(rawCeiling) <= 0) {
        return {
          ok: false,
          httpStatus: 402,
          code: "dreamina-credit-approval-required",
          message: "服务端要求对此任务进行积分确认，已批准积分上限为 0 时不允许跳过确认直接运行。",
        };
      }
    }

    // 若为即梦平台，始终同步交由平台内报价凭证表做二次校验与原子锁定（包括平台侧 TTL 与参考图指纹）。
    if (providerId === "dreamina") {
      const platformConsume = dreaminaPlatform.consumeQuoteForDispatch({
        quoteId,
        projectRoot: input.projectRoot,
        canvasId: reqCanvasId || record.canvasId,
        draftNodeId: reqDraftNodeId || record.draftNodeId,
        category: input.category,
        objectId: input.targetId,
        purpose: input.purpose,
        prompt: input.prompt,
        modeType: input.modeType,
        model: input.modelKey,
        aspect: input.aspect,
        resolution: input.resolution,
        duration: input.duration,
        count: input.count,
        references: input.references,
        targetOutputDir: input.targetOutputDir,
        approvedCreditCeiling: input.approvedCreditCeiling,
        extraParams: input.extraParams,
      });
      if (!platformConsume.ok) {
        if (platformConsume.code === "dreamina-quote-expired") {
          quoteRecords.delete(quoteId);
        }
        return platformConsume;
      }
    }

    // 在任何异步 await 之前同步标记消费，彻底封堵并发双击/重放。
    record.consumed = true;
    if (draftKey.length > 0) {
      consumedDraftKeys.set(draftKey, currentMs);
    }
    return { ok: true, record: { ...record } };
  }

  function releaseUnqueuedQuote(quoteId: string): void {
    const trimmed = quoteId.trim();
    if (!trimmed) return;
    if (enqueuedQuoteIds.has(trimmed)) return;
    const record = quoteRecords.get(trimmed);
    if (!record || !record.consumed) return;
    record.consumed = false;
    if (record.draftNodeId.length > 0) {
      consumedDraftKeys.delete(draftKeyOf(record.providerId, record.canvasId, record.draftNodeId));
    }
    if (record.providerId === "dreamina") {
      dreaminaPlatform.releaseUnqueuedQuote?.(trimmed);
    }
  }

  async function dispatchAuthorizedGeneration(
    ctx: GenerationExtensionContext & { authorized: boolean; authorizedBy: string },
    dispatchOptions?: { quoteId?: string; consumedRecord?: ExtensionQuoteRecord },
  ): Promise<GenerationDispatchReceipt> {
    const consumedRecord = dispatchOptions?.consumedRecord;
    const active = getActiveProviderId();
    if (active === null) {
      return UNMOUNTED_GENERATION_EXTENSION.dispatchGeneration(ctx);
    }
    if (consumedRecord !== undefined) {
      const targetProvider = consumedRecord.providerId.trim().toLowerCase();
      if (active !== targetProvider) {
        return {
          accepted: false,
          providerId: targetProvider,
          code: "generation-provider-changed",
          message: "当前生成平台已切换，原报价凭证已失效，请重新获取报价后再派发。",
        };
      }
    }
    if (settings.writeMode() === "readonly") {
      return {
        accepted: false,
        providerId: active,
        code: "write-mode-readonly",
        message: "当前处于只读保护模式，禁止发起生成任务。",
      };
    }
    if (ctx.authorized !== true || !ctx.authorizedBy.trim()) {
      return {
        accepted: false,
        providerId: active,
        code: "generate-unauthorized",
        message: "生成必须先经创作者明确确认并填写授权人。",
      };
    }

    const projectCtx = options.getProjectContext?.();
    const tasks = projectCtx?.tasks ?? null;
    if (tasks === null) {
      return {
        accepted: false,
        providerId: active,
        code: "not-open",
        message: "还没有打开创作项目，无法派发生成任务。",
      };
    }

    const category = defaultCategoryFor(ctx);
    const purpose = defaultPurposeFor(ctx, category);
    const targetOutputDir = resolveTargetOutputDir(ctx);
    const effectiveCanvasId = consumedRecord?.canvasId || ctx.canvasId;
    const effectiveDraftNodeId = consumedRecord?.draftNodeId || ctx.draftNodeId;
    const effectiveQuoteId =
      dispatchOptions?.quoteId
      ?? consumedRecord?.quoteId
      ?? (typeof ctx.params?.quoteId === "string" ? ctx.params.quoteId.trim() : undefined);

    const extraParams: Record<string, unknown> = { ...(ctx.params ?? {}) };
    delete extraParams.creditAuthorized;
    delete extraParams.requiresConfirmation;
    if (ctx.approvedCreditCeiling !== undefined) {
      extraParams.approvedCreditCeiling = ctx.approvedCreditCeiling;
    }
    if (effectiveDraftNodeId !== undefined && effectiveDraftNodeId.length > 0) {
      extraParams.draftNodeId = effectiveDraftNodeId;
    }
    if (effectiveCanvasId !== undefined && effectiveCanvasId.length > 0) {
      extraParams.canvasId = effectiveCanvasId;
    }
    if (effectiveQuoteId !== undefined && effectiveQuoteId.length > 0) {
      extraParams.quoteId = effectiveQuoteId;
    }
    delete extraParams.targetOutputDir;
    if (targetOutputDir !== undefined) {
      extraParams.targetOutputDir = targetOutputDir;
    }

    const authoritativeEstimatedCredits =
      consumedRecord !== undefined
        ? consumedRecord.estimatedCredits
        : typeof extraParams.estimatedCredits === "number"
          ? extraParams.estimatedCredits
          : undefined;

    const effectiveModel = ctx.modelKey?.trim() || consumedRecord?.resolvedModel || undefined;
    const dispatched = await tasks.dispatchExtensionTask({
      providerId: active,
      authorized: true,
      authorizedBy: ctx.authorizedBy.trim(),
      category,
      objectId: ctx.targetId,
      purpose,
      prompt: ctx.prompt,
      ...(ctx.title === undefined ? {} : { title: ctx.title }),
      ...(effectiveModel === undefined ? {} : { model: effectiveModel }),
      ...(ctx.modeType === undefined ? {} : { modeType: ctx.modeType }),
      ...(ctx.aspect === undefined ? {} : { aspect: ctx.aspect }),
      ...(ctx.resolution === undefined ? {} : { resolution: ctx.resolution }),
      ...(ctx.duration === undefined ? {} : { duration: ctx.duration }),
      ...(ctx.count === undefined ? {} : { count: ctx.count }),
      ...(effectiveCanvasId === undefined || effectiveCanvasId.length === 0 ? {} : { canvasId: effectiveCanvasId }),
      ...(effectiveQuoteId === undefined || effectiveQuoteId.length === 0 ? {} : { quoteId: effectiveQuoteId }),
      ...(ctx.skipKeyframeGate === undefined ? {} : { skipKeyframeGate: ctx.skipKeyframeGate }),
      ...(ctx.references === undefined
        ? {}
        : {
            references: ctx.references.map((ref) => ({
              path: ref.path,
              ...(ref.version === undefined ? {} : { version: ref.version }),
              ...(ref.sha256 === undefined ? {} : { sha256: ref.sha256 }),
              ...(ref.label === undefined ? {} : { label: ref.label }),
            })),
          }),
      ...(Object.keys(extraParams).length > 0 ? { extraParams } : {}),
      ...(targetOutputDir === undefined ? {} : { targetOutputDir }),
      ...(authoritativeEstimatedCredits === undefined ? {} : { estimatedCredits: authoritativeEstimatedCredits }),
    });

    if (!dispatched.ok) {
      return {
        accepted: false,
        providerId: active,
        code: dispatched.error.code,
        message: dispatched.error.message,
      };
    }
    if (effectiveQuoteId && effectiveQuoteId.length > 0) {
      enqueuedQuoteIds.add(effectiveQuoteId);
    }

    const binding =
      active === "dreamina" && projectCtx?.projectRoot
        ? (await readDreaminaBindingsReadOnly(projectCtx.projectRoot).catch(() => null))?.bindings?.canvas ?? null
        : null;

    return {
      accepted: true,
      taskId: dispatched.data.id,
      batchId: dispatched.data.generation?.batchId,
      providerId: active,
      canvasId: active === "dreamina" ? (effectiveCanvasId ?? binding?.canvasId) : active === "libtv" ? effectiveCanvasId : undefined,
      canvasWebUrl: active === "dreamina" ? (consumedRecord?.canvasWebUrl ?? binding?.webUrl ?? null) : null,
      message: "生成任务已提交后台队列，完成后将自动下载并归档入暗房选片台。",
    };
  }

  function getSettings(): GenerationExtensionSettings {
    return settings.generationExtension();
  }

  function isEnabled(): boolean {
    return getSettings().enabled === true;
  }

  function getActiveProviderId(): GenerationPlatformId | null {
    const ext = getSettings();
    return ext.enabled ? ext.provider : null;
  }

  function hasValidLibTvConfig(): { ready: boolean; reason?: string } {
    const cfg = settings.generationPlatformConfig();
    const accountCheck = validateLibTvEndpointUrl(cfg.accountBaseUrl, {
      allowInsecureLocalHttp: cfg.allowInsecureLocalHttp,
    });
    if (!accountCheck.ok) {
      return { ready: false, reason: `LibTV 账号接口地址无效：${accountCheck.message}` };
    }
    const canvasCheck = validateLibTvEndpointUrl(cfg.canvasBaseUrl, {
      allowInsecureLocalHttp: cfg.allowInsecureLocalHttp,
    });
    if (!canvasCheck.ok) {
      return { ready: false, reason: `LibTV 画布接口地址无效：${canvasCheck.message}` };
    }
    const cred = settings.generationPlatformCredential("libtv");
    if (cred.error !== null) {
      return { ready: false, reason: cred.error.message };
    }
    if (cred.credentials === null) {
      return { ready: false, reason: "尚未保存 LibTV 凭据，请先在设置页填入并加密保存。" };
    }
    return { ready: true };
  }

  function getPlatform(providerId?: GenerationPlatformId): GenerationPlatform {
    const target = providerId ?? getSettings().provider;
    if (target === "dreamina") return dreaminaPlatform;
    if (target === "libtv") return libtvPlatform;
    return mockPlatform;
  }

  function resolveActivePlatform(): GenerationPlatform | null {
    const active = getActiveProviderId();
    if (active === null) return null;
    return getPlatform(active);
  }

  const provider: GenerationExtensionProvider = {
    get id(): string {
      const active = getActiveProviderId();
      return active ?? UNMOUNTED_GENERATION_EXTENSION.id;
    },
    get displayName(): string {
      const active = getActiveProviderId();
      if (active === "dreamina") return "即梦（Dreamina）";
      if (active === "libtv") return "LibTV";
      if (active === "mock") return "本地模拟平台（Mock）";
      return UNMOUNTED_GENERATION_EXTENSION.displayName;
    },

    async getPlatformStatus(signal?: AbortSignal): Promise<GenerationPlatformSummary> {
      const active = getActiveProviderId();
      if (active === null) {
        return UNMOUNTED_GENERATION_EXTENSION.getPlatformStatus(signal);
      }
      const projectRoot = options.getProjectContext?.().projectRoot ?? null;

      if (active === "dreamina") {
        const auth = await dreaminaPlatform.getAuthStatus(signal);
        const bindingResult = projectRoot
          ? await readDreaminaBindingsReadOnly(projectRoot).catch(() => null)
          : null;
        const binding = bindingResult?.ok ? bindingResult.bindings?.canvas ?? null : null;
        return {
          mounted: true,
          available: auth.cliAvailable && auth.authenticated,
          providerId: "dreamina",
          displayName: "即梦（Dreamina）",
          statusMessage: auth.message,
          authRequired: auth.authRequired,
          accountLabel: auth.accountLabel ?? null,
          cliVersion: auth.cliVersion,
          canvasId: binding?.canvasId ?? null,
          canvasWebUrl: binding?.webUrl ?? null,
          capabilities: {
            supportsQuote: true,
            supportsAuthFlow: true,
            supportsCanvasBinding: true,
          },
        };
      }

      if (active === "libtv") {
        const check = hasValidLibTvConfig();
        return {
          mounted: true,
          available: check.ready,
          providerId: "libtv",
          displayName: "LibTV",
          statusMessage: check.ready ? "LibTV 生成扩展已就绪。" : check.reason ?? "LibTV 尚未完成配置。",
          authRequired: !check.ready,
          canvasId: getSettings().libtvCanvasId,
          canvasWebUrl: null,
          capabilities: {
            supportsQuote: false,
            supportsAuthFlow: false,
            supportsCanvasBinding: false,
          },
        };
      }

      return {
        mounted: true,
        available: true,
        providerId: "mock",
        displayName: "本地模拟平台（Mock）",
        statusMessage: "本地模拟生成扩展已就绪（0 真实扣费，仅用于离线流程演练）。",
        authRequired: false,
        canvasId: null,
        canvasWebUrl: null,
        capabilities: {
          supportsQuote: false,
          supportsAuthFlow: false,
          supportsCanvasBinding: false,
        },
      };
    },

    async listModelConfigs(
      modality: GenerationSlotModality,
      signal?: AbortSignal,
    ): Promise<ReadonlyArray<GenerationModelConfigSummary>> {
      const active = getActiveProviderId();
      if (active === null) return [];
      if (active === "dreamina") {
        const listed = await dreaminaPlatform.listModels(modality, signal);
        return listed.items.map((item) => ({
          key: item.key,
          name: item.name,
          maxRefs: item.maxRefs,
          modes: item.modes,
          ratios: item.ratios,
          resolutions: item.resolutions,
          durations: item.durations,
        }));
      }
      return catalogModelsForModality(modality);
    },

    async estimateBeforeAuthorize(
      ctx: GenerationExtensionContext,
      signal?: AbortSignal,
    ): Promise<GenerationCostEstimate> {
      const active = getActiveProviderId();
      if (active === null) {
        return UNMOUNTED_GENERATION_EXTENSION.estimateBeforeAuthorize(ctx, signal);
      }

      const category = defaultCategoryFor(ctx);
      const purpose = defaultPurposeFor(ctx, category);
      const targetOutputDir = resolveTargetOutputDir(ctx);

      if (active === "dreamina") {
        const mergedDreaminaExtra: Record<string, unknown> = {
          ...(ctx.params ?? {}),
          ...(targetOutputDir === undefined ? {} : { targetOutputDir }),
        };
        const quote = await dreaminaPlatform.quoteGeneration(
          {
            projectRoot: ctx.projectRoot,
            category,
            objectId: ctx.targetId,
            purpose,
            prompt: ctx.prompt,
            ...(ctx.title === undefined ? {} : { title: ctx.title }),
            ...(ctx.modelKey === undefined ? {} : { model: ctx.modelKey }),
            ...(ctx.modeType === undefined ? {} : { modeType: ctx.modeType }),
            ...(ctx.aspect === undefined ? {} : { aspect: ctx.aspect }),
            ...(ctx.resolution === undefined ? {} : { resolution: ctx.resolution }),
            ...(ctx.duration === undefined ? {} : { duration: ctx.duration }),
            ...(ctx.count === undefined ? {} : { count: ctx.count }),
            ...(ctx.canvasId === undefined ? {} : { canvasId: ctx.canvasId }),
            ...(Object.keys(mergedDreaminaExtra).length > 0 ? { extraParams: mergedDreaminaExtra } : {}),
            ...(ctx.references === undefined
              ? {}
              : {
                  references: ctx.references.map((ref, idx) => ({
                    path: ref.path,
                    ...(ref.version === undefined ? {} : { version: ref.version }),
                    ...(ref.sha256 === undefined ? {} : { sha256: ref.sha256 }),
                    ...(ref.label === undefined ? {} : { label: ref.label }),
                    ...(ref.intent === undefined ? {} : { intent: ref.intent }),
                    ...(ref.strength === undefined ? {} : { strength: ref.strength }),
                    order: idx + 1,
                  })),
                }),
          },
          signal,
        );
        if (!quote.ok) {
          return {
            mounted: true,
            supported: false,
            estimatedCredits: 0,
            minimumCreditCeiling: 0,
            creditUnit: quote.creditUnit,
            requiresConfirmation: true,
            draftNodeId: quote.draftNodeId || undefined,
            canvasId: quote.canvasId || undefined,
            canvasWebUrl: quote.canvasWebUrl,
            mode: quote.mode,
            model: quote.model,
            warnings: quote.warnings,
            code: quote.code ?? "dreamina-quote-failed",
            message: quote.message ?? "即梦报价失败。",
          };
        }
        const registered = registerQuote({
          quoteId: quote.quoteId,
          providerId: "dreamina",
          projectRoot: ctx.projectRoot,
          modality: ctx.modality,
          category,
          targetId: ctx.targetId,
          purpose,
          prompt: ctx.prompt,
          modelKey: ctx.modelKey,
          modeType: ctx.modeType,
          resolvedModel: quote.model,
          resolvedMode: quote.mode,
          aspect: ctx.aspect,
          resolution: ctx.resolution,
          duration: ctx.duration,
          count: ctx.count,
          references: ctx.references,
          targetOutputDir,
          canvasId: quote.canvasId,
          canvasWebUrl: quote.canvasWebUrl,
          draftNodeId: quote.draftNodeId,
          estimatedCredits: quote.estimatedCredits,
          minimumCreditCeiling: quote.minimumCreditCeiling,
          requiresConfirmation: quote.requiresConfirmation,
        });
        const estimateWithQuote: GenerationCostEstimate & { quoteId: string; quoteExpiresAt: string } = {
          mounted: true,
          supported: true,
          quoteId: registered.quoteId,
          quoteExpiresAt: new Date(registered.expiresAt).toISOString(),
          estimatedCredits: quote.estimatedCredits,
          minimumCreditCeiling: quote.minimumCreditCeiling,
          creditUnit: quote.creditUnit,
          requiresConfirmation: quote.requiresConfirmation,
          draftNodeId: quote.draftNodeId,
          canvasId: quote.canvasId,
          canvasWebUrl: quote.canvasWebUrl,
          mode: quote.mode,
          model: quote.model,
          warnings: quote.warnings,
          message: `即梦权威报价：预计 ${quote.estimatedCredits} ${quote.creditUnit}（本次最多消耗上限 ${quote.minimumCreditCeiling} ${quote.creditUnit}）。`,
        };
        return estimateWithQuote;
      }

      if (active === "libtv") {
        const modelKey = ctx.modelKey?.trim() || (ctx.modality === "video" ? DEFAULT_VIDEO_MODEL_KEY : DEFAULT_IMAGE_MODEL_KEY);
        const durationSeconds = parseOptionalSeconds(ctx.duration);
        const estimate = estimateGenerationCredits({
          modelKey,
          count: ctx.count ?? 1,
          ...(durationSeconds === undefined ? {} : { durationSeconds }),
          settings: {
            ...(ctx.aspect ? { ratio: ctx.aspect, aspectRatio: ctx.aspect } : {}),
            ...(ctx.resolution ? { resolution: ctx.resolution } : {}),
            ...(ctx.params ?? {}),
          },
        });
        const registered = registerQuote({
          providerId: "libtv",
          projectRoot: ctx.projectRoot,
          modality: ctx.modality,
          category,
          targetId: ctx.targetId,
          purpose,
          prompt: ctx.prompt,
          modelKey: ctx.modelKey,
          modeType: ctx.modeType,
          resolvedModel: modelKey,
          resolvedMode: ctx.modeType,
          aspect: ctx.aspect,
          resolution: ctx.resolution,
          duration: ctx.duration,
          count: ctx.count,
          references: ctx.references,
          targetOutputDir,
          canvasId: ctx.canvasId ?? getSettings().libtvCanvasId ?? undefined,
          estimatedCredits: estimate.credits,
          minimumCreditCeiling: estimate.credits,
          requiresConfirmation: true,
          ...(ctx.params !== undefined ? { extraParams: ctx.params } : {}),
        });
        const estimateWithQuote: GenerationCostEstimate & { quoteId: string; quoteExpiresAt: string } = {
          mounted: true,
          supported: true,
          quoteId: registered.quoteId,
          quoteExpiresAt: new Date(registered.expiresAt).toISOString(),
          estimatedCredits: estimate.credits,
          minimumCreditCeiling: estimate.credits,
          creditUnit: "点数",
          requiresConfirmation: true,
          model: modelKey,
          pricingUpdatedAt: estimate.updatedAt ?? MODEL_PRICING_UPDATED_AT,
          message: `LibTV 按价目表估算约 ${estimate.credits} 点（实际以平台扣费为准）。`,
        };
        return estimateWithQuote;
      }

      const mockModelKey = ctx.modelKey?.trim() || (ctx.modality === "video" ? DEFAULT_VIDEO_MODEL_KEY : DEFAULT_IMAGE_MODEL_KEY);
      const registeredMock = registerQuote({
        providerId: "mock",
        projectRoot: ctx.projectRoot,
        modality: ctx.modality,
        category,
        targetId: ctx.targetId,
        purpose,
        prompt: ctx.prompt,
        modelKey: ctx.modelKey,
        modeType: ctx.modeType,
        resolvedModel: mockModelKey,
        resolvedMode: ctx.modeType,
        aspect: ctx.aspect,
        resolution: ctx.resolution,
        duration: ctx.duration,
        count: ctx.count,
        references: ctx.references,
        targetOutputDir,
        estimatedCredits: 0,
        minimumCreditCeiling: 0,
        requiresConfirmation: false,
      });
      const mockEstimate: GenerationCostEstimate & { quoteId: string; quoteExpiresAt: string } = {
        mounted: true,
        supported: true,
        quoteId: registeredMock.quoteId,
        quoteExpiresAt: new Date(registeredMock.expiresAt).toISOString(),
        estimatedCredits: 0,
        minimumCreditCeiling: 0,
        creditUnit: "模拟点数",
        requiresConfirmation: true,
        model: mockModelKey,
        message: "本地模拟平台生成不消耗真实积分。",
      };
      return mockEstimate;
    },

    async dispatchGeneration(
      ctx: GenerationExtensionContext & { authorized: boolean; authorizedBy: string },
    ): Promise<GenerationDispatchReceipt> {
      const active = getActiveProviderId();
      if (active === null) {
        return UNMOUNTED_GENERATION_EXTENSION.dispatchGeneration(ctx);
      }
      if (settings.writeMode() === "readonly") {
        return {
          accepted: false,
          providerId: active,
          code: "write-mode-readonly",
          message: "当前处于只读保护模式，禁止发起生成任务。",
        };
      }
      if (ctx.authorized !== true || !ctx.authorizedBy.trim()) {
        return {
          accepted: false,
          providerId: active,
          code: "generate-unauthorized",
          message: "生成必须先经创作者明确确认并填写授权人。",
        };
      }

      const quoteId =
        typeof (ctx as { quoteId?: unknown }).quoteId === "string"
          ? ((ctx as { quoteId?: string }).quoteId ?? "").trim()
          : typeof ctx.params?.quoteId === "string"
            ? ctx.params.quoteId.trim()
            : "";
      const hasDraftNodeId = typeof ctx.draftNodeId === "string" && ctx.draftNodeId.trim().length > 0;
      const hasPositiveCeiling =
        typeof ctx.approvedCreditCeiling === "number"
        && Number.isFinite(ctx.approvedCreditCeiling)
        && ctx.approvedCreditCeiling > 0;
      const mustVerifyQuote =
        active === "dreamina"
        || active === "libtv"
        || hasDraftNodeId
        || hasPositiveCeiling
        || quoteId.length > 0;

      if (mustVerifyQuote) {
        const category = defaultCategoryFor(ctx);
        const purpose = defaultPurposeFor(ctx, category);
        const targetOutputDir = resolveTargetOutputDir(ctx);
        const consumed = consumeQuoteForDispatch({
          quoteId: quoteId || undefined,
          providerId: active,
          projectRoot: ctx.projectRoot,
          modality: ctx.modality,
          category,
          targetId: ctx.targetId,
          purpose,
          prompt: ctx.prompt,
          modelKey: ctx.modelKey,
          modeType: ctx.modeType,
          aspect: ctx.aspect,
          resolution: ctx.resolution,
          duration: ctx.duration,
          count: ctx.count,
          references: ctx.references,
          targetOutputDir,
          canvasId: ctx.canvasId,
          draftNodeId: ctx.draftNodeId,
          approvedCreditCeiling: ctx.approvedCreditCeiling,
          extraParams: ctx.params,
        });
        if (!consumed.ok) {
          return {
            accepted: false,
            providerId: active,
            code: consumed.code,
            message: consumed.message,
          };
        }
        if (active === "dreamina" && consumed.record.canvasId) {
          let bound: Awaited<ReturnType<typeof dreaminaPlatform.getProjectCanvas>>;
          try {
            bound = await dreaminaPlatform.getProjectCanvas(ctx.projectRoot);
          } catch (error: unknown) {
            releaseUnqueuedQuote(consumed.record.quoteId);
            if (error instanceof CorruptDreaminaBindingsError) {
              return {
                accepted: false,
                providerId: active,
                code: "dreamina-bindings-corrupt",
                message: error.message,
              };
            }
            throw error;
          }
          if (bound === null || bound.canvasId !== consumed.record.canvasId) {
            releaseUnqueuedQuote(consumed.record.quoteId);
            return {
              accepted: false,
              providerId: active,
              code: "dreamina-quote-invalid",
              message: bound === null
                ? "项目当前未绑定即梦画布或绑定已解除，原报价单已失效，请重新绑定并获取报价。"
                : "项目绑定的即梦画布在报价后已切换，原报价单已失效，请重新获取报价。",
            };
          }
        }
        try {
          const receipt = await dispatchAuthorizedGeneration(ctx, {
            quoteId: consumed.record.quoteId,
            consumedRecord: consumed.record,
          });
          if (
            receipt.accepted === false
            && receipt.code !== undefined
            && RELEASABLE_PRE_ENQUEUE_ERROR_CODES.has(receipt.code)
          ) {
            releaseUnqueuedQuote(consumed.record.quoteId);
          }
          return receipt;
        } catch (error: unknown) {
          releaseUnqueuedQuote(consumed.record.quoteId);
          throw error;
        }
      }

      return dispatchAuthorizedGeneration(ctx);
    },
  };

  return {
    getSettings,
    isEnabled,
    getActiveProviderId,
    getDreaminaPlatform: () => dreaminaPlatform,
    getLibTvPlatform: () => libtvPlatform,
    getMockPlatform: () => mockPlatform,
    getPlatform,
    resolveActivePlatform,
    registerQuote,
    consumeQuoteForDispatch,
    releaseUnqueuedQuote,
    dispatchAuthorizedGeneration,
    provider,
  };
}
