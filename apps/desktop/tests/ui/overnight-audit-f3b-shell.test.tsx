// @vitest-environment jsdom
// Overnight audit F3b regression tests (D01_ui_shell_hubs-01..11 + D02_i18n_6locale-11 shell coordination).
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ProjectShell } from "../../src/ui/components/project-navigation.js";
import { SceneTree } from "../../src/ui/components/scene-tree.js";
import {
  finishSelectionLeave,
  getSelectionLeave,
  replaceProposalSelection,
} from "../../src/ui/components/workspace/proposal-selection-store.js";
import { installDemoBridge } from "../../src/ui/demo.js";
import { desktopClient } from "../../src/ui/lib/api-client.js";
import type { CollabStatusView } from "../../src/ui/lib/collab-client.js";
import {
  consumeGenerationHandoff,
  consumeSettingEntityHandoff,
  type OverviewDashboardData,
} from "../../src/ui/lib/overview-generation-client.js";
import {
  clearRecentProjects,
  getRecentProjects,
  rememberRecentProject,
} from "../../src/ui/lib/recent-projects.js";
import { navigate, registerNavigationGuard } from "../../src/ui/lib/router.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { SHELL_STATUS_REFRESH_EVENT } from "../../src/ui/lib/shell-status.js";
import type { AboutInfoView, AppSettingsView, SceneNode } from "../../src/ui/lib/types.js";
import { CollabCenterPane } from "../../src/ui/pages/collab-center-pane.js";
import { OpenProjectPage } from "../../src/ui/pages/open-project-page.js";
import { OverviewPage } from "../../src/ui/pages/overview-page.js";
import { SettingsPage } from "../../src/ui/pages/settings-page.js";
import {
  SUMMARY_FIXTURE,
  errorBody,
  installDesktopStub,
  okBody,
  resetUiState,
  routingApiRequest,
} from "./helpers.js";
import { proposalDetailFixture } from "./workbench-fixtures.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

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
    localeMode: "system",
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
      libtvAccountBaseUrl: "https://api2.liblib.art",
      libtvCanvasBaseUrl: "https://api.liblib.tv",
      libtvCanvasId: null,
      libtvAllowInsecureLocalHttp: false,
      libtvCredentialsConfigured: false,
    },
    ...overrides,
  };
}

function makeAboutView(): AboutInfoView {
  return {
    appName: "CraneFilm",
    version: "0.1.0",
    ffmpegNotice: "This software uses libraries from the FFmpeg project under the LGPLv2.1.",
    ffmpegNoticeZh: "本软件依据 LGPLv2.1 开源协议使用 FFmpeg 项目共享库。",
    isolationLayers: [],
    ffmpeg: {
      mode: "bundled-lgpl",
      available: true,
      source: "bundled",
      configuredPath: null,
      activeLabel: "/bundled/ffmpeg",
      fontsAvailable: true,
      message: "ok",
    },
    licenses: [],
  };
}

function makeCollabStatus(): CollabStatusView {
  return {
    project: {
      projectName: "演示短片",
      projectRoot: SUMMARY_FIXTURE.projectRoot,
      pack: "official-ai-video",
      primaryIde: "codex",
      workflowProfile: "standard",
      keyframeMode: "on_demand",
      researchStepEnabled: false,
      aspectRatio: "16:9",
      fps: 24,
      imageModel: "lib-image-2.6-s",
      videoModel: "star-video2.5",
      maxShotSeconds: 10,
    },
    ideSync: {
      primaryIde: "codex",
      sharedWorkspaceReady: true,
      agentsMdExists: true,
      agentSkillsReady: true,
      extraHostPointersReady: true,
      ides: [
        {
          ide: "codex",
          label: "Codex",
          isPrimary: true,
          synced: true,
          missingRelPaths: [],
          presentCount: 4,
          requiredCount: 4,
        },
        {
          ide: "cursor",
          label: "Cursor",
          isPrimary: false,
          synced: false,
          missingRelPaths: [".cursor/rules/cranefilm.mdc"],
          presentCount: 1,
          requiredCount: 2,
        },
      ],
    },
    mcp: {
      launcher: {
        bundled: {
          available: true,
          execPath: "C:\\Program Files\\AVW\\AVW.exe",
          entryPath: "C:\\Program Files\\AVW\\out\\main\\mcp-entry.mjs",
          env: { ELECTRON_RUN_AS_NODE: "1" },
        },
        globalCli: {
          available: false,
          command: "cranefilm",
          resolvedPath: null,
          source: "unavailable",
        },
        recommendedMode: "bundled",
      },
      clients: [
        {
          client: "codex",
          label: "Codex",
          tier: "primary",
          ideSyncId: "codex",
          bundled: {
            mode: "bundled",
            available: true,
            format: "toml",
            label: "随包免安装",
            configPathHint: "~/.codex/config.toml",
            snippet: "[mcp_servers.cranefilm]",
          },
          globalCli: {
            mode: "global-cli",
            available: false,
            format: "toml",
            label: "全局 CLI",
            configPathHint: "~/.codex/config.toml",
            snippet: "[mcp_servers.cranefilm]",
          },
        },
      ],
    },
    overview: {
      openAnnotationCount: 0,
      pendingBatchCount: 0,
      unpushedFileCount: 0,
      lockedShotCount: 0,
      baselineStatus: "ready",
    },
  };
}

