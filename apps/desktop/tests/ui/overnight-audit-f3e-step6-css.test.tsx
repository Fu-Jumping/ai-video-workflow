// @vitest-environment jsdom
// Overnight audit F3e regression tests: Step 6 NLE / audio / subtitles & theme/layout/stacking CSS (zero external calls).
import "@testing-library/jest-dom/vitest";

import { readFileSync } from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  AudioTrackExtensionItemStored,
  ProjectAudioAssetItem,
  SequenceSegmentView,
  SequenceSubtitleView,
  SequenceTableView,
} from "../../src/ui/lib/delivery-client.js";
import type { OpenProjectSummary } from "../../src/ui/lib/types.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { AbVideoPlayer } from "../../src/ui/pages/delivery/ab-video-player.js";
import { AudioClipInspector } from "../../src/ui/pages/delivery/audio-clip-inspector.js";
import {
  computeTrackMediaOffset,
  createDefaultAudioLaneState,
  MultiTrackAudioMixer,
  type AudioMixerTrackInput,
} from "../../src/ui/pages/delivery/audio-mixer.js";
import { AudioTracksPanel, type LiveAudioTrackItem } from "../../src/ui/pages/delivery/audio-tracks-panel.js";
import { SequencePage } from "../../src/ui/pages/sequence-page.js";
import { installDesktopStub, okBody, resetUiState, routingApiRequest, SUMMARY_FIXTURE } from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

const DESKTOP_ROOT = path.resolve(import.meta.dirname, "..", "..");

function makeSegment(overrides: Partial<SequenceSegmentView> = {}): SequenceSegmentView {
  return {
    order: 1,
    usageId: "usage-001",
    shotId: "shot-001",
    shotKey: "场-001/镜头组-001/镜头-001",
    sceneId: "scene-001",
    groupId: "group-001",
    shotExists: true,
    storyboardIds: ["storyboard-01"],
    storyboardNames: ["分镜-01"],
    clipType: "video",
    draftRelativePath: null,
    trimStartSeconds: 0,
    trimEndSeconds: 6,
    availableDurationSnapshot: 6,
    audioEnabled: true,
    audioVolume: 1,
    fitModeOverride: null,
    note: null,
    stillImage: { status: "missing", fileName: null, absolutePath: null, selectionStatus: "missing" },
    selection: {
      status: "accepted",
      identity: { category: "video", objectId: "镜头-001", purpose: "视频" },
      fileName: "shot-001_v001.mp4",
      version: 1,
      candidate: 1,
      reviewStatus: "accepted",
      fileExists: true,
      durationSeconds: 6,
      absolutePath: "E:/fixture/outputs/video/shot-001/shot-001_v001.mp4",
      effectiveSeconds: 6,
    },
    recalculation: null,
    recalculationBlocked: false,
    ...overrides,
  };
}

function makeSequenceView(options: {
  usages?: SequenceSegmentView[];
  subtitles?: SequenceSubtitleView[];
  obsoleteSubtitles?: SequenceSubtitleView[];
  audioTracks?: AudioTrackExtensionItemStored[];
  fps?: number;
} = {}): SequenceTableView {
  const usages = options.usages ?? [makeSegment()];
  const audioTracks = options.audioTracks ?? [];
  return {
    fileExists: true,
    schemaVersion: 2,
    version: 1,
    recalculationAlerts: [],
    sequenceFingerprint: "a".repeat(64),
    updatedAt: "2026-12-25T00:00:00.000Z",
    fps: options.fps ?? 24,
    aspectRatio: "16:9",
    segments: usages,
    usages,
    subtitles: options.subtitles ?? [],
    obsoleteSubtitles: options.obsoleteSubtitles ?? [],
    audioTracksExtension: { tracks: audioTracks },
    audioTracks: audioTracks.map((track) => ({
      id: track.id,
      kind: track.kind,
      relativePath: track.relativePath ?? null,
      absolutePath: track.relativePath ? `E:/fixture/${track.relativePath}` : null,
      extension: track.relativePath ? ".wav" : "",
      fileExists: Boolean(track.relativePath),
      hasExplicitEnd: track.endSeconds !== undefined,
      label: track.label ?? track.id,
      startSeconds: track.startSeconds,
      endSeconds: track.endSeconds ?? track.startSeconds + 3,
      trimStartSeconds: track.trimStartSeconds ?? 0,
      sourceDurationSeconds: track.sourceDurationSeconds ?? null,
      effectiveDurationSeconds: (track.endSeconds ?? track.startSeconds + 3) - track.startSeconds,
      volume: track.volume ?? 1,
      muted: track.muted === true,
      fadeInSeconds: track.fadeInSeconds ?? 0,
      fadeOutSeconds: track.fadeOutSeconds ?? 0,
      loop: track.loop === true,
      availability: track.relativePath ? "ready" : "unbound",
      issueMessage: null,
    })),
  };
}

function makeAudioAsset(overrides: Partial<ProjectAudioAssetItem> = {}): ProjectAudioAssetItem {
  return {
    fileName: "voice_new.wav",
    relativePath: "assets/library/audio/voice_new.wav",
    extension: ".wav",
    format: "wav",
    mimeType: "audio/wav",
    sizeBytes: 102400,
    sha256: "9".repeat(64),
    durationSeconds: 3.0,
    sampleRate: 48000,
    channels: 2,
    bitrateKbps: 1536,
    updatedAt: "2026-12-25T00:00:00.000Z",
    ...overrides,
  };
}

