// E1 界面测试 —— 组件测试共享夹具：桌面桥桩 + 端点返回构造器 + 打开摘要样例。
// 桌面桥桩直接装到 window.desktop：组件代码走真实调用链（api-client → 桥 → 桩），
// 令牌不经过渲染层的事实由桥桩的参数面自然呈现（断言只看 method/path/body）。
import { vi, type Mock } from "vitest";

import type { ApiRequestResult } from "../../electron/ipc-contract.js";
import type { DesktopBridge } from "../../src/ui/lib/desktop.js";
import { clearRecentProjects } from "../../src/ui/lib/recent-projects.js";
import { resetOpenSummary } from "../../src/ui/lib/session-store.js";
import { resetWorkspaceSelections } from "../../src/ui/components/workspace/workspace-selection.js";
import { resetProposalSelections } from "../../src/ui/components/workspace/proposal-confirmation.js";
import { resetCompletions } from "../../src/ui/lib/completion-store.js";
import { resetStoryboardMemories } from "../../src/ui/pages/steps/storyboard-memory.js";
import { resetSettingsMemories } from "../../src/ui/pages/steps/settings-memory.js";
import { resetHotExitForTests } from "../../src/ui/lib/hot-exit-stash.js";
import { resetLocaleForTests } from "../../src/ui/lib/i18n.js";
import { resetNavigationMemory } from "../../src/ui/components/project-navigation.js";
import { consumeGenerationHandoff } from "../../src/ui/lib/darkroom-client.js";
import { consumeSettingEntityHandoff } from "../../src/ui/lib/overview-generation-client.js";
import type { HealthCheckSummary, OpenProjectSummary, TaskStage, TaskView } from "../../src/ui/lib/types.js";

/** 打开摘要样例：两场、三镜头、总表入口齐全（树渲染与摘要卡共用）。 */
export const SUMMARY_FIXTURE: OpenProjectSummary = {
  projectName: "夹具项目",
  projectRoot: "E:/夹具/夹具项目",
  mode: "content-tree",
  formatVersion: 1,
  contentRootExists: true,
  overviewTables: {
    shotOverview: { relPath: "03_分镜与镜头/00_镜头总表.md", exists: true },
    storyboardOverview: { relPath: "03_分镜与镜头/01_分镜总表.md", exists: true },
  },
  shotCount: 3,
  scenes: [
    {
      sceneId: "scene-001",
      directoryRelPath: "03_分镜与镜头/场-001",
      overviewRelPath: "03_分镜与镜头/场-001/00_场总览.md",
      overviewName: "云上早市的清晨",
      groups: [
        {
          groupId: "group-001",
          overviewRelPath: "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md",
          overviewName: "入场与热气",
          shots: [
            { shotId: "shot-001", displayName: "开场推门", pendingCount: 2 },
            { shotId: "shot-002", displayName: "热气特写", pendingCount: 0 },
          ],
        },
        {
          groupId: "group-002",
          overviewRelPath: "03_分镜与镜头/场-001/镜头组-002/00_镜头组总览.md",
          shots: [{ shotId: "shot-003", pendingCount: 1 }],
        },
      ],
    },
    {
      sceneId: "scene-002",
      directoryRelPath: "03_分镜与镜头/场-002",
      overviewRelPath: "03_分镜与镜头/场-002/00_场总览.md",
      groups: [],
    },
  ],
};

/** 结构化成功体。 */
export function okBody<T>(data: T): ApiRequestResult {
  return { status: 200, body: { ok: true, data } };
}

/** 结构化失败体（服务约定业务失败也是 200 + ok:false）。 */
export function errorBody(code: string, message: string): ApiRequestResult {
  return { status: 200, body: { ok: false, error: { code, message } } };
}

/** 概览端点样例（含界面线扩展附加盘：问题/警告/提案/LibTV）。 */
export function overviewBody(): ApiRequestResult {
  return okBody({
    projectName: SUMMARY_FIXTURE.projectName,
    logline: "一位年轻摊主在云端市集的一日经营与治愈。",
    currentStep: "04_关键帧生成",
    shotCount: 3,
    issues: [{ code: "missing-table-row", message: "镜头 shot-001 未列入镜头总表。" }],
    warnings: ["素材记录「assets/library/关键帧/记录.md」声明的记录版本是 1，本工具按版本 2 解析。"],
    pendingProposals: ["工作记录/修改提案/待确认/2026-10-27-开场修订.md"],
    libtv: {
      available: true,
      keyframes: { total: 3, approved: 2, pending: 1, failed: 0, generating: 0 },
      videos: { total: 1, generated: 1, failed: 0, generating: 0 },
    },
  });
}

