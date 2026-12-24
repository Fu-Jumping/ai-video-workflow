// @vitest-environment jsdom
// Wave 2A 前端核心页面组件测试：
// - OverviewPage：顶部紧凑工具栏 + 静默体检微标弹窗 + 项目配置入口 + Hero KPI + 严格 7 步链 + 双栏筛选定位跳转；
// - GenerationPage：三栏暗房选片台（设定+关键帧+视频统一选片、4态审核、视频步进、并排对比、全屏灯箱键盘切图）、
//   任务模式（5段进度轨 + 三类失败恢复 + 待续做清单）、右侧详情/账本并列对照与导出 CSV、两步自动汇总批量生成弹窗。
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { consumeSettingEntityHandoff } from "../../src/ui/lib/overview-generation-client.js";
import { navigate } from "../../src/ui/lib/router.js";
import { GenerationPage } from "../../src/ui/pages/generation-page.js";
import { OverviewPage } from "../../src/ui/pages/overview-page.js";
import { errorBody, installDesktopStub, okBody, resetUiState } from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

const PROJECT_SUMMARY = {
  projectName: "晨光小铺测试集",
  projectRoot: "/workspace/demo-project",
  mode: "content-tree" as const,
  formatVersion: 1,
  contentRootExists: true,
  overviewTables: {},
  scenes: [],
  shotCount: 2,
};

function makeDashboardFixture() {
  return {
    projectName: "晨光小铺测试集",
    logline: "一位早点摊主在清晨光影中守护老街。",
    sceneCount: 2,
    shotCount: 2,
    totalDurationSec: 15,
    keyframes: { ready: 1, total: 2 },
    videos: { ready: 0, total: 2 },
    steps: [
      { index: 1, key: "planning", title: "策划与剧本", status: "done", statusText: "已完成", route: "planning" },
      { index: 2, key: "settings", title: "世界设定", status: "done", statusText: "2/2 定妆", route: "settings" },
      { index: 3, key: "storyboard", title: "分镜脚本", status: "done", statusText: "2场 2镜", route: "storyboard" },
      { index: 4, key: "images", title: "图片提示词", status: "active", statusText: "1/2", route: "images" },
      { index: 5, key: "videos", title: "视频提示词", status: "active", statusText: "0/2", route: "videos" },
      { index: 6, key: "production", title: "成片制作与导出", status: "idle", statusText: "未开始", route: "production" },
      { index: 7, key: "publish", title: "发布物料", status: "idle", statusText: "未开始", route: "publish" },
    ],
    nextAction: { route: "generation", label: "去暗房选片", params: { tab: "pick" } },
    todos: [
      {
        id: "proposal:p1",
        kind: "proposal",
        title: "待确认修改提案",
        summary: "开场台词节奏微调（影响 1 处内容）",
        sceneId: "scene-001",
        shotId: "shot-001",
        route: "review",
        params: { proposal: "p1" },
        severity: "high",
      },
      {
        id: "media:m1",
        kind: "media",
        title: "已生成素材待选片",
        summary: "开场推门 · 有 1 张关键帧等待选用",
        sceneId: "scene-001",
        shotId: "shot-001",
        route: "generation",
        params: { tab: "pick", shot: "shot-001" },
        severity: "normal",
      },
      {
        id: "sync:s1",
        kind: "sync",
        title: "镜头画面需要重看核对",
        summary: "热气特写 · 上游参考变动，建议复核画面",
        sceneId: "scene-002",
        shotId: "shot-002",
        route: "generation",
        params: { tab: "pick", shot: "shot-002" },
        severity: "high",
      },
    ],
    scenes: [
      {
        sceneId: "scene-001",
        number: 1,
        title: "早市开张",
        readyUnits: 1,
        totalUnits: 2,
        readyPct: 50,
        shots: [
          { shotId: "shot-001", number: 1, name: "开场推门", durationSec: 10, kf: "ok", vid: "pending", todoCount: 1 },
        ],
      },
      {
        sceneId: "scene-002",
        number: 2,
        title: "窗边晨光",
        readyUnits: 0,
        totalUnits: 2,
        readyPct: 0,
        shots: [
          { shotId: "shot-002", number: 2, name: "热气特写", durationSec: 5, kf: "sync", vid: "todo", todoCount: 2 },
        ],
      },
    ],
  };
}

function makePickingQueueFixture() {
  return {
    derivedAt: "2026-12-09T00:00:00.000Z",
    counts: { total: 3, unpicked: 2, setting: 1, keyframe: 1, video: 1, selected: 1, upstreamChanged: 1 },
    items: [
      {
        entryKey: "character:chr-aaaaaaaaaaaaaaaaaaaaaaaa/foundation",
        identityKey: "character:chr-aaaaaaaaaaaaaaaaaaaaaaaa/foundation",
        kindGroup: "setting",
        category: "character",
        categoryLabel: "角色",
        objectId: "chr-aaaaaaaaaaaaaaaaaaaaaaaa",
        objectLabel: "沈清 · 基底图",
        purpose: "foundation",
        purposeLabel: "基底定妆图",
        settingId: "chr-aaaaaaaaaaaaaaaaaaaaaaaa",
        settingKind: "foundation",
        displayName: "沈清基底",
        mediaType: "image",
        aspect: "16:9",
        model: "lib-image-2.6-s",
        prompt: "年轻女摊主正面半身像，清晨暖光",
        references: [],
        hasSelection: true,
        allReady: false,
        needsPick: true,
        upstreamChanged: false,
        selectedCandidate: { version: 1, candidate: 1, fileName: "char_v1_c1.png", relativePath: "outputs/settings/char_v1_c1.png" },
        candidates: [
          {
            version: 1,
            candidate: 1,
            fileName: "char_v1_c1.png",
            relativePath: "outputs/settings/char_v1_c1.png",
            fileFound: true,
            selected: true,
            primary: true,
            humanState: "waiting",
            humanStateLabel: "等你看",
            reviewStatusLabel: "未审",
            platformStatus: "completed",
            downloadStatus: "downloaded",
          },
          {
            version: 1,
            candidate: 2,
            fileName: "char_v1_c2.png",
            relativePath: "outputs/settings/char_v1_c2.png",
            fileFound: true,
            selected: false,
            primary: false,
            humanState: "waiting",
            humanStateLabel: "等你看",
            reviewStatusLabel: "未审",
            platformStatus: "completed",
            downloadStatus: "downloaded",
          },
        ],
        jumpRoute: "settings",
        jumpParams: { view: "chr-aaaaaaaaaaaaaaaaaaaaaaaa" },
      },
      {
        entryKey: "keyframe:shot-001/keyframe-01",
        identityKey: "keyframe:shot-001/keyframe-01",
        kindGroup: "keyframe",
        category: "keyframe",
        categoryLabel: "关键帧",
        objectId: "shot-001",
        objectLabel: "开场推门 · 关键帧 01",
        purpose: "keyframe-01",
        purposeLabel: "关键帧 01",
        sceneId: "scene-001",
        shotId: "shot-001",
        displayName: "开场推门关键帧",
        mediaType: "image",
        aspect: "16:9",
        model: "lib-image-2.6-s",
        prompt: "推门晨光构图",
        references: [{ label: "沈清三视图", path: "assets/ref.png", version: "当前" }],
        hasSelection: true,
        allReady: true,
        needsPick: false,
        upstreamChanged: true,
        upstreamReason: "上游设定或分镜已变化，建议重看核对",
        selectedCandidate: { version: 1, candidate: 1, fileName: "kf_v1_c1.png", relativePath: "outputs/shots/kf_v1_c1.png" },
        candidates: [
          {
            version: 1,
            candidate: 1,
            fileName: "kf_v1_c1.png",
            relativePath: "outputs/shots/kf_v1_c1.png",
            fileFound: true,
            selected: true,
            primary: true,
            humanState: "accepted",
            humanStateLabel: "你已接受",
            reviewStatusLabel: "已审可用",
            platformStatus: "completed",
            downloadStatus: "downloaded",
          },
        ],
        jumpRoute: "images",
        jumpParams: { shot: "shot-001" },
      },
      {
        entryKey: "video:shot-002/视频",
        identityKey: "video:shot-002/视频",
        kindGroup: "video",
        category: "video",
        categoryLabel: "视频",
        objectId: "shot-002",
        objectLabel: "热气特写 · 视频",
        purpose: "视频",
        purposeLabel: "镜头视频",
        sceneId: "scene-002",
        shotId: "shot-002",
        displayName: "热气特写视频",
        mediaType: "video",
        durationSec: 5,
        model: "star-video2.5",
        prompt: "蒸汽上升慢镜头",
        references: [],
        hasSelection: true,
        allReady: false,
        needsPick: true,
        upstreamChanged: false,
        selectedCandidate: { version: 1, candidate: 1, fileName: "vid_v1_c1.mp4", relativePath: "outputs/shots/vid_v1_c1.mp4" },
        candidates: [
          {
            version: 1,
            candidate: 1,
            fileName: "vid_v1_c1.mp4",
            relativePath: "outputs/shots/vid_v1_c1.mp4",
            fileFound: true,
            selected: true,
            primary: true,
            humanState: "waiting",
            humanStateLabel: "等你看",
            reviewStatusLabel: "未审",
            platformStatus: "completed",
            downloadStatus: "downloaded",
          },
        ],
        jumpRoute: "videos",
        jumpParams: { shot: "shot-002" },
      },
    ],
  };
}

