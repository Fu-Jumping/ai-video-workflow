// @vitest-environment jsdom
// 方向 3 切片 3 前端专项测试（挂载零外呼探针）：
// 1. 「项目配置」第 5 页签「外部 AI 协作」懒加载、4 宿主编辑器多选同步与主用切换、readonly 保护；
// 2. 5 大 MCP 客户端（Cursor / Claude Code / Codex / Trae / Cherry Studio）与随包/全局模式切换及一键复制；
// 3. 12 场景全步骤交接下拉预览、状态微徽标与一键复制；
// 4. 新建作品弹窗默认外部编辑器选择与复位；
// 5. ExternalHandoffButton 只读模式可用性、总览更多菜单直达与 CSS 视觉红线静态校验。
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ApiRequestResult } from "../../electron/ipc-contract.js";
import { App } from "../../src/ui/app.js";
import { ExternalHandoffButton } from "../../src/ui/components/workspace/external-handoff-button.js";
import { COLLAB_HANDOFF_OPTIONS, type CollabHandoffTarget, type CollabStatusView, type Ide } from "../../src/ui/lib/collab-client.js";
import type { ProjectConfigView } from "../../src/ui/lib/project-config-client.js";
import { navigate, resolveRoute } from "../../src/ui/lib/router.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { CollabCenterPane } from "../../src/ui/pages/collab-center-pane.js";
import { OpenProjectPage } from "../../src/ui/pages/open-project-page.js";
import { OverviewPage } from "../../src/ui/pages/overview-page.js";
import { ProjectConfigModal } from "../../src/ui/pages/project-config-modal.js";
import { SUMMARY_FIXTURE, errorBody, installDesktopStub, okBody, resetUiState, routingApiRequest } from "./helpers.js";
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
  agentSkillsReady?: boolean;
  extraHostPointersReady?: boolean;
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
      agentSkillsReady: overrides.agentSkillsReady ?? (overrides.sharedWorkspaceReady ?? true),
      extraHostPointersReady: overrides.extraHostPointersReady ?? (overrides.sharedWorkspaceReady ?? true),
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
          tier: "primary",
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
          tier: "primary",
          ideSyncId: "claude-code",
          bundled: {
            mode: "bundled",
            available: bundledAvailable,
            format: "json",
            label: "桌面端随包免安装（推荐）",
            configPathHint: ".mcp.json（项目根目录）",
            snippet: '{"mcpServers":{"ai-video-workflow":{"type":"stdio","command":"AVW.exe"}}}',
            cliCommand: "claude mcp add ai-video-workflow -e ELECTRON_RUN_AS_NODE=1 -- AVW.exe mcp-entry.mjs",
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
          tier: "primary",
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
          tier: "primary",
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
          client: "antigravity",
          label: "Antigravity",
          tier: "primary",
          ideSyncId: null,
          bundled: {
            mode: "bundled",
            available: bundledAvailable,
            format: "json",
            label: "桌面端随包免安装（推荐）",
            configPathHint: "~/.gemini/antigravity/mcp_config.json（或 Agent 面板右上角菜单 → Manage MCP Servers → View raw config）",
            snippet: '{"mcpServers":{"ai-video-workflow":{"command":"AVW.exe","args":["mcp-entry.mjs","--ide","codex"]}}}',
          },
          globalCli: {
            mode: "global-cli",
            available: globalCliAvailable,
            format: "json",
            label: "全局 CLI 命令",
            configPathHint: "~/.gemini/antigravity/mcp_config.json（或 Agent 面板右上角菜单 → Manage MCP Servers → View raw config）",
            snippet: '{"mcpServers":{"ai-video-workflow":{"command":"ai-video-workflow","args":["mcp-server","--ide","codex"]}}}',
          },
        },
        {
          client: "windsurf",
          label: "Windsurf",
          tier: "more",
          ideSyncId: null,
          bundled: {
            mode: "bundled",
            available: bundledAvailable,
            format: "json",
            label: "桌面端随包免安装（推荐）",
            configPathHint: "~/.codeium/windsurf/mcp_config.json（或 Cascade 面板 → 外部工具图标 → Configure）",
            snippet: '{"mcpServers":{"ai-video-workflow":{"command":"AVW.exe","args":["mcp-entry.mjs","--ide","codex"]}}}',
          },
          globalCli: {
            mode: "global-cli",
            available: globalCliAvailable,
            format: "json",
            label: "全局 CLI 命令",
            configPathHint: "~/.codeium/windsurf/mcp_config.json（或 Cascade 面板 → 外部工具图标 → Configure）",
            snippet: '{"mcpServers":{"ai-video-workflow":{"command":"ai-video-workflow","args":["mcp-server","--ide","codex"]}}}',
          },
        },
        {
          client: "cline",
          label: "Cline",
          tier: "more",
          ideSyncId: null,
          bundled: {
            mode: "bundled",
            available: bundledAvailable,
            format: "json",
            label: "桌面端随包免安装（推荐）",
            configPathHint: "Cline 面板 → MCP Servers → Configure MCP Servers（cline_mcp_settings.json）",
            snippet: '{"mcpServers":{"ai-video-workflow":{"command":"AVW.exe","args":["mcp-entry.mjs","--ide","codex"]}}}',
          },
          globalCli: {
            mode: "global-cli",
            available: globalCliAvailable,
            format: "json",
            label: "全局 CLI 命令",
            configPathHint: "Cline 面板 → MCP Servers → Configure MCP Servers（cline_mcp_settings.json）",
            snippet: '{"mcpServers":{"ai-video-workflow":{"command":"ai-video-workflow","args":["mcp-server","--ide","codex"]}}}',
          },
        },
        {
          client: "gemini-cli",
          label: "Gemini CLI",
          tier: "more",
          ideSyncId: null,
          bundled: {
            mode: "bundled",
            available: bundledAvailable,
            format: "json",
            label: "桌面端随包免安装（推荐）",
            configPathHint: ".gemini/settings.json（项目内）或 ~/.gemini/settings.json（全局）",
            snippet: '{"mcpServers":{"ai-video-workflow":{"command":"AVW.exe","args":["mcp-entry.mjs","--ide","codex"]}}}',
            cliCommand: "gemini mcp add -e ELECTRON_RUN_AS_NODE=1 ai-video-workflow AVW.exe -- mcp-entry.mjs",
          },
          globalCli: {
            mode: "global-cli",
            available: globalCliAvailable,
            format: "json",
            label: "全局 CLI 命令",
            configPathHint: ".gemini/settings.json（项目内）或 ~/.gemini/settings.json（全局）",
            snippet: '{"mcpServers":{"ai-video-workflow":{"command":"ai-video-workflow","args":["mcp-server","--ide","codex"]}}}',
            cliCommand: "gemini mcp add ai-video-workflow ai-video-workflow -- mcp-server",
          },
        },
        {
          client: "vscode-copilot",
          label: "VS Code (Copilot)",
          tier: "more",
          ideSyncId: null,
          bundled: {
            mode: "bundled",
            available: bundledAvailable,
            format: "json",
            label: "桌面端随包免安装（推荐）",
            configPathHint: ".vscode/mcp.json（工作区）或 VS Code 用户配置 mcp.json",
            snippet: '{"servers":{"ai-video-workflow":{"type":"stdio","command":"AVW.exe","args":["mcp-entry.mjs"]}}}',
          },
          globalCli: {
            mode: "global-cli",
            available: globalCliAvailable,
            format: "json",
            label: "全局 CLI 命令",
            configPathHint: ".vscode/mcp.json（工作区）或 VS Code 用户配置 mcp.json",
            snippet: '{"servers":{"ai-video-workflow":{"type":"stdio","command":"ai-video-workflow","args":["mcp-server"]}}}',
          },
        },
        {
          client: "opencode",
          label: "OpenCode",
          tier: "more",
          ideSyncId: null,
          bundled: {
            mode: "bundled",
            available: bundledAvailable,
            format: "json",
            label: "桌面端随包免安装（推荐）",
            configPathHint: "opencode.json（项目根目录）或 ~/.config/opencode/opencode.json（全局）",
            snippet: '{"$schema":"https://opencode.ai/config.json","mcp":{"servers":{"ai-video-workflow":{"type":"local","command":["AVW.exe","mcp-entry.mjs"],"environment":{"ELECTRON_RUN_AS_NODE":"1"},"disabled":false}}}}',
          },
          globalCli: {
            mode: "global-cli",
            available: globalCliAvailable,
            format: "json",
            label: "全局 CLI 命令",
            configPathHint: "opencode.json（项目根目录）或 ~/.config/opencode/opencode.json（全局）",
            snippet: '{"$schema":"https://opencode.ai/config.json","mcp":{"servers":{"ai-video-workflow":{"type":"local","command":["ai-video-workflow","mcp-server"],"disabled":false}}}}',
            cliCommand: "opencode mcp add ai-video-workflow -- ai-video-workflow mcp-server",
          },
        },
        {
          client: "cherry-studio",
          label: "Cherry Studio",
          tier: "more",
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

    // 校验 4 家编辑器状态、缺文件数与通用开放标准入口状态
    expect(screen.getByTestId("collab-ide-status-codex")).toHaveTextContent("已同步");
    expect(screen.getByTestId("collab-ide-status-cursor")).toHaveTextContent("未同步");
    expect(screen.getByTestId("collab-ide-missing-cursor")).toHaveTextContent("缺 2 项文件");
    expect(screen.getByTestId("collab-shared-entry-status")).toHaveTextContent(
      "通用开放标准入口（AGENTS.md、.agents/skills/ 与轻量宿主引导）：已就绪",
    );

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

    // MCP 5 枚常用客户端快捷按钮 + 更多客户端下拉框（6 家）与随包/全局模式切换 + 复制
    const clientBar = screen.getByTestId("collab-mcp-clients");
    expect(within(clientBar).getAllByRole("button")).toHaveLength(5);
    const moreSelect = screen.getByTestId("collab-more-clients") as HTMLSelectElement;
    expect(moreSelect).toHaveAttribute("aria-label", "更多客户端");
    expect(moreSelect.options).toHaveLength(7);
    expect(moreSelect.options[0]?.text).toBe("更多客户端 (6)");
    expect(moreSelect.value).toBe("");
    expect(moreSelect).not.toHaveClass("is-active");

    fireEvent.click(screen.getByTestId("collab-mcp-client-cursor"));
    expect(screen.getByTestId("collab-mcp-path-hint")).toHaveTextContent(".cursor/mcp.json");

    fireEvent.click(screen.getByTestId("collab-mcp-client-claude-code"));
    expect(screen.getByTestId("collab-mcp-path-hint")).toHaveTextContent(".mcp.json");
    expect(screen.getByTestId("collab-mcp-copy-cli")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("collab-mcp-client-trae"));
    expect(screen.getByTestId("collab-mcp-path-hint")).toHaveTextContent("Trae");

    fireEvent.click(screen.getByTestId("collab-mcp-client-antigravity"));
    expect(screen.getByTestId("collab-mcp-path-hint")).toHaveTextContent("antigravity/mcp_config.json");

    fireEvent.click(screen.getByTestId("collab-mcp-client-codex"));
    expect(screen.getByTestId("collab-mcp-path-hint")).toHaveTextContent("~/.codex/config.toml");
    fireEvent.click(screen.getByTestId("collab-mcp-copy-snippet"));
    await waitFor(() => expect(clipboardWriteSpy).toHaveBeenCalledWith('[mcp_servers.ai-video-workflow]\ncommand = "AVW.exe"'));

    fireEvent.click(screen.getByTestId("collab-mcp-copy-cli"));
    await waitFor(() =>
      expect(clipboardWriteSpy).toHaveBeenCalledWith("codex mcp add ai-video-workflow --env ELECTRON_RUN_AS_NODE=1 -- AVW.exe mcp-entry.mjs"),
    );

    // 通过「更多客户端」下拉切到 Windsurf / VS Code (Copilot) / OpenCode / Cherry Studio
    fireEvent.change(moreSelect, { target: { value: "windsurf" } });
    expect(moreSelect.value).toBe("windsurf");
    expect(moreSelect).toHaveClass("is-active");
    expect(screen.getByTestId("collab-mcp-client-codex")).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByTestId("collab-mcp-path-hint")).toHaveTextContent("windsurf/mcp_config.json");

    fireEvent.change(moreSelect, { target: { value: "vscode-copilot" } });
    expect(screen.getByTestId("collab-mcp-path-hint")).toHaveTextContent(".vscode/mcp.json");
    expect(screen.getByTestId("collab-mcp-snippet")).toHaveTextContent('"servers"');

    fireEvent.change(moreSelect, { target: { value: "opencode" } });
    expect(screen.getByTestId("collab-mcp-path-hint")).toHaveTextContent("opencode.json");
    expect(screen.getByTestId("collab-mcp-snippet")).toHaveTextContent('"type":"local"');
    expect(screen.queryByTestId("collab-mcp-copy-cli")).toBeNull();

    // 切到全局命令行（不可用态）展示温和提示，且 OpenCode global 模式展示复制终端命令按钮
    fireEvent.click(screen.getByTestId("collab-mcp-mode-global-cli"));
    expect(screen.getByTestId("collab-mcp-unavailable-hint")).toHaveTextContent("未检测到全局命令行");
    expect(screen.getByTestId("collab-mcp-copy-cli")).toBeInTheDocument();

    // 下拉切到 Cherry Studio 展示独立字段并支持一键复制逐项字段
    fireEvent.change(moreSelect, { target: { value: "cherry-studio" } });
    expect(moreSelect).toHaveClass("is-active");
    expect(screen.getByTestId("collab-mcp-cherry-fields")).toHaveTextContent("ai-video-workflow");
    fireEvent.click(screen.getByTestId("collab-mcp-copy-fields"));
    await waitFor(() =>
      expect(clipboardWriteSpy).toHaveBeenCalledWith(expect.stringContaining("命令：ai-video-workflow")),
    );

    // 点击快捷按钮时下拉值恢复空占位并取消激活高亮
    fireEvent.click(screen.getByTestId("collab-mcp-client-cursor"));
    expect(moreSelect.value).toBe("");
    expect(moreSelect).not.toHaveClass("is-active");
    expect(screen.getByTestId("collab-mcp-client-cursor")).toHaveAttribute("aria-pressed", "true");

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

  it("新增协作样式静态红线审计：零 >=2px 左侧彩条、零 backdrop-filter，且聚焦环、截断与按钮高度达标", () => {
    const cssPath = [
      path.resolve(process.cwd(), "src/ui/pages/collab-center-pane.css"),
      path.resolve(process.cwd(), "apps/desktop/src/ui/pages/collab-center-pane.css"),
    ].find((candidate) => existsSync(candidate));
    expect(cssPath).toBeDefined();
    const css = readFileSync(cssPath!, "utf8");
    expect(css).not.toMatch(/border-(?:left|inline-start)(?:-width)?:\s*[2-9]\d*px/iu);
    expect(css).not.toContain("backdrop-filter");
    expect(css).toContain(".collab-ide-card__check input:focus-visible");
    expect(css).toMatch(/\.external-handoff-btn\s*\{[^}]*min-height:\s*28px/u);
    expect(css).toMatch(/\.external-handoff-error\s*\{[^}]*max-width:\s*140px[^}]*text-overflow:\s*ellipsis/u);
  });
});

