// E0 壳 —— 桥接层（纯 Node：不 import electron，可被 vitest 直测）。
// 服务获取二选一（方式甲/乙共用同一上层逻辑）：
//   甲（默认）：在本宿主进程内 startDesktopService 起服务并持有句柄；
//   乙（options.serviceHandle）：注入外部服务句柄（如独立子进程 supervisor），本层不再自起服务，
//      健康探针按句柄的当前端口发起（本机直连无 Origin 头，天然过白名单），close 委托句柄。
import {
  PROJECT_SWITCH_ORDER_HEADER,
  TOKEN_ENV_VAR,
  projectSwitchEndpoint,
  startDesktopService,
  type TokenSource,
} from "../src/service/main.js";
import { createSettingsRuntime } from "../src/service/settings/store.js";
import type { TrashItemFn } from "../src/service/references/trash.js";
import type { SecretCodec } from "../src/service/settings/secret-codec.js";
import type {
  ApiRequestMethod,
  ApiRequestResult,
  DesktopStatus,
  ProjectFilesChangedEvent,
  ServiceMode,
} from "./ipc-contract.js";

/**
 * 外部服务句柄（方式乙）：形状与 RunningService 的使用面一致，port 用 getter 即可
 * 支持子进程重启后的端口更新（如 service-supervisor 的句柄）。
 */
export interface ExternalServiceHandle {
  /** 当前服务端口。 */
  readonly port: number;
  /** 启动令牌来源（只报来源不报值）。 */
  readonly tokenSource: TokenSource;
  /** 启动令牌（仅主进程内存获取；渲染层经代理请求间接使用，值不进渲染层）。 */
  getToken(): string;
  /** 关闭外部服务（如收掉子进程）。 */
  close(): Promise<void>;
}

/** 桥接层启动选项。 */
export interface ShellBridgeOptions {
  /** 透传给 startDesktopService 的启动提示开关（默认 true；注入 serviceHandle 时不适用）。 */
  announce?: boolean;
  /** 环境变量（默认 process.env；测试可注入）。 */
  env?: NodeJS.ProcessEnv;
  /** 方式乙：外部服务句柄；提供时不在宿主进程内起服务。 */
  serviceHandle?: ExternalServiceHandle;
  /** 服务方式标记（进状态快照，调试页展示；默认甲）。 */
  serviceMode?: ServiceMode;
  /** 设置运行时注入面（方式甲）。 */
  settings?: {
    /** 设置目录；省略或 null = 不落盘（内存模式，测试与独立 Node 服务用）。 */
    directory?: string;
    /** 密钥编解码（主进程注入 Electron safeStorage；测试注入 AES-GCM）。 */
    secretCodec?: SecretCodec;
  };
  /** 主进程日志目录（方式甲用于诊断包只读预览与导出）。 */
  logsDirectory?: string | null;
  /** 可选操作系统回收站注入（方式甲传入 shell.trashItem）。 */
  trashItem?: TrashItemFn;
  /** 项目文件外部变更回调（方式甲透传至 startDesktopService，转发给窗口渲染层）。 */
  onProjectEvent?: (event: ProjectFilesChangedEvent) => void;
  /** 桥接层内部诊断日志回调。 */
  onDiagnostic?: (event: string, details?: unknown) => void;
}

/** 壳桥接句柄：端口、状态快照、代理 API 请求与关闭。 */
export interface ShellBridge {
  /** 本地服务端口（甲：宿主进程内随机端口；乙：跟随外部句柄当前值，子进程重启后可能变化）。 */
  readonly port: number;
  /** 状态快照：健康探针由本层代为发起（本机直连无 Origin 头，天然过白名单）。 */
  getStatus(): Promise<DesktopStatus>;
  /**
   * 代渲染层调用本地服务 API：附加 Bearer 启动令牌后转发 127.0.0.1:<port>，
   * 返回 { status, body }。渲染层不接触令牌值，也不直连 HTTP。
   * 非法入参（方法/路径）在桥接层就地拦截；网络层失败折叠为 status 0 的结构化错误，不抛异常。
   */
  apiRequest(method: ApiRequestMethod, path: string, body?: unknown, projectRequestId?: number): Promise<ApiRequestResult>;
  /** 关闭本地服务。 */
  close(): Promise<void>;
}

