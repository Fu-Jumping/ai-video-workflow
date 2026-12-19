// 桌面壳层真实状态订阅：聚合项目概览、待审提案数、后台生成任务态、AI 自动生成开关与 7 步真实完成态。
// 约束：纯只读 GET 聚合；无桌面桥或测试桩缺省返回时温和回退，绝不抛未捕获异常。
import { useEffect, useState } from "react";

import { desktopClient } from "./api-client.js";
import { STEP_ROUTES, type ProjectRoute, type StepRoute } from "./router.js";
import { getOpenSummary } from "./session-store.js";
import type { AppSettingsView, ProjectOverview, TaskView, WriteMode } from "./types.js";
import type { ReviewQueueView } from "./workbench-contracts.js";

export type StepProgressState = "done" | "active" | "idle" | "skipped";

export interface StepProgressEntry {
  route: StepRoute;
  label: string;
  state: StepProgressState;
  tooltip: string;
}

export interface ShellStatusSnapshot {
  pendingReviewCount: number;
  activeTaskCount: number;
  failedTaskCount: number;
  genPillText: string | null;
  genPillTone: "running" | "error" | null;
  aiAutoGenerateEnabled: boolean;
  stepProgress: Record<StepRoute, StepProgressEntry>;
}

const STEP_LABELS: Record<StepRoute, string> = {
  planning: "策划与剧本",
  settings: "世界设定",
  storyboard: "分镜脚本",
  images: "图片提示词",
  videos: "视频提示词",
  production: "成片制作与导出",
  publish: "发布物料",
};

export function createIdleStepProgress(): Record<StepRoute, StepProgressEntry> {
  return {
    planning: { route: "planning", label: STEP_LABELS.planning, state: "idle", tooltip: STEP_LABELS.planning },
    settings: { route: "settings", label: STEP_LABELS.settings, state: "idle", tooltip: STEP_LABELS.settings },
    storyboard: { route: "storyboard", label: STEP_LABELS.storyboard, state: "idle", tooltip: STEP_LABELS.storyboard },
    images: { route: "images", label: STEP_LABELS.images, state: "idle", tooltip: STEP_LABELS.images },
    videos: { route: "videos", label: STEP_LABELS.videos, state: "idle", tooltip: STEP_LABELS.videos },
    production: { route: "production", label: STEP_LABELS.production, state: "idle", tooltip: STEP_LABELS.production },
    publish: { route: "publish", label: STEP_LABELS.publish, state: "idle", tooltip: STEP_LABELS.publish },
  };
}

export const EMPTY_SHELL_STATUS: ShellStatusSnapshot = {
  pendingReviewCount: 0,
  activeTaskCount: 0,
  failedTaskCount: 0,
  genPillText: null,
  genPillTone: null,
  aiAutoGenerateEnabled: false,
  stepProgress: createIdleStepProgress(),
};

/** 将服务端 overview.currentStep 目录名或路由名映射到 7 步索引（0..6）；无法识别返回 -1。 */
export function resolveOverviewStepIndex(rawStep: string | undefined | null): number {
  if (typeof rawStep !== "string") return -1;
  const text = rawStep.trim();
  if (text.length === 0) return -1;
  if (text.match(/^(?:00_|01_|planning)/iu) || text.includes("策划") || text.includes("剧本") || text.includes("研究")) {
    return 0;
  }
  if (text.match(/^(?:02_|settings)/iu) || text.includes("设定")) {
    return 1;
  }
  if (text.match(/^(?:03_|storyboard)/iu) || text === "内容" || text.includes("分镜")) {
    return 2;
  }
  if (text.match(/^(?:04_|images)/iu) || text.includes("图片") || text.includes("关键帧")) {
    return 3;
  }
  if (text.match(/^(?:05_|videos)/iu) || text.includes("视频")) {
    return 4;
  }
  if (text.match(/^(?:06_|production|sequence|delivery)/iu) || text.includes("成片") || text.includes("导出") || text.includes("清单")) {
    return 5;
  }
  if (text.match(/^(?:07_|publish)/iu) || text.includes("发布")) {
    return 6;
  }
  return -1;
}