/** 媒体状态端点样例（含按镜头分组）。 */
export function mediaBody(): ApiRequestResult {
  return okBody({
    totalAssets: 4,
    readyAssets: 2,
    pending: ["关键帧·镜头-001·keyframe-01 候选1：等你看"],
    byShot: [
      { shotId: "shot-001", totalAssets: 2, readyAssets: 1, pending: ["关键帧·镜头-001·keyframe-01 候选1：等你看"] },
      { shotId: "shot-002", totalAssets: 2, readyAssets: 2, pending: [] },
    ],
  });
}

export interface DesktopStub {
  apiRequest: Mock;
  selectDirectory: Mock;
  selectFiles: Mock;
  openExternalUrl: Mock;
  revealProject: Mock;
  getStatus: Mock;
}

/**
 * 安装桌面桥桩；apiRequest 缺省返回 service-unreachable（强迫每个用例显式声明预期端点），
 * getStatus 缺省报健康。返回桩以便逐用例断言调用参数。
 */
export function installDesktopStub(overrides: {
  apiRequest?: Mock;
  selectDirectory?: Mock;
  selectFiles?: Mock;
  openExternalUrl?: Mock;
  revealProject?: Mock;
  getStatus?: Mock;
} = {}): DesktopStub {
  const stub: DesktopStub = {
    apiRequest:
      overrides.apiRequest ??
      vi.fn(async (): Promise<ApiRequestResult> => errorBody("service-unreachable", "桩未配置该端点")),
    selectDirectory: overrides.selectDirectory ?? vi.fn(async (): Promise<string | null> => null),
    selectFiles: overrides.selectFiles ?? vi.fn(async (): Promise<string[]> => []),
    openExternalUrl: overrides.openExternalUrl ?? vi.fn(async (): Promise<boolean> => true),
    revealProject: overrides.revealProject ?? vi.fn(async (): Promise<boolean> => true),
    getStatus: overrides.getStatus ?? vi.fn(async () => ({ health: { ok: true } })),
  };
  window.desktop = stub as unknown as DesktopBridge;
  return stub;
}

/** 每个用例前的公共复位：内存会话、项目记忆与路由哈希。 */
export function resetUiState(): void {
  clearRecentProjects();
  resetCompletions();
  resetOpenSummary();
  resetWorkspaceSelections();
  resetProposalSelections();
  resetStoryboardMemories();
  resetSettingsMemories();
  resetHotExitForTests();
  resetLocaleForTests();
  resetNavigationMemory();
  consumeGenerationHandoff();
  consumeSettingEntityHandoff();
  window.location.hash = "";
  window.desktop = undefined;
}

/* ================= E2 任务中心夹具（TaskView / HealthCheckSummary 构造器） ================= */

/** 任务 id 流水号：保证同文件内每次构造拿到的 id 形如 a0000000-…-00000000000N 且互不相同。 */
let taskSeq = 0;

/** 生成下一个形如 "a0000000-0000-0000-0000-00000000000N" 的固定风格任务 id。 */
function nextTaskId(): string {
  taskSeq += 1;
  return `a0000000-0000-0000-0000-${String(taskSeq).padStart(12, "0")}`;
}

/** 夹具固定创建/更新时间（ISO；测试不断言具体时刻，只需形状稳定）。 */
export const TASK_FIXTURE_TIME = "2026-10-27T08:00:00.000Z";

/** 四阶段名（与 task-format 的 HEALTH_CHECK_STAGES 同序）。 */
const STAGE_NAMES = ["scan-project", "layer-alignment", "impact-recalc", "summary"] as const;

/**
 * 按固定顺序生成阶段清单：前 done 个为 done，第 done+1 个为 running，其余 pending。
 * done = -1 → 全 pending（排队）；done = 4 → 全 done（跑完）。
 */
function buildStages(done: number): TaskStage[] {
  return STAGE_NAMES.map((name, index) => ({
    name,
    status: index < done ? "done" : index === done ? "running" : "pending",
  }));
}

/** 排队中的体检任务：全阶段 pending、无标志位、无结果。 */
export function queuedTaskView(overrides: Partial<TaskView> = {}): TaskView {
  return {
    id: nextTaskId(),
    type: "health-check",
    state: "queued",
    flags: [],
    stages: buildStages(-1),
    createdAt: TASK_FIXTURE_TIME,
    updatedAt: TASK_FIXTURE_TIME,
    ...overrides,
  };
}

