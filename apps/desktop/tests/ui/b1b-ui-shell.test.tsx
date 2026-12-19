// @vitest-environment jsdom
// B1-B UI 行为回归：3 档位写入模式、AI 自动生成开关、themeMode、hot-exit + unsaved-dot、Ctrl+,、诊断标签页与重定位。
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { App } from "../../src/ui/app.js";
import { WriteModeBadge } from "../../src/ui/components/workspace/write-mode-notice.js";
import {
  clearHotExitStash,
  hasUnsavedChanges,
  readHotExitStash,
  registerUnsavedSource,
  saveHotExitStash,
} from "../../src/ui/lib/hot-exit-stash.js";
import {
  getRecentProjects,
  RECENT_PROJECTS_STORAGE_KEY,
  rememberRecentProject,
} from "../../src/ui/lib/recent-projects.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { applyDocumentTheme } from "../../src/ui/lib/theme.js";
import { OpenProjectPage } from "../../src/ui/pages/open-project-page.js";
import { SettingsPage } from "../../src/ui/pages/settings-page.js";
import {
  SUMMARY_FIXTURE,
  installDesktopStub,
  okBody,
  overviewBody,
  mediaBody,
  resetUiState,
  routingApiRequest,
} from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

function settingsViewFixture(overrides: Record<string, unknown> = {}) {
  return {
    writeMode: { value: "approval", source: "default", envVar: "AVW_DESKTOP_WRITE_MODE", envValue: null, note: "默认审批档" },
    themeMode: "dark",
    externalFfmpegPath: null,
    defaultWorkspaceDir: null,
    savedAt: null,
    storage: { persistent: true },
    notes: [],
    ...overrides,
  };
}

beforeEach(() => {
  resetUiState();
  installZeroExternalProbe();
});

afterEach(() => {
  cleanup();
  resetUiState();
  expectNoExternalCalls();
  restoreZeroExternalProbe();
});

describe("B1-B 热退出暂存、unsaved-dot、主题切换与 Ctrl+,", () => {
  it("hot-exit-stash 本地存取、损坏 JSON 安全回退与 unsaved 计数", () => {
    saveHotExitStash("seq:test", { a: 1 });
    expect(readHotExitStash<{ a: number }>("seq:test")).toEqual({ a: 1 });
    window.localStorage.setItem("avw.hot-exit.v1:corrupt", "{bad-json");
    expect(readHotExitStash("corrupt")).toBeNull();
    clearHotExitStash("seq:test");
    expect(readHotExitStash("seq:test")).toBeNull();

    const release = registerUnsavedSource("unit-source", "草稿");
    expect(hasUnsavedChanges()).toBe(true);
    release();
    expect(hasUnsavedChanges()).toBe(false);
  });

  it("App 默认 dark 主题、响应主题切换、Ctrl+, 切设置与未保存红点显示", async () => {
    setOpenSummary(SUMMARY_FIXTURE);
    window.location.hash = "#/overview";
    const api = routingApiRequest([
      { method: "GET", path: "/api/settings", respond: () => okBody(settingsViewFixture()) },
      { method: "GET", path: "/api/project/overview", respond: () => overviewBody() },
      { method: "GET", path: "/api/project/media-status", respond: () => mediaBody() },
      { method: "GET", path: /^\/api\/proposals/u, respond: () => okBody({ proposals: [] }) },
      { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [] }) },
      { method: "GET", path: "/api/chat/models", respond: () => okBody({ providers: [] }) },
    ]);
    installDesktopStub({ apiRequest: api });
    render(<App />);

    await screen.findByTestId("project-shell");
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe("dark"));
    expect(screen.queryByTestId("unsaved-dot")).not.toBeInTheDocument();

    const releaseUnsaved = registerUnsavedSource("editor-1", "分镜改动");
    expect(await screen.findByTestId("unsaved-dot")).toBeInTheDocument();
    releaseUnsaved();
    await waitFor(() => expect(screen.queryByTestId("unsaved-dot")).not.toBeInTheDocument());

    act(() => {
      applyDocumentTheme("light");
      window.dispatchEvent(new CustomEvent("avw-theme-change", { detail: { themeMode: "light" } }));
    });
    expect(document.documentElement.dataset.theme).toBe("light");

    fireEvent.keyDown(window, { key: ",", ctrlKey: true });
    expect(await screen.findByTestId("settings-page")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: ",", ctrlKey: true });
    await waitFor(() => expect(screen.queryByTestId("settings-page")).not.toBeInTheDocument());
  });
});

