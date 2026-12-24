// @vitest-environment jsdom
// Round 5 Track B UI 加固专项回归测试（P0-1/P0-2, P1-1..P1-8, P2-1..P2-6）。
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GenerationExtensionHost } from "../../src/ui/components/extensions/generation-extension-provider.js";
import {
  GenerationExtensionSlot,
  registerUiGenerationExtension,
} from "../../src/ui/components/extensions/generation-extension-slot.js";
import { CropDialog, ReferenceSlotBar, type AttachedReferenceSlot } from "../../src/ui/components/references/index.js";
import { ExternalLinkConfirmDialog } from "../../src/ui/components/ui/external-link-confirm-dialog.js";
import { SplitPane } from "../../src/ui/components/ui/split-pane.js";
import { ContentTree } from "../../src/ui/components/workspace/content-tree.js";
import { ProposalConfirmation, resetProposalSelections } from "../../src/ui/components/workspace/proposal-confirmation.js";
import { WriteModeBadge } from "../../src/ui/components/workspace/write-mode-notice.js";
import type { Step4WorkspaceView, Step5WorkspaceView } from "../../src/ui/lib/prompt-client.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { GenerationPage } from "../../src/ui/pages/generation-page.js";
import { OpenProjectPage } from "../../src/ui/pages/open-project-page.js";
import { OverviewPage } from "../../src/ui/pages/overview-page.js";
import { ImagesWorkspace } from "../../src/ui/pages/steps/images-workspace.js";
import { VideosWorkspace } from "../../src/ui/pages/steps/videos-workspace.js";
import { SUMMARY_FIXTURE, errorBody, installDesktopStub, okBody, resetUiState, routingApiRequest } from "./helpers.js";
import { proposalDetailFixture } from "./workbench-fixtures.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const SHA_C = "c".repeat(64);
const SHA_D = "d".repeat(64);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeLibraryItem(index: number, overrides: Record<string, unknown> = {}) {
  const id = `ref-${String(index).padStart(3, "0")}`;
  return {
    id,
    fileName: `ref-${index}.png`,
    relativePath: `assets/library/references/ref-${index}.png`,
    mediaKind: "image" as const,
    mime: "image/png",
    sha256: SHA_A,
    dHash: "0000000000000000",
    width: 512,
    height: 512,
    bytes: 1024,
    origin: "external" as const,
    sourceNote: `参考图 ${index}`,
    intent: "character" as const,
    strength: "balanced" as const,
    crops: [],
    usages: [],
    createdAt: "2026-12-08T00:00:00.000Z",
    updatedAt: "2026-12-08T00:00:00.000Z",
    missingOnDisk: false,
    unreferenced: false,
    creatorView: {
      title: `角色参考 ${index}`,
      originLabel: "外部导入",
      intentLabel: "人物参考",
      strengthLabel: "均衡",
      usageSummary: "未使用",
    },
    modelView: id,
    ...overrides,
  };
}

function makeStep4View(overrides: Partial<Step4WorkspaceView> = {}): Step4WorkspaceView {
  const lib1 = makeLibraryItem(1, {
    creatorView: { title: "林澈三视图", originLabel: "外部导入", intentLabel: "人物参考", strengthLabel: "均衡", usageSummary: "未使用" },
  });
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
    libraryItems: [lib1],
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
              { id: "ref-001", referenceId: "ref-001", path: lib1.relativePath, sha256: SHA_A, title: "林澈三视图", intent: "character", strength: "balanced" },
            ],
            unlinkedRefs: [],
            leadText: "参考{{Image 1}}（林澈三视图）。",
            visualBody: "初始雨夜木门特写",
            avoidTail: "避免：现代文字、水印。",
            assembledPrompt: "参考{{Image 1}}（林澈三视图）。\n\n初始雨夜木门特写\n\n避免：现代文字、水印。",
            upstreamText: "上游雨夜木门特写",
            manualText: "手工雨夜木门特写",
            wordCount: 30,
            warnings: [],
            canvasCardText: "- 生图平台 / 模型：LibTV（lib-image-2.6-s）",
            negativeConstraints: ["避免：现代文字"],
            negativeConstraintsText: "- 避免：现代文字",
            candidates: [],
          },
        ],
      },
    ],
    ...overrides,
  };
}

