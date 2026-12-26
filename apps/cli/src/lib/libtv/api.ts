import { CliUserError } from "../cli-errors.js";
import { libTvAuthHeaders } from "./credentials.js";
import {
  isInsecureLocalHttpEnvEnabled,
  validateLibTvBaseUrl,
  type ValidatedLibTvBaseUrl
} from "./host-safety.js";
import type {
  LibTvAccountInfo,
  LibTvAccountListResult,
  LibTvGenerationProgress,
  LibTvGenerationResult,
  LibTvModelListResult,
  LibTvProjectDetailResult,
  LibTvProjectListResult,
  LibTvProjectMeta,
  LibTvUploadResult,
  LibTvWorkspace,
  LibTvWorkspaceListResult,
  LibTvCredentials
} from "./types.js";

export const LIBTV_API_PATHS = {
  accountList: "/api/www/account/list",
  accountActivate: "/api/www/account/activate",
  loginSendCode: "/api/www/login/sendLoginPhoneCode",
  loginByPhone: "/api/www/login/loginByPhoneCode",
  projectList: "/api/canvas/project/list",
  projectCreate: "/api/canvas/project/create",
  projectUpdate: "/api/canvas/project/update",
  projectDelete: "/api/canvas/project/delete",
  projectDetail: "/api/canvas/project/detail",
  folderCreate: "/api/canvas/folder/create",
  folderUpdate: "/api/canvas/folder/update",
  folderDetail: "/api/canvas/folder/detail",
  folderEntries: "/api/canvas/folder/entries",
  nodesBatch: "/api/canvas/nodes/batch",
  thirdAssetCheck: "/api/third_asset/check",
  thirdAssetCreate: "/api/third_asset/create",
  generationCreate: "/api/task/generation/create",
  generationProgress: "/api/task/generation/progress",
  toolSpecList: "/api/tool_spec/list"
} as const;

export const DEFAULT_LIBTV_API_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_API_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_IDEMPOTENT_ATTEMPTS = 3;
const MAX_RETRY_AFTER_MS = 5_000;
const MIN_RETRY_HEADROOM_MS = 25;

const API_PATH_CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
const DEFINITE_PRECONNECT_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "SELF_SIGNED_CERT_IN_CHAIN"
]);
const TRANSIENT_HTTP_STATUSES = new Set([429, 502, 503, 504]);
const TRANSIENT_NETWORK_CODES = new Set([
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "ECONNRESET",
  "EPIPE",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
  "UND_ERR_ABORTED"
]);

function isDefinitePreconnectCode(code: string | undefined): boolean {
  if (!code) return false;
  return DEFINITE_PRECONNECT_CODES.has(code) || code.startsWith("CERT_") || code.startsWith("ERR_TLS_");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function sanitizeApiErrorDetail(
  raw: string,
  secrets: readonly string[] = [],
  maxChars = 300
): string {
  let text = raw.replace(/[\u0000-\u001f\u007f]+/gu, " ").trim();
  for (const secret of secrets) {
    const trimmed = secret.trim();
    if (trimmed.length >= 4) {
      text = text.split(trimmed).join("[REDACTED]");
    }
  }
  text = text
    .replace(/\b(Bearer)\s+\S+/giu, "$1 [REDACTED]")
    .replace(
      /("(?:token|usertoken|access_token|refresh_token|api[_-]?key|secret|password|authorization|cookie|x-account-id)"\s*:\s*)"[^"]*"/giu,
      '$1"[REDACTED]"'
    )
    .replace(
      /\b((?:token|usertoken|access_token|refresh_token|api[_-]?key|secret|password|authorization|cookie|x-account-id)\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;}"']+)/giu,
      "$1[REDACTED]"
    );
  if (text.length > maxChars) {
    return `${text.slice(0, maxChars)}…`;
  }
  return text;
}

