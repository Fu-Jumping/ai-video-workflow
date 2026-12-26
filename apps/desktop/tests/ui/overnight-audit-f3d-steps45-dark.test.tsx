// @vitest-environment jsdom
// Overnight Audit F3d regression tests covering Steps 4-5, Publish, Darkroom, Library & Extension UI fixes.
import "@testing-library/jest-dom/vitest";

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createEmptyPublishBundle,
  evaluatePlatformMetrics,
  type PublishBundle,
} from "../../src/service/publish/types.js";
import { scanPublishBundleLeaks } from "../../src/service/publish/leak-scan.js";
import { GenerationExtensionHost, GENERATION_EXTENSION_CHANGED_EVENT } from "../../src/ui/components/extensions/generation-extension-provider.js";
import { GenerationExtensionSlot } from "../../src/ui/components/extensions/generation-extension-slot.js";
import { CropDialog } from "../../src/ui/components/references/CropDialog.js";
import { reindexPromptAfterRemoval } from "../../src/ui/components/references/ReferenceSlotBar.js";
import { PROJECT_FILES_CHANGED_EVENT } from "../../src/ui/components/workspace/external-files-changed-banner.js";
import { ApiError } from "../../src/ui/lib/api-client.js";
import { darkroomClient, setGenerationHandoff } from "../../src/ui/lib/darkroom-client.js";
import { getGenerationExtensionStatus } from "../../src/ui/lib/generation-extension-client.js";
import { readHotExitStash, saveHotExitStash } from "../../src/ui/lib/hot-exit-stash.js";
import { overviewGenerationClient } from "../../src/ui/lib/overview-generation-client.js";
import type { Step4WorkspaceView, Step5WorkspaceView } from "../../src/ui/lib/prompt-client.js";
import type { ReferenceViewItem } from "../../src/ui/lib/references-client.js";
import { navigate } from "../../src/ui/lib/router.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { GenerationPage } from "../../src/ui/pages/generation-page.js";
import { LibraryPage } from "../../src/ui/pages/library/library-page.js";
import { ImagesWorkspace } from "../../src/ui/pages/steps/images-workspace.js";
import { PublishWorkspace } from "../../src/ui/pages/steps/publish-workspace.js";
import { VideosWorkspace } from "../../src/ui/pages/steps/videos-workspace.js";
import { errorBody, installDesktopStub, okBody, resetUiState, routingApiRequest, SUMMARY_FIXTURE } from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makePublishPayload(bundle: PublishBundle) {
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

function makeRefItem(overrides: Partial<ReferenceViewItem> = {}): ReferenceViewItem {
  return {
    id: "ref-001",
    fileName: "hero.png",
    relativePath: "assets/library/references/hero.png",
    mediaKind: "image",
    mime: "image/png",
    sha256: SHA_A,
    dHash: "0000000000000000",
    width: 400,
    height: 200,
    bytes: 1024,
    origin: "external",
    sourceNote: "主角参考",
    intent: "character",
    strength: "balanced",
    crops: [],
    usages: [],
    createdAt: "2026-12-08T00:00:00.000Z",
    updatedAt: "2026-12-08T00:00:00.000Z",
    missingOnDisk: false,
    unreferenced: false,
    creatorView: {
      title: "林澈三视图",
      originLabel: "外部导入",
      intentLabel: "人物参考",
      strengthLabel: "均衡",
      usageSummary: "未使用",
    },
    modelView: "ref-001",
    ...overrides,
  };
}

function makeStep4View(overrides: Partial<Step4WorkspaceView> = {}): Step4WorkspaceView {
  return {
    projectRoot: SUMMARY_FIXTURE.projectRoot,
    projectName: SUMMARY_FIXTURE.projectName,
    aspectRatio: "16:9",
    styleMode: "text",
    styleModeNotice: "文字定风",
    turnaroundKeepWhiteBg: true,
    projectDefaultAvoidTerms: ["现代文字", "水印"],
    defaultImageModelKey: "lib-image-2.6-s",
    defaultImagePlatform: "gpt-image-2",
    defaultImageSettings: {},
    pricingUpdatedAt: "2026-12-16",
    workflowProfile: "agile",
    keyframeMode: "on_demand",
    maxShotSeconds: 30,
    libraryItems: [makeRefItem()],
    shots: [
      {
        shotId: "shot-001",
        shotNumberLabel: "01",
        sceneId: "scene-001",
        groupId: "group-001",
        displayName: "雨夜推门",
        activeKeyframeId: "keyframe-01",
        keyframeSkipped: false,
        isOverridden: false,
        recheckReasons: [],
        keyframes: [
          {
            id: "keyframe-01",
            no: "01",
            segmentNumber: 1,
            moment: "推门瞬间",
            relPath: "04_关键帧生成/镜头-001-关键帧-01.md",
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
            validCounts: [1, 2, 4],
            ruleNotices: [],
            modelValidation: { valid: true },
            isOverridden: false,
            recheckReasons: [],
            avoidMode: "inherit",
            avoidTerms: ["现代文字", "水印"],
            avoidTermsEn: ["watermark", "text"],
            projectDefaultAvoidTerms: ["现代文字", "水印"],
            turnaroundKeepWhiteBg: true,
            referenceOrder: [
              { id: "ref-001", referenceId: "ref-001", path: "assets/library/references/hero.png", sha256: SHA_A, title: "林澈三视图", intent: "character", strength: "balanced" },
            ],
            unlinkedRefs: [],
            leadText: "参考{{Image 1}}（林澈三视图）。",
            visualBody: "第一镜雨夜木门特写",
            avoidTail: "避免：现代文字、水印。",
            assembledPrompt: "参考{{Image 1}}（林澈三视图）。\n\n第一镜雨夜木门特写\n\n避免：现代文字、水印。",
            upstreamText: "第一镜雨夜木门特写",
            manualText: "第一镜雨夜木门特写",
            wordCount: 30,
            warnings: [],
            canvasCardText: "",
            negativeConstraints: ["避免：现代文字"],
            negativeConstraintsText: "- 避免：现代文字",
            candidates: [
              {
                identityKey: "keyframe:shot-001/keyframe-01",
                categoryLabel: "关键帧",
                objectId: "shot-001",
                purpose: "keyframe-01",
                displayName: "镜头 001 关键帧 01",
                version: 1,
                candidate: 1,
                fileName: "kf_v1c1.png",
                relativePath: "outputs/kf_v1c1.png",
                fileFound: true,
                selected: true,
                humanState: "accepted",
                humanStateLabel: "已选用",
                reviewStatusLabel: "可用",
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
        displayName: "巷尾回望",
        activeKeyframeId: "keyframe-01",
        keyframeSkipped: false,
        isOverridden: false,
        recheckReasons: [],
        keyframes: [
          {
            id: "keyframe-01",
            no: "01",
            segmentNumber: 1,
            moment: "回望瞬间",
            relPath: "04_关键帧生成/镜头-002-关键帧-01.md",
            fileExists: true,
            isCustomAdded: false,
            syncState: "auto",
            autoUpdatedFromUpstream: false,
            fileSha256: SHA_B,
            storedBaseSha256: SHA_B,
            upstreamBaseSha256: SHA_B,
            modelKey: "lib-image-2.6-s",
            modeType: "text2image",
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
            visualBody: "第二镜巷尾回望",
            avoidTail: "",
            assembledPrompt: "第二镜巷尾回望",
            upstreamText: "第二镜巷尾回望",
            manualText: "第二镜巷尾回望",
            wordCount: 7,
            warnings: [],
            canvasCardText: "",
            negativeConstraints: [],
            negativeConstraintsText: "",
            candidates: [],
          },
        ],
      },
    ],
    ...overrides,
  };
}

function makeStep5View(overrides: Partial<Step5WorkspaceView> = {}): Step5WorkspaceView {
  return {
    projectRoot: SUMMARY_FIXTURE.projectRoot,
    projectName: SUMMARY_FIXTURE.projectName,
    aspectRatio: "16:9",
    styleMode: "text",
    styleModeNotice: "文字定风",
    projectDefaultStyleLimit: "冷峻写实胶片",
    projectDefaultSoundConstraints: { keepAmbient: true, noMusic: true, noSubtitle: true },
    projectDefaultIncludeSegmentDuration: false,
    defaultVideoModelKey: "star-video2.5",
    defaultVideoSettings: {},
    pricingUpdatedAt: "2026-12-16",
    workflowProfile: "agile",
    keyframeMode: "on_demand",
    maxShotSeconds: 15,
    videoModelDisplayName: "Kling V2",
    transitionFrames: [],
    libraryItems: [makeRefItem()],
    shots: [
      {
        shotId: "shot-001",
        shotNumberLabel: "01",
        sceneId: "scene-001",
        groupId: "group-001",
        displayName: "雨夜推门",
        relPath: "05_视频生成/镜头-001.md",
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
        params: { ratio: "16:9", duration: 7 },
        validCounts: [1],
        ruleNotices: [],
        modelValidation: { valid: true },
        isOverridden: false,
        recheckReasons: [],
        targetDurationSeconds: 7,
        effectiveGenDurationSeconds: 7,
        durationDeltaSeconds: 0,
        proportionalDurations: [3, 4],
        durationAllocationError: null,
        durationWarning: null,
        includeSegmentDuration: false,
        styleLimitMode: "inherit",
        styleLimit: "冷峻写实胶片",
        projectDefaultStyleLimit: "冷峻写实胶片",
        soundConstraints: { keepAmbient: true, noMusic: true, noSubtitle: true },
        soundConflicts: [],
        strippedImageFlags: [],
        referenceOrder: [
          { id: "ref-001", referenceId: "ref-001", path: "assets/library/references/hero.png", sha256: SHA_A, title: "林澈三视图", intent: "character", strength: "balanced" },
        ],
        unlinkedRefs: [],
        leadBinding: "参考主体按顺序对应{{Mixed 1}}（林澈三视图）。",
        overviewTask: "推门穿过雨夜巷口。",
        segments: [
          { storyboardId: "sb-1", number: 1, durationSeconds: 3, rawText: "镜头1：推门进入巷口。", renderedText: "镜头1：推门进入巷口。" },
          { storyboardId: "sb-2", number: 2, durationSeconds: 4, rawText: "镜头2：回头望向街灯。", renderedText: "镜头2：回头望向街灯。" },
        ],
        tailStyle: "冷峻写实胶片。 保留环境声、无配乐、无字幕。",
        assembledPrompt:
          "参考主体按顺序对应{{Mixed 1}}（林澈三视图）。\n\n推门穿过雨夜巷口。\n\n镜头1：推门进入巷口。\n镜头2：回头望向街灯。\n\n冷峻写实胶片。 保留环境声、无配乐、无字幕。",
        upstreamText: "推门穿过雨夜巷口。",
        manualText: "推门穿过雨夜巷口。",
        wordCount: 55,
        warnings: [],
        keyframeGate: { passed: false, total: 1, accepted: 0, unreviewedKeyframeIds: ["keyframe-01"], message: "有未审关键帧" },
        canvasCardText: "",
        negativeConstraints: [],
        negativeConstraintsText: "",
        transitionFrames: [],
        candidates: [
          {
            identityKey: "video:shot-001/video",
            categoryLabel: "视频",
            objectId: "shot-001",
            purpose: "video",
            displayName: "镜头 001 视频",
            version: 1,
            candidate: 1,
            fileName: "vid_v1c1.mp4",
            relativePath: "outputs/vid_v1c1.mp4",
            fileFound: true,
            selected: true,
            humanState: "accepted",
            humanStateLabel: "已选用",
            reviewStatusLabel: "可用",
          },
        ],
      },
      {
        shotId: "shot-002",
        shotNumberLabel: "02",
        sceneId: "scene-001",
        groupId: "group-001",
        displayName: "巷尾回望",
        relPath: "05_视频生成/镜头-002.md",
        fileExists: true,
        keyframeSkipped: true,
        syncState: "auto",
        autoUpdatedFromUpstream: false,
        fileSha256: SHA_B,
        storedBaseSha256: SHA_B,
        upstreamBaseSha256: SHA_B,
        modelKey: "star-video2.5",
        modeType: "text2video",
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
        styleLimit: "冷峻写实胶片",
        projectDefaultStyleLimit: "冷峻写实胶片",
        soundConstraints: { keepAmbient: true, noMusic: true, noSubtitle: true },
        soundConflicts: [],
        strippedImageFlags: [],
        referenceOrder: [],
        unlinkedRefs: [],
        leadBinding: "",
        overviewTask: "巷尾远景。",
        segments: [{ storyboardId: "sb-3", number: 1, durationSeconds: 5, rawText: "镜头1：停步。", renderedText: "镜头1：停步。" }],
        tailStyle: "",
        assembledPrompt: "巷尾远景。\n\n镜头1：停步。",
        upstreamText: "巷尾远景。",
        manualText: "巷尾远景。",
        wordCount: 12,
        warnings: [],
        keyframeGate: { passed: true, total: 0, accepted: 0, unreviewedKeyframeIds: [], message: "无需关键帧" },
        canvasCardText: "",
        negativeConstraints: [],
        negativeConstraintsText: "",
        transitionFrames: [],
        candidates: [],
      },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  installZeroExternalProbe();
  resetUiState();
  setOpenSummary(SUMMARY_FIXTURE);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: vi.fn(async () => undefined) },
  });
});

afterEach(() => {
  try {
    vi.useRealTimers();
    vi.restoreAllMocks();
    cleanup();
    resetUiState();
    window.location.hash = "";
    expectNoExternalCalls();
  } finally {
    restoreZeroExternalProbe();
  }
});

describe("F3d Client & Shared Component Regression Fixes", () => {
  it("D04b-11/12 & sibling: isStructuredError handles { ok: false, error: null } as unexpected-response ApiError", async () => {
    const api = vi.fn(async () => ({ status: 500, body: { ok: false, error: null } }));
    installDesktopStub({ apiRequest: api });

    await expect(
      darkroomClient.selectMedia({ identityKey: "k1", version: 1, candidate: 1 }),
    ).rejects.toMatchObject({ name: "ApiError", code: "unexpected-response" });
    await expect(getGenerationExtensionStatus()).rejects.toMatchObject({
      name: "ApiError",
      code: "unexpected-response",
    });
    await expect(overviewGenerationClient.runAutoHealthCheck()).rejects.toMatchObject({
      name: "ApiError",
      code: "unexpected-response",
    });
  });

  it("D04a-12: buildFallbackDashboard does not mark all shots video-ready when only 1 of 4 videos is generated", async () => {
    setOpenSummary({
      ...SUMMARY_FIXTURE,
      shotCount: 4,
      scenes: [
        {
          sceneId: "scene-001",
          directoryRelPath: "03_分镜与镜头/场-001",
          overviewRelPath: "03_分镜与镜头/场-001/00_场总览.md",
          overviewName: "第一场",
          groups: [
            {
              groupId: "group-001",
              overviewRelPath: "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md",
              overviewName: "组一",
              shots: [
                { shotId: "shot-001", displayName: "镜1", pendingCount: 0 },
                { shotId: "shot-002", displayName: "镜2", pendingCount: 0 },
                { shotId: "shot-003", displayName: "镜3", pendingCount: 0 },
                { shotId: "shot-004", displayName: "镜4", pendingCount: 0 },
              ],
            },
          ],
        },
      ],
    });
    const api = routingApiRequest([
      { method: "GET", path: "/api/project/overview-dashboard", respond: () => ({ status: 404, body: { ok: false, error: { code: "not-found", message: "404" } } }) },
      {
        method: "GET",
        path: "/api/project/overview",
        respond: () =>
          okBody({
            projectName: "测试",
            logline: "",
            currentStep: "05_视频生成",
            shotCount: 4,
            issues: [],
            warnings: [],
            pendingProposals: [],
            libtv: {
              available: true,
              keyframes: { total: 4, approved: 0, pending: 0, failed: 0, generating: 0 },
              videos: { total: 4, generated: 1, failed: 0, generating: 0 },
            },
          }),
      },
      { method: "GET", path: "/api/project/media-status", respond: () => okBody({ totalAssets: 1, readyAssets: 1, pending: [], byShot: [] }) },
    ]);
    installDesktopStub({ apiRequest: api });

    const dashboard = await overviewGenerationClient.getOverviewDashboard();
    expect(dashboard.scenes[0]?.shots.every((s) => s.vid === "ok")).toBe(false);
    expect(dashboard.scenes[0]?.readyPct).toBeLessThan(50);
  });

  it("D04b-01: reindexPromptAfterRemoval preserves nested placeholders and phrase alternation", () => {
    expect(reindexPromptAfterRemoval("{{Image 1}} (holding {{Image 2}})", 0)).toBe("(holding {{Image 1}})");
    expect(reindexPromptAfterRemoval("{{Image 1}} (holding {{Image 2}})", 1)).toBe("{{Image 1}} (holding )");
    expect(reindexPromptAfterRemoval("{{Image 2}} (facing {{Image 3}})", 0)).toBe("{{Image 1}} (facing {{Image 2}})");
    expect(reindexPromptAfterRemoval("参加, {{Image 1}} 人物", 0)).toBe("参加,  人物");
  });

  it("D04b-02: transient status fetch failure does not unmount open GenerationDispatchModal", async () => {
    let statusCalls = 0;
    const api = routingApiRequest([
      {
        method: "GET",
        path: "/api/extensions/generation/status",
        respond: () => {
          statusCalls += 1;
          if (statusCalls >= 2) {
            return errorBody("network-transient", "临时网络抖动");
          }
          return okBody({
            mounted: true,
            available: true,
            providerId: "mock",
            displayName: "模拟",
            statusMessage: "就绪",
            dreaminaInstalled: false,
            dreaminaVersion: null,
            dreaminaLoggedIn: false,
            dreaminaAccountLabel: null,
            canvas: null,
          });
        },
      },
      {
        method: "GET",
        path: "/api/extensions/generation/models?modality=image",
        respond: () => okBody({ mounted: true, providerId: "mock", modality: "image", items: [], message: "" }),
      },
      {
        method: "POST",
        path: "/api/extensions/generation/quote",
        respond: () => okBody({ mounted: true, supported: true, estimatedCredits: 0, message: "模拟报价" }),
      },
    ]);
    installDesktopStub({ apiRequest: api });

    render(
      <>
        <GenerationExtensionHost projectRoot={SUMMARY_FIXTURE.projectRoot} />
        <GenerationExtensionSlot slotId="step4-keyframe" modality="image" category="keyframe" targetId="shot-001" purpose="keyframe-01" />
      </>,
    );

    const trigger = await screen.findByTestId("gen-ext-trigger-step4-keyframe");
    fireEvent.click(trigger);
    await screen.findByRole("dialog");

    await act(async () => {
      window.dispatchEvent(new CustomEvent(GENERATION_EXTENSION_CHANGED_EVENT));
    });
    expect(statusCalls).toBeGreaterThanOrEqual(2);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("D04b-05: CropDialog decodes non-PNG image via createImageBitmap with imageOrientation: 'none'", async () => {
    const closeSpy = vi.fn();
    const createBitmapSpy = vi.fn(async () => ({ width: 400, height: 200, close: closeSpy }));
    Object.defineProperty(globalThis, "createImageBitmap", { configurable: true, value: createBitmapSpy });
    const ctxSpy = { drawImage: vi.fn() };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctxSpy as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,iVBORw0KGgo=");

    const item = makeRefItem({ mime: "image/jpeg", fileName: "rot.jpg", relativePath: "assets/library/references/rot.jpg" });
    const cropCalls: unknown[] = [];
    const api = routingApiRequest([
      {
        method: "GET",
        path: "/api/project/references/ref-001/data-url",
        respond: () => okBody({ dataUrl: "data:image/jpeg;base64,/9j/4AAQSkZJRg==", mime: "image/jpeg" }),
      },
      {
        method: "POST",
        path: "/api/project/references/ref-001/crop",
        respond: (_m, _p, body) => {
          cropCalls.push(body);
          return okBody({ item, crop: { id: "c1", relativePath: ".cranefilm/cache/crops/c1.png", sha256: SHA_B } });
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });

    render(
      <CropDialog
        item={item}
        projectRoot={SUMMARY_FIXTURE.projectRoot}
        onClose={() => undefined}
        onCropped={() => undefined}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "裁切" }));
    await waitFor(() => expect(cropCalls.length).toBe(1));
    expect(createBitmapSpy).toHaveBeenCalledWith(expect.any(Blob), { imageOrientation: "none" });
    expect(closeSpy).toHaveBeenCalled();
  });
});

describe("F3d PublishWorkspace Regression Fixes", () => {
  it("D05b-05 & D05b-06: crop modal uses local draft (no auto-save on cancel) and disables controls during export", async () => {
    vi.useFakeTimers();
    const bundle = createEmptyPublishBundle();
    bundle.cover.masterCoverRelPath = "07_发布物料/封面素材/master-16x9.png";
    bundle.cover.masterWidth = 1600;
    bundle.cover.masterHeight = 900;
    bundle.cover.activeRatio = "16:9";
    bundle.cover.crops["16:9"] = { x: 0, y: 0, width: 1, height: 1, exportedRelPath: null, updatedAt: null };

    const putBodies: unknown[] = [];
    const cropDeferred = makeDeferred<ReturnType<typeof okBody>>();
    const api = routingApiRequest([
      { method: "GET", path: "/api/publish", respond: () => okBody(makePublishPayload(bundle)) },
      {
        method: "PUT",
        path: "/api/publish",
        respond: (_m, _p, body) => {
          putBodies.push(body);
          return okBody(makePublishPayload(body as PublishBundle));
        },
      },
      {
        method: "GET",
        path: "/api/publish/cover/sources",
        respond: () =>
          okBody({
            sources: [
              { relPath: "02_世界设定/竖图.png", label: "竖图.png", group: "设定原图", width: 900, height: 1200, format: "png" },
            ],
          }),
      },
      { method: "POST", path: "/api/publish/cover/crop", respond: () => cropDeferred.promise },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<PublishWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByTestId("publish-workspace")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("publish-open-crop-modal"));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const srcBtn = screen.getByTestId("crop-source-竖图.png");
    fireEvent.click(srcBtn);
    await act(async () => {
      vi.advanceTimersByTime(800);
    });
    expect(putBodies.length).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(screen.getByTestId("publish-save-status")).toHaveTextContent("已保存");

    fireEvent.click(screen.getByTestId("publish-open-crop-modal"));
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.click(screen.getByTestId("crop-export-btn"));
    expect(screen.getByTestId("crop-ratio-3:4")).toBeDisabled();
    expect(screen.getByTestId("crop-x-input")).toBeDisabled();
    await act(async () => {
      cropDeferred.resolve(
        okBody({
          exportedRelPath: "07_发布物料/封面素材/cover-16x9.png",
          exportedWidth: 1600,
          exportedHeight: 900,
          lowResolutionWarning: false,
          lowResolutionMessage: null,
          safeZoneGuidesOverlayOnly: [],
        }),
      );
      await Promise.resolve();
    });
    expect(putBodies.length).toBe(1);
  });

  it("D05b-04, D05b-08 & D05b-16: progressive JPEG canvas fallback, kuaishou confirm, Step 6 sync ignored & visible copyStatus", async () => {
    const bundle = createEmptyPublishBundle();
    bundle.cover.masterCoverRelPath = "07_发布物料/封面素材/master.jpg";
    bundle.cover.masterWidth = 1600;
    bundle.cover.masterHeight = 900;
    bundle.platforms.douyin.title = "抖音主标";
    bundle.platforms.kuaishou.title = "快手独立标题";

    let cropCalls: Array<{ croppedPngBase64?: string }> = [];
    const api = routingApiRequest([
      { method: "GET", path: "/api/publish", respond: () => okBody(makePublishPayload(bundle)) },
      { method: "PUT", path: "/api/publish", respond: (_m, _p, body) => okBody(makePublishPayload(body as PublishBundle)) },
      { method: "GET", path: "/api/publish/cover/sources", respond: () => okBody({ sources: [] }) },
      {
        method: "POST",
        path: "/api/publish/cover/crop",
        respond: (_m, _p, body) => {
          cropCalls.push(body as { croppedPngBase64?: string });
          if (cropCalls.length === 1) {
            return errorBody("cover-crop-invalid-image", "渐进式 JPEG 不支持直接解码");
          }
          return okBody({
            exportedRelPath: "07_发布物料/封面素材/cover-16x9.png",
            exportedWidth: 1600,
            exportedHeight: 900,
            lowResolutionWarning: false,
            lowResolutionMessage: null,
            safeZoneGuidesOverlayOnly: [],
          });
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });

    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,ZmFrZQ==");

    render(<PublishWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    await waitFor(() => expect(screen.getByTestId("publish-workspace")).toBeInTheDocument());

    // D05b-16: Step 6 events do not trigger conflict banner; copyStatus is outside collapsible rail
    fireEvent.click(screen.getByTestId("publish-rail-toggle"));
    fireEvent.click(screen.getByTestId("publish-copy-title"));
    await waitFor(() => expect(screen.getByTestId("publish-copy-status")).toBeInTheDocument());
    expect(screen.getByTestId("publish-rail").contains(screen.getByTestId("publish-copy-status"))).toBe(false);

    fireEvent.change(screen.getByTestId("publish-title-input"), { target: { value: "新标题" } });
    act(() => {
      window.dispatchEvent(
        new CustomEvent(PROJECT_FILES_CHANGED_EVENT, {
          detail: { projectRoot: SUMMARY_FIXTURE.projectRoot, relPaths: ["06_执行计划/schedule.md"], categories: ["config"] },
        }),
      );
    });
    expect(screen.queryByText(/检测到外部文件变动/)).not.toBeInTheDocument();

    // D05b-08 & U-019: declining controlled FocusTrapDialog keeps Kuaishou independent without calling window.confirm
    fireEvent.click(screen.getByTestId("publish-select-kuaishou"));
    fireEvent.click(screen.getByTestId("kuaishou-same-as-douyin"));
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(screen.getByTestId("kuaishou-sync-confirm-dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("kuaishou-sync-cancel"));
    expect(screen.queryByTestId("kuaishou-sync-confirm-dialog")).not.toBeInTheDocument();
    expect((screen.getByTestId("kuaishou-same-as-douyin") as HTMLInputElement).checked).toBe(false);

    // D05b-04: canvas fallback retries with croppedPngBase64 and sets crossOrigin + imageOrientation
    fireEvent.click(screen.getByTestId("publish-open-crop-modal"));
    const stageImg = screen.getByAltText("主封面预览") as HTMLImageElement;
    expect(stageImg).toHaveAttribute("crossorigin", "anonymous");
    expect(stageImg.style.imageOrientation).toBe("none");
    Object.defineProperty(stageImg, "complete", { value: true });
    Object.defineProperty(stageImg, "naturalWidth", { value: 1600 });
    Object.defineProperty(stageImg, "naturalHeight", { value: 900 });
    fireEvent.click(screen.getByTestId("crop-export-btn"));
    await waitFor(() => expect(cropCalls.length).toBe(2));
    expect(cropCalls[1]?.croppedPngBase64).toBe("ZmFrZQ==");
  });

  it("CF3 CR3 #1 & #4: SecurityError and oversized fallback keep cover-crop-invalid-image; missing window.confirm fails closed", async () => {
    const bundle = createEmptyPublishBundle();
    bundle.cover.masterCoverRelPath = "07_发布物料/封面素材/master.jpg";
    bundle.cover.masterWidth = 1600;
    bundle.cover.masterHeight = 900;
    bundle.platforms.douyin.title = "抖音标题";
    bundle.platforms.kuaishou.title = "快手独有标题";

    const cropCalls: Array<{ croppedPngBase64?: string }> = [];
    const api = routingApiRequest([
      { method: "GET", path: "/api/publish", respond: () => okBody(makePublishPayload(bundle)) },
      { method: "PUT", path: "/api/publish", respond: (_m, _p, body) => okBody(makePublishPayload(body as PublishBundle)) },
      { method: "GET", path: "/api/publish/cover/sources", respond: () => okBody({ sources: [] }) },
      {
        method: "POST",
        path: "/api/publish/cover/crop",
        respond: (_m, _p, body) => {
          cropCalls.push(body as { croppedPngBase64?: string });
          return errorBody("cover-crop-invalid-image", "渐进式 JPEG 无法直接解码");
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });

    const origConfirm = window.confirm;
    Object.defineProperty(window, "confirm", { value: undefined, configurable: true });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
    const toDataUrlSpy = vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockImplementation(() => {
      throw new DOMException("Tainted canvases may not be exported", "SecurityError");
    });

    try {
      render(<PublishWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
      await waitFor(() => expect(screen.getByTestId("publish-workspace")).toBeInTheDocument());

      // U-019: works cleanly even when window.confirm is undefined, using controlled FocusTrapDialog
      fireEvent.click(screen.getByTestId("publish-select-kuaishou"));
      fireEvent.click(screen.getByTestId("kuaishou-same-as-douyin"));
      expect(screen.getByTestId("kuaishou-sync-confirm-dialog")).toBeInTheDocument();
      fireEvent.click(screen.getByTestId("kuaishou-sync-cancel"));
      expect((screen.getByTestId("kuaishou-same-as-douyin") as HTMLInputElement).checked).toBe(false);
      expect((screen.getByTestId("publish-title-input") as HTMLInputElement).value).toBe("快手独有标题");

      // SecurityError during canvas.toDataURL rethrows original cover-crop-invalid-image
      fireEvent.click(screen.getByTestId("publish-open-crop-modal"));
      const stageImg = screen.getByAltText("主封面预览") as HTMLImageElement;
      expect(stageImg).toHaveAttribute("crossorigin", "anonymous");
      expect(stageImg.style.imageOrientation).toBe("none");
      Object.defineProperty(stageImg, "complete", { value: true });
      Object.defineProperty(stageImg, "naturalWidth", { value: 1600 });
      Object.defineProperty(stageImg, "naturalHeight", { value: 900 });
      fireEvent.click(screen.getByTestId("crop-export-btn"));
      await waitFor(() => expect(screen.getByTestId("crop-modal-error")).toHaveTextContent("渐进式 JPEG 无法直接解码"));
      expect(cropCalls.length).toBe(1);

      // Oversized fallback base64 (> 16,000,000 chars) is rejected client-side and keeps original error
      toDataUrlSpy.mockReturnValue(`data:image/png;base64,${"A".repeat(16_000_001)}`);
      fireEvent.click(screen.getByTestId("crop-export-btn"));
      await waitFor(() => expect(screen.getByTestId("crop-modal-error")).toHaveTextContent("渐进式 JPEG 无法直接解码"));
      expect(cropCalls.length).toBe(2);
    } finally {
      Object.defineProperty(window, "confirm", { value: origConfirm, configurable: true });
    }
  });

  it("D05b-07: clicking 不保存 during in-flight save warns and discards stale save completion", async () => {
    const bundle = createEmptyPublishBundle();
    bundle.platforms.douyin.title = "初始标题";
    const putDeferred = makeDeferred<ReturnType<typeof okBody>>();
    const api = routingApiRequest([
      { method: "GET", path: "/api/publish", respond: () => okBody(makePublishPayload(bundle)) },
      { method: "PUT", path: "/api/publish", respond: () => putDeferred.promise },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<PublishWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    await waitFor(() => expect(screen.getByTestId("publish-workspace")).toBeInTheDocument());

    fireEvent.change(screen.getByTestId("publish-title-input"), { target: { value: "待舍弃标题" } });
    fireEvent.click(screen.getByTestId("publish-save-now"));
    await waitFor(() => expect(screen.getByTestId("publish-save-status")).toHaveTextContent("保存中…"));

    act(() => {
      navigate("overview");
    });
    const dialog = await screen.findByTestId("publish-leave-dialog");
    expect(dialog).toBeInTheDocument();
    expect(screen.getByTestId("publish-leave-saving-warning")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("publish-leave-discard"));

    await act(async () => {
      const stale = structuredClone(bundle);
      stale.platforms.douyin.title = "过期返回标题";
      putDeferred.resolve(okBody(makePublishPayload(stale)));
      await Promise.resolve();
    });
    expect((screen.getByTestId("publish-title-input") as HTMLInputElement).value).toBe("初始标题");
    expect(window.location.hash).toContain("overview");
  });
});

describe("F3d Steps 4 & 5 Regression Fixes", () => {
  it("D04a-03/04/05/06/07/09/10/11: ImagesWorkspace fixes", async () => {
    const savePayloads: Array<{ manualEdit?: boolean; assembledPrompt?: string }> = [];
    const delDeferred = makeDeferred<ReturnType<typeof okBody>>();
    const baseView = makeStep4View();
    const kf2 = {
      ...baseView.shots[0]!.keyframes[0]!,
      id: "keyframe-02",
      no: "02",
      platform: "midjourney" as const,
      params: { ratio: "auto", ratio_auto: "9:16", count: 1 },
      avoidMode: "override" as const,
      avoidTerms: ["文字"],
      avoidTermsEn: ["watermark"],
      assembledPrompt: "参考{{Image 1}}（林澈三视图）。\n\n第一镜雨夜木门特写\n\n--no watermark --ar 9:16 --stylize 200",
    };
    baseView.shots[0]!.keyframes.push(kf2);

    const api = routingApiRequest([
      { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody(baseView) },
      {
        method: "POST",
        path: "/api/project/prompts/step4/save",
        respond: (_m, _p, body) => {
          savePayloads.push(body as { manualEdit?: boolean; assembledPrompt?: string });
          return okBody({
            keyframe: baseView.shots[0]!.keyframes[0],
            snapshotRelPath: "snap.md",
            summaryWarnings: ["自动汇总总单刷新失败"],
          });
        },
      },
      {
        method: "POST",
        path: "/api/media/review",
        respond: () =>
          okBody({
            candidate: {
              ...baseView.shots[0]!.keyframes[0]!.candidates[0],
              selected: true,
              humanState: "needs-recheck",
              humanStateLabel: "待重看",
              reviewStatusLabel: "待重看",
            },
          }),
      },
      {
        method: "POST",
        path: "/api/project/prompts/step4/keyframes/delete",
        respond: () => delDeferred.promise,
      },
    ]);
    installDesktopStub({ apiRequest: api });

    // D04a-04: structured stash restores without forcing manual lock
    saveHotExitStash(`step4:${SUMMARY_FIXTURE.projectRoot}:shot-001:keyframe-01`, {
      visualBody: "暂存描述",
      manualFullPromptEdited: false,
      assembledPrompt: "暂存拼装",
    });

    render(<ImagesWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    await waitFor(() => expect(screen.getByTestId("images-workspace")).toBeInTheDocument());
    expect((screen.getByTestId("step4-visual-body-input") as HTMLTextAreaElement).value).toBe("暂存描述");
    expect(readHotExitStash(`step4:${SUMMARY_FIXTURE.projectRoot}:shot-001:keyframe-01`)).not.toBeNull();

    // D04a-03 & D04a-11: manualEdit stays false and summaryWarnings surfaces warn banner
    fireEvent.click(screen.getByTestId("step4-save-btn"));
    await waitFor(() => expect(savePayloads.length).toBe(1));
    expect(savePayloads[0]?.manualEdit).toBe(false);
    await waitFor(() => expect(screen.getByTestId("step4-banner")).toHaveTextContent("自动汇总总单刷新失败"));

    // D04a-09: selected candidate marked needs-recheck shows 待重看
    fireEvent.click(screen.getByTestId("step4-review-recheck-1-1"));
    await waitFor(() => expect(screen.getByText("待重看")).toBeInTheDocument());

    // D04a-10: Midjourney default --stylize 200 and readStep4Ratio unwraps auto
    fireEvent.click(screen.getByTestId("select-keyframe-keyframe-02"));
    await waitFor(() => expect((screen.getByTestId("step4-assembled-prompt") as HTMLTextAreaElement).value).toContain("--stylize 200"));
    expect(screen.getByTestId("step4-right-pane")).toHaveTextContent("9:16");

    // D04a-07: deleting keyframe-02 while switching to shot-002 still updates workspace
    fireEvent.click(screen.getByTestId("delete-keyframe-btn"));
    fireEvent.click(screen.getByTestId("step4-shot-shot-002"));
    await act(async () => {
      const updatedShot = {
        ...baseView.shots[0]!,
        activeKeyframeId: "keyframe-01",
        keyframes: [baseView.shots[0]!.keyframes[0]!],
      };
      delDeferred.resolve(okBody(updatedShot));
      await Promise.resolve();
    });
    fireEvent.click(screen.getByTestId("step4-shot-shot-001"));
    await waitFor(() => expect(screen.queryByTestId("select-keyframe-keyframe-02")).not.toBeInTheDocument());
  });

  it("D04a-01/02/03/08/09/11: VideosWorkspace fixes", async () => {
    const view = makeStep5View();
    view.shots[0]!.durationWarning = "当前镜头预计 7 秒，所选模型仅支持离散时长 5/10 秒。";
    const savePayloads: Array<{ assembledPrompt?: string; manualEdit?: boolean }> = [];
    const api = routingApiRequest([
      { method: "GET", path: "/api/project/prompts/step5", respond: () => okBody(view) },
      {
        method: "POST",
        path: "/api/project/prompts/step5/preview",
        respond: () =>
          okBody({
            ...view.shots[0]!,
            includeSegmentDuration: true,
            segments: [
              { storyboardId: "sb-1", number: 1, durationSeconds: 3, rawText: "镜头1：推门进入巷口。", renderedText: "镜头1（3秒）：推门进入巷口。" },
              { storyboardId: "sb-2", number: 2, durationSeconds: 4, rawText: "镜头2：回头望向街灯。", renderedText: "镜头2（4秒）：回头望向街灯。" },
            ],
            assembledPrompt:
              "参考主体按顺序对应{{Mixed 1}}（林澈三视图）。\n\n推门穿过雨夜巷口。\n\n镜头1（3秒）：推门进入巷口。\n镜头2（4秒）：回头望向街灯。\n\n冷峻写实胶片。 保留环境声、无配乐、无字幕。",
          }),
      },
      {
        method: "POST",
        path: "/api/project/prompts/step5/save",
        respond: (_m, _p, body) => {
          savePayloads.push(body as { assembledPrompt?: string; manualEdit?: boolean });
          return okBody({ shot: view.shots[0], snapshotRelPath: "snap5.md", summaryWarnings: ["总单提醒"] });
        },
      },
      {
        method: "POST",
        path: "/api/project/prompts/step4/keyframes/toggle-shot",
        respond: () => okBody({ ...view.shots[0], summaryWarnings: [] }),
      },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<VideosWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    await waitFor(() => expect(screen.getByTestId("videos-workspace")).toBeInTheDocument());

    // D04a-08: durationWarning triggers 超限 even when maxShotSeconds = 15
    expect(screen.getByTestId("step5-shot-shot-001")).toHaveTextContent("超限");

    // D04a-01: toggling includeSegmentDuration preserves (3秒)/(4秒) in live textarea, copy, and save
    fireEvent.click(screen.getByTestId("step5-include-duration-toggle"));
    await waitFor(() =>
      expect((screen.getByTestId("step5-assembled-prompt") as HTMLTextAreaElement).value).toContain("镜头1（3秒）"),
    );
    expect((screen.getByTestId("step5-assembled-prompt") as HTMLTextAreaElement).value).toContain("镜头2（4秒）");

    // D04a-02: toggling shot keyframes with a dirty draft preserves overviewTask per D63 / P2 #7 contract
    // (while syncKeyframeRefs refreshes leadBinding and referenceOrder from server)
    fireEvent.change(screen.getByTestId("step5-overview-input"), { target: { value: "用户修改概述任务" } });
    fireEvent.click(screen.getByTestId("step5-gate-skip-btn"));
    fireEvent.click(screen.getByTestId("step5-skip-confirm"));
    await waitFor(() => expect(screen.getByTestId("step5-banner")).toHaveTextContent("已改为设定图直驱"));
    expect((screen.getByTestId("step5-overview-input") as HTMLTextAreaElement).value).toBe("用户修改概述任务");

    // Save preserves manualEdit: false and duration annotations, and displays summaryWarnings
    fireEvent.click(screen.getByTestId("step5-save-btn"));
    await waitFor(() => expect(savePayloads.length).toBe(1));
    expect(savePayloads[0]?.manualEdit).toBe(false);
    expect(savePayloads[0]?.assembledPrompt).toContain("镜头1（3秒）");
    expect(savePayloads[0]?.assembledPrompt).toContain("镜头2（4秒）");
    await waitFor(() => expect(screen.getByTestId("step5-banner")).toHaveTextContent("总单提醒"));
  });

  it("D04a-05 & D04a-06: background reload respects selectionSeqRef and switching shots preserves in-flight save busy state", async () => {
    const view = makeStep4View();
    const reloadDeferred = makeDeferred<ReturnType<typeof okBody>>();
    const saveDeferred = makeDeferred<ReturnType<typeof okBody>>();
    let getCalls = 0;
    const api = routingApiRequest([
      {
        method: "GET",
        path: "/api/project/prompts/step4",
        respond: () => {
          getCalls += 1;
          if (getCalls === 1) return okBody(view);
          return reloadDeferred.promise;
        },
      },
      { method: "POST", path: "/api/project/prompts/step4/save", respond: () => saveDeferred.promise },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<ImagesWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    await waitFor(() => expect(screen.getByTestId("images-workspace")).toBeInTheDocument());

    // D04a-05: trigger background reload on shot-001, switch to shot-002 before it resolves, verify no snap-back
    act(() => {
      window.dispatchEvent(
        new CustomEvent(PROJECT_FILES_CHANGED_EVENT, {
          detail: { projectRoot: SUMMARY_FIXTURE.projectRoot, relPaths: ["04_关键帧生成/镜头-001.md"], categories: ["config"] },
        }),
      );
    });
    fireEvent.click(screen.getByTestId("step4-shot-shot-002"));
    await act(async () => {
      reloadDeferred.resolve(okBody(view));
      await Promise.resolve();
    });
    expect(screen.getByTestId("step4-shot-shot-002")).toHaveClass("is-parent-active");

    // D04a-06: start slow save on shot-002, switch back to shot-001, verify Save button stays disabled until save resolves
    fireEvent.click(screen.getByTestId("step4-save-btn"));
    expect(screen.getByTestId("step4-save-btn")).toBeDisabled();
    fireEvent.click(screen.getByTestId("step4-shot-shot-001"));
    expect(screen.getByTestId("step4-save-btn")).toBeDisabled();
    await act(async () => {
      saveDeferred.resolve(okBody({ keyframe: view.shots[1]!.keyframes[0], snapshotRelPath: "s.md" }));
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByTestId("step4-save-btn")).not.toBeDisabled());
  });

  it("CF3 P1: ImagesWorkspace and VideosWorkspace clear save/ack/reset busy states even when loadWorkspace bumps loadSeqRef", async () => {
    const step4View = makeStep4View();
    const recheckItem = { code: "upstream_changed", label: "上游已变更" } as unknown as NonNullable<
      (typeof step4View.shots)[number]["recheckReasons"]
    >[number];
    step4View.shots[0]!.recheckReasons = [recheckItem];
    step4View.shots[0]!.isOverridden = true;
    step4View.shots[0]!.keyframes[0]!.recheckReasons = [recheckItem];
    step4View.shots[0]!.keyframes[0]!.isOverridden = true;
    const step4SaveDef = makeDeferred<ReturnType<typeof okBody>>();
    const step4AckDef = makeDeferred<ReturnType<typeof okBody>>();
    const step4ResetDef = makeDeferred<ReturnType<typeof okBody>>();
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody(step4View) },
        { method: "POST", path: "/api/project/prompts/step4/save", respond: () => step4SaveDef.promise },
        { method: "POST", path: "/api/project/recheck/acknowledge", respond: () => step4AckDef.promise },
        { method: "POST", path: "/api/project/prompts/reset-shot-override", respond: () => step4ResetDef.promise },
      ]),
    });

    const imgRender = render(<ImagesWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    await waitFor(() => expect(screen.getByTestId("images-workspace")).toBeInTheDocument());

    fireEvent.click(screen.getByTestId("step4-save-btn"));
    expect(screen.getByTestId("step4-save-btn")).toBeDisabled();
    await act(async () => {
      window.dispatchEvent(new CustomEvent("avw:project-config-updated", { detail: { projectRoot: SUMMARY_FIXTURE.projectRoot } }));
      await Promise.resolve();
    });
    await act(async () => {
      step4SaveDef.resolve(okBody({ keyframe: step4View.shots[0]!.keyframes[0], snapshotRelPath: "s.md" }));
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByTestId("step4-save-btn")).not.toBeDisabled());

    fireEvent.click(screen.getByTestId("step4-ack-recheck-btn"));
    expect(screen.getByTestId("step4-ack-recheck-btn")).toBeDisabled();
    await act(async () => {
      window.dispatchEvent(new CustomEvent("avw:project-config-updated", { detail: { projectRoot: SUMMARY_FIXTURE.projectRoot } }));
      await Promise.resolve();
    });
    await act(async () => {
      step4AckDef.resolve(errorBody("temp-error", "临时失败"));
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByTestId("step4-ack-recheck-btn")).not.toBeDisabled());

    fireEvent.click(screen.getByTestId("step4-reset-override-btn"));
    expect(screen.getByTestId("step4-reset-override-btn")).toBeDisabled();
    await act(async () => {
      window.dispatchEvent(new CustomEvent("avw:project-config-updated", { detail: { projectRoot: SUMMARY_FIXTURE.projectRoot } }));
      await Promise.resolve();
    });
    await act(async () => {
      step4ResetDef.resolve(errorBody("temp-error", "临时失败"));
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByTestId("step4-reset-override-btn")).not.toBeDisabled());
    imgRender.unmount();

    const step5View = makeStep5View();
    const recheckItem5 = { code: "upstream_changed", label: "上游已变更" } as unknown as NonNullable<
      (typeof step5View.shots)[number]["recheckReasons"]
    >[number];
    step5View.shots[0]!.recheckReasons = [recheckItem5];
    step5View.shots[0]!.isOverridden = true;
    const step5SaveDef = makeDeferred<ReturnType<typeof okBody>>();
    const step5AckDef = makeDeferred<ReturnType<typeof okBody>>();
    const step5ResetDef = makeDeferred<ReturnType<typeof okBody>>();
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/project/prompts/step5", respond: () => okBody(step5View) },
        { method: "POST", path: "/api/project/prompts/step5/save", respond: () => step5SaveDef.promise },
        { method: "POST", path: "/api/project/recheck/acknowledge", respond: () => step5AckDef.promise },
        { method: "POST", path: "/api/project/prompts/reset-shot-override", respond: () => step5ResetDef.promise },
      ]),
    });

    render(<VideosWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    await waitFor(() => expect(screen.getByTestId("videos-workspace")).toBeInTheDocument());

    fireEvent.click(screen.getByTestId("step5-save-btn"));
    expect(screen.getByTestId("step5-save-btn")).toBeDisabled();
    await act(async () => {
      window.dispatchEvent(new CustomEvent("avw:project-config-updated", { detail: { projectRoot: SUMMARY_FIXTURE.projectRoot } }));
      await Promise.resolve();
    });
    await act(async () => {
      step5SaveDef.resolve(okBody({ shot: step5View.shots[0], snapshotRelPath: "s.md" }));
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByTestId("step5-save-btn")).not.toBeDisabled());

    fireEvent.click(screen.getByTestId("step5-ack-recheck-btn"));
    expect(screen.getByTestId("step5-ack-recheck-btn")).toBeDisabled();
    await act(async () => {
      window.dispatchEvent(new CustomEvent("avw:project-config-updated", { detail: { projectRoot: SUMMARY_FIXTURE.projectRoot } }));
      await Promise.resolve();
    });
    await act(async () => {
      step5AckDef.resolve(errorBody("temp-error", "临时失败"));
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByTestId("step5-ack-recheck-btn")).not.toBeDisabled());

    fireEvent.click(screen.getByTestId("step5-reset-override-btn"));
    expect(screen.getByTestId("step5-reset-override-btn")).toBeDisabled();
    await act(async () => {
      window.dispatchEvent(new CustomEvent("avw:project-config-updated", { detail: { projectRoot: SUMMARY_FIXTURE.projectRoot } }));
      await Promise.resolve();
    });
    await act(async () => {
      step5ResetDef.resolve(errorBody("temp-error", "临时失败"));
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByTestId("step5-reset-override-btn")).not.toBeDisabled());
  });
});

describe("F3d Darkroom & Library Regression Fixes", () => {
  it("D04b-04 & D04b-10: handoff selects already-selected item and silent refresh clears stale load error", async () => {
    const queueItems = [
      {
        entryKey: "keyframe:shot-001/keyframe-01",
        identityKey: "keyframe:shot-001/keyframe-01",
        kindGroup: "keyframe" as const,
        category: "keyframe" as const,
        categoryLabel: "关键帧",
        objectId: "shot-001",
        objectLabel: "镜头 1 · 关键帧 1",
        purpose: "keyframe-01",
        purposeLabel: "关键帧 1",
        shotId: "shot-001",
        displayName: "待选镜",
        mediaType: "image" as const,
        references: [],
        hasSelection: false,
        allReady: false,
        needsPick: true,
        upstreamChanged: false,
        selectedCandidate: null,
        candidates: [],
        jumpRoute: "images" as const,
        jumpParams: { shot: "shot-001" },
      },
      {
        entryKey: "keyframe:shot-002/keyframe-01",
        identityKey: "keyframe:shot-002/keyframe-01",
        kindGroup: "keyframe" as const,
        category: "keyframe" as const,
        categoryLabel: "关键帧",
        objectId: "shot-002",
        objectLabel: "镜头 2 · 关键帧 1",
        purpose: "keyframe-01",
        purposeLabel: "关键帧 1",
        shotId: "shot-002",
        displayName: "已选镜",
        mediaType: "image" as const,
        references: [],
        hasSelection: true,
        allReady: true,
        needsPick: false,
        upstreamChanged: false,
        selectedCandidate: null,
        candidates: [],
        jumpRoute: "images" as const,
        jumpParams: { shot: "shot-002" },
      },
    ];
    let queueCalls = 0;
    const api = routingApiRequest([
      {
        method: "GET",
        path: "/api/generation/picking-queue",
        respond: () => {
          queueCalls += 1;
          if (queueCalls === 1) return errorBody("queue-temp", "队列读取暂败");
          return okBody({
            derivedAt: "2026-12-25T00:00:00.000Z",
            counts: { total: 2, unpicked: 1, setting: 0, keyframe: 2, video: 0, selected: 1, upstreamChanged: 0 },
            items: queueItems,
          });
        },
      },
      { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [] }) },
      { method: "GET", path: "/api/generation/ledger", respond: () => okBody({ rows: [], costKind: "mock", summary: { totalCount: 0, estimatedTotal: 0, actualTotal: 0 } }) },
    ]);
    installDesktopStub({ apiRequest: api });
    setGenerationHandoff({ tab: "pick", entryKey: "keyframe:shot-002/keyframe-01", category: "all" });

    render(<GenerationPage />);
    await waitFor(() => expect(screen.getByTestId("gen-error")).toHaveTextContent("队列读取暂败"));

    act(() => {
      window.dispatchEvent(
        new CustomEvent(PROJECT_FILES_CHANGED_EVENT, {
          detail: { projectRoot: SUMMARY_FIXTURE.projectRoot, relPaths: ["outputs/a.png"], categories: ["media"] },
        }),
      );
    });
    await waitFor(() => expect(screen.queryByTestId("gen-error")).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId("gen-pick-filter-selected")).toHaveAttribute("aria-current", "true"));
    expect(screen.getByTestId("gen-pick-item-keyframe:shot-002/keyframe-01")).toBeInTheDocument();
  });

  it("D04b-03: task-completion polling issues fresh fetch instead of coalescing onto stale watcher fetch", async () => {
    vi.useFakeTimers();
    const watcherQueueDeferred = makeDeferred<ReturnType<typeof okBody>>();
    let queueCalls = 0;
    let taskCalls = 0;
    let ledgerCalls = 0;
    const runningTask = {
      id: "task-run-1",
      type: "generation",
      state: "running",
      flags: [],
      stages: [],
      createdAt: "2026-12-25T00:00:00.000Z",
      updatedAt: "2026-12-25T00:00:00.000Z",
    };
    const finishedTask = {
      ...runningTask,
      state: "finished",
      lifecycleState: "succeeded",
      result: { ok: true, data: {} },
    };
    const api = routingApiRequest([
      {
        method: "GET",
        path: "/api/generation/picking-queue",
        respond: () => {
          queueCalls += 1;
          if (queueCalls === 2) return watcherQueueDeferred.promise;
          return okBody({
            derivedAt: "2026-12-25T00:00:00.000Z",
            counts: { total: 0, unpicked: 0, setting: 0, keyframe: 0, video: 0, selected: 0, upstreamChanged: 0 },
            items: [],
          });
        },
      },
      {
        method: "GET",
        path: "/api/tasks",
        respond: () => {
          taskCalls += 1;
          return okBody({ tasks: [taskCalls === 1 ? runningTask : finishedTask] });
        },
      },
      {
        method: "GET",
        path: "/api/generation/ledger",
        respond: () => {
          ledgerCalls += 1;
          return okBody({ rows: [], costKind: "mock", summary: { totalCount: 0, estimatedTotal: 0, actualTotal: 0 } });
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<GenerationPage />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(queueCalls).toBe(1);

    // Start watcher-triggered coalesced silent refresh (held pending)
    act(() => {
      window.dispatchEvent(
        new CustomEvent(PROJECT_FILES_CHANGED_EVENT, {
          detail: { projectRoot: SUMMARY_FIXTURE.projectRoot, relPaths: ["outputs/a.png"], categories: ["media"] },
        }),
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(queueCalls).toBe(2);
    const ledgerBeforeFinish = ledgerCalls;

    // Advance timer so polling sees finishedTask (anyFinished === true) while watcher fetch is still unresolved
    await act(async () => {
      vi.advanceTimersByTime(1600);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(queueCalls).toBe(3);
    expect(ledgerCalls).toBeGreaterThan(ledgerBeforeFinish);

    await act(async () => {
      watcherQueueDeferred.resolve(
        okBody({
          derivedAt: "2026-12-25T00:00:00.000Z",
          counts: { total: 0, unpicked: 0, setting: 0, keyframe: 0, video: 0, selected: 0, upstreamChanged: 0 },
          items: [],
        }),
      );
      await Promise.resolve();
    });
  });

  it("D04b-06/07/08/09: LibraryPage file pre-check, version selector, late setting options, and not-open stop", async () => {
    const readSpy = vi.spyOn(FileReader.prototype, "readAsDataURL");
    const fetchSettingsDeferred = makeDeferred<ReturnType<typeof okBody>>();
    const assignPayloads: unknown[] = [];
    const croppedItem = makeRefItem({
      crops: [
        {
          id: "crop-1",
          rect: { x: 0, y: 0, width: 100, height: 100 },
          relativePath: ".cranefilm/cache/crops/crop-1.png",
          sha256: SHA_B,
          createdAt: "2026-12-25T00:00:00.000Z",
        },
      ],
    });
    const api = routingApiRequest([
      {
        method: "GET",
        path: /^\/api\/project\/references\?/u,
        respond: () => okBody({ items: [croppedItem], documents: [], counts: { all: 1, external: 1, freeform_gen: 0, unreferenced: 0, missing: 0 }, orphans: [] }),
      },
      { method: "GET", path: "/api/project/settings-entities", respond: () => fetchSettingsDeferred.promise },
      { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody(makeStep4View()) },
      {
        method: "POST",
        path: "/api/project/references/assign",
        respond: (_m, _p, body) => {
          assignPayloads.push(body);
          return okBody({ item: croppedItem });
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<LibraryPage />);
    await waitFor(() => expect(screen.getByTestId("library-page")).toBeInTheDocument());

    // D04b-06: oversized or unsupported drop skips FileReader and shows error
    const bigFile = new File(["x"], "huge.png", { type: "image/png" });
    Object.defineProperty(bigFile, "size", { value: 33 * 1024 * 1024 });
    fireEvent.drop(screen.getByTestId("library-page"), { dataTransfer: { files: [bigFile] } });
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("32MB"));
    expect(readSpy).not.toHaveBeenCalled();

    // D04b-07 & D04b-08: Assign dialog lets user choose 原图 vs crop, and preserves typed custom ID on late fetch
    fireEvent.click(screen.getByRole("button", { name: "指派" }));
    expect(screen.getByTestId("assign-version-select")).toHaveValue("");
    const idInput = screen.getByPlaceholderText("输入设定名称或编号") as HTMLInputElement;
    fireEvent.change(idInput, { target: { value: "chr-custom" } });
    await act(async () => {
      fetchSettingsDeferred.resolve(
        okBody({
          projectRoot: SUMMARY_FIXTURE.projectRoot,
          groups: [
            {
              category: "character",
              label: "角色",
              relPath: "02_世界设定/角色设定.md",
              entities: [{ entityId: "chr-001", category: "character", name: "主角", variants: [] }],
            },
          ],
        }),
      );
      await Promise.resolve();
    });
    expect(screen.getByTestId("assign-setting-select")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "确定" }));
    await waitFor(() => expect(assignPayloads.length).toBe(1));
    expect((assignPayloads[0] as Record<string, unknown>).cropId).toBeUndefined();
    expect((assignPayloads[0] as Record<string, unknown>).stableId).toBe("chr-custom");

    // Verify ApiError import stays exercised and navigate works cleanly
    expect(new ApiError("not-open", "closed", 200).code).toBe("not-open");
    navigate("open");
  });
});