function makeStep5View(overrides: Partial<Step5WorkspaceView> = {}): Step5WorkspaceView {
  const lib1 = makeLibraryItem(1, {
    creatorView: { title: "林澈三视图", originLabel: "外部导入", intentLabel: "人物参考", strengthLabel: "均衡", usageSummary: "未使用" },
  });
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
    maxShotSeconds: 30,
    videoModelDisplayName: "Seedance 2.5",
    transitionFrames: [],
    libraryItems: [lib1],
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
        styleLimit: "冷峻写实胶片",
        projectDefaultStyleLimit: "冷峻写实胶片",
        soundConstraints: { keepAmbient: true, noMusic: true, noSubtitle: true },
        soundConflicts: [],
        strippedImageFlags: [],
        referenceOrder: [
          { id: "ref-001", referenceId: "ref-001", path: lib1.relativePath, sha256: SHA_A, title: "林澈三视图", intent: "character", strength: "balanced" },
        ],
        unlinkedRefs: [],
        leadBinding: "参考主体按顺序对应{{Mixed 1}}（林澈三视图）。",
        overviewTask: "推门穿过雨夜巷口。",
        segments: [{ storyboardId: "sb-1", number: 1, durationSeconds: 5, rawText: "镜头1：推门进入巷口。", renderedText: "镜头1：推门进入巷口。" }],
        tailStyle: "冷峻写实胶片。 保留环境声、无配乐、无字幕。",
        assembledPrompt: "参考主体按顺序对应{{Mixed 1}}（林澈三视图）。\n\n推门穿过雨夜巷口。\n\n镜头1：推门进入巷口。\n\n冷峻写实胶片。 保留环境声、无配乐、无字幕。",
        upstreamText: "上游视频提示词",
        manualText: "手工视频提示词",
        wordCount: 55,
        warnings: [],
        keyframeGate: { passed: true, total: 0, accepted: 0, unreviewedKeyframeIds: [], message: "本镜头无关键帧门槛。" },
        canvasCardText: "- 执行模型：star-video2.5",
        negativeConstraints: ["无配乐、无字幕。"],
        negativeConstraintsText: "- 无配乐、无字幕。",
        transitionFrames: [],
        candidates: [],
      },
    ],
    ...overrides,
  };
}

function makeOverviewDashboard() {
  return {
    projectName: SUMMARY_FIXTURE.projectName,
    logline: "一位年轻摊主在云端市集的一日经营。",
    sceneCount: 1,
    shotCount: 1,
    totalDurationSec: 5,
    keyframes: { ready: 1, total: 1 },
    videos: { ready: 0, total: 1 },
    steps: [
      { index: 1, key: "planning", title: "策划", status: "done", statusText: "已完成", route: "planning" },
      { index: 2, key: "settings", title: "设定", status: "done", statusText: "1/1", route: "settings" },
      { index: 3, key: "storyboard", title: "分镜", status: "done", statusText: "1场1镜", route: "storyboard" },
      { index: 4, key: "images", title: "生图", status: "done", statusText: "1/1", route: "images" },
      { index: 5, key: "videos", title: "生视频", status: "active", statusText: "0/1", route: "videos" },
      { index: 6, key: "production", title: "成片", status: "idle", statusText: "未开始", route: "production" },
      { index: 7, key: "publish", title: "发布", status: "idle", statusText: "未开始", route: "publish" },
    ],
    nextAction: { route: "generation", label: "去暗房选片", params: { tab: "pick" } },
    todos: [],
    scenes: [
      {
        sceneId: "scene-001",
        number: 1,
        title: "第 1 场",
        readyUnits: 1,
        totalUnits: 2,
        readyPct: 50,
        shots: [{ shotId: "shot-001", number: 1, name: "开场推门", durationSec: 5, kf: "ok", vid: "todo", todoCount: 0 }],
      },
    ],
  };
}

function makeVideoPickingEntry(overrides: Record<string, unknown> = {}) {
  return {
    entryKey: "video:shot-001",
    kindGroup: "video",
    category: "video",
    categoryLabel: "分镜视频",
    objectId: "shot-001",
    objectLabel: "开场推门",
    shotId: "shot-001",
    identityKey: "video:shot-001/视频",
    purpose: "视频",
    purposeLabel: "视频",
    jumpRoute: "videos",
    allReady: false,
    needsPick: true,
    hasSelection: false,
    upstreamChanged: false,
    mediaType: "video",
    durationSec: 5,
    prompt: "雨夜推门",
    references: [],
    candidates: [
      {
        version: 1,
        candidate: 1,
        fileName: "shot001_v1_c1.mp4",
        relativePath: "assets/videos/shot001_v1_c1.mp4",
        fileFound: true,
        selected: false,
        primary: true,
        humanState: "waiting",
        humanStateLabel: "待审核",
        reviewStatusLabel: "待审核",
        knownDefects: [],
      },
      {
        version: 1,
        candidate: 2,
        fileName: "shot001_v1_c2.mp4",
        relativePath: "assets/videos/shot001_v1_c2.mp4",
        fileFound: true,
        selected: false,
        primary: false,
        humanState: "waiting",
        humanStateLabel: "待审核",
        reviewStatusLabel: "待审核",
        knownDefects: [],
      },
    ],
    ...overrides,
  };
}

function emptyLedger() {
  return {
    rows: [],
    summary: { count: 0, estimatedAmount: 0, simulatedAmount: 0, unknownCount: 0 },
    byShot: {},
    byType: {},
    costKind: "simulated",
  };
}