function parseRetryAfterMs(rawHeader: string | null | undefined): number | undefined {
  if (!rawHeader) return undefined;
  const trimmed = rawHeader.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/u.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isFinite(timestamp)) {
    return Math.max(0, timestamp - Date.now());
  }
  return undefined;
}

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
  const rawLen = response.headers?.get?.("content-length");
  if (typeof rawLen === "string" && /^\d+$/u.test(rawLen.trim())) {
    const declared = Number(rawLen.trim());
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel?.().catch(() => undefined);
      throw new LibTvApiError(
        `LibTV API 响应体过大（声明 ${declared} 字节，上限 ${maxBytes} 字节），已中止读取。`,
        {
          code: "libtv-response-too-large",
          httpStatus: response.status,
          retryable: false
        }
      );
    }
  }
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new LibTvApiError(
            `LibTV API 响应体超过大小上限（>${maxBytes} 字节），已中止读取。`,
            {
              code: "libtv-response-too-large",
              httpStatus: response.status,
              retryable: false
            }
          );
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total).toString("utf8");
  }
  const text = await response.text();
  const actualBytes = Buffer.byteLength(text, "utf8");
  if (actualBytes > maxBytes) {
    throw new LibTvApiError(
      `LibTV API 响应体超过大小上限（${actualBytes} > ${maxBytes} 字节），已中止读取。`,
      {
        code: "libtv-response-too-large",
        httpStatus: response.status,
        retryable: false
      }
    );
  }
  return text;
}

export interface LibTvApiErrorOptions {
  code?: string;
  hint?: string;
  httpStatus?: number;
  apiCode?: number;
  networkCode?: string;
  isTimeout?: boolean;
  isNetworkError?: boolean;
  isRedirectRefused?: boolean;
  retryable?: boolean;
}

export class LibTvApiError extends CliUserError {
  readonly httpStatus?: number;
  readonly apiCode?: number;
  readonly networkCode?: string;
  readonly isTimeout: boolean;
  readonly isNetworkError: boolean;
  readonly isRedirectRefused: boolean;
  readonly retryable: boolean;

  constructor(message: string, options: LibTvApiErrorOptions = {}) {
    super(message, options.hint, options.code ?? "libtv-api-error");
    this.name = "LibTvApiError";
    this.httpStatus = options.httpStatus;
    this.apiCode = options.apiCode;
    this.networkCode = options.networkCode;
    this.isTimeout = options.isTimeout === true;
    this.isNetworkError = options.isNetworkError === true;
    this.isRedirectRefused = options.isRedirectRefused === true;
    this.retryable =
      options.retryable !== undefined
        ? options.retryable
        : !this.isRedirectRefused &&
          this.apiCode === undefined &&
          (this.isTimeout ||
            (this.httpStatus !== undefined && TRANSIENT_HTTP_STATUSES.has(this.httpStatus)) ||
            (this.isNetworkError && !isDefinitePreconnectCode(this.networkCode)));
  }
}

export function isTransientPollError(error: unknown): boolean {
  if (error instanceof LibTvApiError) {
    return error.retryable;
  }
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return true;
  }
  const code = extractNetworkErrorCode(error);
  return code !== undefined && TRANSIENT_NETWORK_CODES.has(code);
}

export function extractNetworkErrorCode(error: unknown, depth = 0): string | undefined {
  if (depth > 6 || error === null || typeof error !== "object") return undefined;
  const candidate = error as { code?: unknown; cause?: unknown; errors?: unknown };
  if (typeof candidate.code === "string" && candidate.code.trim().length > 0) {
    return candidate.code.trim();
  }
  if (Array.isArray(candidate.errors)) {
    for (const inner of candidate.errors) {
      const code = extractNetworkErrorCode(inner, depth + 1);
      if (code !== undefined) return code;
    }
  }
  if (candidate.cause !== undefined) {
    return extractNetworkErrorCode(candidate.cause, depth + 1);
  }
  return undefined;
}

export interface LibTvApiClientOptions {
  /** Legacy alias for the account API base URL. */
  baseUrl?: string;
  accountBaseUrl?: string;
  canvasBaseUrl?: string;
  passportBaseUrl?: string;
  credentials?: LibTvCredentials;
  timeoutMs?: number;
  /** 单次 JSON 响应最大字节数（默认 10MB）。 */
  maxResponseBytes?: number;
  /** 仅限本地调试/测试：显式允许访问回环地址（127.0.0.1 / localhost / [::1]）明文 http://。 */
  allowInsecureLocalHttp?: boolean;
  /** 可选自定义 fetch（测试注入用，默认使用全局 fetch）。 */
  fetchImpl?: typeof fetch;
}

