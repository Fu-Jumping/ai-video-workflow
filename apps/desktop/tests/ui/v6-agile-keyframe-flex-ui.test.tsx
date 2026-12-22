// @vitest-environment jsdom
// D63 敏捷直出视频与关键帧灵活性改造 —— Wave 2 桌面前端 UI 专项测试
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GenerationDispatchModal } from "../../src/ui/components/extensions/generation-dispatch-modal.js";
import type { GenerationExtensionStatusView } from "../../src/ui/lib/generation-extension-client.js";
import type { OverviewDashboardData } from "../../src/ui/lib/overview-generation-client.js";
import type { ProjectConfigView } from "../../src/ui/lib/project-config-client.js";
import type { Step4WorkspaceView, Step5WorkspaceView } from "../../src/ui/lib/prompt-client.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { computeStepProgress, SHELL_STATUS_REFRESH_EVENT } from "../../src/ui/lib/shell-status.js";
import type { StoryboardReviewView, StoryboardShotView } from "../../src/ui/lib/workbench-contracts.js";
import { OpenProjectPage } from "../../src/ui/pages/open-project-page.js";
import { OverviewPage } from "../../src/ui/pages/overview-page.js";
import { ProjectConfigModal } from "../../src/ui/pages/project-config-modal.js";
import { ImagesWorkspace } from "../../src/ui/pages/steps/images-workspace.js";
import { StoryboardWorkspace } from "../../src/ui/pages/steps/storyboard-workspace.js";
import { VideosWorkspace } from "../../src/ui/pages/steps/videos-workspace.js";
import { SUMMARY_FIXTURE, installDesktopStub, okBody, resetUiState, routingApiRequest } from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

const FIXTURE_ROOT = "/fixture/agile-demo";
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

function makeConfig(overrides: Partial<ProjectConfigView> = {}): ProjectConfigView {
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
    videoStyleLimit: "写实",
    videoNoMusic: true,
    videoNoSubtitle: true,
    videoKeepAmbient: true,
    videoIncludeSegDuration: false,
    pricingUpdatedAt: "2026-12-01",
    overrides: {
      totalShots: 2,
      imageModelOverrides: 0,
      videoModelOverrides: 0,
      imageAvoidOverrides: 0,
      videoStyleOverrides: 0,
    },
    ...overrides,
  };
}

function makeDashboard(overrides: Partial<OverviewDashboardData> = {}): OverviewDashboardData {
  return {
    projectName: "敏捷测试片",
    logline: "主角穿越雨夜长街。",
    sceneCount: 1,
    shotCount: 1,
    totalDurationSec: 5,
    keyframes: { ready: 0, total: 0 },
    videos: { ready: 1, total: 1 },
    workflowProfile: "agile",
    keyframeMode: "skip",
    maxShotSeconds: 30,
    nextAction: { route: "videos", label: "去第 5 步" },
    todos: [],
    steps: [
      { index: 1, key: "planning", title: "策划与剧本", status: "done", statusText: "已完成", route: "planning" },
      { index: 2, key: "settings", title: "世界设定", status: "done", statusText: "已完成", route: "settings" },
      { index: 3, key: "storyboard", title: "分镜与镜头", status: "done", statusText: "已完成", route: "storyboard" },
      { index: 4, key: "images", title: "关键帧生成", status: "skipped", statusText: "已跳过", route: "images" },
      { index: 5, key: "videos", title: "视频生成", status: "active", statusText: "进行中", route: "videos" },
      { index: 6, key: "production", title: "成片制作与导出", status: "idle", statusText: "未开始", route: "production" },
      { index: 7, key: "publish", title: "发布物料", status: "idle", statusText: "未开始", route: "publish" },
    ],
    scenes: [
      {
        sceneId: "scene-001",
        number: 1,
        title: "雨夜长街",
        readyUnits: 1,
        totalUnits: 1,
        readyPct: 100,
        shots: [
          { shotId: "shot-001", number: 1, shotNumberLabel: "01", name: "推门入巷", durationSec: 5, kf: "skipped", vid: "ok", todoCount: 0 },
        ],
      },
    ],
    promptLintSummary: { errorCount: 0, warningCount: 0, items: [] },
    freshnessSummary: { staleCount: 0, items: [] },
    ...overrides,
  };
}

function makeStoryboardShot(overrides: Partial<StoryboardShotView> = {}): StoryboardShotView {
  return {
    shotId: "shot-001",
    shotNumberLabel: "01",
    sceneId: "scene-001",
    groupId: "group-001",
    name: "推门入巷",
    title: "# 镜头 001：推门入巷",
    summaryRelPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md",
    summarySha256: SHA_A,
    sceneOverviewRelPath: "03_分镜与镜头/场-001/00_场总览.md",
    sceneOverviewSha256: SHA_A,
    groupOverviewRelPath: "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md",
    groupOverviewSha256: SHA_A,
    status: "complete",
    introduction: "林澈推门。",
    introductionSource: "block",
    targetDuration: "5 秒",
    duration: { seconds: 5, total: 5, complete: true, missingCount: 0, limit: 30, overBy: 0, targetSeconds: 5, source: "segments" },
    segments: [
      {
        number: 1,
        relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
        sha256: SHA_B,
        title: "分镜-01",
        name: "第 1 段",
        fields: {
          shotSize: "中景",
          camera: "平视",
          action: "林澈推开木门。",
          movementType: "推进",
          movement: "缓缓推进",
          sound: "雨声",
          durationSeconds: 5,
        },
        durationSeconds: 5,
        videoPrompt: "林澈推开木门。",
        keyframes: [],
        candidateKeyframe: null,
        candidates: [],
        notes: [],
      },
    ],
    script: null,
    referenceTokens: [],
    referenceCategories: [
      { category: "character", label: "人物", items: [], matchedCount: 0 },
      { category: "scene", label: "场景", items: [], matchedCount: 0 },
      { category: "prop", label: "道具", items: [], matchedCount: 0 },
      { category: "style", label: "风格", items: [], matchedCount: 0 },
    ],
    settingReferences: [],
    keyframeSkipped: true,
    boundSettingPreviews: [
      {
        id: "char-001",
        title: "林澈三视图",
        category: "character",
        relativePath: "_媒体/人物/char-001.png",
        fileFound: true,
      },
    ],
    imagePromptFiles: [],
    notes: [],
    ...overrides,
  };
}

