// @vitest-environment jsdom
// Wave D1a P1 回归测试：U-084 (离页守卫批准后保留 ref/handoff)、U-085 (SettingsPage FIFO 串行保存与按字段回滚)、
// U-086 (ProjectConfigModal resetOverrides 三方合并与未保存关闭三钮确认)。
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AVW_MARKDOWN_REF_CLICK_EVENT,
  consumePendingRefJump,
  handleMarkdownRefNavigation,
  useMarkdownRefPulse,
} from "../../src/ui/components/ui/ref-pulse.js";
import {
  consumeGenerationHandoff,
  consumeSettingEntityHandoff,
  type OverviewDashboardData,
} from "../../src/ui/lib/overview-generation-client.js";
import type { ProjectConfigView } from "../../src/ui/lib/project-config-client.js";
import { navigate, registerNavigationGuard } from "../../src/ui/lib/router.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import type { AppSettingsView } from "../../src/ui/lib/types.js";
import { OverviewPage } from "../../src/ui/pages/overview-page.js";
import { ProjectConfigModal } from "../../src/ui/pages/project-config-modal.js";
import { SettingsPage } from "../../src/ui/pages/settings-page.js";
import { SUMMARY_FIXTURE, errorBody, installDesktopStub, okBody, resetUiState, routingApiRequest } from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

function makeAppSettings(overrides: Partial<AppSettingsView> = {}): AppSettingsView {
  return {
    writeMode: {
      value: "approval",
      source: "settings",
      envVar: "AVW_DESKTOP_WRITE_MODE",
      envValue: null,
      note: "审批档",
    },
    themeMode: "dark",
    localeMode: "zh-CN",
    externalFfmpegPath: null,
    defaultWorkspaceDir: null,
    savedAt: null,
    storage: { persistent: true },
    notes: [],
    ...overrides,
  };
}

function makeProjectConfig(overrides: Partial<ProjectConfigView> = {}): ProjectConfigView {
  return {
    ide: "codex",
    aspectRatio: "16:9",
    fps: 24,
    researchStepEnabled: false,
    enhancedFlowEnabled: true,
    roughCutEnabled: false,
    workflowProfile: "standard",
    keyframeMode: "all",
    imageModel: "lib-image-2.6-s",
    videoModel: "star-video2.5",
    imageSettings: {},
    videoSettings: {},
    styleMode: "text",
    turnaroundKeepWhiteBg: true,
    imageAvoidWords: "旧避免词",
    videoStyleLimit: "写实",
    videoNoMusic: true,
    videoNoSubtitle: true,
    videoKeepAmbient: true,
    videoIncludeSegDuration: false,
    pricingUpdatedAt: "2026-12-01",
    overrides: {
      totalShots: 4,
      imageModelOverrides: 1,
      videoModelOverrides: 1,
      imageAvoidOverrides: 2,
      videoStyleOverrides: 1,
    },
    ...overrides,
  };
}

function RefPulseHarness() {
  useMarkdownRefPulse({ currentStep: "planning" });
  return <div data-testid="ref-pulse-harness" />;
}

beforeEach(() => {
  resetUiState();
  installZeroExternalProbe();
  setOpenSummary(SUMMARY_FIXTURE);
});

afterEach(() => {
  try {
    expectNoExternalCalls();
  } finally {
    restoreZeroExternalProbe();
    cleanup();
    resetUiState();
    vi.restoreAllMocks();
  }
});

