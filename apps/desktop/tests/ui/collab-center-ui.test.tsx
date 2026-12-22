// @vitest-environment jsdom
// 方向 3 切片 3 前端专项测试（挂载零外呼探针）：
// 1. 「项目配置」第 5 页签「外部 AI 协作」懒加载、4 宿主编辑器多选同步与主用切换、readonly 保护；
// 2. 5 大 MCP 客户端（Cursor / Claude Code / Codex / Trae / Cherry Studio）与随包/全局模式切换及一键复制；
// 3. 12 场景全步骤交接下拉预览、状态微徽标与一键复制；
// 4. 新建作品弹窗默认外部编辑器选择与复位；
// 5. ExternalHandoffButton 只读模式可用性、总览更多菜单直达与 CSS 视觉红线静态校验。
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ExternalHandoffButton } from "../../src/ui/components/workspace/external-handoff-button.js";
import { COLLAB_HANDOFF_OPTIONS, type CollabHandoffTarget, type CollabStatusView, type Ide } from "../../src/ui/lib/collab-client.js";
import type { ProjectConfigView } from "../../src/ui/lib/project-config-client.js";
import { navigate, resolveRoute } from "../../src/ui/lib/router.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { OpenProjectPage } from "../../src/ui/pages/open-project-page.js";
import { OverviewPage } from "../../src/ui/pages/overview-page.js";
import { ProjectConfigModal } from "../../src/ui/pages/project-config-modal.js";
import { SUMMARY_FIXTURE, errorBody, installDesktopStub, okBody, resetUiState, routingApiRequest } from "./helpers.js";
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
    keyframeMode: "on_demand",
    imageModel: "lib-image-2.6-s",
    videoModel: "star-video2.5",
    imageSettings: {},
    videoSettings: {},
    styleMode: "text",
    turnaroundKeepWhiteBg: true,
    imageAvoidWords: "水印",
    videoStyleLimit: "写实电影光影",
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