function makeStep4Workspace(mode: "all" | "on_demand" | "skip", keyframes: Step4WorkspaceView["shots"][number]["keyframes"]): Step4WorkspaceView {
  return {
    projectRoot: FIXTURE_ROOT,
    projectName: "敏捷测试片",
    aspectRatio: "16:9",
    styleMode: "text",
    styleModeNotice: "文字定风",
    turnaroundKeepWhiteBg: true,
    projectDefaultAvoidTerms: ["水印"],
    defaultImageModelKey: "lib-image-2.6-s",
    defaultImagePlatform: "gpt-image-2",
    defaultImageSettings: {},
    pricingUpdatedAt: "2026-12-01",
    workflowProfile: mode === "skip" ? "agile" : "standard",
    keyframeMode: mode,
    maxShotSeconds: 30,
    libraryItems: [],
    shots: [
      {
        shotId: "shot-001",
        shotNumberLabel: "01",
        sceneId: "scene-001",
        groupId: "group-001",
        displayName: "推门入巷",
        activeKeyframeId: keyframes[0]?.id ?? "keyframe-01",
        keyframeSkipped: keyframes.length === 0,
        isOverridden: false,
        recheckReasons: [],
        keyframes,
      },
    ],
  };
}

function makeStep4Kf(hasCandidate = false): Step4WorkspaceView["shots"][number]["keyframes"][number] {
  return {
    id: "keyframe-01",
    no: "01",
    segmentNumber: 1,
    moment: "推门瞬间",
    relPath: "04_关键帧生成/00_图片发片提示词总单.md#shot-001-keyframe-01",
    mediaDirRelPath: "04_关键帧生成/场-001/镜头组-001/镜头-001",
    fileExists: true,
    isCustomAdded: false,
    syncState: "auto",
    autoUpdatedFromUpstream: false,
    fileSha256: SHA_A,
    storedBaseSha256: SHA_A,
    upstreamBaseSha256: SHA_A,
    modelKey: "lib-image-2.6-s",
    modeType: "text2image",
    platform: "gpt-image-2",
    params: { ratio: "16:9" },
    validCounts: [1],
    ruleNotices: [],
    modelValidation: { valid: true },
    isOverridden: false,
    recheckReasons: [],
    avoidMode: "inherit",
    avoidTerms: [],
    avoidTermsEn: [],
    projectDefaultAvoidTerms: ["水印"],
    turnaroundKeepWhiteBg: true,
    referenceOrder: [],
    unlinkedRefs: [],
    leadText: "中景",
    visualBody: "林澈推开木门。",
    avoidTail: "水印",
    assembledPrompt: "中景，林澈推开木门。",
    upstreamText: "林澈推开木门。",
    manualText: "林澈推开木门。",
    wordCount: 9,
    warnings: [],
    candidates: hasCandidate
      ? [
          {
            identityKey: "keyframe:shot-001/keyframe-01",
            categoryLabel: "关键帧",
            objectId: "shot-001",
            purpose: "keyframe-01",
            displayName: "keyframe-01",
            version: 1,
            candidate: 1,
            fileName: "kf-01.png",
            relativePath: "_媒体/关键帧/kf-01.png",
            fileFound: true,
            humanState: "waiting",
            humanStateLabel: "未审",
            reviewStatusLabel: "未审",
            selected: true,
          },
        ]
      : [],
  };
}

function makeStep5Workspace(gate: Step5WorkspaceView["shots"][number]["keyframeGate"], keyframeMode: "all" | "on_demand" | "skip" = "on_demand"): Step5WorkspaceView {
  return {
    projectRoot: FIXTURE_ROOT,
    projectName: "敏捷测试片",
    aspectRatio: "16:9",
    styleMode: "text",
    styleModeNotice: "文字定风",
    defaultVideoModelKey: "star-video2.5",
    defaultVideoSettings: {},
    projectDefaultStyleLimit: "写实",
    projectDefaultSoundConstraints: { keepAmbient: true, noMusic: true, noSubtitle: true },
    projectDefaultIncludeSegmentDuration: false,
    pricingUpdatedAt: "2026-12-01",
    workflowProfile: keyframeMode === "skip" ? "agile" : "standard",
    keyframeMode,
    maxShotSeconds: 30,
    libraryItems: [],
    shots: [
      {
        shotId: "shot-001",
        shotNumberLabel: "01",
        sceneId: "scene-001",
        groupId: "group-001",
        displayName: "推门入巷",
        relPath: "05_视频生成/00_视频发片提示词总单.md#shot-001",
        mediaDirRelPath: "05_视频生成/场-001/镜头组-001/镜头-001",
        fileExists: true,
        keyframeSkipped: gate.total === 0,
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
        styleLimit: "写实",
        projectDefaultStyleLimit: "写实",
        soundConstraints: { keepAmbient: true, noMusic: true, noSubtitle: true },
        soundConflicts: [],
        strippedImageFlags: [],
        referenceOrder: [],
        unlinkedRefs: [],
        leadBinding: "参考图",
        overviewTask: "推门",
        segments: [{ storyboardId: "sb-1", number: 1, durationSeconds: 5, rawText: "林澈推门。", renderedText: "林澈推门。" }],
        tailStyle: "写实。",
        assembledPrompt: "林澈推门。",
        upstreamText: "林澈推门。",
        manualText: "林澈推门。",
        wordCount: 5,
        warnings: [],
        keyframeGate: gate,
        transitionFrames: [],
        candidates: [],
      },
    ],
  };
}

