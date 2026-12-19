import { CliUserError } from "../cli-errors.js";
import { libTvAuthHeaders } from "./credentials.js";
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

export interface LibTvApiClientOptions {
  /** Legacy alias for the account API base URL. */
  baseUrl?: string;
  accountBaseUrl?: string;
  canvasBaseUrl?: string;
  passportBaseUrl?: string;
  credentials?: LibTvCredentials;
}

interface RequestOptions {
  method?: string;
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  headers?: Record<string, string>;
  host?: "account" | "canvas" | "passport";
}

function unwrapResponse<T>(data: unknown): T {
  if (typeof data === "object" && data !== null && "code" in data && typeof (data as { code?: unknown }).code === "number") {
    const wrapped = data as { code: number; msg?: string | null; data?: T };
    if (wrapped.code !== 0) {
      throw new CliUserError(`LibTV API error: ${wrapped.msg ?? wrapped.code}`);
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
  private readonly credentials?: LibTvCredentials;

  constructor(options: LibTvApiClientOptions = {}) {
    this.accountBaseUrl = (options.accountBaseUrl ?? options.baseUrl ?? process.env.LIBTV_API_BASE_URL ?? "https://api2.liblib.art").replace(/\/$/, "");
    this.canvasBaseUrl = (options.canvasBaseUrl ?? process.env.LIBTV_CANVAS_API_BASE_URL ?? "https://api.liblib.tv").replace(/\/$/, "");
    this.passportBaseUrl = (options.passportBaseUrl ?? process.env.LIBTV_PASSPORT_API_BASE_URL ?? "https://passport.liblib.art").replace(/\/$/, "");
    this.credentials = options.credentials;
  }

  private baseUrl(host: "account" | "canvas" | "passport" = "canvas"): string {
    if (host === "account") return this.accountBaseUrl;
    if (host === "passport") return this.passportBaseUrl;
    return this.canvasBaseUrl;
  }

  private buildUrl(path: string, query?: Record<string, string | number | undefined>, host: "account" | "canvas" | "passport" = "canvas"): string {
    const url = new URL(path, this.baseUrl(host));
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
    let response: Response;
    try {
      response = await fetch(this.buildUrl(path, options.query, host), {
        method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body)
      });
    } catch (error) {
      throw new CliUserError(`LibTV API 请求失败: ${error instanceof Error ? error.message : String(error)}`);
    }
    const text = await response.text();
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    if (!response.ok) {
      const detail = typeof data === "object" && data !== null && "msg" in data
        ? String((data as { msg?: unknown }).msg ?? "")
        : text;
      throw new CliUserError(`LibTV API ${response.status} ${response.statusText}: ${detail}`);
    }
    return unwrapResponse<T>(data);
  }

  async getAccountInfo(): Promise<LibTvAccountInfo> {
    const result = await this.listAccounts();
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
    if (query.workspaceId !== undefined && Number(query.workspaceId) !== 0) {
      body.folderId = Number(query.workspaceId);
    }
    const result = await this.request<LibTvProjectListResult>(LIBTV_API_PATHS.projectList, { method: "POST", body });
    // A 200 body without the expected list field (e.g. an empty object returned for
    // an invalid token) used to fall through as "no projects"; surface it instead of
    // reporting a silent empty success.
    if (!Array.isArray(result?.projectMetaList)) {
      throw new CliUserError(
        "LibTV API 响应异常：project list 未返回预期的 projectMetaList 列表字段。常见原因是凭据失效或接口返回结构变更：请重新执行 ai-video-workflow libtv login 后重试；若凭据有效仍复现，请携带 --debug 反馈。"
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
    return {
      projectUuid,
      projectMeta: data.projectMeta,
      nodes: (data.nodeList ?? []).map((node) => ({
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
      edges: (data.connectionList ?? []).map((edge) => ({
        id: edge.id,
        source: edge.source,
        target: edge.target,
        sourceHandle: edge.sourceHandle,
        targetHandle: edge.targetHandle
      }))
    };
  }

  createProject(body: { name: string; description?: string; coverUrl?: string; teamId?: number; folderId?: number; workspaceId?: number | string }): Promise<LibTvProjectMeta> {
    const payload = { ...body } as Record<string, unknown>;
    if (body.workspaceId !== undefined) {
      payload.folderId = Number(body.workspaceId);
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
    const data = await this.request<{ folder?: LibTvWorkspace }>(LIBTV_API_PATHS.folderDetail, {
      method: "GET",
      query: { id: Number(workspaceId) }
    });
    if (!data.folder) {
      throw new CliUserError(`LibTV API error: workspace not found: ${workspaceId}`);
    }
    return data.folder;
  }

  createWorkspace(body: { name: string; description?: string; coverUrl?: string; teamId?: number }): Promise<LibTvWorkspace> {
    return this.request<LibTvWorkspace>(LIBTV_API_PATHS.folderCreate, { method: "POST", body });
  }

  updateWorkspace(workspaceId: number | string, body: { name?: string; description?: string; coverUrl?: string; teamId?: number }): Promise<LibTvWorkspace> {
    return this.request<LibTvWorkspace>(LIBTV_API_PATHS.folderUpdate, { method: "POST", body: { id: Number(workspaceId), ...body } });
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

  async getGenerationProgress(body: { taskIds: string[] }): Promise<LibTvGenerationProgress[]> {
    const data = await this.request<{ progresses?: LibTvGenerationProgress[] }>(LIBTV_API_PATHS.generationProgress, { method: "POST", body });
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
