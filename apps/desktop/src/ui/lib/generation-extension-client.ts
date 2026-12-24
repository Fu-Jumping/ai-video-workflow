// V6-M5 生成扩展强类型前端客户端：
// 封装 /api/extensions/generation/* 全部 HTTP 端点（经桌面桥 apiRequest 调用，统一折叠为 ApiError），
// 供设置页、生成扩展槽与暗房工作台直接消费。
import type { ApiRequestMethod } from "../../../electron/ipc-contract.js";
import { ApiError } from "./api-client.js";
import { getDesktopBridge } from "./desktop.js";
import type {
  AppSettingsView,
  EndpointBody,
  GenerateCategory,
  GenerationExtensionSettings,
  GenerationExtensionSettingsSaveInput,
  GenerationPlatformId,
} from "./types.js";

export type {
  GenerationExtensionSettings,
  GenerationExtensionSettingsSaveInput,
  GenerationPlatformId,
};

export type GenerationExtensionModality = "image" | "video";

export interface GenerationExtensionCapabilitiesView {
  supportsQuote: boolean;
  supportsAuthFlow: boolean;
  supportsCanvasBinding: boolean;
}

export interface DreaminaCanvasBrief {
  projectId: string;
  canvasId: string;
  title: string;
  webUrl: string | null;
  boundAt?: string;
  updatedAt?: string;
}

export interface GenerationExtensionStatusView {
  mounted: boolean;
  available: boolean;
  providerId: GenerationPlatformId | string | null;
  displayName: string;
  statusMessage: string;
  authRequired?: boolean;
  accountLabel?: string | null;
  cliVersion?: string | null;
  canvasId?: string | null;
  canvasWebUrl?: string | null;
  capabilities?: GenerationExtensionCapabilitiesView;
  dreaminaInstalled: boolean;
  dreaminaVersion: string | null;
  dreaminaLoggedIn: boolean;
  dreaminaAccountLabel: string | null;
  canvas: DreaminaCanvasBrief | null;
}

export interface GenerationExtensionModelItem {
  key: string;
  name: string;
  maxRefs: number;
  modes: string[];
  ratios: string[];
  resolutions: string[];
  durations: number[];
}

export interface GenerationExtensionModelsView {
  mounted: boolean;
  providerId: string | null;
  modality: GenerationExtensionModality;
  items: GenerationExtensionModelItem[];
  message: string;
}

export interface DreaminaAuthStatusView {
  installed: boolean;
  cliAvailable: boolean;
  cliVersion: string | null;
  version: string | null;
  loggedIn: boolean;
  authenticated: boolean;
  authRequired: boolean;
  accountLabel: string | null;
  accountIdMasked: string | null;
  membership: string | null;
  credits: number | null;
  code?: string;
  message: string;
}

export interface DreaminaAuthStartView {
  status: "reused" | "logged_in" | "authorization_required" | "failed";
  verificationUriComplete?: string;
  verificationUri?: string;
  userCode?: string;
  deviceCode?: string;
  expiresIn?: number;
  code?: string;
  message: string;
}

export interface DreaminaAuthWaitInput {
  deviceCode: string;
  timeoutSeconds?: number;
}

export interface DreaminaAuthWaitView {
  status: "logged_in" | "timeout" | "expired" | "failed";
  accountLabel?: string | null;
  code?: string;
  message: string;
}

export interface DreaminaAuthCancelInput {
  deviceCode?: string;
}

export interface DreaminaAuthCancelView {
  cancelled: number;
}

export interface DreaminaCanvasStateView {
  projectOpen: boolean;
  canvas: DreaminaCanvasBrief | null;
  items?: DreaminaCanvasBrief[];
  listOk?: boolean;
  listCode?: string;
  listMessage?: string;
}

export type DreaminaCanvasBindInput =
  | {
      action: "create";
      title?: string;
    }
  | {
      action: "bind";
      projectId: string;
      title?: string;
      webUrl?: string | null;
    };

export interface DreaminaCanvasBindView {
  action: "create" | "bind";
  canvas: DreaminaCanvasBrief;
}

