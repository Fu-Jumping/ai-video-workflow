// 全局「项目配置」与画面生成平台状态独立客户端：
// - 只通过桌面桥 apiRequest 代理调用服务端，不修改 api-client.ts 与 types.ts；
// - getGenerationPlatformStatus 在旧测试桩未挂载该端点时安全回落 mock，不中断主界面。
import type { ApiRequestMethod } from "../../../electron/ipc-contract.js";
import type {
  ProjectConfigOverridesSummary,
  ProjectConfigResetScope,
  ProjectConfigUpdateInput,
  ProjectConfigView,
} from "../../service/project/project-config-service.js";
import { ApiError } from "./api-client.js";
import { getDesktopBridge } from "./desktop.js";
import type { EndpointBody } from "./types.js";

export type {
  ProjectConfigOverridesSummary,
  ProjectConfigResetScope,
  ProjectConfigUpdateInput,
  ProjectConfigView,
};
export type ProjectConfigUpdate = ProjectConfigUpdateInput;

export interface GenerationPlatformStatusView {
  activePlatform: "mock" | "libtv" | "dreamina";
  effectivePlatform: "mock" | "libtv" | "dreamina";
  libtvReady: boolean;
  dreaminaReady?: boolean;
  configured: boolean;
  message: string;
}

export const FALLBACK_MOCK_PLATFORM_STATUS: GenerationPlatformStatusView = {
  activePlatform: "mock",
  effectivePlatform: "mock",
  libtvReady: false,
  dreaminaReady: false,
  configured: false,
  message: "模拟模式（不扣费）",
};

function isStructuredError(body: unknown): body is { ok: false; error: { code: string; message: string } } {
  return (
    typeof body === "object"
    && body !== null
    && (body as { ok?: unknown }).ok === false
    && typeof (body as { error?: unknown }).error === "object"
    && (body as { error: { code?: unknown } }).error.code !== undefined
  );
}

async function call<T>(method: ApiRequestMethod, path: string, body?: unknown): Promise<T> {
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

export const projectConfigClient = {
  getConfig: (): Promise<ProjectConfigView> => call("GET", "/api/project/config"),
  saveConfig: (input: ProjectConfigUpdateInput): Promise<ProjectConfigView> =>
    call("PUT", "/api/project/config", input),
  resetOverrides: (scope: ProjectConfigResetScope): Promise<ProjectConfigView> =>
    call("POST", "/api/project/config/reset-overrides", { scope }),
};

function normalizePlatformId(value: unknown): "mock" | "libtv" | "dreamina" {
  if (value === "libtv" || value === "dreamina") return value;
  return "mock";
}

/** 查询当前激活的画面生成平台状态；若旧测试环境未挂载该端点则安全回落本地模拟模式。 */
export async function getGenerationPlatformStatus(): Promise<GenerationPlatformStatusView> {
  try {
    const status = await call<GenerationPlatformStatusView>("GET", "/api/generation/platform-status");
    const effective = normalizePlatformId(status.effectivePlatform);
    const active = normalizePlatformId(status.activePlatform);
    const fallbackMessage =
      effective === "dreamina"
        ? "即梦云端（按实时积分估算，以平台扣费为准）"
        : effective === "libtv"
          ? "LibTV 云端（按价目表估算，以平台扣费为准）"
          : FALLBACK_MOCK_PLATFORM_STATUS.message;
    return {
      activePlatform: active,
      effectivePlatform: effective,
      libtvReady: Boolean(status.libtvReady),
      dreaminaReady: Boolean(status.dreaminaReady),
      configured: Boolean(status.configured),
      message:
        typeof status.message === "string" && status.message.trim().length > 0
          ? status.message
          : fallbackMessage,
    };
  } catch {
    return { ...FALLBACK_MOCK_PLATFORM_STATUS };
  }
}