function makeLiveAudioTrack(overrides: Partial<LiveAudioTrackItem> = {}): LiveAudioTrackItem {
  const track: AudioTrackExtensionItemStored = overrides.track ?? {
    id: "audio_bgm_1",
    kind: "bgm",
    relativePath: "assets/library/audio/bgm.mp3",
    startSeconds: 0,
    endSeconds: 10,
    trimStartSeconds: 0,
    sourceDurationSeconds: 10,
    volume: 1,
    muted: false,
    fadeInSeconds: 0,
    fadeOutSeconds: 0,
    loop: false,
    label: "BGM",
  };
  return {
    track,
    label: track.label ?? track.id,
    availability: "ready",
    sourceDurationSeconds: track.sourceDurationSeconds ?? 10,
    resolvedStartSeconds: track.startSeconds,
    resolvedEndSeconds: track.endSeconds ?? track.startSeconds + 10,
    effectiveDurationSeconds: (track.endSeconds ?? track.startSeconds + 10) - track.startSeconds,
    issueMessage: null,
    ...overrides,
  };
}

function baseRoutes(view: SequenceTableView) {
  return [
    { method: "GET" as const, path: "/api/sequence", respond: () => okBody(view) },
    { method: "PUT" as const, path: "/api/sequence", respond: () => okBody(view) },
    { method: "GET" as const, path: /^\/api\/project\/references/, respond: () => okBody({ items: [] }) },
    { method: "GET" as const, path: "/api/sequence/audio/assets", respond: () => okBody({ assets: [] }) },
    {
      method: "GET" as const,
      path: "/api/delivery/edl-checklist",
      respond: () =>
        okBody({
          roughCutEnabled: true,
          edlRelPath: "06_执行计划/03_剪映后期剪辑清单.md",
          edlFileExists: false,
          updatedAt: null,
          totalCount: 0,
          checkedCount: 0,
          items: [],
        }),
    },
    { method: "GET" as const, path: "/api/project/recheck", respond: () => okBody({ derivedAt: "2026-12-25T00:00:00.000Z", shots: [] }) },
    {
      method: "POST" as const,
      path: "/api/export/preflight",
      respond: () =>
        okBody({
          canProceed: true,
          sequenceFingerprint: "a".repeat(64),
          totalUsages: 1,
          missingCount: 0,
          unreviewedCount: 0,
          needsRecheckCount: 0,
          placeholderStillCount: 0,
          intentionalStillCount: 0,
          needsMissingStrategyChoice: false,
          blockers: [],
          warnings: [],
          summary: { readyVideoCount: 1, stillCount: 0, totalDurationSeconds: 8, aspectRatio: "16:9", fps: 24 },
        }),
    },
  ];
}

function makeFakeAudioElement() {
  const listeners = new Map<string, Set<() => void>>();
  let _currentTime = 0;
  let _paused = true;
  const playMock = vi.fn(() => {
    _paused = false;
    return Promise.resolve();
  });
  const pauseMock = vi.fn(() => {
    _paused = true;
  });
  const setTimeSpy = vi.fn((val: number) => {
    _currentTime = val;
  });
  const el = {
    preload: "auto",
    crossOrigin: "anonymous",
    src: "",
    loop: false,
    muted: false,
    volume: 1,
    duration: Number.NaN,
    get paused() {
      return _paused;
    },
    get currentTime() {
      return _currentTime;
    },
    set currentTime(val: number) {
      setTimeSpy(val);
    },
    play: playMock,
    pause: pauseMock,
    load: vi.fn(),
    removeAttribute: vi.fn(),
    addEventListener: (event: string, fn: () => void) => {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(fn);
    },
    removeEventListener: (event: string, fn: () => void) => {
      listeners.get(event)?.delete(fn);
    },
    dispatch(event: string) {
      for (const fn of listeners.get(event) ?? []) fn();
    },
  };
  return { el: el as unknown as HTMLAudioElement & { duration: number; dispatch: (e: string) => void }, playMock, pauseMock, setTimeSpy };
}

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  resetUiState();
  setOpenSummary(SUMMARY_FIXTURE);
  installZeroExternalProbe();
});

afterEach(() => {
  try {
    vi.useRealTimers();
    cleanup();
    resetUiState();
    expectNoExternalCalls();
  } finally {
    restoreZeroExternalProbe();
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1280 });
  }
});

