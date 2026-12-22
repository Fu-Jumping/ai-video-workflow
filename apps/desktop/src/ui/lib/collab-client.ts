// 桌面端「外部 AI 协作」前端 HTTP 客户端：
// - 严格经 window.desktop.apiRequest 代理访问本地服务端，绝不发起任何外部 fetch/WebSocket；
// - 复用 prompt-client.ts 的 copyTextToClipboard 与 api-client.ts 的 ApiError。
import type { ApiRequestMethod } from "../../../electron/ipc-contract.js";
import { ApiError, extractApiErrorDetails } from "./api-client.js";
import { getDesktopBridge } from "./desktop.js";
import { copyTextToClipboard } from "./prompt-client.js";
import type { EndpointBody, Ide, KeyframeMode, WorkflowProfile } from "./types.js";

export type { Ide };
export { copyTextToClipboard };

export type CollabMcpClientId =
  | "cursor"
  | "claude-code"
  | "codex"
  | "trae"
  | "antigravity"
  | "windsurf"
  | "cline"
  | "gemini-cli"
  | "vscode-copilot"
  | "opencode"
  | "cherry-studio";
export type CollabClientId = CollabMcpClientId;
export type CollabClientTier = "primary" | "more";
export type CollabMcpMode = "bundled" | "global-cli";

export const COLLAB_HANDOFF_TARGETS = [
  "onboarding",
  "overview",
  "step0",
  "step1",
  "step2",
  "step3",
  "step4",
  "step5",
  "step6",
  "step7",
  "darkroom",
  "review",
] as const;

export type CollabHandoffTarget = (typeof COLLAB_HANDOFF_TARGETS)[number];

export interface CollabHandoffOption {
  target: CollabHandoffTarget;
  label: string;
}

export const COLLAB_HANDOFF_OPTIONS: readonly CollabHandoffOption[] = [
  { target: "onboarding", label: "开局第一句" },
  { target: "overview", label: "项目总览" },
  { target: "step0", label: "第 0 步 · 前期研究" },
  { target: "step1", label: "第 1 步 · 策划与剧本" },
  { target: "step2", label: "第 2 步 · 世界设定" },
  { target: "step3", label: "第 3 步 · 分镜与镜头" },
  { target: "step4", label: "第 4 步 · 关键帧提示词" },
  { target: "step5", label: "第 5 步 · 视频提示词" },
  { target: "step6", label: "第 6 步 · 执行计划与成片" },
  { target: "step7", label: "第 7 步 · 发布物料" },
  { target: "darkroom", label: "暗房选片" },
  { target: "review", label: "集中审核" },
];

export interface ProjectIdeSyncItem {
  ide: Ide;
  label: string;
  isPrimary: boolean;
  synced: boolean;
  missingRelPaths: string[];
  presentCount: number;
  requiredCount: number;
}

export interface ProjectIdeSyncSummary {
  primaryIde: Ide;
  sharedWorkspaceReady: boolean;
  agentsMdExists: boolean;
  agentSkillsReady?: boolean;
  extraHostPointersReady?: boolean;
  ides: ProjectIdeSyncItem[];
}
export type CollabIdeSyncStatus = ProjectIdeSyncSummary;

export interface CollabMcpLauncherInfo {
  bundled: {
    available: boolean;
    execPath: string;
    entryPath: string | null;
    env: Record<string, string>;
  };
  globalCli: {
    available: boolean;
    command: string;
    resolvedPath: string | null;
    source: "path" | "workspace-dist" | "unavailable";
  };
  recommendedMode: CollabMcpMode;
}