export interface LibTvCredentialsSaveInput {
  platform?: "libtv";
  usertoken?: string;
  token?: string;
  useruuid?: string;
  webid?: string;
  activeAccountId?: number | string | null;
  accessKey?: string;
  secretKey?: string;
}

export interface LibTvCredentialsMutationView {
  configured: boolean;
  view: AppSettingsView;
}

export interface LibTvConnectionTestInput {
  platform?: "libtv";
  accountBaseUrl?: string | null;
  canvasBaseUrl?: string | null;
  canvasId?: string | null;
  allowInsecureLocalHttp?: boolean;
  usertoken?: string | null;
  token?: string | null;
  useruuid?: string | null;
  webid?: string | null;
  activeAccountId?: number | string | null;
  accessKey?: string | null;
  secretKey?: string | null;
}

export type LibTvTestErrorCategory =
  | "auth"
  | "billing"
  | "endpoint"
  | "model"
  | "rate-limit"
  | "server"
  | "timeout"
  | "network";

export interface LibTvConnectionTestView {
  ok: boolean;
  code?: string;
  category?: LibTvTestErrorCategory;
  message: string;
  status?: number;
  accountsCount?: number;
  projectsCount?: number;
  accountLabel?: string;
}

export interface GenerationExtensionReferenceInput {
  path: string;
  sha256?: string;
  version?: string;
  label?: string;
  intent?: string;
  strength?: string;
  referenceId?: string;
  cropId?: string;
}

export interface GenerationQuoteInput {
  modality: GenerationExtensionModality;
  category: GenerateCategory;
  objectId: string;
  purpose: string;
  prompt: string;
  title?: string;
  modelKey?: string;
  modeType?: string;
  aspect?: string;
  resolution?: string;
  duration?: string | number;
  count?: number;
  canvasId?: string;
  targetOutputDir?: string;
  references?: readonly GenerationExtensionReferenceInput[];
}

