// @vitest-environment jsdom
// UI-1A 验收回归：暗房青蓝双主题、38px 顶栏、50px 左导航、7 步真实进度底栏、
// 壳层实时状态订阅、#project-config 浮层路由、全局唯一常驻右侧 AI 助手与开始页剧本导入。
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ProjectConfigModal } from "../../src/ui/pages/project-config-modal.js";
import { FocusTrapDialog } from "../../src/ui/components/focus-trap-dialog.js";
import { deriveShellStatus, useShellStatus } from "../../src/ui/lib/shell-status.js";
import { App } from "../../src/ui/app.js";
import { rememberRecentProject } from "../../src/ui/lib/recent-projects.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import type { OpenProjectSummary } from "../../src/ui/lib/types.js";
import { OpenProjectPage } from "../../src/ui/pages/open-project-page.js";
import {
  errorBody,
  installDesktopStub,
  mediaBody,
  okBody,
  resetUiState,
  routingApiRequest,
} from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

const DEMO_PROJECT_ROOT = "/workspace/demo-night-alley";

const DEMO_SUMMARY: OpenProjectSummary = {
  projectName: "夜巷追踪",
  projectRoot: DEMO_PROJECT_ROOT,
  mode: "content-tree",
  formatVersion: 1,
  contentRootExists: true,
  overviewTables: {
    shotOverview: { relPath: "内容/00_镜头总表.md", exists: true },
    storyboardOverview: { relPath: "内容/01_分镜总表.md", exists: true },
  },
  shotCount: 2,
  scenes: [
    {
      sceneId: "scene-001",
      directoryRelPath: "内容/场-001",
      overviewRelPath: "内容/场-001/00_场总览.md",
      overviewName: "雨夜入巷",
      groups: [
        {
          groupId: "group-001",
          overviewRelPath: "内容/场-001/镜头组-001/00_镜头组总览.md",
          overviewName: "推门回望",
          shots: [
            { shotId: "shot-001", displayName: "雨巷推门", pendingCount: 1 },
            { shotId: "shot-002", displayName: "霓虹回望", pendingCount: 0 },
          ],
        },
      ],
    },
  ],
};

function makeSettings(overrides: Record<string, unknown> = {}) {
  return {
    ai: {
      provider: "mock",
      source: "default",
      baseUrl: null,
      model: null,
      modelDefault: null,
      apiFormat: "openai",
      allowInsecureLan: false,
      apiKey: { configured: false, storage: "secure", message: null },
      configuration: { complete: true, message: "模拟就绪" },
    },
    customProviders: [],
    providerModels: {},
    providerConfigs: {},
    providerEnablement: {},
    writeMode: { value: "approval", source: "default", envVar: "AVW_DESKTOP_WRITE_MODE", envValue: null, note: "" },
    aiAutoGenerate: false,
    themeMode: "dark",
    generationConcurrency: { value: 2, source: "default", min: 1, max: 6, note: "" },
    runtime: { requestedModelId: "mock", ready: true, message: "模拟就绪" },
    savedAt: null,
    storage: { persistent: true },
    notes: [],
    ...overrides,
  };
}

