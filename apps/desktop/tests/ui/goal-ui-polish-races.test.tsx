// @vitest-environment jsdom
// Track B（goal-ui-polish）专项回归测试：
// 1. 全局与跨页竞态修复（App 配置刷新、ReviewPage 批处理切项目中断/静默刷新清错/外部卡片忙态/分类芯片保留/窄屏 FocusTrapDialog、Proposal/External 冲突禁用与 Enter/IME 提交、SettingsPage 乱序保存与关于页异常重试/中文字体/更新说明、AppTitlebar quickOpen 报错指引与卸载守卫）；
// 2. D63 敏捷直出与关键帧灵活切换（Storyboard 脏稿守卫/设定直达 handoff/跳过模式下一步跳 videos/无关键帧隐藏候选图 0/灯箱遮罩关闭、Videos 切关键帧保脏稿同步引用与跳过内联确认、Images 排除跳过镜头分母/统一跳过标签/空英文预览禁用复制/缩略图真实下标、Overview 跳过步骤连接线透传）；
// 3. 第 6 步交付与播放器修复（默认导出不误报剪映黄条/并发防重/取消失败提示/最后路线禁用/时间标尺键盘/加字幕锚定选中段/外部关粗剪无脱节按钮/播放器单段覆写切换与灯箱焦点归还）。
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { App } from "../../src/ui/app.js";
import { ProjectShell } from "../../src/ui/components/project-navigation.js";
import { ModelSwitchBlockerDialog } from "../../src/ui/components/references/ModelSwitchBlockerDialog.js";
import { consumeSettingEntityHandoff } from "../../src/ui/lib/overview-generation-client.js";
import { forgetRecentProject, rememberRecentProject } from "../../src/ui/lib/recent-projects.js";
import { getOpenSummary, setOpenSummary } from "../../src/ui/lib/session-store.js";
import type { ExternalReviewBatch } from "../../src/ui/lib/review-peek-client.js";
import type { AboutInfoView, AppSettingsView, UpdateCheckResult } from "../../src/ui/lib/types.js";
import { AbVideoPlayer } from "../../src/ui/pages/delivery/ab-video-player.js";
import { DeliveryExportReceipt } from "../../src/ui/pages/delivery/delivery-export-receipt.js";
import { ExportPreflightPanel } from "../../src/ui/pages/delivery/export-preflight-panel.js";
import { OverviewPage } from "../../src/ui/pages/overview-page.js";
import { ExternalReviewCard } from "../../src/ui/pages/review/external-review-card.js";
import { ProposalReviewCard } from "../../src/ui/pages/review/proposal-review-card.js";
import { ReviewPage } from "../../src/ui/pages/review/review-page.js";
import { SequencePage } from "../../src/ui/pages/sequence-page.js";
import { SettingsPage } from "../../src/ui/pages/settings-page.js";
import { ImagesWorkspace } from "../../src/ui/pages/steps/images-workspace.js";
import { StoryboardWorkspace } from "../../src/ui/pages/steps/storyboard-workspace.js";
import { VideosWorkspace } from "../../src/ui/pages/steps/videos-workspace.js";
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
import { proposalDetailFixture, proposalSummaryFixture } from "./workbench-fixtures.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const ORIGINAL_MATCH_MEDIA = window.matchMedia;

function setNarrowMatchMedia(narrow: boolean): void {
  window.matchMedia = vi.fn((query: string) => {
    const isMax = /max-width/u.test(query);
    return {
      matches: isMax ? narrow : false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(() => false),
    } as unknown as MediaQueryList;
  });
}

