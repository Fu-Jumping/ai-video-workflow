// @vitest-environment jsdom
// Step 6 Wave 2B 测试：三轨音频时间线、紧凑暗房检查器、Web Audio 实时混音器、60 步撤销重做、预检与回执汇总（零外呼）。
import "@testing-library/jest-dom/vitest";

import { readFileSync } from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  AudioTrackExtensionItemStored,
  ExportPreflightReport,
  ProjectAudioAssetItem,
} from "../../src/ui/lib/delivery-client.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { AbVideoPlayer } from "../../src/ui/pages/delivery/ab-video-player.js";
import {
  clampFadeDuration,
  computeEffectiveClipGain,
  computeTrackMediaOffset,
  createDefaultAudioLaneState,
  isAudioLaneAudible,
  MultiTrackAudioMixer,
  type AudioMixerTrackInput,
} from "../../src/ui/pages/delivery/audio-mixer.js";
import { DeliveryExportReceipt, type ExportSummaryWithV2 } from "../../src/ui/pages/delivery/delivery-export-receipt.js";
import { ExportPreflightPanel } from "../../src/ui/pages/delivery/export-preflight-panel.js";
import { SequencePage } from "../../src/ui/pages/sequence-page.js";
import { installDesktopStub, okBody, resetUiState, routingApiRequest, SUMMARY_FIXTURE } from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

const SAMPLE_AUDIO_ASSETS: ProjectAudioAssetItem[] = [
  {
    fileName: "dubbing_hero_01.wav",
    relativePath: "assets/library/audio/dubbing_hero_01.wav",
    extension: ".wav",
    format: "wav",
    mimeType: "audio/wav",
    sizeBytes: 192044,
    sha256: "1".repeat(64),
    durationSeconds: 4.0,
    sampleRate: 48000,
    channels: 2,
    bitrateKbps: 1536,
    updatedAt: "2026-12-24T08:00:00.000Z",
  },
  {
    fileName: "bgm_dawn_02.mp3",
    relativePath: "assets/library/audio/bgm_dawn_02.mp3",
    extension: ".mp3",
    format: "mp3",
    mimeType: "audio/mpeg",
    sizeBytes: 240000,
    sha256: "2".repeat(64),
    durationSeconds: 10.0,
    sampleRate: 44100,
    channels: 2,
    bitrateKbps: 192,
    updatedAt: "2026-12-24T08:01:00.000Z",
  },
  {
    fileName: "sfx_bell_03.wav",
    relativePath: "assets/library/audio/sfx_bell_03.wav",
    extension: ".wav",
    format: "wav",
    mimeType: "audio/wav",
    sizeBytes: 96044,
    sha256: "3".repeat(64),
    durationSeconds: 1.5,
    sampleRate: 48000,
    channels: 2,
    bitrateKbps: 1536,
    updatedAt: "2026-12-24T08:02:00.000Z",
  },
];

function makeSequenceView(options: {
  tracks?: AudioTrackExtensionItemStored[];
  subtitles?: Array<{
    id: string;
    primaryText: string;
    secondaryText: string;
    speaker: string;
    anchorUsageId: string | null;
    offsetStart: number;
    offsetEnd: number;
    absStart?: number | null;
    absEnd?: number | null;
    resolvedAbsStart: number | null;
    resolvedAbsEnd: number | null;
  }>;
  missingTrackId?: string;
  fingerprint?: string;
} = {}) {
  const tracks: AudioTrackExtensionItemStored[] = options.tracks ?? [
    {
      id: "audio_dub_1",
      kind: "dubbing",
      relativePath: "assets/library/audio/dubbing_hero_01.wav",
      startSeconds: 0.5,
      endSeconds: 4.5,
      trimStartSeconds: 0,
      sourceDurationSeconds: 4.0,
      volume: 1,
      muted: false,
      fadeInSeconds: 0,
      fadeOutSeconds: 0,
      loop: false,
      label: "主角旁白",
    },
    {
      id: "audio_bgm_1",
      kind: "bgm",
      relativePath: "assets/library/audio/bgm_dawn_02.mp3",
      startSeconds: 0,
      endSeconds: 8.0,
      trimStartSeconds: 0,
      sourceDurationSeconds: 10.0,
      volume: 0.3,
      muted: false,
      fadeInSeconds: 0.5,
      fadeOutSeconds: 0.8,
      loop: true,
      label: "晨曦配乐",
    },
    {
      id: "audio_sfx_1",
      kind: "sfx",
      relativePath: "assets/library/audio/sfx_bell_03.wav",
      startSeconds: 2.0,
      endSeconds: 3.5,
      trimStartSeconds: 0,
      sourceDurationSeconds: 1.5,
      volume: 1.2,
      muted: false,
      fadeInSeconds: 0,
      fadeOutSeconds: 0,
      loop: false,
      label: "风铃声",
    },
  ];

  const usages = [
    {
      order: 1,
      usageId: "usage-001",
      shotId: "shot-001",
      shotKey: "场-001/镜头组-001/镜头-001",
      sceneId: "scene-001",
      groupId: "group-001",
      shotExists: true,
      storyboardIds: ["storyboard-01"],
      storyboardNames: ["分镜-01"],
      clipType: "video" as const,
      draftRelativePath: null,
      trimStartSeconds: 0,
      trimEndSeconds: 8,
      availableDurationSnapshot: 8,
      audioEnabled: true,
      audioVolume: 1,
      fitModeOverride: null,
      note: null,
      stillImage: { status: "missing" as const, fileName: null, absolutePath: null, selectionStatus: "missing" as const },
      selection: {
        status: "accepted" as const,
        identity: { category: "video" as const, objectId: "镜头-001", purpose: "视频" },
        fileName: "镜头-001_v001_c01.mp4",
        version: 1,
        candidate: 1,
        reviewStatus: "accepted",
        fileExists: true,
        durationSeconds: 8,
        absolutePath: `${SUMMARY_FIXTURE.projectRoot}/05_视频生成/镜头-001_v001_c01.mp4`,
        effectiveSeconds: 8,
      },
      recalculation: null,
      recalculationBlocked: false,
    },
  ];

  return {
    fileExists: true,
    version: 1 as const,
    schemaVersion: 2 as const,
    fps: 24,
    aspectRatio: "16:9",
    sequenceFingerprint: options.fingerprint ?? "f".repeat(64),
    updatedAt: "2026-12-24T08:05:00.000Z",
    segments: usages,
    usages,
    subtitles: options.subtitles ?? [],
    obsoleteSubtitles: [],
    audioTracksExtension: { tracks },
    audioTracks: tracks.map((tr) => {
      const isMissing = tr.id === options.missingTrackId;
      return {
        id: tr.id,
        kind: tr.kind,
        label: tr.label ?? tr.id,
        relativePath: tr.relativePath ?? null,
        absolutePath: isMissing ? null : `${SUMMARY_FIXTURE.projectRoot}/${tr.relativePath ?? ""}`,
        extension: ".wav",
        availability: isMissing ? ("missing" as const) : ("ready" as const),
        fileExists: !isMissing,
        startSeconds: tr.startSeconds,
        endSeconds: tr.endSeconds ?? null,
        hasExplicitEnd: tr.endSeconds !== undefined,
        trimStartSeconds: tr.trimStartSeconds ?? 0,
        sourceDurationSeconds: tr.sourceDurationSeconds ?? null,
        effectiveDurationSeconds: tr.endSeconds !== undefined ? tr.endSeconds - tr.startSeconds : null,
        volume: tr.volume ?? 1,
        muted: tr.muted === true,
        fadeInSeconds: tr.fadeInSeconds ?? 0,
        fadeOutSeconds: tr.fadeOutSeconds ?? 0,
        loop: tr.loop === true,
        issueMessage: isMissing ? "音频文件缺失" : null,
      };
    }),
    recalculationAlerts: [],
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
    cleanup();
    resetUiState();
    window.location.hash = "";
    expectNoExternalCalls();
  } finally {
    restoreZeroExternalProbe();
  }
});