export interface GenerationQuoteView {
  mounted: boolean;
  supported: boolean;
  quoteId?: string;
  quoteExpiresAt?: string;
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

export interface GenerationDispatchInput extends GenerationQuoteInput {
  authorized: boolean;
  authorizedBy: string;
  approvedCreditCeiling?: number;
  quoteId?: string;
  draftNodeId?: string;
  requiresConfirmation?: boolean;
  estimatedCredits?: number;
  canvasWebUrl?: string | null;
  skipKeyframeGate?: boolean;
}

export interface GenerationDispatchView {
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

function isStructuredError(body: unknown): body is { ok: false; error: { code: string; message: string } } {
  return (
    typeof body === "object"
    && body !== null
    && (body as { ok?: unknown }).ok === false
    && typeof (body as { error?: unknown }).error === "object"
    && (body as { error?: unknown }).error !== null
    && (body as { error: { code?: unknown } }).error.code !== undefined
  );
}

async function callExtensionApi<T>(method: ApiRequestMethod, path: string, body?: unknown): Promise<T> {
  let result: { status: number; body: unknown };
  try {
    result = await getDesktopBridge().apiRequest(method, path, body);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ApiError("bridge-unavailable", message, 0);
  }
  if (isStructuredError(result.body)) {
    throw new ApiError(result.body.error.code, result.body.error.message, result.status);
  }
  const payload = result.body as EndpointBody<T> | null;
  if (payload !== null && typeof payload === "object" && payload.ok === true) {
    return payload.data;
  }
  throw new ApiError("unexpected-response", `服务响应异常（${result.status}）`, result.status);
}

/** 获取当前生成扩展实时状态、即梦登录摘要与当前项目绑定画布。 */
export function getGenerationExtensionStatus(): Promise<GenerationExtensionStatusView> {
  return callExtensionApi<GenerationExtensionStatusView>("GET", "/api/extensions/generation/status");
}

/** 获取当前挂载扩展在指定模态（image/video）下的标准化模型配置列表。 */
export function listGenerationExtensionModels(
  modality: GenerationExtensionModality,
): Promise<GenerationExtensionModelsView> {
  return callExtensionApi<GenerationExtensionModelsView>(
    "GET",
    `/api/extensions/generation/models?modality=${encodeURIComponent(modality)}`,
  );
}

/** 查询即梦 CLI 安装版本、登录态与脱敏账号摘要。 */
export function getDreaminaAuthStatus(): Promise<DreaminaAuthStatusView> {
  return callExtensionApi<DreaminaAuthStatusView>("GET", "/api/extensions/generation/dreamina/auth");
}

/** 发起即梦浏览器设备码授权流程。 */
export function startDreaminaAuth(): Promise<DreaminaAuthStartView> {
  return callExtensionApi<DreaminaAuthStartView>("POST", "/api/extensions/generation/dreamina/auth/start", {});
}

/** 轮询等待即梦设备码授权完成。 */
export function waitDreaminaAuth(input: DreaminaAuthWaitInput): Promise<DreaminaAuthWaitView> {
  return callExtensionApi<DreaminaAuthWaitView>("POST", "/api/extensions/generation/dreamina/auth/wait", input);
}

/** 取消等待中的即梦设备码授权轮询。 */
export function cancelDreaminaAuth(input?: DreaminaAuthCancelInput): Promise<DreaminaAuthCancelView> {
  return callExtensionApi<DreaminaAuthCancelView>(
    "POST",
    "/api/extensions/generation/dreamina/auth/cancel",
    input?.deviceCode ? { deviceCode: input.deviceCode } : {},
  );
}

/** 读取当前项目绑定的即梦画布（可选附带最近画布列表）。 */
export function getDreaminaCanvasState(options?: { includeList?: boolean }): Promise<DreaminaCanvasStateView> {
  const suffix = options?.includeList ? "?includeList=1" : "";
  return callExtensionApi<DreaminaCanvasStateView>("GET", `/api/extensions/generation/dreamina/canvas${suffix}`);
}

/** 新建并绑定或绑定已有即梦画布至当前打开项目（写入 .cranefilm/dreamina-bindings.json）。 */
export function bindDreaminaCanvas(input: DreaminaCanvasBindInput): Promise<DreaminaCanvasBindView> {
  return callExtensionApi<DreaminaCanvasBindView>("POST", "/api/extensions/generation/dreamina/canvas/bind", input);
}

/** 通过系统安全存储加密保存 LibTV 凭据（响应绝不回传明文密钥）。 */
export function saveLibTvCredentials(input: LibTvCredentialsSaveInput): Promise<LibTvCredentialsMutationView> {
  return callExtensionApi<LibTvCredentialsMutationView>("POST", "/api/extensions/generation/libtv/credentials", input);
}

/** 清除已加密保存的 LibTV 凭据。 */
export function clearLibTvCredentials(): Promise<LibTvCredentialsMutationView> {
  return callExtensionApi<LibTvCredentialsMutationView>("POST", "/api/extensions/generation/libtv/credentials/clear", {});
}

/** 只读测通 LibTV 账号与画布接口连通性（0 生成额度消耗）。 */
export function testLibTvConnectionApi(input?: LibTvConnectionTestInput): Promise<LibTvConnectionTestView> {
  return callExtensionApi<LibTvConnectionTestView>(
    "POST",
    "/api/extensions/generation/libtv/test-connection",
    input ?? {},
  );
}

/** 提交生成前获取权威报价/估算（严格 0 扣费）。 */
export function quoteGenerationExtension(input: GenerationQuoteInput): Promise<GenerationQuoteView> {
  return callExtensionApi<GenerationQuoteView>("POST", "/api/extensions/generation/quote", input);
}

/** 创作者明确授权后派发生成任务进入后台 TaskManager 队列。 */
export function dispatchGenerationExtension(input: GenerationDispatchInput): Promise<GenerationDispatchView> {
  return callExtensionApi<GenerationDispatchView>("POST", "/api/extensions/generation/dispatch", input);
}

export const generationExtensionClient = {
  getGenerationExtensionStatus,
  listGenerationExtensionModels,
  getDreaminaAuthStatus,
  startDreaminaAuth,
  waitDreaminaAuth,
  cancelDreaminaAuth,
  getDreaminaCanvasState,
  bindDreaminaCanvas,
  saveLibTvCredentials,
  clearLibTvCredentials,
  testLibTvConnectionApi,
  quoteGenerationExtension,
  dispatchGenerationExtension,
};