interface RequestOptions {
  method?: string;
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  headers?: Record<string, string>;
  host?: "account" | "canvas" | "passport";
  timeoutMs?: number;
  /** 是否允许对 429/502/503/504 及中途中断做有界退避重试（默认仅 GET 允许；createGeneration 等写入接口严禁重试）。 */
  idempotent?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseNumericWorkspaceId(workspaceId: number | string, fieldName = "workspaceId"): number {
  if (typeof workspaceId === "string" && workspaceId.trim() === "") {
    throw new CliUserError(`无效的 ${fieldName}: 不能为空`);
  }
  const parsed = Number(workspaceId);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
    throw new CliUserError(`无效的 ${fieldName}: ${String(workspaceId)}，必须是有效整数`);
  }
  return parsed;
}

function unwrapResponse<T>(data: unknown, secrets: readonly string[] = []): T {
  if (typeof data === "object" && data !== null && "code" in data && typeof (data as { code?: unknown }).code === "number") {
    const wrapped = data as { code: number; msg?: string | null; data?: T };
    if (wrapped.code !== 0) {
      const detail = sanitizeApiErrorDetail(String(wrapped.msg ?? wrapped.code), secrets);
      throw new LibTvApiError(`LibTV API error: ${detail}`, {
        code: `libtv-api-code-${wrapped.code}`,
        apiCode: wrapped.code,
        retryable: false
      });
    }
    return "data" in data ? (wrapped.data as T) : (data as T);
  }
  return data as T;
}

function mapNodeType(type: number | string): string {
  if (typeof type === "string") return type;
  const map: Record<number, string> = {
    1: "text",
    2: "image",
    3: "video",
    4: "audio",
    5: "group",
    6: "script",
    7: "video-clip"
  };
  return map[type] ?? String(type);
}