/** 结合项目概览的当前步骤、镜头数与素材进度，计算 7 步真实完成态与悬浮说明。 */
export function computeStepProgress(overview: ProjectOverview | null): Record<StepRoute, StepProgressEntry> {
  const result = createIdleStepProgress();
  if (overview === null || typeof overview.currentStep !== "string") return result;

  const stepIndex = resolveOverviewStepIndex(overview.currentStep);
  const shotCount = typeof overview.shotCount === "number" && overview.shotCount >= 0 ? overview.shotCount : 0;

  if (stepIndex >= 0) {
    for (let i = 0; i < STEP_ROUTES.length; i += 1) {
      const route = STEP_ROUTES[i]!;
      const label = STEP_LABELS[route];
      if (i < stepIndex) {
        result[route] = { route, label, state: "done", tooltip: `${label}（已完成）` };
      } else if (i === stepIndex) {
        const suffix = route === "storyboard" && shotCount > 0 ? `进行中 · ${shotCount} 镜头` : "进行中";
        result[route] = { route, label, state: "active", tooltip: `${label}（${suffix}）` };
      } else {
        result[route] = { route, label, state: "idle", tooltip: `${label}（未开始）` };
      }
    }
  }

  if (overview.libtv && overview.libtv.available) {
    const kf = overview.libtv.keyframes;
    if (kf.total > 0) {
      const kfDone = kf.approved >= kf.total && kf.generating === 0 && kf.failed === 0;
      result.images = {
        route: "images",
        label: STEP_LABELS.images,
        state: kfDone ? "done" : "active",
        tooltip: `${STEP_LABELS.images}（关键帧已审 ${kf.approved}/${kf.total}）`,
      };
    }
    const vid = overview.libtv.videos;
    if (vid.total > 0) {
      const vidDone = vid.generated >= vid.total && vid.generating === 0 && vid.failed === 0;
      result.videos = {
        route: "videos",
        label: STEP_LABELS.videos,
        state: vidDone ? "done" : "active",
        tooltip: `${STEP_LABELS.videos}（视频已生成 ${vid.generated}/${vid.total}）`,
      };
    }
  }

  const kfTotal = overview.libtv && overview.libtv.available ? overview.libtv.keyframes.total : 0;
  if (overview.step4Skipped === true || (overview.keyframeMode === "skip" && kfTotal === 0)) {
    result.images = {
      route: "images",
      label: STEP_LABELS.images,
      state: "skipped",
      tooltip:
        overview.keyframeMode === "skip"
          ? `${STEP_LABELS.images}（已跳过 · 直出视频）`
          : `${STEP_LABELS.images}（按需 · 可跳过）`,
    };
  }

  return result;
}

/** 与 task-center.tsx 对齐：撤队、放弃跟踪与中断均不计入执行失败红点。 */
const NON_ERROR_TASK_FLAGS: ReadonlySet<string> = new Set(["cancelled", "abandoned", "interrupted"]);

export function deriveShellStatus(input: {
  overview: ProjectOverview | null;
  reviewQueue: ReviewQueueView | null;
  tasks: readonly TaskView[] | null;
  settings: AppSettingsView | null;
}): ShellStatusSnapshot {
  const totalPendingFromQueue =
    typeof (input.reviewQueue as { totalPendingCount?: unknown } | null)?.totalPendingCount === "number"
      ? (input.reviewQueue as { totalPendingCount: number }).totalPendingCount
      : null;
  const proposalsFromQueue = Array.isArray(input.reviewQueue?.proposals) ? input.reviewQueue.proposals.length : null;
  const proposalsFromOverview = Array.isArray(input.overview?.pendingProposals) ? input.overview.pendingProposals.length : 0;
  const pendingReviewCount = totalPendingFromQueue ?? proposalsFromQueue ?? proposalsFromOverview;

  const taskList = Array.isArray(input.tasks) ? input.tasks : [];
  // 顶栏生成胶囊与暗房侧栏角标只统计生成任务（排除导出/体检，并排除已重试的失败任务）；
  // 若旧测试桩未填 type 字段则视为生成任务以保持兼容。
  const generationTasks = taskList.filter((task) => task.type === "generation" || task.type === undefined);
  const activeTaskCount = generationTasks.filter((task) => task.state === "running" || task.state === "queued").length;
  const failedTaskCount = generationTasks.filter(
    (task) =>
      task.state === "finished" &&
      task.result?.ok === false &&
      !task.retriedByTaskId &&
      !(Array.isArray(task.flags) && task.flags.some((flag: string) => NON_ERROR_TASK_FLAGS.has(flag))),
  ).length;

  let genPillText: string | null = null;
  let genPillTone: "running" | "error" | null = null;
  if (activeTaskCount > 0) {
    genPillTone = "running";
    genPillText = `生成中 ${activeTaskCount}`;
  } else if (failedTaskCount > 0) {
    genPillTone = "error";
    genPillText = `生成失败 ${failedTaskCount}`;
  }

  const stepProgress = computeStepProgress(input.overview);

  return {
    pendingReviewCount,
    activeTaskCount,
    failedTaskCount,
    genPillText,
    genPillTone,
    aiAutoGenerateEnabled: false,
    stepProgress,
  };
}

