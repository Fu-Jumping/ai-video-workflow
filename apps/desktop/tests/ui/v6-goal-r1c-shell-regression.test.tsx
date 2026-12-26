// @vitest-environment jsdom
// V6 Goal Audit R1-C 回归测试（Part A：外壳、路由、总览、应用设置、项目配置与辅助交互 U1-03..U1-16）。
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { App } from "../../src/ui/app.js";
import { CompletionReceipts } from "../../src/ui/components/completion-receipts.js";
import { FocusTrapDialog } from "../../src/ui/components/focus-trap-dialog.js";
import { ProjectShell } from "../../src/ui/components/project-navigation.js";
import { ExternalLinkConfirmDialog } from "../../src/ui/components/ui/external-link-confirm-dialog.js";
import { SplitPane } from "../../src/ui/components/ui/split-pane.js";
import { WriteModeBadge } from "../../src/ui/components/workspace/write-mode-notice.js";
import { recordCompletion, resetCompletions } from "../../src/ui/lib/completion-store.js";
import { rememberRecentProject } from "../../src/ui/lib/recent-projects.js";
import { navigate, registerNavigationGuard, requestWorkspaceNavigation } from "../../src/ui/lib/router.js";
import { getOpenSummary, setOpenSummary } from "../../src/ui/lib/session-store.js";
import { deriveShellStatus } from "../../src/ui/lib/shell-status.js";
import { OpenProjectPage } from "../../src/ui/pages/open-project-page.js";
import { OverviewPage } from "../../src/ui/pages/overview-page.js";
import { ProjectConfigModal } from "../../src/ui/pages/project-config-modal.js";
import { SettingsPage } from "../../src/ui/pages/settings-page.js";
import type { AboutInfoView, AppSettingsView, TaskView } from "../../src/ui/lib/types.js";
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
    themeMode: "system",
    defaultWorkspaceDir: null,
    externalFfmpegPath: null,
    savedAt: null,
    storage: { persistent: true },
    notes: [],
    generationExtension: {
      enabled: true,
      provider: "libtv",
      dreaminaCliPath: null,
      dreaminaProfile: "default",
      libtvAccountBaseUrl: "https://custom-acc.example.test",
      libtvCanvasBaseUrl: "https://custom-cvs.example.test",
      libtvCanvasId: null,
      libtvAllowInsecureLocalHttp: false,
      libtvCredentialsConfigured: false,
    },
    ...overrides,
  };
}

function makeAboutView(ffmpegMode: "bundled-lgpl" | "external-configured" | "external-env" | "missing", configuredPath: string | null): AboutInfoView {
  return {
    appName: "CraneFilm",
    version: "0.1.0",
    ffmpegNotice: "This software uses libraries from the FFmpeg project under the LGPLv2.1.",
    ffmpegNoticeZh: "本软件依据 LGPLv2.1 开源协议使用 FFmpeg 项目共享库。",
    isolationLayers: [
      { id: "app", title: "程序目录", locationNote: "安装目录", description: "仅含程序" },
      { id: "settings", title: "应用数据", locationNote: "数据目录", description: "升级保留" },
      { id: "project", title: "项目目录", locationNote: "自选文件夹", description: "永不触碰" },
    ],
    ffmpeg: {
      mode: ffmpegMode,
      available: ffmpegMode !== "missing",
      source: ffmpegMode === "external-configured" ? "configured" : ffmpegMode === "bundled-lgpl" ? "bundled" : "env",
      configuredPath,
      activeLabel: "/bundled/ffmpeg",
      fontsAvailable: true,
      message: "ok",
    },
    licenses: [],
  };
}

function makeTask(partial: Partial<TaskView> & { id: string; state: TaskView["state"] }): TaskView {
  return {
    id: partial.id,
    type: partial.type ?? "generation",
    state: partial.state,
    flags: partial.flags ?? [],
    stages: partial.stages ?? [],
    createdAt: "2026-12-18T10:00:00.000Z",
    updatedAt: "2026-12-18T10:00:00.000Z",
    ...(partial.result !== undefined ? { result: partial.result } : {}),
    ...(partial.retriedByTaskId !== undefined ? { retriedByTaskId: partial.retriedByTaskId } : {}),
  };
}

