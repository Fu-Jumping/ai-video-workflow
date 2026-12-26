import type { MediaCategory } from "cranefilm/lib/media-records";

export type GenerationSlotModality = "image" | "video";

export interface GenerationSlotReference {
  path: string;
  sha256?: string;
  version?: string;
  label?: string;
  intent?: string;
  strength?: string;
  referenceId?: string;
  cropId?: string;
}

export interface GenerationExtensionContext {
  projectRoot: string;
  modality: GenerationSlotModality;
  targetId: string;
  category?: MediaCategory;
  purpose?: string;
  title?: string;
  modelKey?: string;
  modeType?: string;
  aspect?: string;
  resolution?: string;
  duration?: string;
  count?: number;
  canvasId?: string;
  approvedCreditCeiling?: number;
  draftNodeId?: string;
  requiresConfirmation?: boolean;
  skipKeyframeGate?: boolean;
  prompt: string;
  params?: Record<string, unknown>;
  references?: readonly GenerationSlotReference[];
}

export interface GenerationPlatformCapabilities {
  supportsQuote: boolean;
  supportsAuthFlow: boolean;
  supportsCanvasBinding: boolean;
}

export interface GenerationPlatformSummary {
  mounted: boolean;
  available: boolean;
  providerId: string | null;
  displayName: string;
  statusMessage: string;
  authRequired?: boolean;
  accountLabel?: string | null;
  cliVersion?: string | null;
  canvasId?: string | null;
  canvasWebUrl?: string | null;
  capabilities?: GenerationPlatformCapabilities;
}

export interface GenerationCostEstimate {
  mounted: boolean;
  supported: boolean;
  estimatedCredits: number;
  minimumCreditCeiling?: number;
  creditUnit?: string;
  requiresConfirmation?: boolean;
  draftNodeId?: string;
  canvasId?: string;
  canvasWebUrl?: string | null;
  mode?: string;
  model?: string;
  warnings?: string[];
  pricingUpdatedAt?: string;
  code?: string;
  message: string;
}

export interface GenerationDispatchReceipt {
  accepted: boolean;
  taskId?: string;
  batchId?: string;
  platformTaskId?: string;
  providerId?: string;
  canvasId?: string;
  canvasWebUrl?: string | null;
  code?: string;
  message: string;
}

export interface GenerationModelConfigSummary {
  key: string;
  name: string;
  maxRefs: number;
  modes?: string[];
  ratios?: string[];
  resolutions?: string[];
  durations?: number[];
}

export interface GenerationExtensionProvider {
  readonly id: string;
  readonly displayName: string;
  getPlatformStatus(signal?: AbortSignal): Promise<GenerationPlatformSummary>;
  listModelConfigs?(
    modality: GenerationSlotModality,
    signal?: AbortSignal,
  ): Promise<ReadonlyArray<GenerationModelConfigSummary>>;
  estimateBeforeAuthorize(ctx: GenerationExtensionContext, signal?: AbortSignal): Promise<GenerationCostEstimate>;
  dispatchGeneration(
    ctx: GenerationExtensionContext & { authorized: boolean; authorizedBy: string },
  ): Promise<GenerationDispatchReceipt>;
}

export const UNMOUNTED_GENERATION_EXTENSION: GenerationExtensionProvider = {
  id: "unmounted",
  displayName: "外部创作模式",
  async getPlatformStatus(): Promise<GenerationPlatformSummary> {
    return {
      mounted: false,
      available: false,
      providerId: null,
      displayName: "外部创作模式",
      statusMessage: "当前未挂载内置生图/生视频扩展，请复制提示词到外部平台生成后在暗房选片入库。",
    };
  },
  async estimateBeforeAuthorize(): Promise<GenerationCostEstimate> {
    return {
      mounted: false,
      supported: false,
      estimatedCredits: 0,
      message: "未挂载内置生图/生视频扩展",
    };
  },
  async dispatchGeneration(): Promise<GenerationDispatchReceipt> {
    return {
      accepted: false,
      code: "generation-extension-unmounted",
      message: "未挂载内置生图/生视频扩展",
    };
  },
};

let activeGenerationExtension: GenerationExtensionProvider | null = null;

export function registerGenerationExtension(provider: GenerationExtensionProvider): void {
  activeGenerationExtension = provider;
}

export function unregisterGenerationExtension(): void {
  activeGenerationExtension = null;
}

export function getGenerationExtension(): GenerationExtensionProvider {
  return activeGenerationExtension ?? UNMOUNTED_GENERATION_EXTENSION;
}

/**
 * 供会话与 HTTP 路由解析生效扩展：
 * 若测试或宿主显式调用了 registerGenerationExtension 则优先，否则使用会话绑定的动态扩展提供者，
 * 均不存在时回落至 UNMOUNTED_GENERATION_EXTENSION。
 */
export function resolveGenerationExtension(
  sessionProvider?: GenerationExtensionProvider | null,
): GenerationExtensionProvider {
  return activeGenerationExtension ?? sessionProvider ?? UNMOUNTED_GENERATION_EXTENSION;
}
