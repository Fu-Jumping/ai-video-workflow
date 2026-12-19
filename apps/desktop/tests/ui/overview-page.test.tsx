// @vitest-environment jsdom
// V5-P1 项目总览页测试（原型 02-项目总览 1:1）：
// - ws-toolbar（体检微标 + 技术明细弹窗 + 项目配置入口 + 刷新 + 主 CTA）
// - hero-band（项目名 + 规模胶囊 + 梗概）+ 4 项 KPI
// - flow-band 严格 7 步可视化进度链（无「配音」「生产清单」）
// - main-split：左待处理（分类页签 / 定位高亮 / 去处理），右场次结构（折展 / KF & VID 状态灯）
// - 兼容旧 overview 端点回退 + not-open 跳转 + 错误重试 + 零外呼
import "@testing-library/jest-dom/vitest";

import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OverviewPage } from "../../src/ui/pages/overview-page.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { errorBody, installDesktopStub, mediaBody, okBody, overviewBody, resetUiState, SUMMARY_FIXTURE } from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

function makeDashboard(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    projectName: SUMMARY_FIXTURE.projectName,
    logline: "一位年轻摊主在云端市集的一日经营与治愈。",
    sceneCount: 2,
    shotCount: 3,
    totalDurationSec: 20,
    keyframes: { ready: 2, total: 3 },
    videos: { ready: 1, total: 3 },
    steps: [
      { index: 1, key: "planning", title: "策划", status: "done", statusText: "已完成", route: "planning" },
      { index: 2, key: "settings", title: "设定", status: "done", statusText: "2/2 定妆", route: "settings" },
      { index: 3, key: "storyboard", title: "分镜", status: "done", statusText: "2场 3镜", route: "storyboard" },
      { index: 4, key: "images", title: "生图", status: "active", statusText: "2/3", route: "images" },
      { index: 5, key: "videos", title: "生视频", status: "active", statusText: "1/3", route: "videos" },
      { index: 6, key: "production", title: "成片", status: "idle", statusText: "未开始", route: "production" },
      { index: 7, key: "publish", title: "发布", status: "idle", statusText: "未开始", route: "publish" },
    ],
    nextAction: { route: "generation", label: "去暗房选片", params: { tab: "pick" } },
    todos: [
      {
        id: "proposal:1",
        kind: "proposal",
        title: "待确认修改提案",
        summary: "开场台词润色建议（影响 1 处内容）",
        sceneId: "scene-001",
        shotId: "shot-001",
        route: "review",
        params: { proposal: "prop-1" },
        severity: "high",
      },
      {
        id: "media:1",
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
        id: "sync:1",
        kind: "sync",
        title: "镜头画面需要重看核对",
        summary: "热气特写 · 上游参考变动，建议复核",
        sceneId: "scene-001",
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
        title: "云上早市的清晨",
        readyUnits: 3,
        totalUnits: 4,
        readyPct: 75,
        shots: [
          { shotId: "shot-001", number: 1, name: "开场推门", durationSec: 8, kf: "pending", vid: "ok", todoCount: 1 },
          { shotId: "shot-002", number: 2, name: "热气特写", durationSec: 12, kf: "ok", vid: "sync", todoCount: 1 },
        ],
      },
      {
        sceneId: "scene-002",
        number: 2,
        title: "第 2 场",
        readyUnits: 0,
        totalUnits: 2,
        readyPct: 0,
        shots: [
          { shotId: "shot-003", number: 3, name: "尾声远景", durationSec: 5, kf: "todo", vid: "todo", todoCount: 2 },
        ],
      },
    ],
    ...overrides,
  };
}

function makeHealth(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    checkedAt: "2026-12-09T00:00:00.000Z",
    writeMode: "approval",
    autoFixedCount: 0,
    remainingIssueCount: 0,
    status: "ok",
    summaryText: "项目结构正常",
    details: {
      issues: [],
      autoFixedItems: [],
      warnings: [],
    },
    ...overrides,
  };
}