describe("U-084: 导航离页守卫取消不泄漏、批准后完整保留 ref 与交接目标", () => {
  it("handleMarkdownRefNavigation 与 useMarkdownRefPulse 在守卫放行前为 null，放行后立即写入目标 refId", () => {
    navigate("planning", {}, { skipGuards: true });
    let pendingProceed: (() => void) | null = null;
    const unreg = registerNavigationGuard((proceed) => {
      pendingProceed = proceed;
    });
    try {
      const targetId = "chr-0123456789abcdef01234567";
      const res = handleMarkdownRefNavigation(targetId, { currentStep: "planning" });
      expect(res.navigatedTo).toBeNull();
      expect(consumePendingRefJump()).toBeNull();
      expect(pendingProceed).not.toBeNull();

      pendingProceed!();
      expect(window.location.hash).toBe("#/settings");
      expect(consumePendingRefJump()).toBe(targetId);

      // 测试 useMarkdownRefPulse 自定义事件路径
      navigate("planning", {}, { skipGuards: true });
      pendingProceed = null;
      render(<RefPulseHarness />);
      act(() => {
        window.dispatchEvent(new CustomEvent(AVW_MARKDOWN_REF_CLICK_EVENT, { detail: { refId: "shot-009" } }));
      });
      expect(consumePendingRefJump()).toBeNull();
      pendingProceed!();
      expect(window.location.hash).toBe("#/storyboard?shot=shot-009");
      expect(consumePendingRefJump()).toBe("shot-009");
    } finally {
      unreg();
    }
  });

  it("OverviewPage 待办卡片触发 generation/settings 跳转时，守卫取消不泄漏 handoff，守卫批准后保留 handoff", async () => {
    navigate("overview", {}, { skipGuards: true });
    const dashboard: OverviewDashboardData = {
      projectName: "测试片",
      logline: "梗概",
      sceneCount: 1,
      shotCount: 1,
      totalDurationSec: 5,
      keyframes: { ready: 0, total: 1 },
      videos: { ready: 0, total: 1 },
      nextAction: { route: "settings", label: "去设定" },
      todos: [
        {
          id: "todo-gen",
          severity: "high",
          kind: "media",
          title: "补生成镜头 01",
          summary: "待补生成关键帧",
          locateLabel: "镜头 01",
          shotId: "shot-001",
          route: "generation",
          params: { tab: "pick", shot: "shot-001", category: "keyframe" },
        },
        {
          id: "todo-set",
          severity: "normal",
          kind: "media",
          title: "补定妆林澈",
          summary: "缺少角色定妆图",
          locateLabel: "林澈",
          settingId: "chr-aaaaaaaaaaaaaaaaaaaaaaaa",
          route: "settings",
          params: { entityId: "chr-aaaaaaaaaaaaaaaaaaaaaaaa" },
        },
      ],
      steps: [
        { index: 1, key: "planning", title: "策划", status: "done", statusText: "已完成", route: "planning" },
        { index: 2, key: "settings", title: "设定", status: "active", statusText: "进行中", route: "settings" },
        { index: 3, key: "storyboard", title: "分镜", status: "idle", statusText: "未开始", route: "storyboard" },
        { index: 4, key: "images", title: "生图", status: "idle", statusText: "未开始", route: "images" },
        { index: 5, key: "videos", title: "视频", status: "idle", statusText: "未开始", route: "videos" },
        { index: 6, key: "production", title: "成片", status: "idle", statusText: "未开始", route: "production" },
        { index: 7, key: "publish", title: "发布", status: "idle", statusText: "未开始", route: "publish" },
      ],
      scenes: [],
      promptLintSummary: { errorCount: 0, warningCount: 0, items: [] },
      freshnessSummary: { staleCount: 0, items: [] },
    };

    const api = routingApiRequest([
      { method: "GET", path: "/api/project/overview-dashboard", respond: () => okBody(dashboard) },
      { method: "GET", path: "/api/project/auto-health-check", respond: () => okBody({ checkedAt: "2026-12-25T00:00:00.000Z", ok: true, issues: [] }) },
    ]);
    installDesktopStub({ apiRequest: api });

    let pendingProceed: (() => void) | null = null;
    const unreg = registerNavigationGuard((proceed) => {
      pendingProceed = proceed;
    });
    try {
      render(<OverviewPage />);
      await waitFor(() => expect(screen.getByText("补生成镜头 01")).toBeInTheDocument());

      fireEvent.click(screen.getByTestId("todo-go-todo-gen"));
      expect(consumeGenerationHandoff()).toBeNull();
      pendingProceed!();
      expect(window.location.hash).toBe("#/generation");
      expect(consumeGenerationHandoff()?.shotId).toBe("shot-001");

      navigate("overview", {}, { skipGuards: true });
      pendingProceed = null;
      fireEvent.click(screen.getByTestId("todo-go-todo-set"));
      expect(consumeSettingEntityHandoff()).toBeNull();
      pendingProceed!();
      expect(window.location.hash).toBe("#/settings");
      expect(consumeSettingEntityHandoff()).toBe("chr-aaaaaaaaaaaaaaaaaaaaaaaa");
    } finally {
      unreg();
    }
  });
});

