// @vitest-environment jsdom
// Wave D1c (S2-12b) P1 regression suite:
// - U-088: Step 6 export preflight parity (missingStrategy / burnSubtitles), error fail-closed gate, startTreeExport preflight
// - U-089: Step 6 non-blocking autosave (canEdit stays interactive during PUT, serialized follow-up save with updated fingerprint)
// - U-090: Step 6 video trim/split source-duration bounds & SubtitleClipInspector fallback/coupled clamp
// - U-091: Step 6 AbVideoPlayer NDF fractional-FPS timecode, play() rejection vs AbortError, rVFC seeking guard, loop wrap, zero-unmount fullscreen
// Strictly local offline tests; zero network calls; zero paid calls.
import "@testing-library/jest-dom/vitest";

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runExportPreflight } from "../../src/service/export/preflight.js";
import { sequencePutInputSchema, writeSequenceTable } from "../../src/service/project/sequence-store.js";
import { clearHotExitStash } from "../../src/ui/lib/hot-exit-stash.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { AbVideoPlayer, formatTimecode } from "../../src/ui/pages/delivery/ab-video-player.js";
import { ExportPreflightPanel } from "../../src/ui/pages/delivery/export-preflight-panel.js";
import { SequencePage, SubtitleClipInspector } from "../../src/ui/pages/sequence-page.js";
import { createE8Fixture, type E8Fixture } from "../helpers/e8-fixture.js";
import { SUMMARY_FIXTURE, errorBody, installDesktopStub, okBody, resetUiState, routingApiRequest } from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

const fixtures: E8Fixture[] = [];

function makeUsage(id = "usage-001", shotId = "shot-001", overrides: Record<string, unknown> = {}) {
  return {
    order: 1,
    usageId: id,
    shotId,
    shotKey: `场-001/镜头组-001/${shotId.replace("shot-", "镜头-")}`,
    sceneId: "scene-001",
    groupId: "group-001",
    shotExists: true,
    storyboardIds: [],
    storyboardNames: [],
    clipType: "video",
    draftRelativePath: null,
    trimStartSeconds: 0,
    trimEndSeconds: 5,
    availableDurationSnapshot: 5,
    audioEnabled: true,
    audioVolume: 1,
    fitModeOverride: null,
    note: null,
    stillImage: { status: "missing", fileName: null, absolutePath: null, selectionStatus: "missing" },
    selection: {
      status: "accepted",
      identity: { category: "video", objectId: "镜头-001", purpose: "视频" },
      fileName: `${shotId}_v001_c01.mp4`,
      version: 1,
      candidate: 1,
      reviewStatus: "accepted",
      fileExists: true,
      durationSeconds: 5,
      absolutePath: `E:/夹具/夹具项目/outputs/video/${shotId}/${shotId}_v001_c01.mp4`,
      effectiveSeconds: 5,
    },
    recalculation: null,
    recalculationBlocked: false,
    ...overrides,
  };
}

function makeSeqView(
  overrides: Partial<{
    aspectRatio: string;
    fps: number;
    usages: unknown[];
    subtitles: unknown[];
    sequenceFingerprint: string | null;
  }> = {},
) {
  const usages = overrides.usages ?? [];
  return {
    fileExists: usages.length > 0,
    version: 1,
    schemaVersion: 2,
    fps: overrides.fps ?? 24,
    aspectRatio: overrides.aspectRatio ?? "16:9",
    sequenceFingerprint:
      overrides.sequenceFingerprint !== undefined
        ? overrides.sequenceFingerprint
        : usages.length > 0
          ? "a".repeat(64)
          : null,
    updatedAt: usages.length > 0 ? "2026-12-25T10:00:00.000Z" : null,
    segments: usages,
    usages,
    subtitles: overrides.subtitles ?? [],
    obsoleteSubtitles: [],
    audioTracksExtension: { tracks: [] },
    recalculationAlerts: [],
  };
}

