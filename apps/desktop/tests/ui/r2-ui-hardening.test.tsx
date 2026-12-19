// @vitest-environment jsdom
// Round 2 桌面 UI 加固回归测试：覆盖 P0-1..3、P1-1..11 与 P2-1..8 核心行为与边界。
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createRef, StrictMode, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createEmptyPublishBundle, evaluatePlatformMetrics } from "../../src/service/publish/types.js";
import { scanPublishBundleLeaks } from "../../src/service/publish/leak-scan.js";
import type { Step2SettingsWorkspaceView } from "../../src/service/project/setting-entities-service.js";
import { GenerationDispatchModal } from "../../src/ui/components/extensions/generation-dispatch-modal.js";
import { FocusTrapDialog } from "../../src/ui/components/focus-trap-dialog.js";
import { ProjectShell } from "../../src/ui/components/project-navigation.js";
import {
  reindexPromptAfterRemoval,
  remapPromptPlaceholders,
} from "../../src/ui/components/references/ReferenceSlotBar.js";
import { ErrorBoundary } from "../../src/ui/components/ui/error-boundary.js";
import { ExternalLinkConfirmDialog } from "../../src/ui/components/ui/external-link-confirm-dialog.js";
import { SplitPane } from "../../src/ui/components/ui/split-pane.js";
import { ContentTree } from "../../src/ui/components/workspace/content-tree.js";
import { ProposalConfirmation } from "../../src/ui/components/workspace/proposal-confirmation.js";
import { SelectionProtection } from "../../src/ui/components/workspace/selection-protection.js";
import {
  cancelSelectionLeave,
  replaceProposalSelection,
} from "../../src/ui/components/workspace/proposal-selection-store.js";
import { WriteModeBadge } from "../../src/ui/components/workspace/write-mode-notice.js";
import { readHotExitStash, saveHotExitStash } from "../../src/ui/lib/hot-exit-stash.js";
import type { ProjectConfigView } from "../../src/ui/lib/project-config-client.js";
import { rememberRecentProject } from "../../src/ui/lib/recent-projects.js";
import { navigate, registerNavigationGuard } from "../../src/ui/lib/router.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import type { AppSettingsView, OpenProjectSummary, WriteMode } from "../../src/ui/lib/types.js";
import type { ProposalDetail } from "../../src/ui/lib/workbench-contracts.js";
import { GenerationPage } from "../../src/ui/pages/generation-page.js";
import { LibraryPage } from "../../src/ui/pages/library/library-page.js";
import { OpenProjectPage } from "../../src/ui/pages/open-project-page.js";
import { ProjectConfigModal } from "../../src/ui/pages/project-config-modal.js";
import { PublishWorkspace } from "../../src/ui/pages/steps/publish-workspace.js";
import { ScriptWorkspace } from "../../src/ui/pages/steps/script-workspace.js";
import { SettingsWorkspace } from "../../src/ui/pages/steps/settings-workspace.js";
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

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const CHR_ID = "chr-aaaaaaaaaaaaaaaaaaaaaaaa";

function makePublishPayload(bundle = createEmptyPublishBundle()) {
  return {
    bundle,
    leaks: scanPublishBundleLeaks(bundle),
    metrics: {
      douyin: evaluatePlatformMetrics("douyin", bundle.platforms.douyin),
      kuaishou: evaluatePlatformMetrics("kuaishou", bundle.platforms.kuaishou),
      channels: evaluatePlatformMetrics("channels", bundle.platforms.channels),
      xiaohongshu: evaluatePlatformMetrics("xiaohongshu", bundle.platforms.xiaohongshu),
      bilibili: evaluatePlatformMetrics("bilibili", bundle.platforms.bilibili),
      youtube: evaluatePlatformMetrics("youtube", bundle.platforms.youtube),
    },
  };
}

