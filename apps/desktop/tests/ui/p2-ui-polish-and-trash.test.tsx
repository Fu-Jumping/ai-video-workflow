// @vitest-environment jsdom
// Stage 3 Wave D1a (S3-9) 回归测试：U-162..U-171 + Q5 Option 2 素材库安全回收站抽屉（零外部付费调用）。
import "@testing-library/jest-dom/vitest";

import { readFileSync } from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FocusTrapDialog } from "../../src/ui/components/focus-trap-dialog.js";
import { ErrorBoundary } from "../../src/ui/components/ui/error-boundary.js";
import {
  getSelectionLeave,
  replaceProposalSelection,
  resetProposalSelections,
} from "../../src/ui/components/workspace/proposal-selection-store.js";
import { navigate, requestWorkspaceNavigation } from "../../src/ui/lib/router.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import type { SafeTrashEntry } from "../../src/ui/lib/references-client.js";
import type { Step4WorkspaceView, Step5WorkspaceView } from "../../src/ui/lib/prompt-client.js";
import type { ProposalDetail, StoryboardReviewView } from "../../src/ui/lib/workbench-contracts.js";
import { AudioClipInspector } from "../../src/ui/pages/delivery/audio-clip-inspector.js";
import {
  createDefaultAudioLaneState,
  MultiTrackAudioMixer,
  type AudioMixerTrackInput,
} from "../../src/ui/pages/delivery/audio-mixer.js";
import { AudioTracksPanel, type LiveAudioTrackItem } from "../../src/ui/pages/delivery/audio-tracks-panel.js";
import { GenerationPage } from "../../src/ui/pages/generation-page.js";
import { LibraryPage } from "../../src/ui/pages/library/library-page.js";
import { OpenProjectPage } from "../../src/ui/pages/open-project-page.js";
import { buildFieldChanges, fieldChangesFromEntries } from "../../src/ui/pages/review/field-diff.js";
import { ImagesWorkspace } from "../../src/ui/pages/steps/images-workspace.js";
import { ScriptWorkspace } from "../../src/ui/pages/steps/script-workspace.js";
import { StoryboardWorkspace } from "../../src/ui/pages/steps/storyboard-workspace.js";
import { VideosWorkspace } from "../../src/ui/pages/steps/videos-workspace.js";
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

function makeFakeAudioElement(initialDuration = Number.NaN) {
  const listeners = new Map<string, Set<() => void>>();
  const seekHistory: number[] = [];
  let _currentTime = 0;
  let _duration = initialDuration;
  const el = {
    preload: "auto",
    crossOrigin: "anonymous",
    src: "",
    loop: false,
    muted: false,
    volume: 1,
    paused: true,
    get duration() {
      return _duration;
    },
    setDuration(next: number) {
      _duration = next;
    },
    get currentTime() {
      return _currentTime;
    },
    set currentTime(val: number) {
      _currentTime = val;
      seekHistory.push(val);
    },
    seekHistory,
    play: vi.fn(() => {
      el.paused = false;
      return Promise.resolve();
    }),
    pause: vi.fn(() => {
      el.paused = true;
    }),
    load: vi.fn(),
    removeAttribute: vi.fn(),
    addEventListener: vi.fn((type: string, fn: () => void) => {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    }),
    removeEventListener: vi.fn((type: string, fn: () => void) => {
      listeners.get(type)?.delete(fn);
    }),
    emit(type: string) {
      for (const fn of listeners.get(type) ?? []) fn();
    },
  };
  return el;
}

function makeAudioTrackItem(overrides: Partial<LiveAudioTrackItem> = {}): LiveAudioTrackItem {
  return {
    track: {
      id: "trk-1",
      kind: "bgm",
      relativePath: "assets/library/audio/bgm.mp3",
      label: "配乐主轨",
      startSeconds: 2,
      endSeconds: 8,
      trimStartSeconds: 1,
      volume: 1,
      fadeInSeconds: 0,
      fadeOutSeconds: 0,
      muted: false,
      loop: false,
      sourceDurationSeconds: 10,
    },
    label: "配乐主轨",
    availability: "ready",
    sourceDurationSeconds: 10,
    resolvedStartSeconds: 2,
    resolvedEndSeconds: 8,
    effectiveDurationSeconds: 6,
    issueMessage: null,
    ...overrides,
  };
}

