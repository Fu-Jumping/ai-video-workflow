// @vitest-environment jsdom
// V6-R4B Step 4 & Step 5 前端 P1 专项回归测试：
// - F-P1-14：VideosWorkspace 消费权威 maxShotSeconds 判定超限，且订阅 avw:project-config-updated 实时刷新工作台；
// - F-P1-15：on_demand 模式下删光最后 1 张关键帧后干净切回零关键帧空态；
// - F-P1-16：左栏点击切换镜头不触发全盘 GET 重载、切入 0 关键帧镜头清空旧草稿、
//   一键复制「画布执行/外部返修」实时读取未保存 draft、Step 5 尾部复制剪贴板失败降级、ref-pulse scene- 锚点与 TTL 防泄漏；
// - F-P1-17：无衔接帧镜头严禁混入全片无关衔接帧。
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  consumePendingRefJump,
  findRefPulseTarget,
  handleMarkdownRefNavigation,
  isSceneRefId,
  setPendingRefJump,
} from "../../src/ui/components/ui/ref-pulse.js";
import type { Step4WorkspaceView, Step5WorkspaceView } from "../../src/ui/lib/prompt-client.js";
import { navigate, registerNavigationGuard } from "../../src/ui/lib/router.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { ImagesWorkspace } from "../../src/ui/pages/steps/images-workspace.js";
import { VideosWorkspace } from "../../src/ui/pages/steps/videos-workspace.js";
import { SUMMARY_FIXTURE, installDesktopStub, okBody, resetUiState, routingApiRequest } from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

const LIB_ITEM_1 = {
  id: "ref-001",
  fileName: "hero.png",
  relativePath: "assets/library/references/hero.png",
  mediaKind: "image" as const,
  mime: "image/png",
  sha256: SHA_A,
  dHash: "0000000000000000",
  width: 512,
  height: 512,
  bytes: 1024,
  origin: "external" as const,
  sourceNote: "主角参考",
  intent: "character" as const,
  strength: "balanced" as const,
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
};