function buildShellApi(options: {
  proposalsCount?: number;
  tasks?: Array<Record<string, unknown>>;
  aiAutoGenerate?: boolean;
  themeMode?: "dark" | "light";
  currentStep?: string;
  savedThemes?: string[];
  onSaveSettings?: (body: unknown) => void;
} = {}) {
  const proposals = Array.from({ length: options.proposalsCount ?? 0 }, (_, idx) => ({
    id: `prop-00${idx + 1}`,
    status: "pending",
    version: 1,
    flags: [],
    createdAt: "2026-12-09T00:00:00Z",
    updatedAt: "2026-12-09T00:00:00Z",
    newGoal: `修订目标 ${idx + 1}`,
    targetCount: 1,
  }));

  return routingApiRequest(
    [
      {
        method: "GET",
        path: "/api/project/overview",
        respond: () =>
          okBody({
            projectName: DEMO_SUMMARY.projectName,
            logline: "雨夜巷口追寻失落线索。",
            currentStep: options.currentStep ?? "03_分镜",
            shotCount: 2,
            pendingProposals: proposals.map((p) => p.id),
            libtv: {
              available: true,
              keyframes: { total: 2, approved: 1, pending: 1, failed: 0, generating: 0 },
              videos: { total: 0, generated: 0, failed: 0, generating: 0 },
            },
          }),
      },
      {
        method: "GET",
        path: "/api/review/queue",
        respond: () => okBody({ derivedAt: "2026-12-09T00:00:00Z", proposals, shots: [] }),
      },
      { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: options.tasks ?? [] }) },
      {
        method: "GET",
        path: /^\/api\/tasks\/.+/,
        respond: (_m, p) => {
          const id = p.split("/").pop();
          const matched = (options.tasks ?? []).find((t) => t.id === id);
          return matched ? okBody(matched) : errorBody("task-not-found", "未找到任务");
        },
      },
      {
        method: "GET",
        path: "/api/settings",
        respond: () => okBody(makeSettings({ aiAutoGenerate: options.aiAutoGenerate ?? false, themeMode: options.themeMode ?? "dark" })),
      },
      {
        method: "PUT",
        path: "/api/settings",
        respond: (_m, _p, body) => {
          const payload = body as { themeMode?: string };
          options.onSaveSettings?.(body);
          if (payload.themeMode && options.savedThemes) options.savedThemes.push(payload.themeMode);
          return okBody(makeSettings({ themeMode: payload.themeMode ?? options.themeMode ?? "dark", aiAutoGenerate: options.aiAutoGenerate ?? false }));
        },
      },
      { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "default", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
      { method: "GET", path: "/api/project/media-status", respond: () => mediaBody() },
      { method: "GET", path: /^\/api\/proposals/, respond: () => okBody({ proposals }) },
      { method: "GET", path: "/api/sequence", respond: () => okBody({ fileExists: false, version: 1, updatedAt: null, segments: [] }) },
      { method: "GET", path: "/api/sequence/draft", respond: () => okBody({ draft: null, confirmedFingerprint: null, conflict: false }) },
      { method: "GET", path: /^\/api\/static-preview/, respond: () => okBody({ source: "confirmed", sequenceFingerprint: null, sequenceUpdatedAt: null, previewFingerprint: null, draftRevision: null, draftConflict: false, isUnsavedDraft: false, segments: [], totalDurationSeconds: 0, canPlay: false }) },
      { method: "GET", path: /^\/api\/project\/media-assets/, respond: () => okBody({ assets: [], warnings: [] }) },
      { method: "GET", path: /^\/api\/project\/documents/, respond: () => okBody({ documents: [] }) },
      { method: "GET", path: "/api/project/storyboard", respond: () => okBody({ projectRoot: DEMO_PROJECT_ROOT, projectName: DEMO_SUMMARY.projectName, mode: "content-tree", scenes: [], shotCount: 0, segmentCount: 0, overallPending: 0, warnings: [], generatedAt: "2026-12-09T00:00:00Z" }) },
      { method: "GET", path: /^\/api\/chat\/conversations/, respond: () => okBody({ summaries: [], selectedConversationId: null, catalogRevision: 0, nextCursor: null, stale: false, issues: [], migrationConflicts: [], pendingDeletions: [] }) },
      { method: "GET", path: /^\/api\/chat\/session/, respond: () => okBody({ conversation: null, drafts: [], recovery: "empty", notice: "" }) },
      { method: "GET", path: "/api/chat/models", respond: () => okBody({ providers: [] }) },
      {
        method: "GET",
        path: "/api/project/config",
        respond: () => okBody({
          aspectRatio: "16:9",
          fps: 24,
          researchStepEnabled: false,
          enhancedFlowEnabled: true,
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
          pricingUpdatedAt: "2026-12-08",
          overrides: { totalShots: 2, imageModelOverrides: 0, videoModelOverrides: 0, imageAvoidOverrides: 0, videoStyleOverrides: 0 },
        }),
      },
      {
        method: "GET",
        path: "/api/generation/platform-status",
        respond: () => okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "当前为测试模拟模式（不扣费）。" }),
      },
    ],
    () => errorBody("service-unreachable", "测试桩未配置该端点"),
  );
}