export const SHELL_STATUS_REFRESH_EVENT = "avw-shell-status-refresh";

const REVIEW_BADGE_TTL_MS = 2000;
const SHELL_STATUS_TTL_MS = 2000;
const FOCUS_REFRESH_THROTTLE_MS = 2000;

interface ReviewBadgeCacheEntry {
  expiresAt: number;
  data: ReviewQueueView;
}

interface ShellStatusCacheEntry {
  expiresAt: number;
  snapshot: ShellStatusSnapshot;
}

interface ReviewBadgeInFlightEntry {
  promise: Promise<ReviewQueueView | null>;
  refreshToken?: number;
}

interface ShellStatusInFlightEntry {
  promise: Promise<ShellStatusSnapshot>;
  refreshToken?: number;
}

let shellStatusRefreshSeq = 0;

const reviewBadgeCacheByBridge = new WeakMap<object, Map<string, ReviewBadgeCacheEntry>>();
const reviewBadgeInFlightByBridge = new WeakMap<object, Map<string, ReviewBadgeInFlightEntry>>();
const shellStatusCacheByBridge = new WeakMap<object, Map<string, ShellStatusCacheEntry>>();
const shellStatusInFlightByBridge = new WeakMap<object, Map<string, ShellStatusInFlightEntry>>();
const shellStatusLastFocusAtByBridge = new WeakMap<object, Map<string, number>>();

function getBridgeScopedMap<T>(store: WeakMap<object, Map<string, T>>, bridge: object): Map<string, T> {
  let map = store.get(bridge);
  if (!map) {
    map = new Map<string, T>();
    store.set(bridge, map);
  }
  return map;
}

export function invalidateReviewBadgeCache(): void {
  if (typeof window === "undefined" || !window.desktop) return;
  reviewBadgeCacheByBridge.delete(window.desktop);
  reviewBadgeInFlightByBridge.delete(window.desktop);
  shellStatusCacheByBridge.delete(window.desktop);
  shellStatusInFlightByBridge.delete(window.desktop);
  shellStatusLastFocusAtByBridge.delete(window.desktop);
}

async function fetchReviewBadgeLight(
  scopeKey: string,
  force = false,
  refreshToken?: number,
): Promise<ReviewQueueView | null> {
  if (typeof window === "undefined" || !window.desktop) return null;
  const bridge = window.desktop;
  const cache = getBridgeScopedMap(reviewBadgeCacheByBridge, bridge);
  const inFlight = getBridgeScopedMap(reviewBadgeInFlightByBridge, bridge);

  const existing = inFlight.get(scopeKey);
  if (!force) {
    const hit = cache.get(scopeKey);
    if (hit && hit.expiresAt > Date.now()) {
      return hit.data;
    }
    if (existing) {
      return existing.promise;
    }
  } else if (existing && refreshToken !== undefined && existing.refreshToken === refreshToken) {
    return existing.promise;
  }

  const startedOpenRoot = getOpenSummary()?.projectRoot ?? null;
  const promise = desktopClient
    .reviewQueue()
    .then((res) => {
      if (res && Array.isArray(res.proposals)) {
        const currentOpenRoot = getOpenSummary()?.projectRoot ?? null;
        const stillSameScope =
          currentOpenRoot === startedOpenRoot
          && (currentOpenRoot === null || currentOpenRoot === scopeKey);
        if (
          stillSameScope
          && reviewBadgeCacheByBridge.get(bridge) === cache
          && inFlight.get(scopeKey)?.promise === promise
        ) {
          cache.set(scopeKey, { expiresAt: Date.now() + REVIEW_BADGE_TTL_MS, data: res });
        }
        return res;
      }
      return null;
    })
    .catch(() => null)
    .finally(() => {
      if (inFlight.get(scopeKey)?.promise === promise) {
        inFlight.delete(scopeKey);
      }
    });

  inFlight.set(scopeKey, { promise, refreshToken });
  return promise;
}

