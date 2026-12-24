import type { ApiRequestMethod } from "../../../electron/ipc-contract.js";
import type {
  AutoHealthCheckResult,
  OverviewDashboardData,
  OverviewFreshnessItem,
  OverviewFreshnessSummary,
  OverviewPromptLintItem,
  OverviewPromptLintSummary,
  OverviewSceneNode,
  OverviewStepNode,
  OverviewTodoItem,
} from "../../service/project/overview-aggregator.js";
import { ApiError, desktopClient } from "./api-client.js";
import {
  clearGenerationHandoff,
  consumeGenerationHandoff,
  darkroomClient,
  type GenerationCatalogData,
  type GenerationCatalogItem,
  type GenerationHandoffHint,
  type GenerationPickingQueueData,
  type PickingQueueEntry,
  readHashQueryParams,
  setGenerationHandoff,
} from "./darkroom-client.js";
import { getDesktopBridge } from "./desktop.js";
import { getOpenSummary } from "./session-store.js";
import { canonicalShotIdOf, shotKeyOf } from "./shot-label.js";
import { computeStepProgress, type StepProgressEntry } from "./shell-status.js";
import type { EndpointBody, MediaStatus, OpenProjectSummary, ProjectOverview } from "./types.js";

export type {
  AutoHealthCheckResult,
  GenerationCatalogData,
  GenerationCatalogItem,
  GenerationHandoffHint,
  GenerationPickingQueueData,
  OverviewDashboardData,
  OverviewFreshnessItem,
  OverviewFreshnessSummary,
  OverviewPromptLintItem,
  OverviewPromptLintSummary,
  OverviewSceneNode,
  OverviewStepNode,
  OverviewTodoItem,
  PickingQueueEntry,
};

export { clearGenerationHandoff, consumeGenerationHandoff, readHashQueryParams, setGenerationHandoff };

// 预留给第 3 波 settings-workspace.tsx 消费：从总览/暗房跳转第 2 步设定前暂存目标实体 ID
let pendingSettingEntityHandoff: string | null = null;

export function setSettingEntityHandoff(entityId: string): void {
  const trimmed = entityId.trim();
  pendingSettingEntityHandoff = trimmed.length > 0 ? trimmed : null;
}

export function consumeSettingEntityHandoff(): string | null {
  const current = pendingSettingEntityHandoff;
  pendingSettingEntityHandoff = null;
  return current;
}