const LIB_ITEM_2 = {
  ...LIB_ITEM_1,
  id: "ref-002",
  fileName: "alley.png",
  relativePath: "assets/library/references/alley.png",
  sha256: SHA_B,
  creatorView: { ...LIB_ITEM_1.creatorView, title: "雨夜巷口场景图" },
};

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
    libraryItems: [LIB_ITEM_1, LIB_ITEM_2],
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
            relPath: "04_图片提示词/场-001/镜头组-001/镜头-001-关键帧-01.md",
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
              { id: "ref-001", referenceId: "ref-001", path: LIB_ITEM_1.relativePath, sha256: SHA_A, title: "林澈三视图", intent: "character", strength: "balanced" },
              { id: "ref-002", referenceId: "ref-002", path: LIB_ITEM_2.relativePath, sha256: SHA_B, title: "雨夜巷口场景图", intent: "scene_mood", strength: "balanced" },
            ],
            unlinkedRefs: [],
            leadText: "参考{{Image 1}}（林澈三视图）、{{Image 2}}（雨夜巷口场景图）。",
            visualBody: "第一镜雨夜木门特写",
            avoidTail: "避免：现代文字、水印。",
            assembledPrompt: "参考{{Image 1}}（林澈三视图）、{{Image 2}}（雨夜巷口场景图）。\n\n第一镜雨夜木门特写\n\n避免：现代文字、水印。",
            upstreamText: "第一镜雨夜木门特写",
            manualText: "第一镜雨夜木门特写",
            wordCount: 30,
            warnings: [],
            canvasCardText: "- 生图平台 / 模型：LibTV / GPT Image 2（lib-image-2.6-s）\n- 画幅比例：16:9\n- 参考图上传顺序：\n- {{Image 1}}：林澈三视图（assets/library/references/hero.png）\n- {{Image 2}}：雨夜巷口场景图（assets/library/references/alley.png）",
            negativeConstraints: ["避免：现代文字", "避免：水印"],
            negativeConstraintsText: "- 避免：现代文字\n- 避免：水印",
            candidates: [],
          },
        ],
      },
      {
        shotId: "shot-002",
        shotNumberLabel: "02",
        sceneId: "scene-001",
        groupId: "group-001",
        displayName: "零关键帧镜头",
        activeKeyframeId: "keyframe-01",
        keyframeSkipped: true,
        isOverridden: false,
        recheckReasons: [],
        keyframes: [],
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
    maxShotSeconds: 10,
    videoModelDisplayName: "Kling V2",
    transitionFrames: [
      {
        fileName: "镜头-009_衔接帧.png",
        relPath: "05_视频提示词/_衔接帧/镜头-009_衔接帧.png",
        token: "@镜头-009_衔接帧",
        matchedShotIds: ["shot-009"],
      },
    ],
    libraryItems: [LIB_ITEM_1, LIB_ITEM_2],
    shots: [
      {
        shotId: "shot-001",
        shotNumberLabel: "01",
        sceneId: "scene-001",
        groupId: "group-001",
        displayName: "雨夜推门",
        relPath: "05_视频提示词/场-001/镜头组-001/镜头-001.md",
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
        targetDurationSeconds: 12,
        effectiveGenDurationSeconds: 5,
        durationDeltaSeconds: -7,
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
          { id: "ref-001", referenceId: "ref-001", path: LIB_ITEM_1.relativePath, sha256: SHA_A, title: "林澈三视图", intent: "character", strength: "balanced" },
          { id: "ref-002", referenceId: "ref-002", path: LIB_ITEM_2.relativePath, sha256: SHA_B, title: "雨夜巷口场景图", intent: "scene_mood", strength: "balanced" },
        ],
        unlinkedRefs: [],
        leadBinding: "参考主体按顺序对应{{Mixed 1}}（林澈三视图）、{{Mixed 2}}（雨夜巷口场景图）。",
        overviewTask: "推门穿过雨夜巷口。",
        segments: [{ storyboardId: "sb-1", number: 1, durationSeconds: 12, rawText: "镜头1：推门进入巷口。", renderedText: "镜头1：推门进入巷口。" }],
        tailStyle: "冷峻写实胶片。 保留环境声、无配乐、无字幕。",
        assembledPrompt: "参考主体按顺序对应{{Mixed 1}}（林澈三视图）、{{Mixed 2}}（雨夜巷口场景图）。\n\n推门穿过雨夜巷口。\n\n镜头1：推门进入巷口。\n\n冷峻写实胶片。 保留环境声、无配乐、无字幕。",
        upstreamText: "推门穿过雨夜巷口。",
        manualText: "推门穿过雨夜巷口。",
        wordCount: 55,
        warnings: [],
        keyframeGate: { passed: true, total: 0, accepted: 0, unreviewedKeyframeIds: [], message: "本镜头无关键帧门槛。" },
        canvasCardText: "- 执行模型 / 规格：star-video2.5（mixed2video） · 16:9 · 目标 5 秒\n- 上传顺序 1（{{Mixed 1}}）：@林澈三视图（assets/library/references/hero.png）\n- 上传顺序 2（{{Mixed 2}}）：@雨夜巷口场景图（assets/library/references/alley.png）",
        negativeConstraints: ["无配乐、无字幕。", "画面里不要出现文字、字幕条、水印或平台角标。"],
        negativeConstraintsText: "- 无配乐、无字幕。\n- 画面里不要出现文字、字幕条、水印或平台角标。",
        transitionFrames: [],
        candidates: [],
      },
      {
        shotId: "shot-002",
        shotNumberLabel: "02",
        sceneId: "scene-001",
        groupId: "group-001",
        displayName: "巷尾回望",
        relPath: "05_视频提示词/场-001/镜头组-001/镜头-002.md",
        fileExists: true,
        keyframeSkipped: true,
        syncState: "auto",
        autoUpdatedFromUpstream: false,
        fileSha256: SHA_B,
        storedBaseSha256: SHA_B,
        upstreamBaseSha256: SHA_B,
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
        referenceOrder: [],
        unlinkedRefs: [],
        leadBinding: "",
        overviewTask: "第二镜巷尾回望。",
        segments: [{ storyboardId: "sb-2", number: 1, durationSeconds: 5, rawText: "镜头1：回头望向街灯。", renderedText: "镜头1：回头望向街灯。" }],
        tailStyle: "冷峻写实胶片。 保留环境声、无配乐、无字幕。",
        assembledPrompt: "第二镜巷尾回望。\n\n镜头1：回头望向街灯。\n\n冷峻写实胶片。 保留环境声、无配乐、无字幕。",
        upstreamText: "第二镜巷尾回望。",
        manualText: "第二镜巷尾回望。",
        wordCount: 36,
        warnings: [],
        keyframeGate: { passed: true, total: 0, accepted: 0, unreviewedKeyframeIds: [], message: "本镜头无关键帧门槛。" },
        transitionFrames: [],
        candidates: [],
      },
    ],
    ...overrides,
  };
}