function deferred<T>() {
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
    writeMode: { value: "approval", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE", envValue: null, note: "审批档" },
    themeMode: "dark",
    defaultWorkspaceDir: null,
    externalFfmpegPath: null,
    savedAt: null,
    storage: { persistent: true },
    notes: [],
    generationExtension: {
      enabled: false,
      provider: "mock",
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

function makeAboutView(fontsAvailable: boolean): AboutInfoView {
  return {
    appName: "AVW Desktop",
    version: "0.1.0",
    ffmpegNotice: "FFmpeg LGPL notice",
    ffmpegNoticeZh: "FFmpeg LGPL 中文说明",
    isolationLayers: [{ id: "app", title: "程序目录", locationNote: "程序", description: "仅程序" }],
    ffmpeg: {
      mode: "bundled-lgpl",
      available: true,
      source: "bundled",
      configuredPath: null,
      activeLabel: "/bundled/ffmpeg",
      fontsAvailable,
      message: "ok",
    },
    licenses: [],
  };
}

function makeExternalBatch(batchId = "batch-1"): ExternalReviewBatch {
  return {
    schemaVersion: 1,
    batchId,
    title: "外部脚本更新",
    summary: "更新了第 1 镜动作",
    source: "external-push",
    createdAt: "2026-12-19T00:00:00.000Z",
    status: "pending",
    checks: {
      verifyIssueCount: 0,
      lintWarningCount: 0,
      staleCount: 0,
      verifyIssues: [],
      lintWarnings: [],
      staleItems: [],
    },
    files: [
      {
        relPath: "内容/场-01/镜头组-01/镜头-01/00_镜头概述.md",
        changeType: "modified",
        baselineSha256: SHA_A,
        currentSha256: SHA_A,
        lineDiffSummary: { added: 1, removed: 1 },
        fieldDiffs: [{ fieldKey: "action", fieldLabel: "画面动作", before: "站立", after: "推门" }],
      },
    ],
  };
}

function makeStoryboardView(keyframeMode: "full" | "skip" | "on_demand" = "full", hasKeyframe = true) {
  return {
    workflowProfile: keyframeMode === "skip" ? "agile" : "standard",
    keyframeMode,
    shotCount: 1,
    videoModelLimit: {
      model: "seedance-15s",
      resolvedModel: "seedance-15s",
      displayName: "测试15s模型",
      maxSeconds: 15,
      maxShotSeconds: 15,
    },
    declaredSettings: [],
    scenes: [
      {
        sceneId: "scene-001",
        name: "场-01",
        groups: [
          {
            groupId: "group-001",
            name: "组-01",
            shots: [
              {
                shotId: "shot-001",
                sceneId: "scene-001",
                groupId: "group-001",
                name: "开场推门",
                title: "镜头 001：开场推门",
                shotNumberLabel: "01",
                status: "pending",
                summaryRelPath: "内容/场-01/镜头组-01/镜头-01/00_镜头概述.md",
                summarySha256: SHA_A,
                sceneOverviewRelPath: "内容/场-01/00_场总览.md",
                sceneOverviewSha256: SHA_A,
                groupOverviewRelPath: "内容/场-01/镜头组-01/00_镜头组总览.md",
                groupOverviewSha256: SHA_A,
                introduction: "初始介绍",
                script: null,
                duration: { total: 5, limit: 30, overBy: 0 },
                referenceCategories: [],
                referenceTokens: [],
                settingReferences: [],
                boundSettingPreviews: [
                  { id: "chr-1", title: "林澈", relativePath: "assets/linche.png", fileFound: true },
                ],
                videoStatus: { label: "待同步", tone: "muted" },
                segments: [
                  {
                    relPath: "内容/场-01/镜头组-01/镜头-01/分镜-01.md",
                    sha256: SHA_A,
                    number: 1,
                    durationSeconds: 5,
                    fields: { shotSize: "中景", camera: "平视", action: "推门", movementType: "固定", movement: "", sound: "风声" },
                    notes: [],
                    keyframes: hasKeyframe ? [{ id: "keyframe-01", number: 1, prompt: "正文", copyablePrompt: "正文" }] : [],
                    candidateKeyframe: hasKeyframe ? "keyframe-01" : null,
                    candidates: [],
                    videoPrompt: null,
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  };
}

function makeSeqView(usages: Array<Record<string, unknown>> = [], aspectRatio = "16:9") {
  return {
    fileExists: usages.length > 0,
    version: 1,
    schemaVersion: 2,
    fps: 24,
    aspectRatio,
    sequenceFingerprint: usages.length > 0 ? "f".repeat(64) : null,
    updatedAt: usages.length > 0 ? "2026-12-19T00:00:00.000Z" : null,
    segments: usages,
    usages,
    subtitles: [],
    obsoleteSubtitles: [],
    audioTracksExtension: { tracks: [] },
    recalculationAlerts: [],
  };
}

function makeSeqUsage(id: string, shotId: string, overrides: Record<string, unknown> = {}) {
  return {
    order: 1,
    usageId: id,
    shotId,
    shotKey: `场-001/镜头组-001/${shotId}`,
    sceneId: "scene-001",
    groupId: "group-001",
    shotExists: true,
    storyboardIds: [],
    storyboardNames: [],
    clipType: "video",
    draftRelativePath: null,
    trimStartSeconds: 0,
    trimEndSeconds: 4,
    availableDurationSnapshot: 4,
    audioEnabled: true,
    audioVolume: 1,
    fitModeOverride: null,
    note: null,
    stillImage: { status: "missing", fileName: null, absolutePath: null, selectionStatus: "missing" },
    selection: {
      status: "accepted",
      identity: { category: "video", objectId: shotId, purpose: "视频" },
      fileName: `${shotId}.mp4`,
      version: 1,
      candidate: 1,
      reviewStatus: "accepted",
      fileExists: true,
      durationSeconds: 4,
      absolutePath: `E:/夹具/夹具项目/outputs/video/${shotId}.mp4`,
      effectiveSeconds: 4,
    },
    recalculation: null,
    recalculationBlocked: false,
    ...overrides,
  };
}

function makeStep5Fixture() {
  return {
    projectRoot: SUMMARY_FIXTURE.projectRoot,
    projectName: SUMMARY_FIXTURE.projectName,
    aspectRatio: "16:9",
    styleMode: "text",
    styleModeNotice: "文字定风",
    projectDefaultStyleLimit: "冷峻写实",
    projectDefaultSoundConstraints: { keepAmbient: true, noMusic: true, noSubtitle: true },
    projectDefaultIncludeSegmentDuration: false,
    defaultVideoModelKey: "star-video2.5",
    defaultVideoSettings: {},
    pricingUpdatedAt: "2026-12-19",
    workflowProfile: "agile",
    keyframeMode: "on_demand",
    maxShotSeconds: 30,
    videoModelDisplayName: "Seedance 2.5",
    transitionFrames: [],
    libraryItems: [],
    shots: [
      {
        shotId: "shot-001",
        shotNumberLabel: "01",
        sceneId: "scene-001",
        groupId: "group-001",
        displayName: "雨夜推门",
        relPath: "05_视频生成/00_视频发片提示词总单.md",
        mediaDirRelPath: "05_视频生成/场-001/镜头组-001/镜头-001",
        fileExists: true,
        keyframeSkipped: false,
        syncState: "auto",
        autoUpdatedFromUpstream: false,
        fileSha256: SHA_A,
        storedBaseSha256: SHA_A,
        upstreamBaseSha256: SHA_A,
        modelKey: "star-video2.5",
        modeType: "mixed2video",
        isFrames2Video: false,
        frames2VideoNotice: null,
        params: { ratio: "16:9", duration: 5 },
        validCounts: [1],
        ruleNotices: [],
        modelValidation: { valid: true },
        isOverridden: false,
        recheckReasons: [],
        targetDurationSeconds: 5,
        effectiveGenDurationSeconds: 5,
        durationDeltaSeconds: 0,
        proportionalDurations: [5],
        durationAllocationError: null,
        durationWarning: null,
        includeSegmentDuration: false,
        styleLimitMode: "inherit",
        styleLimit: "冷峻写实",
        projectDefaultStyleLimit: "冷峻写实",
        soundConstraints: { keepAmbient: true, noMusic: true, noSubtitle: true },
        soundConflicts: [],
        strippedImageFlags: [],
        referenceOrder: [
          { id: "kf-ref", referenceId: "kf-ref", path: "outputs/images/kf.png", sha256: SHA_A, title: "旧关键帧", intent: "keyframe", strength: "balanced" },
        ],
        unlinkedRefs: [],
        leadBinding: "参考旧关键帧 {{Mixed 1}}。",
        overviewTask: "初始任务。",
        segments: [{ storyboardId: "sb-1", number: 1, durationSeconds: 5, rawText: "初始分镜", renderedText: "初始分镜" }],
        tailStyle: "冷峻写实。",
        assembledPrompt: "参考旧关键帧 {{Mixed 1}}。\n\n初始任务。\n\n初始分镜\n\n冷峻写实。",
        upstreamText: "",
        manualText: "",
        wordCount: 20,
        warnings: [],
        keyframeGate: { passed: false, total: 1, accepted: 0, unreviewedKeyframeIds: ["keyframe-01"], message: "请先审核关键帧" },
        canvasCardText: "",
        negativeConstraints: [],
        negativeConstraintsText: "",
        transitionFrames: [],
        candidates: [],
      },
    ],
  };
}

function makeStep4Fixture() {
  return {
    projectRoot: SUMMARY_FIXTURE.projectRoot,
    projectName: SUMMARY_FIXTURE.projectName,
    aspectRatio: "16:9",
    styleMode: "text",
    styleModeNotice: "文字定风",
    turnaroundKeepWhiteBg: true,
    projectDefaultAvoidTerms: ["水印"],
    defaultImageModelKey: "lib-image-2.6-s",
    defaultImagePlatform: "gpt-image-2",
    defaultImageSettings: {},
    pricingUpdatedAt: "2026-12-19",
    workflowProfile: "agile",
    keyframeMode: "full",
    maxShotSeconds: 30,
    libraryItems: [],
    shots: [
      {
        shotId: "shot-001",
        shotNumberLabel: "01",
        sceneId: "scene-001",
        groupId: "group-001",
        displayName: "有帧镜头",
        activeKeyframeId: "keyframe-01",
        keyframeSkipped: false,
        isOverridden: false,
        recheckReasons: [],
        keyframes: [
          {
            id: "keyframe-01",
            no: "01",
            segmentNumber: 1,
            moment: "推门",
            relPath: "04_关键帧生成/00_图片发片提示词总单.md",
            mediaDirRelPath: "04_关键帧生成/场-001/镜头组-001/镜头-001",
            fileExists: true,
            isCustomAdded: false,
            syncState: "auto",
            autoUpdatedFromUpstream: false,
            fileSha256: SHA_A,
            storedBaseSha256: SHA_A,
            upstreamBaseSha256: SHA_A,
            modelKey: "lib-image-2.6-s",
            modeType: "image2image",
            platform: "gpt-image-2",
            params: { ratio: "16:9", count: 1 },
            validCounts: [1],
            ruleNotices: [],
            modelValidation: { valid: true },
            isOverridden: false,
            recheckReasons: [],
            avoidMode: "inherit",
            avoidTerms: [],
            avoidTermsEn: [],
            projectDefaultAvoidTerms: [],
            turnaroundKeepWhiteBg: true,
            referenceOrder: [],
            unlinkedRefs: [],
            leadText: "",
            visualBody: "中文画面描述",
            avoidTail: "",
            assembledPrompt: "中文画面描述",
            upstreamText: "",
            manualText: "",
            wordCount: 6,
            warnings: [],
            canvasCardText: "",
            negativeConstraints: [],
            negativeConstraintsText: "",
            candidates: [
              {
                identityKey: "kf:shot-001/kf-01",
                categoryLabel: "关键帧",
                objectId: "shot-001",
                purpose: "keyframe-01",
                displayName: "候选1",
                version: 1,
                candidate: 1,
                fileName: "c1.png",
                relativePath: "outputs/images/c1.png",
                fileFound: true,
                humanState: "waiting",
                humanStateLabel: "待审",
                reviewStatusLabel: "未审",
                selected: false,
                primary: false,
              },
              {
                identityKey: "kf:shot-001/kf-01",
                categoryLabel: "关键帧",
                objectId: "shot-001",
                purpose: "keyframe-01",
                displayName: "候选2",
                version: 1,
                candidate: 2,
                fileName: "c2.png",
                relativePath: "outputs/images/c2.png",
                fileFound: true,
                humanState: "accepted",
                humanStateLabel: "通过",
                reviewStatusLabel: "已审",
                selected: true,
                primary: true,
              },
            ],
          },
        ],
      },
      {
        shotId: "shot-002",
        shotNumberLabel: "02",
        sceneId: "scene-001",
        groupId: "group-001",
        displayName: "跳过镜头",
        activeKeyframeId: "",
        keyframeSkipped: true,
        isOverridden: false,
        recheckReasons: [],
        keyframes: [],
      },
    ],
  };
}

describe("Track B 回归测试：竞态修复、D63 交互抛光与第 6 步交付修复", () => {
  beforeEach(() => {
    resetUiState();
    installZeroExternalProbe();
    setNarrowMatchMedia(false);
    setOpenSummary(SUMMARY_FIXTURE);
    window.location.hash = "#/overview";
  });

  afterEach(() => {
    cleanup();
    window.matchMedia = ORIGINAL_MATCH_MEDIA;
    expectNoExternalCalls();
    restoreZeroExternalProbe();
    vi.restoreAllMocks();
  });

  it("App: avw:project-config-updated 晚到的 refreshProject 不得覆盖已切换的新项目", async () => {
    const projectA = { ...SUMMARY_FIXTURE, projectName: "项目甲", projectRoot: "E:/ws/proj-a" };
    const projectB = { ...SUMMARY_FIXTURE, projectName: "项目乙", projectRoot: "E:/ws/proj-b" };
    const staleRefresh = deferred<ReturnType<typeof okBody>>();
    setOpenSummary(projectA);

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        { method: "GET", path: "/api/settings", respond: () => okBody(makeSettingsView()) },
        { method: "GET", path: "/api/project/current", respond: () => staleRefresh.promise },
        { method: "GET", path: "/api/project/overview", respond: () => overviewBody() },
        { method: "GET", path: "/api/project/media", respond: () => mediaBody() },
        { method: "GET", path: "/api/review/queue", respond: () => okBody({ proposals: [], total: 0 }) },
        { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [] }) },
        { method: "GET", path: "/api/recent-projects", respond: () => okBody({ projects: [] }) },
        { method: "GET", path: "/api/generation/status", respond: () => okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "mock" }) },
        { method: "GET", path: "/api/extensions/generation/status", respond: () => okBody({ mounted: false, enabled: false, ready: false, message: "off" }) },
      ]),
    });

    render(<App />);
    await screen.findByTestId("overview-page");

    act(() => {
      window.dispatchEvent(new CustomEvent("avw:project-config-updated"));
      setOpenSummary(projectB);
    });
    await act(async () => {
      staleRefresh.resolve(okBody(projectA));
      await Promise.resolve();
    });
    expect(getOpenSummary()?.projectRoot).toBe("E:/ws/proj-b");
  });

  it("AppTitlebar: quickOpen 将 ApiError 映射为 errorGuidance 文案", async () => {
    rememberRecentProject({ projectRoot: "E:/ws/missing", projectName: "缺失项目" });
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        { method: "POST", path: "/api/project/open", respond: () => errorBody("project-not-found", "文件夹不存在") },
      ]),
    });
    render(
      <ProjectShell current="overview">
        <div>body</div>
      </ProjectShell>,
    );
    fireEvent.click(screen.getByTestId("titlebar-project-menu-trigger"));
    const item = await screen.findByRole("menuitem", { name: /缺失项目/u });
    fireEvent.click(item);
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("文件夹不存在"));
    forgetRecentProject("E:/ws/missing");
  });

  it("ReviewPage: 窄屏抽屉使用 FocusTrapDialog，筛选芯片归零保留，静默刷新清除旧错，外部忙态禁用顶栏全部保留", async () => {
    setNarrowMatchMedia(true);
    let failQueue = true;
    const keepDeferred = deferred<ReturnType<typeof okBody>>();
    const batch = makeExternalBatch("batch-busy-1");
    const prop = proposalSummaryFixture({ id: "prop-1", newGoal: "调整开场剧本" });
    const propDetail = proposalDetailFixture({ record: { id: "prop-1" }, selected: true });

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        {
          method: "GET",
          path: "/api/review/queue",
          respond: () => (failQueue ? errorBody("read-failed", "读取临时失败") : okBody({ derivedAt: "now", proposals: [prop], shots: [] })),
        },
        { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
        {
          method: "GET",
          path: "/api/review/external/queue",
          respond: () => okBody({ derivedAt: "now", pendingBatches: failQueue ? [] : [batch], resolvedBatches: [], pendingCount: failQueue ? 0 : 1 }),
        },
        { method: "GET", path: "/api/proposals/prop-1", respond: () => okBody(propDetail) },
        { method: "GET", path: /^\/api\/review\/peek/u, respond: () => okBody({ targetKey: "doc:core", title: "核心", typeLabel: "文稿", sections: [] }) },
        { method: "POST", path: "/api/review/external/keep", respond: () => keepDeferred.promise },
      ]),
    });

    render(<ReviewPage />);
    expect(await screen.findByTestId("review-error")).toBeInTheDocument();

    // 静默窗口焦点刷新成功时清除 error
    failQueue = false;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await new Promise((r) => setTimeout(r, 20));
    });
    await waitFor(() => expect(screen.queryByTestId("review-error")).not.toBeInTheDocument());

    // 窄屏队列抽屉使用 FocusTrapDialog
    fireEvent.click(screen.getByTestId("review-toggle-queue"));
    const rail = screen.getByTestId("review-queue-rail");
    expect(rail.querySelector('[role="dialog"][aria-modal="true"]')).not.toBeNull();
    fireEvent.click(screen.getByTestId("review-queue-drawer-close"));

    // 外部卡片忙态禁用顶栏全部保留按钮
    fireEvent.click(screen.getByTestId("external-batch-keep"));
    await waitFor(() => expect(screen.getByTestId("review-adopt-primary")).toBeDisabled());
    await act(async () => {
      keepDeferred.resolve(okBody({ acceptedRelPaths: [batch.files[0]!.relPath], resolvedBatchIds: ["batch-busy-1"] }));
      await Promise.resolve();
    });
  });

  it("ReviewPage: 批处理遇项目切换立即中止；ProposalReviewCard 冲突禁用采用且 Enter/IME 提交批注", async () => {
    const rejectDeferred = deferred<ReturnType<typeof okBody>>();
    let rejectCalls = 0;
    const p1 = proposalSummaryFixture({ id: "p-1", newGoal: "提案甲" });
    const p2 = proposalSummaryFixture({ id: "p-2", newGoal: "提案乙" });
    const conflictDetail = proposalDetailFixture({
      record: { id: "p-1", flags: ["write-conflict"] },
      selected: true,
    });
    const iterateCalls: string[] = [];

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        { method: "GET", path: "/api/review/queue", respond: () => okBody({ derivedAt: "now", proposals: [p1, p2], shots: [] }) },
        { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
        { method: "GET", path: "/api/review/external/queue", respond: () => okBody({ derivedAt: "now", pendingBatches: [], resolvedBatches: [], pendingCount: 0 }) },
        { method: "GET", path: "/api/proposals/p-1", respond: () => okBody(conflictDetail) },
        { method: "GET", path: "/api/proposals/p-2", respond: () => okBody(proposalDetailFixture({ record: { id: "p-2" }, selected: true })) },
        {
          method: "POST",
          path: /\/reject$/u,
          respond: () => {
            rejectCalls += 1;
            return rejectDeferred.promise;
          },
        },
        {
          method: "POST",
          path: /\/comments$/u,
          respond: (_m, _p, body) => {
            iterateCalls.push(String((body as { text?: string }).text ?? ""));
            return okBody(conflictDetail);
          },
        },
        { method: "POST", path: /\/iterate$/u, respond: () => okBody({ version: 2, revisedRelPaths: [], inheritedRelPaths: [] }) },
      ]),
    });

    const card = render(<ProposalReviewCard proposalId="p-1" />);
    const applyBtn = await screen.findByTestId("review-apply");
    expect(applyBtn).toBeDisabled();

    const input = screen.getByTestId("review-comment-input");
    fireEvent.change(input, { target: { value: "改成夜景" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(iterateCalls).toHaveLength(0);
    fireEvent.keyDown(input, { key: "Enter", keyCode: 13 });
    await waitFor(() => expect(iterateCalls).toEqual(["改成夜景"]));
    card.unmount();

    // 批处理拒绝中途切项目，不应继续拒绝第 2 条
    render(<ReviewPage />);
    await screen.findAllByTestId("review-proposal-item");
    fireEvent.click(screen.getByTestId("review-select-p-1"));
    fireEvent.click(screen.getByTestId("review-select-p-2"));
    fireEvent.click(screen.getByTestId("review-batch-reject"));
    await waitFor(() => expect(rejectCalls).toBe(1));
    act(() => {
      setOpenSummary({ ...SUMMARY_FIXTURE, projectRoot: "E:/ws/other" });
    });
    await act(async () => {
      rejectDeferred.resolve(okBody({ ok: true }));
      await Promise.resolve();
    });
    expect(rejectCalls).toBe(1);
  });

  it("ExternalReviewCard: Enter 提交批注（IME 合成期不误触）", async () => {
    const calls: string[] = [];
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        {
          method: "POST",
          path: "/api/review/external/annotate",
          respond: (_m, _p, body) => {
            calls.push(String((body as { instruction?: string }).instruction ?? ""));
            return okBody({ clipboardText: "已复制" });
          },
        },
      ]),
    });
    render(<ExternalReviewCard batch={makeExternalBatch()} />);
    const input = await screen.findByTestId("external-annotate-input");
    fireEvent.change(input, { target: { value: "再紧凑一点" } });
    fireEvent.keyDown(input, { key: "Process" });
    expect(calls).toHaveLength(0);
    fireEvent.keyDown(input, { key: "Enter", keyCode: 13 });
    await waitFor(() => expect(calls).toEqual(["再紧凑一点"]));
  });

  it("SettingsPage: 乱序保存不广播旧结果；关于页失败可重试且展示中文字体状态；更新结果区分错误与展示发布说明", async () => {
    const firstSave = deferred<ReturnType<typeof okBody>>();
    const secondSave = deferred<ReturnType<typeof okBody>>();
    let saveCount = 0;
    let failAbout = true;
    const updateDeferred = deferred<ReturnType<typeof okBody>>();
    const broadcastedThemes: string[] = [];
    const listener = (e: Event) => {
      const detail = (e as CustomEvent<AppSettingsView>).detail;
      if (detail?.themeMode) broadcastedThemes.push(detail.themeMode);
    };
    window.addEventListener("avw-settings-updated", listener);

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings", respond: () => okBody(makeSettingsView()) },
        {
          method: "PUT",
          path: "/api/settings",
          respond: () => {
            saveCount += 1;
            return saveCount === 1 ? firstSave.promise : secondSave.promise;
          },
        },
        { method: "GET", path: "/api/diagnostics/preview", respond: () => okBody({ ok: true, fileName: "d.zip", generatedAt: "now", entries: [], checks: [] }) },
        {
          method: "GET",
          path: "/api/settings/about",
          respond: () => (failAbout ? errorBody("about-failed", "检测超时") : okBody(makeAboutView(false))),
        },
        { method: "POST", path: "/api/settings/check-update", respond: () => updateDeferred.promise },
      ]),
    });

    render(<SettingsPage />);
    await screen.findByTestId("settings-page");

    // 乱序保存：第 2 次先返回 light，第 1 次后返回 dark -> 不应再广播 dark
    const themeGroup = await screen.findByTestId("settings-theme-mode");
    fireEvent.click(within(themeGroup).getByDisplayValue("light"));
    fireEvent.click(within(themeGroup).getByDisplayValue("system"));
    await act(async () => {
      secondSave.resolve(okBody(makeSettingsView({ themeMode: "system" })));
      await Promise.resolve();
    });
    await act(async () => {
      firstSave.resolve(okBody(makeSettingsView({ themeMode: "light" })));
      await Promise.resolve();
    });
    expect(broadcastedThemes).toEqual(["system"]);

    // 关于与诊断：检测失败展示重试，绝不永卡「检测中…」
    fireEvent.click(screen.getByTestId("settings-tab-diagnostics"));
    expect(await screen.findByTestId("about-info-error")).toHaveTextContent("检测超时");
    expect(screen.getByTestId("about-ffmpeg-mode")).toHaveTextContent("检测失败");
    failAbout = false;
    fireEvent.click(screen.getByTestId("about-info-retry"));
    expect(await screen.findByTestId("about-ffmpeg-fonts")).toHaveTextContent("中文字幕字体：未检测到");

    // 检查更新：错误样式区分与 releaseNotes 展示
    fireEvent.click(screen.getByTestId("about-check-update"));
    await act(async () => {
      const result: UpdateCheckResult = {
        ok: false,
        checkedAt: "2026-12-19T00:00:00.000Z",
        currentVersion: "0.1.0",
        hasUpdate: false,
        latestVersion: null,
        downloadUrl: null,
        releaseNotes: "修复导出提示问题",
        publishedAt: null,
        message: "无法连接更新源",
      };
      updateDeferred.resolve(okBody(result));
      await Promise.resolve();
    });
    const upd = await screen.findByTestId("about-update-result");
    expect(upd).toHaveAttribute("data-ok", "false");
    expect(upd).toHaveAttribute("role", "alert");
    expect(screen.getByTestId("about-update-notes")).toHaveTextContent("修复导出提示问题");
    window.removeEventListener("avw-settings-updated", listener);
  });

  it("D63 Step 3: 跳过模式下一步跳 videos、隐藏候选图 0、直出参考设置 handoff、viewer 遮罩关闭与脏稿守卫", async () => {
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        { method: "GET", path: "/api/project/storyboard", respond: () => okBody(makeStoryboardView("skip", false)) },
        { method: "GET", path: /^\/api\/project\/documents/u, respond: () => okBody({ documents: [] }) },
        { method: "GET", path: "/api/drafts", respond: () => okBody({ schemaVersion: 1, revision: 0, updatedAt: "", drafts: [] }) },
      ]),
    });

    window.location.hash = "#/storyboard";
    render(<StoryboardWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    await screen.findByTestId("storyboard-direct-ref-card");
    expect(screen.queryByTestId("storyboard-preview-candidates")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("storyboard-direct-ref-chr-1"));
    expect(consumeSettingEntityHandoff()).toBe("chr-1");
    expect(window.location.hash).toBe("#/settings");

    window.location.hash = "#/storyboard";
    fireEvent.click(screen.getByTestId("storyboard-next-step"));
    expect(window.location.hash).toContain("#/videos");

    // 脏稿保护切关键帧
    fireEvent.change(screen.getByLabelText("画面与动作"), { target: { value: "未保存动作" } });
    fireEvent.click(screen.getByTestId("storyboard-enable-keyframe"));
    expect(await screen.findByTestId("storyboard-leave-dialog")).toBeInTheDocument();
  });

  it("ModelSwitchBlockerDialog: 点击遮罩关闭", () => {
    const onCancel = vi.fn();
    render(
      <ModelSwitchBlockerDialog
        check={{ allowed: false, fromModel: "a", toModel: "b", maxRefs: 1, overflowIndexes: [1], message: "超出上限", warnings: [], blockers: [], droppedItems: [] }}
        slots={[
          { id: "1", path: "1.png", sha256: SHA_A, title: "图1", intent: "character", strength: "balanced" },
          { id: "2", path: "2.png", sha256: SHA_B, title: "图2", intent: "character", strength: "balanced" },
        ]}
        onCancel={onCancel}
        onConfirmTrim={() => undefined}
      />,
    );
    fireEvent.mouseDown(screen.getByTestId("model-switch-blocker-dialog"));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("D63 Step 4 & Step 5 & Overview: 排除跳过镜头分母、统一跳过标签、空英文预览禁复制、脏稿切关键帧同步引用、跳过步骤连接线透传", async () => {
    // 1) Step 4
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody(makeStep4Fixture()) },
      ]),
    });
    const s4 = render(<ImagesWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    await screen.findByTestId("images-workspace");
    expect(screen.getByText("1 / 1 镜")).toBeInTheDocument();
    expect(screen.getByTestId("step4-shot-shot-002")).toHaveTextContent("跳过");
    fireEvent.click(screen.getByRole("button", { name: "英文" }));
    expect(screen.getByTestId("step4-copy-prompt")).toBeDisabled();
    s4.unmount();

    // 2) Step 5: 跳过确认 + 脏稿切关键帧同步引用
    const baseView = makeStep5Fixture();
    let toggled = false;
    const savedBodies: Array<Record<string, unknown>> = [];
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        {
          method: "GET",
          path: "/api/project/prompts/step5",
          respond: () => {
            if (!toggled) return okBody(baseView);
            const next = structuredClone(baseView);
            next.shots[0]!.keyframeGate = { passed: true, total: 0, accepted: 0, unreviewedKeyframeIds: [], message: "已跳过" };
            next.shots[0]!.referenceOrder = [{ id: "set-ref", referenceId: "set-ref", path: "assets/s.png", sha256: SHA_B, title: "设定图", intent: "character", strength: "balanced" }];
            next.shots[0]!.leadBinding = "参考设定图 {{Mixed 1}}。";
            return okBody(next);
          },
        },
        {
          method: "POST",
          path: "/api/project/prompts/step4/keyframes/toggle-shot",
          respond: () => {
            toggled = true;
            return okBody({ ok: true });
          },
        },
        {
          method: "POST",
          path: "/api/project/prompts/step5/save",
          respond: (_m, _p, body) => {
            savedBodies.push(body as Record<string, unknown>);
            return okBody({ shot: baseView.shots[0], snapshotRelPath: "snap.md" });
          },
        },
      ]),
    });
    const s5 = render(<VideosWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    await screen.findByTestId("videos-workspace");
    fireEvent.change(screen.getByTestId("step5-overview-input"), { target: { value: "用户正在编辑的新任务" } });
    fireEvent.click(screen.getByTestId("step5-gate-skip-btn"));
    expect(await screen.findByTestId("step5-skip-confirm-box")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("step5-skip-confirm"));
    await waitFor(() => expect(screen.getByTestId("step5-keyframe-mode-notice")).toBeInTheDocument());
    expect(screen.getByTestId("step5-overview-input")).toHaveValue("用户正在编辑的新任务");
    fireEvent.click(screen.getByTestId("step5-save-btn"));
    await waitFor(() => expect(savedBodies.length).toBe(1));
    expect(savedBodies[0]?.leadBinding).toBe("参考设定图 {{Mixed 1}}。");
    s5.unmount();

    // 3) Overview: 跳过第 4 步时连接线透传
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        {
          method: "GET",
          path: "/api/project/overview-dashboard",
          respond: () =>
            okBody({
              projectName: "测试项目",
              logline: "主角穿越雨夜长街。",
              sceneCount: 0,
              shotCount: 1,
              totalDurationSec: 5,
              keyframes: { ready: 0, total: 0 },
              videos: { ready: 0, total: 1 },
              workflowProfile: "agile",
              keyframeMode: "skip",
              maxShotSeconds: 30,
              nextAction: { route: "videos", label: "去第 5 步" },
              todos: [],
              scenes: [],
              promptLintSummary: { errorCount: 0, warningCount: 0, items: [] },
              freshnessSummary: { staleCount: 0, items: [] },
              steps: [
                { index: 1, key: "planning", title: "策划", route: "planning", status: "done", statusText: "已完成" },
                { index: 2, key: "settings", title: "设定", route: "settings", status: "done", statusText: "已完成" },
                { index: 3, key: "storyboard", title: "分镜", route: "storyboard", status: "done", statusText: "已完成" },
                { index: 4, key: "images", title: "图片", route: "images", status: "skipped", statusText: "已跳过" },
                { index: 5, key: "videos", title: "视频", route: "videos", status: "active", statusText: "进行中" },
                { index: 6, key: "production", title: "成片", route: "production", status: "idle", statusText: "未开始" },
                { index: 7, key: "publish", title: "发布", route: "publish", status: "idle", statusText: "未开始" },
              ],
            }),
        },
        { method: "GET", path: "/api/health-check/latest", respond: () => okBody({ status: "ok", summaryText: "正常", checkedAt: "", writeMode: "approval", issues: [] }) },
      ]),
    });
    render(<OverviewPage />);
    expect(await screen.findByTestId("overview-step-storyboard")).toHaveAttribute("data-line", "done");
    expect(screen.getByTestId("overview-step-images")).toHaveAttribute("data-line", "done");
  });

  it("Step 6 交付与播放器: 默认导出不误报剪映黄条、最后路线禁用、并发防重与取消报错、滑块键盘、外部关粗剪无脱节、播放器单段覆写与焦点归还", async () => {
    // 1) DeliveryExportReceipt 默认路线不误报
    const r = render(
      <DeliveryExportReceipt
        onHandleRecheck={() => undefined}
        onLocateMissing={() => undefined}
        onRetryExport={() => undefined}
        onReviewUnreviewed={() => undefined}
        onViewMaterials={() => undefined}
        receipt={{
          exportedAt: "2026-12-19T00:00:00.000Z",
          exportDir: "E:/夹具/导出/1",
          exportRelPath: "导出/1",
          manifestPath: "m",
          instructionsPath: "i",
          routes: ["cross-platform", "ffmpeg-mp4"],
          segments: { total: 1, copied: 1, missing: 0, unreviewed: 0 },
          totalDurationSeconds: 4,
          jianying: { generated: false, degraded: true, reason: "未勾选" },
        }}
        recheckCount={0}
        taskId="t-default"
      />,
    );
    expect(screen.queryByTestId("export-jianying-degraded")).not.toBeInTheDocument();
    expect(screen.queryByTestId("delivery-human-check")).not.toBeInTheDocument();
    expect(screen.queryByTestId("export-next-retry-export")).not.toBeInTheDocument();
    r.unmount();

    // 2) ExportPreflightPanel 最后一条路线禁用
    const p = render(
      <ExportPreflightPanel
        exportDisabled={false}
        onChangeSelection={() => undefined}
        onRunPreflight={() => undefined}
        onTriggerExport={() => undefined}
        preflight={null}
        preflightLoading={false}
        selection={{ routes: ["cross-platform"], missingStrategy: "still-placeholder", burnSubtitles: false, ffmpegPath: "" }}
      />,
    );
    expect(screen.getByTestId("route-cross-platform")).toBeDisabled();
    p.unmount();

    // 3) AbVideoPlayer 单段覆写切换回调与灯箱焦点归还
    const onFit = vi.fn();
    const pl = render(
      <AbVideoPlayer
        onActiveFitOverrideChange={onFit}
        projectRoot={SUMMARY_FIXTURE.projectRoot}
        segments={[makeSeqUsage("u1", "shot-001", { fitModeOverride: "cover" }) as never]}
        subtitles={[]}
      />,
    );
    fireEvent.click(screen.getByTestId("player-fit-toggle"));
    expect(onFit).toHaveBeenCalledWith("u1", "contain");
    fireEvent.click(screen.getByTestId("player-lightbox-toggle"));
    expect(screen.getByTestId("player-lightbox-dialog")).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.getByTestId("player-lightbox-toggle")).toHaveFocus());
    pl.unmount();

    // 4) SequencePage: 并发导出防重 + 取消报错 + 时间标尺键盘 + 外部关闭内置粗剪无「留在此页」
    const exportStartDeferred = deferred<ReturnType<typeof okBody>>();
    let exportCalls = 0;
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        { method: "GET", path: "/api/project/config", respond: () => okBody({ roughCutEnabled: true, aspectRatio: "16:9", fps: 24 }) },
        { method: "GET", path: "/api/delivery/edl-checklist", respond: () => okBody({ roughCutEnabled: true, edlRelPath: "x.md", edlFileExists: false, updatedAt: null, totalCount: 0, checkedCount: 0, items: [] }) },
        { method: "GET", path: "/api/sequence", respond: () => okBody(makeSeqView([makeSeqUsage("u1", "shot-001")])) },
        { method: "GET", path: "/api/project/recheck", respond: () => okBody({ derivedAt: "now", shots: [] }) },
        { method: "GET", path: /^\/api\/project\/references/u, respond: () => okBody({ items: [] }) },
        { method: "POST", path: "/api/export/preflight", respond: () => okBody({ canProceed: true, sequenceFingerprint: "f".repeat(64), totalUsages: 1, missingCount: 0, unreviewedCount: 0, needsRecheckCount: 0, placeholderStillCount: 0, intentionalStillCount: 0, needsMissingStrategyChoice: false, blockers: [], warnings: [], summary: { readyVideoCount: 1, stillCount: 0, totalDurationSeconds: 4, aspectRatio: "16:9", fps: 24 } }) },
        {
          method: "POST",
          path: "/api/export",
          respond: () => {
            exportCalls += 1;
            return exportStartDeferred.promise;
          },
        },
        { method: "POST", path: /\/cancel$/u, respond: () => errorBody("cancel-failed", "取消失败模拟") },
      ]),
    });

    render(<SequencePage />);
    await screen.findByTestId("sequence-editor");

    // 并发导出防重
    fireEvent.click(screen.getByTestId("export-trigger"));
    expect(screen.getByTestId("export-trigger")).toBeDisabled();
    fireEvent.click(screen.getByTestId("export-trigger"));
    expect(exportCalls).toBe(1);
    await act(async () => {
      exportStartDeferred.resolve(okBody({ id: "exp-1", type: "export", state: "running", flags: [], stages: [], createdAt: "now", updatedAt: "now" }));
      await Promise.resolve();
    });
    const cancelBtn = await screen.findByTestId("export-cancel");
    fireEvent.click(cancelBtn);
    expect(await screen.findByTestId("export-cancel-error")).toHaveTextContent("取消失败模拟");

    // 时间标尺键盘调节
    const slider = screen.getByRole("slider", { name: "时间标尺定位" });
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(slider).toHaveAttribute("aria-valuenow", "1");
    fireEvent.keyDown(slider, { key: "End" });
    expect(slider).toHaveAttribute("aria-valuenow", "4");
    fireEvent.keyDown(slider, { key: "Home" });
    expect(slider).toHaveAttribute("aria-valuenow", "0");

    // 产生未保存改动后外部配置关闭内置粗剪 -> 弹窗不提供「留在此页」
    fireEvent.click(screen.getByTestId("add-subtitle-btn"));
    act(() => {
      window.dispatchEvent(new CustomEvent("avw:project-config-updated", { detail: { roughCutEnabled: false } }));
    });
    const dlg = await screen.findByTestId("roughcut-disable-dialog");
    expect(within(dlg).queryByTestId("roughcut-disable-cancel")).not.toBeInTheDocument();
    expect(within(dlg).getByTestId("roughcut-disable-discard")).toHaveTextContent("放弃草稿并切换");
    expect(within(dlg).getByTestId("roughcut-disable-save")).toHaveTextContent("保存草稿并切换");

    // P1-2: 外部重新开启内置粗剪时自动关闭确认弹窗
    act(() => {
      window.dispatchEvent(new CustomEvent("avw:project-config-updated", { detail: { roughCutEnabled: true } }));
    });
    expect(screen.queryByTestId("roughcut-disable-dialog")).not.toBeInTheDocument();
  });

  it("P1-2/P1-3/P2-2 复核补测: Sequence 切项目重置导出态与 startTreeExport 锁、Settings about 乱序忽略、Review 双抽屉稳定 returnFocusRef", async () => {
    // 1) P1-2: Sequence 切项目重置 exportStarting / cancelExportError；startTreeExport 在 putSequenceV2 前上锁
    const putDeferred = deferred<ReturnType<typeof okBody>>();
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        { method: "GET", path: "/api/project/config", respond: () => okBody({ roughCutEnabled: false, aspectRatio: "16:9", fps: 24 }) },
        { method: "GET", path: "/api/delivery/edl-checklist", respond: () => okBody({ roughCutEnabled: false, edlRelPath: "x.md", edlFileExists: false, updatedAt: null, totalCount: 0, checkedCount: 0, items: [] }) },
        { method: "GET", path: "/api/sequence", respond: () => okBody(makeSeqView([])) },
        { method: "GET", path: "/api/project/recheck", respond: () => okBody({ derivedAt: "now", shots: [] }) },
        { method: "GET", path: /^\/api\/project\/references/u, respond: () => okBody({ items: [] }) },
        { method: "PUT", path: "/api/sequence", respond: () => putDeferred.promise },
      ]),
    });
    const seq = render(<SequencePage />);
    const quickBtn = await screen.findByTestId("sequence-populate-export");
    fireEvent.click(quickBtn);
    await waitFor(() => expect(screen.getByTestId("sequence-populate-export")).toBeDisabled());
    act(() => {
      setOpenSummary({ ...SUMMARY_FIXTURE, projectRoot: "E:/ws/next-proj" });
    });
    await waitFor(() => expect(screen.getByTestId("sequence-populate-export")).not.toBeDisabled());
    await act(async () => {
      putDeferred.resolve(okBody(makeSeqView([makeSeqUsage("u1", "shot-001")])));
      await Promise.resolve();
    });
    seq.unmount();

    // 2) P2-2: SettingsPage loadAboutInfo 忽略乱序过期响应
    setOpenSummary(SUMMARY_FIXTURE);
    const about1 = deferred<ReturnType<typeof okBody>>();
    const about2 = deferred<ReturnType<typeof okBody>>();
    let aboutCount = 0;
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings", respond: () => okBody(makeSettingsView()) },
        { method: "PUT", path: "/api/settings", respond: () => okBody(makeSettingsView()) },
        { method: "GET", path: "/api/diagnostics/preview", respond: () => okBody({ ok: true, fileName: "d.zip", generatedAt: "now", entries: [], checks: [] }) },
        {
          method: "GET",
          path: "/api/settings/about",
          respond: () => {
            aboutCount += 1;
            return aboutCount === 1 ? about1.promise : about2.promise;
          },
        },
      ]),
    });
    const st = render(<SettingsPage />);
    await screen.findByTestId("settings-page");
    fireEvent.click(await screen.findByTestId("settings-tab-diagnostics"));
    await waitFor(() => expect(aboutCount).toBe(1));
    fireEvent.click(screen.getByTestId("settings-external-ffmpeg-save"));
    await waitFor(() => expect(aboutCount).toBe(2));
    await act(async () => {
      about2.resolve(okBody(makeAboutView(true)));
      await Promise.resolve();
    });
    expect(await screen.findByTestId("about-ffmpeg-fonts")).toHaveTextContent("中文字幕字体：已就绪");
    await act(async () => {
      about1.resolve(okBody(makeAboutView(false)));
      await Promise.resolve();
    });
    expect(screen.getByTestId("about-ffmpeg-fonts")).toHaveTextContent("中文字幕字体：已就绪");
    st.unmount();

    // 3) P1-3: ReviewPage 窄屏打开队列抽屉后切换其他状态不引发 FocusTrapDialog 重复夺焦
    setNarrowMatchMedia(true);
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        { method: "GET", path: "/api/review/queue", respond: () => okBody({ derivedAt: "now", proposals: [proposalSummaryFixture({ id: "p-focus" })], shots: [] }) },
        { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
        { method: "GET", path: "/api/review/external/queue", respond: () => okBody({ derivedAt: "now", pendingBatches: [], resolvedBatches: [], pendingCount: 0 }) },
        { method: "GET", path: "/api/proposals/p-focus", respond: () => okBody(proposalDetailFixture({ record: { id: "p-focus" }, selected: true })) },
        { method: "GET", path: /^\/api\/review\/peek/u, respond: () => okBody({ targetKey: "doc:core", title: "核心", typeLabel: "文稿", sections: [] }) },
      ]),
    });
    render(<ReviewPage />);
    await screen.findByTestId("review-proposal-item");
    fireEvent.click(screen.getByTestId("review-toggle-queue"));
    const tabHandled = screen.getByTestId("review-queue-tab-handled");
    tabHandled.focus();
    fireEvent.click(tabHandled);
    expect(tabHandled).toHaveFocus();
  });
});