/**
 * 执行中的体检任务：doneStages 个阶段已完成、下一阶段 running，其余 pending；
 * hint 可选（对应界面 progress-hint 文案）。
 */
export function runningTaskView(options: { doneStages?: number; hint?: string } = {}): TaskView {
  const view: TaskView = {
    id: nextTaskId(),
    type: "health-check",
    state: "running",
    flags: [],
    stages: buildStages(options.doneStages ?? 0),
    createdAt: TASK_FIXTURE_TIME,
    updatedAt: TASK_FIXTURE_TIME,
  };
  if (options.hint !== undefined) view.progressHint = options.hint;
  return view;
}

/** 已成功完结的体检任务：全阶段 done，result.ok = true 且 data 为体检汇总（缺省用 healthSummaryFixture）。 */
export function finishedOkTaskView(summary: HealthCheckSummary = healthSummaryFixture()): TaskView {
  return {
    id: nextTaskId(),
    type: "health-check",
    state: "finished",
    flags: [],
    stages: buildStages(4),
    result: { ok: true, data: summary },
    createdAt: TASK_FIXTURE_TIME,
    updatedAt: TASK_FIXTURE_TIME,
  };
}

/** 已失败完结的体检任务：全阶段 done，result.ok = false（缺省 code=health-check-failed）。 */
export function finishedErrorTaskView(code = "health-check-failed", message = "体检在汇总阶段失败。"): TaskView {
  return {
    id: nextTaskId(),
    type: "health-check",
    state: "finished",
    flags: [],
    stages: buildStages(4),
    result: { ok: false, error: { code, message } },
    createdAt: TASK_FIXTURE_TIME,
    updatedAt: TASK_FIXTURE_TIME,
  };
}

/** 被取消的体检任务：finished + cancelled 标志 + task-cancelled 失败结果（与服务侧 finalizeCancelled 同口径）。 */
export function cancelledTaskView(): TaskView {
  return {
    id: nextTaskId(),
    type: "health-check",
    state: "finished",
    flags: ["cancelled"],
    stages: buildStages(4),
    result: { ok: false, error: { code: "task-cancelled", message: "任务在执行中被取消（取消在阶段边界生效）。" } },
    createdAt: TASK_FIXTURE_TIME,
    updatedAt: TASK_FIXTURE_TIME,
  };
}

/** 被中断的体检任务：finished + interrupted 标志（应用重启时未完结被标记），无结果。 */
export function interruptedTaskView(): TaskView {
  return {
    id: nextTaskId(),
    type: "health-check",
    state: "finished",
    flags: ["interrupted"],
    stages: buildStages(4),
    createdAt: TASK_FIXTURE_TIME,
    updatedAt: TASK_FIXTURE_TIME,
  };
}

/**
 * 体检汇总夹具：mismatches 一条落到 shot-001、needsRecheck 一条不落镜头（无定位按钮）、
 * todos 一条落到 shot-003；affectedShots 两个真实镜头；stats 对齐 SUMMARY_FIXTURE 的 3 镜头、耗时 1.2 秒。
 * overrides 为顶层浅覆盖：buckets / affectedShots / stats 等整键替换、不做深层合并——
 * 需要改桶内某条时请整桶给全（如 { buckets: { mismatches: [...], needsRecheck: [...], todos: [...] } }）。
 */
export function healthSummaryFixture(overrides: Partial<HealthCheckSummary> = {}): HealthCheckSummary {
  const base: HealthCheckSummary = {
    checkedAt: "2026-10-27T08:30:00.000Z",
    projectName: SUMMARY_FIXTURE.projectName,
    projectRoot: SUMMARY_FIXTURE.projectRoot,
    mode: "content-tree",
    headline: "先看镜头 shot-001 的内容与执行对不上，其余两件按顺序处理。",
    buckets: {
      mismatches: [
        { code: "content-execution-mismatch", message: "镜头 shot-001 的分镜描述与执行文件对不上。", shotIds: ["shot-001"] },
      ],
      needsRecheck: [{ code: "content-stale", message: "镜头组总览改完还没有重新整理。", shotIds: [] }],
      todos: [{ code: "keyframe-missing", message: "镜头 shot-003 还缺一张关键帧。", shotIds: ["shot-003"] }],
    },
    affectedShots: ["shot-001", "shot-003"],
    stats: { issueCount: 3, acceptedDeviationCount: 1, shotCount: SUMMARY_FIXTURE.shotCount, durationMs: 1200 },
  };
  return { ...base, ...overrides };
}

/* ================= E2 任务中心桩：按 method+path 路由的 apiRequest ================= */