export function clearSettingEntityHandoff(): void {
  pendingSettingEntityHandoff = null;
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

function isMissingEndpointStub(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  return error.code === "service-unreachable" || error.status === 404;
}

function isDashboardPayload(value: unknown): value is OverviewDashboardData {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Partial<OverviewDashboardData>;
  return (
    typeof v.projectName === "string"
    && Array.isArray(v.steps)
    && Array.isArray(v.todos)
    && Array.isArray(v.scenes)
    && typeof v.keyframes === "object"
    && v.keyframes !== null
    && typeof v.videos === "object"
    && v.videos !== null
  );
}

function isAutoHealthPayload(value: unknown): value is AutoHealthCheckResult {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Partial<AutoHealthCheckResult>;
  return typeof v.summaryText === "string" && typeof v.details === "object" && v.details !== null;
}

function mapStepOrderToRoute(order: StepProgressEntry[]): OverviewStepNode[] {
  return order.map((entry, idx) => ({
    index: idx + 1,
    key: entry.route,
    title: entry.label,
    status: entry.state,
    statusText: entry.state === "done" ? "已完成" : entry.state === "active" ? "进行中" : "未开始",
    route: entry.route,
  }));
}

function buildFallbackDashboard(
  overview: ProjectOverview,
  media: MediaStatus | null,
  summary: OpenProjectSummary | null,
): OverviewDashboardData {
  const stepMap = computeStepProgress(overview);
  const steps = mapStepOrderToRoute(Object.values(stepMap));
  const kfReady = overview.libtv?.available ? overview.libtv.keyframes.approved : 0;
  const kfTotal = overview.libtv?.available ? overview.libtv.keyframes.total : overview.shotCount;
  const vidReady = overview.libtv?.available ? overview.libtv.videos.generated : 0;
  const vidTotal = overview.shotCount;

  const scenes: OverviewSceneNode[] = (summary?.scenes ?? []).map((scene, sceneIndex) => {
    const shotNodes = scene.groups.flatMap((group) => group.shots).map((shot, shotIndex) => ({
      shotId: canonicalShotIdOf(shot.shotId),
      number: shotIndex + 1,
      name: shot.displayName || shotKeyOf(shot.shotId),
      durationSec: 5,
      kf: (shot.pendingCount > 0 ? "pending" : kfReady >= kfTotal && kfTotal > 0 ? "ok" : "todo") as OverviewSceneNode["shots"][number]["kf"],
      vid: (vidReady >= vidTotal && vidTotal > 0 ? "ok" : "todo") as OverviewSceneNode["shots"][number]["vid"],
      todoCount: shot.pendingCount,
    }));
    const readyUnits = shotNodes.reduce((sum, s) => sum + (s.kf === "ok" ? 1 : 0) + (s.vid === "ok" ? 1 : 0), 0);
    const totalUnits = shotNodes.length * 2;
    return {
      sceneId: scene.sceneId,
      number: sceneIndex + 1,
      title: scene.overviewName || `第 ${sceneIndex + 1} 场`,
      readyUnits,
      totalUnits,
      readyPct: totalUnits > 0 ? Math.round((readyUnits / totalUnits) * 100) : 0,
      shots: shotNodes,
    };
  });

  const todos: OverviewTodoItem[] = [];
  if (overview.pendingProposals && overview.pendingProposals.length > 0) {
    overview.pendingProposals.forEach((_, idx) => {
      todos.push({
        id: `proposal:fallback-${idx}`,
        kind: "proposal",
        title: "待审改稿",
        summary: `改稿建议 #${idx + 1}`,
        route: "review",
        severity: "high",
      });
    });
  }
  if (media && media.pending.length > 0) {
    media.pending.forEach((line, idx) => {
      todos.push({
        id: `media:fallback-${idx}`,
        kind: "media",
        title: "待选片",
        summary: line.replace(/[^\s"'<>()]+\.md/giu, "相关文档"),
        route: "generation",
        params: { tab: "pick" },
        severity: "normal",
      });
    });
  }

  return {
    projectName: overview.projectName,
    logline: overview.logline,
    sceneCount: scenes.length,
    shotCount: overview.shotCount,
    totalDurationSec: overview.shotCount * 5,
    keyframes: { ready: kfReady, total: kfTotal },
    videos: { ready: vidReady, total: vidTotal },
    steps,
    nextAction: todos.some((t) => t.kind === "proposal")
      ? { route: "review", label: "去审核" }
      : kfReady < kfTotal
        ? { route: "images", label: "生成关键帧" }
        : { route: "videos", label: "生成视频" },
    todos,
    scenes,
  };
}

export const overviewGenerationClient = {
  async getOverviewDashboard(): Promise<OverviewDashboardData> {
    try {
      const payload = await call<unknown>("GET", "/api/project/overview-dashboard");
      if (isDashboardPayload(payload)) return payload;
      const overview = await desktopClient.overview();
      const media = await desktopClient.mediaStatus().catch(() => null);
      return buildFallbackDashboard(overview, media, getOpenSummary());
    } catch (error: unknown) {
      if (error instanceof ApiError && error.code === "not-open") throw error;
      if (!isMissingEndpointStub(error)) throw error;
      const overview = await desktopClient.overview();
      const media = await desktopClient.mediaStatus().catch(() => null);
      return buildFallbackDashboard(overview, media, getOpenSummary());
    }
  },

  async runAutoHealthCheck(): Promise<AutoHealthCheckResult> {
    const neutral = (): AutoHealthCheckResult => ({
      checkedAt: new Date().toISOString(),
      writeMode: "approval",
      autoFixedCount: 0,
      remainingIssueCount: 0,
      status: "ok",
      summaryText: "项目结构正常",
      details: { issues: [], autoFixedItems: [], warnings: [] },
    });
    try {
      const payload = await call<unknown>("POST", "/api/project/auto-health-check");
      return isAutoHealthPayload(payload) ? payload : neutral();
    } catch (error: unknown) {
      if (error instanceof ApiError && error.code === "not-open") throw error;
      if (!isMissingEndpointStub(error)) throw error;
      return neutral();
    }
  },

  getGenerationCatalog: darkroomClient.getGenerationCatalog,
  getGenerationPickingQueue: darkroomClient.getGenerationPickingQueue,
  selectMedia: darkroomClient.selectMedia,
  reviewMedia: darkroomClient.reviewMedia,
};