describe("Wave 2A 总览与暗房选片台界面", () => {
  beforeEach(() => {
    resetUiState();
    installZeroExternalProbe();
    setOpenSummary(PROJECT_SUMMARY);
    window.location.hash = "#/overview";
  });

  afterEach(() => {
    try {
      expectNoExternalCalls();
    } finally {
      cleanup();
      resetUiState();
      restoreZeroExternalProbe();
    }
  });

  it("OverviewPage 呈现静默体检、Hero KPI、严格 7 步进度链、待办筛选与场次高亮定位", async () => {
    const user = userEvent.setup();
    const dashboard = makeDashboardFixture();

    installDesktopStub({
      apiRequest: vi.fn(async (method: string, route: string) => {
        if (method === "GET" && route === "/api/project/overview-dashboard") return okBody(dashboard);
        if (method === "POST" && route === "/api/project/auto-health-check") {
          return okBody({
            checkedAt: "2026-12-09T00:00:00.000Z",
            writeMode: "approval",
            autoFixedCount: 1,
            remainingIssueCount: 0,
            status: "fixed",
            summaryText: "已自动补齐 1 项内部索引",
            details: {
              issues: [],
              autoFixedItems: ["补齐索引汇总（00_镜头总表.md）"],
              warnings: [],
              snapshotRelPath: ".cranefilm/snapshots/auto-health-test",
            },
          });
        }
        return okBody({ steps: [], pendingReviewCount: 0, activeTaskCount: 0, failedTaskCount: 0 });
      }),
    });

    render(<OverviewPage />);

    expect(await screen.findByTestId("overview-project-name")).toHaveTextContent("晨光小铺测试集");
    const heroSpec = screen.getByTestId("overview-hero-spec");
    expect(heroSpec).toHaveTextContent("2 场");
    expect(heroSpec).toHaveTextContent("15s");
    expect(screen.getByTestId("overview-health-badge")).toHaveTextContent("已自动补齐 1 项内部索引");

    // 严格 7 步（不含第 8 步或生产清单）
    const chain = screen.getByTestId("overview-step-chain");
    const stepButtons = within(chain).getAllByRole("button");
    expect(stepButtons).toHaveLength(7);
    expect(chain).not.toHaveTextContent("配音");
    expect(chain).not.toHaveTextContent("生产清单");

    // 无 .md 或原始 ID 泄露在待处理卡片正文
    const todoList = screen.getByTestId("overview-todo-list");
    expect(todoList).not.toHaveTextContent(".md");
    expect(todoList).not.toHaveTextContent("chr-");

    // 筛选“改词”
    await user.click(screen.getByTestId("overview-todo-filter-proposal"));
    expect(within(todoList).getAllByTestId("overview-todo-item")).toHaveLength(1);

    // 切回全部并点击定位 -> 右侧场次与镜头高亮 .focus-flash
    await user.click(screen.getByTestId("overview-todo-filter-all"));
    await user.click(screen.getByTestId("overview-collapse-all-scenes"));
    expect(screen.getByTestId("overview-scene-toggle-scene-001")).toHaveAttribute("aria-expanded", "false");

    await user.click(screen.getByTestId("todo-locate-media:m1"));
    const shotRow = await screen.findByTestId("overview-shot-shot-001");
    expect(shotRow.className).toContain("is-highlighted");

    // 点开静默体检技术明细弹窗
    await user.click(screen.getByTestId("overview-health-badge"));
    expect(await screen.findByTestId("overview-health-dialog")).toHaveTextContent("补齐索引汇总");
    fireEvent.keyDown(document.activeElement ?? document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("overview-health-dialog")).not.toBeInTheDocument());

    // 通过“更多”菜单进入项目配置
    await user.click(screen.getByTestId("overview-more-btn"));
    await user.click(screen.getByTestId("overview-more-config"));
    expect(window.location.hash).toBe("#/project-config");
  });

  it("GenerationPage 支持设定+关键帧+视频统一选片、四态审核、视频步进、并排对比与全屏灯箱键盘切图", async () => {
    const user = userEvent.setup();
    navigate("generation");

    const apiCalls: Array<{ method: string; route: string; body?: unknown }> = [];
    installDesktopStub({
      apiRequest: vi.fn(async (method: string, route: string, body?: unknown) => {
        apiCalls.push({ method, route, body });
        if (method === "GET" && route === "/api/generation/picking-queue") return okBody(makePickingQueueFixture());
        if (method === "GET" && route === "/api/tasks") return okBody({ tasks: [] });
        if (method === "GET" && route === "/api/generation/continuations") return okBody({ continuations: [] });
        if (method === "GET" && route === "/api/generation/ledger") {
          return okBody({
            rows: [],
            summary: { count: 0, estimatedAmount: 0, simulatedAmount: 0, unknownCount: 0 },
            byShot: {},
            byType: {},
            costKind: "simulated",
          });
        }
        if (method === "GET" && route === "/api/generation/platform-status") {
          return okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "模拟" });
        }
        if (method === "POST" && route === "/api/media/select") return okBody({ candidate: {} });
        if (method === "POST" && route === "/api/media/review") return okBody({ candidate: {} });
        return okBody({});
      }),
    });

    render(<GenerationPage />);

    // 默认进入待选片，左栏显示设定 + 关键帧 + 视频共 3 项
    expect(await screen.findByTestId("gen-stage-title")).toHaveTextContent("沈清 · 基底图");
    expect(screen.getByTestId("gen-hero-image")).toHaveAttribute("src", expect.stringContaining("char_v1_c1.png"));

    // 全屏灯箱支持 ArrowRight 切到候选 2 并 Escape 关闭
    await user.click(screen.getByTestId("gen-open-lightbox"));
    const lightbox = await screen.findByTestId("gen-lightbox");
    expect(lightbox).toHaveTextContent("v1 候选 1");
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(lightbox).toHaveTextContent("v1 候选 2");
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("gen-lightbox")).not.toBeInTheDocument());

    // 点击并排对比 -> 呈现所有候选网格
    await user.click(screen.getByTestId("gen-compare-toggle"));
    expect(screen.getByTestId("gen-compare-grid")).toBeInTheDocument();
    await user.click(screen.getByTestId("gen-compare-toggle"));

    // 选用设定图（携带 settingId）
    await user.click(screen.getByTestId("gen-pick-select"));
    await waitFor(() => {
      const selCall = apiCalls.find((c) => c.route === "/api/media/select");
      expect(selCall?.body).toMatchObject({
        settingId: "chr-aaaaaaaaaaaaaaaaaaaaaaaa",
        identityKey: "character:chr-aaaaaaaaaaaaaaaaaaaaaaaa/foundation",
        version: 1,
        candidate: 2,
      });
    });

    // 切到关键帧条目 -> 显示上游参考变更提示与“要重看”按钮
    await user.click(screen.getByTestId("gen-pick-item-keyframe:shot-001/keyframe-01"));
    expect(await screen.findByTestId("gen-upstream-banner")).toHaveTextContent("上游设定或分镜已变化");
    await user.click(screen.getByTestId("gen-review-recheck"));
    await waitFor(() => {
      const revCall = apiCalls.find((c) => c.route === "/api/media/review");
      expect(revCall?.body).toMatchObject({
        shotId: "shot-001",
        decision: "needs-recheck",
      });
    });

    // 切到视频条目 -> 渲染真实 <video> 与播控步进按钮（V5-P1：类别筛选由左栏分组树承担）
    await user.click(screen.getByTestId("gen-pick-item-video:shot-002/视频"));
    const videoEl = await screen.findByTestId("gen-hero-video") as HTMLVideoElement;
    expect(videoEl.tagName).toBe("VIDEO");
    await user.click(screen.getByTestId("gen-video-next-frame"));
    expect(videoEl.currentTime).toBeCloseTo(1 / 24, 3);
  });

  it("GenerationPage 任务模式、失败恢复、账本并列对照与两步自动汇总批量弹窗（走法 1 与走法 2）完整链路", async () => {
    const user = userEvent.setup();
    navigate("generation");

    const refSha = "a".repeat(64);
    const apiCalls: Array<{ method: string; route: string; body?: any }> = [];
    const failedTask = {
      id: "task-dl-fail",
      type: "generation",
      state: "finished",
      flags: [],
      lifecycleState: "failed",
      failureClass: "local-save-failed",
      generation: {
        batchId: "b-1",
        snapshotFingerprint: "f".repeat(64),
        itemIndex: 0,
        ordinal: 1,
        item: {
          objectId: "shot-001",
          category: "keyframe",
          purpose: "keyframe-01",
          prompt: "推门阳光",
          count: 1,
          platform: "libtv",
          model: "lib-image-2.6-s",
          scenario: "success",
          references: [],
        },
        estimatedAmount: 8,
        concurrencyLimit: 2,
      },
      stages: [
        { name: "prepare", status: "done" },
        { name: "submit", status: "done" },
        { name: "generate", status: "done" },
        { name: "download", status: "failed" },
      ],
      result: { ok: false, error: { code: "download-failed", message: "本地落盘失败", failureClass: "local-save-failed" } },
      createdAt: "2026-12-09T00:00:00.000Z",
      updatedAt: "2026-12-09T00:00:00.000Z",
    };

    installDesktopStub({
      apiRequest: vi.fn(async (method: string, route: string, body?: any) => {
        apiCalls.push({ method, route, body });
        if (method === "GET" && route === "/api/generation/picking-queue") {
          return okBody({ derivedAt: "2026-12-09T00:00:00.000Z", counts: { total: 0, unpicked: 0, setting: 0, keyframe: 0, video: 0, selected: 0, upstreamChanged: 0 }, items: [] });
        }
        if (method === "GET" && route === "/api/tasks") return okBody({ tasks: [failedTask] });
        if (method === "GET" && route === "/api/generation/continuations") {
          return okBody({
            continuations: [{
              batchId: "cont-batch-1",
              mode: "first-two",
              status: "active",
              authorizedBy: "创作者",
              initiator: "creator",
              totalCount: 4,
              enqueuedTaskIds: ["t1", "t2"],
              remainingItems: [
                { objectId: "shot-003", category: "keyframe", purpose: "keyframe-01", prompt: "剩余1", count: 1, platform: "mock", model: "lib-image-2.6-s", scenario: "success", references: [] },
                { objectId: "shot-004", category: "keyframe", purpose: "keyframe-01", prompt: "剩余2", count: 1, platform: "mock", model: "lib-image-2.6-s", scenario: "success", references: [] },
              ],
              concurrencyLimit: 2,
              createdAt: "2026-12-09T00:00:00.000Z",
              updatedAt: "2026-12-09T00:00:00.000Z",
            }],
          });
        }
        if (method === "GET" && route === "/api/generation/ledger") {
          return okBody({
            rows: [
              {
                taskId: "task-dl-fail",
                batchId: "b-1",
                snapshotFingerprint: "f".repeat(64),
                objectId: "shot-001",
                category: "keyframe",
                authorizedBy: "创作者",
                platform: "libtv",
                model: "lib-image-2.6-s",
                status: "failed",
                costKind: "estimated",
                estimatedAmount: 8,
                simulatedAmount: 0,
                actualCredits: 6,
                settlement: "actual",
                at: "2026-12-09T00:00:00.000Z",
              },
            ],
            summary: {
              count: 1,
              estimatedAmount: 8,
              simulatedAmount: 0,
              realEstimatedAmount: 8,
              realActualCreditsTotal: 6,
              actualCreditsTotal: 6,
              unknownCount: 0,
            },
            byShot: { "shot-001": { count: 1, estimatedAmount: 8, simulatedAmount: 0, actualCreditsTotal: 6, unknownCount: 0 } },
            byType: { keyframe: { count: 1, estimatedAmount: 8, simulatedAmount: 0, actualCreditsTotal: 6, unknownCount: 0 } },
            costKind: "estimated",
            pricingUpdatedAt: "2026-12-09",
          });
        }
        if (method === "GET" && route === "/api/generation/ledger/export") {
          return okBody({ fileName: "ledger.csv", mimeType: "text/csv", content: "taskId,estimated\ntask-dl-fail,8\n" });
        }
        if (method === "GET" && route === "/api/generation/platform-status") {
          return okBody({ activePlatform: "libtv", effectivePlatform: "libtv", libtvReady: true, configured: true, message: "LibTV 已连接" });
        }
        if (method === "GET" && route === "/api/generation/catalog") {
          return okBody({
            checkedAt: "2026-12-09T00:00:00.000Z",
            activePlatform: "libtv",
            effectivePlatform: "libtv",
            libtvReady: true,
            pricingUpdatedAt: "2026-12-09",
            defaultImageModel: "lib-image-2.6-s",
            defaultVideoModel: "star-video2.5",
            summary: { total: 2, setting: 0, keyframe: 1, video: 1, missing: 2, needsRecheck: 0, unreviewed: 0 },
            items: [
              {
                catalogKey: "keyframe:shot-001/keyframe-01",
                kindGroup: "keyframe",
                category: "keyframe",
                objectId: "shot-001",
                objectLabel: "开场推门 · 关键帧 01",
                purpose: "keyframe-01",
                purposeLabel: "关键帧 01",
                shotId: "shot-001",
                prompt: "清晨推门阳光构图，保留 {{Image 1}} 穿搭",
                promptSummary: "清晨推门阳光构图，保留 {{Image 1}} 穿搭",
                promptReady: true,
                references: [{ path: "assets/library/references/ref.png", version: "1", sha256: refSha, label: "沈清定妆" }],
                model: "lib-image-2.6-s",
                aspect: "16:9",
                count: 1,
                estimatedCredits: 6,
                status: "missing",
                statusLabel: "缺关键帧",
                hasActiveTask: false,
                hasUnpickedCandidates: false,
                unpickedCandidateCount: 0,
                defaultSelected: true,
                route: "images",
              },
              {
                catalogKey: "video:shot-002/视频",
                kindGroup: "video",
                category: "video",
                objectId: "shot-002",
                objectLabel: "热气特写 · 镜头视频",
                purpose: "视频",
                purposeLabel: "镜头视频",
                shotId: "shot-002",
                prompt: "热气升腾慢镜头",
                promptSummary: "热气升腾慢镜头",
                promptReady: true,
                references: [],
                model: "star-video2.5",
                aspect: "16:9",
                duration: "5",
                count: 1,
                estimatedCredits: 25,
                status: "missing",
                statusLabel: "缺镜头视频",
                hasActiveTask: false,
                hasUnpickedCandidates: false,
                unpickedCandidateCount: 0,
                keyframeGatePassed: true,
                defaultSelected: true,
                route: "videos",
              },
            ],
          });
        }
        if (method === "POST" && route === "/api/generation/batches/prepare") {
          return okBody({
            id: "snap-1",
            createdAt: "2026-12-09T00:00:00.000Z",
            fingerprint: "e".repeat(64),
            items: body.items.map((item: any) => ({ ...item, platform: "libtv" })),
            totalCount: body.items.length,
            estimatedAmount: 31,
            pricingUpdatedAt: "2026-12-09",
            batchLimit: 50,
            concurrencyLimit: body.concurrencyLimit,
            costKind: "estimated",
            costDescription: "LibTV 按表估算 31 点，实际以平台实扣为准",
          });
        }
        if (method === "POST" && route === "/api/generation/continuations/execute") {
          return okBody({ mode: "first-two", batchId: "cont-new", tasks: [failedTask], continuation: null });
        }
        if (method === "POST" && route === "/api/tasks/task-dl-fail/redownload") return okBody(failedTask);
        if (method === "POST" && route === "/api/generation/continuations/cont-batch-1/action") return okBody({ continuation: {}, tasks: [] });
        return okBody({});
      }),
    });

    render(<GenerationPage />);

    // 切到任务模式，检查 5 段进度轨与“0 费用重下”按钮
    await user.click(await screen.findByTestId("gen-mode-tasks"));
    const stageRail = await screen.findByTestId("gen-task-stage-rail");
    expect(stageRail.children).toHaveLength(5);
    await user.click(screen.getByTestId("gen-task-redownload"));
    await waitFor(() => expect(apiCalls.some((c) => c.route === "/api/tasks/task-dl-fail/redownload")).toBe(true));

    // 切到右栏账本页签 -> 并列展示按表估算点数 vs 平台实际扣费 & 导出 CSV
    await user.click(screen.getByTestId("gen-inspector-tab-ledger"));
    expect(screen.getByTestId("gen-ledger-estimated-col")).toHaveTextContent("8 点");
    expect(screen.getByTestId("gen-ledger-actual-col")).toHaveTextContent("6 点");
    await user.click(screen.getByTestId("gen-ledger-export"));
    expect(await screen.findByTestId("gen-ledger-csv-receipt")).toHaveTextContent("ledger.csv");
  });

  it("总览页默认仅展开前 2 场、第 4 张 KPI 无进度条，且跨页跳转异步回选对应镜头与设定实体", async () => {
    const user = userEvent.setup();
    const dashboard3Scenes = {
      ...makeDashboardFixture(),
      sceneCount: 3,
      shotCount: 3,
      scenes: [
        ...makeDashboardFixture().scenes,
        {
          sceneId: "scene-003",
          number: 3,
          title: "夜色收摊",
          readyUnits: 0,
          totalUnits: 2,
          readyPct: 0,
          shots: [{ shotId: "shot-003", number: 3, name: "灯火阑珊", durationSec: 6, kf: "todo", vid: "todo", todoCount: 2 }],
        },
      ],
    };
    installDesktopStub({
      apiRequest: vi.fn(async (method: string, route: string) => {
        if (method === "GET" && route === "/api/project/overview-dashboard") return okBody(dashboard3Scenes);
        if (method === "POST" && route === "/api/project/auto-health-check") {
          return okBody({
            checkedAt: "2026-12-09T00:00:00.000Z",
            writeMode: "approval",
            autoFixedCount: 0,
            remainingIssueCount: 0,
            status: "ok",
            summaryText: "项目结构正常",
            details: { issues: [], autoFixedItems: [], warnings: [] },
          });
        }
        return okBody({ steps: [], pendingReviewCount: 0, activeTaskCount: 0, failedTaskCount: 0 });
      }),
    });

    const ov = render(<OverviewPage />);
    expect(await screen.findByTestId("overview-shot-shot-001")).toBeInTheDocument();
    expect(screen.getByTestId("overview-shot-shot-002")).toBeInTheDocument();
    // 第 3 场默认收起（原型只自动展开前两场），第 4 张待处理 KPI 无进度条
    expect(screen.getByTestId("overview-scene-toggle-scene-003")).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByTestId("overview-shot-shot-003").closest(".scene-shots")).toHaveAttribute("inert");
    expect(screen.getByTestId("overview-kpi-todos").querySelector(".kpi-bar-fill")).toBeNull();

    await user.click(screen.getByTestId("overview-toggle-all-scenes"));
    await waitFor(() => expect(screen.getByTestId("overview-scene-toggle-scene-003")).toHaveAttribute("aria-expanded", "true"));
    expect(screen.getByTestId("overview-shot-shot-003").closest(".scene-shots")).not.toHaveAttribute("inert");

    // 从总览点“去处理”跳转到生成页（目标 shot-002），卸载总览并延迟返回 picking-queue 验证异步仍保持选中
    await user.click(screen.getByTestId("todo-go-sync:s1"));
    expect(window.location.hash).toBe("#/generation");
    ov.unmount();

    let resolveQueue: ((res: ReturnType<typeof okBody>) => void) | null = null;
    installDesktopStub({
      apiRequest: vi.fn(async (method: string, route: string) => {
        if (method === "GET" && route === "/api/generation/picking-queue") {
          return await new Promise<ReturnType<typeof okBody>>((r) => {
            resolveQueue = r;
          });
        }
        if (method === "GET" && route === "/api/tasks") return okBody({ tasks: [] });
        if (method === "GET" && route === "/api/generation/continuations") return okBody({ continuations: [] });
        if (method === "GET" && route === "/api/generation/ledger") {
          return okBody({
            rows: [],
            summary: { count: 0, estimatedAmount: 0, simulatedAmount: 0, realEstimatedAmount: 0, unknownCount: 0 },
            byShot: {},
            byType: {},
            costKind: "simulated",
          });
        }
        if (method === "GET" && route === "/api/generation/platform-status") {
          return okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "模拟" });
        }
        return okBody({});
      }),
    });

    render(<GenerationPage />);
    await waitFor(() => expect(resolveQueue).not.toBeNull());
    resolveQueue!(okBody(makePickingQueueFixture()));
    expect(await screen.findByTestId("gen-stage-title")).toHaveTextContent("热气特写 · 视频");

    // 切回设定项并点“去第2步设定”，验证设定实体交接暂存
    await user.click(screen.getByTestId("gen-pick-filter-all"));
    await user.click(screen.getByTestId("gen-pick-item-character:chr-aaaaaaaaaaaaaaaaaaaaaaaa/foundation"));
    await user.click(screen.getByRole("button", { name: "第 2 步" }));
    expect(window.location.hash).toBe("#/settings");
    expect(consumeSettingEntityHandoff()).toBe("chr-aaaaaaaaaaaaaaaaaaaaaaaa");
  });

  it("暗房对比4按钮/灯箱提示词审核/已淘汰开关/视频进度滑块/批量改模重算且清理旧modeType/续做刷新提示词/not-open跳页", async () => {
    const user = userEvent.setup();
    navigate("generation");

    const apiCalls: Array<{ method: string; route: string; body?: any }> = [];
    const queue = makePickingQueueFixture();
    // 给设定项加第 3 个已淘汰候选，验证默认隐藏与切换显隐
    queue.items[0]!.candidates.push({
      version: 1,
      candidate: 3,
      fileName: "char_v1_c3_rejected.png",
      relativePath: "outputs/settings/char_v1_c3_rejected.png",
      fileFound: true,
      selected: false,
      primary: false,
      humanState: "rejected",
      humanStateLabel: "已淘汰",
      reviewStatusLabel: "不采用",
      platformStatus: "completed",
      downloadStatus: "downloaded",
    });

    installDesktopStub({
      apiRequest: vi.fn(async (method: string, route: string, body?: any) => {
        apiCalls.push({ method, route, body });
        if (method === "GET" && route === "/api/generation/picking-queue") return okBody(queue);
        if (method === "GET" && route === "/api/tasks") return okBody({ tasks: [] });
        if (method === "GET" && route === "/api/generation/continuations") {
          return okBody({
            continuations: [{
              batchId: "cont-paused-1",
              mode: "first-two",
              status: "paused-for-prompt-refresh",
              pausedReason: "上游提示词已变更",
              authorizedBy: "原授权人",
              initiator: "creator",
              totalCount: 4,
              enqueuedTaskIds: ["t1", "t2"],
              remainingItems: [{ objectId: "shot-002", category: "keyframe", purpose: "keyframe-01", prompt: "old", count: 1, platform: "mock", model: "lib-image-2.6-s", scenario: "success", references: [] }],
              concurrencyLimit: 2,
              createdAt: "2026-12-09T00:00:00.000Z",
              updatedAt: "2026-12-09T00:00:00.000Z",
            }],
          });
        }
        if (method === "GET" && route === "/api/generation/ledger") {
          return okBody({
            rows: [],
            summary: { count: 0, estimatedAmount: 0, simulatedAmount: 0, realEstimatedAmount: 0, unknownCount: 0 },
            byShot: {},
            byType: {},
            costKind: "simulated",
          });
        }
        if (method === "GET" && route === "/api/generation/platform-status") {
          return okBody({ activePlatform: "libtv", effectivePlatform: "libtv", libtvReady: true, configured: true, message: "LibTV" });
        }
        if (method === "GET" && route === "/api/generation/catalog") {
          return okBody({
            checkedAt: "2026-12-09T00:00:00.000Z",
            activePlatform: "libtv",
            effectivePlatform: "libtv",
            libtvReady: true,
            pricingUpdatedAt: "2026-12-09",
            defaultImageModel: "lib-image-2.6-s",
            defaultVideoModel: "star-video2.5",
            summary: { total: 1, setting: 0, keyframe: 1, video: 0, missing: 1, needsRecheck: 0, unreviewed: 0 },
            items: [{
              catalogKey: "keyframe:shot-001/keyframe-01",
              kindGroup: "keyframe",
              category: "keyframe",
              objectId: "shot-001",
              objectLabel: "开场推门 · 关键帧 01",
              purpose: "keyframe-01",
              purposeLabel: "关键帧 01",
              shotId: "shot-001",
              prompt: "清晨推门阳光构图",
              promptSummary: "清晨推门阳光构图",
              promptReady: true,
              references: [],
              model: "lib-image-2.6-s",
              modeType: "text2image",
              aspect: "16:9",
              count: 1,
              estimatedCredits: 10,
              status: "missing",
              statusLabel: "缺关键帧",
              hasActiveTask: false,
              hasUnpickedCandidates: false,
              unpickedCandidateCount: 0,
              defaultSelected: true,
              route: "images",
            }],
          });
        }
        if (method === "POST" && route === "/api/generation/batches/prepare") {
          return okBody({
            id: "snap-changed",
            createdAt: "2026-12-09T00:00:00.000Z",
            fingerprint: "c".repeat(64),
            items: body.items.map((item: any) => ({ ...item, platform: "libtv" })),
            totalCount: body.items.length,
            estimatedAmount: 4,
            pricingUpdatedAt: "2026-12-09",
            batchLimit: 50,
            concurrencyLimit: body.concurrencyLimit,
            costKind: "estimated",
            costDescription: "估算",
          });
        }
        if (method === "POST" && route === "/api/media/review") return okBody({ candidate: {} });
        if (method === "POST" && route === "/api/generation/continuations/cont-paused-1/action") return okBody({ continuation: {}, tasks: [] });
        return okBody({});
      }),
    });

    render(<GenerationPage />);
    expect(await screen.findByTestId("gen-stage-title")).toHaveTextContent("沈清 · 基底图");

    // 1. 默认隐藏已淘汰，点开开关后显出第 3 候选
    expect(screen.queryByTestId("gen-filmstrip-1-3")).not.toBeInTheDocument();
    await user.click(screen.getByTestId("gen-toggle-rejected"));
    expect(screen.getByTestId("gen-filmstrip-1-3")).toBeInTheDocument();
    await user.click(screen.getByTestId("gen-toggle-rejected"));

    // 2. 并排对比卡片四态按钮齐备，且设定项审查携带 settingId
    await user.click(screen.getByTestId("gen-compare-toggle"));
    expect(screen.getByTestId("gen-compare-accept-1-1")).toBeInTheDocument();
    expect(screen.getByTestId("gen-compare-recheck-1-1")).toBeInTheDocument();
    expect(screen.getByTestId("gen-compare-reject-1-1")).toBeInTheDocument();
    await user.click(screen.getByTestId("gen-compare-recheck-1-1"));
    await waitFor(() => {
      const rev = apiCalls.find((c) => c.route === "/api/media/review");
      expect(rev?.body).toMatchObject({
        settingId: "chr-aaaaaaaaaaaaaaaaaaaaaaaa",
        decision: "needs-recheck",
      });
      expect(rev?.body?.shotId).toBeUndefined();
    });
    await user.click(screen.getByTestId("gen-compare-toggle"));

    // 3. 全屏灯箱展示提示词 + 要重看 / 不采用按钮
    await user.click(screen.getByTestId("gen-open-lightbox"));
    expect(await screen.findByTestId("gen-lightbox-prompt")).toHaveTextContent("年轻女摊主正面半身像");
    expect(screen.getByTestId("gen-lightbox-recheck")).toBeInTheDocument();
    expect(screen.getByTestId("gen-lightbox-rejected")).toBeInTheDocument();
    await user.click(screen.getByTestId("gen-lightbox-close"));

    // 4. 视频进度滑块与同步播放开关
    await user.click(screen.getByTestId("gen-pick-item-video:shot-002/视频"));
    const videoEl = await screen.findByTestId("gen-hero-video") as HTMLVideoElement;
    const rangeInput = screen.getByTestId("gen-video-range");
    fireEvent.change(rangeInput, { target: { value: "2.5" } });
    expect(videoEl.currentTime).toBeCloseTo(2.5, 2);

    // 5. getGenerationPickingQueue 返回 not-open 时立即回打开页
    cleanup();
    installDesktopStub({
      apiRequest: vi.fn(async (_method: string, route: string) => {
        if (route === "/api/generation/picking-queue") return errorBody("not-open", "尚未打开项目");
        if (route === "/api/generation/platform-status") return okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "mock" });
        return okBody({ tasks: [], continuations: [], rows: [], summary: { count: 0, estimatedAmount: 0, simulatedAmount: 0, unknownCount: 0 }, byShot: {}, byType: {}, costKind: "simulated" });
      }),
    });
    render(<GenerationPage />);
    await waitFor(() => expect(window.location.hash).toBe("#/open"));
  });

  it("暗房收口：待选片(0)如实显示/三折叠分组与已选定分离/详情按类别单跳按钮/技术路径文件名收进details", async () => {
    const user = userEvent.setup();
    navigate("generation");

    const refSha = "b".repeat(64);
    const queue = makePickingQueueFixture();
    // 把第 3 条视频改为已选定且无上游变化，待选仅 2 项 -> 默认 all 视图中视频组为 0，仅在“已选定”出现
    queue.items[2]!.allReady = true;
    queue.items[2]!.needsPick = false;
    queue.items[2]!.upstreamChanged = false;
    queue.items[2]!.candidates[0]!.humanState = "accepted";
    // 让设定条目第 1 候选缺失本地文件，验证缺文件占位符不直出 fileName
    queue.items[0]!.candidates[0]!.fileFound = false;

    installDesktopStub({
      apiRequest: vi.fn(async (method: string, route: string) => {
        if (method === "GET" && route === "/api/generation/picking-queue") return okBody(queue);
        if (method === "GET" && route === "/api/tasks") {
          return okBody({
            tasks: [{
              id: "task-with-refs-1",
              type: "generation",
              state: "finished",
              flags: [],
              lifecycleState: "succeeded",
              generation: {
                batchId: "batch-abcdef123456",
                snapshotFingerprint: "f".repeat(64),
                itemIndex: 0,
                ordinal: 1,
                item: {
                  objectId: "shot-001",
                  category: "keyframe",
                  purpose: "keyframe-01",
                  prompt: "晨光",
                  count: 1,
                  platform: "mock",
                  model: "lib-image-2.6-s",
                  scenario: "success",
                  references: [{ path: "assets/library/references/secret_internal_ref.png", version: "2", sha256: refSha }],
                },
                estimatedAmount: 10,
                concurrencyLimit: 2,
              },
              stages: [{ name: "authorize", status: "done" }, { name: "submit-platform", status: "done" }, { name: "await-platform", status: "done" }, { name: "download", status: "done" }, { name: "archive", status: "done" }],
              result: { ok: true, data: {} },
              createdAt: "2026-12-09T00:00:00.000Z",
              updatedAt: "2026-12-09T00:00:00.000Z",
            }],
          });
        }
        if (method === "GET" && route === "/api/generation/continuations") {
          return okBody({
            continuations: [{
              batchId: "longbatchid1234567890",
              mode: "first-two",
              status: "active",
              authorizedBy: "创作者",
              initiator: "creator",
              totalCount: 4,
              enqueuedTaskIds: ["t1", "t2"],
              remainingItems: [],
              concurrencyLimit: 2,
              createdAt: "2026-12-09T00:00:00.000Z",
              updatedAt: "2026-12-09T00:00:00.000Z",
            }],
          });
        }
        if (method === "GET" && route === "/api/generation/ledger") {
          return okBody({ rows: [], summary: { count: 0, estimatedAmount: 0, simulatedAmount: 0, realEstimatedAmount: 0, unknownCount: 0 }, byShot: {}, byType: {}, costKind: "simulated" });
        }
        if (method === "GET" && route === "/api/generation/platform-status") {
          return okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "mock" });
        }
        return okBody({});
      }),
    });

    render(<GenerationPage />);
    await screen.findByTestId("gen-pick-group-setting");

    // 1. 左栏三分组（世界设定 / 分镜关键帧 / 镜头视频），且已选定的视频不混在默认待选分组内，点“已选定”可见
    expect(screen.getByTestId("gen-pick-group-setting")).toHaveTextContent("世界设定");
    expect(screen.getByTestId("gen-pick-group-keyframe")).toHaveTextContent("分镜关键帧");
    expect(screen.getByTestId("gen-pick-group-video")).toHaveTextContent("镜头视频0");
    expect(screen.queryByTestId("gen-pick-item-video:shot-002/视频")).not.toBeInTheDocument();

    // 可折叠分组点击收起再展开
    await user.click(screen.getByTestId("gen-pick-group-toggle-setting"));
    expect(screen.queryByTestId("gen-pick-item-character:chr-aaaaaaaaaaaaaaaaaaaaaaaa/foundation")).not.toBeInTheDocument();
    await user.click(screen.getByTestId("gen-pick-group-toggle-setting"));
    expect(screen.getByTestId("gen-pick-item-character:chr-aaaaaaaaaaaaaaaaaaaaaaaa/foundation")).toBeInTheDocument();

    // 2. 缺本地文件占位不直接暴露 fileName（收进 details）
    const missingHero = screen.getByTestId("gen-hero-missing");
    const missingMain = missingHero.cloneNode(true) as HTMLElement;
    missingMain.querySelectorAll("details").forEach((d) => d.remove());
    expect(missingMain.textContent).not.toContain("char_v1_c1.png");
    expect(missingHero.querySelector("details")?.textContent).toContain("char_v1_c1.png");

    // 3. 右侧详情按当前选定资产类别只展示匹配的单一跳转按钮（设定 -> 去第 2 步）
    expect(screen.getByTestId("gen-detail-jump-step")).toHaveTextContent("去第 2 步");
    expect(screen.queryByRole("button", { name: "去第 4 步" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "去第 5 步" })).not.toBeInTheDocument();

    // 切到“已选定”看到已就绪视频且右侧详情展示“去第 5 步”
    await user.click(screen.getByTestId("gen-pick-filter-selected"));
    await user.click(screen.getByTestId("gen-pick-item-video:shot-002/视频"));
    expect(screen.getByTestId("gen-detail-jump-step")).toHaveTextContent("去第 5 步");

    // 4. 任务区：锁定参考图主列表不直出完整 ref.path
    await user.click(screen.getByTestId("gen-mode-tasks"));
    const detailPanel = await screen.findByTestId("gen-detail-panel");
    const detailMain = detailPanel.cloneNode(true) as HTMLElement;
    detailMain.querySelectorAll("details").forEach((d) => d.remove());
    expect(detailMain.textContent).toContain("secret_internal_ref.png");
    expect(detailMain.textContent).not.toContain("assets/library/references/secret_internal_ref.png");
    expect(screen.getByTestId("gen-task-refs-tech-details")).toHaveTextContent("assets/library/references/secret_internal_ref.png");

    // 5. 待选片全部已选完（needsPick=false）时，“待选片 (0)”如实显示 0
    cleanup();
    const allDoneQueue = makePickingQueueFixture();
    allDoneQueue.items.forEach((it) => { it.needsPick = false; });
    installDesktopStub({
      apiRequest: vi.fn(async (method: string, route: string) => {
        if (method === "GET" && route === "/api/generation/picking-queue") return okBody(allDoneQueue);
        if (method === "GET" && route === "/api/tasks") return okBody({ tasks: [] });
        if (method === "GET" && route === "/api/generation/continuations") return okBody({ continuations: [] });
        if (method === "GET" && route === "/api/generation/ledger") return okBody({ rows: [], summary: { count: 0, estimatedAmount: 0, simulatedAmount: 0, realEstimatedAmount: 0, unknownCount: 0 }, byShot: {}, byType: {}, costKind: "simulated" });
        if (method === "GET" && route === "/api/generation/platform-status") return okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "mock" });
        return okBody({});
      }),
    });
    render(<GenerationPage />);
    await waitFor(() => expect(screen.getByTestId("gen-mode-pick")).toHaveTextContent("待选0"));
  });

  it("重要1与细节4：总览失败任务待办跳转暗房任务页精准选中失败taskId（不被pickingItems抢先清空），切项目丢弃过期返回并重置弹层", async () => {
    const user = userEvent.setup();
    const dashWithFailedTask = {
      ...makeDashboardFixture(),
      todos: [
        {
          id: "media:failed:task-vid-fail-2",
          kind: "media" as const,
          title: "生成任务需要恢复",
          summary: "开场推门 · 生成未完成，可进入任务页免费重试或查状态",
          sceneId: "scene-001",
          shotId: "shot-001",
          route: "generation",
          params: { tab: "tasks", taskId: "task-vid-fail-2" },
          severity: "high" as const,
        },
      ],
    };

    installDesktopStub({
      apiRequest: vi.fn(async (method: string, route: string) => {
        if (method === "GET" && route === "/api/project/overview-dashboard") return okBody(dashWithFailedTask);
        if (method === "POST" && route === "/api/project/auto-health-check") {
          return okBody({
            checkedAt: "2026-12-09T00:00:00.000Z",
            writeMode: "approval",
            autoFixedCount: 0,
            remainingIssueCount: 0,
            status: "ok",
            summaryText: "项目结构正常",
            details: { issues: [], autoFixedItems: [], warnings: [] },
          });
        }
        return okBody({ steps: [], pendingReviewCount: 0, activeTaskCount: 0, failedTaskCount: 0 });
      }),
    });

    const ov = render(<OverviewPage />);
    await user.click(await screen.findByTestId("todo-go-media:failed:task-vid-fail-2"));
    expect(window.location.hash).toBe("#/generation");
    ov.unmount();

    // 同一镜头 shot-001 既有待选关键帧条目，又有一条较新成功任务 task-kf-ok-new（排最前）和目标失败任务 task-vid-fail-2；
    // 且让 picking-queue 先返回、tasks 稍后异步返回，确保 pickingItems 绝不抢先清空交接目标！
    let resolveTasks: ((res: ReturnType<typeof okBody>) => void) | null = null;
    const mixedTasks = [
      {
        id: "task-kf-ok-new",
        type: "generation",
        state: "finished",
        flags: [],
        lifecycleState: "succeeded",
        generation: {
          batchId: "b-ok",
          snapshotFingerprint: "1".repeat(64),
          itemIndex: 0,
          ordinal: 1,
          item: { objectId: "shot-001", category: "keyframe", purpose: "keyframe-01", prompt: "新成功", count: 1, platform: "mock", model: "lib-image-2.6-s", scenario: "success", references: [] },
          estimatedAmount: 10,
          concurrencyLimit: 2,
        },
        stages: [{ name: "authorize", status: "done" }, { name: "submit-platform", status: "done" }, { name: "await-platform", status: "done" }, { name: "download", status: "done" }, { name: "archive", status: "done" }],
        result: { ok: true, data: {} },
        createdAt: "2026-12-09T02:00:00.000Z",
        updatedAt: "2026-12-09T02:00:00.000Z",
      },
      {
        id: "task-vid-fail-2",
        type: "generation",
        state: "finished",
        flags: [],
        lifecycleState: "failed",
        failureClass: "remote-failed",
        generation: {
          batchId: "b-fail",
          snapshotFingerprint: "2".repeat(64),
          itemIndex: 0,
          ordinal: 1,
          item: { objectId: "shot-001", category: "video", purpose: "视频", prompt: "失败视频", count: 1, platform: "mock", model: "star-video2.5", scenario: "success", references: [] },
          estimatedAmount: 25,
          concurrencyLimit: 2,
        },
        stages: [{ name: "authorize", status: "done" }, { name: "submit-platform", status: "done" }, { name: "await-platform", status: "failed" }, { name: "download", status: "pending" }, { name: "archive", status: "pending" }],
        result: { ok: false, error: { code: "remote-failed", message: "云端失败" } },
        createdAt: "2026-12-09T01:00:00.000Z",
        updatedAt: "2026-12-09T01:00:00.000Z",
      },
    ];

    installDesktopStub({
      apiRequest: vi.fn(async (method: string, route: string) => {
        if (method === "GET" && route === "/api/generation/picking-queue") return okBody(makePickingQueueFixture());
        if (method === "GET" && route === "/api/tasks") {
          return await new Promise<ReturnType<typeof okBody>>((r) => {
            resolveTasks = r;
          });
        }
        if (method === "GET" && route === "/api/generation/continuations") return okBody({ continuations: [] });
        if (method === "GET" && route === "/api/generation/ledger") {
          return okBody({ rows: [], summary: { count: 0, estimatedAmount: 0, simulatedAmount: 0, realEstimatedAmount: 0, unknownCount: 0 }, byShot: {}, byType: {}, costKind: "simulated" });
        }
        if (method === "GET" && route === "/api/generation/platform-status") {
          return okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "mock" });
        }
        if (method === "GET" && route === "/api/generation/catalog") {
          return okBody({ checkedAt: "2026-12-09T00:00:00.000Z", activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, pricingUpdatedAt: "2026-12-09", defaultImageModel: "lib-image-2.6-s", defaultVideoModel: "star-video2.5", summary: { total: 0, setting: 0, keyframe: 0, video: 0, missing: 0, needsRecheck: 0, unreviewed: 0 }, items: [] });
        }
        return okBody({});
      }),
    });

    render(<GenerationPage />);
    await waitFor(() => expect(resolveTasks).not.toBeNull());
    await act(async () => {
      resolveTasks!(okBody({ tasks: mixedTasks }));
    });

    // 必须落在任务标签页并高亮选中目标失败任务 task-vid-fail-2（而不是排最前的成功任务 task-kf-ok-new）
    const taskFailBtn = await screen.findByTestId("gen-task-item-task-vid-fail-2");
    expect(taskFailBtn).toHaveClass("is-focused");
    expect(screen.getByTestId("gen-task-detail")).toHaveTextContent("云端失败");

    // 细节 4a：切换项目时同步清理状态
    await act(async () => {
      setOpenSummary({ ...PROJECT_SUMMARY, projectName: "切换后项目", projectRoot: "/workspace/switched-proj" });
    });

    // 细节 4b：OverviewPage 切项目时丢弃旧项目晚到的过期返回
    cleanup();
    window.location.hash = "#/overview";
    setOpenSummary(PROJECT_SUMMARY);
    let resolveOldDash: ((res: ReturnType<typeof okBody>) => void) | null = null;
    installDesktopStub({
      apiRequest: vi.fn(async (method: string, route: string) => {
        if (method === "GET" && route === "/api/project/overview-dashboard") {
          if (resolveOldDash === null) {
            return await new Promise<ReturnType<typeof okBody>>((r) => {
              resolveOldDash = r;
            });
          }
          return okBody({ ...makeDashboardFixture(), projectName: "新切换总览项目" });
        }
        if (method === "POST" && route === "/api/project/auto-health-check") {
          return okBody({ checkedAt: "2026-12-09T00:00:00.000Z", writeMode: "approval", autoFixedCount: 0, remainingIssueCount: 0, status: "ok", summaryText: "项目结构正常", details: { issues: [], autoFixedItems: [], warnings: [] } });
        }
        return okBody({ steps: [], pendingReviewCount: 0, activeTaskCount: 0, failedTaskCount: 0 });
      }),
    });

    render(<OverviewPage />);
    await waitFor(() => expect(resolveOldDash).not.toBeNull());
    await act(async () => {
      setOpenSummary({ ...PROJECT_SUMMARY, projectName: "新切换总览项目", projectRoot: "/workspace/new-overview-proj" });
    });
    expect(await screen.findByTestId("overview-project-name")).toHaveTextContent("新切换总览项目");
    await act(async () => {
      resolveOldDash!(okBody({ ...makeDashboardFixture(), projectName: "迟到的旧总览项目" }));
    });
    expect(screen.getByTestId("overview-project-name")).toHaveTextContent("新切换总览项目");
  });

  it("第 4 轮规范与细节收口：无 >=2px 左彩条、Esc 关批量弹窗、切项目同步清状态与空镜头名兜底", async () => {
    const cssPath = resolve(dirname(fileURLToPath(import.meta.url)), "../../src/ui/design/v5/views-hubs.css");
    const cssText = readFileSync(cssPath, "utf8");
    expect(cssText).not.toMatch(/border-(?:left|inline-start)(?:-width)?\s*:\s*(?:[2-9]|\d{2,})(?:\.\d+)?px/iu);

    const user = userEvent.setup();
    window.location.hash = "#/generation";
    setOpenSummary({
      ...PROJECT_SUMMARY,
      shotCount: 1,
      scenes: [
        {
          sceneId: "scene-001",
          directoryRelPath: "scenes/scene-001",
          overviewRelPath: "scenes/scene-001/overview.md",
          groups: [
            {
              groupId: "group-001",
              overviewRelPath: "scenes/scene-001/group-001/overview.md",
              shots: [{ shotId: "shot-003", displayName: "   ", pendingCount: 0 }],
            },
          ],
        },
      ],
    });

    let resolveCatalog: ((res: ReturnType<typeof okBody>) => void) | null = null;
    installDesktopStub({
      apiRequest: vi.fn(async (method: string, route: string) => {
        if (method === "GET" && route === "/api/generation/picking-queue") return okBody({ items: [] });
        if (method === "GET" && route === "/api/tasks") return okBody({ tasks: [] });
        if (method === "GET" && route === "/api/generation/continuations") return okBody({ continuations: [] });
        if (method === "GET" && route === "/api/generation/ledger") {
          return okBody({
            rows: [],
            summary: { count: 0, estimatedAmount: 0, simulatedAmount: 0, realEstimatedAmount: 0, unknownCount: 0 },
            byShot: {},
            byType: {},
            costKind: "simulated",
          });
        }
        if (method === "GET" && route === "/api/generation/platform-status") {
          return okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "mock" });
        }
        if (method === "GET" && route === "/api/generation/catalog") {
          return await new Promise<ReturnType<typeof okBody>>((r) => {
            resolveCatalog = r;
          });
        }
        return okBody({});
      }),
    });

    render(<GenerationPage />);
    await screen.findByTestId("generation-page");
    expect(screen.queryByText("shot-003")).not.toBeInTheDocument();
    expect(screen.queryByTestId("gen-open-batch-modal")).toBeNull();

    // F-03：暗房左右栏折叠按钮带稳定 testid 并挂载 is-collapsed-desktop
    const genRail = document.querySelector(".gen-rail") as HTMLElement;
    const genInspector = document.querySelector(".gen-inspector") as HTMLElement;
    expect(genRail).not.toHaveClass("is-collapsed-desktop");
    expect(genInspector).not.toHaveClass("is-collapsed-desktop");
    await user.click(screen.getByTestId("gen-rail-toggle"));
    await user.click(screen.getByTestId("gen-inspector-toggle"));
    expect(genRail).toHaveClass("is-collapsed-desktop");
    expect(genInspector).toHaveClass("is-collapsed-desktop");
    expect(genInspector).toHaveClass("is-collapsed");

    // OverviewPage 切换 projectRoot 时立刻清空旧 dashboard 与已打开的体检弹窗，不残留旧项目内容
    cleanup();
    window.location.hash = "#/overview";
    setOpenSummary(PROJECT_SUMMARY);
    let holdNewOverview = false;
    installDesktopStub({
      apiRequest: vi.fn(async (method: string, route: string) => {
        if (method === "GET" && route === "/api/project/overview-dashboard") {
          if (holdNewOverview) {
            return await new Promise<ReturnType<typeof okBody>>(() => {
              // 故意挂起，用于验证切项目瞬间已同步清空旧项目内容
            });
          }
          return okBody(makeDashboardFixture());
        }
        if (method === "POST" && route === "/api/project/auto-health-check") {
          return okBody({
            checkedAt: "2026-12-09T00:00:00.000Z",
            writeMode: "approval",
            autoFixedCount: 0,
            remainingIssueCount: 0,
            status: "ok",
            summaryText: "项目结构正常",
            details: { issues: [], autoFixedItems: [], warnings: [] },
          });
        }
        return okBody({ steps: [], pendingReviewCount: 0, activeTaskCount: 0, failedTaskCount: 0 });
      }),
    });

    render(<OverviewPage />);
    expect(await screen.findByTestId("overview-project-name")).toHaveTextContent("晨光小铺测试集");
    await user.click(screen.getByTestId("overview-health-badge"));
    expect(await screen.findByTestId("overview-health-dialog")).toBeInTheDocument();

    holdNewOverview = true;
    await act(async () => {
      setOpenSummary({ ...PROJECT_SUMMARY, projectName: "等待加载新项目", projectRoot: "/workspace/pending-overview-proj" });
    });
    expect(screen.queryByTestId("overview-project-name")).not.toBeInTheDocument();
    expect(screen.queryByTestId("overview-health-dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("加载中…");
  });
});