async function fetchShellStatusCoalesced(
  bridge: object,
  scopeKey: string | null,
  force: boolean,
  refreshToken?: number,
): Promise<ShellStatusSnapshot> {
  const cacheKey = scopeKey ?? "__open__";
  const cache = getBridgeScopedMap(shellStatusCacheByBridge, bridge);
  const inFlight = getBridgeScopedMap(shellStatusInFlightByBridge, bridge);

  const existing = inFlight.get(cacheKey);
  if (!force) {
    const hit = cache.get(cacheKey);
    if (hit && hit.expiresAt > Date.now()) {
      return hit.snapshot;
    }
    if (existing) {
      return existing.promise;
    }
  } else if (existing && refreshToken !== undefined && existing.refreshToken === refreshToken) {
    return existing.promise;
  }

  const startedOpenRoot = getOpenSummary()?.projectRoot ?? null;
  const promise = (async (): Promise<ShellStatusSnapshot> => {
    if (scopeKey === null) {
      const settingsRes = await desktopClient.getAppSettings().catch(() => null);
      const snapshot = deriveShellStatus({ overview: null, reviewQueue: null, tasks: null, settings: settingsRes });
      if (
        (getOpenSummary()?.projectRoot ?? null) === null
        && shellStatusCacheByBridge.get(bridge) === cache
      ) {
        cache.set(cacheKey, { expiresAt: Date.now() + SHELL_STATUS_TTL_MS, snapshot });
      }
      return snapshot;
    }

    const [overviewRes, reviewRes, tasksRes, settingsRes] = await Promise.all([
      desktopClient.overview().catch(() => null),
      fetchReviewBadgeLight(scopeKey, force, refreshToken),
      desktopClient.listTasks().catch(() => null),
      desktopClient.getAppSettings().catch(() => null),
    ]);

    const safeOverview = overviewRes && typeof overviewRes.currentStep === "string" ? overviewRes : null;
    const safeReview = reviewRes && Array.isArray(reviewRes.proposals) ? reviewRes : null;
    const safeTasks = tasksRes && Array.isArray(tasksRes.tasks) ? tasksRes.tasks : null;
    const safeSettings = settingsRes && typeof settingsRes === "object" ? settingsRes : null;

    const snapshot = deriveShellStatus({
      overview: safeOverview,
      reviewQueue: safeReview,
      tasks: safeTasks,
      settings: safeSettings,
    });
    const currentOpenRoot = getOpenSummary()?.projectRoot ?? null;
    const stillSameScope =
      currentOpenRoot === startedOpenRoot
      && (currentOpenRoot === null || currentOpenRoot === scopeKey);
    if (
      stillSameScope
      && shellStatusCacheByBridge.get(bridge) === cache
    ) {
      cache.set(cacheKey, { expiresAt: Date.now() + SHELL_STATUS_TTL_MS, snapshot });
    }
    return snapshot;
  })().finally(() => {
    if (inFlight.get(cacheKey)?.promise === promise) {
      inFlight.delete(cacheKey);
    }
  });

  inFlight.set(cacheKey, { promise, refreshToken });
  return promise;
}

/** 通知壳层立即重新拉取最新状态（如助手轮次完成或任务状态变更后）。 */
export function refreshShellStatus(): void {
  const token = ++shellStatusRefreshSeq;
  invalidateReviewBadgeCache();
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(SHELL_STATUS_REFRESH_EVENT, { detail: { token } }));
  }
}