/** 一条路由：method 为 "*" 表示任意方法；path 为精确字符串或正则（如 /^\/api\/tasks\/[^/]+$/）。 */
export interface ApiRoute {
  method: "GET" | "POST" | "HEAD" | "PUT" | "*";
  path: string | RegExp;
  respond: (method: string, path: string, body?: unknown) => ApiRequestResult | Promise<ApiRequestResult>;
}

/** routingApiRequest 的返回：vi.fn 形状的 apiRequest 桩，外加按 method+path 精确计数的 calls()。 */
export type RoutingApiRequest = Mock & { calls(method: string, path: string): number };

/**
 * 按端点路由的 apiRequest 桩：依声明顺序做 method + path 匹配（先声明先命中），
 * 命中即调用 respond（可直接 () => okBody(...)，也可给有状态的出队函数）；
 * 未命中走 fallback（缺省返回结构化 service-unreachable）。
 * 最小用法：
 *   const api = routingApiRequest([{ method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [] }) }]);
 *   installDesktopStub({ apiRequest: api });
 *   api.calls("GET", "/api/tasks"); // → 1
 */
export function routingApiRequest(
  routes: ApiRoute[],
  fallback?: (method: string, path: string, body?: unknown) => ApiRequestResult | Promise<ApiRequestResult>,
): RoutingApiRequest {
  const fn = vi.fn(async (method: string, path: string, body?: unknown): Promise<ApiRequestResult> => {
    for (const route of routes) {
      if (route.method !== "*" && route.method !== method) continue;
      const hit = route.path instanceof RegExp ? route.path.test(path) : route.path === path;
      if (hit) return await route.respond(method, path, body);
    }
    if (fallback !== undefined) return await fallback(method, path, body);
    return errorBody("service-unreachable", "桩未配置该端点");
  });
  const calls = (method: string, path: string): number =>
    fn.mock.calls.filter((args) => args[0] === method && args[1] === path).length;
  return Object.assign(fn, { calls }) as RoutingApiRequest;
}

/**
 * 对话目录端点的最小桩：空目录起步，新建后按 id 读回。
 * 返回 (method, path) → 回包；未命中返回 null，交给用例自己的端点桩。
 */
export function createConversationCatalogResponder(): (method: string, path: string) => ApiRequestResult | null {
  let seq = 0;
  let revision = 0;
  let selected: string | null = null;
  const entries: Array<{ id: string; version: number; title: string }> = [];
  const summaryOf = (entry: { id: string; version: number; title: string }) => ({
    id: entry.id,
    title: entry.title,
    titleSource: "auto" as const,
    preview: "",
    createdAt: null,
    lastMessageAt: null,
    updatedAt: "2026-11-10T00:00:00.000Z",
    status: "active" as const,
    version: entry.version,
    objectLabel: "",
  });
  const viewOf = (id: string) => {
    const entry = entries.find((item) => item.id === id);
    return {
      conversation: entry === undefined ? null : {
        schemaVersion: 2 as const,
        id: entry.id,
        version: entry.version,
        binding: null,
        turns: [],
        questions: [],
        drafts: [],
        routing: null,
        status: "active" as const,
      },
      drafts: [],
      recovery: "empty" as const,
      notice: "",
    };
  };
  return (method, path) => {
    if (method === "GET" && /^\/api\/chat\/conversations(?:\?.*)?$/u.test(path)) {
      return okBody({
        summaries: entries.map(summaryOf),
        selectedConversationId: selected,
        catalogRevision: revision,
        nextCursor: null,
        stale: false,
        issues: [],
        migrationConflicts: [],
      });
    }
    if (method === "POST" && path === "/api/chat/conversations") {
      seq += 1;
      revision += 1;
      selected = `chat-stub-${seq}`;
      entries.push({ id: selected, version: 1, title: "" });
      return okBody({ recovery: viewOf(selected), catalogRevision: revision });
    }
    // 正文回读（/api/chat/session?conversationId=）故意不桩：这些用例的对话内容由聊天泵驱动，
    // 回读返回空正文会把刚显示完的一轮覆盖掉；真实服务在这里会返回完整 turns。
    return null;
  };
}

/** 把对话目录端点并进 routingApiRequest 的路由表（先于基础端点命中）。 */
export function conversationCatalogRoutes(): ApiRoute[] {
  const respond = createConversationCatalogResponder();
  return [{
    method: "*",
    path: /^\/api\/chat\/conversations(?:\?.*)?$/u,
    respond: (method, path) => respond(method, path) ?? errorBody("service-unreachable", "对话目录桩未覆盖该端点"),
  }];
}
