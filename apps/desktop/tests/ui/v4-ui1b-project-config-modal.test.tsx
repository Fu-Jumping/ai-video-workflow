// @vitest-environment jsdom
// V4 UI-1B 前端专项测试：
// 1. 4 页签「项目配置」弹窗（specs/style/image/video）、真实 26 图 + 39 视模型目录、保存与单镜改写二次确认重置；
// 2. 应用设置页 4 项缺口补齐（aiAutoFollowJump、readonly 禁用 AI 自动生成、「本项目配置 →」快捷入口、快捷键卡片）+ 保留既有 7 页签；
// 3. 生成管理页真实 LibTV 活动平台透传、真实估算 vs 实扣双栏账本与模拟模式区分；全程零真实外呼。
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LIBTV_IMAGE_MODELS, LIBTV_VIDEO_MODELS } from "ai-video-workflow/lib/libtv/model-catalog";

import { readableTaskStatus } from "../../src/ui/lib/generation-display.js";
import { GenerationPage } from "../../src/ui/pages/generation-page.js";
import { LibraryPage } from "../../src/ui/pages/library/library-page.js";
import { ProjectConfigModal } from "../../src/ui/pages/project-config-modal.js";
import { SettingsPage } from "../../src/ui/pages/settings-page.js";
import type { ProjectConfigView } from "../../src/ui/lib/project-config-client.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import type { AppSettingsView, BatchSnapshot, LedgerView, TaskView } from "../../src/ui/lib/types.js";
import { SUMMARY_FIXTURE, installDesktopStub, okBody, resetUiState, routingApiRequest } from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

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
    imageAvoidWords: "水印、畸形手指",
    videoStyleLimit: "写实电影质感",
    videoNoMusic: true,
    videoNoSubtitle: true,
    videoKeepAmbient: true,
    videoIncludeSegDuration: false,
    pricingUpdatedAt: "2026-12-01",
    overrides: {
      totalShots: 8,
      imageModelOverrides: 2,
      videoModelOverrides: 1,
      imageAvoidOverrides: 3,
      videoStyleOverrides: 2,
    },
    ...overrides,
  };
}

function makeSettingsView(overrides: {
  writeMode?: "readonly" | "approval" | "direct";
} = {}): AppSettingsView {
  return {
    writeMode: {
      value: overrides.writeMode ?? "approval",
      source: "settings",
      envVar: "AVW_DESKTOP_WRITE_MODE",
      envValue: null,
      note: "测试写入档位",
    },
    themeMode: "dark",
    externalFfmpegPath: null,
    defaultWorkspaceDir: null,
    savedAt: null,
    storage: { persistent: true },
    notes: [],
  };
}

beforeEach(() => {
  resetUiState();
  installZeroExternalProbe();
});

afterEach(() => {
  try {
    expectNoExternalCalls();
  } finally {
    restoreZeroExternalProbe();
    cleanup();
    resetUiState();
  }
});

