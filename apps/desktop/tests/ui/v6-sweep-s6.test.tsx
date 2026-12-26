// @vitest-environment jsdom
// V6 Full UI Sweep — S6（第 6 步成片与剪映清单 · 第 7 步发布物料与封面裁切）回归测试套件。
// 覆盖：SW-P0-09, SW-P0-12, SW-P0-13, SW-P0-14, SW-P0-15, SW-P1-06, SW-P1-08,
//       SW-P1-26, SW-P1-27, SW-P1-28, SW-P1-29, SW-P2-07, SW-P2-08。
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createEmptyPublishBundle, evaluatePlatformMetrics } from "../../src/service/publish/types.js";
import { scanPublishBundleLeaks } from "../../src/service/publish/leak-scan.js";
import { getCompletions, recordCompletion } from "../../src/ui/lib/completion-store.js";
import type { ExportTriggerV2Input } from "../../src/ui/lib/delivery-client.js";
import { clearHotExitStash, readHotExitStash, saveHotExitStash } from "../../src/ui/lib/hot-exit-stash.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { AbVideoPlayer } from "../../src/ui/pages/delivery/ab-video-player.js";
import { DeliveryExportReceipt } from "../../src/ui/pages/delivery/delivery-export-receipt.js";
import { ExportPreflightPanel } from "../../src/ui/pages/delivery/export-preflight-panel.js";
import { SequencePage } from "../../src/ui/pages/sequence-page.js";
import { PublishWorkspace } from "../../src/ui/pages/steps/publish-workspace.js";
import { SUMMARY_FIXTURE, errorBody, installDesktopStub, okBody, resetUiState, routingApiRequest } from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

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

function makeSeqView(overrides: Partial<{ aspectRatio: string; fps: number; usages: unknown[]; subtitles: unknown[] }> = {}) {
  const usages = overrides.usages ?? [];
  return {
    fileExists: usages.length > 0,
    version: 1,
    schemaVersion: 2,
    fps: overrides.fps ?? 24,
    aspectRatio: overrides.aspectRatio ?? "16:9",
    sequenceFingerprint: usages.length > 0 ? "b".repeat(64) : null,
    updatedAt: usages.length > 0 ? "2026-12-18T00:00:00.000Z" : null,
    segments: usages,
    usages,
    subtitles: overrides.subtitles ?? [],
    obsoleteSubtitles: [],
    audioTracksExtension: { tracks: [] },
    recalculationAlerts: [],
  };
}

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

function hasVisibleCueOrIcon(btn: HTMLButtonElement): boolean {
  if (btn.querySelector("svg") !== null) return true;
  if (btn.closest(".wb-seg-pill") !== null) return true;
  const cls = btn.className;
  const hasVisibleBorder =
    (cls.includes("border") && !cls.includes("border-transparent")) ||
    cls.includes("wb-btn-chip") ||
    cls.includes("prod-shot-card") ||
    cls.includes("pub-crop-source-btn") ||
    cls.includes("icon-btn");
  const hasVisibleBg =
    cls.includes("bg-primary") ||
    cls.includes("bg-secondary") ||
    cls.includes("bg-destructive") ||
    cls.includes("wb-btn-chip") ||
    cls.includes("prod-shot-card");
  return hasVisibleBorder || hasVisibleBg;
}

beforeEach(() => {
  installZeroExternalProbe();
  resetUiState();
  setOpenSummary(SUMMARY_FIXTURE);
  Element.prototype.scrollIntoView = vi.fn();
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: vi.fn(async () => undefined) },
  });
});

afterEach(() => {
  try {
    cleanup();
    resetUiState();
    clearHotExitStash(`sequence:${SUMMARY_FIXTURE.projectRoot}`);
    window.location.hash = "";
    expectNoExternalCalls();
  } finally {
    restoreZeroExternalProbe();
  }
});

