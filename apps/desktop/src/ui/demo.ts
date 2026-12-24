// 开发演示挂载 —— 仅 import.meta.env.DEV 且 URL 带 ?demo=1 时由 main.tsx 装入。
// 内存桌面桥桩 + 固定夹具（与 tests/ui/helpers 的路由桩同思路，但不依赖 vitest），
// 供浏览器直接打开 dev server 截图验收；生产构建不含本模块。
import type { ApiRequestResult } from "../../electron/ipc-contract.js";
import type { DesktopBridge } from "./lib/desktop.js";
import type { HealthCheckSummary, MediaStatus, OpenProjectSummary, ProjectOverview, TaskView } from "./lib/types.js";

/** 打开摘要夹具（与测试夹具同构：两场三镜头、总表入口齐全）。 */
const SUMMARY: OpenProjectSummary = {
  projectName: "云上早市（演示）",
  projectRoot: "E:/演示/云上早市",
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
      overviewName: "开市清晨",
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
    { sceneId: "scene-002", directoryRelPath: "03_分镜与镜头/场-002", overviewRelPath: "03_分镜与镜头/场-002/00_场总览.md", groups: [] },
  ],
};

const OVERVIEW: ProjectOverview = {
  projectName: SUMMARY.projectName,
  logline: "一位年轻摊主在云端市集的一日经营与治愈。",
  currentStep: "04_关键帧生成",
  shotCount: 3,
  issues: [{ code: "missing-table-row", message: "镜头 shot-001 未列入镜头总表。" }],
  warnings: ["素材记录「assets/library/关键帧/记录.md」声明的记录版本是 1，本工具按版本 2 解析。"],
  pendingProposals: [".cranefilm/proposals/pending/2026-10-27-开场修订.md"],
  libtv: {
    available: true,
    keyframes: { total: 3, approved: 2, pending: 1, failed: 0, generating: 0 },
    videos: { total: 1, generated: 1, failed: 0, generating: 0 },
  },
};

const MEDIA: MediaStatus = {
  totalAssets: 4,
  readyAssets: 2,
  pending: ["关键帧·镜头-001·keyframe-01 候选1：等你看"],
  byShot: [
    { shotId: "shot-001", totalAssets: 2, readyAssets: 1, pending: ["关键帧·镜头-001·keyframe-01 候选1：等你看"] },
    { shotId: "shot-002", totalAssets: 2, readyAssets: 2, pending: [] },
  ],
};

const TASKS: TaskView[] = [];

const HEALTH_SUMMARY: HealthCheckSummary = {
  checkedAt: "2026-10-27T08:30:00.000Z",
  projectName: SUMMARY.projectName,
  projectRoot: SUMMARY.projectRoot,
  mode: "content-tree",
  headline: "先看镜头 shot-001 的内容与执行对不上，其余两件按顺序处理。",
  buckets: {
    mismatches: [{ code: "content-execution-mismatch", message: "镜头 shot-001 的分镜描述与执行文件对不上。", shotIds: ["shot-001"] }],
    needsRecheck: [{ code: "content-stale", message: "镜头组总览改完还没有重新整理。", shotIds: [] }],
    todos: [{ code: "keyframe-missing", message: "镜头 shot-003 还缺一张关键帧。", shotIds: ["shot-003"] }],
  },
  affectedShots: ["shot-001", "shot-003"],
  stats: { issueCount: 3, acceptedDeviationCount: 1, shotCount: 3, durationMs: 1200 },
};