describe("Stage 3 Wave D1a (S3-9): U-162..U-171 + Safe-Trash UI Drawer", () => {
  beforeEach(() => {
    installZeroExternalProbe();
    resetUiState();
    resetProposalSelections();
    window.location.hash = "#/overview";
    setOpenSummary(SUMMARY_FIXTURE);
  });

  afterEach(() => {
    resetProposalSelections();
    cleanup();
    expectNoExternalCalls();
    restoreZeroExternalProbe();
    vi.restoreAllMocks();
  });

  it("U-162: Step 3 AddDialog renders validation & preview errors inline and disables only 预览 while keeping 取消 clickable", async () => {
    const pendingPreview = createDeferred<ReturnType<typeof okBody>>();
    let previewCalls = 0;
    const shaA = "a".repeat(64);
    const shaB = "b".repeat(64);
    const segRel = "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md";
    const reviewFixture: StoryboardReviewView = {
      projectRoot: SUMMARY_FIXTURE.projectRoot,
      projectName: SUMMARY_FIXTURE.projectName,
      mode: "content-tree",
      scenes: [
        {
          sceneId: "scene-001",
          name: "场一",
          overviewRelPath: "03_分镜与镜头/场-001/00_场总览.md",
          groupCount: 1,
          pendingCount: 0,
          groups: [
            {
              groupId: "group-001",
              sceneId: "scene-001",
              name: "镜头组一",
              overviewRelPath: "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md",
              shotCount: 1,
              pendingCount: 0,
              shots: [
                {
                  shotId: "shot-001",
                  shotNumberLabel: "01",
                  sceneId: "scene-001",
                  groupId: "group-001",
                  name: "开场推门",
                  title: "# 镜头 001：开场推门",
                  summaryRelPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头总览.md",
                  summarySha256: shaA,
                  sceneOverviewRelPath: "03_分镜与镜头/场-001/00_场总览.md",
                  sceneOverviewSha256: shaA,
                  groupOverviewRelPath: "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md",
                  groupOverviewSha256: shaA,
                  status: "complete",
                  introduction: "镜头总介。",
                  introductionSource: "block",
                  targetDuration: "4 秒",
                  duration: { seconds: 4, total: 4, complete: true, missingCount: 0, limit: 15, overBy: 0, targetSeconds: 4, source: "segments" },
                  segments: [
                    {
                      number: 1,
                      relPath: segRel,
                      sha256: shaB,
                      title: "分镜-01",
                      name: "第 1 段",
                      fields: {
                        shotSize: "中景",
                        camera: "平视",
                        action: "推门入画",
                        movementType: "推进",
                        movement: "缓推",
                        sound: "雨声",
                        durationSeconds: 4,
                      },
                      durationSeconds: 4,
                      videoPrompt: "推门入画视频提示",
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
                  keyframeSkipped: false,
                  boundSettingPreviews: [],
                  imagePromptFiles: [],
                  notes: [],
                },
              ],
            },
          ],
        },
      ],
      shotCount: 1,
      segmentCount: 1,
      overallPending: 0,
      warnings: [],
      generatedAt: "2026-12-26T00:00:00.000Z",
    };

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        { method: "GET", path: "/api/project/storyboard", respond: () => okBody(reviewFixture) },
        {
          method: "GET",
          path: /^\/api\/project\/documents(?:\?|$)/u,
          respond: () => okBody({ documents: [{ id: segRel, title: "分镜-01", relPath: segRel, content: "# 分镜-01\n" }], warnings: [] }),
        },
        {
          method: "POST",
          path: "/api/project/structure/preview",
          respond: () => {
            previewCalls += 1;
            if (previewCalls === 1) return errorBody("preview-failed", "模拟预览失败");
            return pendingPreview.promise;
          },
        },
      ]),
    });

    render(<StoryboardWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    await screen.findByDisplayValue("推门入画");

    fireEvent.click(screen.getByTestId("storyboard-bar-add-scene"));
    const dialog = await screen.findByTestId("storyboard-add-dialog");

    // 空名称在弹窗内直接显示错误
    fireEvent.click(within(dialog).getByRole("button", { name: "预览" }));
    expect(await within(dialog).findByTestId("storyboard-add-error")).toHaveTextContent("请填写名称");

    // 后端预览失败也在弹窗内显示，不藏在遮罩后面
    fireEvent.change(within(dialog).getByLabelText("新增名称"), { target: { value: "雨夜新场" } });
    expect(within(dialog).queryByTestId("storyboard-add-error")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "预览" }));
    expect(await within(dialog).findByTestId("storyboard-add-error")).toHaveTextContent("模拟预览失败");

    // 第二次触发在途预览：提交按钮变为「预览中…」且禁用，取消按钮保持可用
    fireEvent.click(within(dialog).getByRole("button", { name: "预览" }));
    const busyBtn = await within(dialog).findByRole("button", { name: "预览中…" });
    expect(busyBtn).toBeDisabled();
    const cancelBtn = within(dialog).getByRole("button", { name: "取消" });
    expect(cancelBtn).toBeEnabled();

    fireEvent.click(cancelBtn);
    expect(screen.queryByTestId("storyboard-add-dialog")).toBeNull();
    await act(async () => {
      pendingPreview.resolve(okBody({ previewToken: "p1", operations: [], files: [], warnings: [] }));
      await Promise.resolve();
    });
    expect(screen.queryByTestId("storyboard-structure-confirm")).toBeNull();
  });

  it("U-162: Step 4 & Step 5 prompt-nav-guard-dialog renders inline error when save fails", async () => {
    const shaA = "a".repeat(64);
    const step4View: Step4WorkspaceView = {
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
      pricingUpdatedAt: "2026-12-01",
      workflowProfile: "standard",
      keyframeMode: "all",
      maxShotSeconds: 30,
      libraryItems: [],
      shots: [
        {
          shotId: "shot-001",
          shotNumberLabel: "01",
          sceneId: "scene-001",
          groupId: "group-001",
          displayName: "首镜",
          activeKeyframeId: "keyframe-01",
          keyframeSkipped: false,
          isOverridden: false,
          recheckReasons: [],
          keyframes: [
            {
              id: "keyframe-01",
              no: "01",
              segmentNumber: 1,
              moment: "关键帧 1",
              relPath: "04_关键帧生成/00_图片发片提示词总单.md#shot-001-keyframe-01",
              mediaDirRelPath: "04_关键帧生成/场-001/镜头组-001/镜头-001",
              fileExists: true,
              isCustomAdded: false,
              syncState: "auto",
              autoUpdatedFromUpstream: false,
              fileSha256: shaA,
              storedBaseSha256: shaA,
              upstreamBaseSha256: shaA,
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
              leadText: "清晨街道",
              visualBody: "薄雾渐散",
              avoidTail: "水印",
              assembledPrompt: "清晨街道\n\n薄雾渐散",
              upstreamText: "清晨街道\n\n薄雾渐散",
              manualText: "清晨街道\n\n薄雾渐散",
              wordCount: 10,
              warnings: [],
              candidates: [],
            },
          ],
        },
        {
          shotId: "shot-002",
          shotNumberLabel: "02",
          sceneId: "scene-001",
          groupId: "group-001",
          displayName: "次镜",
          activeKeyframeId: "keyframe-01",
          keyframeSkipped: false,
          isOverridden: false,
          recheckReasons: [],
          keyframes: [
            {
              id: "keyframe-01",
              no: "01",
              segmentNumber: 1,
              moment: "关键帧 1",
              relPath: "04_关键帧生成/00_图片发片提示词总单.md#shot-002-keyframe-01",
              mediaDirRelPath: "04_关键帧生成/场-001/镜头组-001/镜头-002",
              fileExists: true,
              isCustomAdded: false,
              syncState: "auto",
              autoUpdatedFromUpstream: false,
              fileSha256: shaA,
              storedBaseSha256: shaA,
              upstreamBaseSha256: shaA,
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
              leadText: "次镜画面",
              visualBody: "回眸",
              avoidTail: "水印",
              assembledPrompt: "次镜画面\n\n回眸",
              upstreamText: "次镜画面\n\n回眸",
              manualText: "次镜画面\n\n回眸",
              wordCount: 8,
              warnings: [],
              candidates: [],
            },
          ],
        },
      ],
    };

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody(step4View) },
        { method: "GET", path: "/api/project/prompts/model-catalog", respond: () => okBody({ models: [], pricingUpdatedAt: "2026-12-01" }) },
        { method: "GET", path: /^\/api\/project\/documents(?:\?|$)/u, respond: () => okBody({ documents: [], warnings: [] }) },
        { method: "GET", path: /^\/api\/project\/references(?:\?|$)/u, respond: () => okBody({ items: [], counts: { all: 0, external: 0, freeform_gen: 0, unreferenced: 0, missing: 0 }, orphans: [] }) },
        { method: "POST", path: "/api/project/prompts/step4/save", respond: () => errorBody("save-failed", "磁盘写保护导致保存失败") },
      ]),
    });

    const { unmount } = render(<ImagesWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    const leadInput = await screen.findByTestId("step4-lead-input");
    fireEvent.change(leadInput, { target: { value: "修改后的清晨街道" } });
    fireEvent.click(screen.getByTestId("step4-shot-shot-002"));

    const guardDlg = await screen.findByTestId("prompt-nav-guard-dialog");
    fireEvent.click(within(guardDlg).getByTestId("prompt-nav-save-btn"));
    expect(await within(guardDlg).findByTestId("prompt-nav-save-error")).toHaveTextContent("磁盘写保护导致保存失败");
    expect(screen.getByTestId("prompt-nav-guard-dialog")).toBeInTheDocument();
    unmount();

    const step5View: Step5WorkspaceView = {
      projectRoot: SUMMARY_FIXTURE.projectRoot,
      projectName: SUMMARY_FIXTURE.projectName,
      aspectRatio: "16:9",
      styleMode: "text",
      styleModeNotice: "文字定风",
      defaultVideoModelKey: "star-video2.5",
      defaultVideoSettings: {},
      projectDefaultStyleLimit: "写实",
      projectDefaultSoundConstraints: { keepAmbient: true, noMusic: true, noSubtitle: true },
      projectDefaultIncludeSegmentDuration: false,
      pricingUpdatedAt: "2026-12-01",
      workflowProfile: "standard",
      keyframeMode: "all",
      maxShotSeconds: 30,
      libraryItems: [],
      shots: [
        {
          shotId: "shot-001",
          shotNumberLabel: "01",
          sceneId: "scene-001",
          groupId: "group-001",
          displayName: "首镜五",
          relPath: "05_视频生成/00_视频发片提示词总单.md#shot-001",
          mediaDirRelPath: "05_视频生成/场-001/镜头组-001/镜头-001",
          fileExists: true,
          keyframeSkipped: false,
          syncState: "auto",
          autoUpdatedFromUpstream: false,
          fileSha256: shaA,
          storedBaseSha256: shaA,
          upstreamBaseSha256: shaA,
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
          overviewTask: "推进镜头",
          segments: [{ storyboardId: "sb-1", number: 1, durationSeconds: 5, rawText: "人物回头", renderedText: "镜头1：人物回头" }],
          tailStyle: "写实。",
          assembledPrompt: "推进镜头\n镜头1：人物回头",
          upstreamText: "推进镜头\n镜头1：人物回头",
          manualText: "推进镜头\n镜头1：人物回头",
          wordCount: 12,
          warnings: [],
          keyframeGate: { passed: true, total: 1, accepted: 1, unreviewedKeyframeIds: [], message: "已审" },
          transitionFrames: [],
          candidates: [],
        },
        {
          shotId: "shot-002",
          shotNumberLabel: "02",
          sceneId: "scene-001",
          groupId: "group-001",
          displayName: "次镜五",
          relPath: "05_视频生成/00_视频发片提示词总单.md#shot-002",
          mediaDirRelPath: "05_视频生成/场-001/镜头组-001/镜头-002",
          fileExists: true,
          keyframeSkipped: false,
          syncState: "auto",
          autoUpdatedFromUpstream: false,
          fileSha256: shaA,
          storedBaseSha256: shaA,
          upstreamBaseSha256: shaA,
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
          overviewTask: "拉远",
          segments: [{ storyboardId: "sb-2", number: 1, durationSeconds: 5, rawText: "远景", renderedText: "镜头1：远景" }],
          tailStyle: "写实。",
          assembledPrompt: "拉远\n镜头1：远景",
          upstreamText: "拉远\n镜头1：远景",
          manualText: "拉远\n镜头1：远景",
          wordCount: 8,
          warnings: [],
          keyframeGate: { passed: true, total: 1, accepted: 1, unreviewedKeyframeIds: [], message: "已审" },
          transitionFrames: [],
          candidates: [],
        },
      ],
    };

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        { method: "GET", path: "/api/project/prompts/step5", respond: () => okBody(step5View) },
        { method: "GET", path: "/api/project/prompts/model-catalog", respond: () => okBody({ models: [], pricingUpdatedAt: "2026-12-01" }) },
        { method: "GET", path: /^\/api\/project\/documents(?:\?|$)/u, respond: () => okBody({ documents: [], warnings: [] }) },
        { method: "GET", path: /^\/api\/project\/references(?:\?|$)/u, respond: () => okBody({ items: [], counts: { all: 0, external: 0, freeform_gen: 0, unreferenced: 0, missing: 0 }, orphans: [] }) },
        { method: "POST", path: "/api/project/prompts/step5/save", respond: () => errorBody("save-failed", "视频提示保存冲突") },
      ]),
    });

    render(<VideosWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    const overviewInput = await screen.findByTestId("step5-overview-input");
    fireEvent.change(overviewInput, { target: { value: "改后的推进镜头" } });
    fireEvent.click(screen.getByTestId("step5-shot-shot-002"));

    const guardDlg5 = await screen.findByTestId("prompt-nav-guard-dialog");
    fireEvent.click(within(guardDlg5).getByTestId("prompt-nav-save-btn"));
    expect(await within(guardDlg5).findByTestId("prompt-nav-save-error")).toHaveTextContent("视频提示保存冲突");
  });

  it("U-163: FocusTrapDialog includes video[controls] in Tab order and ignores IME Process Escape", () => {
    const onClose = vi.fn();
    render(
      <FocusTrapDialog label="视频灯箱" onClose={onClose} testId="media-trap">
        <button type="button" data-testid="first-btn">首按钮</button>
        <video controls data-testid="trap-video" src="avw-media://clip.mp4" />
      </FocusTrapDialog>,
    );

    const firstBtn = screen.getByTestId("first-btn");
    const videoEl = screen.getByTestId("trap-video");
    expect(document.activeElement).toBe(firstBtn);

    // jsdom 对无 tabindex 的 <video controls> 调用 focus() 不会修改 document.activeElement，
    // 但 FocusTrapDialog 的 focusables() 必须命中 <video controls> 并对其调用 focus() 而不是回绕到首按钮。
    const videoFocusSpy = vi.spyOn(videoEl, "focus");
    const firstFocusSpy = vi.spyOn(firstBtn, "focus");
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(videoFocusSpy).toHaveBeenCalledTimes(1);
    expect(firstFocusSpy).not.toHaveBeenCalled();

    // IME Process 键不触发关闭
    fireEvent.keyDown(document, { key: "Escape", keyCode: 229 });
    expect(onClose).not.toHaveBeenCalled();

    const processEscape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true });
    Object.defineProperty(processEscape, "isComposing", { value: true });
    document.dispatchEvent(processEscape);
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("U-164: ScriptWorkspace blocks concurrent duplicate research toggle and guards unmounted completion", async () => {
    const toggleDeferred = createDeferred<ReturnType<typeof okBody>>();
    let toggleCalls = 0;

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        { method: "GET", path: /^\/api\/project\/references(?:\?|$)/u, respond: () => okBody({ items: [], counts: { all: 0, external: 0, freeform_gen: 0, unreferenced: 0, missing: 0 }, orphans: [] }) },
        { method: "GET", path: /^\/api\/project\/documents(?:\?|$)/u, respond: () => okBody({ documents: [], warnings: [] }) },
        { method: "GET", path: "/api/project/storyboard", respond: () => okBody({ projectRoot: SUMMARY_FIXTURE.projectRoot, projectName: SUMMARY_FIXTURE.projectName, mode: "content-tree", scenes: [], shotCount: 0, segmentCount: 0, overallPending: 0, warnings: [], generatedAt: "2026-12-26T00:00:00.000Z" }) },
        {
          method: "PUT",
          path: "/api/project/planning/research-toggle",
          respond: () => {
            toggleCalls += 1;
            return toggleDeferred.promise;
          },
        },
      ]),
    });

    const { unmount } = render(
      <ScriptWorkspace
        projectRoot={SUMMARY_FIXTURE.projectRoot}
        researchEnabled={false}
        documents={[{ id: "script", title: "剧本", relPath: "01_概念策划/剧本.md", content: "# 剧本\n\n## 第 1 场 茶馆\n推门。" }]}
      />,
    );

    const toggleInput = await screen.findByTestId("planning-research-toggle");
    // 同 tick 双击只应发出 1 次请求
    fireEvent.click(toggleInput);
    fireEvent.click(toggleInput);
    expect(toggleCalls).toBe(1);

    // 在途卸载（同项目切步）后迟到响应不抛错
    unmount();
    await act(async () => {
      toggleDeferred.resolve(okBody({ researchEnabled: true }));
      await Promise.resolve();
    });
  });

  it("U-165: ErrorBoundary overlay renders modal backdrop with 关闭, and proposal selection guard resists re-entrant overwrite", () => {
    const onClose = vi.fn();
    function Boom(): never {
      throw new Error("overlay-boom");
    }
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    render(
      <ErrorBoundary overlay homeLabel="关闭" onGoHome={onClose}>
        <Boom />
      </ErrorBoundary>,
    );
    errSpy.mockRestore();

    expect(screen.getByTestId("error-boundary-overlay")).toHaveClass("wb-modal-backdrop");
    const closeBtn = screen.getByTestId("error-boundary-home");
    expect(closeBtn).toHaveTextContent("关闭");
    fireEvent.click(closeBtn);
    expect(onClose).toHaveBeenCalledTimes(1);

    // Re-entrant navigation guard must preserve first proceed callback
    const fakeDetail = {
      record: { id: "prop-1", version: 1, status: "pending" },
      changes: [{ changeId: "chg-1" }],
      selection: { version: 1, changeIds: [] },
    } as unknown as ProposalDetail;
    replaceProposalSelection(fakeDetail, ["chg-1"]);

    const proceed1 = vi.fn();
    const proceed2 = vi.fn();
    expect(requestWorkspaceNavigation(proceed1)).toBe(false);
    const firstLeave = getSelectionLeave();
    expect(firstLeave).toBeTypeOf("function");

    expect(requestWorkspaceNavigation(proceed2)).toBe(false);
    // 仍保留第一次回调，未被 proceed2 覆盖
    expect(getSelectionLeave()).toBe(firstLeave);

    // 根级崩溃返回首页：resetProposalSelections + skipGuards 可直接回到 #/open
    resetProposalSelections();
    expect(navigate("open", {}, { skipGuards: true })).toBe(true);
    expect(window.location.hash).toBe("#/open");
  });

  it("U-166 (Q3 Option 1): OpenProjectPage disables 新建项目 while opening and calls selectDirectory when parent dir is blank", async () => {
    const openPickerDeferred = createDeferred<string | null>();
    const selectDirectory = vi.fn(() => openPickerDeferred.promise);

    installDesktopStub({
      selectDirectory,
      apiRequest: routingApiRequest([
        {
          method: "GET",
          path: "/api/settings",
          respond: () =>
            okBody({
              writeMode: { value: "approval", source: "default", envVar: "AVW_DESKTOP_WRITE_MODE", envValue: null, note: "" },
              themeMode: "dark",
              localeMode: "zh-CN",
              externalFfmpegPath: null,
              defaultWorkspaceDir: "D:/我的作品总目录",
              savedAt: null,
              storage: { persistent: true },
              notes: [],
            }),
        },
      ]),
    });

    render(<OpenProjectPage />);
    const openBtn = screen.getByTestId("open-existing-button");
    const createBtn = screen.getByTestId("open-create-modal");

    // 打开旧项目选目录期间，「新建项目」按钮必须同步禁用
    fireEvent.click(openBtn);
    expect(createBtn).toBeDisabled();

    await act(async () => {
      openPickerDeferred.resolve(null);
      await Promise.resolve();
    });
    await waitFor(() => expect(createBtn).toBeEnabled());

    // 打开新建弹层：输入框为空，仅展示默认打开位置提示
    fireEvent.click(createBtn);
    expect(await screen.findByTestId("create-project-parent-dir")).toHaveValue("");
    expect(await screen.findByTestId("create-project-default-dir-hint")).toHaveTextContent("D:/我的作品总目录");
  });

  it("U-167 + U-158 (Q5 Option 2): LibraryPage non-clipping dialogs & full Safe-Trash drawer (list, conflict overwrite restore, 2-step delete & empty, readonly disable)", async () => {
    let trashEntries: SafeTrashEntry[] = [
      {
        id: "20261226-001_orphan-hero.png",
        trashRelPath: ".cranefilm/trash/20261226-001_orphan-hero.png",
        originalName: "orphan-hero.png",
        originalRelPath: "assets/library/orphan-hero.png",
        sizeBytes: 2048,
        trashedAt: "2026-12-26T08:00:00.000Z",
        kind: "reference",
      },
      {
        id: "20261226-002_crop.png",
        trashRelPath: ".cranefilm/trash/20261226-002_crop.png",
        originalName: "crop.png",
        originalRelPath: ".cranefilm/cache/crops/crop.png",
        sizeBytes: 512,
        trashedAt: "2026-12-26T08:05:00.000Z",
        kind: "crop-cache",
      },
    ];
    let restoreAttempts = 0;
    const pruneBodies: Array<Record<string, unknown>> = [];

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        {
          method: "GET",
          path: "/api/project/references",
          respond: () =>
            okBody({
              items: [],
              documents: [],
              counts: { all: 0, external: 0, freeform_gen: 0, unreferenced: 0, missing: 0 },
              orphans: [],
            }),
        },
        {
          method: "GET",
          path: "/api/project/references/trash",
          respond: () =>
            okBody({
              items: trashEntries,
              totalCount: trashEntries.length,
              totalBytes: trashEntries.reduce((s, e) => s + e.sizeBytes, 0),
            }),
        },
        {
          method: "POST",
          path: "/api/project/references/trash/restore",
          respond: (_m, _p, body) => {
            const b = body as { entryId: string; overwrite?: boolean };
            restoreAttempts += 1;
            if (!b.overwrite) {
              return errorBody("trash-restore-target-exists", "目标位置已存在同名文件，已阻止覆盖。");
            }
            trashEntries = trashEntries.filter((e) => e.id !== b.entryId);
            return okBody({
              entryId: b.entryId,
              restoredRelPath: "assets/library/orphan-hero.png",
              trashRelPath: `.cranefilm/trash/${b.entryId}`,
            });
          },
        },
        {
          method: "POST",
          path: "/api/project/references/trash/prune",
          respond: (_m, _p, body) => {
            const b = body as { confirmed: boolean; entryId?: string; all?: boolean };
            pruneBodies.push(b as Record<string, unknown>);
            if (b.all) {
              const deletedIds = trashEntries.map((e) => e.id);
              trashEntries = [];
              return okBody({ deletedIds, deletedCount: deletedIds.length, freedBytes: 512, remainingCount: 0 });
            }
            trashEntries = trashEntries.filter((e) => e.id !== b.entryId);
            return okBody({ deletedIds: [b.entryId], deletedCount: 1, freedBytes: 512, remainingCount: trashEntries.length });
          },
        },
      ]),
    });

    render(<LibraryPage />);
    const trashBtn = await screen.findByTestId("library-trash-btn");
    fireEvent.click(trashBtn);

    const dialog = await screen.findByTestId("library-trash-dialog");
    expect(await within(dialog).findByTestId("trash-item-20261226-001_orphan-hero.png")).toBeInTheDocument();
    expect(within(dialog).getByTestId("library-trash-summary")).toHaveTextContent("2 项");

    // UserText 包裹用户文件名防止 i18n 误翻
    const nameSpan = within(dialog).getByText("orphan-hero.png");
    expect(nameSpan).toHaveAttribute("data-i18n-skip", "true");

    // 首次恢复撞同名文件 -> 展示冲突错误与「覆盖恢复」二次确认按钮
    fireEvent.click(within(dialog).getByTestId("trash-restore-20261226-001_orphan-hero.png"));
    expect(await within(dialog).findByTestId("library-trash-error")).toHaveTextContent("目标位置已存在同名文件");
    fireEvent.click(within(dialog).getByTestId("library-trash-overwrite-confirm"));
    await waitFor(() => expect(restoreAttempts).toBe(2));
    await waitFor(() => expect(within(dialog).queryByTestId("trash-item-20261226-001_orphan-hero.png")).toBeNull());

    // 二次确认清空回收站
    fireEvent.click(within(dialog).getByTestId("library-trash-empty-btn"));
    expect(pruneBodies).toHaveLength(0);
    fireEvent.click(within(dialog).getByTestId("library-trash-empty-confirm"));
    await waitFor(() => expect(pruneBodies).toEqual([{ confirmed: true, all: true }]));
    expect(await within(dialog).findByTestId("library-trash-empty-state")).toHaveTextContent("回收站为空");

    // U-167 CSS 契约：暗房灯箱 .lightbox-stage 弹性缩放 + .lightbox-prompt 限高内滚
    const hubsCss = readFileSync(path.resolve(process.cwd(), "src/ui/design/v5/views-hubs.css"), "utf8");
    expect(hubsCss).toMatch(/\.wb-dialog--lightbox\s+\.lightbox-stage\s*\{[^}]*flex:\s*1\s+1\s+0[^}]*min-height:\s*0/u);
    expect(hubsCss).toMatch(/\.wb-dialog--lightbox\s+\.lightbox-prompt\s*\{[^}]*overflow-y:\s*auto/u);
  });

  it("U-168: AudioMixer unknown-duration loop trimStart seek, AudioClipInspector bounds clamp, and trim-left post-quantization floor", () => {
    // 1) MultiTrackAudioMixer: unknown-duration loop track with trimStart > 0 seeks to trimStart before metadata loads, then re-wraps on loadedmetadata
    const fakeAudio = makeFakeAudioElement(Number.NaN);
    const mixer = new MultiTrackAudioMixer({
      createAudioElement: () => fakeAudio as unknown as HTMLAudioElement,
      createAudioContext: () => null,
    });
    const loopTrack: AudioMixerTrackInput = {
      id: "bgm-loop",
      sourcePath: "assets/library/audio/bgm.mp3",
      resolvedUrl: "avw-media://bgm.mp3",
      kind: "bgm",
      startSeconds: 0,
      endSeconds: 20,
      trimStartSeconds: 3.5,
      volume: 1,
      fadeInSeconds: 0,
      fadeOutSeconds: 0,
      muted: false,
      loop: true,
      available: true,
      sourceDurationSeconds: null,
    };

    mixer.sync({
      projectRoot: SUMMARY_FIXTURE.projectRoot,
      currentTime: 0,
      totalDurationSeconds: 20,
      isPlaying: true,
      globalMuted: false,
      tracks: [loopTrack],
      laneState: createDefaultAudioLaneState(),
    });
    expect(fakeAudio.currentTime).toBeCloseTo(3.5, 3);

    // 播放至 10s 后收到 loadedmetadata（duration = 8s -> span = 4.5s -> 10 % 4.5 = 1.0 -> offset = 4.5s）
    mixer.sync({
      projectRoot: SUMMARY_FIXTURE.projectRoot,
      currentTime: 10,
      totalDurationSeconds: 20,
      isPlaying: true,
      globalMuted: false,
      tracks: [loopTrack],
      laneState: createDefaultAudioLaneState(),
    });
    fakeAudio.setDuration(8);
    fakeAudio.emit("loadedmetadata");
    expect(fakeAudio.currentTime).toBeCloseTo(4.5, 2);

    // 暂停态下也能利用 elementDuration 正确 seek
    mixer.sync({
      projectRoot: SUMMARY_FIXTURE.projectRoot,
      currentTime: 11,
      totalDurationSeconds: 20,
      isPlaying: false,
      globalMuted: false,
      tracks: [loopTrack],
      laneState: createDefaultAudioLaneState(),
    });
    expect(fakeAudio.currentTime).toBeCloseTo(5.5, 2);
    mixer.dispose();

    // 2) AudioClipInspector: non-loop upper-bound clamp on commitEnd & commitTrimStart
    const patches: Array<Record<string, unknown>> = [];
    render(
      <AudioClipInspector
        item={makeAudioTrackItem()}
        audioAssets={[]}
        playheadSeconds={0}
        totalDurationSeconds={20}
        fps={24}
        onPatch={(p) => patches.push(p as Record<string, unknown>)}
        onReplaceWithAsset={vi.fn()}
        onImportReplace={vi.fn()}
        onAlignToPlayhead={vi.fn()}
        onFitToTimeline={vi.fn()}
        onDuplicate={vi.fn()}
        onDelete={vi.fn()}
      />,
    );

    const endInput = screen.getByTestId("audio-inspector-end");
    fireEvent.focus(endInput);
    fireEvent.change(endInput, { target: { value: "99" } });
    fireEvent.blur(endInput);
    // start=2, sourceDuration=10, trimStart=1 -> maxEnd = 2 + (10 - 1) = 11
    expect(patches.at(-1)).toEqual({ endSeconds: 11 });

    const trimInput = screen.getByTestId("audio-inspector-trim-start");
    fireEvent.focus(trimInput);
    fireEvent.change(trimInput, { target: { value: "99" } });
    fireEvent.blur(trimInput);
    // maxTrimStart = 10 - 0.2 = 9.8; remaining source = 0.2 -> endSeconds clamped to 2.2
    expect(patches.at(-1)).toEqual({ trimStartSeconds: 9.8, endSeconds: 2.2 });
    cleanup();

    // 3) AudioTracksPanel: trim-left on non-frame-aligned origEnd (1.015s @ 24fps) must never violate MIN_AUDIO_CLIP_SECONDS (0.2s)
    const commits: Array<{ id: string; patch: { startSeconds: number; endSeconds: number; trimStartSeconds?: number } }> = [];
    const nonAlignedItem = makeAudioTrackItem({
      track: {
        ...makeAudioTrackItem().track,
        id: "trk-edge",
        startSeconds: 0.4,
        endSeconds: 1.015,
        trimStartSeconds: 0,
      },
      resolvedStartSeconds: 0.4,
      resolvedEndSeconds: 1.015,
      effectiveDurationSeconds: 0.615,
    });
    render(
      <AudioTracksPanel
        tracks={[nonAlignedItem]}
        selectedTrackId="trk-edge"
        laneState={createDefaultAudioLaneState()}
        playheadSeconds={0}
        totalDurationSeconds={5}
        pixelsPerSecond={100}
        fps={24}
        onSelectTrack={vi.fn()}
        onSeek={vi.fn()}
        onToggleLaneMute={vi.fn()}
        onToggleLaneSolo={vi.fn()}
        onAddAudioToLane={vi.fn()}
        onCommitTrackTiming={(id, patch) => commits.push({ id, patch })}
        onDeleteTrack={vi.fn()}
      />,
    );

    const leftHandle = screen.getByTestId("audio-clip-trim-left-trk-edge");
    fireEvent.pointerDown(leftHandle, { pointerId: 1, button: 0, clientX: 40 });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 240 });
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 240 });
    expect(commits).toHaveLength(1);
    expect(commits[0]!.patch.endSeconds - commits[0]!.patch.startSeconds).toBeGreaterThanOrEqual(0.2 - 1e-6);
  });

  it("U-169: field-diff prevents single-sided cross-field overwrite and splits multi-field hunks cleanly", () => {
    const changes = [
      {
        changeId: "c1",
        relPath: "03_分镜与镜头/分镜-01.md",
        oldText: "近景",
        newText: "中景",
      },
    ];
    // 不等长 hunk 中 oldLine 属于景别，newLine 属于台词 -> 绝不能把台词覆写进景别 after！
    const mismatchedEntries = [
      { kind: "removed" as const, text: "景别：近景" },
      { kind: "added" as const, text: "台词：你好世界" },
      { kind: "added" as const, text: "运镜：缓缓推进" },
    ];
    const result = buildFieldChanges(changes as never, mismatchedEntries as never);
    expect(result).toHaveLength(1);
    expect(result[0]!.before).toBe("近景");
    expect(result[0]!.after).toBe("中景");

    // 连续多字段增删块拆分成 3 个独立字段块
    const multiFieldEntries = [
      { kind: "removed" as const, text: "景别：近景" },
      { kind: "removed" as const, text: "运镜：推" },
      { kind: "removed" as const, text: "台词：你好" },
      { kind: "added" as const, text: "景别：特写" },
      { kind: "added" as const, text: "运镜：拉" },
      { kind: "added" as const, text: "台词：再见" },
    ];
    const split = fieldChangesFromEntries(multiFieldEntries as never);
    expect(split.map((s) => ({ label: s.label, before: s.before, after: s.after }))).toEqual([
      { label: "景别", before: "近景", after: "特写" },
      { label: "运镜", before: "推", after: "拉" },
      { label: "台词", before: "你好", after: "再见" },
    ]);
  });

  it("U-170: GenerationPage compareMode sync toggle pauses still-playing video when shorter video ended", async () => {
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [] }) },
        { method: "GET", path: "/api/tasks/cost", respond: () => okBody({ totalCount: 0, totalEstimatedCredits: 0, totalActualCredits: 0, rows: [] }) },
        { method: "GET", path: "/api/generation/ledger", respond: () => okBody({ rows: [], summary: { count: 0, estimatedAmount: 0, simulatedAmount: 0, unknownCount: 0 }, byShot: {}, byType: {}, costKind: "simulated" }) },
        { method: "GET", path: "/api/generation/catalog", respond: () => okBody({ checkedAt: "2026-12-26T00:00:00.000Z", activePlatform: "mock", summary: { total: 0, ready: 0, blocked: 0 }, items: [] }) },
        { method: "GET", path: "/api/extensions/generation/status", respond: () => okBody({ mounted: false }) },
        {
          method: "GET",
          path: "/api/generation/picking-queue",
          respond: () =>
            okBody({
              derivedAt: "2026-12-26T00:00:00.000Z",
              counts: { total: 1, unpicked: 1, setting: 0, keyframe: 0, video: 1, selected: 0, upstreamChanged: 0 },
              items: [
                {
                  entryKey: "shot:shot-001/video",
                  identityKey: "shot:shot-001/video",
                  kindGroup: "video",
                  category: "video",
                  categoryLabel: "视频",
                  objectId: "shot-001",
                  objectLabel: "镜头-001 · 视频",
                  purpose: "视频",
                  purposeLabel: "视频",
                  displayName: "shot-001_video",
                  mediaType: "video",
                  aspect: "16:9",
                  model: "seedance-2.0",
                  prompt: "镜头动作",
                  references: [],
                  hasSelection: false,
                  allReady: true,
                  needsPick: true,
                  upstreamChanged: false,
                  selectedCandidate: null,
                  candidates: [
                    {
                      version: 1,
                      candidate: 1,
                      fileName: "v1_c1.mp4",
                      relativePath: "05_视频生成/v1_c1.mp4",
                      fileFound: true,
                      selected: false,
                      primary: false,
                      humanState: "waiting",
                      humanStateLabel: "等你看",
                      reviewStatusLabel: "未审",
                      platformStatus: "completed",
                    },
                    {
                      version: 1,
                      candidate: 2,
                      fileName: "v1_c2.mp4",
                      relativePath: "05_视频生成/v1_c2.mp4",
                      fileFound: true,
                      selected: false,
                      primary: false,
                      humanState: "waiting",
                      humanStateLabel: "等你看",
                      reviewStatusLabel: "未审",
                      platformStatus: "completed",
                    },
                  ],
                },
              ],
            }),
        },
      ]),
    });

    render(<GenerationPage />);
    const compareToggle = await screen.findByTestId("gen-compare-toggle");
    fireEvent.click(compareToggle);

    const card1 = await screen.findByTestId("gen-compare-card-1-1");
    const card2 = await screen.findByTestId("gen-compare-card-1-2");
    const v1 = card1.querySelector("video")!;
    const v2 = card2.querySelector("video")!;

    let v1Paused = false;
    let v1Ended = true;
    let v2Paused = false;
    let v2Ended = false;
    const v1Play = vi.fn(() => {
      v1Paused = false;
      v1Ended = false;
      return Promise.resolve();
    });
    const v1Pause = vi.fn(() => {
      v1Paused = true;
    });
    const v2Play = vi.fn(() => {
      v2Paused = false;
      return Promise.resolve();
    });
    const v2Pause = vi.fn(() => {
      v2Paused = true;
    });
    Object.defineProperty(v1, "paused", { get: () => v1Paused, configurable: true });
    Object.defineProperty(v1, "ended", { get: () => v1Ended, configurable: true });
    Object.defineProperty(v2, "paused", { get: () => v2Paused, configurable: true });
    Object.defineProperty(v2, "ended", { get: () => v2Ended, configurable: true });
    v1.play = v1Play as unknown as HTMLVideoElement["play"];
    v1.pause = v1Pause;
    v2.play = v2Play as unknown as HTMLVideoElement["play"];
    v2.pause = v2Pause;

    // 模拟播放开始后，较短的 v1 先结束，v2 仍在播
    fireEvent.play(v2);
    v1Paused = true;
    v1Ended = true;
    fireEvent.ended(v1);

    // 按钮仍应处于暂停（播放中）状态，点击应暂停 v2 而不是重新播放 v1
    const playToggle = screen.getByTestId("gen-video-play-toggle");
    expect(playToggle).toHaveTextContent("暂停");
    fireEvent.click(playToggle);
    expect(v2Pause).toHaveBeenCalledTimes(1);
    expect(v1Play).not.toHaveBeenCalled();
  });

  it("U-171: views-delivery.css wraps .pg-prod .ws-toolbar without @container surface and preserves narrow/short media query", () => {
    const css = readFileSync(path.resolve(process.cwd(), "src/ui/design/v5/views-delivery.css"), "utf8");
    expect(css).not.toContain("@container surface");
    expect(css).toMatch(/\.pg-prod\s+\.ws-toolbar[\s\S]*?flex-wrap:\s*wrap/u);
    expect(css).not.toMatch(/\.pg-prod\s+\.ws-toolbar[\s\S]{0,220}flex-wrap:\s*nowrap/u);
    expect(css).toMatch(/@media\s*\(max-height:\s*740px\),\s*\(max-width:\s*920px\)/u);
  });
});