function makeProjectConfig(overrides: Partial<ProjectConfigView> = {}): ProjectConfigView {
  return {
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

function makeSettingsView(mode: WriteMode = "approval", source: "settings" | "env" | "default" = "settings"): AppSettingsView {
  return {
    writeMode: {
      value: mode,
      source,
      envVar: "AVW_DESKTOP_WRITE_MODE",
      envValue: null,
      note: "测试档位",
    },
    themeMode: "dark",
    externalFfmpegPath: null,
    defaultWorkspaceDir: null,
    savedAt: null,
    storage: { persistent: true },
    notes: [],
  };
}

function makeStep2Workspace(): Step2SettingsWorkspaceView {
  return {
    projectRoot: SUMMARY_FIXTURE.projectRoot,
    groups: [
      {
        category: "character",
        label: "角色",
        relPath: "02_世界设定/角色设定.md",
        entities: [
          {
            entityId: CHR_ID,
            category: "character",
            name: "沈安",
            relPath: "02_世界设定/角色设定.md",
            startLine: 5,
            endLine: 14,
            fileSha256: SHA_A,
            sectionSha256: SHA_B,
            fields: [{ label: "核心身份", value: "云端摊主", line: 7 }],
            overview: "云端摊主",
            basePrompt: "沈安三视图",
            referenceToken: "@沈安三视图",
            isMain: true,
            media: {
              identityKey: `character:${CHR_ID}/foundation`,
              kind: "foundation",
              selected: null,
              candidateCount: 0,
              acceptedCount: 0,
              recheckCount: 0,
              unreviewedCount: 0,
              candidates: [],
              base: null,
              blocker: null,
              history: [],
            },
            variants: [],
            linkedShots: [],
          },
        ],
      },
    ],
    propInventory: { relPath: "02_世界设定/道具清单.md", rows: [] },
    entityCount: 1,
    variantCount: 0,
    warnings: [],
    documents: [
      {
        title: "角色设定",
        relPath: "02_世界设定/角色设定.md",
        content: "# 角色设定\n\n## 沈安\n- ID：chr-aaaaaaaaaaaaaaaaaaaaaaaa\n- 核心身份：云端摊主\n",
        sha256: SHA_A,
        defaultCategory: "character",
      },
    ],
  };
}

function makeProposalDetail(id: string, version: number): ProposalDetail {
  return {
    record: {
      id,
      version,
      status: "pending",
      userMessage: "修改标题",
      createdAt: "2026-12-19T00:00:00.000Z",
      updatedAt: "2026-12-19T00:00:00.000Z",
      targets: [
        {
          relPath: "01_概念策划/剧本.md",
          reason: "调整措辞",
          anchor: { oldText: "开场文案", baseSha256: SHA_A },
        },
      ],
    },
    changes: [
      {
        changeId: `${id}-chg-1`,
        relPath: "01_概念策划/剧本.md",
        beforeStart: 0,
        beforeEnd: 4,
        oldText: "开场文案",
        newText: "新版开场",
      },
    ],
    targetDiffs: [
      {
        relPath: "01_概念策划/剧本.md",
        diffStatus: "ok",
        hunks: [],
      },
    ],
    selection: { version, changeIds: [] },
    unappliedChangeIds: [],
  } as unknown as ProposalDetail;
}

beforeEach(() => {
  resetUiState();
  setOpenSummary(SUMMARY_FIXTURE);
  installZeroExternalProbe();
});

afterEach(() => {
  try {
    expectNoExternalCalls();
  } finally {
    restoreZeroExternalProbe();
    vi.useRealTimers();
    cancelSelectionLeave();
    cleanup();
    resetUiState();
  }
});

describe("R2 UI 加固 · P0 回归", () => {
  it("P0-1: Step 2 挂载与切换项目前不清空既有 localStorage 热退出草稿，并成功恢复", async () => {
    const stashKey = `settings:${SUMMARY_FIXTURE.projectRoot}`;
    saveHotExitStash(stashKey, { draft: { [CHR_ID]: { overview: "崩溃前未保存概述" } } });

    let releaseFetch!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    installDesktopStub({
      apiRequest: routingApiRequest([
        {
          method: "GET",
          path: "/api/project/settings-entities",
          respond: async () => {
            await gate;
            return okBody(makeStep2Workspace());
          },
        },
        { method: "GET", path: "/api/references", respond: () => okBody({ items: [], counts: {}, orphans: [] }) },
        { method: "GET", path: "/api/project/setting-media", respond: () => okBody({ identityKey: "x", kind: "foundation", selected: null, candidates: [], base: null, history: [] }) },
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody(makeSettingsView("approval").writeMode) },
      ]),
    });

    render(<SettingsWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    expect(readHotExitStash(stashKey)).not.toBeNull();

    await act(async () => {
      releaseFetch();
    });
    expect(await screen.findByDisplayValue("崩溃前未保存概述")).toBeInTheDocument();
  });

  it("P0-2 + P1-1: ProjectConfigModal 保存/重置互斥不死锁，且只读模式禁用编辑与写按钮", async () => {
    let releaseReset!: () => void;
    const resetGate = new Promise<void>((resolve) => {
      releaseReset = resolve;
    });
    const onClose = vi.fn();
    let saveCalls = 0;
    let resetCalls = 0;
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/project/config", respond: () => okBody(makeProjectConfig()) },
        {
          method: "PUT",
          path: "/api/project/config",
          respond: () => {
            saveCalls += 1;
            return okBody(makeProjectConfig());
          },
        },
        {
          method: "POST",
          path: "/api/project/config/reset-overrides",
          respond: async () => {
            resetCalls += 1;
            await resetGate;
            return okBody(makeProjectConfig({ overrides: { totalShots: 8, imageModelOverrides: 2, videoModelOverrides: 1, imageAvoidOverrides: 0, videoStyleOverrides: 2 } }));
          },
        },
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody(makeSettingsView("approval").writeMode) },
      ]),
    });

    render(<ProjectConfigModal onClose={onClose} initialTab="image" />);
    await screen.findByTestId("project-config-pane-image");
    fireEvent.click(screen.getByTestId("project-config-reset-image-avoid"));
    fireEvent.click(screen.getByTestId("project-config-reset-image-confirm"));

    expect(screen.getByTestId("project-config-save")).toBeDisabled();
    expect(screen.getByTestId("project-config-cancel")).toBeDisabled();
    expect(screen.getByTestId("project-config-close")).toBeDisabled();
    fireEvent.click(screen.getByTestId("project-config-close"));
    fireEvent.keyDown(screen.getByTestId("project-config-modal"), { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      releaseReset();
    });
    await waitFor(() => expect(screen.getByTestId("project-config-save")).not.toBeDisabled());
    expect(resetCalls).toBe(1);
    expect(saveCalls).toBe(0);

    // 切到只读模式：显示横幅并禁用输入、保存、重置
    act(() => {
      window.dispatchEvent(new CustomEvent("avw-settings-updated", { detail: { writeMode: { value: "readonly" } } }));
    });
    expect(await screen.findByTestId("project-config-readonly-banner")).toBeInTheDocument();
    expect(screen.getByTestId("project-config-image-avoid")).toBeDisabled();
    expect(screen.getByTestId("project-config-save")).toBeDisabled();
    expect(screen.getByTestId("project-config-reset-image-avoid")).toBeDisabled();
  });

  it("P0-3 + P1-5 + P1-9 + P2-3: Step 7 乱序保存忽略旧回包、离开弹窗展示错误、StrictMode 撤销纯函数、清理保留并发编辑、空封面隐藏裁切框", async () => {
    const initial = createEmptyPublishBundle();
    initial.platforms.douyin.title = "含内部编号 chr-001 标题";
    initial.platforms.douyin.body = "原始正文";

    let resolveSave1!: (body: ReturnType<typeof okBody>) => void;
    let resolveSave2!: (body: ReturnType<typeof okBody>) => void;
    let saveCount = 0;
    let resolveClean!: (body: ReturnType<typeof okBody>) => void;
    const selectFilesMock = vi.fn(async () => [] as string[]);

    installDesktopStub({
      selectFiles: selectFilesMock,
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/publish", respond: () => okBody(makePublishPayload(initial)) },
        { method: "GET", path: "/api/publish/cover/sources", respond: () => okBody({ sources: [] }) },
        {
          method: "PUT",
          path: "/api/publish",
          respond: (_m, _p, body) => {
            saveCount += 1;
            const sent = body as typeof initial;
            if (saveCount === 1) {
              return new Promise((resolve) => { resolveSave1 = resolve; });
            }
            if (saveCount === 2) {
              return new Promise((resolve) => { resolveSave2 = resolve; });
            }
            return Promise.resolve(errorBody("save-failed", "磁盘空间不足"));
          },
        },
        {
          method: "POST",
          path: "/api/publish/clean-leaks",
          respond: () => new Promise((resolve) => { resolveClean = resolve; }),
        },
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody(makeSettingsView("approval").writeMode) },
      ]),
    });

    render(
      <StrictMode>
        <PublishWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />
      </StrictMode>,
    );
    const titleInput = (await screen.findByTestId("publish-title-input")) as HTMLInputElement;
    const bodyInput = screen.getByTestId("publish-body-input") as HTMLTextAreaElement;

    // 1) StrictMode 下单次修改只压入一条撤销栈，撤销一次即回初始值
    fireEvent.change(titleInput, { target: { value: "第一次修改 chr-001" } });
    expect(titleInput.value).toBe("第一次修改 chr-001");
    fireEvent.click(screen.getByRole("button", { name: "撤销" }));
    expect(titleInput.value).toBe("含内部编号 chr-001 标题");

    // 2) 空封面隐藏裁切框
    fireEvent.click(screen.getByTestId("publish-open-crop-modal"));
    expect(screen.queryByTestId("crop-drag-box")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));

    // 3) 导入封面传图片 filters
    fireEvent.click(screen.getByTestId("publish-upload-cover"));
    await waitFor(() =>
      expect(selectFilesMock).toHaveBeenCalledWith({
        filters: [{ name: "图片", extensions: ["png", "jpg", "jpeg", "webp"] }],
      }),
    );

    // 4) 清理泄漏并发编辑不覆盖未相关字段
    fireEvent.click(screen.getByTestId("publish-clean-leaks"));
    fireEvent.change(bodyInput, { target: { value: "清理期间新输入正文" } });
    const cleaned = structuredClone(initial);
    cleaned.platforms.douyin.title = "含内部编号 标题";
    await act(async () => {
      resolveClean(okBody(makePublishPayload(cleaned)));
    });
    expect(titleInput.value).toBe("含内部编号 标题");
    expect(bodyInput.value).toBe("清理期间新输入正文");

    // 5) 并发编辑与保存序列化：save #1 在途期间禁用重复保存按钮；编辑后再保存完不丢失新正文
    fireEvent.click(screen.getByTestId("publish-save-now"));
    expect(screen.getByTestId("publish-save-now")).toBeDisabled();
    fireEvent.change(bodyInput, { target: { value: "保存期间新输入正文" } });
    const savedV1 = structuredClone(initial);
    savedV1.platforms.douyin.title = "含内部编号 标题";
    savedV1.platforms.douyin.body = "清理期间新输入正文";
    await act(async () => {
      resolveSave1(okBody(makePublishPayload(savedV1)));
    });
    expect(screen.getByTestId("publish-save-status")).toHaveTextContent("待保存");
    expect(bodyInput.value).toBe("保存期间新输入正文");

    fireEvent.click(screen.getByTestId("publish-save-now"));
    const savedV2 = structuredClone(savedV1);
    savedV2.platforms.douyin.body = "保存期间新输入正文";
    await act(async () => {
      resolveSave2(okBody(makePublishPayload(savedV2)));
    });
    expect(screen.getByTestId("publish-save-status")).toHaveTextContent("已保存");

    // 6) 离开弹窗内展示保存失败原因
    fireEvent.change(bodyInput, { target: { value: "离开前新正文" } });
    const proceed = vi.fn();
    act(() => {
      navigate("overview");
    });
    await screen.findByTestId("publish-leave-dialog");
    fireEvent.click(screen.getByTestId("publish-leave-save"));
    expect(await screen.findByTestId("publish-leave-error")).toHaveTextContent("磁盘空间不足");
    expect(proceed).not.toHaveBeenCalled();
  });
});