/** 按端点返回夹具的内存桥桩；装到 window.desktop 供页面走真实调用链。 */
export function installDemoBridge(): void {
  const ok = <T,>(data: T): ApiRequestResult => ({ status: 200, body: { ok: true, data } });
  const params = typeof window !== "undefined" ? new URLSearchParams(window.location.search) : null;
  const rawLang = params?.get("lang");
  const initialLocale =
    rawLang === "en" ||
    rawLang === "ja" ||
    rawLang === "fr" ||
    rawLang === "es" ||
    rawLang === "zh-CN" ||
    rawLang === "zh-TW" ||
    rawLang === "system"
      ? rawLang
      : rawLang === "zh"
        ? "zh-CN"
        : rawLang === "tw" || rawLang === "zh-tw" || rawLang === "zh-Hant"
          ? "zh-TW"
          : "system";
  let settings = {
    writeMode: {
      value: "approval",
      source: "default",
      envVar: "AVW_DESKTOP_WRITE_MODE",
      envValue: null,
      note: "来自默认值（确认后写）：文件写入必须经提案确认。",
    },
    themeMode: "dark",
    localeMode: initialLocale,
    externalFfmpegPath: null,
    defaultWorkspaceDir: null,
    generationExtension: {
      enabled: false,
      provider: "dreamina",
      dreaminaCliPath: null,
      dreaminaProfile: "default",
      libtvAccountBaseUrl: "https://api2.liblib.art",
      libtvCanvasBaseUrl: "https://api.liblib.tv",
      libtvCanvasId: null,
      libtvAllowInsecureLocalHttp: false,
      libtvCredentialsConfigured: false,
    },
    savedAt: null,
    storage: { persistent: false },
    notes: [],
  };
  const bridge: Pick<DesktopBridge, "apiRequest" | "selectDirectory" | "getStatus"> = {
    apiRequest: async (method, path, body): Promise<ApiRequestResult> => {
      if (method === "GET" && path === "/api/settings") return ok(settings);
      if (method === "PUT" && path === "/api/settings") {
        const patch = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
        if (typeof patch.themeMode === "string") settings = { ...settings, themeMode: patch.themeMode };
        if (typeof patch.localeMode === "string") settings = { ...settings, localeMode: patch.localeMode };
        if (typeof patch.writeMode === "string") {
          settings = { ...settings, writeMode: { ...settings.writeMode, value: patch.writeMode, source: "settings" } };
        }
        return ok(settings);
      }
      if (method === "GET" && path === "/api/settings/write-mode") {
        return ok({ mode: settings.writeMode.value, source: settings.writeMode.source, envVar: settings.writeMode.envVar });
      }
      if (method === "POST" && (path === "/api/project/open" || path === "/api/project/refresh")) return ok(SUMMARY);
      if (method === "GET" && path === "/api/project/refresh") return ok(SUMMARY);
      if (method === "GET" && path === "/api/project/overview") return ok(OVERVIEW);
      if (method === "GET" && path === "/api/project/overview-dashboard") {
        return ok({
          projectName: SUMMARY.projectName,
          logline: OVERVIEW.logline,
          sceneCount: 2,
          shotCount: 3,
          totalDurationSec: 28,
          keyframes: { ready: 2, total: 3 },
          videos: { ready: 1, total: 3 },
          workflowProfile: "standard",
          keyframeMode: "on_demand",
          maxShotSeconds: 30,
          promptLintSummary: { errorCount: 0, warningCount: 0, items: [] },
          freshnessSummary: { staleCount: 0, items: [] },
          steps: [
            { index: 1, key: "planning", title: "策划与剧本", status: "done", statusText: "已完成", route: "planning" },
            { index: 2, key: "settings", title: "世界设定", status: "done", statusText: "已完成", route: "settings" },
            { index: 3, key: "storyboard", title: "分镜与镜头", status: "done", statusText: "3 镜头", route: "storyboard" },
            { index: 4, key: "images", title: "关键帧生成", status: "active", statusText: "2/3", route: "images" },
            { index: 5, key: "videos", title: "视频生成", status: "idle", statusText: "1/3", route: "videos" },
            { index: 6, key: "production", title: "成片制作与导出", status: "idle", statusText: "未开始", route: "production" },
            { index: 7, key: "publish", title: "发布物料", status: "idle", statusText: "未开始", route: "publish" },
          ],
          nextAction: { route: "generation", label: "去暗房选片" },
          todos: [
            {
              id: "todo-kf-001",
              kind: "media",
              title: "开场推门 · 关键帧待选片",
              summary: "1 张候选图等你看",
              locateLabel: "第 1 镜",
              sceneId: "scene-001",
              shotId: "shot-001",
              route: "generation",
              severity: "normal",
            },
            {
              id: "todo-vid-003",
              kind: "media",
              title: "雾中街景 · 待补关键帧",
              summary: "尚未生成关键帧",
              locateLabel: "第 3 镜",
              sceneId: "scene-001",
              shotId: "shot-003",
              route: "images",
              severity: "normal",
            },
          ],
          scenes: [
            {
              sceneId: "scene-001",
              number: 1,
              title: "开市清晨",
              readyUnits: 3,
              totalUnits: 6,
              readyPct: 50,
              shots: [
                { shotId: "shot-001", number: 1, name: "开场推门", durationSec: 10, kf: "pending", vid: "ok", todoCount: 1 },
                { shotId: "shot-002", number: 2, name: "热气特写", durationSec: 8, kf: "ok", vid: "todo", todoCount: 0 },
                { shotId: "shot-003", number: 3, name: "雾中街景", durationSec: 10, kf: "todo", vid: "todo", todoCount: 1 },
              ],
            },
          ],
        });
      }
      if (method === "POST" && path === "/api/project/auto-health-check") {
        return ok({
          checkedAt: new Date().toISOString(),
          writeMode: settings.writeMode.value,
          ok: true,
          issueCount: 0,
          issues: [],
          repaired: [],
        });
      }
      if (method === "GET" && path === "/api/project/media-status") return ok(MEDIA);
      if (method === "GET" && path === "/api/tasks") return ok({ tasks: TASKS });
      if (method === "GET" && (path === "/api/proposals" || path.startsWith("/api/proposals?"))) return ok({ proposals: [] });
      if (method === "GET" && path.startsWith("/api/review/external/queue")) {
        return ok({ batches: [], totalPendingCount: 0, totalResolvedCount: 0, archivedCount: 0, baselineInitialized: true });
      }
      if (method === "GET" && path === "/api/health-check/latest") return ok(HEALTH_SUMMARY);
      if (method === "GET" && path === "/api/diagnostics/preview") {
        return ok({ ok: true, fileName: "cranefilm-diag-demo.zip", generatedAt: new Date().toISOString(), entries: [], checks: [] });
      }
      if (method === "GET" && path === "/api/about") {
        return ok({
          appName: "CraneFilm",
          version: "0.1.0",
          ffmpegNotice: "This software uses libraries from the FFmpeg project under the LGPLv2.1.",
          ffmpegNoticeZh: "本软件依据 LGPLv2.1 开源协议使用 FFmpeg 项目共享库。",
          isolationLayers: [],
          ffmpeg: { mode: "bundled-lgpl", available: true, source: "bundled", configuredPath: null, activeLabel: "bundled", fontsAvailable: true, message: "ok" },
          licenses: [],
        });
      }
      return { status: 200, body: { ok: false, error: { code: "service-unreachable", message: "演示桩未配置该端点" } } };
    },
    selectDirectory: async (): Promise<string | null> => SUMMARY.projectRoot,
    getStatus: async () => ({ health: { ok: true } }),
  };
  window.desktop = bridge as unknown as DesktopBridge;
  console.info("[demo] 已装演示桥桩：夹具数据驱动，?demo=1 生效。");
}
