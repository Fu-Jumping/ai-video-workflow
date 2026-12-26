// @vitest-environment jsdom
// 模块 2D 前端双屏实时同步与未保存编辑保护测试（含零外呼守卫）：
// 1. App 顶层唯一注册一次 onProjectFilesChanged：校验当前打开项目 → 刷新壳层角标 → 派发主世界 avw:project-files-changed；
// 2. 编辑工作区有未保存改动（局部 dirty 或 hasUnsavedChanges()）时绝对禁止覆盖，弹出保护横幅（查看差异 / 保留当前编辑 / 放弃手改并加载新版）；
// 3. 第 6 题 = 2：无未保存改动时，焦点不在输入控件内直接静默自动刷新；焦点位于 input / textarea / select / contenteditable 时不打断，弹出「外部刚更新了本页，点击刷新」横幅；
// 4. 全程零 fetch / EventSource / WebSocket 外呼（守住 zero-external.ts）。
import "@testing-library/jest-dom/vitest";

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  eventMatchesWorkspacePaths,
  ExternalFilesChangedBanner,
  PROJECT_FILES_CHANGED_EVENT,
  useExternalWorkspaceSync,
} from "../../src/ui/components/workspace/external-files-changed-banner.js";
import type { ApiRequestMethod, ApiRequestResult } from "../../electron/ipc-contract.js";
import type { ProjectFilesChangedEvent } from "../../src/ui/lib/desktop.js";
import {
  hasUnsavedChanges,
  readHotExitStash,
  registerUnsavedSource,
  resetHotExitForTests,
} from "../../src/ui/lib/hot-exit-stash.js";
import { getOpenSummary, resetOpenSummary, setOpenSummary } from "../../src/ui/lib/session-store.js";
import { SHELL_STATUS_REFRESH_EVENT } from "../../src/ui/lib/shell-status.js";
import { createEmptyPublishBundle } from "../../src/service/publish/types.js";
import { App } from "../../src/ui/app.js";
import { OverviewPage } from "../../src/ui/pages/overview-page.js";
import { ReviewPage } from "../../src/ui/pages/review/review-page.js";
import { resetScriptMemories } from "../../src/ui/pages/steps/script-memory.js";
import { PublishWorkspace } from "../../src/ui/pages/steps/publish-workspace.js";
import { ScriptWorkspace } from "../../src/ui/pages/steps/script-workspace.js";
import {
  expectNoExternalCalls,
  installZeroExternalProbe,
  restoreZeroExternalProbe,
} from "./zero-external.js";

const PROJECT_ROOT = "E:/Projects/DemoFilm";

function HarnessEditor({
  dirty,
  onSilentRefresh,
  onDiscardAndReload,
}: {
  dirty: boolean;
  onSilentRefresh: () => void;
  onDiscardAndReload: () => void;
}) {
  const sync = useExternalWorkspaceSync({
    projectRoot: PROJECT_ROOT,
    isDirty: () => dirty,
    matchesEvent: (event) =>
      eventMatchesWorkspacePaths(event, {
        categories: ["config"],
        relPathPrefixes: ["01_概念策划/"],
      }),
    onSilentRefresh,
    onDiscardAndReload,
  });

  return (
    <div>
      <ExternalFilesChangedBanner
        notice={sync.notice}
        onKeepLocal={sync.dismissNotice}
        onRefresh={sync.applyRefresh}
        onDiscardAndReload={sync.discardAndReload}
      />
      <input data-testid="editor-input" defaultValue="局部手改文本" />
      <textarea data-testid="editor-textarea" defaultValue="正文段落" />
      <select data-testid="editor-select" defaultValue="a">
        <option value="a">A</option>
      </select>
      <div data-testid="editor-contenteditable" contentEditable suppressContentEditableWarning>
        富文本内容
      </div>
    </div>
  );
}

function makeChangeEvent(overrides: Partial<ProjectFilesChangedEvent> = {}): ProjectFilesChangedEvent {
  return {
    projectRoot: PROJECT_ROOT,
    categories: ["content"],
    relPaths: ["01_概念策划/剧本.md"],
    at: "2026-12-21T09:20:00.000Z",
    ...overrides,
  };
}

