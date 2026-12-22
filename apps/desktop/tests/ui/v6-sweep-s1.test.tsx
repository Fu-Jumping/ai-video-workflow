// @vitest-environment jsdom
// V6 Full UI Sweep — S1（壳层、路由、通用控件、开始页、应用设置、项目配置）回归测试套件。
// 覆盖：SW-P0-01, SW-P0-02, SW-P0-12, SW-P1-01, SW-P1-03, SW-P1-04, SW-P1-05, SW-P1-06,
//       SW-P1-07, SW-P1-08, SW-P2-02, SW-P2-03。
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { createRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { App } from "../../src/ui/app.js";
import { FocusTrapDialog } from "../../src/ui/components/focus-trap-dialog.js";
import { ProjectShell } from "../../src/ui/components/project-navigation.js";
import { Badge } from "../../src/ui/components/ui/badge.js";
import { Checkbox } from "../../src/ui/components/ui/checkbox.js";
import { ExternalLinkConfirmDialog } from "../../src/ui/components/ui/external-link-confirm-dialog.js";
import { rememberWorkspaceShot, useWorkspaceShot } from "../../src/ui/components/workspace/workspace-selection.js";
import { getGenerationPlatformStatus, type ProjectConfigView } from "../../src/ui/lib/project-config-client.js";
import { rememberRecentProject } from "../../src/ui/lib/recent-projects.js";
import { navigate, registerNavigationGuard, resolveRoute, routeHref } from "../../src/ui/lib/router.js";
import { getOpenSummary, setOpenSummary } from "../../src/ui/lib/session-store.js";
import { useWriteMode } from "../../src/ui/lib/shell-status.js";
import type { AppSettingsView, OpenProjectSummary, WriteMode } from "../../src/ui/lib/types.js";
import { OpenProjectPage } from "../../src/ui/pages/open-project-page.js";
import { ProjectConfigModal } from "../../src/ui/pages/project-config-modal.js";
import { ExternalRefsSettingsPane, SettingsPage } from "../../src/ui/pages/settings-page.js";
import {
  SUMMARY_FIXTURE,
  errorBody,
  installDesktopStub,
  mediaBody,
  okBody,
  overviewBody,
  resetUiState,
  routingApiRequest,
} from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

function makeSettingsView(overrides: Partial<AppSettingsView> = {}): AppSettingsView {
  return {
    writeMode: {
      value: "approval",
      source: "settings",
      envVar: "AVW_DESKTOP_WRITE_MODE",
      envValue: null,
      note: "审批档",
    },
    themeMode: "dark",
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
    imageAvoidWords: "",
    videoStyleLimit: "",
    videoNoMusic: true,
    videoNoSubtitle: true,
    videoKeepAmbient: true,
    videoIncludeSegDuration: false,
    pricingUpdatedAt: "2026-12-01",
    overrides: {
      totalShots: 4,
      imageModelOverrides: 0,
      videoModelOverrides: 0,
      imageAvoidOverrides: 0,
      videoStyleOverrides: 0,
    },
    ...overrides,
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

describe("SW-P0-01 · 顶栏快捷切换项目（quickOpen）离开守卫保护", () => {
  it("存在阻止型 navigationGuard 且用户取消离开时，不调用 openProject 且原项目摘要保持不变；确认离开后再切换", async () => {
    const projectA: OpenProjectSummary = { ...SUMMARY_FIXTURE, projectName: "项目A", projectRoot: "E:/夹具/项目A" };
    const projectB: OpenProjectSummary = { ...SUMMARY_FIXTURE, projectName: "项目B", projectRoot: "E:/夹具/项目B" };
    setOpenSummary(projectA);
    rememberRecentProject(projectA);
    rememberRecentProject(projectB);

    const api = routingApiRequest([
      { method: "GET", path: "/api/project/overview", respond: () => overviewBody() },
      { method: "GET", path: "/api/project/media-status", respond: () => mediaBody() },
      { method: "GET", path: "/api/proposals", respond: () => okBody({ proposals: [] }) },
      { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [] }) },
      { method: "GET", path: "/api/settings", respond: () => okBody(makeSettingsView()) },
      { method: "POST", path: "/api/project/open", respond: () => okBody(projectB) },
    ]);
    installDesktopStub({ apiRequest: api });

    let pendingProceed: (() => void) | null = null;
    const unregister = registerNavigationGuard((proceed) => {
      pendingProceed = proceed;
    });

    window.location.hash = "#/planning";
    render(
      <ProjectShell current="planning">
        <div>工作区草稿</div>
      </ProjectShell>,
    );

    fireEvent.click(screen.getByTestId("titlebar-project-menu-trigger"));
    const menu = await screen.findByTestId("titlebar-project-menu");
    const targetItem = Array.from(menu.querySelectorAll("button[role='menuitem']")).find((btn) =>
      btn.textContent?.includes("项目B"),
    );
    expect(targetItem).toBeTruthy();

    fireEvent.click(targetItem!);
    expect(pendingProceed).not.toBeNull();
    // 用户尚未放行：不得调用 openProject，摘要仍为项目A
    expect(api.calls("POST", "/api/project/open")).toBe(0);
    expect(getOpenSummary()?.projectRoot).toBe("E:/夹具/项目A");
    expect(screen.queryByTestId("titlebar-project-menu")).toBeNull();

    // 用户取消离开：不继续调用 openProject
    pendingProceed = null;
    expect(api.calls("POST", "/api/project/open")).toBe(0);
    expect(getOpenSummary()?.projectRoot).toBe("E:/夹具/项目A");

    // 再次触发并确认放行：调用 openProject 并切换至 overview + 项目B
    fireEvent.click(screen.getByTestId("titlebar-project-menu-trigger"));
    const menu2 = await screen.findByTestId("titlebar-project-menu");
    const targetItem2 = Array.from(menu2.querySelectorAll("button[role='menuitem']")).find((btn) =>
      btn.textContent?.includes("项目B"),
    );
    fireEvent.click(targetItem2!);
    expect(pendingProceed).not.toBeNull();
    await act(async () => {
      pendingProceed!();
    });

    await waitFor(() => expect(api.calls("POST", "/api/project/open")).toBe(1));
    await waitFor(() => expect(getOpenSummary()?.projectRoot).toBe("E:/夹具/项目B"));
    expect(window.location.hash).toBe("#/overview");
    unregister();
  });
});

describe("SW-P0-02 · router.ts 审核路由 batch 参数解析与生成", () => {
  it("支持 review?batch=... 解析、序列化，并忽略非 review 页的 batch 参数", () => {
    window.location.hash = "#/review?batch=__unpushed__";
    expect(resolveRoute()).toEqual({ name: "review", params: { batch: "__unpushed__" } });

    window.location.hash = "#/review?proposal=prop-1&shot=shot-002&batch=batch-09";
    expect(resolveRoute()).toEqual({
      name: "review",
      params: { proposal: "prop-1", shot: "shot-002", batch: "batch-09" },
    });

    expect(routeHref("review", { batch: "batch-09" })).toBe("#/review?batch=batch-09");
    navigate("review", { batch: "__unpushed__" });
    expect(window.location.hash).toBe("#/review?batch=__unpushed__");

    window.location.hash = "#/overview?batch=batch-09";
    expect(resolveRoute()).toEqual({ name: "overview", params: {} });
  });
});

describe("SW-P0-12 · 开始页零裸纯文字按钮", () => {
  it("新建弹窗取消按钮与错误详情切换按钮均带图标与非纯透明样式类", async () => {
    installDesktopStub({
      apiRequest: vi.fn(async () => errorBody("not-a-project", "不是创作项目")),
    });
    render(<OpenProjectPage initialAction="new" />);

    const cancelBtn = await screen.findByRole("button", { name: "取消" });
    expect(cancelBtn).toHaveClass("start-btn-quiet");
    expect(cancelBtn.querySelector("svg")).not.toBeNull();

    fireEvent.click(cancelBtn);
    fireEvent.click(screen.getByTestId("toggle-manual-path"));
    fireEvent.change(screen.getByLabelText("项目路径"), { target: { value: "E:/夹具/坏目录" } });
    fireEvent.click(screen.getByTestId("manual-open-submit"));

    const detailsToggle = await screen.findByTestId("open-error-details-toggle");
    expect(detailsToggle).toHaveClass("start-details-toggle");
    expect(detailsToggle.querySelector("svg")).not.toBeNull();
  });
});

describe("SW-P1-01 · 设置页诊断预览失败不触发 useEffect 死循环", () => {
  it("GET /api/diagnostics/preview 失败时仅请求 1 次；手动点击刷新可再次请求", async () => {
    const api = routingApiRequest([
      { method: "GET", path: "/api/settings", respond: () => okBody(makeSettingsView()) },
      { method: "GET", path: "/api/diagnostics/preview", respond: () => errorBody("service-unreachable", "预览暂不可用") },
      { method: "GET", path: "/api/settings/about", respond: () => errorBody("service-unreachable", "skip") },
    ]);
    installDesktopStub({ apiRequest: api });
    render(<SettingsPage />);

    fireEvent.click(await screen.findByTestId("settings-tab-diagnostics"));
    await screen.findByTestId("diagnostics-error");
    await new Promise((r) => setTimeout(r, 40));
    expect(api.calls("GET", "/api/diagnostics/preview")).toBe(1);

    fireEvent.click(screen.getByTestId("diagnostics-preview-refresh"));
    await waitFor(() => expect(api.calls("GET", "/api/diagnostics/preview")).toBe(2));
  });
});

describe("SW-P1-03 · dreamina 平台状态透传与项目配置 21:9 画幅", () => {
  it("getGenerationPlatformStatus 原样透传 dreamina 与 dreaminaReady", async () => {
    const api = routingApiRequest([
      {
        method: "GET",
        path: "/api/generation/platform-status",
        respond: () =>
          okBody({
            activePlatform: "dreamina",
            effectivePlatform: "dreamina",
            libtvReady: false,
            dreaminaReady: true,
            configured: true,
            message: "即梦已就绪",
          }),
      },
    ]);
    installDesktopStub({ apiRequest: api });
    const status = await getGenerationPlatformStatus();
    expect(status.activePlatform).toBe("dreamina");
    expect(status.effectivePlatform).toBe("dreamina");
    expect(status.dreaminaReady).toBe(true);
    expect(status.message).toBe("即梦已就绪");
  });

  it("ProjectConfigModal 支持选择 21:9 并保存，卸载后不落状态", async () => {
    let savedAspect = "";
    let resolveLoad!: (res: ReturnType<typeof okBody>) => void;
    const delayedLoad = new Promise<ReturnType<typeof okBody>>((resolve) => {
      resolveLoad = resolve;
    });

    const api = routingApiRequest([
      { method: "GET", path: "/api/project/config", respond: () => okBody(makeProjectConfig()) },
      {
        method: "PUT",
        path: "/api/project/config",
        respond: (_m, _p, body) => {
          const payload = body as { aspectRatio: string };
          savedAspect = payload.aspectRatio;
          return okBody(makeProjectConfig({ aspectRatio: payload.aspectRatio }));
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });

    const { unmount } = render(<ProjectConfigModal onClose={() => undefined} />);
    const ratioSelect = (await screen.findByTestId("project-config-aspect-ratio")) as HTMLSelectElement;
    expect(Array.from(ratioSelect.options).map((opt) => opt.value)).toContain("21:9");

    fireEvent.change(ratioSelect, { target: { value: "21:9" } });
    fireEvent.click(screen.getByTestId("project-config-save"));
    await waitFor(() => expect(savedAspect).toBe("21:9"));
    unmount();

    // 验证卸载守卫：未完成请求晚到不抛错
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const apiDelayed = routingApiRequest([{ method: "GET", path: "/api/project/config", respond: () => delayedLoad }]);
      installDesktopStub({ apiRequest: apiDelayed });
      const view2 = render(<ProjectConfigModal onClose={() => undefined} />);
      view2.unmount();
      await act(async () => {
        resolveLoad(okBody(makeProjectConfig()));
      });
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });
});

describe("SW-P1-04 · App 恢复项目失败时保留壳层并提供重试/回开始页", () => {
  it("restoreError 态包在 OpenProjectShell 内，可点击重试恢复或返回开始页", async () => {
    let refreshCount = 0;
    const api = routingApiRequest([
      {
        method: "POST",
        path: "/api/project/refresh",
        respond: () => {
          refreshCount += 1;
          if (refreshCount === 1) return errorBody("service-unreachable", "引擎暂未响应");
          return okBody(SUMMARY_FIXTURE);
        },
      },
      { method: "GET", path: "/api/project/overview", respond: () => overviewBody() },
      { method: "GET", path: "/api/project/media-status", respond: () => mediaBody() },
      { method: "GET", path: "/api/proposals", respond: () => okBody({ proposals: [] }) },
      { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [] }) },
      { method: "GET", path: "/api/settings", respond: () => okBody(makeSettingsView()) },
    ]);
    installDesktopStub({ apiRequest: api });

    window.location.hash = "#/overview";
    render(<App />);

    expect(await screen.findByTestId("app-titlebar")).toBeInTheDocument();
    expect(await screen.findByTestId("restore-project-retry")).toBeInTheDocument();
    expect(screen.getByTestId("restore-project-home")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("恢复失败");

    fireEvent.click(screen.getByTestId("restore-project-retry"));
    await waitFor(() => expect(getOpenSummary()?.projectRoot).toBe(SUMMARY_FIXTURE.projectRoot));
    expect(await screen.findByTestId("project-sidebar")).toBeInTheDocument();

    // 验证「返回开始页」路径
    resetUiState();
    refreshCount = 0;
    const apiFail = routingApiRequest([
      { method: "POST", path: "/api/project/refresh", respond: () => errorBody("project-read-failed", "无法读取") },
      { method: "GET", path: "/api/settings", respond: () => okBody(makeSettingsView()) },
    ]);
    installDesktopStub({ apiRequest: apiFail });
    window.location.hash = "#/overview";
    render(<App />);
    fireEvent.click(await screen.findByTestId("restore-project-home"));
    expect(window.location.hash).toBe("#/open");
  });
});

describe("SW-P1-05 · handleSaveExternalFfmpeg 走 persistPatch 闭环与外部参考刷新守卫", () => {
  it("保存外部 FFmpeg 路径期间点击完成会等待落盘完成，并广播 avw-settings-updated", async () => {
    let resolveSave!: (res: ReturnType<typeof okBody>) => void;
    const savePromise = new Promise<ReturnType<typeof okBody>>((resolve) => {
      resolveSave = resolve;
    });

    const api = routingApiRequest([
      { method: "GET", path: "/api/settings", respond: () => okBody(makeSettingsView()) },
      { method: "GET", path: "/api/diagnostics/preview", respond: () => okBody({ ok: true, fileName: "d.zip", generatedAt: "2026-12-18T00:00:00Z", entries: [], checks: [] }) },
      { method: "PUT", path: "/api/settings", respond: () => savePromise },
    ]);
    installDesktopStub({ apiRequest: api });

    const updatedListener = vi.fn();
    window.addEventListener("avw-settings-updated", updatedListener);
    const onClose = vi.fn();

    try {
      render(<SettingsPage onClose={onClose} />);
      fireEvent.click(await screen.findByTestId("settings-tab-diagnostics"));
      const input = await screen.findByTestId("settings-external-ffmpeg-input");
      fireEvent.change(input, { target: { value: "D:/tools/ffmpeg.exe" } });
      fireEvent.click(screen.getByTestId("settings-external-ffmpeg-save"));

      // 保存尚未落盘时点击完成：应等待 inFlightRef
      fireEvent.click(screen.getByTestId("settings-done"));
      expect(onClose).not.toHaveBeenCalled();

      await act(async () => {
        resolveSave(okBody(makeSettingsView({ externalFfmpegPath: "D:/tools/ffmpeg.exe" })));
      });
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      expect(updatedListener).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("avw-settings-updated", updatedListener);
    }
  });

  it("ExternalRefsSettingsPane 多选添加部分失败时仍刷新列表并保留错误提示", async () => {
    let addCalls = 0;
    const refsAfter: Array<{ id: string; label: string; path: string; kind: "file"; grant: "persistent"; exists: boolean }> = [];
    const api = routingApiRequest([
      { method: "GET", path: "/api/project/external-refs", respond: () => okBody({ refs: refsAfter }) },
      {
        method: "POST",
        path: "/api/project/external-refs",
        respond: () => {
          addCalls += 1;
          if (addCalls === 1) {
            refsAfter.push({ id: "ref-1", label: "ref-1.png", path: "E:/refs/1.png", kind: "file", grant: "persistent", exists: false });
            return okBody({ ref: refsAfter[0] });
          }
          return errorBody("invalid-input", "第二个文件不可读取");
        },
      },
    ]);
    installDesktopStub({
      apiRequest: api,
      selectFiles: vi.fn(async () => ["E:/refs/1.png", "E:/refs/2.png"]),
    });

    render(<ExternalRefsSettingsPane projectKey="E:/夹具/项目A" />);
    await screen.findByTestId("external-refs-empty");
    fireEvent.click(screen.getByTestId("external-refs-add"));

    await waitFor(() => expect(screen.getAllByTestId("external-ref-row")).toHaveLength(1));
    const alertEl = screen.getByRole("alert");
    expect(alertEl).toHaveTextContent("第二个文件不可读取");
    const missingBadge = screen.getByText("文件缺失");
    expect(missingBadge.className).toContain("bg-[var(--wb-warn-wash)]");
    expect(missingBadge.className).not.toContain("bg-amber-500/15");
  });
});

describe("SW-P1-06 · Checkbox 与 Badge 双主题高对比语义类", () => {
  it("不包含硬编码 border-white / bg-white / text-white", () => {
    const { container } = render(
      <>
        <Checkbox aria-label="勾选对比" defaultChecked />
        <Badge variant="running">执行中</Badge>
        <Badge variant="destructive">失败</Badge>
      </>,
    );
    const checkbox = screen.getByLabelText("勾选对比");
    expect(checkbox.className).toContain("checked:after:border-primary-foreground");
    expect(checkbox.className).not.toContain("border-white");

    const runningDot = container.querySelector(".animate-pulse-dot");
    expect(runningDot?.className).toContain("bg-primary-foreground");
    expect(runningDot?.className).not.toContain("bg-white");

    const destructiveBadge = screen.getByText("失败");
    expect(destructiveBadge.className).toContain("text-[var(--wb-danger)]");
    expect(destructiveBadge.className).not.toContain("text-white");
  });
});

describe("SW-P1-07 · Ctrl+, 模态守卫、ExternalLinkConfirmDialog z-[90] 与 FocusTrapDialog isConnected", () => {
  it("其他模态框打开时忽略 Ctrl+,；设置内按 Ctrl+, 等待落盘后再关闭", async () => {
    let resolveSave!: (res: ReturnType<typeof okBody>) => void;
    const savePromise = new Promise<ReturnType<typeof okBody>>((resolve) => {
      resolveSave = resolve;
    });

    const api = routingApiRequest([
      { method: "GET", path: "/api/settings", respond: () => okBody(makeSettingsView()) },
      { method: "PUT", path: "/api/settings", respond: () => savePromise },
    ]);
    installDesktopStub({ apiRequest: api });

    window.location.hash = "#/open?action=new";
    render(<App />);

    // 1. 新建作品弹窗打开时按 Ctrl+, 不叠开应用设置
    expect(await screen.findByTestId("create-project-dialog")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: ",", ctrlKey: true });
    expect(screen.queryByTestId("settings-page")).toBeNull();

    // 关掉新建弹窗后按 Ctrl+, 打开应用设置
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    fireEvent.keyDown(window, { key: ",", ctrlKey: true });
    expect(await screen.findByTestId("settings-page")).toBeInTheDocument();

    // 2. 设置页有保存未落盘时按 Ctrl+, 会走 close() 等待保存完成再关闭
    await screen.findByTestId("settings-write-mode");
    fireEvent.click(screen.getByRole("radio", { name: /直写档/ }));
    fireEvent.keyDown(window, { key: ",", ctrlKey: true });
    expect(screen.getByTestId("settings-page")).toBeInTheDocument();

    await act(async () => {
      resolveSave(okBody(makeSettingsView({ writeMode: { value: "direct", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE", envValue: null, note: "直写档" } })));
    });
    await waitFor(() => expect(screen.queryByTestId("settings-page")).toBeNull());
  });

  it("ExternalLinkConfirmDialog 默认 z-[90] 且仅在点击遮罩本身时关闭", () => {
    const onClose = vi.fn();
    render(<ExternalLinkConfirmDialog url="https://example.com" onClose={onClose} />);
    const dialog = screen.getByTestId("external-link-dialog");
    expect(dialog.className).toContain("z-[90]");
    expect(dialog.className).toContain("pt-11");

    // 点击内部卡片不关闭
    fireEvent.mouseDown(screen.getByText("打开外部网页"));
    expect(onClose).not.toHaveBeenCalled();

    // 点击遮罩关闭
    fireEvent.mouseDown(dialog);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("FocusTrapDialog 在 returnFocusRef 节点已从 DOM 移除时安全回退至仍在树内的 priorFocus", () => {
    const detachedRef = createRef<HTMLButtonElement>();
    function Harness() {
      const [open, setOpen] = useState(false);
      const [showTarget, setShowTarget] = useState(true);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>触发按钮</button>
          {showTarget && <button type="button" ref={detachedRef}>会被移除的归还目标</button>}
          {open && (
            <FocusTrapDialog label="测试弹窗" returnFocusRef={detachedRef} onClose={() => setOpen(false)}>
              <button
                type="button"
                onClick={() => {
                  setShowTarget(false);
                  setOpen(false);
                }}
              >
                移除目标并关闭
              </button>
            </FocusTrapDialog>
          )}
        </>
      );
    }
    render(<Harness />);
    const trigger = screen.getByRole("button", { name: "触发按钮" });
    trigger.focus();
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "移除目标并关闭" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(trigger).toHaveFocus();
  });
});

describe("SW-P1-08 · useWriteMode 共享 Hook", () => {
  function WriteModeProbe() {
    const mode = useWriteMode();
    return <span data-testid="write-mode-probe">{mode}</span>;
  }

  it("初始化读取 writeMode，监听 avw-settings-updated（含事件体与无事件体回读），并在接口失败时安全回退", async () => {
    let currentMode: WriteMode = "readonly";
    const api = routingApiRequest([
      {
        method: "GET",
        path: "/api/settings/write-mode",
        respond: () => okBody({ mode: currentMode, source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" }),
      },
    ]);
    installDesktopStub({ apiRequest: api });

    const { unmount } = render(<WriteModeProbe />);
    await waitFor(() => expect(screen.getByTestId("write-mode-probe")).toHaveTextContent("readonly"));

    act(() => {
      window.dispatchEvent(
        new CustomEvent("avw-settings-updated", { detail: makeSettingsView({ writeMode: { value: "direct", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE", envValue: null, note: "直写" } }) }),
      );
    });
    expect(screen.getByTestId("write-mode-probe")).toHaveTextContent("direct");

    currentMode = "approval";
    act(() => {
      window.dispatchEvent(new CustomEvent("avw-settings-updated"));
    });
    await waitFor(() => expect(screen.getByTestId("write-mode-probe")).toHaveTextContent("approval"));
    unmount();

    // 接口报错时温和回退 "approval"
    installDesktopStub({ apiRequest: routingApiRequest([]) });
    render(<WriteModeProbe />);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByTestId("write-mode-probe")).toHaveTextContent("approval");
  });
});

describe("SW-P2-03 · App 切换项目时重置提案与工作区记忆", () => {
  it("项目根变化时清空前项目遗留的 workspace 镜头选择", async () => {
    const projectA: OpenProjectSummary = { ...SUMMARY_FIXTURE, projectName: "项目A", projectRoot: "E:/夹具/项目A" };
    const projectB: OpenProjectSummary = { ...SUMMARY_FIXTURE, projectName: "项目B", projectRoot: "E:/夹具/项目B" };
    setOpenSummary(projectA);
    rememberWorkspaceShot(projectA.projectRoot, "shot-002");

    function ShotProbe({ root }: { root: string }) {
      const shot = useWorkspaceShot(root);
      return <span data-testid="shot-probe">{shot ?? "none"}</span>;
    }

    const api = routingApiRequest([
      { method: "GET", path: "/api/project/overview", respond: () => overviewBody() },
      { method: "GET", path: "/api/project/media-status", respond: () => mediaBody() },
      { method: "GET", path: "/api/proposals", respond: () => okBody({ proposals: [] }) },
      { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [] }) },
      { method: "GET", path: "/api/settings", respond: () => okBody(makeSettingsView()) },
    ]);
    installDesktopStub({ apiRequest: api });
    window.location.hash = "#/overview";

    render(
      <>
        <App />
        <ShotProbe root={projectA.projectRoot} />
      </>,
    );
    expect(screen.getByTestId("shot-probe")).toHaveTextContent("shot-002");

    await act(async () => {
      setOpenSummary(projectB);
    });
    await waitFor(() => expect(screen.getByTestId("shot-probe")).toHaveTextContent("none"));
  });
});

describe("SW-P2-02 · D13 禁止正则 exec 调用静态回归检查", () => {
  it("apps/desktop/src/ui 下不存在任何正则 exec 调用", () => {
    const uiRoot = [
      path.resolve(process.cwd(), "src/ui"),
      path.resolve(process.cwd(), "apps/desktop/src/ui"),
    ].find((candidate) => existsSync(candidate));
    expect(uiRoot).toBeDefined();

    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        const full = path.join(dir, entry);
        if (statSync(full).isDirectory()) walk(full);
        else if (/\.(ts|tsx|js|jsx|mjs)$/u.test(entry)) files.push(full);
      }
    };
    walk(uiRoot!);

    const forbidden = ["", "exec("].join(".");
    const hits: string[] = [];
    for (const file of files) {
      const content = readFileSync(file, "utf8");
      if (content.includes(forbidden)) hits.push(file);
    }
    expect(hits).toEqual([]);
  });
});
