import type {
  LibTvAccount,
  LibTvAccountInfo,
  LibTvAccountListResult,
  LibTvGenerationProgress,
  LibTvGenerationResult,
  LibTvModel,
  LibTvNodeDetail,
  LibTvNodeType,
  LibTvProjectDetailResult,
  LibTvProjectMeta,
  LibTvProjectNodeSummary,
  LibTvToolSpec,
  LibTvUploadResult,
  LibTvWorkspace,
  LibTvWorkspaceListResult
} from "./types.js";

export interface LibTvCreateNodeInput {
  projectUuid: string;
  name: string;
  type: LibTvNodeType | string;
  prompt?: string;
  params?: Record<string, unknown>;
  data?: Record<string, unknown>;
  groupNodeKey?: string;
  left?: string[];
  leftUrls?: Record<string, string>;
  right?: string[];
  x?: number;
  y?: number;
  run?: boolean;
}

export interface LibTvUpdateNodeInput {
  projectUuid: string;
  nodeKey: string;
  name?: string;
  prompt?: string;
  params?: Record<string, unknown>;
  data?: Record<string, unknown>;
  /** 若提供，则以该列表精确同步非分组入边及引用顺序（imageListOrder / mixedListOrder）。 */
  left?: string[];
  leftAdd?: string[];
  leftUrls?: Record<string, string>;
  leftRemove?: string[];
  rightAdd?: string[];
  rightRemove?: string[];
  x?: number;
  y?: number;
  run?: boolean;
}

export interface LibTvCreateGroupInput {
  projectUuid: string;
  name: string;
  parentGroupNodeKey?: string;
  nodeKeys?: string[];
  run?: boolean;
}

export interface LibTvUploadInput {
  projectUuid: string;
  nodeName: string;
  filePath: string;
  kind: "image" | "video" | "audio";
  groupNodeKey?: string;
  x?: number;
  y?: number;
}

export interface LibTvGenerationInput {
  projectUuid: string;
  nodeId: string;
  modelKey: string;
  prompt: string;
  taskType?: string;
  params?: Record<string, unknown>;
  /** 可选确定性请求幂等键；未传时后端生成随机 UUID。 */
  requestId?: string;
}

export interface LibTvBackend {
  getAccountInfo(): Promise<LibTvAccountInfo>;
  listAccounts(): Promise<LibTvAccountListResult>;
  sendLoginPhoneCode(input: { phone: string; captcha?: string }): Promise<unknown>;
  loginByPhoneCode(input: { phone: string; code: string; captcha?: string }): Promise<unknown>;
  activateAccount(accountId: number | string): Promise<LibTvAccountListResult>;
  listProjects(query?: { page?: number; pageSize?: number; orderBy?: string; name?: string; teamId?: number; workspaceId?: number | string }): Promise<LibTvProjectMeta[]>;
  getProjectDetail(projectUuid: string): Promise<LibTvProjectDetailResult>;
  createProject(input: { name: string; description?: string; coverUrl?: string; teamId?: number; folderId?: number; workspaceId?: number | string }): Promise<LibTvProjectMeta>;
  updateProject(projectUuid: string, input: { name?: string; description?: string; coverUrl?: string; folderId?: number }): Promise<LibTvProjectMeta>;
  deleteProject(projectUuid: string, teamId?: number): Promise<void>;
  listWorkspaces(query?: { page?: number; pageSize?: number; orderBy?: string; name?: string; teamId?: number }): Promise<LibTvWorkspaceListResult>;
  getWorkspaceDetail(workspaceId: number | string): Promise<LibTvWorkspace>;
  createWorkspace(input: { name: string; description?: string; coverUrl?: string; teamId?: number }): Promise<LibTvWorkspace>;
  updateWorkspace(workspaceId: number | string, input: { name?: string; description?: string; coverUrl?: string; teamId?: number }): Promise<LibTvWorkspace>;
  listNodes(projectUuid: string, groupNodeKey?: string): Promise<LibTvProjectNodeSummary[]>;
  getNode(projectUuid: string, ref: string): Promise<LibTvNodeDetail | null>;
  createNode(input: LibTvCreateNodeInput): Promise<LibTvNodeDetail>;
  updateNode(input: LibTvUpdateNodeInput): Promise<LibTvNodeDetail>;
  deleteNode(projectUuid: string, nodeKey: string): Promise<void>;
  listGroups(projectUuid: string, parentGroupNodeKey?: string): Promise<LibTvProjectNodeSummary[]>;
  createGroup(input: LibTvCreateGroupInput): Promise<LibTvProjectNodeSummary>;
  uploadAsset(input: LibTvUploadInput): Promise<LibTvUploadResult>;
  createGeneration(input: LibTvGenerationInput): Promise<LibTvGenerationResult>;
  getGenerationProgress(taskIds: string[]): Promise<LibTvGenerationProgress[]>;
  /** 可选：按确定性 requestId 只读查询远端是否已受理（用于发单超时/504 后的防重查）。 */
  lookupGenerationByRequestId?(requestId: string): Promise<LibTvGenerationProgress | null>;
  saveGenerationResult(input: { projectUuid: string; node: LibTvNodeDetail; progress: LibTvGenerationProgress }): Promise<LibTvNodeDetail>;
  listModels(nodeType?: string): Promise<LibTvModel[]>;
  getModelSchema(ref: string): Promise<LibTvToolSpec | null>;
}