describe("模块 2D：双屏实时文件监听前端消费与未保存编辑保护", () => {
  beforeEach(() => {
    installZeroExternalProbe();
    resetHotExitForTests();
    resetOpenSummary();
    window.location.hash = "#/overview";
  });

  afterEach(() => {
    try {
      expectNoExternalCalls();
    } finally {
      cleanup();
      resetHotExitForTests();
      resetOpenSummary();
      delete window.desktop;
      restoreZeroExternalProbe();
    }
  });

  it("有未保存改动（本地 dirty 或全局 hasUnsavedChanges）时绝对禁止静默覆盖，弹出三按钮保护横幅", () => {
    const onSilentRefresh = vi.fn();
    const onDiscardAndReload = vi.fn();
    const { rerender } = render(
      <HarnessEditor
        dirty={true}
        onSilentRefresh={onSilentRefresh}
        onDiscardAndReload={onDiscardAndReload}
      />,
    );

    act(() => {
      window.dispatchEvent(new CustomEvent(PROJECT_FILES_CHANGED_EVENT, { detail: makeChangeEvent() }));
    });

    expect(onSilentRefresh).not.toHaveBeenCalled();
    const banner = screen.getByTestId("external-files-changed-banner");
    expect(banner).toHaveAttribute("data-banner-mode", "unsaved-conflict");
    expect(screen.getByTestId("external-change-view-diff")).toBeInTheDocument();
    expect(screen.getByTestId("external-change-keep-local")).toBeInTheDocument();
    expect(screen.getByTestId("external-change-discard-reload")).toBeInTheDocument();

    // 点击「保留我当前编辑」关闭横幅且不覆盖
    fireEvent.click(screen.getByTestId("external-change-keep-local"));
    expect(screen.queryByTestId("external-files-changed-banner")).not.toBeInTheDocument();
    expect(onSilentRefresh).not.toHaveBeenCalled();
    expect(onDiscardAndReload).not.toHaveBeenCalled();

    // 即使本地 dirty=false，只要全局 hasUnsavedChanges()=true 也必须拦截
    rerender(
      <HarnessEditor
        dirty={false}
        onSilentRefresh={onSilentRefresh}
        onDiscardAndReload={onDiscardAndReload}
      />,
    );
    const unregister = registerUnsavedSource("other-pane");
    try {
      act(() => {
        window.dispatchEvent(new CustomEvent(PROJECT_FILES_CHANGED_EVENT, { detail: makeChangeEvent() }));
      });
      expect(onSilentRefresh).not.toHaveBeenCalled();
      expect(screen.getByTestId("external-files-changed-banner")).toHaveAttribute(
        "data-banner-mode",
        "unsaved-conflict",
      );

      // 点击「放弃手改并加载新版」触发显式重载回调
      fireEvent.click(screen.getByTestId("external-change-discard-reload"));
      expect(onDiscardAndReload).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId("external-files-changed-banner")).not.toBeInTheDocument();
    } finally {
      unregister();
    }
  });

  it("第 6 题 = 2：无未保存改动且焦点不在输入控件内时直接静默自动刷新；焦点位于输入控件内时展示轻提示横幅", () => {
    const onSilentRefresh = vi.fn();
    const onDiscardAndReload = vi.fn();
    render(
      <HarnessEditor
        dirty={false}
        onSilentRefresh={onSilentRefresh}
        onDiscardAndReload={onDiscardAndReload}
      />,
    );

    // 场景 1：焦点不在任何输入控件内 → 直接静默自动刷新，不弹横幅
    (document.activeElement as HTMLElement | null)?.blur?.();
    act(() => {
      window.dispatchEvent(new CustomEvent(PROJECT_FILES_CHANGED_EVENT, { detail: makeChangeEvent() }));
    });
    expect(onSilentRefresh).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("external-files-changed-banner")).not.toBeInTheDocument();

    // 场景 2：焦点在 <input> / <textarea> / <select> / [contenteditable="true"] 内 → 绝不强行打断，弹「外部刚更新了本页，点击刷新」
    for (const testId of [
      "editor-input",
      "editor-textarea",
      "editor-select",
      "editor-contenteditable",
    ]) {
      onSilentRefresh.mockClear();
      const control = screen.getByTestId(testId);
      control.focus();
      expect(document.activeElement).toBe(control);

      act(() => {
        window.dispatchEvent(new CustomEvent(PROJECT_FILES_CHANGED_EVENT, { detail: makeChangeEvent() }));
      });

      expect(onSilentRefresh).not.toHaveBeenCalled();
      const banner = screen.getByTestId("external-files-changed-banner");
      expect(banner).toHaveAttribute("data-banner-mode", "focused-update");
      expect(banner).toHaveTextContent("外部刚更新了本页，点击刷新");

      fireEvent.click(screen.getByTestId("external-change-refresh"));
      expect(onSilentRefresh).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId("external-files-changed-banner")).not.toBeInTheDocument();
    }

    // 场景 3：不匹配当前项目路径或不匹配本页关心目录的事件被安静忽略
    onSilentRefresh.mockClear();
    (document.activeElement as HTMLElement | null)?.blur?.();
    act(() => {
      window.dispatchEvent(
        new CustomEvent(PROJECT_FILES_CHANGED_EVENT, {
          detail: makeChangeEvent({ projectRoot: "E:/Projects/OtherFilm" }),
        }),
      );
      window.dispatchEvent(
        new CustomEvent(PROJECT_FILES_CHANGED_EVENT, {
          detail: makeChangeEvent({ categories: ["content"], relPaths: ["07_发布物料/封面.json"] }),
        }),
      );
    });
    expect(onSilentRefresh).not.toHaveBeenCalled();
    expect(screen.queryByTestId("external-files-changed-banner")).not.toBeInTheDocument();
  });

  it("App 顶层唯一注册 onProjectFilesChanged：匹配当前项目时刷新壳层并向主世界广播，不匹配项目忽略", async () => {
    let pushedListener: ((event: ProjectFilesChangedEvent) => void) | null = null;
    const unsubscribe = vi.fn();

    window.desktop = {
      getStatus: vi.fn(async () => ({ ok: true })),
      apiRequest: vi.fn(async (method: string, reqPath: string) => {
        if (reqPath === "/api/settings") {
          return { status: 200, body: { ok: true, data: { themeMode: "dark" } } };
        }
        if (reqPath === "/api/settings/write-mode") {
          return { status: 200, body: { ok: true, data: { mode: "approval", source: "default", envVar: "AVW_DESKTOP_WRITE_MODE" } } };
        }
        if (reqPath === "/api/project/overview" || reqPath === "/api/project/overview/dashboard") {
          return { status: 200, body: { ok: true, data: { projectName: "示例", currentStep: "01_概念策划", shotCount: 0, steps: [], scenes: [], todos: [] } } };
        }
        if (reqPath === "/api/review/queue") {
          return { status: 200, body: { ok: true, data: { proposals: [], totalPendingCount: 0 } } };
        }
        if (reqPath === "/api/tasks") {
          return { status: 200, body: { ok: true, data: { tasks: [] } } };
        }
        if (method === "POST" && reqPath === "/api/health-check") {
          return { status: 200, body: { ok: true, data: null } };
        }
        if (method === "POST" && reqPath === "/api/project/refresh") {
          return {
            status: 200,
            body: {
              ok: true,
              data: {
                projectName: "示例项目（已同步）",
                projectRoot: PROJECT_ROOT,
                mode: "content-tree",
                formatVersion: 2,
                contentRootExists: true,
                overviewTables: {},
                scenes: [],
                shotCount: 3,
              },
            },
          };
        }
        return { status: 200, body: { ok: true, data: {} } };
      }),
      selectDirectory: vi.fn(async () => null),
      revealProject: vi.fn(async () => false),
      selectFiles: vi.fn(async () => []),
      openExternalUrl: vi.fn(async () => false),
      onProjectFilesChanged: vi.fn((listener) => {
        pushedListener = listener;
        return unsubscribe;
      }),
    };

    setOpenSummary({
      projectName: "示例项目",
      projectRoot: PROJECT_ROOT,
      mode: "content-tree",
      formatVersion: 2,
      contentRootExists: true,
      overviewTables: {},
      scenes: [],
      shotCount: 0,
    });

    const receivedEvents: ProjectFilesChangedEvent[] = [];
    const shellRefreshes: number[] = [];
    const onProjectEvent = (ev: Event) => {
      receivedEvents.push((ev as CustomEvent<ProjectFilesChangedEvent>).detail);
    };
    const onShellRefresh = () => {
      shellRefreshes.push(Date.now());
    };
    window.addEventListener(PROJECT_FILES_CHANGED_EVENT, onProjectEvent);
    window.addEventListener(SHELL_STATUS_REFRESH_EVENT, onShellRefresh);

    try {
      const { unmount } = render(<App />);
      await waitFor(() => expect(window.desktop?.onProjectFilesChanged).toHaveBeenCalledTimes(1));
      expect(typeof pushedListener).toBe("function");

      const refreshesBefore = shellRefreshes.length;
      // 不匹配项目的事件应被丢弃
      act(() => {
        pushedListener!(makeChangeEvent({ projectRoot: "E:/Projects/WrongProject" }));
      });
      expect(receivedEvents).toHaveLength(0);
      expect(shellRefreshes.length).toBe(refreshesBefore);

      // 匹配当前项目（含 Windows 反斜杠与大小写差异）应触发壳层刷新并派发主世界事件
      const matchingEvent = makeChangeEvent({
        projectRoot: "e:\\projects\\demofilm\\",
        categories: ["review-queue"],
        relPaths: [".cranefilm/review-queue/batch-99.json"],
      });
      act(() => {
        pushedListener!(matchingEvent);
      });
      expect(receivedEvents).toEqual([matchingEvent]);
      expect(shellRefreshes.length).toBeGreaterThan(refreshesBefore);

      // P1-1：content 变更应触发 /api/project/refresh 同步更新 openSummary
      const contentEvent = makeChangeEvent({
        projectRoot: "e:\\projects\\demofilm\\",
        categories: ["content"],
        relPaths: ["03_分镜与镜头/场-001/镜头组-001/镜头-003/00_镜头-003.md"],
      });
      act(() => {
        pushedListener!(contentEvent);
      });
      await waitFor(() => expect(getOpenSummary()?.shotCount).toBe(3));
      expect(getOpenSummary()?.projectName).toBe("示例项目（已同步）");

      unmount();
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener(PROJECT_FILES_CHANGED_EVENT, onProjectEvent);
      window.removeEventListener(SHELL_STATUS_REFRESH_EVENT, onShellRefresh);
    }
  });

  it("ReviewPage 与 OverviewPage 收到外部变更事件时静默刷新（ReviewPage 输入批注聚焦时不打断）", async () => {
    let externalQueueFetches = 0;
    let overviewDashboardFetches = 0;

    window.desktop = {
      getStatus: vi.fn(async () => ({ ok: true })),
      apiRequest: vi.fn(async (_method: string, reqPath: string) => {
        if (reqPath === "/api/settings") {
          return { status: 200, body: { ok: true, data: { themeMode: "dark" } } };
        }
        if (reqPath === "/api/settings/write-mode") {
          return {
            status: 200,
            body: { ok: true, data: { mode: "approval", source: "default", envVar: "AVW_DESKTOP_WRITE_MODE" } },
          };
        }
        if (reqPath === "/api/review/queue") {
          return { status: 200, body: { ok: true, data: { proposals: [], totalPendingCount: 0 } } };
        }
        if (reqPath.startsWith("/api/proposals")) {
          return { status: 200, body: { ok: true, data: { proposals: [] } } };
        }
        if (reqPath.startsWith("/api/review/external/queue")) {
          externalQueueFetches += 1;
          return {
            status: 200,
            body: {
              ok: true,
              data: {
                derivedAt: "2026-12-21T09:30:00.000Z",
                pendingBatches: [],
                resolvedBatches: [],
                pendingCount: 0,
              },
            },
          };
        }
        if (reqPath === "/api/project/overview-dashboard") {
          overviewDashboardFetches += 1;
          return {
            status: 200,
            body: {
              ok: true,
              data: {
                projectName: "示例项目",
                logline: "测试梗概",
                sceneCount: 1,
                totalDurationSec: 10,
                shotCount: 1,
                keyframes: { ready: 0, total: 1 },
                videos: { ready: 0, total: 1 },
                nextAction: { route: "review", label: "去审核" },
                steps: [],
                scenes: [],
                todos: [],
              },
            },
          };
        }
        return { status: 200, body: { ok: true, data: {} } };
      }),
      selectDirectory: vi.fn(async () => null),
      revealProject: vi.fn(async () => false),
      selectFiles: vi.fn(async () => []),
      openExternalUrl: vi.fn(async () => false),
    };

    setOpenSummary({
      projectName: "示例项目",
      projectRoot: PROJECT_ROOT,
      mode: "content-tree",
      formatVersion: 2,
      contentRootExists: true,
      overviewTables: {},
      scenes: [],
      shotCount: 0,
    });

    // 1. ReviewPage 静默刷新 & 输入框聚焦防打断
    const reviewRender = render(<ReviewPage />);
    await waitFor(() => expect(externalQueueFetches).toBe(1));

    // 聚焦在输入框时跳过刷新，防止打断批注输入
    const tempInput = document.createElement("textarea");
    document.body.appendChild(tempInput);
    tempInput.focus();
    act(() => {
      window.dispatchEvent(
        new CustomEvent(PROJECT_FILES_CHANGED_EVENT, {
          detail: makeChangeEvent({
            categories: ["review-queue"],
            relPaths: [".cranefilm/review-queue/batch-new.json"],
          }),
        }),
      );
    });
    expect(externalQueueFetches).toBe(1);
    tempInput.blur();
    document.body.removeChild(tempInput);

    // 失焦后收到事件立即静默刷新
    act(() => {
      window.dispatchEvent(
        new CustomEvent(PROJECT_FILES_CHANGED_EVENT, {
          detail: makeChangeEvent({
            categories: ["review-queue"],
            relPaths: [".cranefilm/review-queue/batch-new.json"],
          }),
        }),
      );
    });
    await waitFor(() => expect(externalQueueFetches).toBe(2));
    reviewRender.unmount();

    // 2. OverviewPage 收到外部事件静默刷新总览
    const overviewRender = render(<OverviewPage />);
    await waitFor(() => expect(overviewDashboardFetches).toBe(1));
    act(() => {
      window.dispatchEvent(
        new CustomEvent(PROJECT_FILES_CHANGED_EVENT, {
          detail: makeChangeEvent({
            categories: ["content"],
            relPaths: ["03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md"],
          }),
        }),
      );
    });
    await waitFor(() => expect(overviewDashboardFetches).toBe(2));
    overviewRender.unmount();
  });

  it("P0-1：ScriptWorkspace 查看故事内核时静默刷新同步更新草稿不脏不写 stash；放弃手改重载后结构化表单不消失", async () => {
    resetScriptMemories();
    let kernelContent = "# 故事内核\n\n- 项目名称：初版名称\n- 一句话梗概：初版梗概\n";
    let docsRequests = 0;

    window.desktop = {
      getStatus: vi.fn(async () => ({ ok: true })),
      apiRequest: vi.fn(async (_method: string, reqPath: string) => {
        if (reqPath === "/api/settings/write-mode") {
          return { status: 200, body: { ok: true, data: { mode: "approval", source: "default", envVar: "AVW_DESKTOP_WRITE_MODE" } } };
        }
        if (reqPath.startsWith("/api/project/references")) {
          return { status: 200, body: { ok: true, data: { items: [], counts: {}, orphans: [] } } };
        }
        if (reqPath === "/api/project/storyboard") {
          return { status: 200, body: { ok: true, data: { scenes: [] } } };
        }
        if (reqPath.startsWith("/api/project/documents")) {
          docsRequests += 1;
          return {
            status: 200,
            body: {
              ok: true,
              data: {
                step: "planning",
                documents: [
                  {
                    id: "doc-kernel",
                    title: "故事内核",
                    relPath: "01_概念策划/故事内核.md",
                    content: kernelContent,
                  },
                ],
                warnings: [],
                researchEnabled: false,
              },
            },
          };
        }
        return { status: 200, body: { ok: true, data: {} } };
      }),
      selectDirectory: vi.fn(async () => null),
      revealProject: vi.fn(async () => false),
      selectFiles: vi.fn(async () => []),
      openExternalUrl: vi.fn(async () => false),
    };

    const stashKey = `planning:${PROJECT_ROOT}:01_概念策划/故事内核.md`;
    render(<ScriptWorkspace projectRoot={PROJECT_ROOT} initialDocumentId="doc-kernel" />);

    const loglineInput = (await screen.findByTestId("story-core-logline")) as HTMLTextAreaElement;
    expect(loglineInput.value).toBe("初版梗概");
    expect(screen.queryByTestId("script-dirty-dot")).not.toBeInTheDocument();

    // 路径 1：外部更新故事内核 + 干净失焦触发静默刷新 → 同步更新表单，绝不瞬间变脏或写 stash
    kernelContent = "# 故事内核\n\n- 项目名称：外部新版名称\n- 一句话梗概：外部AI更新后的梗概\n";
    (document.activeElement as HTMLElement | null)?.blur?.();
    act(() => {
      window.dispatchEvent(
        new CustomEvent(PROJECT_FILES_CHANGED_EVENT, {
          detail: makeChangeEvent({
            categories: ["content"],
            relPaths: ["01_概念策划/故事内核.md"],
          }),
        }),
      );
    });

    await waitFor(() => expect(docsRequests).toBe(2));
    await waitFor(() => expect((screen.getByTestId("story-core-logline") as HTMLTextAreaElement).value).toBe("外部AI更新后的梗概"));
    expect(screen.queryByTestId("script-dirty-dot")).not.toBeInTheDocument();
    expect(readHotExitStash(stashKey)).toBeNull();
    expect(hasUnsavedChanges()).toBe(false);

    // 路径 2：用户手改故事内核变脏后收到外部变更 → 弹冲突横幅 → 点「放弃手改并加载新版」后表单保留且加载新版
    fireEvent.change(screen.getByTestId("story-core-logline"), { target: { value: "用户本地手改草稿" } });
    expect(await screen.findByTestId("script-dirty-dot")).toBeInTheDocument();

    kernelContent = "# 故事内核\n\n- 项目名称：磁盘最终名称\n- 一句话梗概：磁盘最终新版梗概\n";
    act(() => {
      window.dispatchEvent(
        new CustomEvent(PROJECT_FILES_CHANGED_EVENT, {
          detail: makeChangeEvent({
            categories: ["content"],
            relPaths: ["01_概念策划/故事内核.md"],
          }),
        }),
      );
    });
    const banner = await screen.findByTestId("external-files-changed-banner");
    expect(banner).toHaveAttribute("data-banner-mode", "unsaved-conflict");

    fireEvent.click(screen.getByTestId("external-change-discard-reload"));
    await waitFor(() => expect(docsRequests).toBe(3));
    // 结构化表单必须持续存在且展示最新磁盘内容
    expect(await screen.findByTestId("story-core-cards")).toBeInTheDocument();
    await waitFor(() => expect((screen.getByTestId("story-core-logline") as HTMLTextAreaElement).value).toBe("磁盘最终新版梗概"));
    expect(screen.queryByTestId("script-dirty-dot")).not.toBeInTheDocument();
    expect(screen.queryByTestId("external-files-changed-banner")).not.toBeInTheDocument();
    expect(readHotExitStash(stashKey)).toBeNull();

    // 路径 3：干净态触发静默刷新，在途期间用户修改故事内核 → 响应返回后绝不覆盖草稿并转弹冲突横幅
    let resolveDeferredDocs: ((content: string) => void) | null = null;
    const origApiRequest = window.desktop!.apiRequest;
    window.desktop!.apiRequest = vi.fn(async (method: ApiRequestMethod, reqPath: string, body?: unknown): Promise<ApiRequestResult> => {
      if (reqPath.startsWith("/api/project/documents")) {
        docsRequests += 1;
        return await new Promise<ApiRequestResult>((resolve) => {
          resolveDeferredDocs = (nextContent: string) => {
            resolve({
              status: 200,
              body: {
                ok: true,
                data: {
                  step: "planning",
                  documents: [
                    {
                      id: "doc-kernel",
                      title: "故事内核",
                      relPath: "01_概念策划/故事内核.md",
                      content: nextContent,
                    },
                  ],
                  warnings: [],
                  researchEnabled: false,
                },
              },
            });
          };
        });
      }
      return origApiRequest(method, reqPath, body);
    });

    (document.activeElement as HTMLElement | null)?.blur?.();
    act(() => {
      window.dispatchEvent(
        new CustomEvent(PROJECT_FILES_CHANGED_EVENT, {
          detail: makeChangeEvent({
            categories: ["content"],
            relPaths: ["01_概念策划/故事内核.md"],
          }),
        }),
      );
    });
    await waitFor(() => expect(resolveDeferredDocs).not.toBeNull());
    fireEvent.change(screen.getByTestId("story-core-logline"), { target: { value: "在途期间用户手改梗概" } });
    act(() => {
      resolveDeferredDocs!("# 故事内核\n\n- 项目名称：外部竞态新版\n- 一句话梗概：外部竞态新版梗概\n");
    });
    await waitFor(() =>
      expect(screen.getByTestId("external-files-changed-banner")).toHaveAttribute("data-banner-mode", "unsaved-conflict"),
    );
    expect((screen.getByTestId("story-core-logline") as HTMLTextAreaElement).value).toBe("在途期间用户手改梗概");
  });

  it("P0-2：PublishWorkspace 弹出 unsaved-conflict 冲突横幅期间等待 >700ms 绝不触发自动保存覆盖，且在途刷新不抹掉编辑", async () => {
    let serverTitle = "初始发布标题";
    let saveCalls = 0;
    let resolveDeferredGet: ((bundleTitle: string) => void) | null = null;
    let deferNextGet = false;

    const makeBundle = (title: string) => {
      const b = createEmptyPublishBundle();
      b.platforms.douyin.title = title;
      return b;
    };

    window.desktop = {
      getStatus: vi.fn(async () => ({ ok: true })),
      apiRequest: vi.fn(async (method: ApiRequestMethod, reqPath: string, body?: unknown): Promise<ApiRequestResult> => {
        if (reqPath === "/api/settings/write-mode") {
          return { status: 200, body: { ok: true, data: { mode: "approval", source: "default", envVar: "AVW_DESKTOP_WRITE_MODE" } } };
        }
        if (method === "GET" && reqPath === "/api/publish") {
          if (deferNextGet) {
            deferNextGet = false;
            return await new Promise<ApiRequestResult>((resolve) => {
              resolveDeferredGet = (nextTitle: string) => {
                resolve({ status: 200, body: { ok: true, data: { bundle: makeBundle(nextTitle), leaks: [], metrics: {} } } });
              };
            });
          }
          return { status: 200, body: { ok: true, data: { bundle: makeBundle(serverTitle), leaks: [], metrics: {} } } };
        }
        if (method === "PUT" && reqPath === "/api/publish") {
          saveCalls += 1;
          return { status: 200, body: { ok: true, data: { bundle: body, leaks: [], metrics: {} } } };
        }
        return { status: 200, body: { ok: true, data: {} } };
      }),
      selectDirectory: vi.fn(async () => null),
      revealProject: vi.fn(async () => false),
      selectFiles: vi.fn(async () => []),
      openExternalUrl: vi.fn(async () => false),
    };

    render(<PublishWorkspace projectRoot={PROJECT_ROOT} />);
    const titleInput = (await screen.findByTestId("publish-title-input")) as HTMLInputElement;
    expect(titleInput.value).toBe("初始发布标题");

    // 1. 用户改字变脏后立刻触发外部文件变更弹出 unsaved-conflict 横幅；
    //    用受控假定时器推进超过 650ms 防抖窗口（850ms），确定性验证绝不会触发 PUT /api/publish 覆盖外部新版
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fireEvent.change(titleInput, { target: { value: "我的本地草稿标题" } });
      serverTitle = "外部AI刚写好的新标题";
      act(() => {
        window.dispatchEvent(
          new CustomEvent(PROJECT_FILES_CHANGED_EVENT, {
            detail: makeChangeEvent({
              categories: ["content"],
              relPaths: ["07_发布物料/发布文案.json"],
            }),
          }),
        );
      });
      const banner = screen.getByTestId("external-files-changed-banner");
      expect(banner).toHaveAttribute("data-banner-mode", "unsaved-conflict");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(850);
      });
      expect(saveCalls).toBe(0);
      expect((screen.getByTestId("publish-title-input") as HTMLInputElement).value).toBe("我的本地草稿标题");
    } finally {
      vi.useRealTimers();
    }

    // 2. 点「放弃手改并加载新版」加载外部新版，恢复干净态
    fireEvent.click(screen.getByTestId("external-change-discard-reload"));
    await waitFor(() => expect((screen.getByTestId("publish-title-input") as HTMLInputElement).value).toBe("外部AI刚写好的新标题"));

    // 3. 干净态触发静默刷新但响应延迟在途：在途期间用户开始输入 → 响应回来绝不抹掉用户输入且转弹冲突横幅
    deferNextGet = true;
    (document.activeElement as HTMLElement | null)?.blur?.();
    act(() => {
      window.dispatchEvent(
        new CustomEvent(PROJECT_FILES_CHANGED_EVENT, {
          detail: makeChangeEvent({
            categories: ["content"],
            relPaths: ["07_发布物料/发布文案.json"],
          }),
        }),
      );
    });
    await waitFor(() => expect(resolveDeferredGet).not.toBeNull());
    fireEvent.change(screen.getByTestId("publish-title-input"), { target: { value: "在途期间用户新写标题" } });
    act(() => {
      resolveDeferredGet!("更晚到达的外部旧响应");
    });
    await waitFor(() =>
      expect(screen.getByTestId("external-files-changed-banner")).toHaveAttribute("data-banner-mode", "unsaved-conflict"),
    );
    expect((screen.getByTestId("publish-title-input") as HTMLInputElement).value).toBe("在途期间用户新写标题");
  });

  it("P1-3：OverviewPage 初始加载与健康检查在途时收到外部变更不卡死 loading/healthChecking，并在完成后补刷最新总览", async () => {
    let dashboardCalls = 0;
    let resolveFirstDashboard: (() => void) | null = null;
    let resolveHealthCheck: (() => void) | null = null;

    const makeDashboard = (name: string) => ({
      projectName: name,
      logline: "梗概",
      sceneCount: 1,
      totalDurationSec: 12,
      shotCount: 2,
      keyframes: { ready: 1, total: 2 },
      videos: { ready: 0, total: 2 },
      nextAction: { route: "review", label: "去审核" },
      steps: [],
      scenes: [],
      todos: [],
    });

    window.desktop = {
      getStatus: vi.fn(async () => ({ ok: true })),
      apiRequest: vi.fn(async (method: ApiRequestMethod, reqPath: string): Promise<ApiRequestResult> => {
        if (reqPath === "/api/settings/write-mode") {
          return { status: 200, body: { ok: true, data: { mode: "approval", source: "default", envVar: "AVW_DESKTOP_WRITE_MODE" } } };
        }
        if (reqPath === "/api/project/overview-dashboard") {
          dashboardCalls += 1;
          if (dashboardCalls === 1) {
            return await new Promise<ApiRequestResult>((resolve) => {
              resolveFirstDashboard = () => {
                resolve({ status: 200, body: { ok: true, data: makeDashboard("初版总览") } });
              };
            });
          }
          return { status: 200, body: { ok: true, data: makeDashboard("补刷后新版总览") } };
        }
        if (method === "POST" && reqPath === "/api/project/auto-health-check") {
          return await new Promise<ApiRequestResult>((resolve) => {
            resolveHealthCheck = () => {
              resolve({
                status: 200,
                body: {
                  ok: true,
                  data: {
                    checkedAt: "2026-12-21T10:55:00.000Z",
                    writeMode: "approval",
                    autoFixedCount: 0,
                    remainingIssueCount: 0,
                    status: "ok",
                    summaryText: "项目结构正常",
                    details: { issues: [], autoFixedItems: [], warnings: [] },
                  },
                },
              });
            };
          });
        }
        return { status: 200, body: { ok: true, data: {} } };
      }),
      selectDirectory: vi.fn(async () => null),
      revealProject: vi.fn(async () => false),
      selectFiles: vi.fn(async () => []),
      openExternalUrl: vi.fn(async () => false),
    };

    setOpenSummary({
      projectName: "示例项目",
      projectRoot: PROJECT_ROOT,
      mode: "content-tree",
      formatVersion: 2,
      contentRootExists: true,
      overviewTables: {},
      scenes: [],
      shotCount: 0,
    });

    render(<OverviewPage />);
    await waitFor(() => expect(resolveFirstDashboard).not.toBeNull());
    await waitFor(() => expect(resolveHealthCheck).not.toBeNull());

    // 初始加载与体检都在途期间，派发外部文件变更事件（过去会递增 loadSeqRef 导致 loading & healthChecking 永久卡死）
    act(() => {
      window.dispatchEvent(
        new CustomEvent(PROJECT_FILES_CHANGED_EVENT, {
          detail: makeChangeEvent({
            categories: ["content"],
            relPaths: ["01_概念策划/剧本.md"],
          }),
        }),
      );
    });

    // 完成初始加载与体检
    act(() => {
      resolveFirstDashboard!();
      resolveHealthCheck!();
    });

    // loading 与 healthChecking 均正常结束，且自动补刷后渲染最新总览名
    await waitFor(() => expect(dashboardCalls).toBe(2));
    await waitFor(() => expect(screen.getByText("补刷后新版总览")).toBeInTheDocument());
    expect(screen.queryByText(/正在加载项目总览/u)).not.toBeInTheDocument();
    expect(screen.queryByText(/正在体检/u)).not.toBeInTheDocument();
  });

  it("P2-1：eventMatchesWorkspacePaths 对 relPathPrefixes 进行大小写不敏感匹配", () => {
    const winCaseEvent = makeChangeEvent({
      categories: ["media"],
      relPaths: ["Assets/Library/References/Hero.png"],
    });
    expect(
      eventMatchesWorkspacePaths(winCaseEvent, {
        relPathPrefixes: ["assets/library/"],
      }),
    ).toBe(true);
    expect(
      eventMatchesWorkspacePaths(
        makeChangeEvent({
          categories: ["content"],
          relPaths: ["assets/library/docs/DOC-0001/raw/note.md"],
        }),
        { relPathPrefixes: ["ASSETS/LIBRARY/DOCS/"] },
      ),
    ).toBe(true);
    expect(
      eventMatchesWorkspacePaths(winCaseEvent, {
        relPathPrefixes: ["01_概念策划/"],
      }),
    ).toBe(false);
  });
});