/** 未知错误的字符串化（事件载荷要求可结构化克隆，错误一律转消息文本）。 */
function errorToMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const DEFAULT_BRIDGE_TIMEOUT_MS = 30_000;
const HEALTH_PROBE_TIMEOUT_MS = 3_000;
const PROJECT_CREATE_BRIDGE_TIMEOUT_MS = 60_000;
const COVER_GENERATE_BRIDGE_TIMEOUT_MS = 195_000;
const DREAMINA_AUTH_WAIT_MIN_TIMEOUT_MS = 90_000;
const DREAMINA_AUTH_WAIT_MAX_TIMEOUT_MS = 315_000;
const DREAMINA_AUTH_WAIT_DEFAULT_SECONDS = 60;

/**
 * 按端点解析桥接代理超时上限（U1-05）：
 * - `/api/extensions/generation/dreamina/auth/wait` 跟随请求体 timeoutSeconds 放宽到 [90s, 315s]；
 * - `/api/publish/cover/generate` 放宽到 195s 以匹配服务端单任务等待窗口（180s）；
 * - `/api/project/create` 放宽到 60s 以配合前端 45s 守卫；
 * - 其余端点维持 30s。
 */
export function resolveBridgeRequestTimeoutMs(apiPath: string, body?: unknown): number {
  const pathname = apiPath.split(/[?#]/u, 1)[0] ?? apiPath;
  if (pathname === "/api/extensions/generation/dreamina/auth/wait") {
    const rawTimeoutSeconds =
      typeof body === "object" &&
      body !== null &&
      !Array.isArray(body) &&
      typeof (body as { timeoutSeconds?: unknown }).timeoutSeconds === "number" &&
      Number.isFinite((body as { timeoutSeconds: number }).timeoutSeconds)
        ? (body as { timeoutSeconds: number }).timeoutSeconds
        : DREAMINA_AUTH_WAIT_DEFAULT_SECONDS;
    return Math.min(
      DREAMINA_AUTH_WAIT_MAX_TIMEOUT_MS,
      Math.max(DREAMINA_AUTH_WAIT_MIN_TIMEOUT_MS, Math.round((rawTimeoutSeconds + 15) * 1000)),
    );
  }
  if (pathname === "/api/publish/cover/generate") {
    return COVER_GENERATE_BRIDGE_TIMEOUT_MS;
  }
  if (pathname === "/api/project/create") {
    return PROJECT_CREATE_BRIDGE_TIMEOUT_MS;
  }
  return DEFAULT_BRIDGE_TIMEOUT_MS;
}

/**
 * 启动壳桥接层：主进程（方式甲/乙）与纯 Node 测试共用此同一入口。
 */
export async function startShellBridge(options: ShellBridgeOptions = {}): Promise<ShellBridge> {
  const env = options.env ?? process.env;
  const serviceMode: ServiceMode = options.serviceMode ?? "甲-主进程内";
  let service: ExternalServiceHandle;
  if (options.serviceHandle) {
    service = options.serviceHandle;
  } else {
    const settingsRuntime = options.settings === undefined
      ? undefined
      : createSettingsRuntime({
          directory: options.settings.directory ?? null,
          ...(options.settings.secretCodec === undefined ? {} : { secretCodec: options.settings.secretCodec }),
          env,
        });
    const injectedToken = env[TOKEN_ENV_VAR];
    service = await startDesktopService({
      announce: options.announce ?? true,
      env,
      ...(options.logsDirectory === undefined ? {} : { logsDirectory: options.logsDirectory }),
      ...(options.trashItem === undefined ? {} : { trashItem: options.trashItem }),
      ...(options.onProjectEvent === undefined ? {} : { onProjectEvent: options.onProjectEvent }),
      ...(settingsRuntime === undefined ? {} : { settings: settingsRuntime }),
      ...(injectedToken ? { token: injectedToken, tokenSource: "env" as const } : {}),
    });
  }

  const getStatus = async (): Promise<DesktopStatus> => {
    let health: DesktopStatus["health"];
    try {
      const res = await fetch(`http://127.0.0.1:${service.port}/api/health`, {
        signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS),
      });
      health = res.ok
        ? { ok: true, service: "cranefilm-desktop" }
        : { ok: false, error: `HTTP ${res.status}` };
    } catch (error) {
      health = { ok: false, error: errorToMessage(error) };
    }
    return {
      servicePort: service.port,
      health,
      serviceMode,
      tokenSource: service.tokenSource,
      requestedModelId: "external-agent",
      modelReady: true,
      modelMessage: "V6 外部智能体模式",
    };
  };

  /** 代理请求的入参界限：路径必须以 /api/ 开头且不含回溯段；方法收敛到服务端点所需集合。 */
  const API_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "POST", "PUT"]);
  const MAX_API_PATH_LENGTH = 2048;
  let projectRequestSequence = 0;

  const hasUnsafePathSegment = (apiPath: string): boolean => {
    const qIdx = apiPath.indexOf("?");
    const hIdx = apiPath.indexOf("#");
    const cutIdx = qIdx >= 0 && hIdx >= 0 ? Math.min(qIdx, hIdx) : Math.max(qIdx, hIdx);
    const pathnameOnly = cutIdx >= 0 ? apiPath.slice(0, cutIdx) : apiPath;
    if (pathnameOnly.includes("\\") || pathnameOnly.includes("\0") || /%00|%5c/iu.test(pathnameOnly)) {
      return true;
    }
    const segments = pathnameOnly.split("/");
    for (const seg of segments) {
      if (seg === "." || seg === "..") return true;
      try {
        const decoded = decodeURIComponent(seg);
        if (decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\") || decoded.includes("\0")) {
          return true;
        }
      } catch {
        return true;
      }
    }
    return false;
  };

  const apiRequest = async (
    method: ApiRequestMethod,
    path: string,
    body?: unknown,
    projectRequestId?: number,
  ): Promise<ApiRequestResult> => {
    if (typeof method !== "string" || !API_METHODS.has(method)) {
      return {
        status: 405,
        body: { ok: false, error: { code: "invalid-input", message: `代理请求不支持方法：${String(method)}` } },
      };
    }
    if (typeof path !== "string" || !path.startsWith("/api/") || hasUnsafePathSegment(path) || path.length > MAX_API_PATH_LENGTH) {
      return {
        status: 400,
        body: { ok: false, error: { code: "invalid-input", message: "代理请求路径必须以 /api/ 开头。" } },
      };
    }
    try {
      const validProjectRequestId =
        typeof projectRequestId === "number"
        && Number.isSafeInteger(projectRequestId)
        && projectRequestId > 0
        && projectRequestId < Number.MAX_SAFE_INTEGER
          ? projectRequestId
          : undefined;
      const order = method === "POST" && projectSwitchEndpoint(path) !== null
        ? validProjectRequestId ?? projectRequestSequence + 1 : null;
      if (order !== null) projectRequestSequence = Math.max(projectRequestSequence, order);
      const timeoutMs = resolveBridgeRequestTimeoutMs(path, body);
      const response = await fetch(`http://127.0.0.1:${service.port}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${service.getToken()}`,
          ...(order === null ? {} : { [PROJECT_SWITCH_ORDER_HEADER]: String(order) }),
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const responseBody: unknown = await response.json().catch(() => null);
      return { status: response.status, body: responseBody };
    } catch (error: unknown) {
      return {
        status: 0,
        body: {
          ok: false,
          error: { code: "service-unreachable", message: `本地服务不可达：${errorToMessage(error)}` },
        },
      };
    }
  };

  return {
    get port() {
      return service.port;
    },
    getStatus,
    apiRequest,
    close: () => service.close(),
  };
}