describe("F3e Step 6 NLE / audio / subtitle regressions", () => {
  it("D05a-02 & D05a-03: syncs horizontal scroll across all 6 wraps and aligns V1 clip positions linearly", async () => {
    const view = makeSequenceView({
      usages: [
        makeSegment({
          usageId: "usage-short",
          order: 1,
          trimStartSeconds: 0,
          trimEndSeconds: 0.5,
          selection: { ...makeSegment().selection, durationSeconds: 0.5, effectiveSeconds: 0.5 },
        }),
        makeSegment({
          usageId: "usage-long",
          shotId: "shot-002",
          order: 2,
          trimStartSeconds: 0,
          trimEndSeconds: 60,
          selection: { ...makeSegment().selection, durationSeconds: 60, effectiveSeconds: 60 },
        }),
      ],
    });
    installDesktopStub({ apiRequest: routingApiRequest(baseRoutes(view)) });
    const { container } = render(<SequencePage initialRoughCutEnabled />);
    await waitFor(() => expect(screen.getAllByTestId("sequence-row")).toHaveLength(2));

    const clips = screen.getAllByTestId("sequence-row");
    expect(clips[0]!.style.insetInlineStart).toBe("0px");
    expect(clips[0]!.style.inlineSize).toBe("22px");
    expect(clips[1]!.style.insetInlineStart).toBe("22px");

    const rulerCanvas = screen.getByTestId("timeline-ruler");
    const subCanvas = screen.getByTestId("subtitle-lane-canvas");
    const videoCanvas = screen.getByTestId("video-lane-canvas");
    const dubCanvas = screen.getByTestId("audio-lane-canvas-dubbing");
    const bgmCanvas = screen.getByTestId("audio-lane-canvas-bgm");
    const sfxCanvas = screen.getByTestId("audio-lane-canvas-sfx");
    const expectedWidth = rulerCanvas.style.inlineSize;
    expect(subCanvas.style.inlineSize).toBe(expectedWidth);
    expect(videoCanvas.style.inlineSize).toBe(expectedWidth);
    expect(dubCanvas.style.inlineSize).toBe(expectedWidth);
    expect(bgmCanvas.style.inlineSize).toBe(expectedWidth);
    expect(sfxCanvas.style.inlineSize).toBe(expectedWidth);

    const wraps = [
      container.querySelector(".prod-tl-ruler-wrap") as HTMLDivElement,
      container.querySelector(".prod-sub-lane-track-wrap") as HTMLDivElement,
      container.querySelector(".prod-video-lane-track-wrap") as HTMLDivElement,
      ...Array.from(container.querySelectorAll(".prod-audio-lane-track-wrap")) as HTMLDivElement[],
    ];
    expect(wraps).toHaveLength(6);

    wraps[2]!.scrollLeft = 180;
    fireEvent.scroll(wraps[2]!);
    for (const w of wraps) expect(w.scrollLeft).toBe(180);

    wraps[4]!.scrollLeft = 420;
    fireEvent.scroll(wraps[4]!);
    for (const w of wraps) expect(w.scrollLeft).toBe(420);

    wraps[1]!.scrollLeft = 95;
    fireEvent.scroll(wraps[1]!);
    for (const w of wraps) expect(w.scrollLeft).toBe(95);
  });

  it("D05a-04: SubtitleClipInspector focus+blur without changes does not dirty or hijack undo/redo", async () => {
    const view = makeSequenceView({
      subtitles: [
        {
          id: "sub-1",
          primaryText: "初版台词",
          secondaryText: "",
          speaker: "",
          anchorUsageId: "usage-001",
          offsetStart: 0.2,
          offsetEnd: 2.0,
          absStart: null,
          absEnd: null,
          resolvedAbsStart: 0.2,
          resolvedAbsEnd: 2.0,
        },
      ],
    });
    installDesktopStub({ apiRequest: routingApiRequest(baseRoutes(view)) });
    render(<SequencePage initialRoughCutEnabled />);
    await waitFor(() => expect(screen.getByTestId("subtitle-row-sub-1")).toBeInTheDocument());

    // Make two real edits then undo once so both undo and redo stacks are populated
    fireEvent.click(screen.getByTestId("subtitle-row-sub-1"));
    fireEvent.change(screen.getByTestId("subtitle-primary-input"), { target: { value: "一次修改" } });
    fireEvent.change(screen.getByTestId("subtitle-primary-input"), { target: { value: "二次修改" } });
    fireEvent.click(screen.getByTestId("sequence-undo"));
    expect(screen.getByTestId("sequence-redo")).toBeEnabled();
    expect(screen.getByTestId("subtitle-primary-input")).toHaveValue("一次修改");

    // Focus+blur start & end without changes (0.2s at 24fps must not quantize, push phantom undo, or wipe redo)
    const startInput = screen.getByTestId("subtitle-start-input") as HTMLInputElement;
    const endInput = screen.getByTestId("subtitle-end-input") as HTMLInputElement;
    fireEvent.focus(startInput);
    fireEvent.blur(startInput);
    fireEvent.focus(endInput);
    fireEvent.blur(endInput);

    expect(screen.getByTestId("sequence-redo")).toBeEnabled();
    expect(startInput.value).toBe("0.2");
    expect(endInput.value).toBe("2");

    // Clicking Undo must revert the prior real edit ("一次修改" -> "初版台词")
    fireEvent.click(screen.getByTestId("sequence-undo"));
    expect(screen.getByTestId("subtitle-primary-input")).toHaveValue("初版台词");
    expect(screen.getByTestId("sequence-save-status")).toHaveTextContent("已保存");
  });

  it("D05a-05: excludes missing video and recalculationBlocked clips from subtitle anchors", async () => {
    const view = makeSequenceView({
      usages: [
        makeSegment({
          usageId: "usage-missing",
          order: 1,
          trimEndSeconds: null,
          selection: {
            ...makeSegment().selection,
            status: "missing",
            fileName: null,
            fileExists: false,
            durationSeconds: null,
            absolutePath: null,
            effectiveSeconds: null,
          },
        }),
        makeSegment({
          usageId: "usage-blocked",
          shotId: "shot-002",
          order: 2,
          recalculationBlocked: true,
        }),
      ],
      subtitles: [
        {
          id: "sub-on-missing",
          primaryText: "缺片字幕",
          secondaryText: "",
          speaker: "",
          anchorUsageId: "usage-missing",
          offsetStart: 0,
          offsetEnd: 1.5,
          absStart: null,
          absEnd: null,
          resolvedAbsStart: null,
          resolvedAbsEnd: null,
        },
        {
          id: "sub-on-blocked",
          primaryText: "阻断字幕",
          secondaryText: "",
          speaker: "",
          anchorUsageId: "usage-blocked",
          offsetStart: 0,
          offsetEnd: 0.4,
          absStart: null,
          absEnd: null,
          resolvedAbsStart: null,
          resolvedAbsEnd: null,
        },
      ],
    });
    installDesktopStub({ apiRequest: routingApiRequest(baseRoutes(view)) });
    render(<SequencePage initialRoughCutEnabled />);
    await waitFor(() => expect(screen.getByTestId("add-subtitle-btn")).toBeDisabled());
    expect(screen.getByTestId("subtitle-row-sub-on-missing")).toBeInTheDocument();
    expect(screen.queryByTestId("subtitle-row-sub-on-blocked")).not.toBeInTheDocument();
    expect(screen.getByTestId("toggle-obsolete-subtitles")).toHaveTextContent("待处理(1)");
    expect(screen.queryByTestId("reanchor-sub-sub-on-missing")).not.toBeInTheDocument();
  });

  it("D05a-06: staggers newly added subtitles on a 6s clip and packs overlapping blocks into vertical sub-rows", async () => {
    const view = makeSequenceView({
      subtitles: [
        {
          id: "sub-overlap-a",
          primaryText: "甲",
          secondaryText: "",
          speaker: "",
          anchorUsageId: "usage-001",
          offsetStart: 0,
          offsetEnd: 2,
          absStart: null,
          absEnd: null,
          resolvedAbsStart: 0,
          resolvedAbsEnd: 2,
        },
        {
          id: "sub-overlap-b",
          primaryText: "乙",
          secondaryText: "",
          speaker: "",
          anchorUsageId: "usage-001",
          offsetStart: 0.5,
          offsetEnd: 2.5,
          absStart: null,
          absEnd: null,
          resolvedAbsStart: 0.5,
          resolvedAbsEnd: 2.5,
        },
      ],
    });
    installDesktopStub({ apiRequest: routingApiRequest(baseRoutes(view)) });
    render(<SequencePage initialRoughCutEnabled />);
    await waitFor(() => expect(screen.getByTestId("subtitle-row-sub-overlap-a")).toBeInTheDocument());

    const rowA = screen.getByTestId("subtitle-row-sub-overlap-a");
    const rowB = screen.getByTestId("subtitle-row-sub-overlap-b");
    expect(rowA.getAttribute("data-sub-row")).not.toBe(rowB.getAttribute("data-sub-row"));
    expect(screen.getByTestId("subtitle-lane-canvas").style.blockSize).toBe("60px");

    fireEvent.click(screen.getByTestId("add-subtitle-btn"));
    const rows = screen.getByTestId("active-subtitles-list").querySelectorAll("li");
    expect(rows).toHaveLength(3);
    const added = Array.from(rows).find((el) => el !== rowA && el !== rowB)!;
    expect(Number(added.getAttribute("data-clip-start"))).toBeCloseTo(2.5, 2);
    expect(Number(added.getAttribute("data-clip-end"))).toBeCloseTo(4.5, 2);
  });

  it("D05a-07, D05a-11 & D05a-17: AbVideoPlayer honors scrub after rVFC, ignores Space on ARIA controls, and handles media error", async () => {
    let rvfcCb: ((now: number, meta: { mediaTime: number }) => void) | null = null;
    const origRvfc = (HTMLMediaElement.prototype as unknown as Record<string, unknown>).requestVideoFrameCallback;
    const origCancel = (HTMLMediaElement.prototype as unknown as Record<string, unknown>).cancelVideoFrameCallback;
    (HTMLMediaElement.prototype as unknown as Record<string, unknown>).requestVideoFrameCallback = vi.fn(
      (cb: (now: number, meta: { mediaTime: number }) => void) => {
        rvfcCb = cb;
        return 1;
      },
    );
    (HTMLMediaElement.prototype as unknown as Record<string, unknown>).cancelVideoFrameCallback = vi.fn();

    try {
      const seg = makeSegment({ trimStartSeconds: 1, trimEndSeconds: 6, selection: { ...makeSegment().selection, durationSeconds: 6, effectiveSeconds: 5 } });
      render(
        <div>
          <AbVideoPlayer projectRoot="E:/fixture" segments={[seg]} subtitles={[]} />
          <div data-testid="fake-aria-btn" role="button" tabIndex={0} />
        </div>,
      );

      const playToggle = screen.getByTestId("player-play-toggle");
      const videoA = screen.getByTestId("ab-video-a") as HTMLVideoElement;
      const ariaBtn = screen.getByTestId("fake-aria-btn");

      // D05a-11: Space on role="button" must not toggle playback
      ariaBtn.focus();
      fireEvent.keyDown(ariaBtn, { key: " ", code: "Space" });
      expect(playToggle).toHaveAttribute("aria-pressed", "false");

      // Start playback, emit rVFC at t=1.0s (mediaTime=2.0), then scrub to t=2.5s
      fireEvent.click(playToggle);
      expect(playToggle).toHaveAttribute("aria-pressed", "true");
      act(() => {
        rvfcCb?.(16, { mediaTime: 2.0 });
        fireEvent.change(screen.getByTestId("player-scrub"), { target: { value: "2.5" } });
      });
      expect(videoA.currentTime).toBeCloseTo(3.5, 2);

      // D05a-17: video error pauses playback and displays failure placeholder
      fireEvent.click(playToggle);
      expect(playToggle).toHaveAttribute("aria-pressed", "true");
      fireEvent.error(videoA);
      expect(playToggle).toHaveAttribute("aria-pressed", "false");
      expect(screen.getByTestId("player-media-error")).toHaveTextContent("播放失败");
    } finally {
      (HTMLMediaElement.prototype as unknown as Record<string, unknown>).requestVideoFrameCallback = origRvfc;
      (HTMLMediaElement.prototype as unknown as Record<string, unknown>).cancelVideoFrameCallback = origCancel;
    }
  });

  it("D05a-08 & D05a-17: MultiTrackAudioMixer loop edge math and error suppression", () => {
    expect(
      computeTrackMediaOffset({ localTime: 0.5, trimStartSeconds: 1.5, sourceDurationSeconds: 1.0, loop: true }),
    ).toBeNull();

    const fake1 = makeFakeAudioElement();
    fake1.el.duration = 1.0;
    const mixer1 = new MultiTrackAudioMixer({
      createAudioElement: () => fake1.el,
      createAudioContext: () => null,
    });
    const badLoopTrack: AudioMixerTrackInput = {
      id: "t1",
      kind: "bgm",
      sourcePath: null,
      resolvedUrl: "avw-media://project/assets/library/audio/a.mp3",
      startSeconds: 0,
      endSeconds: 5,
      trimStartSeconds: 1.5,
      sourceDurationSeconds: null,
      volume: 1,
      muted: false,
      fadeInSeconds: 0,
      fadeOutSeconds: 0,
      loop: true,
      available: true,
    };
    mixer1.sync({
      projectRoot: "E:/fixture",
      tracks: [badLoopTrack],
      laneState: createDefaultAudioLaneState(),
      currentTime: 0,
      totalDurationSeconds: 5,
      isPlaying: true,
      globalMuted: false,
    });
    fake1.playMock.mockClear();
    fake1.el.dispatch("ended");
    expect(fake1.playMock).not.toHaveBeenCalled();
    mixer1.dispose();

    const fake2 = makeFakeAudioElement();
    fake2.el.duration = 2.0;
    const mixer2 = new MultiTrackAudioMixer({
      createAudioElement: () => fake2.el,
      createAudioContext: () => null,
    });
    const unknownDurLoop: AudioMixerTrackInput = {
      ...badLoopTrack,
      id: "t2",
      resolvedUrl: "avw-media://project/assets/library/audio/b.mp3",
      trimStartSeconds: 0,
      sourceDurationSeconds: null,
    };
    mixer2.sync({
      projectRoot: "E:/fixture",
      tracks: [unknownDurLoop],
      laneState: createDefaultAudioLaneState(),
      currentTime: 0,
      totalDurationSeconds: 8,
      isPlaying: true,
      globalMuted: false,
    });
    fake2.setTimeSpy.mockClear();
    fake2.el.currentTime = 0.5;
    fake2.setTimeSpy.mockClear();
    mixer2.sync({
      projectRoot: "E:/fixture",
      tracks: [unknownDurLoop],
      laneState: createDefaultAudioLaneState(),
      currentTime: 2.5,
      totalDurationSeconds: 8,
      isPlaying: true,
      globalMuted: false,
    });
    expect(fake2.setTimeSpy).not.toHaveBeenCalled();

    // Error listener prevents retrying play()
    fake2.playMock.mockClear();
    fake2.el.dispatch("error");
    mixer2.sync({
      projectRoot: "E:/fixture",
      tracks: [unknownDurLoop],
      laneState: createDefaultAudioLaneState(),
      currentTime: 2.6,
      totalDurationSeconds: 8,
      isPlaying: true,
      globalMuted: false,
    });
    expect(fake2.playMock).not.toHaveBeenCalled();

    // Explicit clearFailedUrl recovers that audio URL; project switch and stale URL removal also clear latches
    mixer2.clearFailedUrl(unknownDurLoop.resolvedUrl!);
    mixer2.sync({
      projectRoot: "E:/fixture",
      tracks: [unknownDurLoop],
      laneState: createDefaultAudioLaneState(),
      currentTime: 2.7,
      totalDurationSeconds: 8,
      isPlaying: true,
      globalMuted: false,
    });
    expect(fake2.playMock).toHaveBeenCalledTimes(1);

    fake2.playMock.mockClear();
    fake2.el.dispatch("error");
    mixer2.sync({
      projectRoot: "E:/fixture",
      tracks: [],
      laneState: createDefaultAudioLaneState(),
      currentTime: 2.8,
      totalDurationSeconds: 8,
      isPlaying: true,
      globalMuted: false,
    });
    mixer2.sync({
      projectRoot: "E:/fixture",
      tracks: [unknownDurLoop],
      laneState: createDefaultAudioLaneState(),
      currentTime: 2.9,
      totalDurationSeconds: 8,
      isPlaying: true,
      globalMuted: false,
    });
    expect(fake2.playMock).toHaveBeenCalledTimes(1);

    fake2.playMock.mockClear();
    fake2.el.dispatch("error");
    mixer2.sync({
      projectRoot: "E:/other-project",
      tracks: [unknownDurLoop],
      laneState: createDefaultAudioLaneState(),
      currentTime: 3.0,
      totalDurationSeconds: 8,
      isPlaying: true,
      globalMuted: false,
    });
    expect(fake2.playMock).toHaveBeenCalledTimes(1);
    mixer2.dispose();
  });

  it("CF3 P2: AbVideoPlayer still image error can be recovered via retry button and projectRoot reset", () => {
    const stillSeg = makeSegment({
      clipType: "intentional_still",
      selection: { ...makeSegment().selection, absolutePath: null, fileExists: false },
      stillImage: {
        status: "available",
        fileName: "still.png",
        absolutePath: "E:/fixture/outputs/still.png",
        selectionStatus: "accepted",
      },
    });
    const { rerender } = render(<AbVideoPlayer projectRoot="E:/fixture" segments={[stillSeg]} subtitles={[]} />);
    const img1 = screen.getByTestId("player-still-image") as HTMLImageElement;
    fireEvent.error(img1);
    expect(screen.getByTestId("player-media-error")).toHaveTextContent("播放失败");

    // Clicking retry clears latch and remounts <img> with a retry cache key
    fireEvent.click(screen.getByTestId("player-media-retry"));
    expect(screen.queryByTestId("player-media-error")).not.toBeInTheDocument();
    const img2 = screen.getByTestId("player-still-image") as HTMLImageElement;
    expect(img2.getAttribute("src")).toContain("retry-1");

    // Error again, then switching projectRoot resets failedMediaUrls and retry counts
    fireEvent.error(img2);
    expect(screen.getByTestId("player-media-error")).toBeInTheDocument();
    rerender(<AbVideoPlayer projectRoot="E:/other-fixture" segments={[stillSeg]} subtitles={[]} />);
    expect(screen.queryByTestId("player-media-error")).not.toBeInTheDocument();
    expect(screen.getByTestId("player-still-image")).toBeInTheDocument();
  });

  it("D05a-09: queues async audio import during in-flight save and clears stale sourceDurationSeconds on null replace", async () => {
    vi.useFakeTimers();
    let resolveSave!: () => void;
    let resolveImport!: () => void;
    let importStarted = false;
    const putBodies: Array<{ audioTracksExtension?: { tracks: AudioTrackExtensionItemStored[] } }> = [];
    const view = makeSequenceView({
      audioTracks: [
        {
          id: "audio_old",
          kind: "bgm",
          relativePath: "assets/library/audio/old_10s.mp3",
          startSeconds: 0,
          endSeconds: 10,
          trimStartSeconds: 0,
          sourceDurationSeconds: 10,
          volume: 0.5,
          muted: false,
          fadeInSeconds: 0,
          fadeOutSeconds: 0,
          loop: false,
          label: "旧配乐",
        },
      ],
    });
    installDesktopStub({
      selectFiles: vi.fn(async () => ["E:/source/new.wav"]),
      apiRequest: routingApiRequest([
        ...baseRoutes(view).filter(
          (r) =>
            !(r.path === "/api/sequence" && r.method === "PUT") &&
            r.path !== "/api/sequence/audio/assets",
        ),
        {
          method: "PUT",
          path: "/api/sequence",
          respond: (_m, _p, body) => {
            putBodies.push(body as { audioTracksExtension?: { tracks: AudioTrackExtensionItemStored[] } });
            return new Promise((resolve) => {
              resolveSave = () => resolve(okBody(view));
            });
          },
        },
        {
          method: "POST",
          path: "/api/sequence/audio/import",
          respond: () => {
            importStarted = true;
            return new Promise((resolve) => {
              resolveImport = () => resolve(okBody({ asset: makeAudioAsset({ fileName: "imported.wav", durationSeconds: 2.5 }) }));
            });
          },
        },
        {
          method: "GET",
          path: "/api/sequence/audio/assets",
          respond: () => okBody({ assets: [makeAudioAsset({ fileName: "null_dur.wav", relativePath: "assets/library/audio/null_dur.wav", durationSeconds: null })] }),
        },
      ]),
    });

    render(<SequencePage initialRoughCutEnabled />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Replace existing 10s track with null-duration asset -> sourceDurationSeconds must be deleted
    fireEvent.click(screen.getByTestId("audio-clip-audio_old"));
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.change(screen.getByTestId("audio-inspector-asset-select"), {
      target: { value: "assets/library/audio/null_dur.wav" },
    });

    // Start autosave in flight, then start & resolve async audio import while saving
    fireEvent.click(screen.getByTestId("audio-lane-add-dubbing"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(importStarted).toBe(true);
    expect(putBodies).toHaveLength(1);
    expect(putBodies[0]!.audioTracksExtension!.tracks[0]!.sourceDurationSeconds).toBeUndefined();

    await act(async () => {
      resolveImport();
      await Promise.resolve();
    });
    await act(async () => {
      resolveSave();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId("audio-lane-dubbing")).toHaveTextContent("imported");
  });

  it("D05a-10, D05a-14 & D07-02: AudioTracksPanel ignores pointercancel, suppresses post-drag click, clamps seek, and adds title", () => {
    const onCommit = vi.fn();
    const onSeek = vi.fn();
    const onSelect = vi.fn();
    render(
      <AudioTracksPanel
        fps={24}
        laneState={createDefaultAudioLaneState()}
        onAddAudioToLane={vi.fn()}
        onCommitTrackTiming={onCommit}
        onDeleteTrack={vi.fn()}
        onSeek={onSeek}
        onSelectTrack={onSelect}
        onToggleLaneMute={vi.fn()}
        onToggleLaneSolo={vi.fn()}
        pixelsPerSecond={44}
        playheadSeconds={0}
        selectedTrackId={null}
        totalDurationSeconds={3}
        tracks={[makeLiveAudioTrack({ track: { id: "a1", kind: "bgm", relativePath: "a.mp3", startSeconds: 0, endSeconds: 10, trimStartSeconds: 0, sourceDurationSeconds: 10 }, resolvedStartSeconds: 0, resolvedEndSeconds: 10, effectiveDurationSeconds: 10 })]}
      />,
    );

    const clip = screen.getByTestId("audio-clip-a1");
    // pointercancel must not commit
    fireEvent.pointerDown(clip, { button: 0, pointerId: 1, clientX: 100 });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 188 });
    fireEvent.pointerCancel(window, { pointerId: 1 });
    expect(onCommit).not.toHaveBeenCalled();

    // Drag + pointerup + click must not snap playhead back via synthetic click
    onSeek.mockClear();
    fireEvent.pointerDown(clip, { button: 0, pointerId: 2, clientX: 100 });
    fireEvent.pointerMove(window, { pointerId: 2, clientX: 188 });
    fireEvent.pointerUp(window, { pointerId: 2 });
    fireEvent.click(clip);
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onSeek).not.toHaveBeenCalled();

    // D05a-14: seek past 3s video end on 10s BGM lane clamps to 3s
    const canvas = screen.getByTestId("audio-lane-canvas-bgm");
    Object.defineProperty(canvas, "getBoundingClientRect", {
      value: () => ({ left: 0, top: 0, width: 480, height: 34, right: 480, bottom: 34, x: 0, y: 0, toJSON: () => ({}) }),
    });
    fireEvent.click(canvas, { clientX: 6 * 44 });
    expect(onSeek).toHaveBeenCalledWith(3);

    // D07-02: lane label carries title attribute for ellipsis tooltip
    const bgmLabel = document.querySelector(".prod-audio-lane.is-bgm .prod-audio-lane-title > span");
    expect(bgmLabel).toHaveAttribute("title", "配乐");
  });

  it("D05a-12: blocks splitUsage and disables Split button for negative/NaN trims", async () => {
    const view = makeSequenceView({
      usages: [makeSegment({ trimStartSeconds: 0, trimEndSeconds: 4 })],
    });
    installDesktopStub({ apiRequest: routingApiRequest(baseRoutes(view)) });
    render(<SequencePage initialRoughCutEnabled />);
    await waitFor(() => expect(screen.getByTestId("segment-trim-start")).toBeInTheDocument());

    fireEvent.change(screen.getByTestId("segment-trim-start"), { target: { value: "-5" } });
    fireEvent.change(screen.getByTestId("segment-trim-end"), { target: { value: "-1" } });
    const splitBtn = screen.getByTestId("segment-split");
    expect(splitBtn).toBeDisabled();
    fireEvent.click(splitBtn);
    expect(screen.getAllByTestId("sequence-row")).toHaveLength(1);
  });

  it("D05a-13: AudioClipInspector buffers numeric drafts without snapping back on clear", () => {
    const onPatch = vi.fn();
    render(
      <AudioClipInspector
        audioAssets={[]}
        fps={24}
        item={makeLiveAudioTrack({ resolvedStartSeconds: 0, resolvedEndSeconds: 5 })}
        onAlignToPlayhead={vi.fn()}
        onDelete={vi.fn()}
        onDuplicate={vi.fn()}
        onFitToTimeline={vi.fn()}
        onImportReplace={vi.fn()}
        onPatch={onPatch}
        onReplaceWithAsset={vi.fn()}
        playheadSeconds={0}
        totalDurationSeconds={8}
      />,
    );

    const startInput = screen.getByTestId("audio-inspector-start") as HTMLInputElement;
    fireEvent.focus(startInput);
    fireEvent.change(startInput, { target: { value: "" } });
    expect(startInput.value).toBe("");
    expect(onPatch).not.toHaveBeenCalled();

    fireEvent.change(startInput, { target: { value: "1.2" } });
    expect(startInput.value).toBe("1.2");
    expect(onPatch).not.toHaveBeenCalled();

    fireEvent.blur(startInput);
    expect(onPatch).toHaveBeenCalledWith({ startSeconds: 1.2083, endSeconds: 5 });
  });

  it("D05a-15 & D05a-16: resets narrowShot on project switch and opens narrow inspector for ?view=delivery", async () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 820 });
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: query.includes("max-width"),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    const projA: OpenProjectSummary = {
      ...SUMMARY_FIXTURE,
      projectName: "A",
      projectRoot: "E:/projA",
      scenes: [{ sceneId: "s1", directoryRelPath: "03", overviewRelPath: "03/0", groups: [{ groupId: "g1", overviewRelPath: "03/g", shots: [{ shotId: "shot-009", displayName: "镜9", pendingCount: 0 }] }] }],
    };
    const projB: OpenProjectSummary = {
      ...SUMMARY_FIXTURE,
      projectName: "B",
      projectRoot: "E:/projB",
      scenes: [{ sceneId: "s1", directoryRelPath: "03", overviewRelPath: "03/0", groups: [{ groupId: "g1", overviewRelPath: "03/g", shots: [{ shotId: "shot-001", displayName: "镜1", pendingCount: 0 }] }] }],
    };
    const view = makeSequenceView({ usages: [] });
    setOpenSummary(projA);
    installDesktopStub({ apiRequest: routingApiRequest(baseRoutes(view)) });
    const { rerender, container } = render(<SequencePage initialRoughCutEnabled params={{ view: "delivery" }} />);
    await waitFor(() => expect(screen.getByTestId("sequence-add-narrow-select")).toBeInTheDocument());

    await waitFor(() => expect(container.querySelector(".prod-inspector")).toHaveClass("is-drawer-open"));
    fireEvent.change(screen.getByTestId("sequence-add-narrow-select"), { target: { value: "shot-009" } });

    act(() => {
      setOpenSummary(projB);
    });
    rerender(<SequencePage initialRoughCutEnabled params={{ view: "delivery" }} />);
    await waitFor(() => expect(screen.getByTestId("sequence-add-narrow-select")).toHaveValue("shot-001"));
    fireEvent.click(screen.getByTestId("sequence-add-narrow-button"));
    await waitFor(() => expect(screen.getByTestId("sequence-row")).toHaveAttribute("data-shot-id", "shot-001"));
  });
});