beforeEach(() => {
  resetUiState();
  installZeroExternalProbe();
  setOpenSummary(SUMMARY_FIXTURE);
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

function stubDashboard(overrides: Partial<Record<string, () => ReturnType<typeof okBody>>> = {}) {
  const responders: Record<string, () => ReturnType<typeof okBody>> = {
    "/api/project/overview-dashboard": () => okBody(makeDashboard()),
    "/api/project/auto-health-check": () => okBody(makeHealth()),
    "/api/project/refresh": () => okBody(SUMMARY_FIXTURE),
    "/api/project/overview": overviewBody,
    "/api/project/media-status": mediaBody,
    "/api/shell/status": () => okBody({ steps: [], pendingReviewCount: 0, activeTaskCount: 0, failedTaskCount: 0 }),
    ...overrides,
  };
  return installDesktopStub({
    apiRequest: vi.fn(async (_method: string, route: string) =>
      responders[route] ? responders[route]!() : errorBody("service-unreachable", "未定义测试路由"),
    ),
  });
}

describe("项目总览页 · 原型结构与核心交互", () => {
  it("渲染 hero-band、4 项 KPI、严格 7 步链并隐藏底层路径与代码", async () => {
    const user = userEvent.setup();
    stubDashboard();
    render(<OverviewPage />);

    expect(await screen.findByTestId("overview-project-name")).toHaveTextContent("夹具项目");
    const spec = screen.getByTestId("overview-hero-spec");
    expect(spec).toHaveTextContent("2 场");
    expect(spec).toHaveTextContent("20s");
    expect(screen.getByTestId("overview-logline")).toHaveTextContent("一位年轻摊主在云端市集的一日经营与治愈。");
    expect(within(screen.getByTestId("overview-kpi-shots")).getByText("3")).toBeInTheDocument();
    expect(screen.getByTestId("overview-kpi-kf")).toHaveTextContent("2/3");
    expect(screen.getByTestId("overview-kpi-vid")).toHaveTextContent("1/3");
    expect(screen.getByTestId("overview-kpi-todos")).toHaveTextContent("3");

    const stepChain = screen.getByTestId("overview-step-chain");
    expect(within(stepChain).getAllByRole("button")).toHaveLength(7);
    expect(stepChain).not.toHaveTextContent("配音");
    expect(stepChain).not.toHaveTextContent("生产清单");

    const page = screen.getByTestId("overview-page");
    expect(page).not.toHaveTextContent("内容/00_镜头总表.md");
    expect(page).not.toHaveTextContent("内容树模式");

    await user.click(screen.getByTestId("overview-more-btn"));
    await user.click(screen.getByTestId("overview-more-config"));
    expect(window.location.hash).toBe("#/project-config");
  });

  it("全部收起/全部展开控制场次树；待办「定位」滚动并挂高亮", async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView as unknown as Element["scrollIntoView"];
    const user = userEvent.setup();
    stubDashboard();
    render(<OverviewPage />);

    expect(await screen.findByText("云上早市的清晨")).toBeInTheDocument();
    expect(screen.getByTestId("overview-shot-shot-001")).toBeInTheDocument();

    await user.click(screen.getByTestId("overview-collapse-all-scenes"));
    expect(screen.getByTestId("overview-scene-toggle-scene-001")).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByTestId("overview-shot-shot-001").closest(".scene-shots")).toHaveAttribute("inert");

    await user.click(screen.getByTestId("todo-locate-media:1"));
    const shotRow = await screen.findByTestId("overview-shot-shot-001");
    expect(shotRow.className).toContain("is-highlighted");
    await waitFor(() => expect(scrollIntoView).toHaveBeenCalled());

    await user.click(screen.getByTestId("overview-toggle-all-scenes"));
    expect(await screen.findByTestId("overview-shot-shot-003")).toBeInTheDocument();
  });

  it("待处理分类页签筛选、状态灯语义、去处理直达对应路由", async () => {
    const user = userEvent.setup();
    stubDashboard();
    render(<OverviewPage />);

    await screen.findByTestId("overview-todo-list");
    expect(screen.getAllByTestId("overview-todo-item")).toHaveLength(3);

    await user.click(screen.getByTestId("overview-todo-filter-sync"));
    expect(screen.getAllByTestId("overview-todo-item")).toHaveLength(1);

    // 原型里状态灯是只读徽标，语义走 aria-label
    expect(screen.getByTestId("shot-kf-lamp-shot-001")).toHaveAttribute("aria-label", "关键帧：待选定");
    expect(screen.getByTestId("shot-vid-lamp-shot-002")).toHaveAttribute("aria-label", "视频：需同步");

    await user.click(screen.getByTestId("overview-todo-filter-all"));
    await user.click(screen.getByTestId("todo-go-media:1"));
    expect(window.location.hash).toBe("#/generation");

    window.location.hash = "#/overview";
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    await user.click(await screen.findByTestId("overview-next-cta"));
    expect(window.location.hash).toBe("#/generation");
  });

  it("静默体检微标：主视图精简展示，点开弹窗可看技术明细与自动补建项", async () => {
    const user = userEvent.setup();
    stubDashboard({
      "/api/project/auto-health-check": () =>
        okBody(
          makeHealth({
            status: "fixed",
            autoFixedCount: 1,
            remainingIssueCount: 1,
            summaryText: "已补齐 1 项索引，另有 1 项待核查",
            details: {
              issues: [{ code: "missing-table-row", severity: "warning", message: "镜头缺失索引行", path: "内容/00_镜头总表.md" }],
              autoFixedItems: ["补齐索引汇总（00_镜头总表.md）"],
              warnings: ["示例软警告"],
            },
          }),
        ),
    });
    render(<OverviewPage />);

    const badge = await screen.findByTestId("overview-health-badge");
    expect(badge).toHaveTextContent("已补齐 1 项索引，另有 1 项待核查");
    expect(screen.queryByTestId("overview-health-dialog")).not.toBeInTheDocument();

    await user.click(badge);
    const dialog = await screen.findByTestId("overview-health-dialog");
    expect(dialog).toHaveTextContent("镜头缺失索引行");
    expect(dialog).toHaveTextContent("审批档");
    expect(dialog).not.toHaveTextContent("missing-table-row");
    expect(dialog).toHaveTextContent("补齐索引汇总");
  });

  it("缺失 logline 与无场次时展示清晰空态与直跳按钮", async () => {
    stubDashboard({
      "/api/project/overview-dashboard": () => okBody(makeDashboard({ logline: "", scenes: [] })),
    });
    render(<OverviewPage />);

    expect(await screen.findByTestId("overview-logline")).toHaveTextContent("暂无梗概");
    expect(screen.getByTestId("overview-fill-planning")).toBeInTheDocument();
    expect(screen.getByTestId("overview-scene-tree")).toHaveTextContent("暂无场次");
  });

  it("兼容旧概览端点兜底、刷新重拉、not-open 回打开页与错误重试恢复", async () => {
    const user = userEvent.setup();
    const fallbackStub = installDesktopStub({
      apiRequest: vi.fn(async (_method: string, route: string) => {
        if (route === "/api/project/overview") return overviewBody();
        if (route === "/api/project/media-status") return mediaBody();
        return errorBody("service-unreachable", "未实现新端点");
      }),
    });
    render(<OverviewPage />);
    expect(await screen.findByTestId("overview-project-name")).toHaveTextContent("夹具项目");
    expect(fallbackStub.apiRequest).toHaveBeenCalledWith("GET", "/api/project/overview", undefined);

    cleanup();
    stubDashboard({
      "/api/project/overview-dashboard": () => errorBody("not-open", "还没有打开项目"),
    });
    render(<OverviewPage />);
    await waitFor(() => expect(window.location.hash).toBe("#/open"));

    cleanup();
    let healthy = false;
    const retryStub = installDesktopStub({
      apiRequest: vi.fn(async (_method: string, route: string) => {
        if (!healthy) return errorBody("project-read-failed", "读取项目失败");
        if (route === "/api/project/overview-dashboard") return okBody(makeDashboard());
        if (route === "/api/project/auto-health-check") return okBody(makeHealth());
        return okBody(SUMMARY_FIXTURE);
      }),
    });
    render(<OverviewPage />);
    const errBox = await screen.findByTestId("overview-error");
    expect(errBox).toHaveTextContent("读取项目失败");

    healthy = true;
    await user.click(screen.getByTestId("overview-retry"));
    expect(await screen.findByTestId("overview-project-name")).toHaveTextContent("夹具项目");

    await user.click(screen.getByTestId("overview-refresh"));
    await waitFor(() =>
      expect(retryStub.apiRequest.mock.calls.filter((c) => c[1] === "/api/project/overview-dashboard").length).toBeGreaterThanOrEqual(2),
    );
  });
});