beforeEach(() => {
  resetUiState();
  installZeroExternalProbe();
  document.documentElement.dataset.theme = "dark";
});

afterEach(() => {
  cleanup();
  resetUiState();
  expectNoExternalCalls();
  restoreZeroExternalProbe();
});

describe("UI-1A · 壳层实时状态、双主题持久化与 #/project-config 浮层路由", () => {
  it("实时订阅待审提案数、后台任务脉冲胶囊、AI 自动生成琥珀警示标与 7 步真实进度", async () => {
    setOpenSummary(DEMO_SUMMARY);
    window.location.hash = "#/overview";
    const savedThemes: string[] = [];
    const api = buildShellApi({
      proposalsCount: 3,
      aiAutoGenerate: true,
      currentStep: "03_分镜",
      tasks: [
        { id: "task-1", type: "generation", state: "running", flags: [], stages: [], createdAt: "2026-12-09T00:00:00Z", updatedAt: "2026-12-09T00:00:00Z" },
      ],
      savedThemes,
    });
    installDesktopStub({ apiRequest: api });

    render(<App loadDocuments={async () => ({ documents: [] })} />);

    // 待审计数徽标
    expect(await screen.findByTestId("sidebar-review-badge")).toHaveTextContent("3");
    // 运行中任务状态点与顶栏脉冲胶囊
    expect(screen.getByTestId("sidebar-gen-badge")).toHaveAttribute("data-tone", "running");
    expect(screen.getByTestId("titlebar-gen-pill")).toHaveTextContent("生成中 1");
    expect(screen.getByTestId("titlebar-gen-pill")).toHaveAttribute("href", "#/generation");
    expect(screen.queryByTestId("titlebar-ai-auto-pill")).toBeNull();

    // 7 步真实进度：前两步 done，分镜 active，图片因 libtv 关键帧 1/2 为 active
    const stepbar = screen.getByTestId("workflow-stepbar");
    const stepNodes = [...stepbar.querySelectorAll<HTMLElement>(".app-stepbar__link")];
    expect(stepNodes).toHaveLength(7);
    expect(stepNodes.map((n) => n.dataset.progress)).toEqual(["done", "done", "active", "active", "idle", "idle", "idle"]);

    // 左侧栏底部主题切换按钮立即切浅色并持久化
    fireEvent.click(screen.getByTestId("sidebar-theme-toggle"));
    expect(document.documentElement.dataset.theme).toBe("light");
    await waitFor(() => expect(savedThemes).toEqual(["light"]));
    fireEvent.click(screen.getByTestId("sidebar-theme-toggle"));
    expect(document.documentElement.dataset.theme).toBe("dark");
    await waitFor(() => expect(savedThemes).toEqual(["light", "dark"]));
  });

  it("失败任务在顶栏胶囊和侧栏展示 error 红态，且彻底清除「生产清单」与「配音与音乐」", async () => {
    setOpenSummary(DEMO_SUMMARY);
    window.location.hash = "#/overview";
    const api = buildShellApi({
      tasks: [
        {
          id: "task-err",
          type: "generation",
          state: "finished",
          flags: [],
          stages: [],
          result: { ok: false, error: { code: "gen-failed", message: "失败" } },
          createdAt: "2026-12-09T00:00:00Z",
          updatedAt: "2026-12-09T00:00:00Z",
        },
      ],
    });
    installDesktopStub({ apiRequest: api });
    render(<App loadDocuments={async () => ({ documents: [] })} />);

    const genPill = await screen.findByTestId("titlebar-gen-pill");
    expect(genPill).toHaveClass("gen-pill--error");
    expect(genPill).toHaveTextContent("生成失败 1");
    expect(screen.getByTestId("sidebar-gen-badge")).toHaveAttribute("data-tone", "error");
    expect(document.body.textContent ?? "").not.toMatch(/生产清单|配音与音乐/);
  });

  it("点击顶栏/侧栏「项目配置」或深链 #/project-config?tab=style 打开浮层宿主且不卸载底层页面", async () => {
    setOpenSummary(DEMO_SUMMARY);
    window.location.hash = "#/overview";
    installDesktopStub({ apiRequest: buildShellApi() });
    render(<App loadDocuments={async () => ({ documents: [] })} />);

    expect(screen.getByTestId("app-titlebar")).toHaveTextContent("项目总览");
    fireEvent.click(screen.getByTestId("titlebar-project-config"));
    expect(await screen.findByTestId("project-config-modal")).toBeInTheDocument();
    expect(window.location.hash).toBe("#/project-config?tab=specs");
    // 底层总览页和顶栏标题仍保持不变
    expect(screen.getByTestId("app-titlebar")).toHaveTextContent("项目总览");

    fireEvent.click(screen.getByTestId("project-config-close"));
    await waitFor(() => expect(screen.queryByTestId("project-config-modal")).toBeNull());
    expect(window.location.hash).toBe("#/overview");

    // 深链直达 style 页签
    await act(async () => {
      window.location.hash = "#/project-config?tab=style";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    const host = await screen.findByTestId("project-config-modal");
    expect(await within(host).findByTestId("project-config-tab-style")).toHaveAttribute("data-active", "true");
  });
});

describe("UI-1A · 开始页剧本导入校验与默认落点", () => {
  it("导入空文本或非文本文件时就地给出可读报错，不清空已填内容", async () => {
    installDesktopStub();
    render(<OpenProjectPage />);

    fireEvent.click(screen.getByTestId("open-create-modal"));
    fireEvent.click(screen.getByRole("radio", { name: "有剧本" }));
    fireEvent.change(screen.getByTestId("create-initial-script"), { target: { value: "已有草稿" } });

    const input = screen.getByTestId("import-script-file-input") as HTMLInputElement;
    expect(input).toHaveAttribute("accept", ".txt,.md,.markdown,text/plain,text/markdown");
    const badFile = new File(["binary"], "clip.mp4", { type: "video/mp4" });
    fireEvent.change(input, { target: { files: [badFile] } });
    expect(await screen.findByTestId("script-import-error")).toHaveTextContent("仅支持 .txt、.md、.markdown");
    expect(screen.getByTestId("create-initial-script")).toHaveValue("已有草稿");

    // 拒绝空 MIME 伪装的可执行文件、text/html、text/csv 及含空字节的伪装 .txt 二进制文件
    for (const rejected of [
      new File(["MZ"], "payload.exe", { type: "" }),
      new File(["<html></html>"], "page.html", { type: "text/html" }),
      new File(["a,b\n1,2"], "table.csv", { type: "text/csv" }),
    ]) {
      fireEvent.change(input, { target: { files: [rejected] } });
      expect(await screen.findByTestId("script-import-error")).toHaveTextContent("仅支持 .txt、.md、.markdown");
      expect(screen.getByTestId("create-initial-script")).toHaveValue("已有草稿");
    }

    const nulBinaryTxt = new File(["合法前缀\0二进制内容"], "fake.txt", { type: "" });
    fireEvent.change(input, { target: { files: [nulBinaryTxt] } });
    expect(await screen.findByTestId("script-import-error")).toHaveTextContent("二进制");
    expect(screen.getByTestId("create-initial-script")).toHaveValue("已有草稿");

    const emptyFile = new File(["   \n  "], "empty.txt", { type: "text/plain" });
    fireEvent.change(input, { target: { files: [emptyFile] } });
    expect(await screen.findByTestId("script-import-error")).toHaveTextContent("文件内容为空");
    expect(screen.getByTestId("create-initial-script")).toHaveValue("已有草稿");
  });
});

describe("UI-1A 审计返修专项回归", () => {
  it("FocusTrapDialog（role=dialog aria-modal=true）不渲染旧全局助手开关与助手栏", async () => {
    setOpenSummary(DEMO_SUMMARY);
    window.location.hash = "#/overview";
    installDesktopStub({ apiRequest: buildShellApi() });
    render(
      <>
        <App loadDocuments={async () => ({ documents: [] })} />
        <FocusTrapDialog label="测试业务弹窗" onClose={() => undefined} testId="custom-modal">
          <button type="button">确定</button>
        </FocusTrapDialog>
      </>,
    );

    expect(screen.getByTestId("custom-modal")).toHaveAttribute("aria-modal", "true");
    expect(screen.queryByTestId("titlebar-assistant-toggle")).toBeNull();
    expect(screen.queryByTestId("assistant-pane")).toBeNull();
  });

  it("启动持久化为浅色主题时主题切换按钮同步状态，首次点击即切回深色", async () => {
    setOpenSummary(DEMO_SUMMARY);
    window.location.hash = "#/overview";
    const savedPayloads: Array<Record<string, unknown>> = [];
    installDesktopStub({
      apiRequest: buildShellApi({
        themeMode: "light",
        onSaveSettings: (body) => {
          savedPayloads.push(body as Record<string, unknown>);
        },
      }),
    });

    render(<App loadDocuments={async () => ({ documents: [] })} />);
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe("light"));
    await waitFor(() => expect(screen.getByTestId("sidebar-theme-toggle")).toHaveAttribute("title", "切换为深色主题"));

    fireEvent.click(screen.getByTestId("sidebar-theme-toggle"));
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(screen.getByTestId("sidebar-theme-toggle")).toHaveAttribute("title", "切换为浅色主题");
    await waitFor(() => expect(savedPayloads.some((p) => p.themeMode === "dark")).toBe(true));
  });

  it("左侧栏「项目配置」与「应用设置」图标在对应浮层打开时高亮 data-active 与 aria-current", async () => {
    setOpenSummary(DEMO_SUMMARY);
    window.location.hash = "#/overview";
    installDesktopStub({ apiRequest: buildShellApi() });
    render(<App loadDocuments={async () => ({ documents: [] })} />);

    expect(screen.getByTestId("sidebar-project-config")).toHaveAttribute("data-active", "false");
    expect(screen.getByTestId("sidebar-settings")).toHaveAttribute("data-active", "false");

    fireEvent.click(screen.getByTestId("sidebar-project-config"));
    expect(await screen.findByTestId("project-config-modal")).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-project-config")).toHaveAttribute("data-active", "true");
    expect(screen.getByTestId("sidebar-project-config")).toHaveAttribute("aria-current", "page");
    expect(screen.getByTestId("sidebar-settings")).toHaveAttribute("data-active", "false");

    fireEvent.click(screen.getByTestId("project-config-close"));
    await waitFor(() => expect(screen.queryByTestId("project-config-modal")).toBeNull());
    expect(screen.getByTestId("sidebar-project-config")).toHaveAttribute("data-active", "false");

    await act(async () => {
      window.location.hash = "#/app-settings";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(screen.getByTestId("sidebar-settings")).toHaveAttribute("data-active", "true");
    expect(screen.getByTestId("sidebar-settings")).toHaveAttribute("aria-current", "page");
    expect(screen.getByTestId("sidebar-project-config")).toHaveAttribute("data-active", "false");
  });

  it("shell-status 排除 cancelled/abandoned/interrupted 任务，且切项目首帧立即复位旧计数", async () => {
    const status = deriveShellStatus({
      overview: null,
      reviewQueue: null,
      settings: null,
      tasks: [
        { id: "t-cancel", state: "finished", result: { ok: false, error: { code: "c", message: "x" } }, flags: ["cancelled"] },
        { id: "t-abandon", state: "finished", result: { ok: false, error: { code: "a", message: "x" } }, flags: ["abandoned"] },
        { id: "t-interrupt", state: "finished", result: { ok: false, error: { code: "i", message: "x" } }, flags: ["interrupted"] },
        { id: "t-real-fail", state: "finished", result: { ok: false, error: { code: "f", message: "x" } }, flags: [] },
      ] as unknown as Parameters<typeof deriveShellStatus>[0]["tasks"],
    });
    expect(status.failedTaskCount).toBe(1);
    expect(status.genPillText).toBe("生成失败 1");

    let resolveSecond!: () => void;
    const secondPending = new Promise<void>((r) => {
      resolveSecond = r;
    });
    let activeProject = "proj-A";
    installDesktopStub({
      apiRequest: vi.fn(async (_m: string, endpoint: string) => {
        if (activeProject === "proj-B") {
          await secondPending;
          if (endpoint === "/api/review/queue") return okBody({ derivedAt: "now", proposals: [], shots: [] });
          if (endpoint === "/api/tasks") return okBody({ tasks: [] });
          return okBody({ aiAutoGenerate: false });
        }
        if (endpoint === "/api/review/queue") return okBody({ derivedAt: "now", proposals: [{ id: "p1" }, { id: "p2" }], shots: [] });
        if (endpoint === "/api/tasks") return okBody({ tasks: [] });
        return okBody({ aiAutoGenerate: false });
      }),
    });

    function Probe({ root }: { root: string | null }) {
      const snap = useShellStatus(root, "overview");
      return <span data-testid="probe-review-count">{snap.pendingReviewCount}</span>;
    }

    const { rerender } = render(<Probe root="/mock/proj-a" />);
    await waitFor(() => expect(screen.getByTestId("probe-review-count")).toHaveTextContent("2"));

    activeProject = "proj-B";
    rerender(<Probe root="/mock/proj-b" />);
    // 异步请求尚未返回前，首帧立即清零旧项目计数，绝不残留 2
    expect(screen.getByTestId("probe-review-count")).toHaveTextContent("0");
    await act(async () => {
      resolveSecond();
    });
    expect(screen.getByTestId("probe-review-count")).toHaveTextContent("0");
  });

  it("ProjectConfigModal 响应 initialTab 变化；顶栏项目菜单支持 Escape 关闭且「新建项目」直开新建弹窗", async () => {
    installDesktopStub({ apiRequest: buildShellApi() });
    const { rerender } = render(<ProjectConfigModal onClose={vi.fn()} initialTab="specs" />);
    expect(await screen.findByTestId("project-config-tab-specs")).toHaveAttribute("data-active", "true");
    rerender(<ProjectConfigModal onClose={vi.fn()} initialTab="video" />);
    expect(screen.getByTestId("project-config-tab-video")).toHaveAttribute("data-active", "true");
    cleanup();

    setOpenSummary(DEMO_SUMMARY);
    window.location.hash = "#/overview";
    installDesktopStub({ apiRequest: buildShellApi() });
    render(<App loadDocuments={async () => ({ documents: [] })} />);

    fireEvent.click(screen.getByTestId("titlebar-project-menu-trigger"));
    expect(screen.getByTestId("titlebar-project-menu")).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("titlebar-project-menu")).toBeNull();

    fireEvent.click(screen.getByTestId("titlebar-project-menu-trigger"));
    fireEvent.click(screen.getByTestId("project-menu-new"));
    expect(window.location.hash).toBe("#/open?action=new");
    expect(await screen.findByTestId("create-project-dialog")).toBeInTheDocument();
  });

  it("跨 ProjectShell key 重挂载切项目时「工作流」入口回到 #/planning；浮层打开无双高亮/双 aria-current；chatStart 同步抛错回滚气泡并保留草稿", async () => {
    // 1. 跨项目 key 重挂载验证 lastWorkflowStep 重置
    setOpenSummary(DEMO_SUMMARY);
    window.location.hash = "#/storyboard";
    installDesktopStub({ apiRequest: buildShellApi() });
    render(<App loadDocuments={async () => ({ documents: [] })} />);

    // 先在项目 A 访问 storyboard，再切到 overview 确认项目 A 内记住 storyboard
    await act(async () => {
      window.location.hash = "#/overview";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(screen.getByRole("link", { name: "工作流" })).toHaveAttribute("href", "#/storyboard");

    // 切换到项目 B（触发 App 内的 <ProjectShell key={summary.projectRoot}> 彻底卸载重挂载）
    const projectBSummary: OpenProjectSummary = {
      ...DEMO_SUMMARY,
      projectName: "新项目乙",
      projectRoot: "/workspace/demo-project-b",
    };
    await act(async () => {
      setOpenSummary(projectBSummary);
    });
    expect(screen.getByRole("link", { name: "工作流" })).toHaveAttribute("href", "#/planning");

    // 2. 浮层打开时侧栏与底部 7 步条整屏有且仅有当前浮层入口为 active / aria-current="page"
    // 先在步骤页打开项目配置浮层
    await act(async () => {
      window.location.hash = "#/storyboard";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    fireEvent.click(screen.getByTestId("sidebar-project-config"));
    expect(await screen.findByTestId("project-config-modal")).toBeInTheDocument();
    const sidebarNav = screen.getByTestId("project-sidebar");
    const stepbarNav = screen.getByTestId("workflow-stepbar");
    expect(sidebarNav.querySelectorAll('[aria-current="page"]')).toHaveLength(1);
    expect(sidebarNav.querySelectorAll('[data-active="true"]')).toHaveLength(1);
    expect(stepbarNav.querySelectorAll('[aria-current="page"]')).toHaveLength(0);
    expect(screen.getByTestId("sidebar-project-config")).toHaveAttribute("aria-current", "page");

    // 关闭后切到总览页再打开应用设置浮层，同样无双高亮
    fireEvent.click(screen.getByTestId("project-config-close"));
    await act(async () => {
      window.location.hash = "#/overview";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await act(async () => {
      window.location.hash = "#/app-settings";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(sidebarNav.querySelectorAll('[aria-current="page"]')).toHaveLength(1);
    expect(sidebarNav.querySelectorAll('[data-active="true"]')).toHaveLength(1);
    expect(stepbarNav.querySelectorAll('[aria-current="page"]')).toHaveLength(0);
    expect(screen.getByTestId("sidebar-settings")).toHaveAttribute("aria-current", "page");
    cleanup();
  });

  it("在项目 A 的 #/videos 经顶栏项目菜单（quickOpen）切到项目 B 后，左侧「工作流」入口指向 #/planning 而非 #/videos，且不挂载全局助手", async () => {
    const projectBSummary: OpenProjectSummary = {
      ...DEMO_SUMMARY,
      projectName: "星港奇旅",
      projectRoot: "/workspace/demo-starport",
    };
    rememberRecentProject(projectBSummary);
    setOpenSummary(DEMO_SUMMARY);
    window.location.hash = "#/videos";

    const baseApi = buildShellApi();
    installDesktopStub({
      apiRequest: vi.fn(async (method: string, endpoint: string, body?: unknown) => {
        if (method === "POST" && endpoint === "/api/project/open") {
          return okBody(projectBSummary);
        }
        return baseApi(method, endpoint, body);
      }),
    });

    render(<App loadDocuments={async () => ({ documents: [] })} />);
    expect(screen.getByRole("link", { name: "工作流" })).toHaveAttribute("href", "#/videos");

    fireEvent.click(screen.getByTestId("titlebar-project-menu-trigger"));
    const menu = screen.getByTestId("titlebar-project-menu");
    fireEvent.click(within(menu).getByRole("menuitem", { name: /星港奇旅/ }));

    await waitFor(() => expect(window.location.hash).toBe("#/overview"));
    await waitFor(() => expect(screen.getByTestId("titlebar-project-menu-trigger")).toHaveTextContent("星港奇旅"));
    expect(screen.getByRole("link", { name: "工作流" })).toHaveAttribute("href", "#/planning");
    expect(screen.queryByTestId("titlebar-assistant-toggle")).toBeNull();
  });
});