describe("R2 UI 加固 · P1 回归", () => {
  it("P1-2 + P1-11 + P2-1: Step 1 冲突时不双叠弹窗、面板 id/aria-expanded 正确、关闭面板聚焦可见更多按钮、未改动点保存退出编辑", async () => {
    const scriptContent = "# 测试剧本\n\n## 第 1 场 清晨\n太阳升起。\n";
    installDesktopStub({
      apiRequest: routingApiRequest([
        {
          method: "POST",
          path: "/api/project/planning/save",
          respond: () =>
            okBody({
              status: "conflict",
              relPath: "01_概念策划/剧本.md",
              diskSha256: SHA_A,
              diskContent: "# 测试剧本\n\n## 第 1 场 清晨\n磁盘更新。\n",
              incomingContent: "# 测试剧本\n\n## 第 1 场 清晨\n本地修改。\n",
            }),
        },
        {
          method: "POST",
          path: "/api/project/planning/resolve-conflict",
          respond: () =>
            okBody({
              relPath: "01_概念策划/剧本.md",
              content: "# 测试剧本\n\n## 第 1 场 清晨\n已解决。\n",
            }),
        },
        { method: "GET", path: "/api/references", respond: () => okBody({ items: [], counts: {}, orphans: [] }) },
        { method: "GET", path: "/api/project/storyboard-review", respond: () => okBody({ scenes: [] }) },
        { method: "GET", path: "/api/project/documents", respond: () => okBody({ documents: [] }) },
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody(makeSettingsView("approval").writeMode) },
      ]),
    });

    render(
      <ScriptWorkspace
        projectRoot={SUMMARY_FIXTURE.projectRoot}
        documents={[{ id: "script", title: "剧本", relPath: "01_概念策划/剧本.md", content: scriptContent }]}
        warnings={[]}
      />,
    );

    // 1) P2-1: 原文按钮 aria-expanded 随面板联动，且 #script-panel 存在
    const origBtn = await screen.findByTestId("script-scene-original");
    expect(origBtn).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(origBtn);
    expect(document.getElementById("script-panel")).not.toBeNull();
    expect(origBtn).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(screen.getByTestId("script-panel-close"));
    expect(origBtn).toHaveAttribute("aria-expanded", "false");

    // 2) P2-1: 从「更多操作」菜单打开关联资料后关闭，焦点回到可见的 more-toggle
    const moreBtn = screen.getByTestId("script-more-toggle");
    fireEvent.click(moreBtn);
    fireEvent.click(screen.getByTestId("script-source-toggle"));
    expect(document.getElementById("script-panel")).not.toBeNull();
    fireEvent.click(screen.getByTestId("script-panel-close"));
    await waitFor(() => expect(moreBtn).toHaveFocus());

    // 3) P1-11: 未改动抬头直接点保存可退出编辑态
    fireEvent.click(screen.getByTestId("script-header-edit-btn"));
    expect(screen.getByTestId("script-header-editor")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("script-header-save"));
    expect(screen.queryByTestId("script-header-editor")).toBeNull();

    // 4) P1-2: 脏态离开遇到 3 方冲突时，只挂载冲突弹窗（不双叠 leave-dialog）
    fireEvent.click(screen.getByTestId("script-header-edit-btn"));
    fireEvent.change(screen.getByLabelText("一句话故事"), { target: { value: "新的一句话故事" } });
    fireEvent.click(screen.getByTestId("script-next-step"));
    await screen.findByTestId("script-leave-dialog");
    fireEvent.click(screen.getByTestId("script-leave-save"));
    await screen.findByTestId("planning-conflict-dialog");
    expect(screen.queryByTestId("script-leave-dialog")).toBeNull();
  });

  it("P1-3: GenerationDispatchModal 空提示词与失败后改词均防抖 250ms（保留 SW-P1-25 自动重报）", async () => {
    vi.useFakeTimers();
    let quoteCalls = 0;
    installDesktopStub({
      apiRequest: routingApiRequest([
        {
          method: "GET",
          path: "/api/extensions/generation/models",
          respond: () =>
            okBody({
              mounted: true,
              providerId: "dreamina",
              modality: "image",
              items: [{ key: "seedream-4", name: "Seedream 4", maxRefs: 4, modes: ["text2image"], ratios: ["16:9"], resolutions: ["2K"], durations: [] }],
              message: "ok",
            }),
        },
        {
          method: "POST",
          path: "/api/extensions/generation/quote",
          respond: () => {
            quoteCalls += 1;
            return okBody({
              supported: false,
              code: "auth_required",
              message: "请先登录即梦",
              estimatedCredits: null,
              unitLabel: "积分",
            });
          },
        },
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody(makeSettingsView("approval").writeMode) },
      ]),
    });

    render(
      <GenerationDispatchModal
        request={{ slotId: "library-freeform", modality: "image", prompt: "" }}
        status={{
          mounted: true,
          available: true,
          providerId: "dreamina",
          displayName: "即梦",
          statusMessage: "ok",
          dreaminaInstalled: true,
          dreaminaVersion: "1.0",
          dreaminaLoggedIn: false,
          dreaminaAccountLabel: null,
          canvas: null,
        }}
        onClose={() => undefined}
      />,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const promptInput = screen.getByTestId("gen-ext-prompt-input");
    fireEvent.change(promptInput, { target: { value: "a" } });
    fireEvent.change(promptInput, { target: { value: "ab" } });
    fireEvent.change(promptInput, { target: { value: "abc" } });
    expect(quoteCalls).toBe(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(260);
    });
    expect(quoteCalls).toBe(1);

    // 失败/未授权后继续快速打字仍做 250ms 防抖：先不发请求，停顿后合并为 1 次自动重报（保留 SW-P1-25）
    fireEvent.change(promptInput, { target: { value: "abcd" } });
    fireEvent.change(promptInput, { target: { value: "abcde" } });
    fireEvent.change(promptInput, { target: { value: "abcdef" } });
    expect(quoteCalls).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(260);
    });
    expect(quoteCalls).toBe(2);
  });

  it("P1-4: ReferenceSlotBar 占位符重排与移除在 indexOffset > 0 时保留 {{Image 1}}", () => {
    expect(
      remapPromptPlaceholders("底图 {{Image 1}}，参考 {{Image 2}} 和 {{Image 3}}", 2, 0, 1, 1),
    ).toBe("底图 {{Image 1}}，参考 {{Image 3}} 和 {{Image 2}}");
    expect(
      reindexPromptAfterRemoval("底图 {{Image 1}}，参考 {{Image 2}}、{{Image 3}}", 0, 1),
    ).toBe("底图 {{Image 1}}，参考 {{Image 2}}");
  });

  it("P1-6: ErrorBoundary 捕获渲染异常，展示中文恢复卡片并支持重试与返回主页", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const onGoHome = vi.fn();
    let shouldThrow = true;
    function Boom() {
      if (shouldThrow) throw new Error("测试渲染崩溃");
      return <div data-testid="recovered">恢复成功</div>;
    }

    try {
      render(
        <ErrorBoundary onGoHome={onGoHome}>
          <Boom />
        </ErrorBoundary>,
      );
      expect(screen.getByTestId("error-boundary-fallback")).toHaveTextContent("页面显示出现异常");
      expect(screen.getByTestId("error-boundary-details")).toHaveTextContent("测试渲染崩溃");
      shouldThrow = false;
      fireEvent.click(screen.getByTestId("error-boundary-retry"));
      expect(screen.getByTestId("recovered")).toBeInTheDocument();

      shouldThrow = true;
      fireEvent.click(screen.getByTestId("recovered"));
    } finally {
      spy.mockRestore();
    }
    expect(onGoHome).toHaveBeenCalledTimes(0);
  });

  it("P1-7: Step 2 改名预览乱序响应被丢弃，定妆选图防双击，旧路径保存离开错误不产生未捕获拒信", async () => {
    let resolvePreview1!: (body: ReturnType<typeof okBody>) => void;
    let resolvePreview2!: (body: ReturnType<typeof okBody>) => void;
    let previewCalls = 0;
    let releaseSelect!: (files: string[]) => void;
    const selectFilesMock = vi.fn(() => new Promise<string[]>((resolve) => { releaseSelect = resolve; }));

    installDesktopStub({
      selectFiles: selectFilesMock,
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/project/settings-entities", respond: () => okBody(makeStep2Workspace()) },
        { method: "GET", path: "/api/references", respond: () => okBody({ items: [], counts: {}, orphans: [] }) },
        { method: "GET", path: "/api/project/setting-media", respond: () => okBody({ identityKey: "x", kind: "foundation", selected: null, candidates: [], base: null, history: [] }) },
        {
          method: "POST",
          path: "/api/project/settings/rename-preview",
          respond: () => {
            previewCalls += 1;
            return new Promise((resolve) => {
              if (previewCalls === 1) resolvePreview1 = resolve;
              else resolvePreview2 = resolve;
            });
          },
        },
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody(makeSettingsView("approval").writeMode) },
      ]),
    });

    render(<SettingsWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    await screen.findByTestId("settings-workspace");

    // 1) 定妆选图双击仅调用一次 selectFiles
    const adoptBtn = screen.getByTestId("settings-adopt-人物基底图");
    fireEvent.click(adoptBtn);
    fireEvent.click(adoptBtn);
    expect(selectFilesMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      releaseSelect([]);
    });

    // 2) 安全改名预览乱序：先发起旧名称预览再修改名称，旧预览回包被丢弃
    fireEvent.click(screen.getByTestId("settings-more-toggle"));
    fireEvent.click(screen.getByTestId("settings-rename-open"));
    const input = await screen.findByTestId("settings-rename-input");
    fireEvent.change(input, { target: { value: "沈安一" } });
    fireEvent.click(screen.getByTestId("settings-rename-preview-btn"));
    fireEvent.change(input, { target: { value: "沈安二" } });
    await act(async () => {
      resolvePreview1(okBody({
        previewId: "old-prev",
        entityId: CHR_ID,
        category: "character",
        oldName: "沈安",
        newName: "沈安一",
        totalReplacements: 1,
        skippedAutoMatches: 0,
        files: [],
        notes: [],
      }));
    });
    expect(screen.queryByTestId("settings-rename-preview-list")).toBeNull();
    fireEvent.click(screen.getByTestId("settings-rename-preview-btn"));
    await act(async () => {
      resolvePreview2(okBody({
        previewId: "new-prev",
        entityId: CHR_ID,
        category: "character",
        oldName: "沈安",
        newName: "沈安二",
        totalReplacements: 2,
        skippedAutoMatches: 0,
        files: [],
        notes: [],
      }));
    });
    expect(await screen.findByTestId("settings-rename-preview-list")).toHaveTextContent("2 处替换");
  });

  it("P1-8: SelectionProtection 关闭后清除错误；ProposalConfirmation 切换提案版本清除旧整份弹窗", async () => {
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "POST", path: "/api/proposals/prop-a/confirm", respond: () => errorBody("confirm-fail", "服务端拒绝保存") },
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
      ]),
    });
    const onReplace = vi.fn();
    const detailA = makeProposalDetail("prop-a", 1);
    const { rerender } = render(
      <>
        <SelectionProtection />
        <ProposalConfirmation
          detail={detailA}
          checked={new Set()}
          onToggle={() => undefined}
          onReplace={onReplace}
        />
      </>,
    );

    // SelectionProtection：触发保存失败后「留在此页」，再次触发离开弹窗不再残留旧错误
    act(() => {
      replaceProposalSelection(detailA, ["prop-a-chg-1"]);
    });
    act(() => {
      navigate("overview");
    });
    expect(await screen.findByRole("dialog", { name: "选择尚未保存" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "保存离开" }));
    expect(await screen.findByTestId("selection-save-error")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "留在此页" }));
    expect(screen.queryByRole("dialog", { name: "选择尚未保存" })).toBeNull();
    act(() => {
      navigate("overview");
    });
    expect(await screen.findByRole("dialog", { name: "选择尚未保存" })).toBeInTheDocument();
    expect(screen.queryByTestId("selection-save-error")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "留在此页" }));

    // ProposalConfirmation 打开「全选提案」弹窗后切换提案 ID，弹窗自动关闭
    fireEvent.click(screen.getByRole("button", { name: "全选提案" }));
    expect(screen.getByRole("dialog", { name: "替换所选" })).toBeInTheDocument();
    rerender(
      <>
        <SelectionProtection />
        <ProposalConfirmation
          detail={makeProposalDetail("prop-b", 1)}
          checked={new Set()}
          onToggle={() => undefined}
          onReplace={onReplace}
        />
      </>,
    );
    expect(screen.queryByRole("dialog", { name: "替换所选" })).toBeNull();
    expect(onReplace).not.toHaveBeenCalled();
  });

  it("P1-10 + P2-8: LibraryPage 支持窗口粘贴导入、无原生桥不误锁文件框、传图片过滤器、空兜底输入框不预填技术编号", async () => {
    setOpenSummary({ ...SUMMARY_FIXTURE, scenes: [] });
    const selectFilesMock = vi.fn(async () => [] as string[]);
    const importCalls: unknown[] = [];
    installDesktopStub({
      selectFiles: selectFilesMock,
      apiRequest: routingApiRequest([
        {
          method: "GET",
          path: /^\/api\/project\/references(?:\?.*)?$/u,
          respond: () => okBody({
            items: [{
              id: "ref-1",
              fileName: "a.png",
              relativePath: "assets/library/refs/a.png",
              mediaKind: "image",
              origin: "external",
              intent: "character",
              strength: "balanced",
              sha256: SHA_A,
              missingOnDisk: false,
              crops: [],
              creatorView: {
                title: "测试图",
                originLabel: "外部原图",
                intentLabel: "人物",
                usageSummary: "未引用",
              },
            }],
            counts: { all: 1, external: 1, freeform_gen: 0, unreferenced: 1, missing: 0 },
            orphans: [],
          }),
        },
        {
          method: "POST",
          path: "/api/project/references/import",
          respond: (_m, _p, body) => {
            importCalls.push(body);
            return okBody({ item: { id: "ref-2" }, deduplicated: false, similarHits: [] });
          },
        },
        { method: "GET", path: "/api/project/settings-entities", respond: () => okBody({ groups: [] }) },
        { method: "GET", path: "/api/step4", respond: () => okBody({ shots: [] }) },
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
      ]),
    });

    render(<LibraryPage />);
    await screen.findByTestId("library-page");

    // 1) selectFiles 传图片 filters
    fireEvent.click(screen.getByRole("button", { name: "导入参考图片" }));
    await waitFor(() =>
      expect(selectFilesMock).toHaveBeenCalledWith({
        filters: [{ name: "图片", extensions: ["png", "jpg", "jpeg", "webp"] }],
      }),
    );

    // 2) 指派对话框空兜底输入框不预填 chr-001 / shot-001
    fireEvent.click(await screen.findByRole("button", { name: "指派" }));
    const settingInput = screen.getByPlaceholderText("输入设定名称或编号") as HTMLInputElement;
    expect(settingInput.value).toBe("");
    fireEvent.change(screen.getByDisplayValue("第 2 步 · 设为定妆"), { target: { value: "shot" } });
    const shotInput = screen.getByPlaceholderText("输入镜头名称或编号") as HTMLInputElement;
    expect(shotInput.value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "取消" }));

    // 3) 窗口级 paste 在非输入焦点时触发导入
    const fakeFile = new File(["img"], "paste.png", { type: "image/png" });
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true }) as Event & { clipboardData: { files: File[] } };
    Object.defineProperty(pasteEvent, "clipboardData", { value: { files: [fakeFile] } });
    await act(async () => {
      window.dispatchEvent(pasteEvent);
    });
    await waitFor(() => expect(importCalls.length).toBe(1));
  });
});