describe("F3e theme, layout, and stacking CSS invariants", () => {
  it("verifies D07-01, 02, 03, 06, 07, 08, 09, 10, 11 and D05a-03 stylesheet rules", () => {
    const reviewExt = readFileSync(path.join(DESKTOP_ROOT, "src/ui/pages/review/review-external.css"), "utf8");
    const shellCss = readFileSync(path.join(DESKTOP_ROOT, "src/ui/design/shell.css"), "utf8");
    const deliveryCss = readFileSync(path.join(DESKTOP_ROOT, "src/ui/design/v5/views-delivery.css"), "utf8");
    const hubsCss = readFileSync(path.join(DESKTOP_ROOT, "src/ui/design/v5/views-hubs.css"), "utf8");
    const steps13Css = readFileSync(path.join(DESKTOP_ROOT, "src/ui/design/v5/views-steps13.css"), "utf8");

    // D07-01 & D07-11
    expect(reviewExt).not.toContain("--wb-mono");
    expect(reviewExt).toMatch(/\.pg-review \.ann-id-badge\s*\{[^}]*font-family:\s*var\(--font-mono\);/s);
    expect(reviewExt).toMatch(/\.pg-review \.ext-btn-outlined--partial-apply\s*\{[^}]*color:\s*var\(--wb-accent-ink\);/s);
    expect(reviewExt).toMatch(/\.pg-review \.ext-btn-outlined--partial-apply:hover:not\(:disabled\)\s*\{[^}]*color:\s*var\(--wb-accent-ink\);/s);

    // D07-02, D07-10 & D05a-03
    expect(deliveryCss).toMatch(/\.prod-tl-ruler-lane\s*\{[^}]*position:\s*sticky;[^}]*inset-block-start:\s*0;[^}]*z-index:\s*10;/s);
    expect(deliveryCss).toMatch(/\.prod-audio-lane-head\s*\{[^}]*overflow:\s*hidden;/s);
    expect(deliveryCss).toMatch(/\.prod-audio-lane-title\s*\{[^}]*flex:\s*1 1 auto;[^}]*overflow:\s*hidden;/s);
    expect(deliveryCss).toMatch(/\.prod-audio-lane-title\s*>\s*span\s*\{[^}]*text-overflow:\s*ellipsis;/s);
    expect(deliveryCss).toMatch(/\.prod-audio-lane-title\s*>\s*svg\s*\{[^}]*flex-shrink:\s*0;/s);
    expect(deliveryCss).toMatch(/\.prod-video-clips-list\s*\{[^}]*position:\s*relative;/s);
    expect(deliveryCss).not.toMatch(/\.prod-tl-clip\s*\{[^}]*min-inline-size:\s*76px;/s);

    // D07-03, D07-06 & D07-07
    expect(steps13Css).toMatch(/\.pg-settings \.settings-ref-art__foot\s*\{[^}]*color:\s*#eef2fb;/s);
    expect(steps13Css).toMatch(/\.pg-settings \.settings-ref-art__zoom\s*\{[^}]*color:\s*#67e8f9;/s);
    expect(steps13Css).toMatch(/\.pg-storyboard \.ws-toolbar\s*\{[^}]*position:\s*relative;[^}]*z-index:\s*48;/s);
    expect(steps13Css).toMatch(/\.pg-storyboard \.ws-body\s*\{[^}]*isolation:\s*isolate;[^}]*z-index:\s*0;/s);
    expect(steps13Css).toMatch(/\.pg-settings \.set-more-menu\s*\{[^}]*z-index:\s*48;/s);
    expect(steps13Css).toMatch(/\.pg-storyboard \.ws-more \.popover-menu\s*\{[^}]*z-index:\s*48;/s);
    expect(steps13Css).toContain('.pg-storyboard[data-narrow="true"] .ws-body > .ws-left-rail');
    expect(steps13Css).toContain('.pg-storyboard[data-narrow="true"] .ws-body > .m3-drawer-backdrop.is-open');

    // D07-06 & D07-09
    expect(hubsCss).toMatch(/\.pg-review \.ws-toolbar\s*\{\s*position:\s*relative;\s*z-index:\s*48;/s);
    expect(hubsCss).toMatch(/\.pg-review \.review-shell\s*\{[^}]*isolation:\s*isolate;[^}]*z-index:\s*0;/s);
    expect(hubsCss).not.toContain(".loc-chip-num::before");
    expect(hubsCss).not.toContain(".loc-chip-num::after");
    expect(hubsCss).not.toContain(".ctx-tag::after");

    // D07-08
    expect(shellCss).toMatch(/\.app-sidebar:has\(\.locale-picker__trigger\[aria-expanded="true"\]\)\s*\{\s*z-index:\s*55;/s);
  });
});
