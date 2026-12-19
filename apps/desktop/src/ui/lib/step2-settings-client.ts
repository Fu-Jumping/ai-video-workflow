import type {
  Step2EntityMediaCandidate,
  Step2EntityMediaSummary,
  Step2LinkedShotSummary,
  Step2PropInventoryRow,
  Step2SettingsWorkspaceView,
  Step2WorkspaceEntity,
  Step2WorkspaceVariant,
} from "../../service/project/setting-entities-service.js";
import type { SettingRenamePreview, SettingRenameReceipt } from "../../service/project/setting-rename.js";
import type { SettingMediaChainView } from "../../service/project/setting-media.js";
import { ApiError } from "./api-client.js";
import { getDesktopBridge } from "./desktop.js";
import type { EndpointBody } from "./types.js";

export type {
  Step2EntityMediaCandidate,
  Step2EntityMediaSummary,
  Step2LinkedShotSummary,
  Step2PropInventoryRow,
  Step2SettingsWorkspaceView,
  Step2WorkspaceEntity,
  Step2WorkspaceVariant,
};

export interface SettingConflictDetails {
  entityId: string;
  relPath: string;
  expectedSectionSha256: string | null;
  currentSectionSha256: string;
  expectedFileSha256: string | null;
  currentFileSha256: string;
  diskSectionText: string;
  diskFields: Array<{ label: string; value: string; line: number }>;
  proposedSectionText: string;
}

export class Step2ApiError extends ApiError {
  constructor(
    code: string,
    message: string,
    status: number,
    readonly details?: Record<string, unknown>,
  ) {
    super(code, message, status);
    this.name = "Step2ApiError";
  }
}

function parseStructuredError(
  body: unknown,
): { code: string; message: string; details?: Record<string, unknown> } | null {
  if (typeof body !== "object" || body === null) return null;
  const record = body as {
    ok?: unknown;
    error?: { code?: unknown; message?: unknown; details?: unknown };
  };
  if (record.ok !== false || typeof record.error !== "object" || record.error === null) {
    return null;
  }
  const code = typeof record.error.code === "string" ? record.error.code : "unknown-error";
  const message = typeof record.error.message === "string" ? record.error.message : "操作失败";
  const details =
    typeof record.error.details === "object" && record.error.details !== null
      ? (record.error.details as Record<string, unknown>)
      : undefined;
  return { code, message, ...(details ? { details } : {}) };
}

async function request<T>(method: "GET" | "POST" | "PUT", endpoint: string, body?: unknown): Promise<T> {
  const response = await getDesktopBridge().apiRequest(method, endpoint, body);
  const err = parseStructuredError(response.body);
  if (err) {
    throw new Step2ApiError(err.code, err.message, response.status, err.details);
  }
  const payload = response.body as EndpointBody<T> | null;
  if (payload !== null && typeof payload === "object" && payload.ok === true) {
    return payload.data;
  }
  throw new Step2ApiError("unexpected-response", `服务响应异常（${response.status}）`, response.status);
}

export type WorkspaceFetchResult =
  | { supported: true; view: Step2SettingsWorkspaceView }
  | { supported: false };

export async function fetchStep2SettingsWorkspace(): Promise<WorkspaceFetchResult> {
  try {
    const response = await getDesktopBridge().apiRequest("GET", "/api/project/settings-entities");
    const err = parseStructuredError(response.body);
    if (err) {
      if (err.code === "not-found" || err.code === "service-unreachable" || err.code === "method-not-allowed") {
        return { supported: false };
      }
      throw new Step2ApiError(err.code, err.message, response.status, err.details);
    }
    const payload = response.body as EndpointBody<Step2SettingsWorkspaceView> | null;
    if (payload && typeof payload === "object" && payload.ok === true) {
      const candidate = payload.data as Partial<Step2SettingsWorkspaceView> | undefined;
      if (candidate && Array.isArray(candidate.groups)) {
        return { supported: true, view: candidate as Step2SettingsWorkspaceView };
      }
      // 旧测试桩未挂载 /api/project/settings-entities 时常返回 okBody({})，安全回退到文档读取。
      return { supported: false };
    }
    if (response.status === 404 || response.status === 405) {
      return { supported: false };
    }
    throw new Step2ApiError("unexpected-response", `读取设定失败（${response.status}）`, response.status);
  } catch (error: unknown) {
    if (error instanceof Step2ApiError) throw error;
    return { supported: false };
  }
}

export const step2SettingsClient = {
  fetchWorkspace: fetchStep2SettingsWorkspace,
  createEntity(input: {
    category: "character" | "scene" | "prop" | "style";
    name: string;
    overview?: string;
    basePrompt?: string;
    isMain?: boolean;
    needsImage?: boolean;
  }): Promise<{
    entityId: string;
    category: "character" | "scene" | "prop" | "style";
    name: string;
    relPath: string;
    sha256: string;
    snapshotRelPath: string;
  }> {
    return request("POST", "/api/project/settings-entities/create", input);
  },
  saveEntity(input: {
    entityId: string;
    name?: string;
    fields?: Array<{ label: string; value: string }>;
    overview?: string;
    basePrompt?: string;
    isMain?: boolean;
    needsImage?: boolean;
    baseSectionSha256?: string;
    baseFileSha256?: string;
    resolution?: "check" | "overwrite";
  }): Promise<{
    entityId: string;
    relPath: string;
    fileSha256: string;
    sectionSha256: string;
    snapshotRelPath: string;
    sectionText: string;
  }> {
    return request("POST", "/api/project/settings-entities/save", input);
  },
  addVariant(input: {
    parentId: string;
    kind: "state" | "angle";
    name: string;
    overview?: string;
    basePrompt?: string;
    fields?: Array<{ label: string; value: string }>;
  }): Promise<{
    entityId: string;
    parentId: string;
    category: "state" | "angle";
    name: string;
    relPath: string;
    fileSha256: string;
    sectionSha256: string;
    snapshotRelPath: string;
  }> {
    return request("POST", "/api/project/settings-entities/variant/add", input);
  },
  deleteVariant(input: { entityId: string }): Promise<{
    deletedEntityId: string;
    parentId: string;
    relPath: string;
    fileSha256: string;
    snapshotRelPath: string;
  }> {
    return request("POST", "/api/project/settings-entities/variant/delete", input);
  },
  renamePreview(input: { entityId: string; newName: string }): Promise<SettingRenamePreview> {
    return request("POST", "/api/project/settings/rename-preview", input);
  },
  renameApply(input: { previewId: string; expectedFingerprints: Record<string, string> }): Promise<SettingRenameReceipt> {
    return request("POST", "/api/project/settings/rename-apply", input);
  },
  settingMedia(input: {
    kind: "foundation" | "state" | "angle" | "scene-foundation" | "prop" | "style";
    stableId: string;
    baseStableId?: string;
  }): Promise<SettingMediaChainView> {
    const query = new URLSearchParams({ kind: input.kind, stableId: input.stableId });
    if (input.baseStableId) query.set("baseStableId", input.baseStableId);
    return request("GET", `/api/project/setting-media?${query.toString()}`);
  },
};