describe("Step 6 多轨音频 UI（三轨时间线 · 检查器 · 导入 · 撤销重做 · 保存）", () => {
  it("渲染配音/配乐/音效三轨与缺失徽标，支持 Electron selectFiles 导入、检查器编辑、M/S、拖拽、60步撤销重做与 PUT /api/sequence 保存", async () => {
    const putPayloads: Array<Record<string, unknown>> = [];
    const importPayloads: Array<Record<string, unknown>> = [];
    let currentView = makeSequenceView({ missingTrackId: "audio_sfx_1" });

    const apiSpy = routingApiRequest([
      { method: "GET", path: "/api/project/config", respond: () => okBody({ roughCutEnabled: true }) },
      {
        method: "GET",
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
      { method: "GET", path: "/api/sequence", respond: () => okBody(currentView) },
      {
        method: "PUT",
        path: "/api/sequence",
        respond: (_m, _p, body) => {
          const payload = body as {
            audioTracksExtension?: { tracks: AudioTrackExtensionItemStored[] };
            expectedSequenceFingerprint?: string | null;
          };
          putPayloads.push(payload as Record<string, unknown>);
          currentView = makeSequenceView({
            tracks: payload.audioTracksExtension?.tracks ?? [],
            fingerprint: "e".repeat(64),
          });
          return okBody(currentView);
        },
      },
      { method: "GET", path: "/api/sequence/audio/assets", respond: () => okBody({ assets: SAMPLE_AUDIO_ASSETS }) },
      {
        method: "POST",
        path: "/api/sequence/audio/import",
        respond: (_m, _p, body) => {
          importPayloads.push(body as Record<string, unknown>);
          return okBody({
            deduplicated: false,
            asset: {
              fileName: "imported_voice_04.wav",
              relativePath: "assets/library/audio/imported_voice_04.wav",
              extension: ".wav",
              format: "wav",
              mimeType: "audio/wav",
              sizeBytes: 128000,
              sha256: "4".repeat(64),
              durationSeconds: 3.2,
              sampleRate: 48000,
              channels: 2,
              bitrateKbps: 1536,
              updatedAt: "2026-12-24T08:10:00.000Z",
            },
          });
        },
      },
      { method: "GET", path: "/api/project/recheck", respond: () => okBody({ derivedAt: "2026-12-24T08:05:00.000Z", shots: [] }) },
      { method: "GET", path: /^\/api\/project\/references/, respond: () => okBody({ items: [] }) },
      {
        method: "POST",
        path: "/api/export/preflight",
        respond: () =>
          okBody({
            canProceed: true,
            sequenceFingerprint: currentView.sequenceFingerprint,
            totalUsages: 1,
            missingCount: 0,
            unreviewedCount: 0,
            needsRecheckCount: 0,
            placeholderStillCount: 0,
            intentionalStillCount: 0,
            needsMissingStrategyChoice: false,
            blockers: [],
            warnings: [],
            audioWarnings: [
              { id: "aw-1", level: "warning", code: "preflight-audio-missing", message: "音轨「风铃声」文件缺失，导出将跳过" },
            ],
            audioSummary: {
              total: 3,
              active: 2,
              muted: 0,
              missing: 1,
              unreadable: 0,
              byKind: { dubbing: 1, bgm: 1, sfx: 1 },
            },
            summary: { readyVideoCount: 1, stillCount: 0, totalDurationSeconds: 8, aspectRatio: "16:9", fps: 24, activeAudioClipCount: 2 },
          }),
      },
    ]);

    const selectFilesMock = vi.fn(async () => ["E:/source-audio/voice-take.wav"]);
    installDesktopStub({ apiRequest: apiSpy, selectFiles: selectFilesMock });

    render(<SequencePage initialRoughCutEnabled />);

    // 1. 三轨与音频片段渲染
    await waitFor(() => expect(screen.getByTestId("audio-tracks-panel")).toBeInTheDocument());
    expect(screen.getByTestId("audio-lane-dubbing")).toBeInTheDocument();
    expect(screen.getByTestId("audio-lane-bgm")).toBeInTheDocument();
    expect(screen.getByTestId("audio-lane-sfx")).toBeInTheDocument();
    expect(screen.getByTestId("audio-clip-audio_dub_1")).toHaveTextContent("主角旁白");
    expect(screen.getByTestId("audio-clip-audio_bgm_1")).toHaveTextContent("晨曦配乐");
    expect(screen.getByTestId("audio-clip-missing-audio_sfx_1")).toHaveTextContent("缺文件");

    // 2. 轨道静音 (M) 与独奏 (S) 切换
    const bgmMuteBtn = screen.getByTestId("audio-lane-mute-bgm");
    const bgmSoloBtn = screen.getByTestId("audio-lane-solo-bgm");
    fireEvent.click(bgmMuteBtn);
    expect(bgmMuteBtn).toHaveAttribute("aria-pressed", "true");
    // 点击独奏会自动解除同轨静音并标记独奏
    fireEvent.click(bgmSoloBtn);
    expect(bgmSoloBtn).toHaveAttribute("aria-pressed", "true");
    expect(bgmMuteBtn).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(bgmSoloBtn);
    expect(bgmSoloBtn).toHaveAttribute("aria-pressed", "false");

    // 3. 点选片段 -> 打开紧凑音频检查器并编辑音量、淡入淡出、循环、时间与静音
    fireEvent.click(screen.getByTestId("audio-clip-audio_bgm_1"));
    expect(screen.getByTestId("audio-clip-inspector")).toBeInTheDocument();
    expect((screen.getByTestId("audio-inspector-label") as HTMLInputElement).value).toBe("晨曦配乐");

    fireEvent.click(screen.getByTestId("audio-inspector-vol-150"));
    expect(screen.getByTestId("audio-inspector-volume-value")).toHaveTextContent("150%");

    fireEvent.change(screen.getByTestId("audio-inspector-fade-in"), { target: { value: "1.2" } });
    expect((screen.getByTestId("audio-inspector-fade-in") as HTMLInputElement).value).toBe("1.2");

    fireEvent.change(screen.getByTestId("audio-inspector-trim-start"), { target: { value: "0.5" } });
    expect((screen.getByTestId("audio-inspector-trim-start") as HTMLInputElement).value).toBe("0.5");

    fireEvent.click(screen.getByTestId("audio-inspector-loop"));
    expect(screen.getByTestId("audio-inspector-loop")).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(screen.getByTestId("audio-inspector-mute"));
    expect(screen.getByTestId("audio-inspector-mute")).toHaveAttribute("aria-pressed", "true");

    // 4. 对齐游标与铺满全片
    fireEvent.click(screen.getByTestId("audio-inspector-fit-timeline"));
    expect((screen.getByTestId("audio-inspector-start") as HTMLInputElement).value).toBe("0");
    expect((screen.getByTestId("audio-inspector-end") as HTMLInputElement).value).toBe("8");

    // 5. 指针拖拽移动 + 左端/右端裁切手柄
    const dubClip = screen.getByTestId("audio-clip-audio_dub_1");
    fireEvent.pointerDown(dubClip, { button: 0, clientX: 100 });
    fireEvent.pointerMove(window, { clientX: 144 }); // +44px @ 44px/s = +1.0s -> [1.5, 5.5]
    fireEvent.pointerUp(window);
    expect(Number(screen.getByTestId("audio-clip-audio_dub_1").getAttribute("data-clip-start"))).toBeCloseTo(1.5, 2);

    const leftHandle = screen.getByTestId("audio-clip-trim-left-audio_dub_1");
    fireEvent.pointerDown(leftHandle, { button: 0, clientX: 100 });
    fireEvent.pointerMove(window, { clientX: 122 }); // +22px = +0.5s -> start=2.0, trimStart=0.5
    fireEvent.pointerUp(window);
    expect(Number(screen.getByTestId("audio-clip-audio_dub_1").getAttribute("data-clip-start"))).toBeCloseTo(2.0, 2);
    expect((screen.getByTestId("audio-inspector-trim-start") as HTMLInputElement).value).toBe("0.5");

    const rightHandle = screen.getByTestId("audio-clip-trim-right-audio_dub_1");
    fireEvent.pointerDown(rightHandle, { button: 0, clientX: 200 });
    fireEvent.pointerMove(window, { clientX: 178 }); // -22px = -0.5s -> end=5.0
    fireEvent.pointerUp(window);
    expect(Number(screen.getByTestId("audio-clip-audio_dub_1").getAttribute("data-clip-end"))).toBeCloseTo(5.0, 2);

    // 对齐游标（先把游标移至 3.0s 再对齐）与轨道切换（配音 -> 音效 -> 配音）
    fireEvent.change(screen.getByTestId("player-scrub"), { target: { value: "3" } });
    fireEvent.click(screen.getByTestId("audio-inspector-align-playhead"));
    expect((screen.getByTestId("audio-inspector-start") as HTMLInputElement).value).toBe("3");
    expect((screen.getByTestId("audio-inspector-end") as HTMLInputElement).value).toBe("6");

    fireEvent.click(screen.getByTestId("audio-inspector-kind-sfx"));
    expect(screen.getByTestId("audio-lane-sfx")).toHaveTextContent("主角旁白");
    // 键盘 Ctrl+Z 撤销轨道切换 -> 回到配音轨；Ctrl+Y 重做 -> 回到音效轨；再 Ctrl+Z 还原配音轨
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByTestId("audio-lane-dubbing")).toHaveTextContent("主角旁白");
    fireEvent.keyDown(window, { key: "y", ctrlKey: true });
    expect(screen.getByTestId("audio-lane-sfx")).toHaveTextContent("主角旁白");
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByTestId("audio-lane-dubbing")).toHaveTextContent("主角旁白");

    // 侧栏项目音频素材库直接点按加入
    expect(screen.getByTestId("audio-library-sidebar")).toHaveTextContent("dubbing_hero_01.wav");
    fireEvent.click(screen.getByTestId("audio-library-add-0"));
    expect(screen.getByTestId("audio-lane-dubbing").querySelectorAll('[data-testid^="audio-clip-audio_"]').length).toBe(2);
    fireEvent.click(screen.getByTestId("sequence-undo"));
    expect(screen.getByTestId("audio-lane-dubbing").querySelectorAll('[data-testid^="audio-clip-audio_"]').length).toBe(1);

    // 6. Electron selectFiles 导入新音频到配音轨
    fireEvent.click(screen.getByTestId("audio-lane-add-dubbing"));
    await waitFor(() => expect(selectFilesMock).toHaveBeenCalledOnce());
    await waitFor(() => expect(importPayloads).toHaveLength(1));
    expect(importPayloads[0]).toEqual({ sourcePath: "E:/source-audio/voice-take.wav" });
    await waitFor(() => {
      const dubLane = screen.getByTestId("audio-lane-dubbing");
      expect(dubLane).toHaveTextContent("imported_voice_04");
    });

    // 7. 60 步撤销 / 重做（撤销刚导入的片段 -> 重做恢复）
    expect(screen.getByTestId("sequence-save-status")).toHaveTextContent("待保存");
    fireEvent.click(screen.getByTestId("sequence-undo"));
    expect(screen.getByTestId("audio-lane-dubbing")).not.toHaveTextContent("imported_voice_04");

    fireEvent.click(screen.getByTestId("sequence-redo"));
    expect(screen.getByTestId("audio-lane-dubbing")).toHaveTextContent("imported_voice_04");

    // 8. 切换已有素材库资产 + 复制 + 删除
    fireEvent.change(screen.getByTestId("audio-inspector-asset-select"), {
      target: { value: "assets/library/audio/bgm_dawn_02.mp3" },
    });
    fireEvent.click(screen.getByTestId("audio-inspector-duplicate"));
    expect(screen.getByTestId("audio-lane-dubbing").querySelectorAll('[data-testid^="audio-clip-audio_"]').length).toBe(3);

    fireEvent.click(screen.getByTestId("audio-inspector-delete"));
    expect(screen.getByTestId("audio-lane-dubbing").querySelectorAll('[data-testid^="audio-clip-audio_"]').length).toBe(2);

    // 9. 点击保存触发 PUT /api/sequence（携带 audioTracksExtension 与 expectedSequenceFingerprint）
    fireEvent.click(screen.getByTestId("sequence-save"));
    await waitFor(() => expect(putPayloads.length).toBeGreaterThanOrEqual(1));
    const lastPut = putPayloads[putPayloads.length - 1] as {
      expectedSequenceFingerprint?: string;
      audioTracksExtension?: { tracks: AudioTrackExtensionItemStored[] };
    };
    expect(lastPut.expectedSequenceFingerprint).toBe("f".repeat(64));
    expect(lastPut.audioTracksExtension?.tracks.length).toBe(4);
  });

  it("浏览器/演示模式缺少 selectFiles 时回退到原生 <input type='file'> 上传 base64 并添加到音轨", async () => {
    const importPayloads: Array<{ fileName?: string; contentBase64?: string }> = [];
    const apiSpy = routingApiRequest([
      { method: "GET", path: "/api/project/config", respond: () => okBody({ roughCutEnabled: true }) },
      { method: "GET", path: "/api/delivery/edl-checklist", respond: () => okBody({ roughCutEnabled: true, edlRelPath: "", edlFileExists: false, updatedAt: null, totalCount: 0, checkedCount: 0, items: [] }) },
      { method: "GET", path: "/api/sequence", respond: () => okBody(makeSequenceView({ tracks: [] })) },
      { method: "GET", path: "/api/sequence/audio/assets", respond: () => okBody({ assets: [] }) },
      {
        method: "POST",
        path: "/api/sequence/audio/import",
        respond: (_m, _p, body) => {
          importPayloads.push(body as { fileName?: string; contentBase64?: string });
          return okBody({
            deduplicated: false,
            asset: {
              fileName: "browser_sfx_01.wav",
              relativePath: "assets/library/audio/browser_sfx_01.wav",
              extension: ".wav",
              format: "wav",
              mimeType: "audio/wav",
              sizeBytes: 44,
              sha256: "9".repeat(64),
              durationSeconds: 1.8,
              sampleRate: 48000,
              channels: 2,
              bitrateKbps: 1536,
              updatedAt: "2026-12-24T08:15:00.000Z",
            },
          });
        },
      },
      { method: "GET", path: "/api/project/recheck", respond: () => okBody({ derivedAt: "2026-12-24T08:05:00.000Z", shots: [] }) },
      { method: "GET", path: /^\/api\/project\/references/, respond: () => okBody({ items: [] }) },
      { method: "POST", path: "/api/export/preflight", respond: () => okBody({ canProceed: true, sequenceFingerprint: "f".repeat(64), totalUsages: 1, missingCount: 0, unreviewedCount: 0, needsRecheckCount: 0, placeholderStillCount: 0, intentionalStillCount: 0, needsMissingStrategyChoice: false, blockers: [], warnings: [], summary: { readyVideoCount: 1, stillCount: 0, totalDurationSeconds: 8, aspectRatio: "16:9", fps: 24 } }) },
    ]);
    installDesktopStub({ apiRequest: apiSpy });
    // 移除 selectFiles 模拟普通浏览器/演示环境
    delete (window.desktop as { selectFiles?: unknown }).selectFiles;

    render(<SequencePage initialRoughCutEnabled />);
    await waitFor(() => expect(screen.getByTestId("audio-lane-add-sfx")).toBeInTheDocument());

    fireEvent.click(screen.getByTestId("audio-lane-add-sfx"));
    const input = screen.getByTestId("audio-file-input-fallback") as HTMLInputElement;
    const mockFile = new File([new Uint8Array([82, 73, 70, 70])], "boom.wav", { type: "audio/wav" });
    fireEvent.change(input, { target: { files: [mockFile] } });

    await waitFor(() => expect(importPayloads).toHaveLength(1));
    expect(importPayloads[0]?.fileName).toBe("boom.wav");
    expect(importPayloads[0]?.contentBase64).toBe("UklGRg==");
    await waitFor(() => expect(screen.getByTestId("audio-lane-sfx")).toHaveTextContent("browser_sfx_01"));
  });

  it("短音频片段保留可聚焦/可点击删除按钮、次要元信息标签带 is-meta 且检查器三列时间控件统一堆叠基线", async () => {
    const apiSpy = routingApiRequest([
      { method: "GET", path: "/api/project/config", respond: () => okBody({ roughCutEnabled: true }) },
      { method: "GET", path: "/api/delivery/edl-checklist", respond: () => okBody({ roughCutEnabled: true, edlRelPath: "", edlFileExists: false, updatedAt: null, totalCount: 0, checkedCount: 0, items: [] }) },
      { method: "GET", path: "/api/sequence", respond: () => okBody(makeSequenceView({ missingTrackId: "audio_sfx_1" })) },
      { method: "GET", path: "/api/sequence/audio/assets", respond: () => okBody({ assets: SAMPLE_AUDIO_ASSETS }) },
      { method: "GET", path: "/api/project/recheck", respond: () => okBody({ derivedAt: "2026-12-24T08:05:00.000Z", shots: [] }) },
      { method: "GET", path: /^\/api\/project\/references/, respond: () => okBody({ items: [] }) },
      { method: "POST", path: "/api/export/preflight", respond: () => okBody({ canProceed: true, sequenceFingerprint: "f".repeat(64), totalUsages: 1, missingCount: 0, unreviewedCount: 0, needsRecheckCount: 0, placeholderStillCount: 0, intentionalStillCount: 0, needsMissingStrategyChoice: false, blockers: [], warnings: [], summary: { readyVideoCount: 1, stillCount: 0, totalDurationSeconds: 8, aspectRatio: "16:9", fps: 24 } }) },
    ]);
    installDesktopStub({ apiRequest: apiSpy });

    render(<SequencePage initialRoughCutEnabled />);
    await waitFor(() => expect(screen.getByTestId("audio-clip-audio_sfx_1")).toBeInTheDocument());

    // 1. 短片段次要标签带 is-meta，关键缺文件标签不带 is-meta；删除按钮保留在 DOM、可聚焦并可直接点击删除
    const sfxClip = screen.getByTestId("audio-clip-audio_sfx_1");
    const missingBadge = screen.getByTestId("audio-clip-missing-audio_sfx_1");
    expect(missingBadge).not.toHaveClass("is-meta");
    const metaTags = sfxClip.querySelectorAll(".prod-audio-clip-tag.is-meta");
    expect(metaTags.length).toBeGreaterThanOrEqual(1);
    const clipDeleteBtn = screen.getByTestId("audio-clip-delete-audio_sfx_1");
    expect(clipDeleteBtn).toBeEnabled();
    clipDeleteBtn.focus();
    expect(document.activeElement).toBe(clipDeleteBtn);
    fireEvent.click(clipDeleteBtn);
    expect(screen.queryByTestId("audio-clip-audio_sfx_1")).not.toBeInTheDocument();

    // 2. 检查器三列时间控件统一使用堆叠标题结构，CSS 保持对齐与容器窄片段隐藏规则
    fireEvent.click(screen.getByTestId("audio-clip-audio_bgm_1"));
    const inspector = screen.getByTestId("audio-clip-inspector");
    expect(inspector.querySelectorAll(".prod-audio-timing-field")).toHaveLength(3);
    expect(inspector.querySelectorAll(".prod-audio-timing-head")).toHaveLength(3);
    expect(inspector.querySelectorAll(".prod-audio-timing-label")).toHaveLength(3);
    expect(inspector.querySelectorAll(".prod-audio-timing-tc")).toHaveLength(3);

    const css = readFileSync(path.resolve(import.meta.dirname, "..", "..", "src/ui/design/v5/views-delivery.css"), "utf8");
    expect(css).toContain("container-name: audio-clip;");
    expect(css).toContain("@container audio-clip");
    expect(css).toContain(".prod-audio-timing-grid");
    expect(css).toContain("align-items: end;");
  });

  it("NLE 视频主轨回归守卫：.prod-tl-lane--video 严格零 <input>/<select>/<button>，视频块与三轨音频标尺/游标对齐，全部参数收拢至右侧 clip-inspector", async () => {
    const apiSpy = routingApiRequest([
      { method: "GET", path: "/api/project/config", respond: () => okBody({ roughCutEnabled: true }) },
      { method: "GET", path: "/api/delivery/edl-checklist", respond: () => okBody({ roughCutEnabled: true, edlRelPath: "", edlFileExists: false, updatedAt: null, totalCount: 0, checkedCount: 0, items: [] }) },
      { method: "GET", path: "/api/sequence", respond: () => okBody(makeSequenceView()) },
      { method: "GET", path: "/api/sequence/audio/assets", respond: () => okBody({ assets: SAMPLE_AUDIO_ASSETS }) },
      { method: "GET", path: "/api/project/recheck", respond: () => okBody({ derivedAt: "2026-12-24T08:05:00.000Z", shots: [] }) },
      { method: "GET", path: /^\/api\/project\/references/, respond: () => okBody({ items: [] }) },
      { method: "POST", path: "/api/export/preflight", respond: () => okBody({ canProceed: true, sequenceFingerprint: "f".repeat(64), totalUsages: 1, missingCount: 0, unreviewedCount: 0, needsRecheckCount: 0, placeholderStillCount: 0, intentionalStillCount: 0, needsMissingStrategyChoice: false, blockers: [], warnings: [], summary: { readyVideoCount: 1, stillCount: 0, totalDurationSeconds: 8, aspectRatio: "16:9", fps: 24 } }) },
    ]);
    installDesktopStub({ apiRequest: apiSpy });

    render(<SequencePage initialRoughCutEnabled />);
    await waitFor(() => expect(screen.getByTestId("sequence-dropzone")).toBeInTheDocument());

    // 1. 强防回退断言：视频主轨严格 0 个 <input>、0 个 <select>、0 个 <button>
    const videoLane = document.querySelector(".prod-tl-lane--video") as HTMLElement;
    expect(videoLane).not.toBeNull();
    expect(videoLane.querySelectorAll("input")).toHaveLength(0);
    expect(videoLane.querySelectorAll("select")).toHaveLength(0);
    expect(videoLane.querySelectorAll("button")).toHaveLength(0);

    // 2. 视频轨与音频轨共享同一播放游标偏移与像素标尺宽度
    const videoCanvas = screen.getByTestId("video-lane-canvas");
    const dubCanvas = screen.getByTestId("audio-lane-canvas-dubbing");
    expect(videoCanvas.style.inlineSize).toBe(dubCanvas.style.inlineSize);
    expect(screen.getByTestId("video-playhead").style.insetInlineStart).toBe(
      screen.getByTestId("audio-playhead-dubbing").style.insetInlineStart,
    );
    expect(screen.getByTestId("ruler-playhead").style.insetInlineStart).toBe(
      screen.getByTestId("video-playhead").style.insetInlineStart,
    );

    // 3. 初始默认展示首段视频检查器；点选音频切到音频检查器，再点视频块切回视频检查器
    expect(screen.getByTestId("clip-inspector")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("audio-clip-audio_bgm_1"));
    expect(screen.getByTestId("audio-clip-inspector")).toBeInTheDocument();
    expect(screen.queryByTestId("clip-inspector")).not.toBeInTheDocument();

    const firstRow = screen.getAllByTestId("sequence-row")[0]!;
    fireEvent.click(firstRow);
    const clipInspector = screen.getByTestId("clip-inspector");
    expect(clipInspector).toBeInTheDocument();
    expect(clipInspector.querySelectorAll(".prod-audio-timing-field")).toHaveLength(2);

    // 4. 在右侧视频检查器切换「视频原声」与「画幅适配」会在视频块上展示视觉微标（非表单控件）
    fireEvent.click(screen.getByTestId("segment-audio-enabled"));
    expect(screen.getByTestId("segment-muted-indicator")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("segment-fit-mode"), { target: { value: "cover" } });
    expect(firstRow).toHaveTextContent("铺满");

    // 5. 视频检查器动作按钮全部 <= 4 汉字
    for (const btn of Array.from(clipInspector.querySelectorAll("button"))) {
      const han = (btn.textContent ?? "").match(/[\u4e00-\u9fff]/gu) ?? [];
      expect(han.length, `视频检查器按钮「${btn.textContent}」汉字不得超过 4 个`).toBeLessThanOrEqual(4);
    }

    // 再次确认视频主轨依然零表单控件
    expect(videoLane.querySelectorAll("input, select, button")).toHaveLength(0);
  });

  it("NLE 双语字幕轨回归守卫：.prod-tl-lane--subtitle 严格零 <input>/<select>/<button>，字幕块与标尺/游标对齐，点击进入右侧 subtitle-inspector 并支持三方互斥切换", async () => {
    const apiSpy = routingApiRequest([
      { method: "GET", path: "/api/project/config", respond: () => okBody({ roughCutEnabled: true }) },
      { method: "GET", path: "/api/delivery/edl-checklist", respond: () => okBody({ roughCutEnabled: true, edlRelPath: "", edlFileExists: false, updatedAt: null, totalCount: 0, checkedCount: 0, items: [] }) },
      {
        method: "GET",
        path: "/api/sequence",
        respond: () =>
          okBody(
            makeSequenceView({
              subtitles: [
                {
                  id: "sub-1",
                  primaryText: "第一句对白",
                  secondaryText: "First line",
                  speaker: "主角",
                  anchorUsageId: "usage-001",
                  offsetStart: 0.5,
                  offsetEnd: 3.0,
                  absStart: null,
                  absEnd: null,
                  resolvedAbsStart: 0.5,
                  resolvedAbsEnd: 3.0,
                },
                {
                  id: "sub-2",
                  primaryText: "第二句对白",
                  secondaryText: "Second line",
                  speaker: "配角",
                  anchorUsageId: "usage-001",
                  offsetStart: 4.0,
                  offsetEnd: 6.0,
                  absStart: null,
                  absEnd: null,
                  resolvedAbsStart: 4.0,
                  resolvedAbsEnd: 6.0,
                },
              ],
            }),
          ),
      },
      { method: "GET", path: "/api/sequence/audio/assets", respond: () => okBody({ assets: SAMPLE_AUDIO_ASSETS }) },
      { method: "GET", path: "/api/project/recheck", respond: () => okBody({ derivedAt: "2026-12-24T08:05:00.000Z", shots: [] }) },
      { method: "GET", path: /^\/api\/project\/references/, respond: () => okBody({ items: [] }) },
      { method: "POST", path: "/api/export/preflight", respond: () => okBody({ canProceed: true, sequenceFingerprint: "f".repeat(64), totalUsages: 1, missingCount: 0, unreviewedCount: 0, needsRecheckCount: 0, placeholderStillCount: 0, intentionalStillCount: 0, needsMissingStrategyChoice: false, blockers: [], warnings: [], summary: { readyVideoCount: 1, stillCount: 0, totalDurationSeconds: 8, aspectRatio: "16:9", fps: 24 } }) },
    ]);
    installDesktopStub({ apiRequest: apiSpy });

    render(<SequencePage initialRoughCutEnabled />);
    await waitFor(() => expect(screen.getByTestId("active-subtitles-list")).toBeInTheDocument());

    // 1. 强防回退断言：双语字幕轨严格 0 个 <input>、0 个 <select>、0 个 <button>
    const subLane = screen.getByTestId("subtitle-editor");
    expect(subLane).toHaveClass("prod-tl-lane--subtitle");
    expect(subLane.querySelectorAll("input")).toHaveLength(0);
    expect(subLane.querySelectorAll("select")).toHaveLength(0);
    expect(subLane.querySelectorAll("button")).toHaveLength(0);

    // 2. 字幕轨与标尺、视频 V1、三轨音频共享同一宽度与游标偏移，且字幕块按 44px/s 精确定位
    const subCanvas = screen.getByTestId("subtitle-lane-canvas");
    const videoCanvas = screen.getByTestId("video-lane-canvas");
    const dubCanvas = screen.getByTestId("audio-lane-canvas-dubbing");
    expect(subCanvas.style.inlineSize).toBe(videoCanvas.style.inlineSize);
    expect(subCanvas.style.inlineSize).toBe(dubCanvas.style.inlineSize);
    expect(screen.getByTestId("subtitle-playhead").style.insetInlineStart).toBe(
      screen.getByTestId("video-playhead").style.insetInlineStart,
    );
    expect(screen.getByTestId("subtitle-playhead").style.insetInlineStart).toBe(
      screen.getByTestId("ruler-playhead").style.insetInlineStart,
    );
    expect(screen.getByTestId("subtitle-playhead").style.insetInlineStart).toBe(
      screen.getByTestId("audio-playhead-dubbing").style.insetInlineStart,
    );

    const subBlock1 = screen.getByTestId("subtitle-row-sub-1");
    const subBlock2 = screen.getByTestId("subtitle-row-sub-2");
    expect(subBlock1.style.insetInlineStart).toBe("22px");
    expect(subBlock1.style.inlineSize).toBe("110px");
    expect(subBlock2.style.insetInlineStart).toBe("176px");
    expect(subBlock2.style.inlineSize).toBe("88px");

    // 3. 初始默认展示视频检查器；点击字幕块切到右侧字幕检查器、同步游标与选中高亮
    expect(screen.getByTestId("clip-inspector")).toBeInTheDocument();
    expect(screen.queryByTestId("subtitle-inspector")).not.toBeInTheDocument();

    fireEvent.click(subBlock1);
    const subInspector = screen.getByTestId("subtitle-inspector");
    expect(subInspector).toBeInTheDocument();
    expect(screen.queryByTestId("clip-inspector")).not.toBeInTheDocument();
    expect(screen.queryByTestId("audio-clip-inspector")).not.toBeInTheDocument();
    expect(subBlock1).toHaveClass("is-selected");
    expect(screen.getAllByTestId("sequence-row")[0]).not.toHaveClass("is-selected");
    expect(screen.getByTestId("subtitle-inspector-anchor")).toHaveTextContent("#1");
    expect(subInspector.querySelectorAll(".prod-audio-timing-field")).toHaveLength(2);
    expect(screen.getByTestId("subtitle-playhead").style.insetInlineStart).toBe("22px");
    expect(screen.getByTestId("video-playhead").style.insetInlineStart).toBe("22px");

    // 4. 在字幕检查器编辑主/副字幕、说话人与起止时间，实时反映到时间线块；切换第二条字幕时草稿重置
    fireEvent.change(screen.getByTestId("subtitle-primary-input"), { target: { value: "改后主字幕" } });
    fireEvent.change(screen.getByTestId("subtitle-secondary-input"), { target: { value: "Edited EN" } });
    fireEvent.change(screen.getByTestId("subtitle-speaker-input"), { target: { value: "旁白" } });
    expect(subBlock1).toHaveTextContent("改后主字幕");
    expect(subBlock1).toHaveTextContent("Edited EN");

    const endInput = screen.getByTestId("subtitle-end-input") as HTMLInputElement;
    fireEvent.focus(endInput);
    fireEvent.change(endInput, { target: { value: "3.5" } });
    fireEvent.blur(endInput);
    expect(endInput.value).toBe("3.5");
    expect(screen.getByTestId("subtitle-row-sub-1").style.inlineSize).toBe("132px");

    // 切到 sub-2 验证 startDraft / endDraft 随 sub.id 切换完整重置
    fireEvent.click(subBlock2);
    expect((screen.getByTestId("subtitle-primary-input") as HTMLInputElement).value).toBe("第二句对白");
    expect((screen.getByTestId("subtitle-start-input") as HTMLInputElement).value).toBe("4");
    expect((screen.getByTestId("subtitle-end-input") as HTMLInputElement).value).toBe("6");

    // 5. 三方互斥切换：字幕 -> 音频 -> 字幕 -> 返回视频
    fireEvent.click(screen.getByTestId("audio-clip-audio_bgm_1"));
    expect(screen.getByTestId("audio-clip-inspector")).toBeInTheDocument();
    expect(screen.queryByTestId("subtitle-inspector")).not.toBeInTheDocument();
    expect(screen.getByTestId("subtitle-row-sub-2")).not.toHaveClass("is-selected");

    fireEvent.click(screen.getByTestId("subtitle-row-sub-1"));
    expect(screen.getByTestId("subtitle-inspector")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("subtitle-inspector-back-video"));
    expect(screen.getByTestId("clip-inspector")).toBeInTheDocument();
    expect(screen.queryByTestId("subtitle-inspector")).not.toBeInTheDocument();

    // 6. 点击「加字幕」自动选中新字幕并打开右侧字幕检查器；删除后自动退回视频检查器
    fireEvent.click(screen.getByTestId("add-subtitle-btn"));
    expect(screen.getByTestId("subtitle-inspector")).toBeInTheDocument();
    expect((screen.getByTestId("subtitle-primary-input") as HTMLInputElement).value).toBe("新对白字幕");

    for (const btn of Array.from(screen.getByTestId("subtitle-inspector").querySelectorAll("button"))) {
      const han = (btn.textContent ?? "").match(/[\u4e00-\u9fff]/gu) ?? [];
      expect(han.length, `字幕检查器按钮「${btn.textContent}」汉字不得超过 4 个`).toBeLessThanOrEqual(4);
    }

    fireEvent.click(screen.getByTestId("subtitle-inspector-delete"));
    expect(screen.queryByTestId("subtitle-inspector")).not.toBeInTheDocument();
    expect(screen.getByTestId("clip-inspector")).toBeInTheDocument();

    // 再次确认字幕轨依然零表单控件
    expect(subLane.querySelectorAll("input, select, button")).toHaveLength(0);

    // 7. 轨道头长文案省略与防遮挡守卫（保留 --prod-tl-head-w: 136px 对齐宽度与完整标题提示）
    const subHeaderLabel = document.querySelector(".prod-sub-lane-title > span") as HTMLElement | null;
    const videoHeaderLabel = document.querySelector(".prod-video-lane-title > span") as HTMLElement | null;
    expect(subHeaderLabel).toHaveAttribute("title", "双语字幕");
    expect(videoHeaderLabel).toHaveAttribute("title", "视频主轨");

    const css = readFileSync(path.resolve(import.meta.dirname, "..", "..", "src/ui/design/v5/views-delivery.css"), "utf8");
    expect(css).toContain("--prod-tl-head-w: 136px;");
    expect(css).toMatch(/\.prod-sub-lane-title\s*\{[^}]*flex:\s*1 1 auto;[^}]*overflow:\s*hidden;/s);
    expect(css).toMatch(/\.prod-video-lane-title\s*\{[^}]*flex:\s*1 1 auto;[^}]*overflow:\s*hidden;/s);
    expect(css).toMatch(/\.prod-sub-lane-title\s*>\s*span\s*\{[^}]*min-inline-size:\s*0;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;/s);
    expect(css).toMatch(/\.prod-video-lane-title\s*>\s*span\s*\{[^}]*min-inline-size:\s*0;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;/s);
    expect(css).toMatch(/\.prod-sub-lane-tag,\s*\.prod-video-lane-tag\s*\{[^}]*flex-shrink:\s*0;/s);
  });

  it("静态纪律：全部新增与改动 UI 文件零 border-l-、零 .exec(、零 shell: true，且检查器按钮汉字 <= 4", async () => {
    const ownedUiFiles = [
      "src/ui/pages/delivery/audio-mixer.ts",
      "src/ui/pages/delivery/audio-tracks-panel.tsx",
      "src/ui/pages/delivery/audio-clip-inspector.tsx",
      "src/ui/pages/delivery/ab-video-player.tsx",
      "src/ui/pages/delivery/export-preflight-panel.tsx",
      "src/ui/pages/delivery/delivery-export-receipt.tsx",
      "src/ui/pages/sequence-page.tsx",
    ];
    for (const rel of ownedUiFiles) {
      const content = readFileSync(path.resolve(import.meta.dirname, "..", "..", rel), "utf8");
      expect(content, `${rel} 不得包含 border-l-`).not.toContain("border-l-");
      expect(content, `${rel} 不得包含 .exec(`).not.toContain(".exec(");
      expect(content, `${rel} 不得包含 shell: true`).not.toContain("shell: true");
    }
  });
});