function installClipboardSpy(): ReturnType<typeof vi.fn> {
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  return writeText;
}

describe("V6-R4B Step 4/5 前端 P1 综合回归", () => {
  beforeEach(() => {
    resetUiState();
    setOpenSummary(SUMMARY_FIXTURE);
    Element.prototype.scrollIntoView = vi.fn();
    installZeroExternalProbe();
  });

  afterEach(() => {
    cleanup();
    resetUiState();
    vi.useRealTimers();
    expectNoExternalCalls();
    restoreZeroExternalProbe();
  });

  it("F-P1-16 & F-P1-14 & F-P1-15 (Step 4)：点击镜头不重刷 GET、切 0 关键帧清空草稿、实时草稿组装一键复制、响应配置更新事件及删光关键帧", async () => {
    window.location.hash = "#/images?shot=shot-001";
    const clipboardSpy = installClipboardSpy();
    let step4GetCount = 0;
    let currentStep4 = makeStep4View();

    const api = routingApiRequest([
      {
        method: "GET",
        path: "/api/project/prompts/step4",
        respond: () => {
          step4GetCount += 1;
          return okBody(currentStep4);
        },
      },
      { method: "GET", path: "/api/project/prompts/model-catalog", respond: () => okBody({ imageModels: [], videoModels: [] }) },
      { method: "GET", path: "/api/generation/platform-status", respond: () => okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "模拟" }) },
      { method: "POST", path: "/api/project/prompts/sync-reference-order", respond: () => okBody({ ok: true }) },
      {
        method: "POST",
        path: "/api/project/prompts/step4/preview",
        respond: (_m, _p, body) => {
          const b = body as { leadText?: string; visualBody?: string; avoidTerms?: string[]; assembledPrompt?: string };
          const kf = currentStep4.shots[0]!.keyframes[0]!;
          const avoid = b.avoidTerms?.length ? `避免：${b.avoidTerms.join("、")}。` : kf.avoidTail;
          const lead = b.leadText ?? kf.leadText;
          const visual = b.visualBody ?? kf.visualBody;
          return okBody({
            ...kf,
            leadText: lead,
            visualBody: visual,
            assembledPrompt: b.assembledPrompt ?? `${lead}\n\n${visual}\n\n${avoid}`,
          });
        },
      },
      {
        method: "POST",
        path: "/api/project/prompts/step4/keyframes/delete",
        respond: () => okBody({ ...currentStep4.shots[0]!, keyframes: [] }),
      },
    ]);
    installDesktopStub({ apiRequest: api });

    const { rerender } = render(
      <ImagesWorkspace
        projectRoot={SUMMARY_FIXTURE.projectRoot}
        initialShotId="shot-001"
        onShotChange={(id) => navigate("images", { shot: id })}
      />,
    );

    expect(await screen.findByTestId("step4-visual-body-input")).toHaveValue("第一镜雨夜木门特写");
    expect(step4GetCount).toBe(1);

    // 1. 重排参考图槽位 + 改写画面正文与避坑词（未保存），一键复制「画布执行」与「外部返修」必须立即反映实时 draft
    const moveRightBtns = screen.getAllByRole("button", { name: "后移第1张" });
    fireEvent.click(moveRightBtns[0]!);
    fireEvent.change(screen.getByTestId("step4-visual-body-input"), { target: { value: "未保存的实时木门特写" } });
    fireEvent.click(screen.getByRole("button", { name: "单镜" }));
    fireEvent.change(screen.getByPlaceholderText("现代文字、水印"), { target: { value: "现代霓虹灯、塑料袋" } });

    await act(async () => {
      fireEvent.click(screen.getByTestId("step4-copy-canvas-card"));
    });
    expect(clipboardSpy).toHaveBeenCalledTimes(1);
    const canvasCopied = String(clipboardSpy.mock.calls[0]![0]);
    expect(canvasCopied).toContain("未保存的实时木门特写");
    expect(canvasCopied).toContain("{{Image 1}}：雨夜巷口场景图");
    expect(canvasCopied).toContain("{{Image 2}}：林澈三视图");
    expect(canvasCopied).toContain("现代霓虹灯");

    await act(async () => {
      fireEvent.click(screen.getByTestId("step4-copy-external-ai"));
    });
    expect(clipboardSpy).toHaveBeenCalledTimes(2);
    const externalCopied = String(clipboardSpy.mock.calls[1]![0]);
    expect(externalCopied).toContain("未保存的实时木门特写");
    expect(externalCopied).toContain("{{Image 1}}：雨夜巷口场景图");
    expect(externalCopied).toContain("塑料袋");

    // 2. 先保存/还原干净态再切往 0 关键帧镜头：必须零次额外 GET，且清空旧草稿展示零关键帧提示
    fireEvent.click(screen.getByTestId("step4-shot-shot-002"));
    expect(await screen.findByTestId("prompt-nav-guard-dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("prompt-nav-discard-btn"));
    await waitFor(() => expect(screen.getByTestId("step4-keyframe-mode-notice")).toBeInTheDocument());
    expect(step4GetCount).toBe(1);
    expect(screen.queryByTestId("step4-visual-body-input")).not.toBeInTheDocument();

    // 切回 shot-001 并通过外部 initialShotId 切往 0 关键帧镜头 shot-002，同样必须清空草稿（不留旧输入框）
    fireEvent.click(screen.getByTestId("step4-shot-shot-001"));
    expect(await screen.findByTestId("step4-visual-body-input")).toBeInTheDocument();
    expect(step4GetCount).toBe(1);

    rerender(
      <ImagesWorkspace
        projectRoot={SUMMARY_FIXTURE.projectRoot}
        initialShotId="shot-002"
        onShotChange={(id) => navigate("images", { shot: id })}
      />,
    );
    await waitFor(() => expect(screen.getByTestId("step4-keyframe-mode-notice")).toBeInTheDocument());
    expect(screen.queryByTestId("step4-visual-body-input")).not.toBeInTheDocument();
    expect(step4GetCount).toBe(1);

    // 3. 切回 shot-001 后触发 avw:project-config-updated：热刷新工作台配置（如 9:16）
    rerender(
      <ImagesWorkspace
        projectRoot={SUMMARY_FIXTURE.projectRoot}
        initialShotId="shot-001"
        onShotChange={(id) => navigate("images", { shot: id })}
      />,
    );
    expect(await screen.findByTestId("step4-visual-body-input")).toBeInTheDocument();

    currentStep4 = makeStep4View({ aspectRatio: "9:16", workflowProfile: "standard", keyframeMode: "on_demand" });
    await act(async () => {
      window.dispatchEvent(new CustomEvent("avw:project-config-updated", { detail: { aspectRatio: "9:16" } }));
    });
    await waitFor(() => expect(step4GetCount).toBe(2));
    expect(screen.getByTestId("step4-workflow-badge")).toHaveTextContent("标准 · 按需");

    // 4. on_demand 模式下允许删光最后 1 张关键帧并切到零关键帧提示态
    fireEvent.click(screen.getByTestId("delete-keyframe-btn"));
    await waitFor(() => expect(screen.getByTestId("step4-keyframe-mode-notice")).toBeInTheDocument());
  });

  it("F-P1-14 & F-P1-16 & F-P1-17 (Step 5)：消费权威 maxShotSeconds、配置广播热刷新、切镜不重拉 GET、实时草稿复制、尾部剪贴板失败降级、不串入全片衔接帧", async () => {
    window.location.hash = "#/videos?shot=shot-001";
    const clipboardSpy = installClipboardSpy();
    let step5GetCount = 0;
    let currentStep5 = makeStep5View({ maxShotSeconds: 10 });

    const api = routingApiRequest([
      {
        method: "GET",
        path: "/api/project/prompts/step5",
        respond: () => {
          step5GetCount += 1;
          return okBody(currentStep5);
        },
      },
      { method: "GET", path: "/api/project/prompts/model-catalog", respond: () => okBody({ imageModels: [], videoModels: [] }) },
      { method: "GET", path: "/api/generation/platform-status", respond: () => okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "模拟" }) },
      { method: "POST", path: "/api/project/prompts/sync-reference-order", respond: () => okBody({ ok: true }) },
      {
        method: "POST",
        path: "/api/project/prompts/step5/preview",
        respond: (_m, _p, body) => {
          const b = body as {
            leadBinding?: string;
            overviewTask?: string;
            styleLimit?: string;
            soundConstraints?: { keepAmbient: boolean; noMusic: boolean; noSubtitle: boolean };
          };
          const shot = currentStep5.shots[0]!;
          const lead = b.leadBinding ?? shot.leadBinding;
          const overview = b.overviewTask ?? shot.overviewTask;
          const sound = b.soundConstraints ?? shot.soundConstraints;
          const style = b.styleLimit ?? shot.styleLimit;
          const soundTokens = [
            sound.keepAmbient ? "保留环境声" : "",
            sound.noMusic ? "无配乐" : "",
            sound.noSubtitle ? "无字幕" : "",
          ].filter(Boolean);
          const tail = `${style}。${soundTokens.length > 0 ? ` ${soundTokens.join("、")}。` : ""}`;
          return okBody({
            ...shot,
            leadBinding: lead,
            overviewTask: overview,
            styleLimit: style,
            soundConstraints: sound,
            tailStyle: tail,
            assembledPrompt: `${lead}\n\n${overview}\n\n${shot.segments[0]!.rawText}\n\n${tail}`,
          });
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });

    render(
      <VideosWorkspace
        projectRoot={SUMMARY_FIXTURE.projectRoot}
        initialShotId="shot-001"
        onShotChange={(id) => navigate("videos", { shot: id })}
      />,
    );

    expect(await screen.findByTestId("step5-shot-shot-001")).toBeInTheDocument();
    expect(step5GetCount).toBe(1);

    // 1. F-P1-14：当权威上限为 10s 时，12s 的 shot-001 必须标为「超限」（不再硬编码 > 30）
    expect(screen.getByTestId("step5-shot-shot-001")).toHaveTextContent("超限");
    expect(screen.getByTestId("step5-workflow-badge")).toHaveTextContent("上限 10s");

    // 2. F-P1-17：当前镜头 transitionFrames 为 [] 时，绝不把 workspace.transitionFrames（镜头-009_衔接帧.png）灌入当前镜头
    expect(screen.queryByTestId("step5-transition-frames")).not.toBeInTheDocument();
    expect(screen.queryByText("镜头-009_衔接帧.png")).not.toBeInTheDocument();

    // 3. F-P1-16：重排参考槽位、修改绑定/声音约束后（未保存），「画布执行」与「外部返修」必须反映实时 draft
    const moveRightBtns = screen.getAllByRole("button", { name: "后移第1张" });
    fireEvent.click(moveRightBtns[0]!);
    fireEvent.change(screen.getByTestId("step5-lead-input"), { target: { value: "未保存的实时视频绑定语" } });
    fireEvent.click(screen.getByTestId("step5-sound-noMusic"));

    await act(async () => {
      fireEvent.click(screen.getByTestId("step5-copy-canvas-card"));
    });
    expect(clipboardSpy).toHaveBeenCalledTimes(1);
    const canvasCopied = String(clipboardSpy.mock.calls[0]![0]);
    expect(canvasCopied).toContain("未保存的实时视频绑定语");
    expect(canvasCopied).toContain("上传顺序 1（{{Mixed 1}}）：@雨夜巷口场景图");
    expect(canvasCopied).toContain("上传顺序 2（{{Mixed 2}}）：@林澈三视图");

    await act(async () => {
      fireEvent.click(screen.getByTestId("step5-copy-external-ai"));
    });
    expect(clipboardSpy).toHaveBeenCalledTimes(2);
    const externalCopied = String(clipboardSpy.mock.calls[1]![0]);
    expect(externalCopied).toContain("未保存的实时视频绑定语");
    expect(externalCopied).toContain("上传顺序 1（{{Mixed 1}}）：@雨夜巷口场景图");

    // 4. F-P1-16：尾部复制按钮在剪贴板失败时绝不误报成功
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn(async () => { throw new Error("clipboard denied"); }) },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("step5-tail-copy-prompt"));
    });
    expect(screen.getByTestId("step5-banner")).toHaveTextContent("无法写入剪贴板，请手动复制");

    // 5. F-P1-16：左侧栏点击切镜绝不重新发起 GET /api/project/prompts/step5
    fireEvent.click(screen.getByTestId("step5-shot-shot-002"));
    expect(await screen.findByTestId("prompt-nav-guard-dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("prompt-nav-discard-btn"));
    await waitFor(() => expect(screen.getByTestId("step5-overview-input")).toHaveValue("第二镜巷尾回望。"));
    expect(step5GetCount).toBe(1);

    // 6. F-P1-14：派发 avw:project-config-updated 后实时重载并解除 12s 超限状态（切到 30s）
    currentStep5 = makeStep5View({ maxShotSeconds: 30, videoModelDisplayName: "Seedance 2.5" });
    await act(async () => {
      window.dispatchEvent(new CustomEvent("avw:project-config-updated", { detail: { videoModel: "star-video2.5" } }));
    });
    await waitFor(() => expect(step5GetCount).toBe(2));
    expect(screen.getByTestId("step5-workflow-badge")).toHaveTextContent("Seedance 2.5（上限 30s）");
    expect(screen.getByTestId("step5-shot-shot-001")).not.toHaveTextContent("超限");
  });

  it("F-P1-16 ref-pulse：支持 scene- 锚点识别与跳转、TTL 过期清理且导航被拦截时回滚 pendingRefJump", () => {
    expect(isSceneRefId("scene-001")).toBe(true);
    expect(isSceneRefId("shot-001")).toBe(false);

    const container = document.createElement("div");
    const sceneNode = document.createElement("div");
    sceneNode.setAttribute("data-scene-id", "scene-001");
    container.appendChild(sceneNode);
    expect(findRefPulseTarget("scene-001", container)).toBe(sceneNode);

    // TTL 过期后不得继续泄漏到后续页面
    vi.useFakeTimers();
    setPendingRefJump("shot-007a");
    vi.advanceTimersByTime(16_000);
    expect(consumePendingRefJump()).toBeNull();
    vi.useRealTimers();

    // 导航守卫阻断跳转时必须回滚 pendingJumpRefId
    window.location.hash = "#/images";
    const unregister = registerNavigationGuard(() => {
      // 模拟用户取消离开当前页
    });
    try {
      const navResult = handleMarkdownRefNavigation("scene-001", { currentStep: "images" });
      expect(navResult.navigatedTo).toBeNull();
      expect(consumePendingRefJump()).toBeNull();
    } finally {
      unregister();
    }
  });
});
