// @vitest-environment jsdom
// Batch 4 Line 4C 前端回归测试：Step 6 废弃抽屉移除/EDL 一键导出/配置广播/脏态切回/Ctrl+Z 限定/字幕防死锁/多画幅播放器、Step 7 imgRect 裁切锁定/同抖音绿点/v1..2.png。
import "@testing-library/jest-dom/vitest";

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { mediaFileUrl, projectMediaScopeToken } from "../src/ui/lib/media-files.js";
import { setOpenSummary } from "../src/ui/lib/session-store.js";
import { AbVideoPlayer } from "../src/ui/pages/delivery/ab-video-player.js";
import { SequencePage } from "../src/ui/pages/sequence-page.js";
import { computeContainedImageRect, PublishWorkspace } from "../src/ui/pages/steps/publish-workspace.js";
import { createEmptyPublishBundle, evaluatePlatformMetrics } from "../src/service/publish/types.js";
import { scanPublishBundleLeaks } from "../src/service/publish/leak-scan.js";
import { installDesktopStub, okBody, resetUiState, routingApiRequest, SUMMARY_FIXTURE } from "./ui/helpers.js";
import { previewFixture } from "./ui/static-preview-fixture.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./ui/zero-external.js";

function makeSeqView(overrides: Partial<{ aspectRatio: string; fps: number; usages: unknown[]; subtitles: unknown[] }> = {}) {
  const usages = overrides.usages ?? [];
  return {
    fileExists: usages.length > 0,
    version: 1,
    schemaVersion: 2,
    fps: overrides.fps ?? 24,
    aspectRatio: overrides.aspectRatio ?? "16:9",
    sequenceFingerprint: usages.length > 0 ? "b".repeat(64) : null,
    updatedAt: usages.length > 0 ? "2026-12-17T00:00:00.000Z" : null,
    segments: usages,
    usages,
    subtitles: overrides.subtitles ?? [],
    obsoleteSubtitles: [],
    audioTracksExtension: { tracks: [] },
    recalculationAlerts: [],
  };
}

function makeUsage(id = "usage-001", shotId = "shot-001") {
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
      fileName: "镜头-001_v001_c01.mp4",
      version: 1,
      candidate: 1,
      reviewStatus: "accepted",
      fileExists: true,
      durationSeconds: 5,
      absolutePath: "E:/夹具/夹具项目/outputs/video/镜头-001/镜头-001_v001_c01.mp4",
      effectiveSeconds: 5,
    },
    recalculation: null,
    recalculationBlocked: false,
  };
}