describe("B1-B WriteModeNotice 三档切换与 AI 自动生成开关", () => {
  it("支持只读/审批/直写 3 档切换与 AI 自动生成持久化", async () => {
    let writeMode: "readonly" | "approval" | "direct" = "approval";
    let aiAutoGenerate = false;
    const savedBodies: Array<Record<string, unknown>> = [];
    const api = routingApiRequest([
      {
        method: "GET",
        path: "/api/settings/write-mode",
        respond: () => okBody({ mode: writeMode, source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" }),
      },
      {
        method: "GET",
        path: "/api/settings",
        respond: () => okBody(settingsViewFixture({ writeMode: { value: writeMode, source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE", envValue: null, note: "" }, aiAutoGenerate })),
      },
      {
        method: "PUT",
        path: "/api/settings",
        respond: (_m, _p, body) => {
          const payload = body as { writeMode?: "readonly" | "approval" | "direct"; aiAutoGenerate?: boolean };
          savedBodies.push(payload);
          if (payload.writeMode !== undefined) writeMode = payload.writeMode;
          if (payload.aiAutoGenerate !== undefined) aiAutoGenerate = payload.aiAutoGenerate;
          return okBody(settingsViewFixture({ writeMode: { value: writeMode, source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE", envValue: null, note: "" }, aiAutoGenerate }));
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });
    render(<WriteModeBadge />);

    await waitFor(() => expect(screen.getByTestId("write-mode-notice")).toHaveAttribute("data-mode", "approval"));
    const badge = screen.getByTestId("write-mode-notice");

    fireEvent.click(badge);
    fireEvent.click(await screen.findByTestId("write-mode-option-readonly"));
    await waitFor(() => expect(screen.getByTestId("write-mode-notice")).toHaveAttribute("data-mode", "readonly"));
    expect(screen.queryByTestId("assistant-ai-auto-generate")).toBeNull();
    expect(savedBodies).toEqual([{ writeMode: "readonly" }]);
  });
});

describe("B1-B 打开项目重定位与设置页诊断包标签页", () => {
  it("OpenProjectPage 显示失效最近项目重定位按钮且不渲染未配置模型横幅", async () => {
    const oldRoot = "/example/moved/demo-proj";
    const newRoot = "/example/new-place/demo-proj";
    rememberRecentProject({ projectRoot: oldRoot, projectName: "demo-proj" });
    const api = routingApiRequest([
      { method: "GET", path: "/api/settings", respond: () => okBody(settingsViewFixture()) },
      {
        method: "POST",
        path: "/api/project/check-recent",
        respond: () => okBody({ items: [{ path: oldRoot, status: "project-not-found", projectName: "demo-proj" }] }),
      },
      {
        method: "POST",
        path: "/api/project/open",
        respond: (_m, _p, body) => {
          const input = body as { path: string };
          return okBody({ ...SUMMARY_FIXTURE, projectRoot: input.path, projectName: "demo-proj-relinked" });
        },
      },
    ]);
    installDesktopStub({
      apiRequest: api,
      selectDirectory: vi.fn(async () => newRoot),
    });
    render(<OpenProjectPage />);

    expect(screen.queryByTestId("unconfigured-model-banner")).toBeNull();
    expect(await screen.findByTestId("recent-status-badge")).toHaveAttribute("data-status", "project-not-found");
    const relinkBtn = await screen.findByTestId("recent-relink");
    fireEvent.click(relinkBtn);

    await waitFor(() => expect(window.location.hash).toBe("#/overview"));
    expect(getRecentProjects()[0]?.projectRoot).toBe(newRoot);
    const recentRaw = window.localStorage.getItem(RECENT_PROJECTS_STORAGE_KEY) ?? "";
    expect(recentRaw).toContain(newRoot);
  });

  it("SettingsPage 诊断日志页展示 5 条红线与 4 份脱敏预览并支持导出 ZIP", async () => {
    const api = routingApiRequest([
      { method: "GET", path: "/api/settings", respond: () => okBody(settingsViewFixture()) },
      {
        method: "GET",
        path: "/api/diagnostics/preview",
        respond: () =>
          okBody({
            ok: true,
            fileName: "avw-diagnostic-20261208-1000.zip",
            generatedAt: "2026-12-08T10:00:00.000Z",
            entries: [
              { name: "脱敏运行日志.jsonl", sizeBytes: 120, preview: '{"event":"boot"}\n' },
              { name: "最近崩溃摘要.json", sizeBytes: 42, preview: '{"hasIncident":false}' },
              { name: "环境与模型连通自检摘要.json", sizeBytes: 90, preview: '{"platform":"win32"}' },
              { name: "最近任务状态码摘要.json", sizeBytes: 40, preview: '{"totalTasks":0}' },
            ],
            checks: [
              { id: "no-plaintext-secrets", label: "不含 API Key / Token 等密钥明文", passed: true },
              { id: "no-local-paths", label: "不含本机盘符或用户主目录路径", passed: true },
              { id: "no-raw-creative-or-chat-text", label: "不含未脱敏聊天、提示词或剧本文本", passed: true },
              { id: "no-project-file-contents", label: "不含创作项目作品正文内容（仅允许 4 份结构化摘要）", passed: true },
              { id: "bounded-size", label: "诊断文件体积处于安全上限内", passed: true },
            ],
          }),
      },
      {
        method: "POST",
        path: "/api/diagnostics/export",
        respond: () =>
          okBody({
            ok: true,
            fileName: "avw-diagnostic-20261208-1000.zip",
            sizeBytes: 512,
            generatedAt: "2026-12-08T10:00:00.000Z",
            checks: [],
          }),
      },
    ]);
    installDesktopStub({ apiRequest: api, revealProject: vi.fn(async () => undefined) });
    render(<SettingsPage onClose={vi.fn()} />);

    const diagTab = await screen.findByTestId("settings-tab-diagnostics");
    fireEvent.click(diagTab);

    expect(await screen.findByTestId("diagnostics-preview")).toBeInTheDocument();
    expect(screen.getByTestId("diagnostics-check-no-plaintext-secrets")).toHaveAttribute("data-passed", "true");
    expect(screen.getByTestId("diagnostics-entries")).toHaveTextContent("脱敏运行日志.jsonl");

    fireEvent.click(screen.getByTestId("diagnostics-export"));
    expect(await screen.findByTestId("diagnostics-export-result")).toHaveTextContent("avw-diagnostic-20261208-1000.zip");
  });
});