/** 订阅壳层状态：在项目打开、路由切换、窗口聚焦、设置更新及助手轮次完成时自动刷新。 */
export function useShellStatus(projectRoot: string | null, route: ProjectRoute | "open"): ShellStatusSnapshot {
  const scopeKey = route === "open" ? null : projectRoot;
  const [scoped, setScoped] = useState<{ key: string | null; snapshot: ShellStatusSnapshot }>({
    key: scopeKey,
    snapshot: EMPTY_SHELL_STATUS,
  });

  useEffect(() => {
    if (typeof window === "undefined" || window.desktop === undefined) {
      setScoped({ key: scopeKey, snapshot: EMPTY_SHELL_STATUS });
      return;
    }
    const bridge = window.desktop;
    const cacheKey = scopeKey ?? "__open__";

    // 切项目或回到开始页时立刻复位，避免异步请求返回前残留旧项目徽标与胶囊数字。
    setScoped((prev) =>
      prev.key === scopeKey
        ? prev
        : {
            key: scopeKey,
            snapshot: EMPTY_SHELL_STATUS,
          },
    );

    let cancelled = false;
    let requestSeq = 0;

    const load = async (force = false, refreshToken?: number): Promise<void> => {
      const seq = ++requestSeq;
      const snapshot = await fetchShellStatusCoalesced(bridge, scopeKey, force, refreshToken);
      if (cancelled || seq !== requestSeq) return;
      setScoped({ key: scopeKey, snapshot });
    };

    void load(false);

    const onFocusRefresh = (): void => {
      const lastMap = getBridgeScopedMap(shellStatusLastFocusAtByBridge, bridge);
      const now = Date.now();
      const lastFocusAt = lastMap.get(cacheKey) ?? 0;
      if (now - lastFocusAt < FOCUS_REFRESH_THROTTLE_MS) {
        return;
      }
      lastMap.set(cacheKey, now);
      if (getBridgeScopedMap(shellStatusInFlightByBridge, bridge).has(cacheKey)) {
        return;
      }
      void load(false);
    };
    const onSettingsUpdated = (): void => {
      getBridgeScopedMap(shellStatusCacheByBridge, bridge).delete(cacheKey);
      void load(false);
    };
    const onExplicitRefresh = (event: Event): void => {
      const detail = (event as CustomEvent<{ token?: number }>).detail;
      void load(true, detail?.token);
    };

    window.addEventListener("focus", onFocusRefresh);
    window.addEventListener(SHELL_STATUS_REFRESH_EVENT, onExplicitRefresh);
    window.addEventListener("avw-settings-updated", onSettingsUpdated);

    return () => {
      cancelled = true;
      window.removeEventListener("focus", onFocusRefresh);
      window.removeEventListener(SHELL_STATUS_REFRESH_EVENT, onExplicitRefresh);
      window.removeEventListener("avw-settings-updated", onSettingsUpdated);
    };
  }, [scopeKey, route]);

  // 切项目首帧即刻返回干净初始快照（仅保留全局设置项），杜绝旧项目状态闪现。
  if (scoped.key !== scopeKey) {
    return { ...EMPTY_SHELL_STATUS, aiAutoGenerateEnabled: scoped.snapshot.aiAutoGenerateEnabled };
  }
  return scoped.snapshot;
}

/** 订阅全局写入档位（readonly | approval | direct）；供各工作台在只读模式下拦截写入操作。
 *  无桌面桥或测试桩未挂载 /api/settings/write-mode 时温和回退 "approval"，不抛异常。 */
export function useWriteMode(): WriteMode {
  const [mode, setMode] = useState<WriteMode>("approval");

  useEffect(() => {
    if (typeof window === "undefined" || window.desktop === undefined) {
      return;
    }
    let cancelled = false;
    let requestSeq = 0;

    const loadWriteMode = async (): Promise<void> => {
      const seq = ++requestSeq;
      try {
        const info = await desktopClient.writeMode();
        if (cancelled || seq !== requestSeq) return;
        if (info?.mode === "readonly" || info?.mode === "approval" || info?.mode === "direct") {
          setMode(info.mode);
        }
      } catch {
        // 旧测试桩未挂载 /api/settings/write-mode 时温和回退，不阻断既有测试。
      }
    };

    void loadWriteMode();

    const onSettingsUpdated = (event: Event): void => {
      const detail = (event as CustomEvent<Partial<AppSettingsView> | undefined>).detail;
      const next = detail?.writeMode?.value;
      if (next === "readonly" || next === "approval" || next === "direct") {
        requestSeq += 1;
        setMode(next);
        return;
      }
      void loadWriteMode();
    };

    window.addEventListener("avw-settings-updated", onSettingsUpdated);
    return () => {
      cancelled = true;
      window.removeEventListener("avw-settings-updated", onSettingsUpdated);
    };
  }, []);

  return mode;
}