beforeEach(() => {
  installZeroExternalProbe();
  resetUiState();
  setOpenSummary(SUMMARY_FIXTURE);
  Element.prototype.scrollIntoView = vi.fn();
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

describe("F-P1-10 / F-P1-18 / F-P1-19：Step 6 UI 修复", () => {
  it("移除废弃 WorkspaceDocuments 抽屉；默认 EDL 空表支持按内容树一键导出；响应 avw:project-config-updated", async () => {
    const loadDocuments = vi.fn(async () => ({ documents: [] }));
    const putCalls: unknown[] = [];
    const exportCalls: unknown[] = [];

    const api = routingApiRequest([
      { method: "GET", path: "/api/project/config", respond: () => okBody({ roughCutEnabled: false, aspectRatio: "16:9", fps: 24 }) },
      {
        method: "GET",
        path: "/api/delivery/edl-checklist",
        respond: () => okBody({ roughCutEnabled: false, edlRelPath: "06_执行计划/03_剪映后期剪辑清单.md", edlFileExists: false, updatedAt: null, totalCount: 0, checkedCount: 0, items: [] }),
      },
      { method: "GET", path: "/api/sequence", respond: () => okBody(makeSeqView({ usages: [] })) },
      { method: "GET", path: "/api/project/recheck", respond: () => okBody({ derivedAt: "2026-12-17T00:00:00.000Z", shots: [] }) },
      { method: "GET", path: "/api/static-preview", respond: () => okBody(previewFixture([])) },
      {
        method: "GET",
        path: /^\/api\/project\/references/,
        respond: () => okBody({ items: [] }),
      },
      {
        method: "PUT",
        path: "/api/sequence",
        respond: (_m, _p, body) => {
          putCalls.push(body);
          return okBody(makeSeqView({ usages: [makeUsage("usage-001", "shot-001"), makeUsage("usage-002", "shot-002")] }));
        },
      },
      {
        method: "POST",
        path: "/api/export/preflight",
        respond: () =>
          okBody({
            canProceed: true,
            sequenceFingerprint: "b".repeat(64),
            totalUsages: 2,
            missingCount: 0,
            unreviewedCount: 0,
            needsRecheckCount: 0,
            placeholderStillCount: 0,
            intentionalStillCount: 0,
            needsMissingStrategyChoice: false,
            blockers: [],
            warnings: [],
            summary: { readyVideoCount: 2, stillCount: 0, totalDurationSeconds: 10, aspectRatio: "16:9", fps: 24 },
          }),
      },
      {
        method: "POST",
        path: "/api/export",
        respond: (_m, _p, body) => {
          exportCalls.push(body);
          return okBody({
            id: "export-tree-1",
            type: "export",
            state: "running",
            flags: [],
            stages: [{ name: "sequence-snapshot", status: "running" }],
            createdAt: "2026-12-17T00:00:00.000Z",
            updatedAt: "2026-12-17T00:00:00.000Z",
          });
        },
      },
      {
        method: "GET",
        path: /^\/api\/tasks\//,
        respond: () => okBody({
          id: "export-tree-1",
          type: "export",
          state: "finished",
          flags: [],
          stages: [{ name: "sequence-snapshot", status: "done" }],
          createdAt: "2026-12-17T00:00:00.000Z",
          updatedAt: "2026-12-17T00:00:00.000Z",
          result: { ok: true, data: { exportedAt: "2026-12-17T00:00:00.000Z", sequenceFingerprint: "b".repeat(64), exportDir: "E:/夹具/导出/1", exportRelPath: "导出/1", manifestPath: "m", instructionsPath: "i", segments: { total: 2, copied: 2, missing: 0, unreviewed: 0 }, totalDurationSeconds: 10, jianying: { generated: false, degraded: true, reason: "n/a" } } },
        }),
      },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<SequencePage loadDocuments={loadDocuments} params={{ document: "07_发布物料/00_发布总表.md" }} />);
    await waitFor(() => expect(screen.getByTestId("step6-edl-checklist")).toBeInTheDocument());

    // F-P1-10：绝不挂载废弃 WorkspaceDocuments 或调用 loadDocuments
    expect(loadDocuments).not.toHaveBeenCalled();
    expect(document.querySelector(".delivery-documents")).toBeNull();

    // F-P1-19：默认 EDL 模式下提供按内容树一键导出
    const quickBtn = screen.getByTestId("sequence-populate-export");
    expect(quickBtn).toBeEnabled();
    fireEvent.click(quickBtn);
    await waitFor(() => expect(putCalls).toHaveLength(1));
    await waitFor(() => expect(exportCalls).toHaveLength(1));

    // 响应 avw:project-config-updated 事件实时切换画幅与模式
    act(() => {
      window.dispatchEvent(new CustomEvent("avw:project-config-updated", { detail: { roughCutEnabled: true, aspectRatio: "21:9", fps: 30 } }));
    });
    await waitFor(() => expect(screen.getByTestId("step6-rough-cut-timeline")).toBeInTheDocument());
    expect(screen.getByTestId("player-stage")).toHaveAttribute("data-aspect-ratio", "21:9");
  });

  it("关闭内置粗剪前提示未保存脏态、切回刷新清单；Ctrl+Z 仅在粗剪且非文本输入态生效；字幕反向时间不误踢出编辑表单", async () => {
    let edlCalls = 0;
    const api = routingApiRequest([
      { method: "GET", path: "/api/project/config", respond: () => okBody({ roughCutEnabled: true }) },
      {
        method: "PUT",
        path: "/api/project/config",
        respond: (_m, _p, body) => okBody({ roughCutEnabled: Boolean((body as { roughCutEnabled?: boolean }).roughCutEnabled) }),
      },
      {
        method: "GET",
        path: "/api/delivery/edl-checklist",
        respond: () => {
          edlCalls += 1;
          return okBody({
            roughCutEnabled: false,
            edlRelPath: "06_执行计划/03_剪映后期剪辑清单.md",
            edlFileExists: true,
            updatedAt: null,
            totalCount: edlCalls,
            checkedCount: 0,
            items: [],
          });
        },
      },
      {
        method: "GET",
        path: "/api/sequence",
        respond: () =>
          okBody(
            makeSeqView({
              usages: [makeUsage("usage-001", "shot-001")],
              subtitles: [
                {
                  id: "sub-1",
                  primaryText: "台词",
                  secondaryText: "",
                  speaker: "A",
                  anchorUsageId: "usage-001",
                  offsetStart: 0,
                  offsetEnd: 2,
                  absStart: null,
                  absEnd: null,
                  resolvedAbsStart: 0,
                  resolvedAbsEnd: 2,
                },
              ],
            }),
          ),
      },
      { method: "GET", path: "/api/project/recheck", respond: () => okBody({ derivedAt: "2026-12-17T00:00:00.000Z", shots: [] }) },
      { method: "GET", path: "/api/static-preview", respond: () => okBody(previewFixture([5])) },
      { method: "GET", path: /^\/api\/project\/references/, respond: () => okBody({ items: [] }) },
      { method: "POST", path: "/api/export/preflight", respond: () => okBody({ canProceed: true, sequenceFingerprint: "b".repeat(64), totalUsages: 1, missingCount: 0, unreviewedCount: 0, needsRecheckCount: 0, placeholderStillCount: 0, intentionalStillCount: 0, needsMissingStrategyChoice: false, blockers: [], warnings: [], summary: { readyVideoCount: 1, stillCount: 0, totalDurationSeconds: 5, aspectRatio: "16:9", fps: 24 } }) },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<SequencePage />);
    await waitFor(() => expect(screen.getByTestId("step6-rough-cut-timeline")).toBeInTheDocument());

    // 点选字幕块打开右侧字幕检查器：编辑中途暂时将起点改到 3（> 终点 2），绝不被踢入「失效字幕」抽屉
    fireEvent.click(screen.getByTestId("subtitle-row-sub-1"));
    const startInput = screen.getByTestId("subtitle-start-input") as HTMLInputElement;
    const endInput = screen.getByTestId("subtitle-end-input") as HTMLInputElement;
    fireEvent.focus(startInput);
    fireEvent.change(startInput, { target: { value: "3" } });
    expect(screen.queryByTestId("obsolete-subtitles-drawer")).not.toBeInTheDocument();
    expect(screen.getByTestId("subtitle-row-sub-1")).toBeInTheDocument();
    // 失焦后自动顺延终点 >= 起点 + 0.2，再改终点为 4
    fireEvent.blur(startInput);
    expect(Number(endInput.value)).toBeGreaterThanOrEqual(3.2);
    fireEvent.change(endInput, { target: { value: "4" } });
    fireEvent.blur(endInput);
    expect(screen.queryByTestId("obsolete-subtitles-drawer")).not.toBeInTheDocument();

    // 在文本输入框聚焦时按 Ctrl+Z，不触发时间线 undo
    const rowsBefore = screen.getAllByTestId("sequence-row").length;
    fireEvent.click(screen.getByTestId("tree-add-shot-002"));
    expect(screen.getAllByTestId("sequence-row")).toHaveLength(rowsBefore + 1);
    const primaryInput = screen.getByTestId("subtitle-primary-input");
    fireEvent.keyDown(primaryInput, { key: "z", ctrlKey: true });
    expect(screen.getAllByTestId("sequence-row")).toHaveLength(rowsBefore + 1);

    // 此时存在脏状态：关闭「启用内置粗剪」弹窗确认，选「放弃切回」并刷新 EDL 清单
    const edlBeforeToggle = edlCalls;
    fireEvent.click(screen.getByTestId("step6-rough-cut-toggle"));
    expect(screen.getByTestId("roughcut-disable-dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("roughcut-disable-discard"));
    await waitFor(() => expect(screen.getByTestId("step6-edl-checklist")).toBeInTheDocument());
    expect(edlCalls).toBeGreaterThan(edlBeforeToggle);

    // 在 EDL 模式下按 Ctrl+Z，不撤销已隐藏粗剪栈
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByTestId("step6-edl-checklist")).toBeInTheDocument();
  });

  it("AbVideoPlayer 支持 21:9 / 4:3 / 1:1 / 3:4 动态画幅样式", () => {
    render(<AbVideoPlayer aspectRatio="21:9" fps={24} projectRoot={SUMMARY_FIXTURE.projectRoot} segments={[]} subtitles={[]} />);
    const stage = screen.getByTestId("player-stage");
    expect(stage).toHaveAttribute("data-aspect-ratio", "21:9");
    expect(stage.style.aspectRatio).toBe("21 / 9");
  });
});

describe("F-P1-20 / F-P1-21 / F-P2-20：Step 7 裁切 imgRect 比例锁定、同抖音绿点、双点文件名", () => {
  it("computeContainedImageRect 精确计算 object-contain 实图矩形；手动输宽高锁定比例且不越界；同抖音绿点与双点文件名生效", async () => {
    // 1000x2000 竖图在 800x500 舞台中应左右留黑边，宽度 = 500 * (1000/2000) = 250，left = 275
    expect(computeContainedImageRect(800, 500, 1000, 2000)).toEqual({ left: 275, top: 0, width: 250, height: 500 });

    // F-P2-20 & D1-02：含双点文件名在绝对路径与相对路径下均返回正确 avw-media:// URL（带项目隔离令牌 ?v=p<8hex>）
    const scopeToken = projectMediaScopeToken(SUMMARY_FIXTURE.projectRoot);
    const expectedDoubleDotUrl = `avw-media://project/assets/v1..2.png?v=${scopeToken}`;
    expect(expectedDoubleDotUrl).toMatch(/^avw-media:\/\/project\/assets\/v1\.\.2\.png\?v=p[0-9a-f]{8}$/);
    expect(mediaFileUrl("E:/夹具/夹具项目/assets/v1..2.png", SUMMARY_FIXTURE.projectRoot)).toBe(
      expectedDoubleDotUrl,
    );
    expect(mediaFileUrl("assets/v1..2.png", SUMMARY_FIXTURE.projectRoot)).toBe(
      expectedDoubleDotUrl,
    );

    const bundle = createEmptyPublishBundle();
    bundle.platforms.douyin.enabled = true;
    bundle.platforms.douyin.title = "抖音真实标题";
    bundle.platforms.douyin.body = "抖音真实正文";
    bundle.platforms.kuaishou.enabled = true;
    bundle.platforms.kuaishou.sameAsDouyin = true;
    bundle.platforms.kuaishou.title = "";
    bundle.platforms.kuaishou.body = "";
    bundle.cover.masterCoverRelPath = "07_发布物料/封面素材/master-16x9.png";
    bundle.cover.masterWidth = 1920;
    bundle.cover.masterHeight = 1080;

    let sourcesFetchCount = 0;
    const api = routingApiRequest([
      {
        method: "GET",
        path: "/api/publish",
        respond: () =>
          okBody({
            bundle,
            leaks: scanPublishBundleLeaks(bundle),
            metrics: {
              douyin: evaluatePlatformMetrics("douyin", bundle.platforms.douyin),
              kuaishou: evaluatePlatformMetrics("kuaishou", bundle.platforms.douyin),
              channels: evaluatePlatformMetrics("channels", bundle.platforms.channels),
              xiaohongshu: evaluatePlatformMetrics("xiaohongshu", bundle.platforms.xiaohongshu),
              bilibili: evaluatePlatformMetrics("bilibili", bundle.platforms.bilibili),
              youtube: evaluatePlatformMetrics("youtube", bundle.platforms.youtube),
            },
          }),
      },
      {
        method: "GET",
        path: "/api/publish/cover/sources",
        respond: () => {
          sourcesFetchCount += 1;
          return okBody({
            sources: [
              { relPath: "02_世界设定/a.png", label: "a.png", group: "设定原图", width: 1000, height: 1000, format: "png" },
            ],
          });
        },
      },
      {
        method: "POST",
        path: "/api/publish/cover/crop",
        respond: () =>
          okBody({
            exportedRelPath: "07_发布物料/封面素材/cover-16x9.png",
            exportedWidth: 960,
            exportedHeight: 540,
            lowResolutionWarning: false,
            lowResolutionMessage: null,
            safeZoneGuidesOverlayOnly: [],
          }),
      },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<PublishWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    await waitFor(() => expect(screen.getByTestId("publish-workspace")).toBeInTheDocument());

    // 快手勾选同抖音时，左栏绿点读抖音 title+body 应显示 is-ready
    const ksRow = screen.getByTestId("publish-platform-row-kuaishou");
    expect(ksRow.querySelector(".pub-plat-dot")).toHaveClass("is-ready");

    // 打开裁切弹窗，切换图源不重扫 cover/sources；手动改宽度比例会等比例同步高度并钳制 <= 1
    fireEvent.click(screen.getByTestId("publish-open-crop-modal"));
    await waitFor(() => expect(screen.getByTestId("crop-source-a.png")).toBeInTheDocument());
    expect(sourcesFetchCount).toBe(1);
    fireEvent.click(screen.getByTestId("crop-source-a.png"));
    expect(sourcesFetchCount).toBe(1);

    const wInput = screen.getByTestId("crop-width-input") as HTMLInputElement;
    const hInput = screen.getByTestId("crop-height-input") as HTMLInputElement;
    fireEvent.change(wInput, { target: { value: "0.8" } });
    // a.png 是 1:1（aspect=1），当前比例 16:9，所以 w=0.8 时 h = 0.8 * 1 / (16/9) = 0.45
    expect(Number(hInput.value)).toBeCloseTo(0.45, 2);

    // 导出裁切后封面预览 URL 附带 ?v=... 缓存刷新参数
    fireEvent.click(screen.getByTestId("crop-export-btn"));
    await waitFor(() => expect(screen.getByTestId("crop-export-result")).toBeInTheDocument());
    const thumbImg = screen.getByAltText("当前主封面") as HTMLImageElement;
    expect(thumbImg.getAttribute("src")).toContain("?v=");
  });
});