function makePreflightReport(overrides: Record<string, unknown> = {}) {
  return {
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
    audioWarnings: [],
    missingAudioTrackIds: [],
    audioSummary: { total: 0, active: 0, muted: 0, missing: 0, unreadable: 0, byKind: { dubbing: 0, bgm: 0, sfx: 0 } },
    summary: { readyVideoCount: 1, stillCount: 0, totalDurationSeconds: 5, aspectRatio: "16:9", fps: 24 },
    ...overrides,
  };
}

beforeEach(() => {
  resetUiState();
  setOpenSummary(SUMMARY_FIXTURE);
  clearHotExitStash(`sequence:${SUMMARY_FIXTURE.projectRoot}`);
  installZeroExternalProbe();
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  clearHotExitStash(`sequence:${SUMMARY_FIXTURE.projectRoot}`);
  try {
    expectNoExternalCalls();
  } finally {
    restoreZeroExternalProbe();
  }
});

afterAll(() => {
  for (const fixture of fixtures.reverse()) {
    fixture.cleanup();
  }
});

describe("U-088 · Step 6 导出预检策略同步、失败闭环禁导与按树一键导出前置预检", () => {
  it("runExportPreflight 在全缺片 + skip-missing + ffmpeg-mp4 时给出 export-no-playable-clips 阻断，并检查 burnSubtitles 空字幕提醒", async () => {
    const fixture = await createE8Fixture("p1-u088-preflight");
    fixtures.push(fixture);
    const saved = await writeSequenceTable(
      fixture.projectRoot,
      sequencePutInputSchema.parse({
        usages: [{ usageId: "u-miss-1", shotId: "shot-001", storyboardIds: [], clipType: "video" }],
        subtitles: [],
      }),
    );
    expect(saved.ok).toBe(true);

    const skipBlocked = await runExportPreflight(fixture.projectRoot, {
      routes: ["ffmpeg-mp4"],
      skipFfmpegBinaryCheck: true,
      missingStrategy: "skip-missing",
      burnSubtitles: true,
    });
    expect(skipBlocked.canProceed).toBe(false);
    expect(skipBlocked.blockers.some((b) => b.code === "export-no-playable-clips")).toBe(true);
    expect(skipBlocked.warnings.some((w) => w.code === "preflight-burn-subtitles-empty")).toBe(true);

    const placeholderAllowed = await runExportPreflight(fixture.projectRoot, {
      routes: ["ffmpeg-mp4"],
      skipFfmpegBinaryCheck: true,
      missingStrategy: "still-placeholder",
      burnSubtitles: false,
    });
    expect(placeholderAllowed.canProceed).toBe(true);
    expect(placeholderAllowed.blockers).toHaveLength(0);
    expect(placeholderAllowed.warnings.some((w) => w.code === "preflight-burn-subtitles-empty")).toBe(false);
  });

  it("ExportPreflightPanel 在 preflightLoading 或 preflightError 非空时禁用开始导出按钮", () => {
    const onTrigger = vi.fn();
    const { rerender } = render(
      <ExportPreflightPanel
        exportDisabled={false}
        onChangeSelection={() => undefined}
        onRunPreflight={() => undefined}
        onTriggerExport={onTrigger}
        preflight={null}
        preflightError="预检接口超时"
        preflightLoading={false}
        selection={{ routes: ["cross-platform", "ffmpeg-mp4"], missingStrategy: "still-placeholder", burnSubtitles: true, ffmpegPath: "" }}
      />,
    );
    expect(screen.getByTestId("export-trigger")).toBeDisabled();
    fireEvent.click(screen.getByTestId("export-trigger"));
    expect(onTrigger).not.toHaveBeenCalled();

    rerender(
      <ExportPreflightPanel
        exportDisabled={false}
        onChangeSelection={() => undefined}
        onRunPreflight={() => undefined}
        onTriggerExport={onTrigger}
        preflight={null}
        preflightError={null}
        preflightLoading={true}
        selection={{ routes: ["cross-platform", "ffmpeg-mp4"], missingStrategy: "still-placeholder", burnSubtitles: true, ffmpegPath: "" }}
      />,
    );
    expect(screen.getByTestId("export-trigger")).toBeDisabled();
  });

  it("SequencePage 切换 missingStrategy 与 burnSubtitles 时透传到 /api/export/preflight，且预检失败禁用导出", async () => {
    const preflightBodies: Array<{ missingStrategy?: string; burnSubtitles?: boolean }> = [];
    let shouldFailPreflight = false;
    const exportCalls: unknown[] = [];

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
        { method: "GET", path: "/api/project/config", respond: () => okBody({ roughCutEnabled: true, aspectRatio: "16:9", fps: 24 }) },
        { method: "GET", path: "/api/delivery/edl-checklist", respond: () => okBody({ roughCutEnabled: true, edlRelPath: "x.md", edlFileExists: false, updatedAt: null, totalCount: 0, checkedCount: 0, items: [] }) },
        { method: "GET", path: "/api/sequence", respond: () => okBody(makeSeqView({ usages: [makeUsage("u1", "shot-001", { clipType: "missing_placeholder" })] })) },
        { method: "GET", path: "/api/project/recheck", respond: () => okBody({ derivedAt: "2026-12-25T00:00:00.000Z", shots: [] }) },
        { method: "GET", path: /^\/api\/project\/references/, respond: () => okBody({ items: [] }) },
        {
          method: "POST",
          path: "/api/export/preflight",
          respond: (_m, _p, body) => {
            const parsed = (body ?? {}) as { missingStrategy?: string; burnSubtitles?: boolean };
            preflightBodies.push(parsed);
            if (shouldFailPreflight) {
              return errorBody("preflight-failed", "预检失败测试");
            }
            return okBody(
              makePreflightReport({
                missingCount: 1,
                needsMissingStrategyChoice: true,
                canProceed: parsed.missingStrategy !== "skip-missing",
                blockers:
                  parsed.missingStrategy === "skip-missing"
                    ? [{ id: "no-playable-clips", level: "blocker", code: "export-no-playable-clips", message: "所有片段均缺失视频且策略为跳过缺片，没有可导出的片段。" }]
                    : [],
              }),
            );
          },
        },
        {
          method: "POST",
          path: "/api/export",
          respond: (_m, _p, body) => {
            exportCalls.push(body);
            return okBody({ id: "exp-1", type: "export", state: "running", flags: [], stages: [], createdAt: "now", updatedAt: "now" });
          },
        },
      ]),
    });

    render(<SequencePage initialRoughCutEnabled />);
    await waitFor(() => expect(preflightBodies.length).toBeGreaterThanOrEqual(1));
    expect(preflightBodies[0]).toMatchObject({ missingStrategy: "still-placeholder", burnSubtitles: true });

    // 切换缺片策略为 skip-missing -> 重新发起预检并阻断导出
    fireEvent.click(screen.getByTestId("strategy-skip-missing"));
    await waitFor(() =>
      expect(preflightBodies.some((b) => b.missingStrategy === "skip-missing")).toBe(true),
    );
    await waitFor(() => expect(screen.getByTestId("export-trigger")).toBeDisabled());

    // 切回 still-placeholder 并取消勾选烧录字幕 -> 透传 burnSubtitles: false
    fireEvent.click(screen.getByTestId("strategy-still-placeholder"));
    fireEvent.click(screen.getByTestId("ffmpeg-burn-subtitles"));
    await waitFor(() =>
      expect(preflightBodies.some((b) => b.missingStrategy === "still-placeholder" && b.burnSubtitles === false)).toBe(true),
    );

    // 预检请求异常 -> export-trigger 禁用且不触发 POST /api/export
    shouldFailPreflight = true;
    fireEvent.click(screen.getByTestId("export-preflight-btn"));
    await waitFor(() => expect(screen.getByTestId("preflight-error")).toHaveTextContent("预检失败测试"));
    expect(screen.getByTestId("export-trigger")).toBeDisabled();
    fireEvent.click(screen.getByTestId("export-trigger"));
    expect(exportCalls).toHaveLength(0);
  });

  it("startTreeExport 在写入顺序表后先跑导出预检，预检阻断时绝不触发 POST /api/export", async () => {
    const preflightBodies: unknown[] = [];
    const exportCalls: unknown[] = [];

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
        { method: "GET", path: "/api/project/config", respond: () => okBody({ roughCutEnabled: false, aspectRatio: "16:9", fps: 24 }) },
        { method: "GET", path: "/api/delivery/edl-checklist", respond: () => okBody({ roughCutEnabled: false, edlRelPath: "x.md", edlFileExists: false, updatedAt: null, totalCount: 0, checkedCount: 0, items: [] }) },
        { method: "GET", path: "/api/sequence", respond: () => okBody(makeSeqView({ usages: [] })) },
        { method: "GET", path: "/api/project/recheck", respond: () => okBody({ derivedAt: "2026-12-25T00:00:00.000Z", shots: [] }) },
        { method: "GET", path: /^\/api\/project\/references/, respond: () => okBody({ items: [] }) },
        { method: "PUT", path: "/api/sequence", respond: () => okBody(makeSeqView({ usages: [makeUsage("u1", "shot-001", { clipType: "missing_placeholder" })] })) },
        {
          method: "POST",
          path: "/api/export/preflight",
          respond: (_m, _p, body) => {
            preflightBodies.push(body);
            return okBody(
              makePreflightReport({
                canProceed: false,
                missingCount: 1,
                needsMissingStrategyChoice: true,
                blockers: [{ id: "no-playable-clips", level: "blocker", code: "export-no-playable-clips", message: "所有片段均缺失视频且策略为跳过缺片，没有可导出的片段。" }],
              }),
            );
          },
        },
        {
          method: "POST",
          path: "/api/export",
          respond: (_m, _p, body) => {
            exportCalls.push(body);
            return okBody({ id: "exp-tree", type: "export", state: "running", flags: [], stages: [], createdAt: "now", updatedAt: "now" });
          },
        },
      ]),
    });

    render(<SequencePage />);
    const quickBtn = await screen.findByTestId("sequence-populate-export");
    fireEvent.click(quickBtn);

    await waitFor(() => expect(preflightBodies.length).toBeGreaterThanOrEqual(1));
    await waitFor(() =>
      expect(screen.getByTestId("export-conflict-error")).toHaveTextContent("所有片段均缺失视频且策略为跳过缺片"),
    );
    expect(exportCalls).toHaveLength(0);
  });
});