beforeEach(() => {
  resetUiState();
  installZeroExternalProbe();
  setOpenSummary({ ...SUMMARY_FIXTURE, projectRoot: FIXTURE_ROOT });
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

describe("D63 Wave 2 · 新建项目与项目配置弹窗", () => {
  it("新建作品弹窗默认预选标准+按需出图，切换后透传 payload，关闭重开复位", async () => {
    const user = userEvent.setup();
    const api = vi.fn(async (method: string, path: string) => {
      if (method === "POST" && path === "/api/project/create") {
        return okBody({ ...SUMMARY_FIXTURE, projectRoot: FIXTURE_ROOT });
      }
      return okBody({ items: [] });
    });
    installDesktopStub({
      apiRequest: api,
      selectDirectory: vi.fn(async () => FIXTURE_ROOT),
    });
    render(<OpenProjectPage />);

    await user.click(screen.getByTestId("open-create-modal"));
    const kfGroup = screen.getByTestId("create-keyframe-mode");
    const wfGroup = screen.getByTestId("create-workflow-profile");
    expect(within(kfGroup).getByRole("radio", { name: "按需出图" })).toHaveAttribute("aria-checked", "true");
    expect(within(wfGroup).getByRole("radio", { name: "标准" })).toHaveAttribute("aria-checked", "true");

    await user.click(within(kfGroup).getByRole("radio", { name: "跳过直出" }));
    await user.click(within(wfGroup).getByRole("radio", { name: "敏捷" }));
    expect(within(kfGroup).getByRole("radio", { name: "跳过直出" })).toHaveAttribute("aria-checked", "true");
    expect(within(wfGroup).getByRole("radio", { name: "敏捷" })).toHaveAttribute("aria-checked", "true");

    // 关闭重开应复位默认值
    await user.click(screen.getByRole("button", { name: "取消" }));
    await user.click(screen.getByTestId("open-create-modal"));
    expect(within(screen.getByTestId("create-keyframe-mode")).getByRole("radio", { name: "按需出图" })).toHaveAttribute("aria-checked", "true");
    expect(within(screen.getByTestId("create-workflow-profile")).getByRole("radio", { name: "标准" })).toHaveAttribute("aria-checked", "true");

    // 再次切换并提交
    await user.click(within(screen.getByTestId("create-keyframe-mode")).getByRole("radio", { name: "逐镜出图" }));
    await user.click(within(screen.getByTestId("create-workflow-profile")).getByRole("radio", { name: "敏捷" }));
    await user.click(screen.getByTestId("create-project-button"));

    await waitFor(() => {
      expect(api).toHaveBeenCalledWith("POST", "/api/project/create", {
        path: FIXTURE_ROOT,
        starterMode: "idea",
        workflowProfile: "agile",
        keyframeMode: "all",
      });
    });
  });

  it("项目配置弹窗支持修改保存 workflowProfile 与 keyframeMode，并派发更新事件及刷新壳层状态", async () => {
    const savedBodies: Array<Record<string, unknown>> = [];
    const api = routingApiRequest([
      { method: "GET", path: "/api/project/config", respond: () => okBody(makeConfig()) },
      {
        method: "PUT",
        path: "/api/project/config",
        respond: (_m, _p, body) => {
          const payload = body as Record<string, unknown>;
          savedBodies.push(payload);
          return okBody(
            makeConfig({
              workflowProfile: payload.workflowProfile as "standard" | "agile",
              keyframeMode: payload.keyframeMode as "all" | "on_demand" | "skip",
            }),
          );
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });

    const onConfigEvent = vi.fn();
    const onShellRefresh = vi.fn();
    window.addEventListener("avw:project-config-updated", onConfigEvent);
    window.addEventListener(SHELL_STATUS_REFRESH_EVENT, onShellRefresh);
    try {
      render(<ProjectConfigModal onClose={vi.fn()} />);
      const wfSelect = await screen.findByTestId("project-config-workflow-profile");
      const kfSelect = screen.getByTestId("project-config-keyframe-mode");
      expect(wfSelect).toHaveValue("standard");
      expect(kfSelect).toHaveValue("on_demand");

      fireEvent.change(wfSelect, { target: { value: "agile" } });
      fireEvent.change(kfSelect, { target: { value: "skip" } });
      fireEvent.click(screen.getByTestId("project-config-save"));

      await waitFor(() => expect(savedBodies).toHaveLength(1));
      expect(savedBodies[0]?.workflowProfile).toBe("agile");
      expect(savedBodies[0]?.keyframeMode).toBe("skip");
      expect(onConfigEvent).toHaveBeenCalledTimes(1);
      expect(onShellRefresh).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("avw:project-config-updated", onConfigEvent);
      window.removeEventListener(SHELL_STATUS_REFRESH_EVENT, onShellRefresh);
    }
  });
});

describe("D63 Wave 2 · 底部导航条 skipped 状态与总览页模式胶囊", () => {
  it("computeStepProgress 在 step4Skipped 或 skip 模式 0 帧时返回 skipped 与对应悬浮提示", () => {
    const skipRes = computeStepProgress({
      projectName: "测试",
      logline: "",
      currentStep: "05_视频生成",
      shotCount: 1,
      workflowProfile: "agile",
      keyframeMode: "skip",
      step4Skipped: true,
    });
    expect(skipRes.images.state).toBe("skipped");
    expect(skipRes.images.tooltip).toBe("关键帧生成（已跳过 · 直出视频）");

    const onDemandRes = computeStepProgress({
      projectName: "测试",
      logline: "",
      currentStep: "05_视频生成",
      shotCount: 1,
      workflowProfile: "standard",
      keyframeMode: "on_demand",
      step4Skipped: true,
    });
    expect(onDemandRes.images.state).toBe("skipped");
    expect(onDemandRes.images.tooltip).toBe("关键帧生成（按需 · 可跳过）");
  });

  it("总览页渲染 skipped 步骤态、skipped 灯态与可点击模式按钮（点击跳项目配置 specs）", async () => {
    const api = routingApiRequest([
      { method: "GET", path: "/api/project/overview-dashboard", respond: () => okBody(makeDashboard()) },
      { method: "GET", path: "/api/health-check/latest", respond: () => okBody({ status: "ok", summaryText: "正常", checkedAt: "", writeMode: "approval", issues: [] }) },
    ]);
    installDesktopStub({ apiRequest: api });
    render(<OverviewPage />);

    const step4 = await screen.findByTestId("overview-step-images");
    expect(step4).toHaveAttribute("data-state", "skipped");
    expect(step4).toHaveTextContent("已跳过");

    const kfLamp = screen.getByTestId("shot-kf-lamp-shot-001");
    expect(kfLamp).toHaveClass("media-ico--skipped");
    expect(kfLamp).toHaveAttribute("aria-label", "关键帧：已跳过");

    const modeBtn = screen.getByTestId("overview-workflow-summary");
    expect(modeBtn.tagName).toBe("BUTTON");
    expect(modeBtn).toHaveAttribute("aria-label", "修改流程与关键帧策略");
    fireEvent.click(modeBtn);
    await waitFor(() => expect(window.location.hash).toContain("project-config"));
    expect(window.location.hash).toContain("tab=specs");
  });
});

describe("D63 Wave 2 · 第 3 步分镜右栏自适应", () => {
  it("0 关键帧镜头显示「直出参考」卡、绑定设定图缩略图、「直出视频」状态及补关键帧/去生视频按钮", async () => {
    const shot = makeStoryboardShot({ keyframeSkipped: true });
    const review: StoryboardReviewView = {
      projectRoot: FIXTURE_ROOT,
      projectName: "敏捷测试片",
      mode: "content-tree",
      scenes: [{ sceneId: "scene-001", name: "雨夜长街", overviewRelPath: "03_分镜与镜头/场-001/00_场总览.md", groupCount: 1, pendingCount: 0, groups: [{ groupId: "group-001", sceneId: "scene-001", name: "组 1", overviewRelPath: "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md", shotCount: 1, pendingCount: 0, shots: [shot] }] }],
      shotCount: 1,
      segmentCount: 1,
      overallPending: 0,
      warnings: [],
      generatedAt: "2026-12-19T00:00:00.000Z",
    };
    const toggleSpy = vi.fn((_body: unknown) => okBody(makeStep4Workspace("on_demand", [makeStep4Kf()]).shots[0]!));
    const api = routingApiRequest([
      { method: "GET", path: "/api/project/storyboard", respond: () => okBody(review) },
      { method: "GET", path: /^\/api\/project\/documents\?step=storyboard/u, respond: () => okBody({ documents: [] }) },
      { method: "GET", path: "/api/drafts", respond: () => okBody({ schemaVersion: 1, revision: 0, updatedAt: "", drafts: [] }) },
      { method: "POST", path: "/api/project/prompts/step4/keyframes/toggle-shot", respond: (_m, _p, body) => { toggleSpy(body); return okBody(makeStep4Workspace("on_demand", [makeStep4Kf()]).shots[0]!); } },
    ]);
    installDesktopStub({ apiRequest: api });
    render(<StoryboardWorkspace projectRoot={FIXTURE_ROOT} />);

    expect(await screen.findByTestId("storyboard-direct-ref-card")).toBeInTheDocument();
    expect(screen.getByTestId("storyboard-direct-ref-char-001")).toHaveTextContent("林澈三视图");
    expect(screen.getByTestId("storyboard-preview-status")).toHaveTextContent("直出视频");

    fireEvent.click(screen.getByTestId("storyboard-enable-keyframe"));
    await waitFor(() => expect(toggleSpy).toHaveBeenCalledWith({ shotId: "shot-001", action: "enable", segmentNumber: 1 }));
    expect(screen.getByTestId("storyboard-goto-video")).toBeInTheDocument();
  });

  it("有关键帧且存在候选图时点「跳过出图」触发二次确认提示，确认后才发 skip 请求", async () => {
    const shot = makeStoryboardShot({
      keyframeSkipped: false,
      segments: [
        {
          number: 1,
          relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
          sha256: SHA_B,
          title: "分镜-01",
          name: "第 1 段",
          fields: { shotSize: "中景", camera: "平视", action: "推门。", movementType: "推进", movement: "缓推", sound: "雨声", durationSeconds: 5 },
          durationSeconds: 5,
          videoPrompt: "推门。",
          keyframes: [{ id: "keyframe-01", number: 1, moment: "推门", mappedSegment: 1, prompt: "提示词", copyablePrompt: null }],
          candidateKeyframe: "keyframe-01",
          candidates: [
            {
              identityKey: "keyframe:shot-001/keyframe-01",
              categoryLabel: "关键帧",
              objectId: "shot-001",
              purpose: "keyframe-01",
              displayName: "keyframe-01",
              version: 1,
              candidate: 1,
              fileName: "kf.png",
              fileFound: true,
              humanState: "waiting",
              humanStateLabel: "未审",
              reviewStatusLabel: "未审",
              selected: true,
              matchedKeyframe: "keyframe-01",
            },
          ],
          notes: [],
        },
      ],
    });
    const review: StoryboardReviewView = {
      projectRoot: FIXTURE_ROOT,
      projectName: "敏捷测试片",
      mode: "content-tree",
      scenes: [{ sceneId: "scene-001", name: "雨夜长街", overviewRelPath: "03_分镜与镜头/场-001/00_场总览.md", groupCount: 1, pendingCount: 0, groups: [{ groupId: "group-001", sceneId: "scene-001", name: "组 1", overviewRelPath: "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md", shotCount: 1, pendingCount: 0, shots: [shot] }] }],
      shotCount: 1,
      segmentCount: 1,
      overallPending: 0,
      warnings: [],
      generatedAt: "2026-12-19T00:00:00.000Z",
    };
    const toggleSpy = vi.fn();
    const api = routingApiRequest([
      { method: "GET", path: "/api/project/storyboard", respond: () => okBody(review) },
      { method: "GET", path: /^\/api\/project\/documents\?step=storyboard/u, respond: () => okBody({ documents: [] }) },
      { method: "GET", path: "/api/drafts", respond: () => okBody({ schemaVersion: 1, revision: 0, updatedAt: "", drafts: [] }) },
      { method: "POST", path: "/api/project/prompts/step4/keyframes/toggle-shot", respond: (_m, _p, body) => { toggleSpy(body); return okBody(makeStep4Workspace("on_demand", []).shots[0]!); } },
    ]);
    installDesktopStub({ apiRequest: api });
    render(<StoryboardWorkspace projectRoot={FIXTURE_ROOT} />);

    fireEvent.click(await screen.findByTestId("storyboard-skip-keyframe"));
    expect(toggleSpy).not.toHaveBeenCalled();
    expect(screen.getByTestId("storyboard-skip-confirm-box")).toHaveTextContent("仅移除关键帧任务，历史图片保留在素材库");

    fireEvent.click(screen.getByTestId("storyboard-skip-confirm"));
    await waitFor(() => expect(toggleSpy).toHaveBeenCalledWith({ shotId: "shot-001", action: "skip" }));
  });
});

describe("D63 Wave 2 · 第 4 步放开双边例外", () => {
  it("skip 模式 0 关键帧仍显示「补帧」按钮，点击调用 addKeyframe 并刷新壳层状态", async () => {
    const addSpy = vi.fn();
    const api = routingApiRequest([
      { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody(makeStep4Workspace("skip", [])) },
      { method: "POST", path: "/api/project/prompts/step4/keyframes/add", respond: (_m, _p, body) => { addSpy(body); return okBody(makeStep4Workspace("skip", [makeStep4Kf()]).shots[0]!); } },
    ]);
    installDesktopStub({ apiRequest: api });
    const onShellRefresh = vi.fn();
    window.addEventListener(SHELL_STATUS_REFRESH_EVENT, onShellRefresh);
    try {
      render(<ImagesWorkspace projectRoot={FIXTURE_ROOT} />);
      expect(await screen.findByTestId("step4-keyframe-mode-notice")).toHaveTextContent("可点「补帧」为此镜加图");
      fireEvent.click(screen.getByTestId("add-keyframe-btn"));
      await waitFor(() => expect(addSpy).toHaveBeenCalledTimes(1));
      expect(onShellRefresh).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener(SHELL_STATUS_REFRESH_EVENT, onShellRefresh);
    }
  });

  it("all 模式仅剩 1 张关键帧仍可点「删帧」，有候选图时先弹确认", async () => {
    const deleteSpy = vi.fn();
    const api = routingApiRequest([
      { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody(makeStep4Workspace("all", [makeStep4Kf(true)])) },
      { method: "POST", path: "/api/project/prompts/step4/keyframes/delete", respond: (_m, _p, body) => { deleteSpy(body); return okBody(makeStep4Workspace("all", []).shots[0]!); } },
    ]);
    installDesktopStub({ apiRequest: api });
    render(<ImagesWorkspace projectRoot={FIXTURE_ROOT} />);

    fireEvent.click(await screen.findByTestId("delete-keyframe-btn"));
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(screen.getByTestId("step4-delete-last-confirm")).toHaveTextContent("历史候选图保留在素材库");
    fireEvent.click(screen.getByTestId("step4-delete-last-confirm-btn"));
    await waitFor(() => expect(deleteSpy).toHaveBeenCalledWith({ shotId: "shot-001", keyframeId: "keyframe-01" }));
    expect(await screen.findByTestId("step4-keyframe-mode-notice")).toHaveTextContent("本镜已跳过关键帧");
  });
});

describe("D63 Wave 2 · 第 5 步视频工作台与派发弹窗门禁", () => {
  it("0 关键帧镜头显示「设定图直驱」（不再出现「关键帧就绪」）并提供「补关键帧」按钮", async () => {
    const toggleSpy = vi.fn();
    const api = routingApiRequest([
      { method: "GET", path: "/api/project/prompts/step5", respond: () => okBody(makeStep5Workspace({ passed: true, total: 0, accepted: 0, unreviewedKeyframeIds: [], message: "无关键帧门槛" }, "skip")) },
      { method: "POST", path: "/api/project/prompts/step4/keyframes/toggle-shot", respond: (_m, _p, body) => { toggleSpy(body); return okBody(makeStep4Workspace("skip", [makeStep4Kf()]).shots[0]!); } },
    ]);
    installDesktopStub({ apiRequest: api });
    render(<VideosWorkspace projectRoot={FIXTURE_ROOT} />);

    expect(await screen.findByTestId("step5-direct-drive-chip")).toHaveTextContent("设定图直驱");
    expect(screen.queryByText("关键帧就绪")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("step5-enable-keyframe-btn"));
    await waitFor(() => expect(toggleSpy).toHaveBeenCalledWith({ shotId: "shot-001", action: "enable" }));
  });

  it("未审关键帧警告栏包含「去审图」与「本镜跳过」按钮", async () => {
    const toggleSpy = vi.fn();
    const api = routingApiRequest([
      { method: "GET", path: "/api/project/prompts/step5", respond: () => okBody(makeStep5Workspace({ passed: false, total: 1, accepted: 0, unreviewedKeyframeIds: ["keyframe-01"], message: "有未审关键帧" }, "all")) },
      { method: "POST", path: "/api/project/prompts/step4/keyframes/toggle-shot", respond: (_m, _p, body) => { toggleSpy(body); return okBody(makeStep4Workspace("all", []).shots[0]!); } },
    ]);
    installDesktopStub({ apiRequest: api });
    render(<VideosWorkspace projectRoot={FIXTURE_ROOT} />);

    expect(await screen.findByTestId("step5-gate-warning")).toBeInTheDocument();
    expect(screen.getByTestId("step5-gate-review-btn")).toHaveTextContent("去审图");
    fireEvent.click(screen.getByTestId("step5-gate-skip-btn"));
    expect(toggleSpy).not.toHaveBeenCalled();
    expect(screen.getByTestId("step5-skip-confirm-box")).toHaveTextContent("仅移除关键帧任务，历史图片保留在素材库");
    fireEvent.click(screen.getByTestId("step5-skip-confirm"));
    await waitFor(() => expect(toggleSpy).toHaveBeenCalledWith({ shotId: "shot-001", action: "skip" }));
  });

  it("派发弹窗未审关键帧时默认禁用确认按钮，勾选 skipKeyframeGate 复选框后启用并透传 skipKeyframeGate: true", async () => {
    const dispatchedBodies: Array<Record<string, unknown>> = [];
    const status: GenerationExtensionStatusView = {
      mounted: true,
      available: true,
      providerId: "mock",
      displayName: "模拟模式",
      statusMessage: "模拟模式",
      dreaminaInstalled: false,
      dreaminaVersion: null,
      dreaminaLoggedIn: false,
      dreaminaAccountLabel: null,
      canvas: null,
    };
    const api = routingApiRequest([
      {
        method: "GET",
        path: /^\/api\/extensions\/generation\/models/u,
        respond: () => okBody({
          mounted: true,
          providerId: "mock",
          modality: "video",
          message: "ok",
          items: [{ key: "star-video2.5", name: "Star 2.5", maxRefs: 4, modes: ["text2video"], ratios: ["16:9"], resolutions: ["720P"], durations: [5] }],
        }),
      },
      {
        method: "POST",
        path: "/api/extensions/generation/quote",
        respond: () => okBody({ supported: true, estimatedCredits: 0, creditUnit: "积分", quoteId: "q-1", requiresConfirmation: false }),
      },
      {
        method: "POST",
        path: "/api/extensions/generation/dispatch",
        respond: (_m, _p, body) => {
          dispatchedBodies.push(body as Record<string, unknown>);
          return okBody({ accepted: true, taskId: "task-1", message: "已入队" });
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });

    render(
      <GenerationDispatchModal
        status={status}
        onClose={vi.fn()}
        request={{
          slotId: "step5-video",
          modality: "video",
          category: "video",
          targetId: "shot-001",
          purpose: "视频",
          prompt: "林澈推开木门。",
          modelKey: "star-video2.5",
          aspect: "16:9",
          duration: 5,
          keyframeGate: { passed: false, total: 1, accepted: 0, unreviewedKeyframeIds: ["keyframe-01"] },
        }}
      />,
    );

    const checkbox = await screen.findByTestId("dispatch-skip-keyframe-gate");
    expect(checkbox).not.toBeChecked();
    await waitFor(() => expect(screen.getByTestId("gen-ext-quote-card")).toBeInTheDocument()).catch(() => undefined);

    const confirmBtn = screen.getByTestId("gen-ext-confirm-dispatch");
    expect(confirmBtn).toBeDisabled();

    fireEvent.click(checkbox);
    expect(checkbox).toBeChecked();
    await waitFor(() => expect(confirmBtn).toBeEnabled());

    await act(async () => {
      fireEvent.click(confirmBtn);
    });
    await waitFor(() => expect(dispatchedBodies).toHaveLength(1));
    expect(dispatchedBodies[0]?.skipKeyframeGate).toBe(true);
  });

  it("[P2 #4] 派发弹窗切换请求或修改报价参数时重置 skipKeyframeGateConfirmed", async () => {
    const status: GenerationExtensionStatusView = {
      mounted: true,
      available: true,
      providerId: "mock",
      displayName: "模拟模式",
      statusMessage: "模拟模式",
      dreaminaInstalled: false,
      dreaminaVersion: null,
      dreaminaLoggedIn: false,
      dreaminaAccountLabel: null,
      canvas: null,
    };
    const api = routingApiRequest([
      {
        method: "GET",
        path: /^\/api\/extensions\/generation\/models/u,
        respond: () => okBody({
          mounted: true,
          providerId: "mock",
          modality: "video",
          message: "ok",
          items: [{ key: "star-video2.5", name: "Star 2.5", maxRefs: 4, modes: ["text2video"], ratios: ["16:9"], resolutions: ["720P"], durations: [5] }],
        }),
      },
      {
        method: "POST",
        path: "/api/extensions/generation/quote",
        respond: () => okBody({ supported: true, estimatedCredits: 0, creditUnit: "积分", quoteId: "q-2", requiresConfirmation: false }),
      },
    ]);
    installDesktopStub({ apiRequest: api });

    const baseRequest = {
      slotId: "step5-video" as const,
      modality: "video" as const,
      category: "video" as const,
      targetId: "shot-001",
      purpose: "视频",
      prompt: "林澈推开木门。",
      modelKey: "star-video2.5",
      aspect: "16:9",
      duration: 5,
      keyframeGate: { passed: false, total: 1, accepted: 0, unreviewedKeyframeIds: ["keyframe-01"] },
    };

    const { rerender } = render(
      <GenerationDispatchModal status={status} onClose={vi.fn()} request={baseRequest} />,
    );

    const checkbox = await screen.findByTestId("dispatch-skip-keyframe-gate");
    await waitFor(() =>
      expect(screen.getByTestId("gen-ext-quote-credits")).toHaveTextContent("预计消耗：0 积分（本地模拟）"),
    );
    fireEvent.click(checkbox);
    expect(checkbox).toBeChecked();

    // 修改报价参数（提示词）应重置勾选状态
    fireEvent.change(screen.getByTestId("gen-ext-prompt-input"), { target: { value: "林澈转身离开。" } });
    await waitFor(() => expect(screen.getByTestId("dispatch-skip-keyframe-gate")).not.toBeChecked());

    // 再次勾选后切换 targetId，也应重置勾选状态
    fireEvent.click(screen.getByTestId("dispatch-skip-keyframe-gate"));
    expect(screen.getByTestId("dispatch-skip-keyframe-gate")).toBeChecked();
    rerender(
      <GenerationDispatchModal
        status={status}
        onClose={vi.fn()}
        request={{ ...baseRequest, targetId: "shot-002" }}
      />,
    );
    await waitFor(() => expect(screen.getByTestId("dispatch-skip-keyframe-gate")).not.toBeChecked());
  });

  it("[P2 #7] 第 5 步存在未保存视频提示词草稿时点击「本镜跳过」不丢失草稿并刷新直驱状态", async () => {
    let skipped = false;
    const toggleSpy = vi.fn((_body?: unknown) => {
      skipped = true;
    });
    const api = routingApiRequest([
      {
        method: "GET",
        path: "/api/project/prompts/step5",
        respond: () =>
          okBody(
            makeStep5Workspace(
              skipped
                ? { passed: true, total: 0, accepted: 0, unreviewedKeyframeIds: [], message: "无关键帧门槛" }
                : { passed: false, total: 1, accepted: 0, unreviewedKeyframeIds: ["keyframe-01"], message: "有未审关键帧" },
              "all",
            ),
          ),
      },
      {
        method: "POST",
        path: "/api/project/prompts/step4/keyframes/toggle-shot",
        respond: (_m, _p, body) => {
          toggleSpy(body);
          return okBody(makeStep4Workspace("all", []).shots[0]!);
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });
    render(<VideosWorkspace projectRoot={FIXTURE_ROOT} />);

    await screen.findByTestId("step5-gate-warning");
    const promptTextarea = screen.getByTestId("step5-assembled-prompt") as HTMLTextAreaElement;
    fireEvent.change(promptTextarea, { target: { value: "尚未保存的镜头运动草稿" } });
    expect(promptTextarea.value).toBe("尚未保存的镜头运动草稿");

    fireEvent.click(screen.getByTestId("step5-gate-skip-btn"));
    expect(screen.getByTestId("step5-skip-confirm-box")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("step5-skip-confirm"));
    await waitFor(() => expect(toggleSpy).toHaveBeenCalledWith({ shotId: "shot-001", action: "skip" }));
    expect(await screen.findByTestId("step5-direct-drive-chip")).toHaveTextContent("设定图直驱");
    expect((screen.getByTestId("step5-assembled-prompt") as HTMLTextAreaElement).value).toBe("尚未保存的镜头运动草稿");
  });

  it("[P2 #8a] 第 4 步切换镜头后自动关闭残留的最后关键帧删帧确认条", async () => {
    const baseWs = makeStep4Workspace("all", [makeStep4Kf(true)]);
    const twoShotWs: Step4WorkspaceView = {
      ...baseWs,
      shots: [
        baseWs.shots[0]!,
        {
          ...baseWs.shots[0]!,
          shotId: "shot-002",
          shotNumberLabel: "02",
          displayName: "巷口转身",
          keyframes: [
            {
              ...makeStep4Kf(true),
              relPath: "04_关键帧生成/00_图片发片提示词总单.md#shot-002-keyframe-01",
              mediaDirRelPath: "04_关键帧生成/场-001/镜头组-001/镜头-002",
            },
          ],
        },
      ],
    };
    const api = routingApiRequest([
      { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody(twoShotWs) },
    ]);
    installDesktopStub({ apiRequest: api });
    render(<ImagesWorkspace projectRoot={FIXTURE_ROOT} />);

    fireEvent.click(await screen.findByTestId("delete-keyframe-btn"));
    expect(screen.getByTestId("step4-delete-last-confirm")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /巷口转身/u }));
    await waitFor(() => expect(screen.queryByTestId("step4-delete-last-confirm")).not.toBeInTheDocument());
  });

  it("[P2 #8b] 第 3 步单文件镜头切换分镜段（相同 relPath）后自动关闭跳过确认条", async () => {
    const singleRel = "03_分镜与镜头/场-001/镜头组-001/镜头-001.md";
    const shot = makeStoryboardShot({
      keyframeSkipped: false,
      segments: [
        {
          number: 1,
          relPath: singleRel,
          sha256: SHA_B,
          title: "分镜-01",
          name: "第 1 段",
          fields: { shotSize: "中景", camera: "平视", action: "推门。", movementType: "推进", movement: "缓推", sound: "雨声", durationSeconds: 5 },
          durationSeconds: 5,
          videoPrompt: "推门。",
          keyframes: [{ id: "keyframe-01", number: 1, moment: "推门", mappedSegment: 1, prompt: "提示词", copyablePrompt: null }],
          candidateKeyframe: "keyframe-01",
          candidates: [
            {
              identityKey: "keyframe:shot-001/keyframe-01",
              categoryLabel: "关键帧",
              objectId: "shot-001",
              purpose: "keyframe-01",
              displayName: "keyframe-01",
              version: 1,
              candidate: 1,
              fileName: "kf.png",
              fileFound: true,
              humanState: "waiting",
              humanStateLabel: "未审",
              reviewStatusLabel: "未审",
              selected: true,
              matchedKeyframe: "keyframe-01",
            },
          ],
          notes: [],
        },
        {
          number: 2,
          relPath: singleRel,
          sha256: SHA_B,
          title: "分镜-02",
          name: "第 2 段",
          fields: { shotSize: "近景", camera: "平视", action: "停步。", movementType: "固定", movement: "不动", sound: "雨声", durationSeconds: 5 },
          durationSeconds: 5,
          videoPrompt: "停步。",
          keyframes: [{ id: "keyframe-02", number: 2, moment: "停步", mappedSegment: 2, prompt: "提示词2", copyablePrompt: null }],
          candidateKeyframe: "keyframe-02",
          candidates: [],
          notes: [],
        },
      ],
    });
    const review: StoryboardReviewView = {
      projectRoot: FIXTURE_ROOT,
      projectName: "敏捷测试片",
      mode: "content-tree",
      scenes: [{ sceneId: "scene-001", name: "雨夜长街", overviewRelPath: "03_分镜与镜头/场-001/00_场总览.md", groupCount: 1, pendingCount: 0, groups: [{ groupId: "group-001", sceneId: "scene-001", name: "组 1", overviewRelPath: "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md", shotCount: 1, pendingCount: 0, shots: [shot] }] }],
      shotCount: 1,
      segmentCount: 2,
      overallPending: 0,
      warnings: [],
      generatedAt: "2026-12-19T00:00:00.000Z",
    };
    const api = routingApiRequest([
      { method: "GET", path: "/api/project/storyboard", respond: () => okBody(review) },
      { method: "GET", path: /^\/api\/project\/documents\?step=storyboard/u, respond: () => okBody({ documents: [] }) },
      { method: "GET", path: "/api/drafts", respond: () => okBody({ schemaVersion: 1, revision: 0, updatedAt: "", drafts: [] }) },
    ]);
    installDesktopStub({ apiRequest: api });
    render(<StoryboardWorkspace projectRoot={FIXTURE_ROOT} />);

    fireEvent.click(await screen.findByTestId("storyboard-skip-keyframe"));
    expect(screen.getByTestId("storyboard-skip-confirm-box")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "第 2 段" }));
    await waitFor(() => expect(screen.queryByTestId("storyboard-skip-confirm-box")).not.toBeInTheDocument());
  });

  it("[收口] 第 5 步切项目复位 kfToggleBusy 且切镜/切项目丢弃过期 toggleShotKeyframes 回执", async () => {
    let resolveToggle: ((value: unknown) => void) | null = null;
    let step5Calls = 0;
    let currentRoot = FIXTURE_ROOT;
    const secondRoot = "/fixture/agile-demo-b";
    const makeTwoShotWs = (root: string): Step5WorkspaceView => {
      const base = makeStep5Workspace(
        { passed: false, total: 1, accepted: 0, unreviewedKeyframeIds: ["keyframe-01"], message: "有未审关键帧" },
        "all",
      );
      return {
        ...base,
        projectRoot: root,
        shots: [
          base.shots[0]!,
          {
            ...base.shots[0]!,
            shotId: "shot-002",
            shotNumberLabel: "02",
            displayName: "巷口转身",
            relPath: "05_视频生成/00_视频发片提示词总单.md#shot-002",
            mediaDirRelPath: "05_视频生成/场-001/镜头组-001/镜头-002",
          },
        ],
      };
    };
    const api = vi.fn(async (method: string, reqPath: string) => {
      if (method === "GET" && reqPath === "/api/project/prompts/step5") {
        step5Calls += 1;
        return okBody(makeTwoShotWs(currentRoot));
      }
      if (method === "POST" && reqPath === "/api/project/prompts/step4/keyframes/toggle-shot") {
        return await new Promise((resolve) => {
          resolveToggle = resolve;
        });
      }
      return okBody({});
    });
    installDesktopStub({ apiRequest: api });

    // 场景 1：切镜头后过期 toggle 返回不得拉回原镜头或弹旧横幅
    const { rerender, unmount } = render(<VideosWorkspace projectRoot={currentRoot} />);
    await screen.findByTestId("step5-gate-skip-btn");
    fireEvent.click(screen.getByTestId("step5-gate-skip-btn"));
    fireEvent.click(screen.getByTestId("step5-skip-confirm"));
    expect(screen.getByTestId("step5-gate-skip-btn")).toBeDisabled();

    fireEvent.click(screen.getByTestId("step5-shot-shot-002"));
    await waitFor(() => expect(screen.getByTestId("step5-shot-shot-002")).toHaveAttribute("aria-current", "true"));
    const callsBeforeResolve = step5Calls;

    await act(async () => {
      resolveToggle?.(okBody(makeStep4Workspace("all", []).shots[0]!));
      await Promise.resolve();
    });
    expect(step5Calls).toBe(callsBeforeResolve);
    expect(screen.queryByTestId("step5-banner")).not.toBeInTheDocument();
    expect(screen.getByTestId("step5-shot-shot-002")).toHaveAttribute("aria-current", "true");
    await waitFor(() => expect(screen.getByTestId("step5-gate-skip-btn")).not.toBeDisabled());

    // 场景 2：切项目立即复位 kfToggleBusy 且丢弃旧项目回执
    resolveToggle = null;
    fireEvent.click(screen.getByTestId("step5-gate-skip-btn"));
    fireEvent.click(screen.getByTestId("step5-skip-confirm"));
    expect(screen.getByTestId("step5-gate-skip-btn")).toBeDisabled();

    currentRoot = secondRoot;
    rerender(<VideosWorkspace projectRoot={secondRoot} />);
    await screen.findByTestId("step5-gate-skip-btn");
    expect(screen.getByTestId("step5-gate-skip-btn")).not.toBeDisabled();
    const callsAfterSwitch = step5Calls;

    await act(async () => {
      resolveToggle?.(okBody(makeStep4Workspace("all", []).shots[0]!));
      await Promise.resolve();
    });
    expect(step5Calls).toBe(callsAfterSwitch);
    expect(screen.queryByTestId("step5-banner")).not.toBeInTheDocument();
    unmount();
  });

  it("[收口] 第 4 步切项目后自动关闭残留的最后关键帧删帧确认条", async () => {
    let currentRoot = FIXTURE_ROOT;
    const secondRoot = "/fixture/agile-demo-b";
    const api = routingApiRequest([
      {
        method: "GET",
        path: "/api/project/prompts/step4",
        respond: () => okBody({ ...makeStep4Workspace("all", [makeStep4Kf(true)]), projectRoot: currentRoot }),
      },
    ]);
    installDesktopStub({ apiRequest: api });

    const { rerender } = render(<ImagesWorkspace projectRoot={currentRoot} />);
    fireEvent.click(await screen.findByTestId("delete-keyframe-btn"));
    expect(screen.getByTestId("step4-delete-last-confirm")).toBeInTheDocument();

    currentRoot = secondRoot;
    rerender(<ImagesWorkspace projectRoot={secondRoot} />);
    await screen.findByTestId("delete-keyframe-btn");
    expect(screen.queryByTestId("step4-delete-last-confirm")).not.toBeInTheDocument();
  });
});