function setNarrowViewport(narrow: boolean): void {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: narrow && query.includes("max-width"),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

describe("Round 5 Track B UI 加固回归", () => {
  const originalMatchMedia = window.matchMedia;

  beforeEach(() => {
    resetUiState();
    resetProposalSelections();
    registerUiGenerationExtension(null);
    setOpenSummary(SUMMARY_FIXTURE);
    Element.prototype.scrollIntoView = vi.fn();
    installZeroExternalProbe();
  });

  afterEach(() => {
    try {
      registerUiGenerationExtension(null);
      cleanup();
      resetUiState();
      resetProposalSelections();
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: originalMatchMedia,
      });
      vi.useRealTimers();
      vi.restoreAllMocks();
      expectNoExternalCalls();
    } finally {
      restoreZeroExternalProbe();
    }
  });

  it("P0-1: CropDialog 透传 res.crop；Step 4 与 Step 5 优先绑定 res.crop 而非 crops.at(-1)", async () => {
    const exactCrop = { id: "crop-exact", relativePath: ".cranefilm/cache/crops/exact.png", sha256: SHA_C };
    const staleLastCrop = { id: "crop-other", relativePath: ".cranefilm/cache/crops/other.png", sha256: SHA_D };
    const updatedItem = makeLibraryItem(1, { crops: [exactCrop, staleLastCrop] });
    const onCropped = vi.fn();

    installDesktopStub({
      apiRequest: routingApiRequest([
        {
          method: "POST",
          path: "/api/project/references/ref-001/crop",
          respond: () => okBody({ item: updatedItem, crop: exactCrop }),
        },
      ]),
    });

    const { unmount } = render(
      <CropDialog item={makeLibraryItem(1)} projectRoot={SUMMARY_FIXTURE.projectRoot} onClose={vi.fn()} onCropped={onCropped} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "裁切" }));
    await waitFor(() => expect(onCropped).toHaveBeenCalledWith(updatedItem, exactCrop));
    unmount();

    // Step 4: preview 接口应收到 exactCrop 而非 crops.at(-1)
    let step4PreviewBody: Record<string, unknown> | null = null;
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody(makeStep4View()) },
        {
          method: "POST",
          path: "/api/project/references/ref-001/crop",
          respond: () => okBody({ item: updatedItem, crop: exactCrop }),
        },
        {
          method: "POST",
          path: "/api/project/prompts/step4/preview",
          respond: (_m, _u, body) => {
            step4PreviewBody = (body ?? {}) as Record<string, unknown>;
            return okBody(makeStep4View().shots[0]!.keyframes[0]!);
          },
        },
      ]),
    });
    const view4 = render(<ImagesWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    fireEvent.click(await screen.findByTestId("step4-crop-btn-ref-001"));
    const dialog4 = await screen.findByTestId("reference-crop-dialog");
    fireEvent.click(within(dialog4).getByRole("button", { name: "裁切" }));
    await waitFor(() => expect(step4PreviewBody).not.toBeNull());
    expect((step4PreviewBody!.referenceOrder as Array<Record<string, unknown>>)[0]).toMatchObject({
      cropId: "crop-exact",
      path: ".cranefilm/cache/crops/exact.png",
      sha256: SHA_C,
    });
    view4.unmount();

    // Step 5: preview 接口同样绑定 exactCrop
    let step5PreviewBody: Record<string, unknown> | null = null;
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/project/prompts/step5", respond: () => okBody(makeStep5View()) },
        {
          method: "POST",
          path: "/api/project/references/ref-001/crop",
          respond: () => okBody({ item: updatedItem, crop: exactCrop }),
        },
        {
          method: "POST",
          path: "/api/project/prompts/step5/preview",
          respond: (_m, _u, body) => {
            step5PreviewBody = (body ?? {}) as Record<string, unknown>;
            return okBody(makeStep5View().shots[0]!);
          },
        },
      ]),
    });
    render(<VideosWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    fireEvent.click(await screen.findByTestId("step5-crop-btn-ref-001"));
    const dialog5 = await screen.findByTestId("reference-crop-dialog");
    fireEvent.click(within(dialog5).getByRole("button", { name: "裁切" }));
    await waitFor(() => expect(step5PreviewBody).not.toBeNull());
    expect((step5PreviewBody!.referenceOrder as Array<Record<string, unknown>>)[0]).toMatchObject({
      cropId: "crop-exact",
      path: ".cranefilm/cache/crops/exact.png",
      sha256: SHA_C,
    });
  });

  it("P0-2: GenerationDispatchModal 在模型 modes 缺失或非数组时安全降级不崩溃", async () => {
    installDesktopStub({
      apiRequest: routingApiRequest([
        {
          method: "GET",
          path: "/api/extensions/generation/status",
          respond: () => okBody({ mounted: true, providerId: "mock", configured: true, displayName: "Mock", statusMessage: "就绪" }),
        },
        {
          method: "GET",
          path: /^\/api\/extensions\/generation\/models(?:\?.*)?$/u,
          respond: () =>
            okBody({
              mounted: true,
              providerId: "mock",
              modality: "image",
              items: [
                { key: "model-no-modes", name: "无模式字段" },
                { key: "model-bad-modes", name: "异常模式字段", modes: null },
                { key: "model-str-modes", name: "字符串模式字段", modes: "t2i" },
                { key: "model-obj-modes", name: "对象模式字段", modes: { t2i: true } },
                { key: "model-num-modes", name: "数字模式字段", modes: 42 },
              ],
            }),
        },
        {
          method: "POST",
          path: "/api/extensions/generation/quote",
          respond: () => okBody({ mounted: true, supported: false, message: "暂不支持报价" }),
        },
      ]),
    });

    render(
      <>
        <GenerationExtensionHost projectRoot={SUMMARY_FIXTURE.projectRoot} />
        <GenerationExtensionSlot slotId="step2-setting" modality="image" targetId="阿岚" prompt="测试词" />
      </>,
    );

    fireEvent.click(await screen.findByTestId("gen-ext-trigger-step2-setting"));
    const modelSelect = await screen.findByTestId("gen-ext-model-select");
    await waitFor(() => expect(modelSelect).toHaveValue("model-no-modes"));
    fireEvent.change(modelSelect, { target: { value: "model-bad-modes" } });
    expect(modelSelect).toHaveValue("model-bad-modes");
    fireEvent.change(modelSelect, { target: { value: "model-str-modes" } });
    expect(modelSelect).toHaveValue("model-str-modes");
    fireEvent.change(modelSelect, { target: { value: "model-obj-modes" } });
    expect(modelSelect).toHaveValue("model-obj-modes");
    fireEvent.change(modelSelect, { target: { value: "model-num-modes" } });
    expect(modelSelect).toHaveValue("model-num-modes");
  });

  it("P1-1: 即梦内联授权通过 authBusyRef 防同步重入，并在取消等待/卸载后迟到返回时主动取消 deviceCode", async () => {
    let currentStart = deferred<ReturnType<typeof okBody>>();
    let startCalls = 0;
    const canceledCodes: string[] = [];

    installDesktopStub({
      apiRequest: routingApiRequest([
        {
          method: "GET",
          path: "/api/extensions/generation/status",
          respond: () =>
            okBody({
              mounted: true,
              providerId: "dreamina",
              configured: true,
              authRequired: true,
              displayName: "即梦",
              statusMessage: "未登录",
            }),
        },
        {
          method: "GET",
          path: /^\/api\/extensions\/generation\/models(?:\?.*)?$/u,
          respond: () => okBody({ mounted: true, providerId: "dreamina", modality: "image", items: [{ key: "seedream_5.5", name: "Seedream 5.5", modes: ["t2i"] }] }),
        },
        {
          method: "POST",
          path: "/api/extensions/generation/quote",
          respond: () => okBody({ mounted: true, supported: false, code: "auth_required", message: "暂未登录即梦" }),
        },
        {
          method: "POST",
          path: "/api/extensions/generation/dreamina/auth/start",
          respond: () => {
            startCalls += 1;
            return currentStart.promise;
          },
        },
        {
          method: "POST",
          path: "/api/extensions/generation/dreamina/auth/cancel",
          respond: (_m, _u, body) => {
            const dc = (body as { deviceCode?: string } | undefined)?.deviceCode;
            if (dc) canceledCodes.push(dc);
            return okBody({ cancelled: true });
          },
        },
      ]),
    });

    const view = render(
      <>
        <GenerationExtensionHost projectRoot={SUMMARY_FIXTURE.projectRoot} />
        <GenerationExtensionSlot slotId="step2-setting" modality="image" targetId="阿岚" prompt="测试" />
      </>,
    );

    fireEvent.click(await screen.findByTestId("gen-ext-trigger-step2-setting"));
    const authBtn = await screen.findByTestId("gen-ext-modal-dreamina-auth");
    // 1) 同步双击只发出 1 次 start 请求；点击弹窗内「取消等待」后迟到返回的 deviceCode 必须主动回收
    fireEvent.click(authBtn);
    fireEvent.click(authBtn);
    expect(startCalls).toBe(1);

    const cancelWaitBtn = await screen.findByTestId("gen-ext-modal-dreamina-cancel-wait");
    fireEvent.click(cancelWaitBtn);
    const firstStart = currentStart;
    await act(async () => {
      firstStart.resolve(
        okBody({
          status: "authorization_required",
          deviceCode: "dev-cancelled-001",
          verificationUri: "https://jimeng.jianying.com/auth",
          message: "待授权",
        }),
      );
    });
    await waitFor(() => expect(canceledCodes).toEqual(["dev-cancelled-001"]));

    // 2) 取消后锁已解除，可重新发起；卸载后再收到 start 返回的 deviceCode 同样主动回收
    currentStart = deferred<ReturnType<typeof okBody>>();
    const retryAuthBtn = await screen.findByTestId("gen-ext-modal-dreamina-auth");
    await waitFor(() => expect(retryAuthBtn).not.toBeDisabled());
    fireEvent.click(retryAuthBtn);
    expect(startCalls).toBe(2);

    view.unmount();
    await act(async () => {
      currentStart.resolve(
        okBody({
          status: "authorization_required",
          deviceCode: "dev-leaked-123",
          verificationUri: "https://jimeng.jianying.com/auth",
          message: "待授权",
        }),
      );
    });
    await waitFor(() => expect(canceledCodes).toEqual(["dev-cancelled-001", "dev-leaked-123"]));
  });

  it("P1-2: OpenProjectPage 在 initialAction='new' 下异步更新 defaultWorkspaceDir 不重开已关闭弹层", async () => {
    const settingsDeferred = deferred<ReturnType<typeof okBody>>();
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings", respond: () => settingsDeferred.promise },
      ]),
    });

    render(<OpenProjectPage initialAction="new" />);
    expect(await screen.findByTestId("create-project-dialog")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(screen.queryByTestId("create-project-dialog")).not.toBeInTheDocument();

    await act(async () => {
      settingsDeferred.resolve(okBody({ defaultWorkspaceDir: "D:/异步目录" }));
    });
    act(() => {
      window.dispatchEvent(new CustomEvent("avw-settings-updated", { detail: { defaultWorkspaceDir: "E:/新目录" } }));
    });
    expect(screen.queryByTestId("create-project-dialog")).not.toBeInTheDocument();
  });

  it("P1-3: OpenProjectPage 同步锁住 selectDirectory 防重入，且弹窗关闭后丢弃迟到剧本导入", async () => {
    const dirDeferred = deferred<string | null>();
    const selectDirectory = vi.fn(() => dirDeferred.promise);
    installDesktopStub({
      selectDirectory,
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings", respond: () => okBody({ defaultWorkspaceDir: null }) },
      ]),
    });

    const view = render(<OpenProjectPage />);
    const openBtn = screen.getByTestId("open-existing-button");
    fireEvent.click(openBtn);
    fireEvent.click(openBtn);
    expect(selectDirectory).toHaveBeenCalledTimes(1);

    await act(async () => {
      dirDeferred.resolve(null);
    });
    await waitFor(() => expect(openBtn).not.toBeDisabled());

    // 打开新建弹窗，导入迟到文件后立即关闭并重开弹窗（此时 dialogOpen 仍为 true），会话编号必须拦截迟到内容
    fireEvent.click(screen.getByTestId("open-create-modal"));
    const scriptRadio = within(screen.getByTestId("create-starter-mode")).getByRole("radio", { name: "有剧本" });
    fireEvent.click(scriptRadio);
    const readTextDeferred = deferred<string>();
    const fakeFile = new File(["temp"], "slow.txt", { type: "text/plain" });
    Object.defineProperty(fakeFile, "text", { value: () => readTextDeferred.promise });
    const fileInput = screen.getByTestId("import-script-file-input");
    fireEvent.change(fileInput, { target: { files: [fakeFile] } });
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    fireEvent.click(screen.getByTestId("open-create-modal"));
    fireEvent.click(within(screen.getByTestId("create-starter-mode")).getByRole("radio", { name: "有剧本" }));

    await act(async () => {
      readTextDeferred.resolve("迟到剧本正文");
    });

    expect(screen.getByTestId("create-initial-script")).toHaveValue("");
    view.unmount();
  });

  it("P1-4: OverviewPage 慢体检不阻塞主看板、刷新体检失败保留旧状态、刷新看板失败可关闭且切项目收起更多菜单", async () => {
    let dashboardFails = false;
    let healthFails = false;
    const slowHealth = deferred<ReturnType<typeof okBody>>();
    let useSlowHealth = true;
    installDesktopStub({
      apiRequest: routingApiRequest([
        {
          method: "GET",
          path: "/api/project/overview-dashboard",
          respond: () => (dashboardFails ? errorBody("refresh-failed", "刷新总览失败") : okBody(makeOverviewDashboard())),
        },
        {
          method: "POST",
          path: "/api/project/auto-health-check",
          respond: () => {
            if (useSlowHealth) return slowHealth.promise;
            return healthFails
              ? errorBody("health-boom", "体检暂不可用")
              : okBody({
                  checkedAt: "2026-12-09T00:00:00.000Z",
                  writeMode: "approval",
                  autoFixedCount: 0,
                  remainingIssueCount: 0,
                  status: "ok",
                  summaryText: "体检通过",
                  details: { issues: [], autoFixedItems: [], warnings: [] },
                });
          },
        },
        { method: "POST", path: "/api/project/refresh", respond: () => okBody(SUMMARY_FIXTURE) },
      ]),
    });

    const { rerender } = render(<OverviewPage />);
    // 慢体检尚未返回时，主看板已先行渲染
    expect(await screen.findByTestId("overview-project-name")).toHaveTextContent(SUMMARY_FIXTURE.projectName);
    expect(screen.queryByTestId("overview-error")).not.toBeInTheDocument();
    expect(screen.queryByTestId("overview-health-badge")).not.toBeInTheDocument();

    // 体检返回后展示徽标
    await act(async () => {
      slowHealth.resolve(
        okBody({
          checkedAt: "2026-12-09T00:00:00.000Z",
          writeMode: "approval",
          autoFixedCount: 0,
          remainingIssueCount: 0,
          status: "ok",
          summaryText: "结构完整",
          details: { issues: [], autoFixedItems: [], warnings: [] },
        }),
      );
    });
    expect(await screen.findByTestId("overview-health-badge")).toHaveTextContent("结构完整");

    // 已有 dashboard 时刷新失败（且体检也瞬时失败）：展示可关闭行内错误条并保留原页面与旧体检徽标
    useSlowHealth = false;
    dashboardFails = true;
    healthFails = true;
    fireEvent.click(screen.getByTestId("overview-refresh"));
    const inlineErr = await screen.findByTestId("overview-inline-error");
    expect(inlineErr).toHaveAttribute("role", "alert");
    expect(inlineErr).toHaveTextContent("刷新总览失败");
    expect(screen.getByTestId("overview-project-name")).toBeInTheDocument();
    expect(screen.getByTestId("overview-health-badge")).toHaveTextContent("结构完整");

    fireEvent.click(screen.getByTestId("overview-inline-error-dismiss"));
    expect(screen.queryByTestId("overview-inline-error")).not.toBeInTheDocument();

    // 展开更多菜单后切换 projectRoot：必须自动收起
    dashboardFails = false;
    healthFails = false;
    fireEvent.click(screen.getByTestId("overview-more-btn"));
    expect(screen.getByTestId("overview-more-menu")).toBeInTheDocument();
    act(() => {
      setOpenSummary({ ...SUMMARY_FIXTURE, projectRoot: "E:/夹具/另一个项目", projectName: "另一个项目" });
    });
    rerender(<OverviewPage />);
    await waitFor(() => expect(screen.queryByTestId("overview-more-menu")).not.toBeInTheDocument());
  });

  it("P1-5, P1-6 & P2-6: GenerationPage 视频 onPlay/onPause 与 play() 拒接回退、切 compareMode 暂停、迟到瑕疵不误清、卸载守卫与共享 IME 守卫", async () => {
    const defectDeferred = deferred<ReturnType<typeof okBody>>();
    const queueDeferred = deferred<ReturnType<typeof okBody>>();
    let useDeferredQueue = false;
    let defectCalls = 0;
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.reject(new Error("autoplay blocked")));
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    installDesktopStub({
      apiRequest: routingApiRequest([
        {
          method: "GET",
          path: "/api/generation/picking-queue",
          respond: () => (useDeferredQueue ? queueDeferred.promise : okBody({
            counts: { all: 1, setting: 0, keyframe: 0, video: 1, selected: 0, needsPick: 1 },
            items: [makeVideoPickingEntry()],
          })),
        },
        { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [] }) },
        { method: "GET", path: "/api/generation/ledger", respond: () => okBody(emptyLedger()) },
        {
          method: "POST",
          path: "/api/media/defects",
          respond: () => {
            defectCalls += 1;
            return defectDeferred.promise;
          },
        },
      ]),
    });

    const view = render(<GenerationPage />);
    const heroVideo = await screen.findByTestId("gen-hero-video");

    // onPlay / onPause 同步播放状态
    fireEvent.play(heroVideo);
    const toggleBtn = screen.getByTestId("gen-video-play-toggle");
    expect(toggleBtn).toHaveTextContent("暂停");
    fireEvent.pause(heroVideo);
    expect(toggleBtn).toHaveTextContent("播放");

    // play() 返回 rejected promise 时回到未播放态
    Object.defineProperty(heroVideo, "paused", { configurable: true, value: true });
    fireEvent.click(toggleBtn);
    await waitFor(() => expect(playSpy).toHaveBeenCalled());
    await waitFor(() => expect(toggleBtn).toHaveTextContent("播放"));

    // 切换 compareMode 触发 pause 且保留同一候选尚未保存的瑕疵输入草稿
    const defectInput = screen.getByTestId("gen-defect-input");
    fireEvent.change(defectInput, { target: { value: "穿帮瑕疵" } });
    pauseSpy.mockClear();
    fireEvent.click(screen.getByTestId("gen-compare-toggle"));
    expect(pauseSpy).toHaveBeenCalled();
    expect(screen.getByTestId("gen-defect-input")).toHaveValue("穿帮瑕疵");
    fireEvent.click(screen.getByTestId("gen-compare-toggle"));
    expect(screen.getByTestId("gen-defect-input")).toHaveValue("穿帮瑕疵");

    // P2-6: 共享 keyboard-guards.ts 支持 key === "Process" 的 IME 合成态拦截
    fireEvent.keyDown(defectInput, { key: "Process" });
    expect(defectCalls).toBe(0);

    // 瑕疵保存迟到返回：切换候选后不能误清新候选输入框
    fireEvent.click(screen.getByTestId("gen-defect-add"));
    expect(defectCalls).toBe(1);

    fireEvent.click(within(screen.getByTestId("gen-filmstrip-1-2")).getByText("预览"));
    expect(within(screen.getByTestId("gen-filmstrip-1-2")).getByText("当前")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("gen-defect-input"), { target: { value: "新候选草稿" } });
    await act(async () => {
      defectDeferred.resolve(okBody({ knownDefects: ["穿帮瑕疵"] }));
    });
    expect(screen.getByTestId("gen-defect-input")).toHaveValue("新候选草稿");

    // 卸载后在途请求迟到响应不报错
    view.unmount();
    useDeferredQueue = true;
    const lateView = render(<GenerationPage />);
    lateView.unmount();
    await act(async () => {
      queueDeferred.resolve(okBody({ items: [] }));
    });
    expect(consoleErrorSpy).not.toHaveBeenCalledWith(expect.stringContaining("unmounted"));
  });

  it("P1-7 & P1-8: Step 4/5 窄窗 Escape 关闭素材选择器与抽屉，切项目关抽屉，且单镜切换递增 previewSeq 阻断旧预览", async () => {
    setNarrowViewport(true);

    // Step 4
    const step4PreviewDeferred = deferred<ReturnType<typeof okBody>>();
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody(makeStep4View()) },
        { method: "POST", path: "/api/project/prompts/step4/preview", respond: () => step4PreviewDeferred.promise },
      ]),
    });
    const view4 = render(<ImagesWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    await screen.findByRole("button", { name: "单镜" });

    // 先点「全片」发起慢 preview，再切「单镜」，迟到 preview 不得覆盖回 inherit
    fireEvent.click(screen.getByRole("button", { name: "全片" }));
    fireEvent.click(screen.getByRole("button", { name: "单镜" }));
    await act(async () => {
      step4PreviewDeferred.resolve(
        okBody({
          ...makeStep4View().shots[0]!.keyframes[0]!,
          avoidMode: "inherit",
          leadText: "旧预览覆盖",
        }),
      );
    });
    expect(screen.getByRole("button", { name: "单镜" })).toHaveClass("bg-primary");

    // 窄窗打开右抽屉与素材选择器，按 Escape 应同时关闭
    fireEvent.click(screen.getByTestId("images-right-toggle"));
    const openPickerBtn4 = screen.getByRole("button", { name: /从库添加/ });
    fireEvent.click(openPickerBtn4);
    expect(screen.getByTestId("step4-library-picker")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("step4-library-picker")).not.toBeInTheDocument());
    expect(document.querySelector(".is-drawer-open")).toBeNull();

    // 切换 projectRoot 关闭抽屉
    fireEvent.click(screen.getByTestId("images-right-toggle"));
    expect(document.querySelector(".is-drawer-open")).not.toBeNull();
    view4.rerender(<ImagesWorkspace projectRoot="E:/夹具/项目B" />);
    await waitFor(() => expect(document.querySelector(".is-drawer-open")).toBeNull());
    view4.unmount();

    // Step 5
    const step5PreviewDeferred = deferred<ReturnType<typeof okBody>>();
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/project/prompts/step5", respond: () => okBody(makeStep5View()) },
        { method: "POST", path: "/api/project/prompts/step5/preview", respond: () => step5PreviewDeferred.promise },
      ]),
    });
    const view5 = render(<VideosWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    const singleBtn5 = await screen.findByTestId("step5-style-override-btn");
    fireEvent.click(screen.getByRole("button", { name: "全片" }));
    fireEvent.click(singleBtn5);
    await act(async () => {
      step5PreviewDeferred.resolve(
        okBody({
          ...makeStep5View().shots[0]!,
          styleLimitMode: "inherit",
          styleLimit: "旧预览风格",
        }),
      );
    });
    expect(singleBtn5).toHaveClass("bg-primary");

    fireEvent.click(screen.getByTestId("videos-right-toggle"));
    fireEvent.click(screen.getByRole("button", { name: /从库添加/ }));
    expect(screen.getByTestId("step5-library-picker")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("step5-library-picker")).not.toBeInTheDocument());
    expect(document.querySelector(".is-drawer-open")).toBeNull();

    fireEvent.click(screen.getByTestId("videos-right-toggle"));
    expect(document.querySelector(".is-drawer-open")).not.toBeNull();
    view5.rerender(<VideosWorkspace projectRoot="E:/夹具/项目B" />);
    await waitFor(() => expect(document.querySelector(".is-drawer-open")).toBeNull());
  });

  it("P2-1: ExternalLinkConfirmDialog 通过 openingRef 同步拦截双击，切换 url 后解除锁定", async () => {
    const firstConfirm = deferred<void>();
    const onConfirm = vi.fn(() => firstConfirm.promise);
    const onClose = vi.fn();

    const { rerender } = render(
      <ExternalLinkConfirmDialog url="https://example.com/one" onClose={onClose} onConfirm={onConfirm} />,
    );
    const confirmBtn = screen.getByTestId("external-link-confirm");
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);
    expect(onConfirm).toHaveBeenCalledTimes(1);

    rerender(<ExternalLinkConfirmDialog url="https://example.com/two" onClose={onClose} onConfirm={onConfirm} />);
    fireEvent.click(screen.getByTestId("external-link-confirm"));
    expect(onConfirm).toHaveBeenCalledTimes(2);
    await act(async () => {
      firstConfirm.resolve(undefined);
    });
  });

  it("P2-2: SplitPane 与 ContentTree 忽略右键拖拽，且 ContentTree 折叠时清理窗口监听", () => {
    const splitView = render(
      <SplitPane left={<div>左</div>} right={<div>右</div>} collapsed={false} initialRightWidth={420} />,
    );
    const divider = screen.getByTestId("split-pane-divider");
    fireEvent.mouseDown(divider, { clientX: 500, button: 2 });
    fireEvent.mouseMove(window, { clientX: 440 });
    expect(divider).toHaveAttribute("aria-valuenow", "420");
    splitView.unmount();

    const treeView = render(
      <ContentTree
        summary={SUMMARY_FIXTURE}
        documents={[]}
        selectedDocument={null}
        onSelectDocument={() => undefined}
        onSelectShot={() => undefined}
      />,
    );
    const resizer = screen.getByTestId("content-tree-resizer");
    const initialWidth = resizer.getAttribute("aria-valuenow");
    fireEvent.mouseDown(resizer, { clientX: 200, button: 2 });
    fireEvent.mouseMove(window, { clientX: 300 });
    expect(resizer).toHaveAttribute("aria-valuenow", initialWidth);

    // 左键开始拖拽后折叠并重新展开，后续 mousemove 不得继续改变宽度
    fireEvent.mouseDown(resizer, { clientX: 200, button: 0 });
    fireEvent.click(screen.getByRole("button", { name: "收起分镜与镜头" }));
    fireEvent.mouseMove(window, { clientX: 340 });
    fireEvent.click(screen.getByRole("button", { name: "展开分镜与镜头" }));
    expect(screen.getByTestId("content-tree-resizer")).toHaveAttribute("aria-valuenow", initialWidth);
    treeView.unmount();
  });

  it("P2-3: ProposalConfirmation 在提案为 stale 时不渲染单项复选框", () => {
    const base = proposalDetailFixture();
    const staleDetail = {
      ...base,
      record: { ...base.record, status: "stale" as const, staleReason: "原文已变动" },
    };
    render(<ProposalConfirmation detail={staleDetail} checked={new Set()} onToggle={vi.fn()} onReplace={vi.fn()} />);
    expect(screen.getByTestId("proposal-stale-notice")).toBeInTheDocument();
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
  });

  it("P2-4: WriteModeBadge 用 inFlightRef 防同步重入（switchMode 与 retryLoadMode），并在并发 avw-settings-updated 后仍能恢复可点击", async () => {
    const saveDeferred = deferred<ReturnType<typeof okBody>>();
    let saveCalls = 0;
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
        {
          method: "PUT",
          path: "/api/settings",
          respond: () => {
            saveCalls += 1;
            return saveDeferred.promise;
          },
        },
      ]),
    });

    const view1 = render(<WriteModeBadge />);
    const badge = await screen.findByTestId("write-mode-notice");
    fireEvent.click(badge);
    const directOption = screen.getByTestId("write-mode-option-direct");
    // 同步双击切换写入模式只应发起 1 次保存请求
    fireEvent.click(directOption);
    fireEvent.click(directOption);
    expect(saveCalls).toBe(1);
    expect(badge).toBeDisabled();

    // 中途收到外部配置更新使 requestSeqRef 递增
    act(() => {
      window.dispatchEvent(new CustomEvent("avw-settings-updated", { detail: { writeMode: { value: "readonly", source: "settings" } } }));
    });
    expect(badge).toHaveAttribute("data-mode", "readonly");

    await act(async () => {
      saveDeferred.resolve(okBody({ writeMode: { value: "direct", source: "settings" } }));
    });
    await waitFor(() => expect(badge).not.toBeDisabled());
    view1.unmount();

    // retryLoadMode 同步双击只应发起 1 次重试请求
    let getCalls = 0;
    const retryDeferred = deferred<ReturnType<typeof okBody>>();
    installDesktopStub({
      apiRequest: routingApiRequest([
        {
          method: "GET",
          path: "/api/settings/write-mode",
          respond: () => {
            getCalls += 1;
            return getCalls === 1 ? errorBody("temp-fail", "临时失败") : retryDeferred.promise;
          },
        },
      ]),
    });
    render(<WriteModeBadge />);
    const unknownBadge = await screen.findByTestId("write-mode-notice");
    expect(unknownBadge).toHaveAttribute("data-mode", "unknown");
    expect(getCalls).toBe(1);
    fireEvent.click(unknownBadge);
    fireEvent.click(unknownBadge);
    expect(getCalls).toBe(2);
    expect(unknownBadge).toBeDisabled();

    await act(async () => {
      retryDeferred.resolve(okBody({ mode: "approval", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" }));
    });
    await waitFor(() => expect(unknownBadge).not.toBeDisabled());
    expect(unknownBadge).toHaveAttribute("data-mode", "approval");
  });

  it("P2-5: ReferenceSlotBar 缩略图禁拖且非内部拖拽不阻止默认 dragOver/drop", () => {
    const slots: AttachedReferenceSlot[] = [
      { id: "s1", path: "a.png", sha256: SHA_A, title: "图一", intent: "character", strength: "balanced" },
      { id: "s2", path: "b.png", sha256: SHA_B, title: "图二", intent: "scene_mood", strength: "balanced" },
    ];
    render(<ReferenceSlotBar slots={slots} projectRoot={SUMMARY_FIXTURE.projectRoot} onChangeSlots={vi.fn()} />);

    const img = screen.getByRole("img", { name: "图一" });
    expect(img).toHaveAttribute("draggable", "false");

    const slot1 = screen.getByTestId("reference-slot-1");
    const slot2 = screen.getByTestId("reference-slot-2");

    const externalDragOver = new Event("dragover", { bubbles: true, cancelable: true });
    slot2.dispatchEvent(externalDragOver);
    expect(externalDragOver.defaultPrevented).toBe(false);

    const externalDrop = new Event("drop", { bubbles: true, cancelable: true });
    slot2.dispatchEvent(externalDrop);
    expect(externalDrop.defaultPrevented).toBe(false);

    fireEvent.dragStart(slot1);
    const internalDragOver = new Event("dragover", { bubbles: true, cancelable: true });
    slot2.dispatchEvent(internalDragOver);
    expect(internalDragOver.defaultPrevented).toBe(true);
    const internalDrop = new Event("drop", { bubbles: true, cancelable: true });
    slot2.dispatchEvent(internalDrop);
    expect(internalDrop.defaultPrevented).toBe(true);
  });
});