function makeCollabStatus(overrides: {
  primaryIde?: Ide;
  syncedIdes?: Ide[];
  bundledAvailable?: boolean;
  globalCliAvailable?: boolean;
  baselineStatus?: "ready" | "missing";
  openAnnotationCount?: number;
  pendingBatchCount?: number;
  unpushedFileCount?: number;
  lockedShotCount?: number;
  sharedWorkspaceReady?: boolean;
} = {}): CollabStatusView {
  const primaryIde = overrides.primaryIde ?? "codex";
  const syncedSet = new Set<Ide>(overrides.syncedIdes ?? ["codex"]);
  const bundledAvailable = overrides.bundledAvailable ?? true;
  const globalCliAvailable = overrides.globalCliAvailable ?? false;
  const root = "E:\\works\\demo-film";

  return {
    project: {
      projectName: "演示短片",
      projectRoot: root,
      pack: "official-ai-video",
      primaryIde,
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
      primaryIde,
      sharedWorkspaceReady: overrides.sharedWorkspaceReady ?? true,
      agentsMdExists: true,
      ides: [
        {
          ide: "codex",
          label: "Codex",
          isPrimary: primaryIde === "codex",
          synced: syncedSet.has("codex"),
          missingRelPaths: syncedSet.has("codex") ? [] : [".codex/agent-rules.md"],
          presentCount: syncedSet.has("codex") ? 4 : 3,
          requiredCount: 4,
        },
        {
          ide: "cursor",
          label: "Cursor",
          isPrimary: primaryIde === "cursor",
          synced: syncedSet.has("cursor"),
          missingRelPaths: syncedSet.has("cursor") ? [] : [".cursor/rules/ai-video-workflow.mdc", ".cursor/skills/film-workflow/SKILL.md"],
          presentCount: syncedSet.has("cursor") ? 3 : 1,
          requiredCount: 3,
        },
        {
          ide: "claude-code",
          label: "Claude Code",
          isPrimary: primaryIde === "claude-code",
          synced: syncedSet.has("claude-code"),
          missingRelPaths: syncedSet.has("claude-code") ? [] : ["CLAUDE.md", ".claude/commands/ai-video-workflow.md"],
          presentCount: syncedSet.has("claude-code") ? 4 : 2,
          requiredCount: 4,
        },
        {
          ide: "trae",
          label: "Trae",
          isPrimary: primaryIde === "trae",
          synced: syncedSet.has("trae"),
          missingRelPaths: syncedSet.has("trae") ? [] : [".trae/rules/ai-video-workflow.md"],
          presentCount: syncedSet.has("trae") ? 5 : 4,
          requiredCount: 5,
        },
      ],
    },
    mcp: {
      launcher: {
        bundled: {
          available: bundledAvailable,
          execPath: "C:\\Program Files\\AVW\\AVW.exe",
          entryPath: bundledAvailable ? "C:\\Program Files\\AVW\\resources\\app.asar.unpacked\\out\\main\\mcp-entry.mjs" : null,
          env: { ELECTRON_RUN_AS_NODE: "1" },
        },
        globalCli: {
          available: globalCliAvailable,
          command: "ai-video-workflow",
          resolvedPath: globalCliAvailable ? "C:\\tools\\ai-video-workflow.cmd" : null,
          source: globalCliAvailable ? "path" : "unavailable",
        },
        recommendedMode: bundledAvailable ? "bundled" : "global-cli",
      },
      clients: [
        {
          client: "cursor",
          label: "Cursor",
          ideSyncId: "cursor",
          bundled: {
            mode: "bundled",
            available: bundledAvailable,
            format: "json",
            label: "桌面端随包免安装（推荐）",
            configPathHint: ".cursor/mcp.json（项目内）或 ~/.cursor/mcp.json（全局）",
            snippet: '{"mcpServers":{"ai-video-workflow":{"command":"AVW.exe","args":["mcp-entry.mjs","--ide","cursor"]}}}',
          },
          globalCli: {
            mode: "global-cli",
            available: globalCliAvailable,
            format: "json",
            label: "全局 CLI 命令",
            configPathHint: ".cursor/mcp.json（项目内）或 ~/.cursor/mcp.json（全局）",
            snippet: '{"mcpServers":{"ai-video-workflow":{"command":"ai-video-workflow","args":["mcp-server","--ide","cursor"]}}}',
          },
        },
        {
          client: "claude-code",
          label: "Claude Code",
          ideSyncId: "claude-code",
          bundled: {
            mode: "bundled",
            available: bundledAvailable,
            format: "json",
            label: "桌面端随包免安装（推荐）",
            configPathHint: ".mcp.json（项目根目录）",
            snippet: '{"mcpServers":{"ai-video-workflow":{"type":"stdio","command":"AVW.exe"}}}',
            cliCommand: "claude mcp add -e ELECTRON_RUN_AS_NODE=1 ai-video-workflow -- AVW.exe mcp-entry.mjs",
          },
          globalCli: {
            mode: "global-cli",
            available: globalCliAvailable,
            format: "json",
            label: "全局 CLI 命令",
            configPathHint: ".mcp.json（项目根目录）",
            snippet: '{"mcpServers":{"ai-video-workflow":{"type":"stdio","command":"ai-video-workflow"}}}',
            cliCommand: "claude mcp add ai-video-workflow -- ai-video-workflow mcp-server",
          },
        },
        {
          client: "codex",
          label: "Codex",
          ideSyncId: "codex",
          bundled: {
            mode: "bundled",
            available: bundledAvailable,
            format: "toml",
            label: "桌面端随包免安装（推荐）",
            configPathHint: "~/.codex/config.toml",
            snippet: '[mcp_servers.ai-video-workflow]\ncommand = "AVW.exe"',
            cliCommand: "codex mcp add ai-video-workflow --env ELECTRON_RUN_AS_NODE=1 -- AVW.exe mcp-entry.mjs",
          },
          globalCli: {
            mode: "global-cli",
            available: globalCliAvailable,
            format: "toml",
            label: "全局 CLI 命令",
            configPathHint: "~/.codex/config.toml",
            snippet: '[mcp_servers.ai-video-workflow]\ncommand = "ai-video-workflow"',
            cliCommand: "codex mcp add ai-video-workflow -- ai-video-workflow mcp-server",
          },
        },
        {
          client: "trae",
          label: "Trae",
          ideSyncId: "trae",
          bundled: {
            mode: "bundled",
            available: bundledAvailable,
            format: "json",
            label: "桌面端随包免安装（推荐）",
            configPathHint: "Trae 设置 → MCP → 手动添加（mcp.json）",
            snippet: '{"mcpServers":{"ai-video-workflow":{"command":"AVW.exe","args":["mcp-entry.mjs","--ide","trae"]}}}',
          },
          globalCli: {
            mode: "global-cli",
            available: globalCliAvailable,
            format: "json",
            label: "全局 CLI 命令",
            configPathHint: "Trae 设置 → MCP → 手动添加（mcp.json）",
            snippet: '{"mcpServers":{"ai-video-workflow":{"command":"ai-video-workflow","args":["mcp-server","--ide","trae"]}}}',
          },
        },
        {
          client: "cherry-studio",
          label: "Cherry Studio",
          ideSyncId: null,
          bundled: {
            mode: "bundled",
            available: bundledAvailable,
            format: "fields",
            label: "桌面端随包免安装（推荐）",
            configPathHint: "Cherry Studio 设置 → MCP 服务器 → 添加服务器（STDIO）",
            snippet: '{"mcpServers":{"ai-video-workflow":{"command":"AVW.exe"}}}',
            fields: {
              name: "ai-video-workflow",
              type: "stdio",
              command: "AVW.exe",
              args: ["mcp-entry.mjs", "--project", root, "--ide", primaryIde],
              env: { ELECTRON_RUN_AS_NODE: "1" },
            },
          },
          globalCli: {
            mode: "global-cli",
            available: globalCliAvailable,
            format: "fields",
            label: "全局 CLI 命令",
            configPathHint: "Cherry Studio 设置 → MCP 服务器 → 添加服务器（STDIO）",
            snippet: '{"mcpServers":{"ai-video-workflow":{"command":"ai-video-workflow"}}}',
            fields: {
              name: "ai-video-workflow",
              type: "stdio",
              command: "ai-video-workflow",
              args: ["mcp-server", "--project", root, "--ide", primaryIde],
            },
          },
        },
      ],
    },
    overview: {
      openAnnotationCount: overrides.openAnnotationCount ?? 2,
      pendingBatchCount: overrides.pendingBatchCount ?? 1,
      unpushedFileCount: overrides.unpushedFileCount ?? 1,
      lockedShotCount: overrides.lockedShotCount ?? 3,
      baselineStatus: overrides.baselineStatus ?? "missing",
    },
  };
}

let clipboardWriteSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  resetUiState();
  installZeroExternalProbe();
  clipboardWriteSpy = vi.fn(async () => undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: clipboardWriteSpy },
  });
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

describe("方向 3 切片 3 · 项目配置第 5 页签「外部 AI 协作」", () => {
  it("打开默认 specs 页签时不发起协作请求；切至 collab 页签后展示 4 编辑器并支持多选同步与主 IDE 切换", async () => {
    let collabStatus = makeCollabStatus({ primaryIde: "codex", syncedIdes: ["codex"] });
    const syncPayloads: Array<{ ides: Ide[]; primaryIde?: Ide }> = [];

    const api = routingApiRequest([
      { method: "GET", path: "/api/project/config", respond: () => okBody(makeProjectConfig()) },
      { method: "GET", path: "/api/project/collab/status", respond: () => okBody(collabStatus) },
      {
        method: "POST",
        path: "/api/project/collab/sync-ides",
        respond: (_m, _p, body) => {
          const input = body as { ides: Ide[]; primaryIde?: Ide };
          syncPayloads.push(input);
          const nextPrimary = input.primaryIde ?? collabStatus.ideSync.primaryIde;
          const nextSynced = Array.from(new Set([...collabStatus.ideSync.ides.filter((i) => i.synced).map((i) => i.ide), ...input.ides]));
          collabStatus = makeCollabStatus({ primaryIde: nextPrimary, syncedIdes: nextSynced });
          return okBody(collabStatus);
        },
      },
      {
        method: "GET",
        path: /^\/api\/project\/collab\/handoff/u,
        respond: (_m, reqPath) => {
          const url = new URL(reqPath, "http://127.0.0.1");
          const target = (url.searchParams.get("target") ?? "onboarding") as CollabHandoffTarget;
          return okBody({
            target,
            title: `交接-${target}`,
            summary: `摘要-${target}`,
            promptText: `# 外部 AI 协作交接指令｜${target}\n- 主 IDE：${collabStatus.ideSync.primaryIde}`,
            openAnnotationIds: ["ANN-001"],
            lockedShotIds: ["shot-001"],
            baselineMissing: true,
          });
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<ProjectConfigModal onClose={vi.fn()} />);
    expect(await screen.findByTestId("project-config-pane-specs")).toBeInTheDocument();
    expect(screen.getByTestId("project-config-tab-collab")).toHaveTextContent("外部 AI 协作");
    expect(api.calls("GET", "/api/project/collab/status")).toBe(0);

    // 切换到第 5 页签后懒加载协作状态并隐藏配置表单保存按钮
    fireEvent.click(screen.getByTestId("project-config-tab-collab"));
    expect(await screen.findByTestId("project-config-pane-collab")).toBeInTheDocument();
    expect(screen.queryByTestId("project-config-save")).toBeNull();
    expect(screen.getByTestId("project-config-collab-close")).toBeInTheDocument();
    expect(api.calls("GET", "/api/project/collab/status")).toBe(1);

    // 校验 4 家编辑器状态、缺文件数与 Cherry Studio 共享入口状态
    expect(screen.getByTestId("collab-ide-status-codex")).toHaveTextContent("已同步");
    expect(screen.getByTestId("collab-ide-status-cursor")).toHaveTextContent("未同步");
    expect(screen.getByTestId("collab-ide-missing-cursor")).toHaveTextContent("缺 2 项文件");
    expect(screen.getByTestId("collab-shared-entry-status")).toHaveTextContent("已就绪");

    // 勾选 Cursor 并将其设为主用，再点击同步所选编辑器
    fireEvent.click(screen.getByTestId("collab-ide-primary-cursor"));
    expect(screen.getByTestId("collab-ide-check-cursor")).toBeChecked();
    expect(screen.getByTestId("collab-ide-primary-cursor")).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(screen.getByTestId("collab-sync-submit"));
    await waitFor(() => expect(screen.getByTestId("collab-sync-notice")).toHaveTextContent("已同步所选编辑器规则"));
    expect(syncPayloads).toEqual([{ ides: ["codex", "cursor"], primaryIde: "cursor" }]);
    expect(screen.getByTestId("collab-ide-status-cursor")).toHaveTextContent("已同步");

    // 取消全部勾选时禁用同步按钮
    fireEvent.click(screen.getByTestId("collab-ide-check-codex"));
    fireEvent.click(screen.getByTestId("collab-ide-check-cursor"));
    expect(screen.getByTestId("collab-sync-submit")).toBeDisabled();
  });

  it("readonly 模式下禁用同步按钮并显示保护提示，仍支持只读复制 MCP 配置与交接指令", async () => {
    const collabStatus = makeCollabStatus({ bundledAvailable: true, globalCliAvailable: false });
    const api = routingApiRequest([
      { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "readonly", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
      { method: "GET", path: "/api/project/config", respond: () => okBody(makeProjectConfig()) },
      { method: "GET", path: "/api/project/collab/status", respond: () => okBody(collabStatus) },
      {
        method: "GET",
        path: /^\/api\/project\/collab\/handoff/u,
        respond: (_m, reqPath) => {
          const url = new URL(reqPath, "http://127.0.0.1");
          const target = (url.searchParams.get("target") ?? "onboarding") as CollabHandoffTarget;
          return okBody({
            target,
            title: `场景-${target}`,
            summary: `摘要-${target}`,
            promptText: `交接正文::${target}`,
            openAnnotationIds: [],
            lockedShotIds: [],
            baselineMissing: false,
          });
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<ProjectConfigModal onClose={vi.fn()} initialTab="collab" />);
    expect(await screen.findByTestId("project-config-pane-collab")).toBeInTheDocument();

    await waitFor(() => expect(screen.getByTestId("collab-sync-submit")).toBeDisabled());
    expect(screen.getByTestId("collab-readonly-sync-hint")).toHaveTextContent("只读模式已禁写");
    expect(api.calls("POST", "/api/project/collab/sync-ides")).toBe(0);

    // MCP 5 客户端与随包/全局模式切换 + 复制
    fireEvent.click(screen.getByTestId("collab-mcp-client-cursor"));
    expect(screen.getByTestId("collab-mcp-path-hint")).toHaveTextContent(".cursor/mcp.json");

    fireEvent.click(screen.getByTestId("collab-mcp-client-claude-code"));
    expect(screen.getByTestId("collab-mcp-path-hint")).toHaveTextContent(".mcp.json");
    expect(screen.getByTestId("collab-mcp-copy-cli")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("collab-mcp-client-trae"));
    expect(screen.getByTestId("collab-mcp-path-hint")).toHaveTextContent("Trae");

    fireEvent.click(screen.getByTestId("collab-mcp-client-codex"));
    expect(screen.getByTestId("collab-mcp-path-hint")).toHaveTextContent("~/.codex/config.toml");
    fireEvent.click(screen.getByTestId("collab-mcp-copy-snippet"));
    await waitFor(() => expect(clipboardWriteSpy).toHaveBeenCalledWith('[mcp_servers.ai-video-workflow]\ncommand = "AVW.exe"'));

    fireEvent.click(screen.getByTestId("collab-mcp-copy-cli"));
    await waitFor(() =>
      expect(clipboardWriteSpy).toHaveBeenCalledWith("codex mcp add ai-video-workflow --env ELECTRON_RUN_AS_NODE=1 -- AVW.exe mcp-entry.mjs"),
    );

    // 切到全局命令行（不可用态）展示温和提示
    fireEvent.click(screen.getByTestId("collab-mcp-mode-global-cli"));
    expect(screen.getByTestId("collab-mcp-unavailable-hint")).toHaveTextContent("未检测到全局命令行");

    // 切到 Cherry Studio 展示独立字段并支持一键复制逐项字段
    fireEvent.click(screen.getByTestId("collab-mcp-client-cherry-studio"));
    expect(screen.getByTestId("collab-mcp-cherry-fields")).toHaveTextContent("ai-video-workflow");
    fireEvent.click(screen.getByTestId("collab-mcp-copy-fields"));
    await waitFor(() =>
      expect(clipboardWriteSpy).toHaveBeenCalledWith(expect.stringContaining("命令：ai-video-workflow")),
    );

    // 全步骤交接指令：校验 3 项只读计数微徽标、基线提醒、12 项下拉切换与复制
    expect(screen.getByTestId("collab-badge-annotations")).toHaveTextContent("未解决返修 2");
    expect(screen.getByTestId("collab-badge-pending")).toHaveTextContent("待审外部改动 2");
    expect(screen.getByTestId("collab-badge-locked")).toHaveTextContent("手工锁定镜头 3");
    expect(screen.getByTestId("collab-baseline-missing-hint")).toBeInTheDocument();

    const selectEl = screen.getByTestId("collab-handoff-select") as HTMLSelectElement;
    expect(selectEl.options).toHaveLength(COLLAB_HANDOFF_OPTIONS.length);
    expect(COLLAB_HANDOFF_OPTIONS).toHaveLength(12);

    fireEvent.change(selectEl, { target: { value: "step3" } });
    await waitFor(() => expect(screen.getByTestId("collab-handoff-preview")).toHaveTextContent("交接正文::step3"));
    fireEvent.click(screen.getByTestId("collab-handoff-copy"));
    await waitFor(() => expect(clipboardWriteSpy).toHaveBeenCalledWith("交接正文::step3"));
  });

  it("支持 #/project-config?tab=collab 深链路由解析与导航", () => {
    window.location.hash = "#/project-config?tab=collab";
    expect(resolveRoute()).toEqual({ name: "project-config", params: { tab: "collab" } });
    navigate("overview");
    navigate("project-config", { tab: "collab" });
    expect(window.location.hash).toBe("#/project-config?tab=collab");
  });
});

describe("方向 3 切片 3 · 新建作品默认外部编辑器选择与全步骤交接快捷按钮", () => {
  it("新建作品弹窗默认选中 Codex，切换 Cursor 创建时向 /api/project/create 传入 ide=cursor，关闭重开复位", async () => {
    const user = userEvent.setup();
    const createBodies: unknown[] = [];
    const api = vi.fn(async (method: string, reqPath: string, body?: unknown) => {
      if (method === "POST" && reqPath === "/api/project/create") {
        createBodies.push(body);
        return okBody(SUMMARY_FIXTURE);
      }
      return errorBody("service-unreachable", "skip");
    });
    installDesktopStub({
      apiRequest: api,
      selectDirectory: vi.fn(async () => "E:\\works\\new-cursor-project"),
    });

    render(<OpenProjectPage />);
    await user.click(screen.getByTestId("open-create-modal"));

    const ideGroup = screen.getByTestId("create-primary-ide");
    expect(within(ideGroup).getByRole("radio", { name: "Codex" })).toHaveAttribute("aria-checked", "true");

    await user.click(within(ideGroup).getByRole("radio", { name: "Cursor" }));
    expect(within(ideGroup).getByRole("radio", { name: "Cursor" })).toHaveAttribute("aria-checked", "true");

    // 关闭重开复位为 Codex
    await user.click(screen.getByRole("button", { name: "取消" }));
    await user.click(screen.getByTestId("open-create-modal"));
    expect(within(screen.getByTestId("create-primary-ide")).getByRole("radio", { name: "Codex" })).toHaveAttribute("aria-checked", "true");

    // 选 Claude Code 并创建
    await user.click(within(screen.getByTestId("create-primary-ide")).getByRole("radio", { name: "Claude Code" }));
    await user.click(screen.getByTestId("create-project-button"));

    await waitFor(() => expect(createBodies).toHaveLength(1));
    expect(createBodies[0]).toEqual({
      path: "E:\\works\\new-cursor-project",
      starterMode: "idea",
      workflowProfile: "standard",
      keyframeMode: "on_demand",
      ide: "claude-code",
    });
  });

  it("ExternalHandoffButton 在 readonly 模式下仍可点击请求 /api/project/collab/handoff 并写入剪贴板", async () => {
    const requestedUrls: string[] = [];
    const api = routingApiRequest([
      { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "readonly", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
      {
        method: "GET",
        path: /^\/api\/project\/collab\/handoff/u,
        respond: (_m, reqPath) => {
          requestedUrls.push(reqPath);
          return okBody({
            target: "step3",
            title: "第 3 步 · 分镜与镜头",
            summary: "分镜交接",
            promptText: "完整第 3 步交接指令（shot-001）",
            openAnnotationIds: [],
            lockedShotIds: [],
            baselineMissing: false,
          });
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });

    render(
      <ExternalHandoffButton
        target="step3"
        shotId="shot-001"
        relPath="03_分镜与镜头/00_镜头总表.md"
        testId="test-handoff-btn"
      />,
    );

    const btn = screen.getByTestId("test-handoff-btn");
    expect(btn).toBeEnabled();
    expect(btn).toHaveTextContent("交接 AI");

    fireEvent.click(btn);
    await waitFor(() => expect(btn).toHaveTextContent("已复制"));
    expect(btn).toHaveAttribute("data-copied", "true");
    expect(requestedUrls).toEqual([
      "/api/project/collab/handoff?target=step3&shotId=shot-001&relPath=03_%E5%88%86%E9%95%9C%E4%B8%8E%E9%95%9C%E5%A4%B4%2F00_%E9%95%9C%E5%A4%B4%E6%80%BB%E8%A1%A8.md",
    ]);
    expect(clipboardWriteSpy).toHaveBeenCalledWith("完整第 3 步交接指令（shot-001）");

    // 失败时在按钮外展示温和行内错误提示，不阻塞继续点击
    cleanup();
    const failApi = routingApiRequest([
      { method: "GET", path: /^\/api\/project\/collab\/handoff/u, respond: () => errorBody("collab-handoff-failed", "当前无法读取项目") },
    ]);
    installDesktopStub({ apiRequest: failApi });
    render(<ExternalHandoffButton target="step1" testId="fail-handoff-btn" />);
    fireEvent.click(screen.getByTestId("fail-handoff-btn"));
    expect(await screen.findByTestId("fail-handoff-btn-error")).toHaveTextContent("当前无法读取项目");
    expect(screen.getByTestId("fail-handoff-btn")).toBeEnabled();
  });

  it("总览页顶栏挂载「交接 AI」按钮，更多菜单含「外部 AI 协作」直达 #/project-config?tab=collab", async () => {
    const user = userEvent.setup();
    setOpenSummary(SUMMARY_FIXTURE);
    window.location.hash = "#/overview";

    const api = routingApiRequest([
      {
        method: "GET",
        path: "/api/project/overview-dashboard",
        respond: () =>
          okBody({
            projectName: SUMMARY_FIXTURE.projectName,
            logline: "测试梗概",
            sceneCount: 1,
            shotCount: 1,
            totalDurationSec: 5,
            keyframes: { ready: 0, total: 1 },
            videos: { ready: 0, total: 1 },
            steps: [
              { index: 1, key: "planning", title: "策划", status: "done", statusText: "已完成", route: "planning" },
              { index: 2, key: "settings", title: "设定", status: "active", statusText: "进行中", route: "settings" },
              { index: 3, key: "storyboard", title: "分镜", status: "idle", statusText: "未开始", route: "storyboard" },
              { index: 4, key: "images", title: "生图", status: "idle", statusText: "未开始", route: "images" },
              { index: 5, key: "videos", title: "生视频", status: "idle", statusText: "未开始", route: "videos" },
              { index: 6, key: "production", title: "成片", status: "idle", statusText: "未开始", route: "production" },
              { index: 7, key: "publish", title: "发布", status: "idle", statusText: "未开始", route: "publish" },
            ],
            nextAction: { route: "settings", label: "继续设定" },
            todos: [],
            scenes: [],
          }),
      },
      {
        method: "POST",
        path: "/api/project/auto-health-check",
        respond: () =>
          okBody({
            checkedAt: "2026-12-22T00:00:00.000Z",
            writeMode: "approval",
            autoFixedCount: 0,
            remainingIssueCount: 0,
            status: "ok",
            summaryText: "项目结构正常",
            details: { issues: [], autoFixedItems: [], warnings: [] },
          }),
      },
      {
        method: "GET",
        path: "/api/project/collab/handoff?target=overview",
        respond: () =>
          okBody({
            target: "overview",
            title: "全片总览",
            summary: "总览交接",
            promptText: "总览外部 AI 交接指令",
            openAnnotationIds: [],
            lockedShotIds: [],
            baselineMissing: false,
          }),
      },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<OverviewPage />);
    const writeSpy = vi.spyOn(navigator.clipboard, "writeText");
    const handoffBtn = await screen.findByTestId("overview-handoff-btn");
    await user.click(handoffBtn);
    await waitFor(() => expect(handoffBtn).toHaveTextContent("已复制"));
    expect(writeSpy).toHaveBeenCalledWith("总览外部 AI 交接指令");

    await user.click(screen.getByTestId("overview-more-btn"));
    await user.click(screen.getByTestId("overview-more-collab"));
    expect(window.location.hash).toBe("#/project-config?tab=collab");
  });

  it("新增协作样式静态红线审计：零 >=2px 左侧彩条、零 backdrop-filter", () => {
    const cssPath = [
      path.resolve(process.cwd(), "src/ui/pages/collab-center-pane.css"),
      path.resolve(process.cwd(), "apps/desktop/src/ui/pages/collab-center-pane.css"),
    ].find((candidate) => existsSync(candidate));
    expect(cssPath).toBeDefined();
    const css = readFileSync(cssPath!, "utf8");
    expect(css).not.toMatch(/border-(?:left|inline-start)(?:-width)?:\s*[2-9]\d*px/iu);
    expect(css).not.toContain("backdrop-filter");
  });
});