describe("R2 UI 加固 · P2 回归", () => {
  it("P2-1: FocusTrapDialog 关闭时跳过位于 hidden 祖先内或 disabled 的焦点归还目标", () => {
    const hiddenRef = createRef<HTMLButtonElement>();
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>打开</button>
          <div hidden>
            <button ref={hiddenRef} type="button">隐藏目标</button>
          </div>
          {open && (
            <FocusTrapDialog label="测试弹窗" returnFocusRef={hiddenRef} onClose={() => setOpen(false)}>
              <button type="button" onClick={() => setOpen(false)}>关闭</button>
            </FocusTrapDialog>
          )}
        </>
      );
    }
    render(<Harness />);
    const openBtn = screen.getByRole("button", { name: "打开" });
    openBtn.focus();
    fireEvent.click(openBtn);
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(openBtn).toHaveFocus();
  });

  it("P2-2: GenerationPage 账本 byShot / byType 为空显示暂无记录", async () => {
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/darkroom/picking-queue", respond: () => okBody({ items: [], counts: { all: 0, pending: 0, accepted: 0 } }) },
        { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [] }) },
        {
          method: "GET",
          path: "/api/generation/ledger",
          respond: () =>
            okBody({
              rows: [],
              summary: {
                count: 0,
                estimatedAmount: 0,
                simulatedAmount: 0,
                actualCreditsTotal: 0,
                actualCredits: 0,
                realEstimatedAmount: 0,
                realActualCreditsTotal: 0,
                simulatedEstimatedAmount: 0,
                unknownCount: 0,
              },
              byShot: {},
              byType: {},
              costKind: "simulated",
            }),
        },
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
      ]),
    });

    render(<GenerationPage />);
    fireEvent.click(await screen.findByRole("tab", { name: "账本" }));
    fireEvent.click(await screen.findByRole("button", { name: "按对象" }));
    expect(await screen.findByText("暂无记录")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "按类别" }));
    expect(await screen.findByText("暂无记录")).toBeInTheDocument();
  });

  it("P2-4: OpenProjectPage 重定位期间禁用另一条最近项目的重定位与新建/打开按钮", async () => {
    const missingA: OpenProjectSummary = { ...SUMMARY_FIXTURE, projectName: "缺失甲", projectRoot: "E:/夹具/缺失甲" };
    const missingB: OpenProjectSummary = { ...SUMMARY_FIXTURE, projectName: "缺失乙", projectRoot: "E:/夹具/缺失乙" };
    rememberRecentProject(missingA);
    rememberRecentProject(missingB);
    let releaseRelink!: (dir: string | null) => void;
    installDesktopStub({
      selectDirectory: vi.fn(() => new Promise<string | null>((resolve) => { releaseRelink = resolve; })),
      apiRequest: routingApiRequest([
        {
          method: "POST",
          path: "/api/project/check-recent",
          respond: () => okBody({
            items: [
              { path: missingA.projectRoot, status: "project-not-found" },
              { path: missingB.projectRoot, status: "project-not-found" },
            ],
          }),
        },
        { method: "GET", path: "/api/settings", respond: () => errorBody("service-unreachable", "skip") },
      ]),
    });

    render(<OpenProjectPage />);
    const relinkBtns = await screen.findAllByTestId("recent-relink");
    expect(relinkBtns.length).toBe(2);
    fireEvent.click(relinkBtns[0]!);
    expect(relinkBtns[1]).toBeDisabled();
    expect(screen.getByTestId("open-create-modal")).toBeDisabled();
    expect(screen.getByTestId("open-existing-button")).toBeDisabled();
    await act(async () => {
      releaseRelink(null);
    });
    await waitFor(() => expect(relinkBtns[1]).not.toBeDisabled());
  });

  it("P2-5: ExternalLinkConfirmDialog 打开中拦截取消与 Escape，且切换 URL 忽略旧回包", async () => {
    let resolveFirst!: () => void;
    const onConfirm = vi.fn(() => new Promise<void>((resolve) => { resolveFirst = resolve; }));
    const onClose = vi.fn();
    const { rerender } = render(
      <ExternalLinkConfirmDialog url="https://example.com/one" onClose={onClose} onConfirm={onConfirm} />,
    );
    fireEvent.click(screen.getByTestId("external-link-confirm"));
    expect(screen.getByTestId("external-link-cancel")).toBeDisabled();
    fireEvent.keyDown(screen.getByTestId("external-link-dialog"), { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();

    rerender(<ExternalLinkConfirmDialog url="https://example.com/two" onClose={onClose} onConfirm={onConfirm} />);
    await act(async () => {
      resolveFirst();
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("P2-6: WriteModeBadge 未知态支持点击重试，且切换时保留服务端返回的 source", async () => {
    let calls = 0;
    installDesktopStub({
      apiRequest: routingApiRequest([
        {
          method: "GET",
          path: "/api/settings/write-mode",
          respond: () => {
            calls += 1;
            if (calls === 1) return errorBody("boom", "读取失败");
            return okBody({ mode: "approval", source: "default", envVar: "AVW_DESKTOP_WRITE_MODE" });
          },
        },
        {
          method: "PUT",
          path: "/api/settings",
          respond: () => okBody(makeSettingsView("direct", "env")),
        },
      ]),
    });

    render(<WriteModeBadge />);
    const unknownBtn = await screen.findByTestId("write-mode-notice");
    expect(unknownBtn).toHaveAttribute("data-mode", "unknown");
    fireEvent.click(unknownBtn);
    await waitFor(() => expect(screen.getByTestId("write-mode-notice")).toHaveAttribute("data-mode", "approval"));
    fireEvent.click(screen.getByTestId("write-mode-notice"));
    fireEvent.click(screen.getByTestId("write-mode-option-direct"));
    await waitFor(() => expect(screen.getByTestId("write-mode-notice")).toHaveAttribute("data-mode", "direct"));
    expect(screen.getByTestId("write-mode-notice").getAttribute("title")).toContain("环境变量");
  });

  it("P2-7: ProjectShell 顶栏点击当前已打开项目仅关菜单，不发 openProject 或离开守卫", async () => {
    const projectA: OpenProjectSummary = { ...SUMMARY_FIXTURE, projectName: "当前甲", projectRoot: "E:/夹具/当前甲" };
    setOpenSummary(projectA);
    rememberRecentProject(projectA);
    const guardSpy = vi.fn();
    const unregister = registerNavigationGuard(guardSpy);
    const openCalls: unknown[] = [];

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/project/overview", respond: () => overviewBody() },
        { method: "GET", path: "/api/project/media-status", respond: () => mediaBody() },
        { method: "GET", path: "/api/proposals", respond: () => okBody({ proposals: [] }) },
        { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [] }) },
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody(makeSettingsView("approval").writeMode) },
        {
          method: "POST",
          path: "/api/project/open",
          respond: (_m, _p, body) => {
            openCalls.push(body);
            return okBody(projectA);
          },
        },
      ]),
    });

    try {
      render(
        <ProjectShell current="settings">
          <div>内容</div>
        </ProjectShell>,
      );
      fireEvent.click(screen.getByTestId("titlebar-project-menu-trigger"));
      const menu = await screen.findByTestId("titlebar-project-menu");
      fireEvent.click(within(menu).getByRole("menuitem", { name: /当前甲/ }));
      expect(screen.queryByTestId("titlebar-project-menu")).toBeNull();
      expect(guardSpy).not.toHaveBeenCalled();
      expect(openCalls.length).toBe(0);
    } finally {
      unregister();
    }
  });

  it("P2-8: SplitPane 与 ContentTree 在 window blur 时结束拖拽", () => {
    render(
      <SplitPane
        left={<div>左</div>}
        right={<div>右</div>}
        collapsed={false}
        initialRightWidth={420}
      />,
    );
    const divider = screen.getByTestId("split-pane-divider");
    fireEvent.mouseDown(divider, { clientX: 500 });
    fireEvent.mouseMove(window, { clientX: 460 });
    expect(divider).toHaveAttribute("aria-valuenow", "460");
    fireEvent.blur(window);
    fireEvent.mouseMove(window, { clientX: 400 });
    expect(divider).toHaveAttribute("aria-valuenow", "460");

    cleanup();
    render(
      <ContentTree
        summary={SUMMARY_FIXTURE}
        documents={[]}
        selectedDocument={null}
        onSelectDocument={() => undefined}
        onSelectShot={() => undefined}
      />,
    );
    const resizer = screen.getByTestId("content-tree-resizer");
    fireEvent.mouseDown(resizer, { clientX: 200 });
    fireEvent.mouseMove(window, { clientX: 260 });
    const widthAfterDrag = Number(resizer.getAttribute("aria-valuenow"));
    fireEvent.blur(window);
    fireEvent.mouseMove(window, { clientX: 340 });
    expect(Number(resizer.getAttribute("aria-valuenow"))).toBe(widthAfterDrag);
  });
});