describe("U-089 · Step 6 自动保存在途不锁 canEdit，并发编辑保留并串联续存最新指纹", () => {
  it("PUT #1 在途期间保持剪辑输入与撤销可用、导出禁用；在途新改动不被回包覆盖且自动携带新指纹续发 PUT #2", async () => {
    vi.useFakeTimers();
    const putCalls: Array<{ expectedSequenceFingerprint?: string | null; usages: Array<{ trimEndSeconds?: number }> }> = [];
    const resolvers: Array<(res: ReturnType<typeof okBody>) => void> = [];

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
        { method: "GET", path: "/api/project/config", respond: () => okBody({ roughCutEnabled: true, aspectRatio: "16:9", fps: 24 }) },
        { method: "GET", path: "/api/delivery/edl-checklist", respond: () => okBody({ roughCutEnabled: true, edlRelPath: "x.md", edlFileExists: false, updatedAt: null, totalCount: 0, checkedCount: 0, items: [] }) },
        { method: "GET", path: "/api/sequence", respond: () => okBody(makeSeqView({ usages: [makeUsage("u1", "shot-001")], sequenceFingerprint: "a".repeat(64) })) },
        { method: "GET", path: "/api/project/recheck", respond: () => okBody({ derivedAt: "2026-12-25T00:00:00.000Z", shots: [] }) },
        { method: "GET", path: /^\/api\/project\/references/, respond: () => okBody({ items: [] }) },
        { method: "POST", path: "/api/export/preflight", respond: () => okBody(makePreflightReport()) },
        {
          method: "PUT",
          path: "/api/sequence",
          respond: (_m, _p, body) => {
            putCalls.push(body as { expectedSequenceFingerprint?: string | null; usages: Array<{ trimEndSeconds?: number }> });
            return new Promise((resolve) => {
              resolvers.push(resolve);
            });
          },
        },
      ]),
    });

    render(<SequencePage initialRoughCutEnabled />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const trimEndInput = screen.getByTestId("segment-trim-end") as HTMLInputElement;
    // 编辑 1：把出点改为 4 -> 触发防抖自动保存 PUT #1
    fireEvent.change(trimEndInput, { target: { value: "4" } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(putCalls).toHaveLength(1);
    expect(putCalls[0]!.expectedSequenceFingerprint).toBe("a".repeat(64));
    expect(putCalls[0]!.usages[0]!.trimEndSeconds).toBe(4);

    // PUT #1 在途期间：编辑控件与撤销保持可交互，导出按钮与手动保存按钮保持禁用
    expect(trimEndInput).not.toBeDisabled();
    expect(screen.getByTestId("segment-trim-start")).not.toBeDisabled();
    expect(screen.getByTestId("segment-note")).not.toBeDisabled();
    expect(screen.getByTestId("sequence-undo")).not.toBeDisabled();
    expect(screen.getByTestId("sequence-save")).toBeDisabled();
    expect(screen.getByTestId("export-trigger")).toBeDisabled();

    // 在途并发编辑 2：继续把出点改为 3
    fireEvent.change(trimEndInput, { target: { value: "3" } });
    expect(trimEndInput.value).toBe("3");

    // 回包 PUT #1（服务端仅含出点 4 与新指纹 b...）：绝不回滚本地编辑 2，且自动排队续发 PUT #2
    await act(async () => {
      resolvers[0]!(
        okBody(
          makeSeqView({
            usages: [makeUsage("u1", "shot-001", { trimEndSeconds: 4 })],
            sequenceFingerprint: "b".repeat(64),
          }),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect((screen.getByTestId("segment-trim-end") as HTMLInputElement).value).toBe("3");
    expect(putCalls).toHaveLength(2);
    expect(putCalls[1]!.expectedSequenceFingerprint).toBe("b".repeat(64));
    expect(putCalls[1]!.usages[0]!.trimEndSeconds).toBe(3);
    expect(screen.getByTestId("export-trigger")).toBeDisabled();

    // 回包 PUT #2 后保存态回到 idle
    await act(async () => {
      resolvers[1]!(
        okBody(
          makeSeqView({
            usages: [makeUsage("u1", "shot-001", { trimEndSeconds: 3 })],
            sequenceFingerprint: "c".repeat(64),
          }),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId("sequence-save-status")).toHaveTextContent("已保存");
  });
});

describe("U-090 · Step 6 视频源时长越界校验、静图字幕上限与宿主缩短联动夹紧", () => {
  it("视频片段入出点超出源时长或剩余不足 0.2s 时标红禁用拆分/保存，且静图字幕上限按 3s 而非 30s 夹紧", async () => {
    const stillSeg = makeUsage("u-still", "shot-002", {
      order: 2,
      clipType: "intentional_still",
      trimStartSeconds: 0,
      trimEndSeconds: null,
      availableDurationSnapshot: null,
      stillImage: { status: "available", fileName: "still.png", absolutePath: "E:/夹具/still.png", selectionStatus: "accepted" },
      selection: {
        status: "missing",
        identity: null,
        fileName: null,
        version: null,
        candidate: null,
        reviewStatus: null,
        fileExists: false,
        durationSeconds: null,
        absolutePath: null,
        effectiveSeconds: null,
      },
    });
    const videoSeg = makeUsage("u-vid", "shot-001", {
      order: 1,
      trimStartSeconds: 0,
      trimEndSeconds: 5,
      availableDurationSnapshot: 5,
    });

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
        { method: "GET", path: "/api/project/config", respond: () => okBody({ roughCutEnabled: true, aspectRatio: "16:9", fps: 24 }) },
        { method: "GET", path: "/api/delivery/edl-checklist", respond: () => okBody({ roughCutEnabled: true, edlRelPath: "x.md", edlFileExists: false, updatedAt: null, totalCount: 0, checkedCount: 0, items: [] }) },
        {
          method: "GET",
          path: "/api/sequence",
          respond: () =>
            okBody(
              makeSeqView({
                usages: [videoSeg, stillSeg],
                subtitles: [
                  {
                    id: "sub-still",
                    primaryText: "静图字幕",
                    secondaryText: "",
                    speaker: "旁白",
                    anchorUsageId: "u-still",
                    offsetStart: 0,
                    offsetEnd: 2,
                    absStart: null,
                    absEnd: null,
                    resolvedAbsStart: 5,
                    resolvedAbsEnd: 7,
                  },
                ],
              }),
            ),
        },
        { method: "GET", path: "/api/project/recheck", respond: () => okBody({ derivedAt: "2026-12-25T00:00:00.000Z", shots: [] }) },
        { method: "GET", path: /^\/api\/project\/references/, respond: () => okBody({ items: [] }) },
        { method: "POST", path: "/api/export/preflight", respond: () => okBody(makePreflightReport()) },
      ]),
    });

    render(<SequencePage initialRoughCutEnabled />);
    await screen.findByTestId("sequence-editor");

    // 1. 视频源时长 5s：trim inputs 带 max="5"
    const trimStart = screen.getByTestId("segment-trim-start") as HTMLInputElement;
    const trimEnd = screen.getByTestId("segment-trim-end") as HTMLInputElement;
    expect(trimStart).toHaveAttribute("max", "5");
    expect(trimEnd).toHaveAttribute("max", "5");

    // 2. 输入越界区间 20..30 -> 标红、禁用拆分与保存，点击拆分不增加片段
    fireEvent.change(trimStart, { target: { value: "20" } });
    fireEvent.change(trimEnd, { target: { value: "30" } });
    expect(screen.getByTestId("sequence-invalid-trim")).toBeInTheDocument();
    expect(screen.getByTestId("segment-trim-error")).toBeInTheDocument();
    expect(screen.getByTestId("segment-split")).toBeDisabled();
    expect(screen.getByTestId("sequence-save")).toBeDisabled();
    fireEvent.click(screen.getByTestId("segment-split"));
    expect(screen.getAllByTestId("sequence-row")).toHaveLength(2);

    // 3. 入点 4.85 且出点留空（剩余 0.15s < 0.2s）-> 同样判定无效并禁用拆分
    fireEvent.change(trimStart, { target: { value: "4.85" } });
    fireEvent.change(trimEnd, { target: { value: "" } });
    expect(screen.getByTestId("sequence-invalid-trim")).toBeInTheDocument();
    expect(screen.getByTestId("segment-split")).toBeDisabled();

    // 恢复合法值后检查静图字幕上限（effectiveSeconds 为 null，真实窗口为 3s 而非 30s）
    fireEvent.change(trimStart, { target: { value: "0" } });
    fireEvent.change(trimEnd, { target: { value: "5" } });
    fireEvent.click(screen.getByTestId("subtitle-row-sub-still"));
    const subEnd = screen.getByTestId("subtitle-end-input") as HTMLInputElement;
    fireEvent.focus(subEnd);
    fireEvent.change(subEnd, { target: { value: "25" } });
    fireEvent.blur(subEnd);
    expect(Number(subEnd.value)).toBeLessThanOrEqual(3);
  });

  it("SubtitleClipInspector 当宿主被缩短到小于 offsetStart + 0.2s 时联动把起止点一起夹紧在 [0, maxClipSeconds]", () => {
    const patches: Array<Record<string, unknown>> = [];
    render(
      <SubtitleClipInspector
        anchorBadgeText="#1 镜头-001"
        fps={24}
        maxClipSeconds={2}
        onCloseSelection={() => undefined}
        onPatch={(patch) => patches.push(patch as Record<string, unknown>)}
        onRemove={() => undefined}
        sub={{
          id: "sub-overflow",
          primaryText: "超长字幕",
          secondaryText: "",
          speaker: "",
          anchorUsageId: "u1",
          offsetStart: 4,
          offsetEnd: 5,
          absStart: null,
          absEnd: null,
          resolvedAbsStart: 0,
          resolvedAbsEnd: 2,
        }}
      />,
    );

    const endInput = screen.getByTestId("subtitle-end-input") as HTMLInputElement;
    fireEvent.focus(endInput);
    fireEvent.change(endInput, { target: { value: "3" } });
    fireEvent.blur(endInput);

    expect(patches.length).toBeGreaterThanOrEqual(1);
    const last = patches[patches.length - 1]!;
    expect(Number(last.offsetEnd)).toBeLessThanOrEqual(2);
    expect(Number(last.offsetStart)).toBeGreaterThanOrEqual(0);
    expect(Number(last.offsetEnd) - Number(last.offsetStart)).toBeGreaterThanOrEqual(0.19);
  });
});

describe("U-091 · AbVideoPlayer NDF 时间码、play() 失败回正、rVFC 寻道防回弹、循环归零与零卸载全屏", () => {
  it("formatTimecode 对 29.97 / 23.976 / 59.94 非整数帧率输出严格整数两位帧号 MM:SS:FF", () => {
    expect(formatTimecode(1.5, 29.97)).toBe("00:01:15");
    expect(formatTimecode(10.04, 23.976)).toBe("00:10:01");
    expect(formatTimecode(1.0, 59.94)).toBe("00:01:00");
    expect(formatTimecode(2.5, 24)).toBe("00:02:12");
    expect(formatTimecode(1.5, 29.97)).not.toContain(".");
  });

  it("video.play() 抛出 NotAllowedError 时自动回正暂停态；AbortError 不误停播放", async () => {
    const seg = makeUsage("u1", "shot-001");
    let nextReject: Error = new DOMException("blocked", "NotAllowedError");
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.reject(nextReject));
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
    try {
      render(<AbVideoPlayer aspectRatio="16:9" fps={24} projectRoot={SUMMARY_FIXTURE.projectRoot} segments={[seg as never]} subtitles={[]} />);
      const playBtn = screen.getByTestId("player-play-toggle");

      fireEvent.click(playBtn);
      await waitFor(() => expect(playBtn).toHaveAttribute("aria-pressed", "false"));

      nextReject = new DOMException("aborted", "AbortError");
      fireEvent.click(playBtn);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(playBtn).toHaveAttribute("aria-pressed", "true");
    } finally {
      playSpy.mockRestore();
      pauseSpy.mockRestore();
    }
  });

  it("rVFC 在 video.seeking=true 时忽略陈旧帧不回弹游标，并在循环播完末尾平滑归零续播", async () => {
    const seg = makeUsage("u1", "shot-001", { trimStartSeconds: 0, trimEndSeconds: 5 });
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => undefined);
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
    let lastRvfcCb: ((now: number, meta: { mediaTime: number }) => void) | null = null;
    let nextHandle = 1;
    try {
      render(<AbVideoPlayer aspectRatio="16:9" fps={24} projectRoot={SUMMARY_FIXTURE.projectRoot} segments={[seg as never]} subtitles={[]} />);
      const videoA = screen.getByTestId("ab-video-a") as HTMLVideoElement & {
        requestVideoFrameCallback?: (cb: (now: number, meta: { mediaTime: number }) => void) => number;
        cancelVideoFrameCallback?: (handle: number) => void;
      };
      videoA.requestVideoFrameCallback = vi.fn((cb) => {
        lastRvfcCb = cb;
        return nextHandle++;
      });
      videoA.cancelVideoFrameCallback = vi.fn();

      // 先开启循环，再拖到 3.0s，模拟 seeking 态收到旧帧 0.2s
      fireEvent.click(screen.getByTestId("player-loop-toggle"));
      fireEvent.change(screen.getByTestId("player-scrub"), { target: { value: "3" } });
      expect(screen.getByTestId("player-timecode")).toHaveTextContent("00:03:00 / 00:05:00");

      Object.defineProperty(videoA, "seeking", { configurable: true, get: () => true });
      fireEvent.click(screen.getByTestId("player-play-toggle"));
      expect(lastRvfcCb).not.toBeNull();

      act(() => {
        lastRvfcCb!(100, { mediaTime: 0.2 });
      });
      // 陈旧帧被忽略，游标停留在 00:03:00
      expect(screen.getByTestId("player-timecode")).toHaveTextContent("00:03:00 / 00:05:00");

      // 寻道完成并触发 seeked，随后新帧推进游标，到达片尾 5.0s 自动循环回 00:00:00 且维持播放态
      Object.defineProperty(videoA, "seeking", { configurable: true, get: () => false });
      fireEvent(videoA, new Event("seeked"));
      act(() => {
        lastRvfcCb!(140, { mediaTime: 3.25 });
      });
      expect(screen.getByTestId("player-timecode")).toHaveTextContent("00:03:06 / 00:05:00");

      act(() => {
        lastRvfcCb!(200, { mediaTime: 5.0 });
      });
      expect(screen.getByTestId("player-timecode")).toHaveTextContent("00:00:00 / 00:05:00");
      expect(screen.getByTestId("player-play-toggle")).toHaveAttribute("aria-pressed", "true");

      // 循环归零后（向后寻道），即使 seeking=false 收到残留高 mediaTime 也不回弹到片尾
      act(() => {
        lastRvfcCb!(216, { mediaTime: 4.95 });
      });
      expect(screen.getByTestId("player-timecode")).toHaveTextContent("00:00:00 / 00:05:00");

      // 正向步进 1 帧后继续播放：收到领先于 targetMediaTime 的正常播放帧立即放行不卡死
      fireEvent.click(screen.getByTestId("player-play-toggle"));
      fireEvent.click(screen.getByTestId("player-step-forward"));
      expect(screen.getByTestId("player-timecode")).toHaveTextContent("00:00:01 / 00:05:00");
      fireEvent.click(screen.getByTestId("player-play-toggle"));
      act(() => {
        lastRvfcCb!(250, { mediaTime: 1.5 });
      });
      expect(screen.getByTestId("player-timecode")).toHaveTextContent("00:01:12 / 00:05:00");
    } finally {
      playSpy.mockRestore();
      pauseSpy.mockRestore();
    }
  });

  it("切换全屏灯箱开关时不卸载重建 <video> A/B 节点，保持 DOM 节点同一性并维护焦点闭环", () => {
    const seg = makeUsage("u1", "shot-001");
    render(<AbVideoPlayer aspectRatio="16:9" fps={24} projectRoot={SUMMARY_FIXTURE.projectRoot} segments={[seg as never]} subtitles={[]} />);
    const videoABefore = screen.getByTestId("ab-video-a");
    const videoBBefore = screen.getByTestId("ab-video-b");

    fireEvent.click(screen.getByTestId("player-lightbox-toggle"));
    const dialog = screen.getByTestId("player-lightbox-dialog");
    expect(dialog).toHaveAttribute("role", "dialog");
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(screen.getByTestId("ab-video-a")).toBe(videoABefore);
    expect(screen.getByTestId("ab-video-b")).toBe(videoBBefore);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("player-lightbox-dialog")).toBeNull();
    expect(screen.getByTestId("player-lightbox-toggle")).toHaveFocus();
    expect(screen.getByTestId("ab-video-a")).toBe(videoABefore);
    expect(screen.getByTestId("ab-video-b")).toBe(videoBBefore);
  });
});