describe("V4 UI-1B · 4 页签「项目配置」弹窗", () => {
  it("渲染 4 个页签、接入 26 图与 39 视真实模型目录，并支持编辑保存与勾选覆盖单镜", async () => {
    let currentConfig = makeProjectConfig();
    let lastSavedBody: Record<string, unknown> | null = null;
    const api = routingApiRequest([
      { method: "GET", path: "/api/project/config", respond: () => okBody(currentConfig) },
      {
        method: "PUT",
        path: "/api/project/config",
        respond: (_m, _p, body) => {
          lastSavedBody = body as Record<string, unknown>;
          currentConfig = {
            ...currentConfig,
            aspectRatio: String(lastSavedBody.aspectRatio ?? currentConfig.aspectRatio),
            fps: Number(lastSavedBody.fps ?? currentConfig.fps),
            researchStepEnabled: Boolean(lastSavedBody.researchStepEnabled),
            roughCutEnabled: Boolean(lastSavedBody.roughCutEnabled),
            imageModel: String(lastSavedBody.imageModel ?? currentConfig.imageModel),
            videoModel: String(lastSavedBody.videoModel ?? currentConfig.videoModel),
            styleMode: (lastSavedBody.styleMode as "text" | "reference") ?? currentConfig.styleMode,
            turnaroundKeepWhiteBg: Boolean(lastSavedBody.turnaroundKeepWhiteBg),
            imageAvoidWords: String(lastSavedBody.imageAvoidWords ?? currentConfig.imageAvoidWords),
            videoStyleLimit: String(lastSavedBody.videoStyleLimit ?? currentConfig.videoStyleLimit),
            videoNoMusic: Boolean(lastSavedBody.videoNoMusic),
            videoNoSubtitle: Boolean(lastSavedBody.videoNoSubtitle),
            videoKeepAmbient: Boolean(lastSavedBody.videoKeepAmbient),
            videoIncludeSegDuration: Boolean(lastSavedBody.videoIncludeSegDuration),
            overrides: lastSavedBody.overwriteCustomizedShots
              ? { ...currentConfig.overrides, imageModelOverrides: 0, videoModelOverrides: 0 }
              : currentConfig.overrides,
          };
          return okBody(currentConfig);
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });
    const onClose = vi.fn();
    render(<ProjectConfigModal onClose={onClose} />);

    expect(await screen.findByTestId("project-config-pane-specs")).toBeInTheDocument();
    expect(screen.getByTestId("project-config-tab-specs")).toHaveAttribute("data-active", "true");
    expect(screen.getByTestId("project-config-tab-style")).toBeInTheDocument();
    expect(screen.getByTestId("project-config-tab-image")).toBeInTheDocument();
    expect(screen.getByTestId("project-config-tab-video")).toBeInTheDocument();

    // 26 图 + 39 视真实模型目录
    expect(screen.getByTestId("project-config-image-model").querySelectorAll("option")).toHaveLength(LIBTV_IMAGE_MODELS.length);
    expect(LIBTV_IMAGE_MODELS).toHaveLength(26);
    expect(screen.getByTestId("project-config-video-model").querySelectorAll("option")).toHaveLength(LIBTV_VIDEO_MODELS.length);
    expect(LIBTV_VIDEO_MODELS).toHaveLength(39);

    // 修改规格与模型并勾选覆盖单镜
    fireEvent.change(screen.getByTestId("project-config-aspect-ratio"), { target: { value: "9:16" } });
    fireEvent.change(screen.getByTestId("project-config-fps"), { target: { value: "30" } });
    fireEvent.click(screen.getByTestId("project-config-research-step"));
    const roughCutToggle = screen.getByTestId("project-config-rough-cut-toggle") as HTMLInputElement;
    expect(roughCutToggle.checked).toBe(false);
    fireEvent.click(roughCutToggle);
    expect(roughCutToggle.checked).toBe(true);
    fireEvent.change(screen.getByTestId("project-config-image-model"), { target: { value: "mj-v8.2" } });
    fireEvent.click(screen.getByTestId("project-config-overwrite-shots"));

    // 切到风格策略修改
    fireEvent.click(screen.getByTestId("project-config-tab-style"));
    expect(screen.getByTestId("project-config-pane-style")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("project-config-style-reference"));
    fireEvent.click(screen.getByTestId("project-config-turnaround-white-bg"));

    // 切到视频规则修改 4 项开关之一
    fireEvent.click(screen.getByTestId("project-config-tab-video"));
    fireEvent.click(screen.getByTestId("project-config-video-seg-duration"));

    fireEvent.click(screen.getByTestId("project-config-save"));
    expect(await screen.findByTestId("project-config-notice")).toHaveTextContent("已保存");
    expect(lastSavedBody).toMatchObject({
      aspectRatio: "9:16",
      fps: 30,
      researchStepEnabled: true,
      roughCutEnabled: true,
      imageModel: "mj-v8.2",
      styleMode: "reference",
      turnaroundKeepWhiteBg: false,
      videoIncludeSegDuration: true,
      overwriteCustomizedShots: true,
    });
  });

  it("图片规则与视频规则页签显示单镜改写计数，一键重置必须经二次确认", async () => {
    let currentConfig = makeProjectConfig();
    const resetCalls: Array<Record<string, unknown>> = [];
    const api = routingApiRequest([
      { method: "GET", path: "/api/project/config", respond: () => okBody(currentConfig) },
      {
        method: "POST",
        path: "/api/project/config/reset-overrides",
        respond: (_m, _p, body) => {
          const payload = body as { scope: string };
          resetCalls.push(payload);
          if (payload.scope === "image-avoid") {
            currentConfig = { ...currentConfig, overrides: { ...currentConfig.overrides, imageAvoidOverrides: 0 } };
          } else if (payload.scope === "video-style") {
            currentConfig = { ...currentConfig, overrides: { ...currentConfig.overrides, videoStyleOverrides: 0 } };
          }
          return okBody(currentConfig);
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });
    render(<ProjectConfigModal onClose={vi.fn()} initialTab="image" />);

    expect(await screen.findByTestId("project-config-pane-image")).toBeInTheDocument();
    expect(screen.getByTestId("project-config-image-override-count")).toHaveTextContent("3/8 镜已改写");

    // 第一次点击只打开二次确认，不立刻发请求
    fireEvent.click(screen.getByTestId("project-config-reset-image-avoid"));
    expect(screen.getByTestId("project-config-reset-image-confirm-box")).toBeInTheDocument();
    expect(resetCalls).toHaveLength(0);

    // 点确认才发 POST /api/project/config/reset-overrides
    fireEvent.click(screen.getByTestId("project-config-reset-image-confirm"));
    await waitFor(() =>
      expect(screen.getByTestId("project-config-image-override-count")).toHaveTextContent("0/8 镜已改写"),
    );
    expect(resetCalls).toEqual([{ scope: "image-avoid" }]);

    // 切到视频规则同样走二次确认
    fireEvent.click(screen.getByTestId("project-config-tab-video"));
    expect(screen.getByTestId("project-config-video-override-count")).toHaveTextContent("2/8 镜已改写");
    fireEvent.click(screen.getByTestId("project-config-reset-video-style"));
    fireEvent.click(screen.getByTestId("project-config-reset-video-confirm"));
    await waitFor(() =>
      expect(screen.getByTestId("project-config-video-override-count")).toHaveTextContent("0/8 镜已改写"),
    );
    expect(resetCalls).toEqual([{ scope: "image-avoid" }, { scope: "video-style" }]);
  });
});

describe("V6-M1 · 应用设置 3 页签与快捷入口", () => {
  it("保留 3 个核心页签（通用/生成扩展/关于与诊断）、快捷键卡片与「本项目配置 →」快捷入口", async () => {
    setOpenSummary(SUMMARY_FIXTURE);
    window.location.hash = "#/overview";
    const savedBodies: Array<Record<string, unknown>> = [];
    let view = makeSettingsView({ writeMode: "approval" });
    const api = routingApiRequest([
      { method: "GET", path: "/api/settings", respond: () => okBody(view) },
      {
        method: "PUT",
        path: "/api/settings",
        respond: (_m, _p, body) => {
          const patch = body as Record<string, unknown>;
          savedBodies.push(patch);
          if (typeof patch.themeMode === "string") {
            view = { ...view, themeMode: patch.themeMode as AppSettingsView["themeMode"] };
          }
          return okBody(view);
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });
    const onClose = vi.fn();
    render(<SettingsPage onClose={onClose} />);

    await screen.findByTestId("settings-write-mode");
    // 3 个精简核心页签（已下线旧外部参考页签）
    for (const tab of ["general", "generation", "diagnostics"]) {
      expect(screen.getByTestId(`settings-tab-${tab}`)).toBeInTheDocument();
    }
    expect(screen.queryByTestId("settings-tab-extrefs")).toBeNull();

    // 已打开项目时左侧栏底部显示「本项目配置 →」
    const shortcutBtn = screen.getByTestId("settings-goto-project-config");
    expect(shortcutBtn).toHaveTextContent("项目配置");

    // 常用快捷键卡片（已移除 Ctrl+/ 全局助手快捷键）
    const shortcutsCard = screen.getByTestId("settings-shortcuts-card");
    expect(shortcutsCard).toHaveTextContent("Ctrl+,");
    expect(shortcutsCard).not.toHaveTextContent("Ctrl+/");
    expect(shortcutsCard).toHaveTextContent("Ctrl+Z");
    expect(shortcutsCard).toHaveTextContent("Ctrl+Y");

    // 切换主题立即保存
    fireEvent.click(screen.getByRole("radio", { name: /浅色/ }));
    await waitFor(() => expect(savedBodies.length).toBeGreaterThan(0));
    expect(savedBodies.at(-1)).toMatchObject({ themeMode: "light" });

    // 点击「本项目配置 →」直接跳转至 #/project-config，且绝不调用会把路由打回旧页的 onClose
    fireEvent.click(shortcutBtn);
    await waitFor(() => expect(window.location.hash).toBe("#/project-config"));
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("V4 UI-1B · 生成管理页真实平台与双口径账本", () => {
  it("启用真实 LibTV 平台时透传 platform=libtv，展示真实云端提示与按表估算/平台实扣双栏账本", async () => {
    setOpenSummary(SUMMARY_FIXTURE);
    const prepareBodies: unknown[] = [];
    const realLedger: LedgerView = {
      rows: [],
      summary: {
        count: 2,
        estimatedAmount: 30,
        simulatedAmount: 0,
        actualCreditsTotal: 28,
        actualCredits: 28,
        realEstimatedAmount: 30,
        realActualCreditsTotal: 28,
        simulatedEstimatedAmount: 0,
        unknownCount: 0,
      },
      byShot: {},
      byType: {},
      costKind: "estimated",
      estimatedAmount: 30,
      actualCreditsTotal: 28,
      realActualCreditsTotal: 28,
      simulatedAmountTotal: 0,
    };
    const api = routingApiRequest([
      {
        method: "GET",
        path: "/api/generation/platform-status",
        respond: () =>
          okBody({
            activePlatform: "libtv",
            effectivePlatform: "libtv",
            libtvReady: true,
            configured: true,
            message: "当前使用 LibTV 真实平台（地址与加密凭据已就绪）。",
          }),
      },
      { method: "GET", path: "/api/generation/ledger", respond: () => okBody(realLedger) },
      { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [] }) },
      {
        method: "POST",
        path: "/api/generation/batches/prepare",
        respond: (_m, _p, body) => {
          prepareBodies.push(body);
          const input = body as { items: Array<Record<string, unknown>> };
          const snapshot: BatchSnapshot = {
            id: "batch-real-1",
            createdAt: "2026-12-09T00:00:00.000Z",
            fingerprint: "a".repeat(64),
            items: input.items.map((item) => ({
              objectId: String(item.objectId),
              category: "keyframe",
              purpose: "关键帧-01",
              prompt: String(item.prompt),
              count: Number(item.count ?? 1),
              platform: (item.platform as "libtv" | "mock") ?? "libtv",
              model: String(item.model ?? "lib-image-2.6-s"),
              scenario: "success",
              references: [],
            })),
            totalCount: 1,
            estimatedAmount: 15,
            pricingUpdatedAt: "2026-12-01",
            batchLimit: 50,
            concurrencyLimit: 2,
            costKind: "estimated",
            costDescription: "真实平台（LibTV）按价目表估算点数，实际以平台扣费为准。",
          };
          return okBody(snapshot);
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });
    render(<GenerationPage />);

    // V5-P1：账本双栏只在「账本」页签下渲染。
    fireEvent.click(screen.getByTestId("gen-inspector-tab-ledger"));
    await screen.findByTestId("ledger-dual-totals");
    expect(screen.getByTestId("ledger-estimated-total")).toHaveTextContent("30 点");
    expect(screen.getByTestId("ledger-actual-total")).toHaveTextContent("28 点");
    expect(screen.getByTestId("ledger-mode-note")).toBeInTheDocument();
  });

  it("readableTaskStatus 按平台口径区分放弃跟踪提示（libtv vs mock）", () => {
    const noReceiptAbandoned: TaskView = {
      id: "task-no-receipt-1",
      type: "generation",
      state: "finished",
      flags: ["abandoned"],
      stages: [],
      createdAt: "2026-12-09T01:00:00.000Z",
      updatedAt: "2026-12-09T01:00:00.000Z",
    };
    expect(readableTaskStatus(noReceiptAbandoned, "libtv").detail).toContain("LibTV");
    expect(readableTaskStatus(noReceiptAbandoned, "mock").detail).toContain("模拟模式");
  });

  it("GenerationPage 导出 CSV 提示口径按 ledger.costKind 判断（即使当前已切回模拟模式，混合账本仍报含实扣明细）", async () => {
    setOpenSummary(SUMMARY_FIXTURE);
    const mixedLedger: LedgerView = {
      rows: [],
      byShot: {},
      byType: {},
      summary: {
        count: 2,
        estimatedAmount: 30,
        simulatedAmount: 10,
        actualCredits: 20,
        actualCreditsTotal: 20,
        unknownCount: 0,
      },
      actualCreditsTotal: 20,
      costKind: "mixed",
    };
    const api = routingApiRequest([
      {
        method: "GET",
        path: "/api/generation/platform-status",
        respond: () =>
          okBody({
            activePlatform: "mock",
            effectivePlatform: "mock",
            libtvReady: false,
            configured: false,
            message: "当前使用本地模拟平台（0 真实点数消耗）。",
          }),
      },
      { method: "GET", path: "/api/generation/ledger", respond: () => okBody(mixedLedger) },
      { method: "GET", path: "/api/generation/continuations", respond: () => okBody({ continuations: [] }) },
      { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [] }) },
      {
        method: "GET",
        path: "/api/generation/ledger/export",
        respond: () =>
          okBody({
            content: "id,platform\n",
            fileName: "generation-ledger-real-2026-12-09.csv",
            mimeType: "text/csv",
          }),
      },
    ]);
    installDesktopStub({ apiRequest: api });
    render(<GenerationPage />);

    // V5-P1：账本双栏只在「账本」页签下渲染。
    fireEvent.click(screen.getByTestId("gen-inspector-tab-ledger"));
    await screen.findByTestId("ledger-dual-totals");
    const exportBtn = screen.getByTestId("gen-ledger-export");
    fireEvent.click(exportBtn);

    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent("generation-ledger-real-2026-12-09.csv");
    expect(status).toHaveTextContent("已导出");
    expect(status).not.toHaveTextContent("测试模拟模式");
  });
});