describe("U-085: SettingsPage FIFO 串行保存与按字段精准回滚", () => {
  it("先改主题成功再改写入档位失败时，串行派发且仅回滚写入档位，保留已提交的浅色主题", async () => {
    let currentView = makeAppSettings();
    const dispatchedPatches: Array<Record<string, unknown>> = [];
    let resolveFirst!: (value: ReturnType<typeof okBody>) => void;
    const firstGate = new Promise<ReturnType<typeof okBody>>((resolve) => {
      resolveFirst = resolve;
    });

    const api = routingApiRequest([
      { method: "GET", path: "/api/settings", respond: () => okBody(currentView) },
      {
        method: "PUT",
        path: "/api/settings",
        respond: (_m, _p, body) => {
          const patch = body as Record<string, unknown>;
          dispatchedPatches.push(patch);
          if (dispatchedPatches.length === 1) {
            currentView = { ...currentView, themeMode: "light" };
            return firstGate;
          }
          return errorBody("write-failed", "写入档位保存失败");
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<SettingsPage />);
    await waitFor(() => expect(screen.getByTestId("settings-write-mode")).toBeInTheDocument());

    // 快速连续点击「浅色主题」与「直写档」
    fireEvent.click(screen.getByRole("radio", { name: /浅色/u }));
    fireEvent.click(screen.getByRole("radio", { name: /直写/u }));

    // FIFO 队列保证第 1 次未落盘前第 2 次不会并发发出
    await waitFor(() => expect(dispatchedPatches.length).toBe(1));
    expect(dispatchedPatches[0]).toEqual({ themeMode: "light" });

    // 放行第 1 次成功，随后第 2 次发出并失败
    await act(async () => {
      resolveFirst(okBody(currentView));
      await Promise.resolve();
    });
    await waitFor(() => expect(dispatchedPatches.length).toBe(2));
    expect(dispatchedPatches[1]).toEqual({ writeMode: "direct" });

    // 仅回滚失败的 writeMode 到 approval，浅色主题必须保持选中
    await waitFor(() => expect(screen.getByText(/写入档位保存失败/u)).toBeInTheDocument());
    expect(screen.getByRole("radio", { name: /浅色/u })).toBeChecked();
    expect(screen.getByRole("radio", { name: /审批/u })).toBeChecked();
  });
});

describe("U-086: ProjectConfigModal resetOverrides 三方合并与未保存关闭三钮确认", () => {
  it("resetOverrides 同步未改动字段并保留其他页签本地修改；未保存关闭弹出三钮确认，干净关闭零拦截", async () => {
    let serverConfig = makeProjectConfig();
    let saveCalls = 0;
    const api = routingApiRequest([
      { method: "GET", path: "/api/project/config", respond: () => okBody(serverConfig) },
      {
        method: "POST",
        path: "/api/project/config/reset-overrides",
        respond: () => {
          serverConfig = makeProjectConfig({
            imageAvoidWords: "服务端重置后避免词",
            overrides: { ...serverConfig.overrides, imageAvoidOverrides: 0 },
          });
          return okBody(serverConfig);
        },
      },
      {
        method: "PUT",
        path: "/api/project/config",
        respond: (_m, _p, body) => {
          saveCalls += 1;
          serverConfig = { ...serverConfig, ...(body as Partial<ProjectConfigView>) };
          return okBody(serverConfig);
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });

    const onClose = vi.fn();
    const { rerender } = render(<ProjectConfigModal onClose={onClose} />);
    await waitFor(() => expect(screen.getByTestId("project-config-modal")).toBeInTheDocument());

    // 干净态直接关闭：零拦截
    fireEvent.click(screen.getByTestId("project-config-close"));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("project-config-close-confirm-dialog")).not.toBeInTheDocument();

    // 重新操作：在「模型与规格」把画幅改为 9:16，再去「图片规则」执行重置改写
    onClose.mockClear();
    rerender(<ProjectConfigModal onClose={onClose} />);
    fireEvent.change(screen.getByTestId("project-config-aspect-ratio"), { target: { value: "9:16" } });
    fireEvent.click(screen.getByTestId("project-config-tab-image"));
    fireEvent.click(screen.getByTestId("project-config-reset-image-avoid"));
    fireEvent.click(screen.getByTestId("project-config-reset-image-confirm"));

    // 未手动改动的 imageAvoidWords 同步为服务端新版，同时保留用户改过的 9:16
    await waitFor(() => expect(screen.getByDisplayValue("服务端重置后避免词")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("project-config-tab-specs"));
    expect((screen.getByTestId("project-config-aspect-ratio") as HTMLSelectElement).value).toBe("9:16");

    // 点击关闭弹出 3 钮确认，不立即关闭
    fireEvent.click(screen.getByTestId("project-config-close"));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId("project-config-close-confirm-dialog")).toBeInTheDocument();

    // 「继续编辑」回到弹窗
    fireEvent.click(screen.getByTestId("project-config-close-continue"));
    expect(screen.queryByTestId("project-config-close-confirm-dialog")).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    // 再次点击关闭并点「保存并关闭」
    fireEvent.click(screen.getByTestId("project-config-close"));
    fireEvent.click(screen.getByTestId("project-config-close-save"));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(saveCalls).toBe(1);
  });
});
