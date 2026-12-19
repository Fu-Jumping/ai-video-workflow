// 通用画面生成平台抽象契约与错误类型（解耦本地模拟平台与真实 LibTV 等外部生成平台）。
import type { MediaCategory } from "ai-video-workflow/lib/media-records";

export type GenerationScenario =
  | "success"
  | "payment-failed"
  | "slow"
  | "rate-limit-429"
  | "rate-limit-1303"
  | "service-unavailable-503"
  | "auth-401"
  | "submission-uncertain"
  | "local-save-failed"
  | "remote-unknown"
  | "network-drop";

export type MockGenerationScenario = GenerationScenario;

export type MockPlatformJobStatus = "queued" | "generating" | "completed" | "payment-failed" | "unknown";

export type GenerationJobStatus = MockPlatformJobStatus | "failed";

export interface GenerationReferenceInput {
  path: string;
  version?: string;
  sha256?: string;
  order?: number;
  label?: string;
  intent?: string;
  strength?: string;
}

export interface GenerationSubmitInput {
  scenario?: GenerationScenario;
  category: MediaCategory;
  objectId: string;
  purpose: string;
  prompt: string;
  title?: string;
  model?: string;
  count?: number;
  aspect?: string;
  duration?: string;
  resolution?: string;
  quality?: string;
  modeType?: string;
  extraParams?: Record<string, unknown>;
  estimatedCredits?: number;
  idempotencyKey?: string;
  references?: GenerationReferenceInput[];
  projectRoot?: string;
  canvasId?: string;
}

/** 统一清洗外部传入的 extraParams：剔除 __* 内部保留键、原型污染键与 undefined 值。 */
export function sanitizeExtraParams(raw: Record<string, unknown> | undefined): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return clean;
  for (const [key, value] of Object.entries(raw)) {
    if (
      key.startsWith("__")
      || key === "constructor"
      || key === "prototype"
      || key === "__proto__"
      || value === undefined
    ) {
      continue;
    }
    clean[key] = value;
  }
  return clean;
}

export interface MockPlatformSubmitInput extends GenerationSubmitInput {
  scenario: MockGenerationScenario;
}

export interface GenerationJobSnapshot {
  platformTaskId: string;
  status: GenerationJobStatus;
  scenario?: GenerationScenario;
  submittedAt: string;
  cdnUrl?: string;
  actualCredits?: number;
  idempotencyKey?: string;
  message?: string;
  platform?: string;
  canvasId?: string;
  canvasWebUrl?: string | null;
  nodeId?: string;
  resourceId?: string;
}

export interface GenerationQuoteResult {
  ok: boolean;
  estimatedCredits: number;
  minimumCreditCeiling: number;
  creditUnit: string;
  requiresConfirmation: boolean;
  quoteId?: string;
  quoteExpiresAt?: string;
  draftNodeId?: string;
  canvasId?: string;
  canvasWebUrl?: string | null;
  mode?: string;
  model?: string;
  warnings: string[];
  code?: string;
  message?: string;
}

export interface GenerationLookupContext {
  canvasId?: string;
  projectRoot?: string;
  platformTaskId?: string;
  nodeId?: string;
}

export interface MockPlatformJobSnapshot extends GenerationJobSnapshot {
  status: MockPlatformJobStatus;
  scenario: MockGenerationScenario;
}

export interface GenerationPlatformArtifact {
  fileNameStem: string;
  extension: string;
  content: Buffer;
  contentType?: string;
}

export type MockPlatformArtifact = GenerationPlatformArtifact;

export interface GenerationPlatformMetrics {
  submitCalls: number;
  lookupCalls: number;
  pollCalls: number;
  downloadCalls: number;
  duplicateIdempotencyCount: number;
}

export interface GenerationPlatformHttpErrorOptions {
  code: string;
  message: string;
  httpStatus: number;
  platformCode?: number;
  retryAfterMs?: number;
  uncertainSubmission?: boolean;
}

export class GenerationPlatformHttpError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  readonly platformCode?: number;
  readonly retryAfterMs?: number;
  readonly uncertainSubmission?: boolean;

  constructor(options: GenerationPlatformHttpErrorOptions) {
    super(options.message);
    this.name = "GenerationPlatformHttpError";
    this.code = options.code;
    this.httpStatus = options.httpStatus;
    this.platformCode = options.platformCode;
    this.retryAfterMs = options.retryAfterMs;
    this.uncertainSubmission = options.uncertainSubmission;
  }
}

export interface GenerationPlatform {
  readonly platformId: string;
  submit(input: GenerationSubmitInput, signal?: AbortSignal): Promise<GenerationJobSnapshot>;
  poll(platformTaskId: string, signal?: AbortSignal): Promise<GenerationJobSnapshot>;
  download(platformTaskId: string, signal?: AbortSignal): Promise<GenerationPlatformArtifact>;
  listJobs(): GenerationJobSnapshot[];
  /** 可选前置报价接口（严格 0 扣费；如即梦先保存草稿节点并执行 node quote）。 */
  quoteGeneration?(input: GenerationSubmitInput, signal?: AbortSignal): Promise<GenerationQuoteResult>;
  /** 按幂等键反查远端是否已经受理（发单失联恢复核心，不触发新扣费）。 */
  lookupByIdempotencyKey?(
    idempotencyKey: string,
    signal?: AbortSignal,
    context?: GenerationLookupContext,
  ): Promise<{ found: boolean; snapshot?: GenerationJobSnapshot }>;
  /** 凭借持久化 cdnUrl 免费补下载（0 submit 调用）。 */
  downloadFromUrl?(cdnUrl: string, signal?: AbortSignal): Promise<GenerationPlatformArtifact>;
  /** 诊断计数（验证防重复提交与 0-submit 补下载）。 */
  metrics?(): GenerationPlatformMetrics;
}

/**
 * D3-03: Dreamina ↔ LibTV 模式枚举规范化映射表。
 * 防止弹窗/上游传入即梦短枚举（t2i/i2i/t2v/first_last_frame/m2v）直接透传给 LibTV 参数归一化与发单接口。
 */
export const DREAMINA_TO_LIBTV_MODE_MAP: Readonly<Record<string, string>> = {
  t2i: "text2image",
  i2i: "image2image",
  t2v: "text2video",
  i2v: "image2video",
  first_last: "frames2video",
  first_last_frame: "frames2video",
  m2v: "mixed2video",
};

export function normalizeLibTvModeType(modeType: string | undefined): string | undefined {
  if (typeof modeType !== "string") return undefined;
  const trimmed = modeType.trim();
  if (!trimmed) return undefined;
  return DREAMINA_TO_LIBTV_MODE_MAP[trimmed.toLowerCase()] ?? trimmed;
}