describe("方向 3 切片 3 · 冷审返修回归（P1/P2 全项）", () => {
  it("回归①：specs 改草稿 → 切 collab 改主 IDE 并同步（在途禁切页签/关弹窗+未保存草稿提醒）→ 切回 specs 保留草稿且保存不发 ide、不覆盖新主 IDE", async () => {
    let currentConfig = makeProjectConfig({ ide: "codex", aspectRatio: "16:9" });
    let collabStatus = makeCollabStatus({ primaryIde: "codex", syncedIdes: ["codex"] });
    const savedConfigPayloads: Array<Record<string, unknown>> = [];
    const syncDeferred = createDeferred<ApiRequestResult>();
    const configUpdatedEvents: unknown[] = [];
    const onConfigUpdated = (event: Event) => {
      configUpdatedEvents.push((event as CustomEvent).detail);
    };
    window.addEventListener("avw:project-config-updated", onConfigUpdated);

    const api = routingApiRequest([
      { method: "GET", path: "/api/project/config", respond: () => okBody(currentConfig) },
      {
        method: "PUT",
        path: "/api/project/config",
        respond: (_m, _p, body) => {
          const payload = body as Record<string, unknown>;
          savedConfigPayloads.push(payload);
          currentConfig = {
            ...currentConfig,
            aspectRatio: String(payload.aspectRatio ?? currentConfig.aspectRatio),
            ide: typeof payload.ide === "string" ? (payload.ide as Ide) : currentConfig.ide,
          };
          return okBody(currentConfig);
        },
      },
      { method: "GET", path: "/api/project/collab/status", respond: () => okBody(collabStatus) },
      {
        method: "POST",
        path: "/api/project/collab/sync-ides",
        respond: () => syncDeferred.promise,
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
            promptText: `交接正文::${target}::${collabStatus.ideSync.primaryIde}`,
            openAnnotationIds: [],
            lockedShotIds: [],
            baselineMissing: false,
          });
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });

    const onClose = vi.fn();
    try {
      render(<ProjectConfigModal onClose={onClose} />);
      expect(await screen.findByTestId("project-config-pane-specs")).toBeInTheDocument();

      // 在 specs 修改画面比例形成未保存草稿
      fireEvent.change(screen.getByTestId("project-config-aspect-ratio"), { target: { value: "9:16" } });
      expect((screen.getByTestId("project-config-aspect-ratio") as HTMLSelectElement).value).toBe("9:16");

      // 切到 collab，页脚左侧应展示温和的未保存草稿提醒
      fireEvent.click(screen.getByTestId("project-config-tab-collab"));
      expect(await screen.findByTestId("project-config-pane-collab")).toBeInTheDocument();
      expect(screen.getByTestId("project-config-collab-unsaved-hint")).toHaveTextContent("未保存修改");

      // 设 Cursor 为主用并点击同步（请求挂起在途）
      fireEvent.click(screen.getByTestId("collab-ide-primary-cursor"));
      const submitBtn = screen.getByTestId("collab-sync-submit");
      fireEvent.click(submitBtn);
      // 同步连点防重入（syncingRef）
      fireEvent.click(submitBtn);
      expect(api.calls("POST", "/api/project/collab/sync-ides")).toBe(1);

      // 同步在途禁用页签切换与所有关闭入口
      expect(screen.getByTestId("project-config-tab-specs")).toBeDisabled();
      expect(screen.getByTestId("project-config-close")).toBeDisabled();
      expect(screen.getByTestId("project-config-collab-close")).toBeDisabled();
      fireEvent.click(screen.getByTestId("project-config-tab-specs"));
      fireEvent.click(screen.getByTestId("project-config-collab-close"));
      fireEvent.mouseDown(screen.getByTestId("project-config-overlay"));
      fireEvent.keyDown(document, { key: "Escape" });
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.getByTestId("project-config-pane-collab")).toBeInTheDocument();

      // 放行同步响应（主 IDE 切换为 cursor）
      collabStatus = makeCollabStatus({ primaryIde: "cursor", syncedIdes: ["codex", "cursor"] });
      currentConfig = { ...currentConfig, ide: "cursor" };
      await act(async () => {
        syncDeferred.resolve(okBody(collabStatus));
        await Promise.resolve();
      });

      await waitFor(() => expect(screen.getByTestId("collab-sync-notice")).toHaveTextContent("已同步所选编辑器规则"));
      expect(configUpdatedEvents).toContainEqual({ ide: "cursor" });
      expect(screen.getByTestId("project-config-tab-specs")).toBeEnabled();
      expect(screen.getByTestId("project-config-collab-close")).toBeEnabled();

      // 切回 specs，原有未保存草稿仍保留；点击保存后 PUT 不含 ide、不覆盖新主 IDE cursor
      fireEvent.click(screen.getByTestId("project-config-tab-specs"));
      expect(await screen.findByTestId("project-config-pane-specs")).toBeInTheDocument();
      expect((screen.getByTestId("project-config-aspect-ratio") as HTMLSelectElement).value).toBe("9:16");

      fireEvent.click(screen.getByTestId("project-config-save"));
      expect(await screen.findByTestId("project-config-notice")).toHaveTextContent("已保存");
      expect(savedConfigPayloads).toHaveLength(1);
      expect(savedConfigPayloads[0]).toMatchObject({ aspectRatio: "9:16" });
      expect(savedConfigPayloads[0]).not.toHaveProperty("ide");
      expect(currentConfig.ide).toBe("cursor");

      // 保存后草稿已干净，再切回 collab 不再显示未保存草稿提醒
      fireEvent.click(screen.getByTestId("project-config-tab-collab"));
      expect(await screen.findByTestId("project-config-pane-collab")).toBeInTheDocument();
      expect(screen.queryByTestId("project-config-collab-unsaved-hint")).toBeNull();
    } finally {
      window.removeEventListener("avw:project-config-updated", onConfigUpdated);
    }
  });

  it("回归①附：CollabCenterPane 同步写盘在途被卸载时，成功后仍触发 onPrimaryIdeUpdated 与事件广播", async () => {
    const collabStatus = makeCollabStatus({ primaryIde: "codex", syncedIdes: ["codex"] });
    const syncDeferred = createDeferred<ApiRequestResult>();
    const onPrimaryIdeUpdated = vi.fn();
    const events: unknown[] = [];
    const onConfigUpdated = (event: Event) => {
      events.push((event as CustomEvent).detail);
    };
    window.addEventListener("avw:project-config-updated", onConfigUpdated);

    const api = routingApiRequest([
      { method: "GET", path: "/api/project/collab/status", respond: () => okBody(collabStatus) },
      { method: "POST", path: "/api/project/collab/sync-ides", respond: () => syncDeferred.promise },
      {
        method: "GET",
        path: /^\/api\/project\/collab\/handoff/u,
        respond: () =>
          okBody({
            target: "onboarding",
            title: "开局",
            summary: "摘要",
            promptText: "开局交接正文",
            openAnnotationIds: [],
            lockedShotIds: [],
            baselineMissing: false,
          }),
      },
    ]);
    installDesktopStub({ apiRequest: api });

    try {
      const { unmount } = render(
        <CollabCenterPane isReadOnly={false} onPrimaryIdeUpdated={onPrimaryIdeUpdated} />,
      );
      expect(await screen.findByTestId("project-config-pane-collab")).toBeInTheDocument();
      fireEvent.click(screen.getByTestId("collab-ide-primary-cursor"));
      fireEvent.click(screen.getByTestId("collab-sync-submit"));
      expect(api.calls("POST", "/api/project/collab/sync-ides")).toBe(1);

      // 模拟外部强制卸载后写盘响应才返回
      unmount();
      const updated = makeCollabStatus({ primaryIde: "cursor", syncedIdes: ["codex", "cursor"] });
      await act(async () => {
        syncDeferred.resolve(okBody(updated));
        await Promise.resolve();
      });

      expect(onPrimaryIdeUpdated).toHaveBeenCalledWith("cursor");
      expect(events).toContainEqual({ ide: "cursor" });
    } finally {
      window.removeEventListener("avw:project-config-updated", onConfigUpdated);
    }
  });

  it("回归②：快速切换交接场景丢弃旧请求，切换 MCP 模式/客户端与交接场景均清理已复制态", async () => {
    const collabStatus = makeCollabStatus({ primaryIde: "codex", syncedIdes: ["codex"] });
    const step1Deferred = createDeferred<ApiRequestResult>();
    const step5Deferred = createDeferred<ApiRequestResult>();

    const api = routingApiRequest([
      { method: "GET", path: "/api/project/collab/status", respond: () => okBody(collabStatus) },
      {
        method: "GET",
        path: /^\/api\/project\/collab\/handoff/u,
        respond: (_m, reqPath) => {
          const url = new URL(reqPath, "http://127.0.0.1");
          const target = (url.searchParams.get("target") ?? "onboarding") as CollabHandoffTarget;
          if (target === "step1") return step1Deferred.promise;
          if (target === "step5") return step5Deferred.promise;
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

    render(<CollabCenterPane isReadOnly={false} />);
    await waitFor(() => expect(screen.getByTestId("collab-handoff-preview")).toHaveTextContent("交接正文::onboarding"));

    // 先在 MCP 区复制配置，切换启动模式与客户端应立即清理「已复制配置」态
    fireEvent.click(screen.getByTestId("collab-mcp-copy-snippet"));
    await waitFor(() => expect(screen.getByTestId("collab-mcp-copy-snippet")).toHaveTextContent("已复制配置"));
    fireEvent.click(screen.getByTestId("collab-mcp-mode-global-cli"));
    expect(screen.getByTestId("collab-mcp-copy-snippet")).toHaveTextContent("一键复制配置");

    fireEvent.click(screen.getByTestId("collab-mcp-copy-snippet"));
    await waitFor(() => expect(screen.getByTestId("collab-mcp-copy-snippet")).toHaveTextContent("已复制配置"));
    fireEvent.click(screen.getByTestId("collab-mcp-client-cursor"));
    expect(screen.getByTestId("collab-mcp-copy-snippet")).toHaveTextContent("一键复制配置");

    // 在交接区复制后，快速依次切换 step1（慢）→ step5（快）
    fireEvent.click(screen.getByTestId("collab-handoff-copy"));
    await waitFor(() => expect(screen.getByTestId("collab-handoff-copy")).toHaveTextContent("已复制指令"));

    const selectEl = screen.getByTestId("collab-handoff-select") as HTMLSelectElement;
    fireEvent.change(selectEl, { target: { value: "step1" } });
    // 切换交接场景立即清除已复制态
    expect(screen.getByTestId("collab-handoff-copy")).toHaveTextContent("复制交接指令");

    fireEvent.change(selectEl, { target: { value: "step5" } });

    // 先返回较新的 step5
    await act(async () => {
      step5Deferred.resolve(
        okBody({
          target: "step5",
          title: "第 5 步",
          summary: "视频提示词",
          promptText: "最新交接正文::step5",
          openAnnotationIds: [],
          lockedShotIds: [],
          baselineMissing: false,
        }),
      );
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByTestId("collab-handoff-preview")).toHaveTextContent("最新交接正文::step5"));

    // 后返回滞后的 step1：必须被丢弃，不得覆盖 step5
    await act(async () => {
      step1Deferred.resolve(
        okBody({
          target: "step1",
          title: "第 1 步",
          summary: "过时响应",
          promptText: "滞后旧交接正文::step1",
          openAnnotationIds: [],
          lockedShotIds: [],
          baselineMissing: false,
        }),
      );
      await Promise.resolve();
    });
    expect(screen.getByTestId("collab-handoff-preview")).toHaveTextContent("最新交接正文::step5");
    expect(screen.getByTestId("collab-handoff-preview")).not.toHaveTextContent("滞后旧交接正文::step1");
  });

  it("回归③：已有状态后刷新失败就近报错、刷新中禁用同步控件、区 3 复制失败不串到区 2、取消勾选主用 IDE 一致性与共享入口警告态", async () => {
    const initialStatus = makeCollabStatus({
      primaryIde: "codex",
      syncedIdes: ["codex"],
      sharedWorkspaceReady: false,
    });
    let statusCalls = 0;
    const refreshDeferred = createDeferred<ApiRequestResult>();

    const api = routingApiRequest([
      {
        method: "GET",
        path: "/api/project/collab/status",
        respond: () => {
          statusCalls += 1;
          if (statusCalls === 1) return okBody(initialStatus);
          return refreshDeferred.promise;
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

    render(<CollabCenterPane isReadOnly={false} />);
    await waitFor(() => expect(screen.getByTestId("collab-handoff-preview")).toHaveTextContent("交接正文::onboarding"));

    // P2-3：共享入口未就绪时展示 AlertTriangle 警告图标与警告样式
    const sharedNote = screen.getByTestId("collab-shared-entry-status");
    expect(sharedNote).toHaveTextContent(
      "通用开放标准入口（AGENTS.md、.agents/skills/ 与轻量宿主引导）：待同步",
    );
    expect(sharedNote).toHaveClass("collab-shared-note--warn");
    expect(screen.getByTestId("collab-shared-entry-icon-warn")).toBeInTheDocument();

    // P1-1 + P1-4：已有状态后点「刷新」在途禁用全部同步控件，失败时在区 1 就近渲染 role="alert"
    fireEvent.click(screen.getByTestId("collab-refresh-status"));
    expect(screen.getByTestId("collab-ide-check-codex")).toBeDisabled();
    expect(screen.getByTestId("collab-ide-primary-cursor")).toBeDisabled();
    expect(screen.getByTestId("collab-sync-submit")).toBeDisabled();

    await act(async () => {
      refreshDeferred.resolve(errorBody("collab-status-failed", "刷新协作状态超时"));
      await Promise.resolve();
    });
    const refreshAlert = await screen.findByTestId("collab-refresh-error");
    expect(refreshAlert).toHaveAttribute("role", "alert");
    expect(refreshAlert).toHaveTextContent("刷新协作状态超时");
    expect(screen.getByTestId("collab-section-ide")).toContainElement(refreshAlert);
    expect(screen.getByTestId("collab-sync-submit")).toBeEnabled();

    // P1-3：取消勾选主用 IDE 一致性
    // (a) 设 Cursor 为主用（已勾 codex + cursor），再取消勾选 Cursor → 主用回退为仍勾选的服务器主用 codex
    fireEvent.click(screen.getByTestId("collab-ide-primary-cursor"));
    expect(screen.getByTestId("collab-ide-primary-cursor")).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByTestId("collab-ide-check-cursor"));
    expect(screen.getByTestId("collab-ide-check-cursor")).not.toBeChecked();
    expect(screen.getByTestId("collab-ide-primary-cursor")).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByTestId("collab-ide-primary-codex")).toHaveAttribute("aria-pressed", "true");

    // (b) 勾选 Cursor 与 Trae，再取消勾选当前主用 codex → 主用切至剩余首个已勾选项 cursor
    fireEvent.click(screen.getByTestId("collab-ide-check-cursor"));
    fireEvent.click(screen.getByTestId("collab-ide-check-trae"));
    fireEvent.click(screen.getByTestId("collab-ide-check-codex"));
    expect(screen.getByTestId("collab-ide-check-codex")).not.toBeChecked();
    expect(screen.getByTestId("collab-ide-primary-cursor")).toHaveAttribute("aria-pressed", "true");

    // (c) 取消勾选全部剩余项 → 主用回退为服务器主用 codex 且同步主按钮禁用
    fireEvent.click(screen.getByTestId("collab-ide-check-cursor"));
    fireEvent.click(screen.getByTestId("collab-ide-check-trae"));
    expect(screen.getByTestId("collab-ide-primary-codex")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("collab-sync-submit")).toBeDisabled();

    // P1-4 + P2-2：模拟剪贴板写入失败，区 3 复制失败只渲染在区 3，绝不串到区 2
    clipboardWriteSpy.mockRejectedValue(new Error("clipboard denied"));
    fireEvent.click(screen.getByTestId("collab-handoff-copy"));
    const handoffCopyErr = await screen.findByTestId("collab-handoff-copy-error");
    expect(handoffCopyErr).toHaveAttribute("role", "alert");
    expect(handoffCopyErr).toHaveTextContent("无法写入剪贴板");
    expect(screen.getByTestId("collab-section-handoff")).toContainElement(handoffCopyErr);
    expect(screen.queryByTestId("collab-copy-error")).toBeNull();

    // 切换交接场景清理区 3 复制报错
    fireEvent.change(screen.getByTestId("collab-handoff-select"), { target: { value: "step2" } });
    expect(screen.queryByTestId("collab-handoff-copy-error")).toBeNull();

    // 区 2 复制失败只渲染在区 2，切客户端后清理
    fireEvent.click(screen.getByTestId("collab-mcp-copy-snippet"));
    const mcpCopyErr = await screen.findByTestId("collab-copy-error");
    expect(mcpCopyErr).toHaveAttribute("role", "alert");
    expect(screen.getByTestId("collab-section-mcp")).toContainElement(mcpCopyErr);
    expect(screen.queryByTestId("collab-handoff-copy-error")).toBeNull();

    fireEvent.click(screen.getByTestId("collab-mcp-client-trae"));
    expect(screen.queryByTestId("collab-copy-error")).toBeNull();

    // P2-7：先成功复制进入「已复制配置」态，随后再点复制失败时必须清理旧「已复制配置」状态与定时器
    clipboardWriteSpy.mockResolvedValueOnce(undefined);
    fireEvent.click(screen.getByTestId("collab-mcp-copy-snippet"));
    await waitFor(() => expect(screen.getByTestId("collab-mcp-copy-snippet")).toHaveTextContent("已复制配置"));

    clipboardWriteSpy.mockRejectedValueOnce(new Error("clipboard denied again"));
    fireEvent.click(screen.getByTestId("collab-mcp-copy-snippet"));
    await waitFor(() => expect(screen.getByTestId("collab-copy-error")).toHaveTextContent("无法写入剪贴板"));
    expect(screen.getByTestId("collab-mcp-copy-snippet")).toHaveTextContent("一键复制配置");
  });

  it("回归④：ExternalHandoffButton 切换 shotId/relPath 取消旧请求并复位复制态，以及历史 URL #/app-settings?tab=extrefs 平滑回落 general 页签", async () => {
    const shot1Deferred = createDeferred<ApiRequestResult>();
    const requestedUrls: string[] = [];
    const api = routingApiRequest([
      {
        method: "GET",
        path: /^\/api\/project\/collab\/handoff/u,
        respond: (_m, reqPath) => {
          requestedUrls.push(reqPath);
          const url = new URL(reqPath, "http://127.0.0.1");
          const shotId = url.searchParams.get("shotId");
          if (shotId === "shot-001") return shot1Deferred.promise;
          if (shotId === "shot-err") {
            return errorBody(
              "collab-handoff-failed",
              "这是一段用于验证单行顶栏截断与悬浮完整提示的超长外部交接报错文本",
            );
          }
          return okBody({
            target: "step3",
            title: "第 3 步",
            summary: "分镜交接",
            promptText: `交接指令::${shotId ?? "none"}`,
            openAnnotationIds: [],
            lockedShotIds: [],
            baselineMissing: false,
          });
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });

    const { rerender } = render(
      <ExternalHandoffButton
        target="step3"
        shotId="shot-001"
        relPath="03_分镜与镜头/00_镜头总表.md"
        testId="ctx-handoff-btn"
      />,
    );

    const btn = screen.getByTestId("ctx-handoff-btn");
    // 同帧连点两次：busyRef 同步防重入，只发出 1 次请求
    fireEvent.click(btn);
    fireEvent.click(btn);
    expect(requestedUrls).toHaveLength(1);
    expect(btn).toBeDisabled();
    expect(btn).toHaveTextContent("生成中…");

    // 响应未回时切换 shotId：立刻取消旧请求并复位按钮为可用态
    rerender(
      <ExternalHandoffButton
        target="step3"
        shotId="shot-002"
        relPath="03_分镜与镜头/00_镜头总表.md"
        testId="ctx-handoff-btn"
      />,
    );
    expect(btn).toBeEnabled();
    expect(btn).toHaveTextContent("交接 AI");
    expect(btn).toHaveAttribute("data-copied", "false");

    // 滞后的 shot-001 返回后必须被忽略，不得写入剪贴板或显示「已复制」
    await act(async () => {
      shot1Deferred.resolve(
        okBody({
          target: "step3",
          title: "旧镜头",
          summary: "旧镜头",
          promptText: "过时的 shot-001 指令",
          openAnnotationIds: [],
          lockedShotIds: [],
          baselineMissing: false,
        }),
      );
      await Promise.resolve();
    });
    expect(clipboardWriteSpy).not.toHaveBeenCalled();
    expect(btn).toHaveAttribute("data-copied", "false");

    // 点击当前 shot-002 复制成功，随后切换 relPath 应立即复位复制态
    fireEvent.click(btn);
    await waitFor(() => expect(btn).toHaveAttribute("data-copied", "true"));
    expect(clipboardWriteSpy).toHaveBeenCalledWith("交接指令::shot-002");

    rerender(
      <ExternalHandoffButton
        target="step3"
        shotId="shot-002"
        relPath="03_分镜与镜头/01_分镜总表.md"
        testId="ctx-handoff-btn"
      />,
    );
    expect(btn).toHaveAttribute("data-copied", "false");
    expect(btn).toHaveTextContent("交接 AI");

    // 长报错元素必须附带完整 title 属性，避免截断后丢失错误信息
    rerender(<ExternalHandoffButton target="step3" shotId="shot-err" testId="ctx-handoff-btn" />);
    fireEvent.click(btn);
    const errSpan = await screen.findByTestId("ctx-handoff-btn-error");
    expect(errSpan).toHaveAttribute(
      "title",
      "这是一段用于验证单行顶栏截断与悬浮完整提示的超长外部交接报错文本",
    );

    // 历史 URL #/app-settings?tab=extrefs 平滑回落 general 页签（不报错、不渲染已退役 extrefs 页签）
    cleanup();
    resetUiState();
    window.location.hash = "#/app-settings?tab=extrefs";
    expect(resolveRoute()).toEqual({ name: "app-settings", params: {} });

    installDesktopStub({
      apiRequest: routingApiRequest(
        [
          {
            method: "GET",
            path: "/api/settings",
            respond: () =>
              okBody({
                writeMode: {
                  value: "approval",
                  source: "default",
                  envVar: "AVW_DESKTOP_WRITE_MODE",
                  envValue: null,
                  note: "默认审批档",
                },
                themeMode: "dark",
                externalFfmpegPath: null,
                defaultWorkspaceDir: null,
                savedAt: null,
                storage: { persistent: true },
                notes: [],
              }),
          },
        ],
        () => okBody({ tasks: [] }),
      ),
    });
    render(<App />);
    expect(await screen.findByTestId("settings-page")).toBeInTheDocument();
    await screen.findByTestId("settings-write-mode");
    expect(screen.getByTestId("settings-tab-general")).toHaveAttribute("data-active", "true");
    expect(screen.queryByTestId("settings-tab-extrefs")).toBeNull();
  });
});