function makeDashboard(): OverviewDashboardData {
  return {
    projectName: SUMMARY_FIXTURE.projectName,
    logline: "测试项目梗概",
    sceneCount: 0,
    shotCount: 1,
    totalDurationSec: 5,
    keyframes: { ready: 0, total: 1 },
    videos: { ready: 0, total: 1 },
    steps: [
      { index: 1, key: "planning", title: "策划与剧本", status: "done", statusText: "已完成", route: "planning" },
      { index: 2, key: "settings", title: "世界设定", status: "active", statusText: "进行中", route: "settings" },
    ],
    nextAction: { route: "settings", label: "继续设定" },
    todos: [
      {
        id: "todo-gen",
        kind: "media",
        title: "待选片",
        summary: "镜头 1 关键帧待选",
        shotId: "shot-001",
        route: "generation",
        params: { tab: "pick", category: "keyframe" },
        severity: "normal",
      },
      {
        id: "todo-set",
        kind: "sync",
        title: "设定待核对",
        summary: "主角设定需同步",
        settingId: "chr-001",
        route: "settings",
        severity: "normal",
      },
    ],
    scenes: [],
  };
}

describe("Overnight audit F3b regression tests", () => {
  beforeEach(() => {
    installZeroExternalProbe();
    resetUiState();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    cleanup();
    resetUiState();
    expectNoExternalCalls();
    restoreZeroExternalProbe();
  });

  it("D01_ui_shell_hubs-01: stale LibTV credential save does not overwrite newer settings or broadcast stale snapshot", async () => {
    const saveCredDeferred = createDeferred<ReturnType<typeof okBody>>();
    const initialView = makeSettingsView({
      themeMode: "dark",
      generationExtension: {
        ...makeSettingsView().generationExtension!,
        enabled: true,
        provider: "libtv",
        libtvCredentialsConfigured: false,
      },
    });
    const newerView = makeSettingsView({
      themeMode: "light",
      generationExtension: {
        ...makeSettingsView().generationExtension!,
        enabled: true,
        provider: "libtv",
        libtvCredentialsConfigured: false,
      },
    });
    const staleCredView = makeSettingsView({
      themeMode: "dark",
      generationExtension: {
        ...makeSettingsView().generationExtension!,
        enabled: true,
        provider: "libtv",
        libtvCredentialsConfigured: true,
      },
    });

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings", respond: () => okBody(initialView) },
        { method: "PUT", path: "/api/settings", respond: () => okBody(newerView) },
        { method: "POST", path: "/api/extensions/generation/libtv/credentials", respond: () => saveCredDeferred.promise },
      ]),
    });

    const user = userEvent.setup();
    render(<SettingsPage />);
    await user.click(await screen.findByTestId("settings-tab-generation"));
    fireEvent.change(await screen.findByTestId("settings-libtv-token-input"), { target: { value: "demo-tok-123" } });
    fireEvent.click(screen.getByTestId("settings-libtv-save-cred"));

    await waitFor(() => expect(screen.getByTestId("settings-provider-dreamina")).toBeDisabled());

    let sawLightBroadcast = false;
    const broadcastedAfterPut: AppSettingsView[] = [];
    const onBroadcast = (event: Event): void => {
      const detail = (event as CustomEvent<AppSettingsView>).detail;
      if (!sawLightBroadcast && detail?.themeMode === "light") {
        sawLightBroadcast = true;
        return;
      }
      if (sawLightBroadcast) {
        broadcastedAfterPut.push(detail);
      }
    };
    window.addEventListener("avw-settings-updated", onBroadcast);
    try {
      await user.click(screen.getByTestId("settings-tab-general"));
      const lightRadio = screen.getByRole("radio", { name: "浅色" });
      await user.click(lightRadio);
      await waitFor(() => expect(sawLightBroadcast).toBe(true));

      await act(async () => {
        saveCredDeferred.resolve(okBody({ configured: true, view: staleCredView }));
        await saveCredDeferred.promise;
      });
      await waitFor(() => {
        expect(screen.getByTestId("settings-libtv-message")).toHaveTextContent("已保存凭据");
      });
      expect(broadcastedAfterPut).toHaveLength(0);
      expect(screen.getByRole("radio", { name: "浅色" })).toBeChecked();
      await user.click(screen.getByTestId("settings-tab-generation"));
      expect(screen.getByTestId("settings-libtv-cred-status")).toHaveTextContent("已配置");
    } finally {
      window.removeEventListener("avw-settings-updated", onBroadcast);
    }
  });

  it("D01_ui_shell_hubs-02: manual open remains enabled to supersede an in-flight create per P-1 contract", async () => {
    const createProjectDeferred = createDeferred<ReturnType<typeof okBody>>();
    const api = routingApiRequest([
      { method: "GET", path: "/api/settings", respond: () => okBody(makeSettingsView()) },
      { method: "POST", path: "/api/project/create", respond: () => createProjectDeferred.promise },
      { method: "POST", path: "/api/project/open", respond: () => okBody(SUMMARY_FIXTURE) },
    ]);
    installDesktopStub({ apiRequest: api });

    const user = userEvent.setup();
    render(<OpenProjectPage />);
    await user.click(screen.getByTestId("toggle-manual-path"));
    const manualInput = screen.getByLabelText("项目路径");
    fireEvent.change(manualInput, { target: { value: "E:/manual-proj" } });

    await user.click(screen.getByTestId("open-create-modal"));
    fireEvent.change(await screen.findByTestId("create-project-parent-dir"), { target: { value: "E:/new-proj" } });
    fireEvent.click(screen.getByTestId("create-project-button"));

    await waitFor(() => expect(screen.queryByTestId("create-project-dialog")).not.toBeInTheDocument());
    expect(screen.getByTestId("manual-open-submit")).toBeEnabled();

    fireEvent.keyDown(manualInput, { key: "Enter" });
    await waitFor(() => expect(api.calls("POST", "/api/project/open")).toBe(1));

    await act(async () => {
      createProjectDeferred.resolve(okBody({ ...SUMMARY_FIXTURE, projectRoot: "E:/stale-proj" }));
      await createProjectDeferred.promise;
    });
  });

  it("D01_ui_shell_hubs-03: cancels Dreamina device code if cancelled while startDreaminaAuth is still pending", async () => {
    const startDeferred = createDeferred<ReturnType<typeof okBody>>();
    const cancelPayloads: unknown[] = [];
    const view = makeSettingsView({
      generationExtension: {
        ...makeSettingsView().generationExtension!,
        enabled: true,
        provider: "dreamina",
      },
    });

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings", respond: () => okBody(view) },
        {
          method: "GET",
          path: "/api/extensions/generation/dreamina/auth",
          respond: () =>
            okBody({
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
        { method: "POST", path: "/api/extensions/generation/dreamina/auth/start", respond: () => startDeferred.promise },
        {
          method: "POST",
          path: "/api/extensions/generation/dreamina/auth/cancel",
          respond: (_m, _p, body) => {
            cancelPayloads.push(body);
            return okBody({ cancelled: 1 });
          },
        },
      ]),
    });

    const user = userEvent.setup();
    render(<SettingsPage />);
    await user.click(await screen.findByTestId("settings-tab-generation"));
    await user.click(await screen.findByTestId("settings-dreamina-login"));
    await user.click(await screen.findByTestId("settings-dreamina-cancel-wait"));

    await act(async () => {
      startDeferred.resolve(
        okBody({
          status: "authorization_required",
          deviceCode: "dc-orphan-1",
          userCode: "CODE-1",
          message: "等待授权",
        }),
      );
      await startDeferred.promise;
    });

    await waitFor(() => {
      expect(cancelPayloads).toContainEqual({ deviceCode: "dc-orphan-1" });
    });
  });

  it("D01_ui_shell_hubs-04: clears stale selection leave callback when auto-save finishes and keeps targetLeave during finishSelectionLeave", async () => {
    setOpenSummary(SUMMARY_FIXTURE);
    window.location.hash = "#/review";
    const detail = proposalDetailFixture();
    const firstId = detail.changes[0]!.changeId;
    let confirmDeferred = createDeferred<ReturnType<typeof okBody>>();

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "POST", path: `/api/proposals/${detail.record.id}/confirm`, respond: () => confirmDeferred.promise },
      ]),
    });

    replaceProposalSelection(detail, [firstId]);
    navigate("settings");
    expect(getSelectionLeave()).not.toBeNull();

    await act(async () => {
      confirmDeferred.resolve(
        okBody({
          id: detail.record.id,
          version: detail.record.version,
          changeIds: [firstId],
          selectionToken: "tok-1",
          confirmedRelPaths: [],
          targets: [],
        }),
      );
      await confirmDeferred.promise;
    });
    await waitFor(() => expect(getSelectionLeave()).toBeNull());
    expect(window.location.hash).toBe("#/review");

    // finishSelectionLeave(false) must still proceed even when the in-flight save resolves mid-finish.
    confirmDeferred = createDeferred<ReturnType<typeof okBody>>();
    const secondId = detail.changes[1]?.changeId ?? firstId;
    replaceProposalSelection(detail, [secondId]);
    navigate("settings");
    expect(getSelectionLeave()).not.toBeNull();

    const finishPromise = finishSelectionLeave(false);
    await act(async () => {
      confirmDeferred.resolve(
        okBody({
          id: detail.record.id,
          version: detail.record.version,
          changeIds: [secondId],
          selectionToken: "tok-2",
          confirmedRelPaths: [],
          targets: [],
        }),
      );
      await finishPromise;
    });
    expect(window.location.hash).toBe("#/settings");
    expect(getSelectionLeave()).toBeNull();
  });

  it("D01_ui_shell_hubs-05: demo bridge serves GET /api/settings/about", async () => {
    installDemoBridge();
    const about = await desktopClient.getAboutInfo();
    expect(about.appName).toBe("CraneFilm");
    expect(about.ffmpeg.mode).toBe("bundled-lgpl");
  });

  it("D01_ui_shell_hubs-06: handleSyncIdes suppresses callbacks and global events after unmount", async () => {
    const syncDeferred = createDeferred<ReturnType<typeof okBody>>();
    const status = makeCollabStatus();
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/project/collab/status", respond: () => okBody(status) },
        {
          method: "GET",
          path: /^\/api\/project\/collab\/handoff(?:\?.*)?$/u,
          respond: () =>
            okBody({
              target: "onboarding",
              title: "开局",
              summary: "摘要",
              promptText: "提示词",
              openAnnotationIds: [],
              lockedShotIds: [],
              baselineMissing: false,
            }),
        },
        { method: "POST", path: "/api/project/collab/sync-ides", respond: () => syncDeferred.promise },
      ]),
    });

    const onPrimaryIdeUpdated = vi.fn();
    const onShellRefresh = vi.fn();
    const onConfigUpdated = vi.fn();
    window.addEventListener(SHELL_STATUS_REFRESH_EVENT, onShellRefresh);
    window.addEventListener("avw:project-config-updated", onConfigUpdated);
    setOpenSummary(SUMMARY_FIXTURE);

    try {
      const rendered = render(
        <CollabCenterPane isReadOnly={false} onPrimaryIdeUpdated={onPrimaryIdeUpdated} />,
      );
      const syncBtn = await screen.findByTestId("collab-sync-submit");
      await waitFor(() => expect(syncBtn).toBeEnabled());
      fireEvent.click(syncBtn);

      // Switching projects before sync resolves suppresses stale cross-project callbacks (same-project unmount stays live per collab-center-ui contract)
      setOpenSummary({ ...SUMMARY_FIXTURE, projectRoot: "E:/other-project" });
      rendered.unmount();

      await act(async () => {
        syncDeferred.resolve(okBody(status));
        await syncDeferred.promise;
      });
      expect(onPrimaryIdeUpdated).not.toHaveBeenCalled();
      expect(onConfigUpdated).not.toHaveBeenCalled();
      expect(onShellRefresh).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(SHELL_STATUS_REFRESH_EVENT, onShellRefresh);
      window.removeEventListener("avw:project-config-updated", onConfigUpdated);
    }
  });

  it("D01_ui_shell_hubs-07: OverviewPage clears queued generation and setting handoffs when navigation is blocked", async () => {
    setOpenSummary(SUMMARY_FIXTURE);
    window.location.hash = "#/overview";
    const dashboard = makeDashboard();
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/project/overview-dashboard", respond: () => okBody(dashboard) },
        {
          method: "POST",
          path: "/api/project/auto-health-check",
          respond: () =>
            okBody({
              checkedAt: "2026-12-25T00:00:00.000Z",
              writeMode: "approval",
              autoFixedCount: 0,
              remainingIssueCount: 0,
              status: "ok",
              summaryText: "正常",
              details: { issues: [], autoFixedItems: [], warnings: [] },
            }),
        },
      ]),
    });

    const unregister = registerNavigationGuard(() => {
      // Intentionally block leaving overview.
    });
    try {
      render(<OverviewPage />);
      fireEvent.click(await screen.findByTestId("todo-go-todo-gen"));
      expect(window.location.hash).toBe("#/overview");
      expect(consumeGenerationHandoff()).toBeNull();

      fireEvent.click(screen.getByTestId("todo-go-todo-set"));
      expect(window.location.hash).toBe("#/overview");
      expect(consumeSettingEntityHandoff()).toBeNull();
    } finally {
      unregister();
    }
  });

  it("D01_ui_shell_hubs-08: diagnostics open folder button shows alert when revealProject resolves false", async () => {
    const revealProject = vi.fn(async () => false);
    installDesktopStub({
      revealProject,
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings", respond: () => okBody(makeSettingsView()) },
        {
          method: "GET",
          path: "/api/diagnostics/preview",
          respond: () =>
            okBody({
              ok: true,
              fileName: "diag.zip",
              generatedAt: "2026-12-25T00:00:00.000Z",
              entries: [],
              checks: [],
            }),
        },
        { method: "GET", path: "/api/settings/about", respond: () => okBody(makeAboutView()) },
      ]),
    });

    const user = userEvent.setup();
    render(<SettingsPage />);
    await user.click(await screen.findByTestId("settings-tab-diagnostics"));
    await user.click(await screen.findByTestId("diagnostics-open-folder"));

    await waitFor(() => expect(revealProject).toHaveBeenCalledWith({ target: "diagnostics" }));
    const err = await screen.findByTestId("diagnostics-error");
    expect(err).toHaveAttribute("role", "alert");
    expect(err).toHaveTextContent("无法打开诊断目录");
  });

  it("D01_ui_shell_hubs-09: SceneTree scrolls to shot IDs containing quotes without selector SyntaxError", () => {
    const specialShotId = 'shot-"1"';
    const scenes: SceneNode[] = [
      {
        sceneId: "scene-1",
        directoryRelPath: "03_分镜与镜头/场-001",
        overviewRelPath: "03_分镜与镜头/场-001/00_场总览.md",
        overviewName: "第一场",
        groups: [
          {
            groupId: "group-1",
            overviewRelPath: "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md",
            overviewName: "组一",
            shots: [{ shotId: specialShotId, displayName: "引号镜头", pendingCount: 0 }],
          },
        ],
      },
    ];

    const rafQueue: FrameRequestCallback[] = [];
    const origRaf = window.requestAnimationFrame;
    const origScroll = HTMLElement.prototype.scrollIntoView;
    const scrollSpy = vi.fn();
    window.requestAnimationFrame = (cb: FrameRequestCallback): number => {
      rafQueue.push(cb);
      return rafQueue.length;
    };
    HTMLElement.prototype.scrollIntoView = scrollSpy;

    try {
      render(<SceneTree scenes={scenes} focus={{ shotId: specialShotId, nonce: 1 }} />);
      act(() => {
        while (rafQueue.length > 0) {
          const cb = rafQueue.shift()!;
          cb(0);
        }
      });
      expect(scrollSpy).toHaveBeenCalledTimes(1);
    } finally {
      window.requestAnimationFrame = origRaf;
      HTMLElement.prototype.scrollIntoView = origScroll;
    }
  });

  it("D01_ui_shell_hubs-10: external avw-settings-updated updates viewRef so failed save rolls back to synced value", async () => {
    const initialView = makeSettingsView({
      writeMode: {
        value: "approval",
        source: "settings",
        envVar: "AVW_DESKTOP_WRITE_MODE",
        envValue: null,
        note: "审批档",
      },
      themeMode: "dark",
    });

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings", respond: () => okBody(initialView) },
        { method: "PUT", path: "/api/settings", respond: () => errorBody("settings-save-failed", "模拟保存失败") },
      ]),
    });

    const user = userEvent.setup();
    render(<SettingsPage />);
    const approvalRadio = await screen.findByRole("radio", { name: /审批档/ });
    expect(approvalRadio).toBeChecked();

    act(() => {
      window.dispatchEvent(
        new CustomEvent("avw-settings-updated", {
          detail: {
            ...initialView,
            writeMode: { ...initialView.writeMode, value: "readonly" },
          },
        }),
      );
    });

    const readonlyRadio = screen.getByRole("radio", { name: /只读档/ });
    expect(readonlyRadio).toBeChecked();

    await user.click(screen.getByRole("radio", { name: "浅色" }));
    await screen.findByTestId("settings-error");

    expect(readonlyRadio).toBeChecked();
    expect(screen.getByRole("radio", { name: "深色" })).toBeChecked();
  });

  it("D01_ui_shell_hubs-11: recent-projects preserves case for POSIX paths while deduplicating Windows paths", () => {
    clearRecentProjects();
    rememberRecentProject({ projectName: "Upper", projectRoot: "/work/Film" });
    rememberRecentProject({ projectName: "Lower", projectRoot: "/work/film" });
    expect(getRecentProjects().map((item) => item.projectRoot).sort()).toEqual(["/work/Film", "/work/film"]);

    clearRecentProjects();
    rememberRecentProject({ projectName: "Win1", projectRoot: "E:\\Work\\Film" });
    rememberRecentProject({ projectName: "Win2", projectRoot: "e:/work/film/" });
    expect(getRecentProjects()).toHaveLength(1);
    expect(getRecentProjects()[0]?.projectRoot).toBe("e:/work/film/");
  });

  it("D02_i18n_6locale-11: AppTitlebar tracks locale save error independently from theme save error", async () => {
    setOpenSummary(SUMMARY_FIXTURE);
    installDesktopStub();
    render(
      <ProjectShell current="overview">
        <div>body</div>
      </ProjectShell>,
    );

    act(() => {
      window.dispatchEvent(new CustomEvent("avw-theme-save-error", { detail: { message: "主题保存失败" } }));
    });
    expect(await screen.findByTestId("titlebar-error")).toHaveTextContent("主题保存失败");

    act(() => {
      window.dispatchEvent(new CustomEvent("avw-locale-save-error", { detail: { message: null } }));
    });
    expect(screen.getByTestId("titlebar-error")).toHaveTextContent("主题保存失败");

    act(() => {
      window.dispatchEvent(new CustomEvent("avw-locale-save-error", { detail: { message: "语言保存失败" } }));
      window.dispatchEvent(new CustomEvent("avw-theme-save-error", { detail: { message: null } }));
    });
    expect(screen.getByTestId("titlebar-error")).toHaveTextContent("语言保存失败");
  });
});