function parseNodeData(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  try {
    const parsed = JSON.parse(value);
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export class LibTvApiClient {
  readonly accountBaseUrl: string;
  readonly canvasBaseUrl: string;
  readonly passportBaseUrl: string;
  private readonly accountBase: ValidatedLibTvBaseUrl;
  private readonly canvasBase: ValidatedLibTvBaseUrl;
  private readonly passportBase: ValidatedLibTvBaseUrl;
  private readonly credentials?: LibTvCredentials;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly fetchImpl?: typeof fetch;

  constructor(options: LibTvApiClientOptions = {}) {
    const allowInsecureLocalHttp = options.allowInsecureLocalHttp ?? isInsecureLocalHttpEnvEnabled();
    const rawAccount = options.accountBaseUrl ?? options.baseUrl ?? process.env.LIBTV_API_BASE_URL ?? "https://api2.liblib.art";
    const rawCanvas = options.canvasBaseUrl ?? process.env.LIBTV_CANVAS_API_BASE_URL ?? "https://api.liblib.tv";
    const rawPassport = options.passportBaseUrl ?? process.env.LIBTV_PASSPORT_API_BASE_URL ?? "https://passport.liblib.art";
    this.accountBase = validateLibTvBaseUrl(rawAccount, { allowInsecureLocalHttp, label: "LibTV account API 地址" });
    this.canvasBase = validateLibTvBaseUrl(rawCanvas, { allowInsecureLocalHttp, label: "LibTV canvas API 地址" });
    this.passportBase = validateLibTvBaseUrl(rawPassport, { allowInsecureLocalHttp, label: "LibTV passport API 地址" });
    this.accountBaseUrl = this.accountBase.normalized;
    this.canvasBaseUrl = this.canvasBase.normalized;
    this.passportBaseUrl = this.passportBase.normalized;
    this.credentials = options.credentials;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_LIBTV_API_TIMEOUT_MS;
    const maxBytes = options.maxResponseBytes ?? DEFAULT_MAX_API_RESPONSE_BYTES;
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
      throw new CliUserError(`无效的响应体大小上限 maxResponseBytes: ${String(options.maxResponseBytes)}，必须为正数`);
    }
    this.maxResponseBytes = Math.floor(maxBytes);
    this.fetchImpl = options.fetchImpl;
  }

  private baseSpec(host: "account" | "canvas" | "passport" = "canvas"): ValidatedLibTvBaseUrl {
    if (host === "account") return this.accountBase;
    if (host === "passport") return this.passportBase;
    return this.canvasBase;
  }

  private buildUrl(apiPath: string, query?: Record<string, string | number | undefined>, host: "account" | "canvas" | "passport" = "canvas"): string {
    if (
      typeof apiPath !== "string" ||
      apiPath.trim().length === 0 ||
      API_PATH_CONTROL_CHAR_PATTERN.test(apiPath) ||
      apiPath.startsWith("//") ||
      apiPath.includes("://")
    ) {
      throw new LibTvApiError(`无效的 LibTV API 请求路径：${String(apiPath)}`, {
        code: "invalid-libtv-request-path"
      });
    }
    const base = this.baseSpec(host);
    const relativePath = apiPath.replace(/^\/+/u, "");
    const url = new URL(relativePath, base.baseWithTrailingSlash);
    const basePathWithoutTrailing = base.basePathPrefix === "/" ? "/" : base.basePathPrefix.slice(0, -1);
    const prefixAllowed =
      base.basePathPrefix === "/" ||
      url.pathname === basePathWithoutTrailing ||
      url.pathname.startsWith(base.basePathPrefix);
    if (url.origin !== base.url.origin || !prefixAllowed) {
      throw new LibTvApiError(`LibTV API 请求路径越出基址前缀，已拒绝：${apiPath}`, {
        code: "invalid-libtv-request-path"
      });
    }
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== "") {
          url.searchParams.set(key, String(value));
        }
      }
    }
    return url.toString();
  }

  private async request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const method = options.method ?? (options.body === undefined ? "GET" : "POST");
    const host = options.host ?? "canvas";
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...(this.credentials ? libTvAuthHeaders(this.credentials) : {}),
      ...(options.headers ?? {})
    };
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new CliUserError(`无效的请求超时时间 timeoutMs: ${String(timeoutMs)}，必须为正数`);
    }
    const requestUrl = this.buildUrl(path, options.query, host);
    const fetchFn = this.fetchImpl ?? globalThis.fetch;
    const isIdempotent = options.idempotent ?? (method === "GET");
    const maxAttempts = isIdempotent ? MAX_IDEMPOTENT_ATTEMPTS : 1;
    const overallDeadline = Date.now() + timeoutMs;
    const secrets = this.credentials?.usertoken ? [this.credentials.usertoken] : [];

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const remainingMs = overallDeadline - Date.now();
      if (remainingMs <= 0) {
        throw new LibTvApiError(`LibTV API 请求失败: 请求超时 (${timeoutMs}ms)`, {
          code: "libtv-api-timeout",
          isTimeout: true,
          isNetworkError: true,
          retryable: true
        });
      }

      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          const err = new Error(`请求超时 (${timeoutMs}ms)`);
          err.name = "TimeoutError";
          controller.abort(err);
          reject(err);
        }, remainingMs);
      });

      let response: Response;
      let text: string;
      try {
        const fetchCall = Promise.resolve().then(() =>
          fetchFn(requestUrl, {
            method,
            headers,
            body: options.body === undefined ? undefined : JSON.stringify(options.body),
            signal: controller.signal,
            redirect: "manual"
          })
        );
        fetchCall.catch(() => undefined);
        response = await Promise.race([fetchCall, timeoutPromise]);
        if ((response.status >= 300 && response.status < 400) || response.type === "opaqueredirect") {
          await response.body?.cancel?.().catch(() => undefined);
          const shown = response.status > 0 ? `HTTP ${response.status}` : "HTTP 3xx";
          throw new LibTvApiError(
            `LibTV API 返回了 ${shown} 重定向，已拒绝自动跳转以防凭据泄露。`,
            {
              code: "libtv-redirect-refused",
              httpStatus: response.status > 0 ? response.status : 302,
              isRedirectRefused: true,
              retryable: false
            }
          );
        }
        const currentResponse = response;
        const textCall = Promise.resolve().then(() =>
          readBoundedResponseText(currentResponse, this.maxResponseBytes)
        );
        textCall.catch(() => undefined);
        text = await Promise.race([textCall, timeoutPromise]);
      } catch (error) {
        if (error instanceof LibTvApiError) {
          throw error;
        }
        const networkCode = extractNetworkErrorCode(error);
        const isTimeout =
          timedOut ||
          (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) ||
          networkCode === "ETIMEDOUT" ||
          networkCode === "UND_ERR_CONNECT_TIMEOUT" ||
          networkCode === "UND_ERR_HEADERS_TIMEOUT" ||
          networkCode === "UND_ERR_BODY_TIMEOUT";
        const rawErrMsg = error instanceof Error ? error.message : String(error);
        const retryable = !isDefinitePreconnectCode(networkCode);
        const apiError = new LibTvApiError(
          `LibTV API 请求失败: ${sanitizeApiErrorDetail(rawErrMsg, secrets)}`,
          {
            code: isTimeout ? "libtv-api-timeout" : "libtv-api-network-error",
            networkCode,
            isTimeout,
            isNetworkError: true,
            retryable
          }
        );
        if (isIdempotent && retryable && !isTimeout && attempt + 1 < maxAttempts) {
          const delayMs = Math.min(150 * (2 ** attempt), 2000);
          if (overallDeadline - Date.now() - delayMs > MIN_RETRY_HEADROOM_MS) {
            await sleep(delayMs);
            continue;
          }
        }
        throw apiError;
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
      }

      let data: unknown = null;
      let parseFailed = false;
      if (text.trim().length > 0) {
        try {
          data = JSON.parse(text);
        } catch {
          parseFailed = true;
        }
      }

      if (!response.ok) {
        const apiCode =
          !parseFailed &&
          typeof data === "object" &&
          data !== null &&
          "code" in data &&
          typeof (data as { code?: unknown }).code === "number" &&
          (data as { code: number }).code !== 0
            ? (data as { code: number }).code
            : undefined;
        const rawDetail =
          !parseFailed && typeof data === "object" && data !== null && "msg" in data
            ? String((data as { msg?: unknown }).msg ?? "")
            : text;
        const detail = sanitizeApiErrorDetail(rawDetail, secrets);
        const isTransientStatus = apiCode === undefined && TRANSIENT_HTTP_STATUSES.has(response.status);
        const httpError = new LibTvApiError(
          `LibTV API ${response.status} ${response.statusText}${detail ? `: ${detail}` : ""}`,
          {
            code: `libtv-http-${response.status}`,
            httpStatus: response.status,
            apiCode,
            retryable: isTransientStatus
          }
        );
        if (isIdempotent && isTransientStatus && attempt + 1 < maxAttempts) {
          const retryAfterMs = parseRetryAfterMs(response.headers?.get?.("retry-after"));
          const delayMs =
            retryAfterMs !== undefined
              ? Math.min(retryAfterMs, MAX_RETRY_AFTER_MS)
              : Math.min(150 * (2 ** attempt), 2000);
          if (overallDeadline - Date.now() - delayMs > MIN_RETRY_HEADROOM_MS) {
            if (delayMs > 0) {
              await sleep(delayMs);
            }
            continue;
          }
        }
        throw httpError;
      }

      if (parseFailed) {
        const snippet = sanitizeApiErrorDetail(text, secrets, 160);
        throw new LibTvApiError(
          `LibTV API 返回了非 JSON 响应（HTTP ${response.status}）：${snippet || "<empty>"}`,
          {
            code: "libtv-invalid-json",
            httpStatus: response.status,
            retryable: false
          }
        );
      }

      return unwrapResponse<T>(data, secrets);
    }

    throw new LibTvApiError("LibTV API 请求重试次数已耗尽", {
      code: "libtv-api-retry-exhausted",
      retryable: false
    });
  }

  async getAccountInfo(): Promise<LibTvAccountInfo> {
    const result = await this.listAccounts();
    if (!isRecord(result) || !Array.isArray(result.accounts)) {
      throw new CliUserError("LibTV API 响应异常：account list 未返回预期的 accounts 列表字段。");
    }
    const active = result.accounts.find((account) => account.isActive) ?? result.accounts[0];
    let userId = active?.accountId ?? 0;
    try {
      const projects = await this.listProjects();
      const ownerId = projects.projectMetaList?.[0]?.ownerId;
      if (ownerId) userId = ownerId;
    } catch {
      // ignore project list failures; accountId is a safe fallback.
    }
    return {
      user: {
        uuid: active?.ownerUuid ?? "",
        id: userId,
        nickname: active?.accountName ?? ""
      },
      activeAccount: active ?? {
        accountId: 0,
        accountName: ""
      },
      teamId: active?.teamId ?? null,
      accountsCount: result.accounts.length
    };
  }

  async listAccounts(): Promise<LibTvAccountListResult> {
    const result = await this.request<LibTvAccountListResult>(LIBTV_API_PATHS.accountList, { method: "GET", host: "account" });
    if (!isRecord(result) || !Array.isArray(result.accounts)) {
      throw new LibTvApiError("LibTV API 响应异常：account list 未返回预期的 accounts 列表字段。", {
        code: "libtv-invalid-response-shape",
        retryable: false
      });
    }
    return result;
  }

  async activateAccount(body: { accountId: number | string }): Promise<LibTvAccountListResult> {
    const result = await this.request<LibTvAccountListResult>(LIBTV_API_PATHS.accountActivate, { method: "POST", body, host: "account" });
    if (!isRecord(result) || (result.accounts !== undefined && !Array.isArray(result.accounts))) {
      throw new LibTvApiError("LibTV API 响应异常：account activate 未返回有效对象。", {
        code: "libtv-invalid-response-shape",
        retryable: false
      });
    }
    return result;
  }

  async sendLoginPhoneCode(body: { phone: string; captcha?: string }): Promise<unknown> {
    const result = await this.request(LIBTV_API_PATHS.loginSendCode, { method: "POST", body: { ...body, type: "sms" }, host: "passport" });
    if (result !== null && result !== undefined && !isRecord(result)) {
      throw new LibTvApiError("LibTV API 响应异常：sendLoginPhoneCode 未返回有效对象。", {
        code: "libtv-invalid-response-shape",
        retryable: false
      });
    }
    return result;
  }

  async loginByPhoneCode(body: { phone: string; code: string; captcha?: string }): Promise<unknown> {
    const result = await this.request(LIBTV_API_PATHS.loginByPhone, { method: "POST", body: { ...body, type: "sms" }, host: "passport" });
    if (!isRecord(result)) {
      throw new LibTvApiError("LibTV API 响应异常：loginByPhoneCode 未返回有效对象。", {
        code: "libtv-invalid-response-shape",
        retryable: false
      });
    }
    return result;
  }

  async listProjects(query: { page?: number; pageSize?: number; orderBy?: string; name?: string; teamId?: number; workspaceId?: number | string } = {}): Promise<LibTvProjectListResult> {
    const body: Record<string, unknown> = {
      page: query.page ?? 1,
      pageSize: query.pageSize ?? 20,
      orderBy: query.orderBy ?? "updated_at_desc",
      name: query.name ?? ""
    };
    if (query.teamId !== undefined && query.teamId !== 0) {
      body.teamId = query.teamId;
    }
    if (query.workspaceId !== undefined) {
      const parsedWorkspaceId = parseNumericWorkspaceId(query.workspaceId, "workspaceId");
      if (parsedWorkspaceId !== 0) {
        body.folderId = parsedWorkspaceId;
      }
    }
    const result = await this.request<LibTvProjectListResult>(LIBTV_API_PATHS.projectList, { method: "POST", body });
    // A 200 body without the expected list field (e.g. an empty object returned for
    // an invalid token) used to fall through as "no projects"; surface it instead of
    // reporting a silent empty success.
    if (!Array.isArray(result?.projectMetaList)) {
      throw new CliUserError(
        "LibTV API 响应异常：project list 未返回预期的 projectMetaList 列表字段。常见原因是凭据失效或接口返回结构变更：请重新执行 cranefilm libtv login 后重试；若凭据有效仍复现，请携带 --debug 反馈。"
      );
    }
    return result;
  }

  async getProjectDetail(projectUuid: string): Promise<LibTvProjectDetailResult> {
    const data = await this.request<{
      projectMeta?: LibTvProjectMeta;
      nodeList?: Array<{
        nodeKey: string;
        name: string;
        type: number | string;
        position?: { positionX?: string | number; positionY?: string | number };
        measured?: { width?: string | number; height?: string | number };
      }>;
      connectionList?: Array<{ id: string; source: string; target: string; sourceHandle?: string; targetHandle?: string }>;
      nodeData?: string;
    }>(LIBTV_API_PATHS.projectDetail, { method: "GET", query: { uuid: projectUuid } });
    if (
      !isRecord(data) ||
      (data.nodeList !== undefined && !Array.isArray(data.nodeList)) ||
      (data.connectionList !== undefined && !Array.isArray(data.connectionList))
    ) {
      throw new CliUserError(`LibTV API 响应异常：project detail (${projectUuid}) 未返回有效对象。`);
    }
    const nodeList = Array.isArray(data.nodeList) ? data.nodeList : [];
    const connectionList = Array.isArray(data.connectionList) ? data.connectionList : [];
    return {
      projectUuid,
      projectMeta: data.projectMeta,
      nodes: nodeList.map((node) => ({
        id: node.nodeKey,
        name: node.name,
        type: mapNodeType(node.type),
        position: node.position
          ? { x: Number(node.position.positionX ?? 0), y: Number(node.position.positionY ?? 0) }
          : undefined,
        width: node.measured?.width !== undefined ? Number(node.measured.width) : undefined,
        height: node.measured?.height !== undefined ? Number(node.measured.height) : undefined,
        data: parseNodeData((node as { data?: unknown }).data)
      })),
      edges: connectionList.map((edge) => ({
        id: edge.id,
        source: edge.source,
        target: edge.target,
        sourceHandle: edge.sourceHandle,
        targetHandle: edge.targetHandle
      }))
    };
  }

  async createProject(body: { name: string; description?: string; coverUrl?: string; teamId?: number; folderId?: number; workspaceId?: number | string }): Promise<LibTvProjectMeta> {
    const { workspaceId, ...rest } = body;
    const payload: Record<string, unknown> = { ...rest };
    if (workspaceId !== undefined) {
      const parsedWorkspaceId = parseNumericWorkspaceId(workspaceId, "workspaceId");
      if (payload.folderId === undefined) {
        payload.folderId = parsedWorkspaceId;
      }
    }
    const result = await this.request<LibTvProjectMeta>(LIBTV_API_PATHS.projectCreate, { method: "POST", body: payload });
    if (!isRecord(result) || typeof result.uuid !== "string" || result.uuid.trim().length === 0) {
      throw new LibTvApiError("LibTV API 响应异常：project create 未返回有效项目对象（缺少 uuid）。", {
        code: "libtv-invalid-response-shape",
        retryable: false
      });
    }
    return result;
  }

  async updateProject(projectUuid: string, body: { name?: string; description?: string; coverUrl?: string; folderId?: number }): Promise<LibTvProjectMeta> {
    const result = await this.request<LibTvProjectMeta>(LIBTV_API_PATHS.projectUpdate, { method: "POST", body: { uuid: projectUuid, ...body } });
    if (!isRecord(result)) {
      throw new LibTvApiError("LibTV API 响应异常：project update 未返回有效对象。", {
        code: "libtv-invalid-response-shape",
        retryable: false
      });
    }
    return result;
  }

  async deleteProject(projectUuid: string, body: { teamId?: number } = {}): Promise<unknown> {
    const result = await this.request(LIBTV_API_PATHS.projectDelete, { method: "POST", body: { uuid: projectUuid, ...body } });
    if (result !== null && result !== undefined && typeof result !== "boolean" && !isRecord(result)) {
      throw new LibTvApiError("LibTV API 响应异常：project delete 返回了无效结构。", {
        code: "libtv-invalid-response-shape",
        retryable: false
      });
    }
    return result;
  }

  async listWorkspaces(query: { page?: number; pageSize?: number; orderBy?: string; name?: string; teamId?: number } = {}): Promise<LibTvWorkspaceListResult> {
    const body: Record<string, unknown> = {
      id: 0,
      page: query.page ?? 1,
      pageSize: query.pageSize ?? 20,
      orderBy: query.orderBy ?? "updated_at_desc",
      name: query.name ?? ""
    };
    if (query.teamId !== undefined && query.teamId !== 0) {
      body.teamId = query.teamId;
    }
    const result = await this.request<LibTvWorkspaceListResult>(LIBTV_API_PATHS.folderEntries, { method: "POST", body });
    if (!isRecord(result) || (result.folders !== undefined && !Array.isArray(result.folders))) {
      throw new LibTvApiError("LibTV API 响应异常：folder entries 未返回有效对象。", {
        code: "libtv-invalid-response-shape",
        retryable: false
      });
    }
    return result;
  }

  async getWorkspaceDetail(workspaceId: number | string): Promise<LibTvWorkspace> {
    const parsedId = parseNumericWorkspaceId(workspaceId, "workspaceId");
    const data = await this.request<{ folder?: LibTvWorkspace }>(LIBTV_API_PATHS.folderDetail, {
      method: "GET",
      query: { id: parsedId }
    });
    if (!isRecord(data) || !data.folder) {
      throw new CliUserError(`LibTV API error: workspace not found: ${workspaceId}`);
    }
    return data.folder;
  }

  async createWorkspace(body: { name: string; description?: string; coverUrl?: string; teamId?: number }): Promise<LibTvWorkspace> {
    const result = await this.request<LibTvWorkspace>(LIBTV_API_PATHS.folderCreate, { method: "POST", body });
    if (!isRecord(result)) {
      throw new LibTvApiError("LibTV API 响应异常：folder create 未返回有效对象。", {
        code: "libtv-invalid-response-shape",
        retryable: false
      });
    }
    return result;
  }

  async updateWorkspace(workspaceId: number | string, body: { name?: string; description?: string; coverUrl?: string; teamId?: number }): Promise<LibTvWorkspace> {
    const parsedId = parseNumericWorkspaceId(workspaceId, "workspaceId");
    const result = await this.request<LibTvWorkspace>(LIBTV_API_PATHS.folderUpdate, { method: "POST", body: { id: parsedId, ...body } });
    if (!isRecord(result)) {
      throw new LibTvApiError("LibTV API 响应异常：folder update 未返回有效对象。", {
        code: "libtv-invalid-response-shape",
        retryable: false
      });
    }
    return result;
  }

  async batchNodes(body: Record<string, unknown>): Promise<unknown> {
    const result = await this.request(LIBTV_API_PATHS.nodesBatch, { method: "POST", body });
    if (result !== null && result !== undefined && !isRecord(result)) {
      throw new LibTvApiError("LibTV API 响应异常：nodes batch 返回了无效结构。", {
        code: "libtv-invalid-response-shape",
        retryable: false
      });
    }
    return result;
  }

  async uploadThirdAssetCheck(body: Record<string, unknown>): Promise<unknown> {
    const result = await this.request(LIBTV_API_PATHS.thirdAssetCheck, { method: "POST", body });
    if (result !== null && result !== undefined && !isRecord(result)) {
      throw new LibTvApiError("LibTV API 响应异常：third_asset check 返回了无效结构。", {
        code: "libtv-invalid-response-shape",
        retryable: false
      });
    }
    return result;
  }

  async uploadThirdAssetCreate(body: Record<string, unknown>): Promise<LibTvUploadResult> {
    const result = await this.request<LibTvUploadResult>(LIBTV_API_PATHS.thirdAssetCreate, { method: "POST", body });
    if (!isRecord(result)) {
      throw new LibTvApiError("LibTV API 响应异常：third_asset create 未返回有效对象。", {
        code: "libtv-invalid-response-shape",
        retryable: false
      });
    }
    return result;
  }

  async createGeneration(body: Record<string, unknown>): Promise<LibTvGenerationResult> {
    // 写入/计费接口：显式禁止任何自动重试。
    const result = await this.request<LibTvGenerationResult>(LIBTV_API_PATHS.generationCreate, {
      method: "POST",
      body,
      idempotent: false
    });
    if (!isRecord(result)) {
      throw new LibTvApiError("LibTV API 响应异常：generation create 未返回有效对象。", {
        code: "libtv-invalid-response-shape",
        retryable: false
      });
    }
    return result;
  }

  async getGenerationProgress(body: { taskIds: string[]; requestId?: string }): Promise<LibTvGenerationProgress[]> {
    // 只读进度查询：显式允许瞬时 429/5xx 有界退避重试。
    const data = await this.request<{ progresses?: LibTvGenerationProgress[] }>(LIBTV_API_PATHS.generationProgress, {
      method: "POST",
      body,
      idempotent: true
    });
    if (!isRecord(data) || (data.progresses !== undefined && !Array.isArray(data.progresses))) {
      throw new CliUserError("LibTV API 响应异常：generation progress 未返回有效对象。");
    }
    return data.progresses ?? [];
  }

  async listToolSpecs(query: { nodeType?: string; name?: string } = {}): Promise<LibTvModelListResult> {
    const data = await this.request<{
      tools?: Array<{
        type?: string;
        toolKey?: string;
        metadata?: string;
        displayName?: string;
      }>;
    }>(LIBTV_API_PATHS.toolSpecList, { method: "GET", query: { nodeType: query.nodeType ?? "", name: query.name ?? "" } });
    if (!isRecord(data) || (data.tools !== undefined && !Array.isArray(data.tools))) {
      throw new CliUserError("LibTV API 响应异常：tool specs 未返回有效对象。");
    }
    const matches = (data.tools ?? []).map((tool) => {
      let meta: Record<string, unknown> = {};
      if (tool.metadata) {
        try {
          const parsed = JSON.parse(tool.metadata);
          if (typeof parsed === "object" && parsed !== null) meta = parsed as Record<string, unknown>;
        } catch {
          // ignore malformed metadata
        }
      }
      return {
        modelKey: typeof meta.modelKey === "string" ? meta.modelKey : (tool.toolKey ?? ""),
        modelName: typeof meta.modelName === "string" ? meta.modelName : (tool.displayName ?? tool.toolKey ?? ""),
        ...meta
      };
    });
    return { nodeType: query.nodeType, query: query.name ?? "", matches };
  }
}