export interface CollabMcpFields {
  name: string;
  type: "stdio";
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface CollabMcpSnippetVariant {
  mode: CollabMcpMode;
  available: boolean;
  format: "json" | "toml" | "cli" | "fields";
  label: string;
  configPathHint: string;
  snippet: string;
  cliCommand?: string;
  fields?: CollabMcpFields;
}

export interface CollabClientMcpConfig {
  client: CollabMcpClientId;
  label: string;
  tier?: CollabClientTier;
  ideSyncId: Ide | null;
  bundled: CollabMcpSnippetVariant;
  globalCli: CollabMcpSnippetVariant;
}
export type CollabMcpClientConfig = CollabClientMcpConfig;

export interface CollabOverviewCounts {
  openAnnotationCount: number;
  pendingBatchCount: number;
  unpushedFileCount: number;
  lockedShotCount: number;
  baselineStatus: "ready" | "missing";
}

export interface CollabProjectSpecSummary {
  projectName: string;
  projectRoot: string;
  pack: string;
  primaryIde: Ide;
  workflowProfile: WorkflowProfile;
  keyframeMode: KeyframeMode;
  researchStepEnabled: boolean;
  aspectRatio: string;
  fps: number;
  imageModel: string;
  videoModel: string;
  maxShotSeconds: number;
}

export interface CollabStatusView {
  project: CollabProjectSpecSummary;
  ideSync: ProjectIdeSyncSummary;
  mcp: {
    launcher: CollabMcpLauncherInfo;
    clients: CollabClientMcpConfig[];
  };
  overview: CollabOverviewCounts;
}

export type CollabSyncResult = CollabStatusView;

export interface CollabHandoffView {
  target: CollabHandoffTarget;
  title: string;
  summary: string;
  promptText: string;
  openAnnotationIds: string[];
  lockedShotIds: string[];
  baselineMissing: boolean;
}

function isStructuredError(
  body: unknown,
): body is { ok: false; error: { code: string; message: string } & Record<string, unknown> } {
  return (
    typeof body === "object"
    && body !== null
    && (body as { ok?: unknown }).ok === false
    && typeof (body as { error?: unknown }).error === "object"
    && (body as { error: { code?: unknown } }).error.code !== undefined
  );
}

async function callCollabApi<T>(method: ApiRequestMethod, path: string, body?: unknown): Promise<T> {
  let result: { status: number; body: unknown };
  try {
    result = await getDesktopBridge().apiRequest(method, path, body);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ApiError("bridge-unavailable", message, 0);
  }
  if (isStructuredError(result.body)) {
    const details = extractApiErrorDetails(result.body.error);
    throw new ApiError(result.body.error.code, result.body.error.message, result.status, details);
  }
  const payload = result.body as EndpointBody<T> | null;
  if (payload !== null && typeof payload === "object" && payload.ok === true) {
    return payload.data;
  }
  throw new ApiError("unexpected-response", `服务响应异常（${result.status}）`, result.status);
}

export const collabClient = {
  /** 读取当前项目外部 AI 协作状态（只读零写入）：GET /api/project/collab/status */
  getStatus(): Promise<CollabStatusView> {
    return callCollabApi<CollabStatusView>("GET", "/api/project/collab/status");
  },

  /** 批量同步所选外部编辑器规则镜像（可选同步切换主 IDE）：POST /api/project/collab/sync-ides */
  syncIdes(input: { ides: Ide[]; primaryIde?: Ide }): Promise<CollabSyncResult> {
    const payload: { ides: Ide[]; primaryIde?: Ide } = {
      ides: input.ides,
      ...(input.primaryIde !== undefined ? { primaryIde: input.primaryIde } : {}),
    };
    return callCollabApi<CollabSyncResult>("POST", "/api/project/collab/sync-ides", payload);
  },

  /** 获取指定步骤/场景的外部 AI 交接提示词（只读零写入）：GET /api/project/collab/handoff */
  getHandoff(params: {
    target: CollabHandoffTarget;
    shotId?: string;
    relPath?: string;
  }): Promise<CollabHandoffView> {
    const search = new URLSearchParams({ target: params.target });
    const shotId = params.shotId?.trim();
    if (shotId && shotId.length > 0) {
      search.set("shotId", shotId);
    }
    const relPath = params.relPath?.trim();
    if (relPath && relPath.length > 0) {
      search.set("relPath", relPath);
    }
    return callCollabApi<CollabHandoffView>("GET", `/api/project/collab/handoff?${search.toString()}`);
  },
};