describe("SW-P0-09 / SW-P0-15 / SW-P2-07 · AbVideoPlayer 灯箱焦点闭环、稳态播控、单次换源与快捷键守卫", () => {
  it("灯箱使用 FocusTrapDialog(.prod-player-lightbox)、Esc 与遮罩 mouseDown 关闭并归还焦点，Space 在弹窗打开时被屏蔽", async () => {
    const seg1 = makeUsage("u1", "shot-001");
    render(
      <>
        <button data-testid="outside-btn" type="button">外部焦点</button>
        <AbVideoPlayer aspectRatio="16:9" fps={24} projectRoot={SUMMARY_FIXTURE.projectRoot} segments={[seg1 as never]} subtitles={[]} />
        <div aria-modal="true" role="dialog">其他弹窗</div>
      </>,
    );

    // 有外部模态框打开时，按 Space 不触发背景播放器播放
    fireEvent.keyDown(window, { code: "Space", key: " " });
    expect(screen.getByTestId("player-play-toggle")).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByTestId("player-play-toggle")).toHaveAttribute("aria-label", "播放");

    // 卸载外部弹窗后测灯箱
    cleanup();
    render(<AbVideoPlayer aspectRatio="16:9" fps={24} projectRoot={SUMMARY_FIXTURE.projectRoot} segments={[seg1 as never]} subtitles={[]} />);
    const trigger = screen.getByTestId("player-lightbox-toggle");
    trigger.focus();
    fireEvent.click(trigger);

    const dialog = screen.getByTestId("player-lightbox-dialog");
    expect(dialog).toHaveAttribute("role", "dialog");
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog.className).toContain("prod-player-lightbox");

    // Esc 关闭灯箱并归还焦点
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("player-lightbox-dialog")).toBeNull();
    expect(screen.getByTestId("player-lightbox-toggle")).toHaveFocus();

    // 再次打开并用 backdrop mouseDown 关闭（点内部不关）
    fireEvent.click(screen.getByTestId("player-lightbox-toggle"));
    const backdrop = screen.getByTestId("ab-video-player");
    fireEvent.mouseDown(screen.getByTestId("player-stage"));
    expect(screen.getByTestId("player-lightbox-dialog")).toBeInTheDocument();
    fireEvent.mouseDown(backdrop);
    expect(screen.queryByTestId("player-lightbox-dialog")).toBeNull();
  });

  it("播控期间不每帧重建定时器或重复 play()，跨段切换时预卷槽 src 保持稳定不双次跳变", () => {
    vi.useFakeTimers();
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => undefined);
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
    const setIntervalSpy = vi.spyOn(window, "setInterval");
    const seg1 = makeUsage("u1", "shot-001", { clipType: "placeholder_still" });
    const seg2 = makeUsage("u2", "shot-002");
    const seg3 = makeUsage("u3", "shot-003");
    seg1.selection.effectiveSeconds = 1;
    seg2.selection.effectiveSeconds = 1;
    seg3.selection.effectiveSeconds = 1;

    try {
      const { rerender } = render(
        <AbVideoPlayer
          aspectRatio="16:9"
          fps={10}
          playheadSeconds={99}
          projectRoot={SUMMARY_FIXTURE.projectRoot}
          segments={[seg1 as never, seg2 as never, seg3 as never]}
          subtitles={[]}
        />,
      );
      // SW-P2-07: 超出总时长 3s 的 playheadSeconds 被钳制在 00:03:00
      expect(screen.getByTestId("player-timecode")).toHaveTextContent("00:03:00 / 00:03:00");

      rerender(
        <AbVideoPlayer aspectRatio="16:9" fps={10} projectRoot={SUMMARY_FIXTURE.projectRoot} segments={[seg1 as never, seg2 as never, seg3 as never]} subtitles={[]} />,
      );
      // 第 1 段（index 0）：A 活跃（seg1 静图），B 预卷 seg2 视频
      const videoA = screen.getByTestId("ab-video-a") as HTMLVideoElement;
      const videoB = screen.getByTestId("ab-video-b") as HTMLVideoElement;
      expect(videoA).toHaveAttribute("data-role", "active");
      expect(videoB).toHaveAttribute("data-role", "standby");
      const preCuedB = videoB.getAttribute("src");
      expect(preCuedB).toContain("shot-002");

      const callsBefore = setIntervalSpy.mock.calls.length;
      fireEvent.click(screen.getByTestId("player-play-toggle"));
      const callsAfterStart = setIntervalSpy.mock.calls.length;
      expect(callsAfterStart).toBe(callsBefore + 1);

      // 在第一段内推进 3 帧（300ms @ 10fps），不得重建 interval
      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(setIntervalSpy.mock.calls.length).toBe(callsAfterStart);

      // 跨入第 2 段（index 1）：B 直接成为 active，B 的 src 保持 shot-002 一次未改
      const origAttr = videoB.getAttribute("src");
      act(() => {
        vi.advanceTimersByTime(800);
      });
      expect(videoB).toHaveAttribute("data-role", "active");
      expect(videoB.getAttribute("src")).toBe(origAttr);
      expect(videoA.getAttribute("src")).toContain("shot-003");
    } finally {
      vi.useRealTimers();
      playSpy.mockRestore();
      pauseSpy.mockRestore();
      setIntervalSpy.mockRestore();
    }
  });
});