describe("导出预检面板与导出回执多轨音频汇总展示", () => {
  it("ExportPreflightPanel 展示非阻断 audioSummary 与 audioWarnings，不阻断开始导出按钮", () => {
    const preflight: ExportPreflightReport = {
      canProceed: true,
      sequenceFingerprint: "a".repeat(64),
      totalUsages: 2,
      missingCount: 0,
      unreviewedCount: 0,
      needsRecheckCount: 0,
      placeholderStillCount: 0,
      intentionalStillCount: 0,
      needsMissingStrategyChoice: false,
      blockers: [],
      warnings: [{ id: "aw-missing-1", level: "warning", code: "preflight-audio-missing", message: "音轨「风铃声」文件缺失" }],
      audioWarnings: [{ id: "aw-missing-1", level: "warning", code: "preflight-audio-missing", message: "音轨「风铃声」文件缺失" }],
      missingAudioTrackIds: ["audio_sfx_1"],
      audioSummary: {
        total: 3,
        active: 2,
        muted: 0,
        missing: 1,
        unreadable: 0,
        byKind: { dubbing: 1, bgm: 1, sfx: 1 },
      },
      summary: { readyVideoCount: 2, stillCount: 0, totalDurationSeconds: 10, aspectRatio: "16:9", fps: 24, activeAudioClipCount: 2 },
    };

    render(
      <ExportPreflightPanel
        exportDisabled={false}
        onChangeSelection={vi.fn()}
        onRunPreflight={vi.fn()}
        onTriggerExport={vi.fn()}
        preflight={preflight}
        preflightLoading={false}
        selection={{ routes: ["cross-platform", "ffmpeg-mp4"], missingStrategy: "still-placeholder", burnSubtitles: true, ffmpegPath: "" }}
      />,
    );

    expect(screen.getByTestId("preflight-audio-summary")).toHaveTextContent("音轨 2/3");
    expect(screen.getByTestId("preflight-audio-summary")).toHaveTextContent("配音 1 · 配乐 1 · 音效 1");
    expect(screen.getByTestId("preflight-audio-summary")).toHaveTextContent("异常 1");
    expect(screen.getByTestId("preflight-audio-warnings")).toHaveTextContent("音轨「风铃声」文件缺失");
    // 同 id 警告去重，不重复展示在通用警告列表
    expect(screen.queryByTestId("preflight-warnings")).not.toBeInTheDocument();
    expect(screen.getByTestId("export-trigger")).not.toBeDisabled();
  });

  it("DeliveryExportReceipt 展示已导出多轨音频混音摘要、已混入 MP4 徽章、音轨警告与明细音频目录", () => {
    const receipt: ExportSummaryWithV2 = {
      exportedAt: "2026-12-24T09:00:00.000Z",
      sequenceFingerprint: "b".repeat(64),
      exportDir: "E:/夹具/夹具项目/导出/pack-01",
      exportRelPath: "导出/pack-01",
      manifestPath: "E:/夹具/夹具项目/导出/pack-01/00_素材包清单.md",
      instructionsPath: "E:/夹具/夹具项目/导出/pack-01/01_粗剪顺序说明.md",
      mp4Path: "E:/夹具/夹具项目/导出/pack-01/成片.mp4",
      segments: { total: 2, copied: 2, missing: 0, unreviewed: 0 },
      totalDurationSeconds: 12,
      jianying: { generated: false, degraded: false, reason: "未勾选" },
      audioTracks: {
        total: 4,
        active: 3,
        muted: 0,
        skipped: 1,
        byKind: { dubbing: 1, bgm: 1, sfx: 2 },
        mixedIntoMp4: true,
        stagedDirRelPath: "音频素材",
        warnings: [{ trackId: "audio_sfx_2", kind: "sfx", label: "缺失风声", reason: "文件不存在，已跳过" }],
      },
    };

    render(
      <DeliveryExportReceipt
        onHandleRecheck={vi.fn()}
        onLocateMissing={vi.fn()}
        onRetryExport={vi.fn()}
        onReviewUnreviewed={vi.fn()}
        onViewMaterials={vi.fn()}
        receipt={receipt}
        recheckCount={0}
        taskId="task-export-audio-1"
      />,
    );

    expect(screen.getByTestId("export-receipt-audio-summary")).toHaveTextContent("有效 3/4 条");
    expect(screen.getByTestId("export-receipt-audio-summary")).toHaveTextContent("配音 1 · 配乐 1 · 音效 2");
    expect(screen.getByTestId("export-receipt-audio-summary")).toHaveTextContent("跳过 1");
    expect(screen.getByTestId("export-receipt-audio-mixed")).toHaveTextContent("已混入 MP4");
    expect(screen.getByTestId("export-receipt-audio-warnings")).toHaveTextContent("缺失风声：文件不存在，已跳过");
    expect(screen.getByTestId("export-receipt-audio-dir")).toHaveTextContent("音频素材");
  });
});

