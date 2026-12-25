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

const API_PATH_CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;

export interface LibTvApiErrorOptions {
  code?: string;
  hint?: string;
  httpStatus?: number;
  apiCode?: number;
  networkCode?: string;
  isTimeout?: boolean;
  isNetworkError?: boolean;
  isRedirectRefused?: boolean;
}

export class LibTvApiError extends CliUserError {
  readonly httpStatus?: number;
  readonly apiCode?: number;
  readonly networkCode?: string;
  readonly isTimeout: boolean;
  readonly isNetworkError: boolean;
  readonly isRedirectRefused: boolean;

  constructor(message: string, options: LibTvApiErrorOptions = {}) {
    super(message, options.hint, options.code ?? "libtv-api-error");
    this.name = "LibTvApiError";
    this.httpStatus = options.httpStatus;
    this.apiCode = options.apiCode;
    this.networkCode = options.networkCode;
    this.isTimeout = options.isTimeout === true;
    this.isNetworkError = options.isNetworkError === true;
    this.isRedirectRefused = options.isRedirectRefused === true;
  }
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

function unwrapResponse<T>(data: unknown): T {
  if (typeof data === "object" && data !== null && "code" in data && typeof (data as { code?: unknown }).code === "number") {
    const wrapped = data as { code: number; msg?: string | null; data?: T };
    if (wrapped.code !== 0) {
      throw new LibTvApiError(`LibTV API error: ${wrapped.msg ?? wrapped.code}`, {
        code: `libtv-api-code-${wrapped.code}`,
        apiCode: wrapped.code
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
      }, timeoutMs);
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
            isRedirectRefused: true
          }
        );
      }
      const currentResponse = response;
      const textCall = Promise.resolve().then(() => currentResponse.text());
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
      throw new LibTvApiError(
        `LibTV API 请求失败: ${error instanceof Error ? error.message : String(error)}`,
        {
          code: isTimeout ? "libtv-api-timeout" : "libtv-api-network-error",
          networkCode,
          isTimeout,
          isNetworkError: true
        }
      );
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    }
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    if (!response.ok) {
      const apiCode =
        typeof data === "object" &&
        data !== null &&
        "code" in data &&
        typeof (data as { code?: unknown }).code === "number" &&
        (data as { code: number }).code !== 0
          ? (data as { code: number }).code
          : undefined;
      const detail = typeof data === "object" && data !== null && "msg" in data
        ? String((data as { msg?: unknown }).msg ?? "")
        : text;
      throw new LibTvApiError(`LibTV API ${response.status} ${response.statusText}: ${detail}`, {
        code: `libtv-http-${response.status}`,
        httpStatus: response.status,
        apiCode
      });
    }
    return unwrapResponse<T>(data);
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

  listAccounts(): Promise<LibTvAccountListResult> {
    return this.request<LibTvAccountListResult>(LIBTV_API_PATHS.accountList, { method: "GET", host: "account" });
  }

  activateAccount(body: { accountId: number | string }): Promise<LibTvAccountListResult> {
    return this.request<LibTvAccountListResult>(LIBTV_API_PATHS.accountActivate, { method: "POST", body, host: "account" });
  }

  sendLoginPhoneCode(body: { phone: string; captcha?: string }): Promise<unknown> {
    return this.request(LIBTV_API_PATHS.loginSendCode, { method: "POST", body: { ...body, type: "sms" }, host: "passport" });
  }

  loginByPhoneCode(body: { phone: string; code: string; captcha?: string }): Promise<unknown> {
    return this.request(LIBTV_API_PATHS.loginByPhone, { method: "POST", body: { ...body, type: "sms" }, host: "passport" });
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
    if (!isRecord(data)) {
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

  createProject(body: { name: string; description?: string; coverUrl?: string; teamId?: number; folderId?: number; workspaceId?: number | string }): Promise<LibTvProjectMeta> {
    const { workspaceId, ...rest } = body;
    const payload: Record<string, unknown> = { ...rest };
    if (workspaceId !== undefined) {
      const parsedWorkspaceId = parseNumericWorkspaceId(workspaceId, "workspaceId");
      if (payload.folderId === undefined) {
        payload.folderId = parsedWorkspaceId;
      }
    }
    return this.request<LibTvProjectMeta>(LIBTV_API_PATHS.projectCreate, { method: "POST", body: payload });
  }

  updateProject(projectUuid: string, body: { name?: string; description?: string; coverUrl?: string; folderId?: number }): Promise<LibTvProjectMeta> {
    return this.request<LibTvProjectMeta>(LIBTV_API_PATHS.projectUpdate, { method: "POST", body: { uuid: projectUuid, ...body } });
  }

  deleteProject(projectUuid: string, body: { teamId?: number } = {}): Promise<unknown> {
    return this.request(LIBTV_API_PATHS.projectDelete, { method: "POST", body: { uuid: projectUuid, ...body } });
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
    return this.request<LibTvWorkspaceListResult>(LIBTV_API_PATHS.folderEntries, { method: "POST", body });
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

  createWorkspace(body: { name: string; description?: string; coverUrl?: string; teamId?: number }): Promise<LibTvWorkspace> {
    return this.request<LibTvWorkspace>(LIBTV_API_PATHS.folderCreate, { method: "POST", body });
  }

  updateWorkspace(workspaceId: number | string, body: { name?: string; description?: string; coverUrl?: string; teamId?: number }): Promise<LibTvWorkspace> {
    const parsedId = parseNumericWorkspaceId(workspaceId, "workspaceId");
    return this.request<LibTvWorkspace>(LIBTV_API_PATHS.folderUpdate, { method: "POST", body: { id: parsedId, ...body } });
  }

  batchNodes(body: Record<string, unknown>): Promise<unknown> {
    return this.request(LIBTV_API_PATHS.nodesBatch, { method: "POST", body });
  }

  uploadThirdAssetCheck(body: Record<string, unknown>): Promise<unknown> {
    return this.request(LIBTV_API_PATHS.thirdAssetCheck, { method: "POST", body });
  }

  uploadThirdAssetCreate(body: Record<string, unknown>): Promise<LibTvUploadResult> {
    return this.request<LibTvUploadResult>(LIBTV_API_PATHS.thirdAssetCreate, { method: "POST", body });
  }

  createGeneration(body: Record<string, unknown>): Promise<LibTvGenerationResult> {
    return this.request<LibTvGenerationResult>(LIBTV_API_PATHS.generationCreate, { method: "POST", body });
  }

  async getGenerationProgress(body: { taskIds: string[]; requestId?: string }): Promise<LibTvGenerationProgress[]> {
    const data = await this.request<{ progresses?: LibTvGenerationProgress[] }>(LIBTV_API_PATHS.generationProgress, { method: "POST", body });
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