describe("SW-P0-12 / SW-P0-13 / SW-P1-08 / SW-P1-27 / SW-P1-29 · Step 6 EDL 报错、只读、按钮规范与状态修复", () => {
  it("默认 EDL 模式展示导出报错与清单读取报错（支持重试），不显示假 0/0 空态；预检报错展示 preflight-error", async () => {
    let edlAttempt = 0;
    let preflightAttempt = 0;
    const api = routingApiRequest([
      { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
      { method: "GET", path: "/api/project/config", respond: () => okBody({ roughCutEnabled: false, aspectRatio: "16:9", fps: 24 }) },
      {
        method: "GET",
        path: "/api/delivery/edl-checklist",
        respond: () => {
          edlAttempt += 1;
          if (edlAttempt === 1) return errorBody("edl-read-failed", "无法读取后期清单");
          return okBody({
            roughCutEnabled: false,
            edlRelPath: "06_执行计划/03_剪映后期剪辑清单.md",
            edlFileExists: true,
            updatedAt: null,
            totalCount: 1,
            checkedCount: 0,
            items: [
              {
                id: "edl-1",
                watchOrder: 1,
                shotId: "shot-001",
                sceneId: "scene-001",
                category: "转场/叠化",
                description: "镜头 1 叠化",
                sourcePath: "03_分镜/镜头.md",
                checked: false,
                checkedAt: null,
              },
            ],
          });
        },
      },
      { method: "GET", path: "/api/sequence", respond: () => okBody(makeSeqView({ usages: [makeUsage("u1", "shot-001")] })) },
      { method: "GET", path: "/api/project/recheck", respond: () => okBody({ derivedAt: "2026-12-18T00:00:00.000Z", shots: [] }) },
      { method: "GET", path: /^\/api\/project\/references/, respond: () => okBody({ items: [] }) },
      {
        method: "POST",
        path: "/api/export/preflight",
        respond: () => {
          preflightAttempt += 1;
          if (preflightAttempt === 1) {
            return errorBody("preflight-failed", "预检服务异常");
          }
          return okBody({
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
            summary: { readyVideoCount: 1, stillCount: 0, totalDurationSeconds: 4, aspectRatio: "16:9", fps: 24 },
          });
        },
      },
      { method: "POST", path: "/api/export", respond: () => errorBody("export-conflict", "版本冲突，请刷新后导出") },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<SequencePage />);
    await waitFor(() => expect(screen.getByTestId("step6-edl-error")).toBeInTheDocument());
    expect(screen.getByTestId("step6-edl-progress")).toHaveTextContent("清单读取失败");
    expect(screen.queryByTestId("step6-edl-empty")).not.toBeInTheDocument();

    // 点击重试读取清单恢复正常列表
    fireEvent.click(screen.getByTestId("step6-edl-retry"));
    await waitFor(() => expect(screen.getByTestId("step6-edl-list")).toBeInTheDocument());
    expect(screen.getByTestId("step6-edl-progress")).toHaveTextContent("核对 0 / 1");

    // 等待防抖预检报错显现且开始导出保持禁用（U-088 fail-closed）
    await waitFor(() => expect(screen.getByTestId("preflight-error")).toHaveTextContent("预检服务异常"));
    expect(screen.getByTestId("export-trigger")).toBeDisabled();

    // 重试预检通过后再点击开始导出失败 -> exportConflict 可见且不污染顶栏保存出错状态
    fireEvent.click(screen.getByTestId("export-preflight-btn"));
    await waitFor(() => expect(screen.getByTestId("export-trigger")).not.toBeDisabled());
    fireEvent.click(screen.getByTestId("export-trigger"));
    await waitFor(() => expect(screen.getByTestId("export-conflict-error")).toHaveTextContent("版本冲突"));
    expect(screen.queryByTestId("sequence-save-error")).not.toBeInTheDocument();
  });

  it("readonly 模式下 SequencePage 展示只读横幅并禁用写操作，保留预演与预检", async () => {
    const api = routingApiRequest([
      { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "readonly", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
      { method: "GET", path: "/api/project/config", respond: () => okBody({ roughCutEnabled: true, aspectRatio: "16:9", fps: 24 }) },
      { method: "GET", path: "/api/delivery/edl-checklist", respond: () => okBody({ roughCutEnabled: true, edlRelPath: "x.md", edlFileExists: false, updatedAt: null, totalCount: 0, checkedCount: 0, items: [] }) },
      {
        method: "GET",
        path: "/api/sequence",
        respond: () =>
          okBody(
            makeSeqView({
              usages: [makeUsage("u1", "shot-001")],
              subtitles: [{ id: "s1", primaryText: "你好", secondaryText: "", speaker: "A", anchorUsageId: "u1", offsetStart: 0, offsetEnd: 2, absStart: null, absEnd: null, resolvedAbsStart: 0, resolvedAbsEnd: 2 }],
            }),
          ),
      },
      { method: "GET", path: "/api/project/recheck", respond: () => okBody({ derivedAt: "2026-12-18T00:00:00.000Z", shots: [] }) },
      { method: "GET", path: /^\/api\/project\/references/, respond: () => okBody({ items: [] }) },
      { method: "POST", path: "/api/export/preflight", respond: () => okBody({ canProceed: true, sequenceFingerprint: "b".repeat(64), totalUsages: 1, missingCount: 0, unreviewedCount: 0, needsRecheckCount: 0, placeholderStillCount: 0, intentionalStillCount: 0, needsMissingStrategyChoice: false, blockers: [], warnings: [], summary: { readyVideoCount: 1, stillCount: 0, totalDurationSeconds: 5, aspectRatio: "16:9", fps: 24 } }) },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<SequencePage />);
    await waitFor(() => expect(screen.getByTestId("sequence-readonly-banner")).toBeInTheDocument());
    expect(screen.getByTestId("step6-rough-cut-toggle")).toBeDisabled();
    expect(screen.getByTestId("export-trigger")).toBeDisabled();
    expect(screen.getByTestId("segment-trim-start")).toBeDisabled();
    fireEvent.click(screen.getByTestId("subtitle-row-s1"));
    expect(screen.getByTestId("subtitle-inspector")).toBeInTheDocument();
    expect(screen.getByTestId("subtitle-primary-input")).toBeDisabled();
    expect(screen.getByTestId("subtitle-inspector-delete")).toBeDisabled();
    expect(screen.getByTestId("player-play-toggle")).toBeEnabled();
    expect(screen.getByTestId("export-preflight-btn")).toBeEnabled();
  });

  it("Step 6 零裸纯文字按钮、字幕防越界回显、待处置开关、拆分 <0.2s 碎片、脏态重载清暂存、拖放与配置弹窗拦截", async () => {
    const api = routingApiRequest([
      { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
      { method: "GET", path: "/api/project/config", respond: () => okBody({ roughCutEnabled: true, aspectRatio: "16:9", fps: 24 }) },
      { method: "GET", path: "/api/delivery/edl-checklist", respond: () => okBody({ roughCutEnabled: true, edlRelPath: "x.md", edlFileExists: false, updatedAt: null, totalCount: 0, checkedCount: 0, items: [] }) },
      {
        method: "GET",
        path: "/api/sequence",
        respond: () =>
          okBody(
            makeSeqView({
              usages: [makeUsage("u1", "shot-001", { selection: { ...makeUsage("u1", "shot-001").selection, status: "missing", reviewStatus: null, fileExists: false, absolutePath: null, effectiveSeconds: 2 }, trimEndSeconds: 2 })],
              subtitles: [
                { id: "sub-a", primaryText: "跨中点", secondaryText: "", speaker: "A", anchorUsageId: "u1", offsetStart: 0.9, offsetEnd: 1.5, absStart: null, absEnd: null, resolvedAbsStart: 0.9, resolvedAbsEnd: 1.5 },
              ],
            }),
          ),
      },
      { method: "GET", path: "/api/project/recheck", respond: () => okBody({ derivedAt: "2026-12-18T00:00:00.000Z", shots: [] }) },
      {
        method: "GET",
        path: /^\/api\/project\/references/,
        respond: () => okBody({ items: [{ id: "d1", fileName: "free.mp4", relativePath: "assets/library/drafts/free.mp4", mediaKind: "video", creatorView: { title: "自由空镜" } }] }),
      },
      { method: "POST", path: "/api/export/preflight", respond: () => okBody({ canProceed: true, sequenceFingerprint: "b".repeat(64), totalUsages: 1, missingCount: 0, unreviewedCount: 0, needsRecheckCount: 0, placeholderStillCount: 0, intentionalStillCount: 0, needsMissingStrategyChoice: false, blockers: [], warnings: [], summary: { readyVideoCount: 1, stillCount: 0, totalDurationSeconds: 2, aspectRatio: "16:9", fps: 24 } }) },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<SequencePage />);
    await waitFor(() => expect(screen.getByTestId("step6-rough-cut-timeline")).toBeInTheDocument());

    // 1. SubtitleClipInspector：点击字幕块进入右侧检查器，输入超上限 9 并失焦，draft 回显立即同步回 2（即使 prop 未变）
    fireEvent.click(screen.getByTestId("subtitle-row-sub-a"));
    const endInput = screen.getByTestId("subtitle-end-input") as HTMLInputElement;
    fireEvent.focus(endInput);
    fireEvent.change(endInput, { target: { value: "9" } });
    fireEvent.blur(endInput);
    expect(Number(endInput.value)).toBeLessThanOrEqual(2);

    // 2. 切回视频检查器并拆分片段：左段 [0.9, 1.0] 仅 0.1s (< 0.2s) 转入待处置抽屉（split-orphaned），点击「待处置(1)」可收起/再展开
    fireEvent.click(screen.getByTestId("subtitle-inspector-back-video"));
    fireEvent.click(screen.getByTestId("segment-split"));
    expect(screen.getByTestId("obsolete-subtitles-drawer")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("toggle-obsolete-subtitles"));
    expect(screen.queryByTestId("obsolete-subtitles-drawer")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("toggle-obsolete-subtitles"));
    expect(screen.getByTestId("obsolete-subtitles-drawer")).toBeInTheDocument();

    // 3. 零裸纯文字按钮审计（包含待处置抽屉与时间线工具栏、segment-review）
    for (const btn of Array.from(screen.getByTestId("sequence-page").querySelectorAll("button"))) {
      expect(hasVisibleCueOrIcon(btn), `按钮「${btn.textContent}」不可为裸纯文字`).toBe(true);
    }

    // 4. 拖放自由视频到 sequence-dropzone 成功加入
    const dropzone = screen.getByTestId("sequence-dropzone");
    fireEvent.drop(dropzone, {
      dataTransfer: {
        types: ["application/x-avw-draft-video"],
        getData: (t: string) => (t === "application/x-avw-draft-video" ? "assets/library/drafts/free.mp4" : ""),
      },
    });
    expect(screen.getAllByTestId("sequence-row").length).toBeGreaterThanOrEqual(3);

    // 5. 脏状态下点击重新载入 -> 确认后清除 hotExitStash 并重载
    saveHotExitStash(`sequence:${SUMMARY_FIXTURE.projectRoot}`, { usages: [], subtitles: [] });
    fireEvent.click(screen.getByTestId("sequence-reload"));
    expect(screen.getByTestId("sequence-reload-dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("sequence-reload-confirm"));
    await waitFor(() => expect(screen.queryByTestId("sequence-reload-dialog")).toBeNull());
    expect(readHotExitStash(`sequence:${SUMMARY_FIXTURE.projectRoot}`)).toBeNull();
    await waitFor(() => expect(screen.queryByTestId("sequence-loading")).not.toBeInTheDocument());
    await screen.findByTestId("sequence-dropzone");

    // 6. 再次拖放制造脏态后触发 avw:project-config-updated({ roughCutEnabled: false })：外部配置已关闭时不提供脱节的「留在此页」，且弹窗打开时 Ctrl+Z 不生效
    fireEvent.drop(screen.getByTestId("sequence-dropzone"), {
      dataTransfer: {
        types: ["application/x-avw-draft-video"],
        getData: (t: string) => (t === "application/x-avw-draft-video" ? "assets/library/drafts/free.mp4" : ""),
      },
    });
    const rowsWithDraft = screen.getAllByTestId("sequence-row").length;
    act(() => {
      window.dispatchEvent(new CustomEvent("avw:project-config-updated", { detail: { roughCutEnabled: false } }));
    });
    expect(screen.getByTestId("roughcut-disable-dialog")).toBeInTheDocument();
    expect(screen.queryByTestId("roughcut-disable-cancel")).not.toBeInTheDocument();
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getAllByTestId("sequence-row")).toHaveLength(rowsWithDraft);
    fireEvent.click(screen.getByTestId("roughcut-disable-discard"));
    await waitFor(() => expect(screen.queryByTestId("roughcut-disable-dialog")).toBeNull());
    await waitFor(() => expect(screen.getByTestId("step6-edl-progress")).toBeInTheDocument());
  });
});

describe("SW-P0-12 / SW-P0-14 / SW-P1-06 / SW-P1-08 / SW-P1-28 / SW-P2-07 · Step 7 发布物料与裁切弹窗修复", () => {
  it("取消原生 selectFiles() 不穿透触发 input[type=file]；逗号标签拆分；零裸纯文字按钮；只读保护；裁切缓冲与持久化", async () => {
    const bundle = createEmptyPublishBundle();
    bundle.platforms.douyin.title = "测试主标题";
    bundle.platforms.douyin.titleCandidates = ["备选一"];
    bundle.platforms.douyin.body = "测试正文";
    const selectFiles = vi.fn(async () => []);
    const putBodies: unknown[] = [];

    const api = routingApiRequest([
      { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
      { method: "GET", path: "/api/publish", respond: () => okBody(makePublishPayload(bundle)) },
      {
        method: "PUT",
        path: "/api/publish",
        respond: (_m, _p, body) => {
          putBodies.push(body);
          return okBody(makePublishPayload(body as typeof bundle));
        },
      },
      {
        method: "GET",
        path: "/api/publish/cover/sources",
        respond: () => okBody({ sources: [{ relPath: "02_世界设定/square.png", label: "square.png", group: "设定原图", width: 1000, height: 1000, format: "png" }] }),
      },
      {
        method: "POST",
        path: "/api/publish/cover/crop",
        respond: () =>
          okBody({
            exportedRelPath: "07_发布物料/封面素材/cover-16x9.png",
            exportedWidth: 920,
            exportedHeight: 518,
            lowResolutionWarning: false,
            lowResolutionMessage: null,
            safeZoneGuidesOverlayOnly: [],
          }),
      },
    ]);
    installDesktopStub({ apiRequest: api, selectFiles });

    const { rerender } = render(<PublishWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    await waitFor(() => expect(screen.getByTestId("publish-workspace")).toBeInTheDocument());

    // 1. selectFiles() 返回 [] 取消时绝不调用 file input click()
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const clickSpy = vi.spyOn(fileInput, "click");
    fireEvent.click(screen.getByTestId("publish-upload-cover"));
    await waitFor(() => expect(selectFiles).toHaveBeenCalledTimes(1));
    expect(clickSpy).not.toHaveBeenCalled();

    // 2. 逗号标签拆分 & aria-label 存在
    const candInput = screen.getByTestId("publish-candidate-add-input");
    const tagInput = screen.getByTestId("publish-tag-add-input");
    expect(candInput).toHaveAttribute("aria-label", "新增备选标题");
    expect(tagInput).toHaveAttribute("aria-label", "新增话题标签");
    fireEvent.change(tagInput, { target: { value: "国风, 悬疑，短片" } });
    fireEvent.click(screen.getByTestId("publish-tag-add-btn"));
    expect(screen.getByTestId("publish-tags-list")).toHaveTextContent("#国风");
    expect(screen.getByTestId("publish-tags-list")).toHaveTextContent("#悬疑");
    expect(screen.getByTestId("publish-tags-list")).toHaveTextContent("#短片");

    // 3. 零裸纯文字按钮审计（按平台视图 + 按物料横比视图 + 裁切弹窗）
    for (const btn of Array.from(screen.getByTestId("publish-workspace").querySelectorAll("button"))) {
      expect(hasVisibleCueOrIcon(btn), `发布页按钮「${btn.textContent}」不可为裸纯文字`).toBe(true);
    }
    fireEvent.click(screen.getByRole("button", { name: "按物料" }));
    for (const btn of Array.from(screen.getByTestId("publish-workspace").querySelectorAll("button"))) {
      expect(hasVisibleCueOrIcon(btn), `按物料视图按钮「${btn.textContent}」不可为裸纯文字`).toBe(true);
    }
    fireEvent.click(screen.getByRole("button", { name: "按平台" }));

    // 4. 打开裁切弹窗：空态高对比白字、拖拽越界 mouseup 不关窗、数字框清空缓冲
    fireEvent.click(screen.getByTestId("publish-open-crop-modal"));
    expect(screen.getByText(/暂无封面/).className).toContain("text-white/80");
    await waitFor(() => expect(screen.getByTestId("crop-source-square.png")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("crop-source-square.png"));

    const modalBackdrop = screen.getByTestId("publish-crop-modal").parentElement!;
    fireEvent.click(modalBackdrop);
    expect(screen.getByTestId("publish-crop-modal")).toBeInTheDocument();

    const wInput = screen.getByTestId("crop-width-input") as HTMLInputElement;
    fireEvent.focus(wInput);
    fireEvent.change(wInput, { target: { value: "" } });
    expect(wInput.value).toBe("");
    fireEvent.blur(wInput);
    expect(Number(wInput.value)).toBeGreaterThanOrEqual(0.05);

    // 导出裁切立即持久化
    const putsBefore = putBodies.length;
    fireEvent.click(screen.getByTestId("crop-export-btn"));
    await waitFor(() => expect(putBodies.length).toBeGreaterThan(putsBefore));

    // 5. 切换 projectRoot 时关闭弹窗并清理状态
    rerender(<PublishWorkspace projectRoot="E:/夹具/另一个项目" />);
    await waitFor(() => expect(screen.queryByTestId("publish-crop-modal")).toBeNull());

    // 6. 切换至只读模式事件 avw-settings-updated -> 横幅显现且写控件禁用，复制保留可用
    act(() => {
      window.dispatchEvent(new CustomEvent("avw-settings-updated", { detail: { writeMode: { value: "readonly" } } }));
    });
    await waitFor(() => expect(screen.getByTestId("publish-readonly-banner")).toBeInTheDocument());
    expect(screen.getByTestId("publish-save-now")).toBeDisabled();
    expect(screen.getByTestId("publish-upload-cover")).toBeDisabled();
    expect(screen.getByTestId("publish-title-input")).toBeDisabled();
    expect(screen.getByTestId("publish-copy-bundle")).toBeEnabled();
  });
});

describe("SW-P1-06 / SW-P1-26 / SW-P2-07 / SW-P2-08 · 对比度令牌、completion-store、类型与死代码/死样式清理", () => {
  it("回执与预检警告使用语义化双主题令牌；completion-store 切项目清零并封顶 30 条", () => {
    const { container } = render(
      <>
        <DeliveryExportReceipt
          onHandleRecheck={() => undefined}
          onLocateMissing={() => undefined}
          onRetryExport={() => undefined}
          onReviewUnreviewed={() => undefined}
          onViewMaterials={() => undefined}
          receipt={{
            exportedAt: "2026-12-18T00:00:00.000Z",
            exportDir: "E:/夹具/导出/1",
            exportRelPath: "导出/1",
            manifestPath: "m",
            instructionsPath: "i",
            routes: ["cross-platform", "jianying-draft"],
            segments: { total: 1, copied: 1, missing: 0, unreviewed: 0 },
            totalDurationSeconds: 3,
            jianying: { generated: false, degraded: true, reason: "未找到" },
          }}
          recheckCount={0}
          taskId="t1"
        />
        <ExportPreflightPanel
          exportDisabled={false}
          onChangeSelection={() => undefined}
          onRunPreflight={() => undefined}
          onTriggerExport={() => undefined}
          preflight={{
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
            warnings: [{ id: "w1", level: "warning", code: "warn", message: "低对比度回归检测" }],
            summary: { readyVideoCount: 1, stillCount: 0, totalDurationSeconds: 3, aspectRatio: "16:9", fps: 24 },
          }}
          preflightLoading={false}
          selection={{ routes: ["cross-platform"], missingStrategy: "still-placeholder", burnSubtitles: false, ffmpegPath: "" }}
        />
      </>,
    );
    expect(screen.getByTestId("export-jianying-degraded").className).toContain("bg-[var(--diff-warn-bg)]");
    expect(screen.getByTestId("export-jianying-degraded").innerHTML).not.toContain("text-amber-700");
    expect(container.querySelector('[data-testid="preflight-warnings"] li')?.className).toContain("text-[var(--wb-warn)]");
    expect(container.querySelector('[data-testid="preflight-warnings"] li')?.className).not.toContain("text-amber-500");

    // completion-store 封顶与切项目清理
    for (let i = 0; i < 35; i += 1) {
      recordCompletion({ kind: "shot", id: `shot-${i}`, ok: true, text: `完成 ${i}` });
    }
    expect(getCompletions().length).toBe(30);
    setOpenSummary({ ...SUMMARY_FIXTURE, projectRoot: "E:/夹具/切项目B" });
    expect(getCompletions()).toHaveLength(0);

    // ExportTriggerV2Input.aspectRatio 接受 21:9
    const exportInput: ExportTriggerV2Input = { sequenceFingerprint: "a".repeat(64), aspectRatio: "21:9" };
    expect(exportInput.aspectRatio).toBe("21:9");
  });

  it("死代码与死样式已按 SW-P2-08 清理，同时保留 test-pinned 文件与 .wb-seg-pill/:disabled/裁剪弹窗高特异性 CSS", () => {
    const uiRoot = path.resolve(import.meta.dirname, "..", "..", "src", "ui");
    expect(existsSync(path.join(uiRoot, "pages/delivery/preview-state-copy.ts"))).toBe(false);
    expect(existsSync(path.join(uiRoot, "pages/delivery/media-failure.tsx"))).toBe(true);
    expect(existsSync(path.join(uiRoot, "lib/static-playback-model.ts"))).toBe(true);

    const seqSrc = readFileSync(path.join(uiRoot, "pages/sequence-page.tsx"), "utf8");
    const delClientSrc = readFileSync(path.join(uiRoot, "lib/delivery-client.ts"), "utf8");
    const pubClientSrc = readFileSync(path.join(uiRoot, "lib/publish-client.ts"), "utf8");
    const cssSrc = readFileSync(path.join(uiRoot, "design/v5/views-delivery.css"), "utf8");

    expect(seqSrc).not.toContain("focusFirstTreeShot");
    expect(delClientSrc).not.toContain("getPreviewV2");
    expect(pubClientSrc).not.toContain("draftFromProject");
    expect(pubClientSrc).not.toContain("scanLeaks");
    expect(pubClientSrc).not.toContain("generateDedicatedCover");
    expect(cssSrc).not.toContain(".prod-shot-sub");
    expect(cssSrc).not.toContain(".prod-tl-sub-pill.is-selected");
    expect(cssSrc).toContain(".wb-seg-pill button:hover:not(:disabled)");
    expect(cssSrc).toContain(".wb-modal-backdrop .wb-dialog.pub-crop-modal");
    expect(cssSrc).toContain(".wb-modal-backdrop .wb-dialog.prod-player-lightbox");
    expect(cssSrc).toContain(".wb-input:disabled");
    expect(cssSrc).toContain("max-height: 740px");
  });
});