describe("V6 Goal R1-C Part A 回归（U1-03..U1-16）", () => {
  beforeEach(() => {
    installZeroExternalProbe();
    resetUiState();
  });

  afterEach(() => {
    cleanup();
    resetUiState();
    expectNoExternalCalls();
    restoreZeroExternalProbe();
  });

  it("U1-03 + U2-02: router 重入保护仅拦截一次，且浮层路由进入/互切/关闭不触发未保存守卫", () => {
    window.location.hash = "#/planning";
    let guardCalls = 0;
    const unregister = registerNavigationGuard((proceed) => {
      guardCalls += 1;
      proceed();
    });

    try {
      // 浮层路由：进入 app-settings -> 切到 project-config -> 关闭返回 planning，均应豁免守卫
      navigate("app-settings");
      expect(window.location.hash).toBe("#/app-settings");
      expect(guardCalls).toBe(0);

      navigate("project-config", { tab: "specs" });
      expect(window.location.hash).toBe("#/project-config?tab=specs");
      expect(guardCalls).toBe(0);

      navigate("planning");
      expect(window.location.hash).toBe("#/planning");
      expect(guardCalls).toBe(0);

      // 重入保护：外层 requestWorkspaceNavigation 包裹 navigate 时，守卫只触发一次（绝不二次弹窗）
      requestWorkspaceNavigation(() => navigate("settings"));
      expect(window.location.hash).toBe("#/settings");
      expect(guardCalls).toBe(1);
    } finally {
      unregister();
    }
  });

  it("U1-04 / U-166: OpenProjectPage 新建项目弹层展示默认打开位置提示而不把总目录预填进空文件夹输入框，且不覆盖用户输入", async () => {
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings", respond: () => okBody(makeSettingsView({ defaultWorkspaceDir: "D:/默认作品目录" })) },
      ]),
    });

    const user = userEvent.setup();
    render(<OpenProjectPage />);
    await user.click(screen.getByRole("button", { name: "新建项目" }));
    const parentInput = await screen.findByTestId("create-project-parent-dir");
    expect(parentInput).toHaveValue("");
    const hint = await screen.findByTestId("create-project-default-dir-hint");
    expect(hint).toHaveTextContent("D:/默认作品目录");

    fireEvent.change(parentInput, { target: { value: "E:/自定义工作区" } });
    expect(parentInput).toHaveValue("E:/自定义工作区");

    // 即使后续收到配置更新广播，只更新提示，绝不冲掉用户手工输入的目录
    act(() => {
      window.dispatchEvent(new CustomEvent("avw-settings-updated", { detail: { defaultWorkspaceDir: "F:/另一目录" } }));
    });
    expect(parentInput).toHaveValue("E:/自定义工作区");
    expect(screen.getByTestId("create-project-default-dir-hint")).toHaveTextContent("F:/另一目录");
  });

  it("U1-06: ExternalLinkConfirmDialog 阻断非 https 与 xn-- 域名，且 openExternalUrl 返回 false 时报错不静默关闭", async () => {
    const openExternalUrl = vi.fn(async () => false);
    installDesktopStub({ openExternalUrl });
    const onClose = vi.fn();

    // 1) http 非加密协议：禁用继续打开
    const { rerender } = render(
      <ExternalLinkConfirmDialog url="http://insecure.example.test/doc" onClose={onClose} />,
    );
    expect(screen.getByTestId("external-link-insecure-warning")).toBeInTheDocument();
    expect(screen.getByTestId("external-link-confirm")).toBeDisabled();

    // 2) xn-- 国际域名：禁用继续打开
    rerender(<ExternalLinkConfirmDialog url="https://xn--bcher-kva.example.invalid/path" onClose={onClose} />);
    expect(screen.getByTestId("external-link-homograph-warning")).toBeInTheDocument();
    expect(screen.getByTestId("external-link-confirm")).toBeDisabled();

    // 3) 正常 https 但主进程拦截返回 false：弹出错误提示且不关闭弹窗
    rerender(<ExternalLinkConfirmDialog url="https://safe.example.test/help" onClose={onClose} />);
    const confirmBtn = screen.getByTestId("external-link-confirm");
    expect(confirmBtn).toBeEnabled();
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(openExternalUrl).toHaveBeenCalledWith("https://safe.example.test/help"));
    expect(await screen.findByTestId("external-link-blocked-error")).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("U1-07: App 启动在 getAppSettings 返回前不误调用 setWindowTheme('dark')，返回 light 后正确应用", async () => {
    let resolveSettings!: (res: ReturnType<typeof okBody>) => void;
    const setWindowTheme = vi.fn(async () => true);
    const stub = installDesktopStub({
      apiRequest: routingApiRequest([
        {
          method: "GET",
          path: "/api/settings",
          respond: () => new Promise((resolve) => {
            resolveSettings = resolve;
          }),
        },
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [] }) },
        { method: "GET", path: "/api/extensions/generation/status", respond: () => okBody({ enabled: false, providerId: "mock", displayName: "本地模拟", ready: true }) },
      ]),
    });
    (stub as unknown as { setWindowTheme: typeof setWindowTheme }).setWindowTheme = setWindowTheme;

    window.location.hash = "#/open";
    render(<App />);
    // 返回前绝不盲目写 dark 造成暗色闪屏
    expect(setWindowTheme).not.toHaveBeenCalled();

    await act(async () => {
      resolveSettings(okBody(makeSettingsView({ themeMode: "light" })));
      await Promise.resolve();
    });

    await waitFor(() => expect(setWindowTheme).toHaveBeenCalledWith("light"));
    expect(setWindowTheme).not.toHaveBeenCalledWith("dark");
    expect(document.documentElement.dataset.theme).toBe("light");
  });

  it("U1-08 + U1-10: SettingsPage 真实反映 FFmpeg 降级、保未保存输入、LibTV 保存失败不误报绿标/清空 URL 传 null、失败回滚与切页签不取消即梦授权", async () => {
    let failThemePatch = false;
    let failExtPatch = false;
    let dreaminaCancelCalls = 0;
    const patchBodies: Array<Record<string, unknown>> = [];
    let serverView = makeSettingsView({
      themeMode: "dark",
      externalFfmpegPath: "C:/bad/ffmpeg.exe",
    });

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings", respond: () => okBody(serverView) },
        {
          method: "PUT",
          path: "/api/settings",
          respond: (_m, _p, body) => {
            const b = body as Record<string, unknown>;
            patchBodies.push(b);
            if (failThemePatch && b.themeMode !== undefined) {
              return errorBody("write-failed", "磁盘只读");
            }
            if (failExtPatch && b.generationExtension !== undefined) {
              return errorBody("ext-save-failed", "保存扩展配置失败");
            }
            const nextExt = b.generationExtension
              ? {
                  ...serverView.generationExtension!,
                  ...(b.generationExtension as Record<string, unknown>),
                  libtvAccountBaseUrl:
                    (b.generationExtension as Record<string, unknown>).libtvAccountBaseUrl === null
                      ? "https://api2.liblib.art"
                      : ((b.generationExtension as Record<string, unknown>).libtvAccountBaseUrl as string | undefined)
                        ?? serverView.generationExtension!.libtvAccountBaseUrl,
                  libtvCanvasBaseUrl:
                    (b.generationExtension as Record<string, unknown>).libtvCanvasBaseUrl === null
                      ? "https://api.liblib.tv"
                      : ((b.generationExtension as Record<string, unknown>).libtvCanvasBaseUrl as string | undefined)
                        ?? serverView.generationExtension!.libtvCanvasBaseUrl,
                }
              : serverView.generationExtension;
            serverView = {
              ...serverView,
              ...(b.themeMode !== undefined ? { themeMode: b.themeMode as AppSettingsView["themeMode"] } : {}),
              ...(b.externalFfmpegPath !== undefined
                ? { externalFfmpegPath: (b.externalFfmpegPath as string | null) }
                : {}),
              generationExtension: nextExt,
            };
            return okBody(serverView);
          },
        },
        {
          method: "POST",
          path: "/api/extensions/generation/libtv/credentials",
          respond: () => {
            serverView = {
              ...serverView,
              generationExtension: { ...serverView.generationExtension!, libtvCredentialsConfigured: true },
            };
            return okBody({ configured: true, view: serverView });
          },
        },
        {
          method: "GET",
          path: "/api/extensions/generation/dreamina/auth",
          respond: () => okBody({
            installed: true,
            cliAvailable: true,
            cliVersion: "1.0.0",
            version: "1.0.0",
            loggedIn: false,
            authenticated: false,
            authRequired: true,
            accountLabel: null,
            accountIdMasked: null,
            membership: null,
            credits: null,
            message: "未登录",
          }),
        },
        {
          method: "POST",
          path: "/api/extensions/generation/dreamina/auth/start",
          respond: () => okBody({
            status: "authorization_required",
            deviceCode: "dev-code-123",
            userCode: "ABCD-1234",
            verificationUri: "https://dreamina.example.test/auth",
            message: "请完成授权",
          }),
        },
        {
          method: "POST",
          path: "/api/extensions/generation/dreamina/auth/wait",
          respond: () => new Promise(() => {
            // 挂起等待浏览器授权
          }),
        },
        {
          method: "POST",
          path: "/api/extensions/generation/dreamina/auth/cancel",
          respond: () => {
            dreaminaCancelCalls += 1;
            return okBody({ cancelled: true });
          },
        },
        { method: "GET", path: "/api/diagnostics/preview", respond: () => okBody({ ok: true, fileName: "diag.zip", generatedAt: "2026-12-18T10:00:00.000Z", entries: [], checks: [] }) },
        { method: "GET", path: "/api/settings/about", respond: () => okBody(makeAboutView("bundled-lgpl", serverView.externalFfmpegPath ?? null)) },
      ]),
    });

    const user = userEvent.setup();
    render(<SettingsPage />);
    await screen.findByTestId("settings-page");

    // 1) U1-10: 常规页主题保存失败时回滚主题与 draft
    failThemePatch = true;
    const lightRadio = within(await screen.findByTestId("settings-theme-mode")).getByDisplayValue("light");
    await user.click(lightRadio);
    await waitFor(() => expect(screen.getByTestId("settings-error")).toHaveTextContent("磁盘只读"));
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(within(screen.getByTestId("settings-theme-mode")).getByDisplayValue("dark")).toBeChecked();
    failThemePatch = false;

    // 2) U1-08: 关于与诊断页显示真实降级状态（外部路径无效时绝不谎报「外部 FFmpeg」）
    await user.click(screen.getByTestId("settings-tab-diagnostics"));
    expect(await screen.findByTestId("about-ffmpeg-mode")).toHaveTextContent("已改用内置组件（自选路径无效）");
    // 未保存的外部 FFmpeg 输入在外部配置刷新且 externalFfmpegPath 未变时不被冲掉
    const ffmpegInput = screen.getByTestId("settings-external-ffmpeg-input");
    fireEvent.change(ffmpegInput, { target: { value: "D:/my-unsaved/ffmpeg.exe" } });
    expect(ffmpegInput).toHaveValue("D:/my-unsaved/ffmpeg.exe");

    // 3) U1-10: 生成扩展页 LibTV 保存凭据时附加扩展配置失败，不能误报“已保存凭据”；清空 URL 传 null；切页签不取消进行中的即梦授权
    await user.click(screen.getByTestId("settings-tab-generation"));
    await screen.findByTestId("settings-libtv-panel");

    failExtPatch = true;
    fireEvent.change(screen.getByTestId("settings-libtv-token-input"), { target: { value: "token-secret-xyz" } });
    fireEvent.change(screen.getByTestId("settings-libtv-canvas-id"), { target: { value: "canvas-99" } });
    await user.click(screen.getByTestId("settings-libtv-save-cred"));
    await waitFor(() => expect(screen.getByTestId("settings-libtv-message")).toHaveAttribute("data-tone", "warn"));
    expect(screen.getByTestId("settings-libtv-message")).toHaveTextContent("保存失败");
    failExtPatch = false;

    // 清空账号与画布地址并保存地址 -> 必须向后端发送 null 以恢复默认
    fireEvent.change(screen.getByTestId("settings-libtv-account-url"), { target: { value: "" } });
    fireEvent.change(screen.getByTestId("settings-libtv-canvas-url"), { target: { value: "" } });
    await user.click(screen.getByTestId("settings-libtv-save-config"));
    await waitFor(() => {
      const last = patchBodies.at(-1) as {
        generationExtension?: { libtvAccountBaseUrl?: unknown; libtvCanvasBaseUrl?: unknown };
      };
      expect(last?.generationExtension?.libtvAccountBaseUrl).toBeNull();
      expect(last?.generationExtension?.libtvCanvasBaseUrl).toBeNull();
    });

    // 切换到即梦并启动浏览器授权后切换设置页签：不卸载取消正在进行的授权
    await user.click(screen.getByTestId("settings-provider-dreamina"));
    await screen.findByTestId("settings-dreamina-login");
    await user.click(screen.getByTestId("settings-dreamina-login"));
    expect(await screen.findByTestId("settings-dreamina-user-code")).toHaveTextContent("ABCD-1234");
    await user.click(screen.getByTestId("settings-tab-general"));
    expect(dreaminaCancelCalls).toBe(0);
  });

  it("U1-09: ProjectConfigModal 勾选覆盖发 overwriteScope='models'、未知模型保留回退 option，且无项目不挂载弹窗", async () => {
    const savedBodies: Array<Record<string, unknown>> = [];
    const configView = {
      aspectRatio: "16:9",
      fps: 24,
      researchStepEnabled: false,
      enhancedFlowEnabled: true,
      roughCutEnabled: false,
      imageModel: "custom-flux-pro-v9",
      videoModel: "custom-kling-v9",
      imageSettings: {},
      videoSettings: {},
      styleMode: "text" as const,
      turnaroundKeepWhiteBg: true,
      imageAvoidWords: "水印",
      videoStyleLimit: "电影实拍",
      videoNoMusic: true,
      videoNoSubtitle: true,
      videoKeepAmbient: true,
      videoIncludeSegDuration: false,
      pricingUpdatedAt: "2026-12-18",
      overrides: {
        totalShots: 4,
        imageModelOverrides: 2,
        videoModelOverrides: 1,
        imageAvoidOverrides: 0,
        videoStyleOverrides: 0,
      },
    };
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/project/config", respond: () => okBody(configView) },
        {
          method: "PUT",
          path: "/api/project/config",
          respond: (_m, _p, body) => {
            const payload = body as Record<string, unknown>;
            savedBodies.push(payload);
            return okBody({
              ...configView,
              ...payload,
              overrides: { ...configView.overrides, imageModelOverrides: 0, videoModelOverrides: 0 },
            });
          },
        },
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        { method: "GET", path: "/api/settings", respond: () => okBody(makeSettingsView()) },
        { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [] }) },
        { method: "GET", path: "/api/extensions/generation/status", respond: () => okBody({ mounted: false, available: false, providerId: null, displayName: "外部创作模式", statusMessage: "", dreaminaInstalled: false, dreaminaVersion: null, dreaminaLoggedIn: false, dreaminaAccountLabel: null, canvas: null }) },
      ]),
    });

    // 1) 无项目（summary === null）访问 #/project-config 不挂载 ProjectConfigModal
    window.location.hash = "#/project-config?tab=specs";
    const appView = render(<App />);
    await waitFor(() => expect(screen.queryByTestId("project-config-modal")).toBeNull());
    appView.unmount();

    // 2) 有项目打开 ProjectConfigModal：未知自定义模型被保留，勾选覆盖发送 overwriteScope: "models"
    const user = userEvent.setup();
    render(<ProjectConfigModal initialTab="specs" onClose={() => undefined} />);
    await screen.findByTestId("project-config-modal");
    expect(screen.getByTestId("project-config-image-model")).toHaveValue("custom-flux-pro-v9");
    expect(screen.getByTestId("project-config-video-model")).toHaveValue("custom-kling-v9");

    await user.click(screen.getByTestId("project-config-overwrite-shots"));
    await user.click(screen.getByTestId("project-config-save"));
    await waitFor(() => expect(savedBodies).toHaveLength(1));
    expect(savedBodies[0]?.overwriteScope).toBe("models");
    expect(savedBodies[0]?.imageModel).toBe("custom-flux-pro-v9");
    expect(savedBodies[0]?.videoModel).toBe("custom-kling-v9");
  });

  it("U1-11: deriveShellStatus 过滤非生成任务（export/health-check）与已重试失败任务", () => {
    const status = deriveShellStatus({
      overview: null,
      reviewQueue: null,
      settings: null,
      tasks: [
        makeTask({ id: "t-exp-run", type: "export", state: "running" }),
        makeTask({ id: "t-hc-fail", type: "health-check", state: "finished", result: { ok: false, error: { code: "err", message: "fail" } } }),
        makeTask({ id: "t-gen-retried", type: "generation", state: "finished", result: { ok: false, error: { code: "err", message: "fail" } }, retriedByTaskId: "t-gen-new" }),
        makeTask({ id: "t-gen-ok", type: "generation", state: "finished", result: { ok: true, data: {} } }),
      ],
    });
    expect(status.activeTaskCount).toBe(0);
    expect(status.failedTaskCount).toBe(0);
    expect(status.genPillText).toBeNull();

    const statusWithReal = deriveShellStatus({
      overview: null,
      reviewQueue: null,
      settings: null,
      tasks: [
        makeTask({ id: "t-gen-run", type: "generation", state: "running" }),
        makeTask({ id: "t-gen-fail", type: "generation", state: "finished", result: { ok: false, error: { code: "err", message: "fail" } } }),
      ],
    });
    expect(statusWithReal.activeTaskCount).toBe(1);
    expect(statusWithReal.failedTaskCount).toBe(1);
    expect(statusWithReal.genPillText).toBe("生成中 1");
    expect(statusWithReal.genPillTone).toBe("running");
  });

  it("U1-12: FocusTrapDialog 忽略中文输入法合成期 Escape，并在关闭时 stopPropagation", () => {
    const onClose = vi.fn();
    const outerKeyDown = vi.fn();
    document.addEventListener("keydown", outerKeyDown);
    try {
      render(
        <FocusTrapDialog label="测试弹窗" onClose={onClose} testId="ime-dialog">
          <input aria-label="输入框" />
        </FocusTrapDialog>,
      );

      // IME 合成中（isComposing / keyCode 229）按 Escape 不得关闭弹窗
      fireEvent.keyDown(document, { key: "Escape", isComposing: true });
      fireEvent.keyDown(document, { key: "Escape", keyCode: 229 });
      expect(onClose).not.toHaveBeenCalled();

      // 正常 Escape 关闭且阻断向外层冒泡
      const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      const stopSpy = vi.spyOn(event, "stopPropagation");
      document.dispatchEvent(event);
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(stopSpy).toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", outerKeyDown);
    }
  });

  it("U1-13 / U1-14 / U1-15 / U1-16: OverviewPage 视频待办/刷新同步/体检中文化、导航焦点与错误关闭、回执失败计数与 WriteMode/SplitPane 健壮性", async () => {
    // 1) U1-15 CompletionReceipts：失败项不显示「已完成 0 项」、显示可读标题并支持清除
    setOpenSummary(SUMMARY_FIXTURE);
    resetCompletions();
    recordCompletion({ kind: "shot", id: "shot-001", title: "开场推门 · 视频", text: "生成失败", ok: false });
    const receiptView = render(<CompletionReceipts />);
    expect(screen.getByTestId("completion-receipts")).toHaveTextContent("处理失败 1 项");
    expect(screen.getByTestId("completion-receipts")).not.toHaveTextContent("已完成 0 项");
    expect(screen.getByTestId("completion-receipts")).toHaveTextContent("去镜头 开场推门 · 视频");
    fireEvent.click(screen.getByTestId("completion-receipts-clear"));
    expect(screen.queryByTestId("completion-receipts")).toBeNull();
    receiptView.unmount();

    // 2) U1-14 ProjectShell / AppTitlebar：最近项目按钮带 aria-haspopup="menu"，Escape 归还焦点
    rememberRecentProject(SUMMARY_FIXTURE);
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/project/overview", respond: () => overviewBody() },
        { method: "GET", path: "/api/review/queue", respond: () => okBody({ proposals: [] }) },
        { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [] }) },
        { method: "GET", path: "/api/settings", respond: () => okBody(makeSettingsView()) },
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        { method: "PUT", path: "/api/settings", respond: () => errorBody("save-err", "保存写权限失败") },
      ]),
    });
    const navView = render(
      <ProjectShell current="overview">
        <div>主体</div>
      </ProjectShell>,
    );
    const recentBtn = screen.getByRole("button", { name: "最近项目" });
    expect(recentBtn).toHaveAttribute("aria-haspopup", "menu");
    fireEvent.click(recentBtn);
    expect(screen.getByTestId("recent-projects-menu")).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("recent-projects-menu")).toBeNull();
    expect(document.activeElement).toBe(recentBtn);
    navView.unmount();

    // 3) U1-16 WriteModeBadge：支持 Escape 关闭菜单并捕获保存异常
    const wmView = render(<WriteModeBadge />);
    const wmBtn = await screen.findByTestId("write-mode-notice");
    fireEvent.click(wmBtn);
    expect(await screen.findByTestId("write-mode-menu")).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("write-mode-menu")).toBeNull();

    fireEvent.click(wmBtn);
    fireEvent.click(await screen.findByTestId("write-mode-option-direct"));
    expect(await screen.findByTestId("write-mode-error")).toHaveTextContent("保存写权限失败");
    wmView.unmount();

    // 4) U1-16 SplitPane：拖拽中卸载正确清理 window 监听不抛错
    const splitView = render(
      <SplitPane collapsed={false} left={<div>左</div>} right={<div>右</div>} />,
    );
    const sep = screen.getByRole("separator");
    fireEvent.mouseDown(sep, { clientX: 240 });
    splitView.unmount();
    expect(() => {
      window.dispatchEvent(new MouseEvent("mousemove", { clientX: 300 }));
      window.dispatchEvent(new MouseEvent("mouseup"));
    }).not.toThrow();

    // 5) U1-13 OverviewPage：视频待办标注「缺视频」，体检详情不裸露 issue.code 且本地化 writeMode，刷新同步写入 openSummary
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/project/overview", respond: () => overviewBody() },
        { method: "GET", path: "/api/project/media-status", respond: () => mediaBody() },
        {
          method: "POST",
          path: "/api/project/refresh",
          respond: () => okBody({ ...SUMMARY_FIXTURE, projectName: "刷新后的项目名" }),
        },
        {
          method: "POST",
          path: "/api/project/auto-health-check",
          respond: () => okBody({
            checkedAt: "2026-12-18T10:00:00.000Z",
            writeMode: "approval",
            autoFixedCount: 0,
            remainingIssueCount: 1,
            status: "attention",
            summaryText: "有 1 项需核查",
            details: {
              issues: [{ code: "missing-table-row", message: "镜头缺失索引行" }],
              autoFixedItems: [],
              warnings: [],
            },
          }),
        },
        {
          method: "GET",
          path: "/api/project/overview-dashboard",
          respond: () => okBody({
            projectName: SUMMARY_FIXTURE.projectName,
            logline: "测试梗概",
            sceneCount: 1,
            shotCount: 1,
            totalDurationSec: 5,
            keyframes: { ready: 1, total: 1 },
            videos: { ready: 0, total: 1 },
            steps: [
              { index: 1, key: "planning", title: "策划", status: "done", statusText: "已完成", route: "planning" },
              { index: 2, key: "settings", title: "设定", status: "done", statusText: "已完成", route: "settings" },
              { index: 3, key: "storyboard", title: "分镜", status: "done", statusText: "1场 1镜", route: "storyboard" },
              { index: 4, key: "images", title: "生图", status: "done", statusText: "1/1", route: "images" },
              { index: 5, key: "videos", title: "生视频", status: "active", statusText: "0/1", route: "videos" },
              { index: 6, key: "production", title: "成片", status: "idle", statusText: "未开始", route: "production" },
              { index: 7, key: "publish", title: "发布", status: "idle", statusText: "未开始", route: "publish" },
            ],
            nextAction: { route: "videos", label: "补齐视频" },
            todos: [
              { id: "todo-v1", kind: "media", title: "补齐视频", summary: "镜头 01 尚未生成视频", route: "videos", shotId: "shot-001", severity: "normal" },
            ],
            scenes: [
              {
                sceneId: "scene-001",
                number: 1,
                title: "清晨",
                readyUnits: 1,
                totalUnits: 2,
                readyPct: 50,
                shots: [{ shotId: "shot-001", number: 1, name: "开场推门", durationSec: 5, kf: "ok", vid: "todo", todoCount: 1 }],
              },
            ],
          }),
        },
      ]),
    });
    render(<OverviewPage />);
    const todoItem = await screen.findByTestId("overview-todo-item");
    expect(todoItem).toHaveTextContent("缺视频");
    expect(todoItem).not.toHaveTextContent("缺图");

    fireEvent.click(screen.getByTestId("overview-health-badge"));
    const healthDlg = await screen.findByTestId("overview-health-dialog");
    expect(healthDlg).toHaveTextContent("审批档");
    expect(healthDlg).toHaveTextContent("镜头缺失索引行");
    expect(healthDlg).not.toHaveTextContent("missing-table-row");
    fireEvent.click(within(healthDlg).getByRole("button", { name: "关闭" }));

    fireEvent.click(screen.getByTestId("overview-refresh"));
    await waitFor(() => expect(getOpenSummary()?.projectName).toBe("刷新后的项目名"));
  });
});