describe("MultiTrackAudioMixer 实时混音引擎（Web Audio / 回退 / 淡入淡出 / 严格清理）", () => {
  it("纯算法：淡入淡出严格夹紧 <= clipDuration / 2，支持 0..2 增益、循环偏置与轨道 M/S 逻辑", () => {
    expect(clampFadeDuration(10, 4)).toBe(2);
    expect(clampFadeDuration(0.5, 4)).toBe(0.5);

    // clip 4s, volume 1.6, fadeIn 10s (clamped to 2s), fadeOut 10s (clamped to 2s)
    expect(computeEffectiveClipGain({ localTime: 1, clipDuration: 4, volume: 1.6, fadeInSeconds: 10, fadeOutSeconds: 10 })).toBeCloseTo(0.8, 4);
    expect(computeEffectiveClipGain({ localTime: 2, clipDuration: 4, volume: 1.6, fadeInSeconds: 10, fadeOutSeconds: 10 })).toBeCloseTo(1.6, 4);
    expect(computeEffectiveClipGain({ localTime: 3, clipDuration: 4, volume: 1.6, fadeInSeconds: 10, fadeOutSeconds: 10 })).toBeCloseTo(0.8, 4);

    // 循环偏移：源 5s，入点 1s -> 周期 4s，localTime=5.5 -> 1 + (5.5 % 4) = 2.5s
    expect(computeTrackMediaOffset({ localTime: 5.5, trimStartSeconds: 1, sourceDurationSeconds: 5, loop: true })).toBeCloseTo(2.5, 4);
    // 非循环超源时长返回 null
    expect(computeTrackMediaOffset({ localTime: 4.5, trimStartSeconds: 1, sourceDurationSeconds: 5, loop: false })).toBeNull();

    const lane = createDefaultAudioLaneState();
    expect(isAudioLaneAudible("bgm", lane)).toBe(true);
    lane.muted.bgm = true;
    expect(isAudioLaneAudible("bgm", lane)).toBe(false);
    lane.solo.dubbing = true;
    expect(isAudioLaneAudible("dubbing", lane)).toBe(true);
    expect(isAudioLaneAudible("sfx", lane)).toBe(false);
  });

  it("Web Audio AudioContext + GainNode 支持 0..2 增益、同步静音/切段，并在 dispose 时彻底释放全部节点与定时器", () => {
    const createdAudios: Array<{
      src: string;
      currentTime: number;
      volume: number;
      muted: boolean;
      loop: boolean;
      paused: boolean;
      play: ReturnType<typeof vi.fn>;
      pause: ReturnType<typeof vi.fn>;
      load: ReturnType<typeof vi.fn>;
      removeAttribute: ReturnType<typeof vi.fn>;
      addEventListener: ReturnType<typeof vi.fn>;
      removeEventListener: ReturnType<typeof vi.fn>;
    }> = [];
    const gainNodes: Array<{
      gain: { value: number; setTargetAtTime: ReturnType<typeof vi.fn> };
      connect: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
    }> = [];
    const sourceNodes: Array<{ connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }> = [];
    const closeSpy = vi.fn(async () => undefined);
    const resumeSpy = vi.fn(async () => undefined);

    const fakeCtx = {
      currentTime: 0,
      state: "suspended",
      destination: {},
      resume: resumeSpy,
      close: closeSpy,
      createMediaElementSource: vi.fn(() => {
        const node = { connect: vi.fn(), disconnect: vi.fn() };
        sourceNodes.push(node);
        return node;
      }),
      createGain: vi.fn(() => {
        const g = {
          gain: {
            value: 1,
            setTargetAtTime: vi.fn(function (this: { value: number }, target: number) {
              this.value = target;
            }),
          },
          connect: vi.fn(),
          disconnect: vi.fn(),
        };
        gainNodes.push(g);
        return g;
      }),
    } as unknown as AudioContext;

    const mixer = new MultiTrackAudioMixer({
      createAudioContext: () => fakeCtx,
      createAudioElement: (src) => {
        const audio = {
          src,
          currentTime: 0,
          volume: 1,
          muted: false,
          loop: false,
          paused: true,
          play: vi.fn(async function (this: { paused: boolean }) {
            this.paused = false;
          }),
          pause: vi.fn(function (this: { paused: boolean }) {
            this.paused = true;
          }),
          load: vi.fn(),
          removeAttribute: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        };
        createdAudios.push(audio);
        return audio as unknown as HTMLAudioElement;
      },
    });

    const tracks: AudioMixerTrackInput[] = [
      {
        id: "t-dub",
        kind: "dubbing",
        sourcePath: "assets/library/audio/dubbing_hero_01.wav",
        startSeconds: 1,
        endSeconds: 5,
        trimStartSeconds: 0.5,
        sourceDurationSeconds: 6,
        volume: 1.75,
        muted: false,
        fadeInSeconds: 0,
        fadeOutSeconds: 0,
        loop: false,
        available: true,
      },
    ];

    mixer.sync({
      projectRoot: SUMMARY_FIXTURE.projectRoot,
      tracks,
      laneState: createDefaultAudioLaneState(),
      currentTime: 2.0,
      totalDurationSeconds: 8,
      isPlaying: true,
      globalMuted: false,
    });

    expect(mixer.getChannelCount()).toBe(1);
    expect(mixer.getActiveChannelIds()).toEqual(["t-dub"]);
    expect(resumeSpy).toHaveBeenCalled();
    expect(createdAudios[0]!.src).toContain("avw-media://project/assets/library/audio/dubbing_hero_01.wav");
    expect(createdAudios[0]!.currentTime).toBeCloseTo(1.5, 3); // trimStart 0.5 + (2.0 - 1.0)
    expect(createdAudios[0]!.play).toHaveBeenCalledOnce();
    expect(gainNodes[0]!.gain.setTargetAtTime).toHaveBeenCalledWith(1.75, 0, 0.012);

    // 全局静音 -> 立即暂停且增益归零
    mixer.sync({
      projectRoot: SUMMARY_FIXTURE.projectRoot,
      tracks,
      laneState: createDefaultAudioLaneState(),
      currentTime: 2.2,
      totalDurationSeconds: 8,
      isPlaying: true,
      globalMuted: true,
    });
    expect(createdAudios[0]!.pause).toHaveBeenCalled();
    expect(mixer.getActiveChannelIds()).toEqual([]);

    // dispose 严格释放
    mixer.dispose();
    expect(mixer.isDisposed()).toBe(true);
    expect(mixer.getChannelCount()).toBe(0);
    expect(sourceNodes[0]!.disconnect).toHaveBeenCalled();
    expect(gainNodes[0]!.disconnect).toHaveBeenCalled();
    expect(createdAudios[0]!.removeAttribute).toHaveBeenCalledWith("src");
    expect(closeSpy).toHaveBeenCalledOnce();
  });

  it("AudioContext 不可用时优雅回退 HTMLAudioElement，并随 AbVideoPlayer 卸载零泄漏", () => {
    const createdAudios: Array<{
      volume: number;
      muted: boolean;
      paused: boolean;
      play: ReturnType<typeof vi.fn>;
      pause: ReturnType<typeof vi.fn>;
      removeAttribute: ReturnType<typeof vi.fn>;
      load: ReturnType<typeof vi.fn>;
      addEventListener: ReturnType<typeof vi.fn>;
      removeEventListener: ReturnType<typeof vi.fn>;
    }> = [];

    const mixer = new MultiTrackAudioMixer({
      createAudioContext: () => null,
      createAudioElement: () => {
        const el = {
          src: "",
          currentTime: 0,
          volume: 1,
          muted: false,
          loop: false,
          paused: true,
          play: vi.fn(async function (this: { paused: boolean }) { this.paused = false; }),
          pause: vi.fn(function (this: { paused: boolean }) { this.paused = true; }),
          load: vi.fn(),
          removeAttribute: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        };
        createdAudios.push(el);
        return el as unknown as HTMLAudioElement;
      },
    });

    mixer.sync({
      projectRoot: SUMMARY_FIXTURE.projectRoot,
      tracks: [
        {
          id: "t-bgm",
          kind: "bgm",
          sourcePath: "assets/library/audio/bgm_dawn_02.mp3",
          startSeconds: 0,
          endSeconds: 8,
          trimStartSeconds: 0,
          sourceDurationSeconds: 10,
          volume: 1.5, // fallback clamps HTMLAudioElement.volume to 1
          muted: false,
          fadeInSeconds: 0,
          fadeOutSeconds: 0,
          loop: true,
          available: true,
        },
      ],
      laneState: createDefaultAudioLaneState(),
      currentTime: 1,
      totalDurationSeconds: 8,
      isPlaying: true,
      globalMuted: false,
    });

    expect(mixer.isUsingWebAudio()).toBe(false);
    expect(createdAudios[0]!.volume).toBe(1);
    expect(createdAudios[0]!.muted).toBe(false);
    mixer.dispose();
    expect(createdAudios[0]!.pause).toHaveBeenCalled();

    // 验证 AbVideoPlayer 挂载/播放/卸载无报错且正常驱动音频混音
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => undefined);
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
    try {
      const seq = makeSequenceView();
      const { unmount } = render(
        <AbVideoPlayer
          audioLaneState={createDefaultAudioLaneState()}
          audioTracks={[
            {
              id: "t-bgm",
              kind: "bgm",
              sourcePath: "assets/library/audio/bgm_dawn_02.mp3",
              startSeconds: 0,
              endSeconds: 8,
              trimStartSeconds: 0,
              sourceDurationSeconds: 10,
              volume: 0.5,
              muted: false,
              fadeInSeconds: 0.2,
              fadeOutSeconds: 0.2,
              loop: true,
              available: true,
            },
          ]}
          projectRoot={SUMMARY_FIXTURE.projectRoot}
          segments={seq.usages}
          subtitles={[]}
        />,
      );
      fireEvent.click(screen.getByTestId("player-play-toggle"));
      act(() => {
        unmount();
      });
      expect(pauseSpy).toHaveBeenCalled();
    } finally {
      playSpy.mockRestore();
      pauseSpy.mockRestore();
    }
  });
});