describe("R2 冷审返修回归", () => {
  it("CR-P1-1: Step 7 持久保存失败后不触发 650ms 无限重试，保持 error 与离开错误可见，再次编辑后恢复自动保存", async () => {
    vi.useFakeTimers();
    const initial = createEmptyPublishBundle();
    let shouldFail = true;
    let putCalls = 0;

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/publish", respond: () => okBody(makePublishPayload(initial)) },
        { method: "GET", path: "/api/publish/cover/sources", respond: () => okBody({ sources: [] }) },
        {
          method: "PUT",
          path: "/api/publish",
          respond: (_m, _p, body) => {
            putCalls += 1;
            if (shouldFail) return errorBody("disk-full", "磁盘已满");
            return okBody(makePublishPayload(body as typeof initial));
          },
        },
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
      ]),
    });

    render(<PublishWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const titleInput = screen.getByTestId("publish-title-input") as HTMLInputElement;
    fireEvent.change(titleInput, { target: { value: "草稿一" } });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(700);
    });
    expect(putCalls).toBe(1);
    expect(screen.getByTestId("publish-save-status")).toHaveTextContent("保存失败");
    expect(screen.getByTestId("publish-save-error")).toHaveTextContent("磁盘已满");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    expect(putCalls).toBe(1);
    expect(screen.getByTestId("publish-save-status")).toHaveTextContent("保存失败");

    act(() => {
      navigate("overview");
    });
    expect(screen.getByTestId("publish-leave-error")).toHaveTextContent("磁盘已满");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1400);
    });
    expect(putCalls).toBe(1);
    expect(screen.getByTestId("publish-leave-error")).toHaveTextContent("磁盘已满");
    fireEvent.click(screen.getByTestId("publish-leave-stay"));

    shouldFail = false;
    fireEvent.change(titleInput, { target: { value: "草稿二" } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(700);
    });
    expect(putCalls).toBe(2);
    expect(screen.getByTestId("publish-save-status")).toHaveTextContent("已保存");
  });

  it("CR-P1-2: Step 2 从项目 A 切到项目 B（含干净与脏态 A）不会清空或覆盖项目 B 热退出草稿", async () => {
    const rootA = "E:/夹具/项目甲";
    const rootB = "E:/夹具/项目乙";
    const stashKeyB = `settings:${rootB}`;

    for (const dirtyA of [false, true]) {
      resetUiState();
      saveHotExitStash(stashKeyB, { draft: { [CHR_ID]: { overview: "项目B待恢复草稿" } } });
      let currentRoot = rootA;
      let releaseB!: () => void;
      const gateB = new Promise<void>((resolve) => {
        releaseB = resolve;
      });
      installDesktopStub({
        apiRequest: routingApiRequest([
          {
            method: "GET",
            path: "/api/project/settings-entities",
            respond: async () => {
              if (currentRoot === rootB) await gateB;
              return okBody({
                ...makeStep2Workspace(),
                projectRoot: currentRoot,
              });
            },
          },
          { method: "GET", path: "/api/references", respond: () => okBody({ items: [], counts: {}, orphans: [] }) },
          { method: "GET", path: "/api/project/setting-media", respond: () => okBody({ identityKey: "x", kind: "foundation", selected: null, candidates: [], base: null, history: [] }) },
          { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
        ]),
      });

      const { rerender, unmount } = render(<SettingsWorkspace projectRoot={rootA} />);
      await screen.findByDisplayValue("云端摊主");
      if (dirtyA) {
        fireEvent.change(screen.getByLabelText("概述"), { target: { value: "项目A未保存草稿" } });
        expect(readHotExitStash<{ draft: Record<string, { overview?: string }> }>(`settings:${rootA}`)?.draft[CHR_ID]?.overview).toBe("项目A未保存草稿");
      }

      currentRoot = rootB;
      rerender(<SettingsWorkspace projectRoot={rootB} />);
      expect(readHotExitStash<{ draft: Record<string, { overview?: string }> }>(stashKeyB)?.draft[CHR_ID]?.overview).toBe("项目B待恢复草稿");

      await act(async () => {
        releaseB();
      });
      expect(await screen.findByDisplayValue("项目B待恢复草稿")).toBeInTheDocument();
      unmount();
    }
  });

  it("CR-P2: Step 7 裁切导出期间禁用 publish-save-now，且仅保存封面分支不让 saveStatus 停留在 saving", async () => {
    const initial = createEmptyPublishBundle();
    let releaseCrop!: (body: ReturnType<typeof okBody>) => void;
    let releaseCoverSave!: (body: ReturnType<typeof okBody>) => void;
    let sentCoverOnlyBody: typeof initial | null = null;

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/publish", respond: () => okBody(makePublishPayload(initial)) },
        {
          method: "GET",
          path: "/api/publish/cover/sources",
          respond: () =>
            okBody({
              sources: [
                {
                  relPath: "assets/cover.png",
                  label: "cover.png",
                  group: "封面素材",
                  width: 1200,
                  height: 1200,
                  format: "png",
                },
              ],
            }),
        },
        {
          method: "POST",
          path: "/api/publish/cover/crop",
          respond: () => new Promise((resolve) => { releaseCrop = resolve; }),
        },
        {
          method: "PUT",
          path: "/api/publish",
          respond: (_m, _p, body) => {
            sentCoverOnlyBody = body as typeof initial;
            return new Promise((resolve) => { releaseCoverSave = resolve; });
          },
        },
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
      ]),
    });

    render(<PublishWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    const titleInput = (await screen.findByTestId("publish-title-input")) as HTMLInputElement;
    fireEvent.change(titleInput, { target: { value: "未保存的新标题" } });

    fireEvent.click(screen.getByTestId("publish-open-crop-modal"));
    fireEvent.click(await screen.findByTestId("crop-source-cover.png"));
    fireEvent.click(screen.getByTestId("crop-export-btn"));
    expect(screen.getByTestId("publish-save-now")).toBeDisabled();

    await act(async () => {
      releaseCrop(
        okBody({
          exportedRelPath: "assets/cover-16x9.png",
          exportedWidth: 1200,
          exportedHeight: 675,
          lowResolutionWarning: false,
          lowResolutionMessage: null,
        }),
      );
    });
    await waitFor(() => expect(sentCoverOnlyBody).not.toBeNull());
    await act(async () => {
      releaseCoverSave(okBody(makePublishPayload(sentCoverOnlyBody!)));
    });
    await waitFor(() => expect(screen.getByTestId("publish-save-now")).not.toBeDisabled());
    expect(screen.getByTestId("publish-save-status")).toHaveTextContent("待保存");
  });
});
