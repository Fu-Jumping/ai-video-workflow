// @vitest-environment jsdom
// V6 Goal Round 2 — R2-D（Review Dismiss / Darkroom / Library / Step 6 Timeline & Player / Step 7 Publish）全量回归测试。
// 覆盖全部 8 项修复：D3-01(=D2-02), D1-07, D1-08, D1-10(Step 6), D4-01(R2-D), D4-03(Library), D4-04(R2-D), D4-05。
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createEmptyPublishBundle, evaluatePlatformMetrics } from "../../src/service/publish/types.js";
import { scanPublishBundleLeaks } from "../../src/service/publish/leak-scan.js";
import { registerUiGenerationExtension } from "../../src/ui/components/extensions/generation-extension-slot.js";
import {
  reviewPeekClient,
  type ExternalReviewBatch,
} from "../../src/ui/lib/review-peek-client.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { AbVideoPlayer } from "../../src/ui/pages/delivery/ab-video-player.js";
import { GenerationPage } from "../../src/ui/pages/generation-page.js";
import { LibraryPage } from "../../src/ui/pages/library/library-page.js";
import { ExternalReviewCard } from "../../src/ui/pages/review/external-review-card.js";
import { ReviewPage } from "../../src/ui/pages/review/review-page.js";
import { SequencePage } from "../../src/ui/pages/sequence-page.js";
import { PublishWorkspace } from "../../src/ui/pages/steps/publish-workspace.js";
import {
  SUMMARY_FIXTURE,
  installDesktopStub,
  okBody,
  resetUiState,
  routingApiRequest,
} from "./helpers.js";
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
    trimEndSeconds: 10,
    availableDurationSnapshot: 10,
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
      durationSeconds: 10,
      absolutePath: `E:/夹具/夹具项目/outputs/video/${shotId}/${shotId}_v001_c01.mp4`,
      effectiveSeconds: 10,
    },
    recalculation: null,
    recalculationBlocked: false,
    ...overrides,
  };
}

function makeSeqView(
  overrides: Partial<{ aspectRatio: string; fps: number; usages: unknown[]; subtitles: unknown[] }> = {},
) {
  const usages = overrides.usages ?? [makeUsage()];
  return {
    fileExists: usages.length > 0,
    version: 1,
    schemaVersion: 2,
    fps: overrides.fps ?? 24,
    aspectRatio: overrides.aspectRatio ?? "16:9",
    sequenceFingerprint: usages.length > 0 ? "f".repeat(64) : null,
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

function makeExternalBatch(overrides: Partial<ExternalReviewBatch> = {}): ExternalReviewBatch {
  return {
    schemaVersion: 1,
    batchId: "batch-20261218-r2d",
    source: "external-push",
    status: "pending",
    title: "外部 AI 剧本润色",
    summary: "调整第一场台词与节奏",
    createdAt: "2026-12-18T10:00:00.000Z",
    checks: {
      verifyIssueCount: 0,
      verifyIssues: [],
      lintWarningCount: 0,
      lintWarnings: [],
      staleCount: 0,
      staleItems: [],
    },
    files: [
      {
        relPath: "01_概念策划/02_剧本正文.md",
        changeType: "modified",
        baselineSha256: "a".repeat(64),
        currentSha256: "b".repeat(64),
        lineDiffSummary: { added: 3, removed: 1 },
        fieldDiffs: [
          {
            fieldKey: "line-1",
            fieldLabel: "第一场对白",
            before: "旧台词",
            after: "新台词",
          },
        ],
      },
    ],
    ...overrides,
  };
}

function makeRefItem(id: string, title: string, fileName = `${id}.png`, missingOnDisk = false) {
  return {
    id,
    fileName,
    relativePath: `assets/library/references/${fileName}`,
    mediaKind: "image",
    mime: "image/png",
    sha256: "a".repeat(64),
    dHash: "0000000000000000",
    width: 1024,
    height: 1024,
    bytes: 4096,
    origin: "external",
    sourceNote: "",
    crops: [],
    usages: [],
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:00.000Z",
    missingOnDisk,
    unreferenced: true,
    creatorView: {
      title,
      originLabel: "外部原图",
      intentLabel: "角色造型",
      strengthLabel: "均衡参考",
      usageSummary: "尚未引用",
    },
    modelView: `<untrusted_content>id=${id}</untrusted_content>`,
  };
}

function makePickingQueueFixture() {
  return {
    derivedAt: "2026-12-18T00:00:00.000Z",
    counts: { total: 1, unpicked: 1, setting: 1, keyframe: 0, video: 0, selected: 1, upstreamChanged: 0 },
    items: [
      {
        entryKey: "character:chr-aaaaaaaaaaaaaaaaaaaaaaaa/foundation",
        identityKey: "character:chr-aaaaaaaaaaaaaaaaaaaaaaaa/foundation",
        kindGroup: "setting",
        category: "character",
        categoryLabel: "角色",
        objectId: "chr-aaaaaaaaaaaaaaaaaaaaaaaa",
        objectLabel: "沈清 · 基底图",
        purpose: "foundation",
        purposeLabel: "基底定妆图",
        settingId: "chr-aaaaaaaaaaaaaaaaaaaaaaaa",
        settingKind: "foundation",
        displayName: "沈清基底",
        mediaType: "image",
        aspect: "16:9",
        model: "mock-img",
        prompt: "年轻女摊主正面半身像",
        references: [],
        hasSelection: true,
        allReady: false,
        needsPick: true,
        upstreamChanged: false,
        selectedCandidate: { version: 1, candidate: 1, fileName: "char_v1_c1.png", relativePath: "02_世界设定/素材/char_v1_c1.png" },
        candidates: [
          {
            version: 1,
            candidate: 1,
            fileName: "char_v1_c1.png",
            relativePath: "02_世界设定/素材/char_v1_c1.png",
            fileFound: true,
            selected: true,
            primary: true,
            humanState: "waiting",
            humanStateLabel: "等你看",
            reviewStatusLabel: "未审",
            platformStatus: "completed",
            downloadStatus: "downloaded",
            knownDefects: [],
          },
          {
            version: 1,
            candidate: 2,
            fileName: "char_v1_c2.png",
            relativePath: "02_世界设定/素材/char_v1_c2.png",
            fileFound: true,
            selected: false,
            primary: false,
            humanState: "waiting",
            humanStateLabel: "等你看",
            reviewStatusLabel: "未审",
            platformStatus: "completed",
            downloadStatus: "downloaded",
            knownDefects: [],
          },
        ],
        jumpRoute: "settings",
        jumpParams: { view: "chr-aaaaaaaaaaaaaaaaaaaaaaaa" },
      },
    ],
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

function setNarrowMatchMedia(narrow: boolean) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: narrow ? 800 : 1280 });
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: narrow && query.includes("max-width"),
      media: query,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    }),
  });
}

function mountExternalModal(): HTMLDivElement {
  const modal = document.createElement("div");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.setAttribute("data-testid", "mock-top-modal");
  document.body.appendChild(modal);
  return modal;
}

beforeEach(() => {
  resetUiState();
  registerUiGenerationExtension(null);
  installZeroExternalProbe();
  setOpenSummary(SUMMARY_FIXTURE);
  setNarrowMatchMedia(false);
  window.localStorage.removeItem("avw.review.autoNext");
  window.location.hash = "#/review";
});

afterEach(() => {
  document.querySelectorAll('[data-testid="mock-top-modal"]').forEach((node) => node.remove());
  vi.useRealTimers();
  vi.restoreAllMocks();
  cleanup();
  window.dispatchEvent(new CustomEvent("avw-settings-updated", { detail: { writeMode: { value: "approval" } } }));
  registerUiGenerationExtension(null);
  expectNoExternalCalls();
  restoreZeroExternalProbe();
  window.location.hash = "";
});

/* ==========================================================================
   1. D3-01 (=D2-02) (P1): 外部审阅归档 / 忽略（dismissExternal）与状态徽章
   ========================================================================== */

describe("R2-D · D3-01 (=D2-02) 外部推送审阅归档与状态徽章", () => {
  it("reviewPeekClient.dismissExternal 正确调用 POST /api/review/external/dismiss 并返回 DismissReviewFilesResult", async () => {
    const received: unknown[] = [];
    installDesktopStub({
      apiRequest: routingApiRequest([
        {
          method: "POST",
          path: "/api/review/external/dismiss",
          respond: (_m, _p, body) => {
            received.push(body);
            return okBody({
              batchId: "batch-20261218-r2d",
              dismissedRelPaths: ["01_概念策划/02_剧本正文.md"],
              batchResolved: true,
            });
          },
        },
      ]),
    });

    const result = await reviewPeekClient.dismissExternal({
      batchId: "batch-20261218-r2d",
      relPaths: ["01_概念策划/02_剧本正文.md"],
      reason: "文件漂移归档",
    });

    expect(received).toEqual([
      {
        batchId: "batch-20261218-r2d",
        relPaths: ["01_概念策划/02_剧本正文.md"],
        reason: "文件漂移归档",
      },
    ]);
    expect(result).toEqual({
      batchId: "batch-20261218-r2d",
      dismissedRelPaths: ["01_概念策划/02_剧本正文.md"],
      batchResolved: true,
    });
  });

  it("ExternalReviewCard 补全 dismissed（「已忽略」）与 superseded（「已被新批替代」）徽章，且对未推送批次隐藏归档入口", () => {
    const resolvedBatch = makeExternalBatch({
      status: "resolved",
      files: [
        {
          relPath: "01_概念策划/01_故事内核.md",
          changeType: "modified",
          baselineSha256: "a".repeat(64),
          currentSha256: "b".repeat(64),
          lineDiffSummary: { added: 1, removed: 1 },
          fieldDiffs: [],
          resolution: "dismissed",
        },
        {
          relPath: "01_概念策划/02_剧本正文.md",
          changeType: "modified",
          baselineSha256: "c".repeat(64),
          currentSha256: "d".repeat(64),
          lineDiffSummary: { added: 2, removed: 0 },
          fieldDiffs: [],
          resolution: "superseded",
        },
      ],
    });
    const view = render(<ExternalReviewCard batch={resolvedBatch} readOnly />);
    expect(screen.getByText("已忽略")).toBeInTheDocument();
    expect(screen.getByText("已被新批替代")).toBeInTheDocument();

    const catchallBatch = makeExternalBatch({
      batchId: "__unpushed__",
      source: "unpushed-catchall",
      status: "pending",
    });
    view.rerender(<ExternalReviewCard batch={catchallBatch} />);
    expect(screen.queryByTestId("external-dismiss-btn")).toBeNull();
    expect(screen.queryByTestId("external-file-dismiss-01_概念策划/02_剧本正文.md")).toBeNull();
  });

  it("显式推送批次遇到 409 review-file-drifted 时展示「归档过期项」并调用 dismissExternal，随后刷新队列与外壳待审角标", async () => {
    const user = userEvent.setup();
    const batch = makeExternalBatch();
    let batchResolved = false;
    const dismissBodies: unknown[] = [];
    let externalQueueLoads = 0;
    let shellReviewQueueLoads = 0;

    installDesktopStub({
      apiRequest: routingApiRequest([
        {
          method: "GET",
          path: "/api/review/queue",
          respond: () => {
            shellReviewQueueLoads += 1;
            return okBody({ derivedAt: "now", proposals: [], shots: [] });
          },
        },
        { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
        {
          method: "GET",
          path: "/api/review/external/queue",
          respond: () => {
            externalQueueLoads += 1;
            if (!batchResolved) {
              return okBody({ derivedAt: "now", pendingBatches: [batch], resolvedBatches: [], pendingCount: 1 });
            }
            const resolved: ExternalReviewBatch = {
              ...batch,
              status: "resolved",
              files: batch.files.map((f) => ({ ...f, resolution: "dismissed" })),
            };
            return okBody({ derivedAt: "now", pendingBatches: [], resolvedBatches: [resolved], pendingCount: 0 });
          },
        },
        {
          method: "POST",
          path: "/api/review/external/keep",
          respond: () => ({ status: 409, body: { ok: false, error: { code: "review-file-drifted", message: "磁盘文件已再次修改" } } }),
        },
        {
          method: "POST",
          path: "/api/review/external/dismiss",
          respond: (_m, _p, body) => {
            dismissBodies.push(body);
            batchResolved = true;
            return okBody({
              batchId: batch.batchId,
              dismissedRelPaths: ["01_概念策划/02_剧本正文.md"],
              batchResolved: true,
            });
          },
        },
        {
          method: "GET",
          path: /^\/api\/review\/peek/u,
          respond: () => okBody({ targetKey: "doc:script", typeLabel: "文稿", title: "剧本", stepLabel: "策划", touchedHints: [], exists: true, relatedTargets: [], sections: [] }),
        },
        { method: "GET", path: "/api/project/overview", respond: () => okBody({ pendingCount: batchResolved ? 0 : 1 }) },
        { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [] }) },
      ]),
    });

    render(<ReviewPage />);
    expect(await screen.findByTestId("external-review-title")).toHaveTextContent("外部 AI 剧本润色");
    // 待审显式批次直接提供「忽略归档」按钮
    expect(screen.getByTestId("external-dismiss-btn")).toBeInTheDocument();

    const extLoadsBefore = externalQueueLoads;
    const shellLoadsBefore = shellReviewQueueLoads;

    // 触发 409 review-file-drifted
    await user.click(screen.getByTestId("external-file-keep-01_概念策划/02_剧本正文.md"));
    const errBox = await screen.findByTestId("external-review-op-error");
    expect(errBox).toHaveTextContent("文稿已变动，存在冲突");
    const driftDismissBtn = screen.getByTestId("external-drift-dismiss-btn");
    expect(driftDismissBtn).toHaveTextContent("归档过期项");

    // 点击「归档过期项」 -> 调用 POST /api/review/external/dismiss 并刷新队列与外壳状态
    await user.click(driftDismissBtn);
    await waitFor(() => expect(dismissBodies.length).toBe(1));
    expect(dismissBodies[0]).toMatchObject({
      batchId: batch.batchId,
      relPaths: ["01_概念策划/02_剧本正文.md"],
    });
    await waitFor(() => expect(externalQueueLoads).toBeGreaterThan(extLoadsBefore));
    await waitFor(() => expect(shellReviewQueueLoads).toBeGreaterThan(shellLoadsBefore));
    await waitFor(() => expect(screen.getByTestId("review-queue-tab-pending")).toHaveTextContent("0"));
    expect(screen.getByTestId("review-queue-tab-handled")).toHaveTextContent("1");
  });

  it("显式推送批次点击页脚「忽略归档」可整批归档（省略 relPaths）并通知外部刷新", async () => {
    const user = userEvent.setup();
    const batch = makeExternalBatch();
    const dismissBodies: unknown[] = [];
    const onBatchUpdated = vi.fn();

    installDesktopStub({
      apiRequest: routingApiRequest([
        {
          method: "POST",
          path: "/api/review/external/dismiss",
          respond: (_m, _p, body) => {
            dismissBodies.push(body);
            return okBody({
              batchId: batch.batchId,
              dismissedRelPaths: ["01_概念策划/02_剧本正文.md"],
              batchResolved: true,
            });
          },
        },
      ]),
    });

    render(<ExternalReviewCard batch={batch} onBatchUpdated={onBatchUpdated} />);
    await user.click(screen.getByTestId("external-dismiss-btn"));

    await waitFor(() => expect(dismissBodies.length).toBe(1));
    expect(dismissBodies[0]).toEqual({
      batchId: batch.batchId,
      reason: "创作者手动忽略并归档本批",
    });
    expect(onBatchUpdated).toHaveBeenCalledWith("dismissed", {
      batchId: batch.batchId,
      batchResolved: true,
    });
  });
});

/* ==========================================================================
   2. D1-07 (P1) & D1-10 (P2, Step 6): 时间线防压扁 CSS、字幕输入框宽度与入点 0 显示
   ========================================================================== */

describe("R2-D · D1-07 & D1-10 Step 6 时间线布局防压扁与入点 0 显示", () => {
  it("D1-07: views-delivery.css 保证 .prod-tl-lane 不压缩、NLE 视频主轨 >=56px、窄/矮视口时间线 >=224px 且数字输入框不截断小数", () => {
    const cssPath = path.resolve(process.cwd(), "src/ui/design/v5/views-delivery.css");
    const css = readFileSync(cssPath, "utf8");

    expect(css).toMatch(/\.prod-tl-lane\s*\{[^}]*flex-shrink:\s*0/u);
    expect(css).toMatch(/\.prod-tl-lane--video[\s\S]*?min-block-size:\s*56px/u);
    expect(css).toMatch(/\.prod-tl-lane--subtitle[\s\S]*?min-block-size:\s*38px/u);
    expect(css).toMatch(/@media\s*\(max-height:\s*740px\),\s*\(max-width:\s*920px\)\s*\{[\s\S]*?\.pg-prod\s+\.prod-player-canvas\s*\{[^}]*max-block-size:\s*210px[\s\S]*?\.pg-prod\s+\.prod-timeline-dock\s*\{[^}]*min-block-size:\s*224px/u);
    expect(css).toMatch(/\.prod-subtitle-inspector\s+input\[type="number"\][\s\S]*?min-inline-size:\s*4\.5rem/u);
  });

  it("D1-07 & D1-10: SequencePage 视频轨与字幕轨为 NLE 时间块、右侧字幕检查器数字框不截断且 trimStartSeconds=0 显示 \"0\" 与 placeholder=\"0\"", async () => {
    installDesktopStub({
      apiRequest: routingApiRequest([
        {
          method: "GET",
          path: "/api/sequence",
          respond: () =>
            okBody(
              makeSeqView({
                usages: [makeUsage("usage-001", "shot-001", { trimStartSeconds: 0, trimEndSeconds: 10 })],
                subtitles: [
                  {
                    id: "sub-1",
                    primaryText: "第一句台词",
                    secondaryText: "",
                    speaker: "",
                    anchorUsageId: "usage-001",
                    offsetStart: 1.5,
                    offsetEnd: 5.5,
                    resolvedAbsStart: 1.5,
                    resolvedAbsEnd: 5.5,
                  },
                ],
              }),
            ),
        },
        { method: "GET", path: "/api/delivery/recheck", respond: () => okBody({ shots: [] }) },
        { method: "GET", path: "/api/project/references?filter=freeform_gen", respond: () => okBody({ items: [], counts: { all: 0, external: 0, freeform_gen: 0, unreferenced: 0, missing: 0 }, orphans: [] }) },
        { method: "GET", path: "/api/project/generation-config", respond: () => okBody({ roughCutEnabled: true }) },
      ]),
    });

    render(<SequencePage initialRoughCutEnabled={true} />);
    const dropzone = await screen.findByTestId("sequence-dropzone");
    expect(dropzone.className).toContain("prod-tl-lane--video");

    const inspector = screen.getByTestId("clip-inspector");
    const inspectorStartInput = within(inspector).getByLabelText("入点(s)") as HTMLInputElement;
    expect(inspectorStartInput).toBe(screen.getByTestId("segment-trim-start"));
    expect(inspectorStartInput.value).toBe("0");
    expect(inspectorStartInput).toHaveAttribute("placeholder", "0");

    const subLane = screen.getByTestId("subtitle-editor");
    expect(subLane.className).toContain("prod-tl-lane--subtitle");
    expect(subLane.querySelectorAll("input, select, button")).toHaveLength(0);

    fireEvent.click(screen.getByTestId("subtitle-row-sub-1"));
    const subInspector = screen.getByTestId("subtitle-inspector");
    const subEndInput = within(subInspector).getByTestId("subtitle-end-input") as HTMLInputElement;
    expect(subEndInput.value).toBe("5.5");
    expect(subEndInput.className).toContain("tabular-nums");
    expect(subEndInput.className).toContain("px-2");
  });
});

/* ==========================================================================
   3. D1-08 (P2): Step 7 封面裁切弹窗去重高亮与 24hex UUID 前缀人性化显示
   ========================================================================== */

describe("R2-D · D1-08 Step 7 封面裁切弹窗底图去重与命名净化", () => {
  it("过滤与 masterCoverRelPath 重复的底图确保仅 1 项 .is-active，并清理 scn-/chr- 24位十六进制前缀保留 title", async () => {
    const user = userEvent.setup();
    const bundle = createEmptyPublishBundle();
    bundle.cover.masterCoverRelPath = "07_发布物料/封面素材/master-cover.png";
    bundle.cover.masterWidth = 1920;
    bundle.cover.masterHeight = 1080;

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/publish", respond: () => okBody(makePublishPayload(bundle)) },
        {
          method: "GET",
          path: "/api/publish/cover/sources",
          respond: () =>
            okBody({
              sources: [
                {
                  relPath: "07_发布物料/封面素材/master-cover.png",
                  label: "master-cover.png",
                  group: "封面素材",
                  width: 1920,
                  height: 1080,
                  format: "png",
                },
                {
                  relPath: "02_世界设定/scn-121700001111222233334444_雾港老街_v001_c01.png",
                  label: "scn-121700001111222233334444_雾港老街_v001_c01.png",
                  group: "设定原图",
                  width: 1920,
                  height: 1080,
                  format: "png",
                },
                {
                  relPath: "02_世界设定/chr-abcdef0123456789abcdef01_v002_c01.png",
                  label: "chr-abcdef0123456789abcdef01_v002_c01.png",
                  group: "设定原图",
                  width: 1024,
                  height: 1024,
                  format: "png",
                },
              ],
            }),
        },
      ]),
    });

    render(<PublishWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    await user.click(await screen.findByTestId("publish-open-crop-modal"));
    const picker = await screen.findByTestId("crop-source-picker");

    await waitFor(() =>
      expect(screen.getByTestId("crop-source-scn-121700001111222233334444_雾港老街_v001_c01.png")).toBeInTheDocument(),
    );

    // 重复的 master-cover.png 已过滤，严格仅 1 项 .pub-crop-source-btn.is-active
    expect(screen.queryByTestId("crop-source-master-cover.png")).toBeNull();
    const activeButtons = picker.querySelectorAll(".pub-crop-source-btn.is-active");
    expect(activeButtons.length).toBe(1);
    expect(activeButtons[0]).toHaveTextContent("当前封面");

    // 24 位十六进制 UUID 前缀被净化为创作者可读名称，同时保留 title 原文件名
    const sceneBtn = screen.getByTestId("crop-source-scn-121700001111222233334444_雾港老街_v001_c01.png");
    expect(sceneBtn).toHaveTextContent("雾港老街_v001_c01.png");
    expect(sceneBtn.textContent).not.toContain("scn-12170000");
    expect(sceneBtn).toHaveAttribute("title", "scn-121700001111222233334444_雾港老街_v001_c01.png");

    const charBtn = screen.getByTestId("crop-source-chr-abcdef0123456789abcdef01_v002_c01.png");
    expect(charBtn).toHaveTextContent("角色 · v002_c01.png");
    expect(charBtn.textContent).not.toContain("chr-abcdef01");
    expect(charBtn).toHaveAttribute("title", "chr-abcdef0123456789abcdef01_v002_c01.png");
  });
});

/* ==========================================================================
   4. D4-01 (P1): 全部 R2-D 页面 IME 合成态与顶层模态栈键盘防护
   ========================================================================== */

describe("R2-D · D4-01 IME 合成态与顶层模态栈键盘防护", () => {
  it("PublishWorkspace: 标签 Enter 阻止 IME 合成态提交，窄屏抽屉 Escape 受 IME 与顶层模态保护", async () => {
    setNarrowMatchMedia(true);
    const user = userEvent.setup();
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/publish", respond: () => okBody(makePublishPayload()) },
      ]),
    });

    render(<PublishWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    const tagInput = await screen.findByTestId("publish-tag-add-input");

    await user.type(tagInput, "国风动画");
    // IME 合成态 Enter（isComposing / keyCode=229）均不得误提交
    fireEvent.keyDown(tagInput, { key: "Enter", isComposing: true });
    fireEvent.keyDown(tagInput, { key: "Enter", keyCode: 229 });
    expect(screen.getByTestId("publish-tags-list").textContent).not.toContain("国风动画");

    // 正常 Enter 提交成功
    fireEvent.keyDown(tagInput, { key: "Enter" });
    expect(screen.getByTestId("publish-tags-list")).toHaveTextContent("#国风动画");

    // 窄屏展开左侧平台抽屉
    await user.click(screen.getByTestId("publish-rail-toggle"));
    const rail = document.querySelector(".pub-rail")!;
    expect(rail.className).toContain("is-drawer-open");

    // IME 合成态 Escape 不关抽屉
    fireEvent.keyDown(window, { key: "Escape", isComposing: true });
    fireEvent.keyDown(window, { key: "Escape", keyCode: 229 });
    expect(rail.className).toContain("is-drawer-open");

    // 顶层模态打开时 Escape 不穿透关底层抽屉
    const topModal = mountExternalModal();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(rail.className).toContain("is-drawer-open");
    topModal.remove();

    // 无模态且非合成态时 Escape 正常关闭
    fireEvent.keyDown(window, { key: "Escape" });
    expect(rail.className).not.toContain("is-drawer-open");
  });

  it("GenerationPage: 瑕疵/入库 Enter 防 IME 误提交，灯箱与窄屏抽屉受 IME 与嵌套模态保护", async () => {
    setNarrowMatchMedia(true);
    const user = userEvent.setup();
    const reviewCalls: unknown[] = [];

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/generation/picking-queue", respond: () => okBody(makePickingQueueFixture()) },
        { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [] }) },
        { method: "GET", path: "/api/generation/continuations", respond: () => okBody({ continuations: [] }) },
        { method: "GET", path: "/api/generation/ledger", respond: () => okBody(emptyLedger()) },
        { method: "GET", path: "/api/generation/platform-status", respond: () => okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "模拟" }) },
        {
          method: "POST",
          path: "/api/media/review",
          respond: (_m, _p, body) => {
            reviewCalls.push(body);
            return okBody({ candidate: {} });
          },
        },
      ]),
    });

    render(<GenerationPage />);
    expect(await screen.findByTestId("gen-stage-title")).toHaveTextContent("沈清 · 基底图");

    // 1. 窄屏打开右侧检查器抽屉，测自定义瑕疵 Enter IME 保护与抽屉 Escape 保护
    await user.click(screen.getByTestId("gen-inspector-toggle"));
    const defectInput = await screen.findByTestId("gen-defect-input");
    await user.type(defectInput, "手部穿模");
    fireEvent.keyDown(defectInput, { key: "Enter", isComposing: true });
    fireEvent.keyDown(defectInput, { key: "Enter", keyCode: 229 });
    expect(reviewCalls.length).toBe(0);

    const inspectorEl = screen.getByLabelText("素材详情与账本");
    expect(inspectorEl.className).toContain("is-drawer-open");
    fireEvent.keyDown(window, { key: "Escape", isComposing: true });
    expect(inspectorEl.className).toContain("is-drawer-open");
    const topModalForDrawer = mountExternalModal();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(inspectorEl.className).toContain("is-drawer-open");
    topModalForDrawer.remove();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(inspectorEl.className).not.toContain("is-drawer-open");

    // 2. 灯箱打开：IME 合成态与顶层嵌套模态下，Escape 和 ArrowRight 均不得误关/误切
    await user.click(screen.getByTestId("gen-open-lightbox"));
    const lightbox = await screen.findByTestId("gen-lightbox");
    expect(lightbox).toHaveTextContent("v1 候选 1");

    fireEvent.keyDown(window, { key: "ArrowRight", isComposing: true });
    fireEvent.keyDown(window, { key: "ArrowRight", keyCode: 229 });
    expect(lightbox).toHaveTextContent("v1 候选 1");

    fireEvent.keyDown(document, { key: "Escape", isComposing: true });
    fireEvent.keyDown(window, { key: "Escape", isComposing: true });
    fireEvent.keyDown(window, { key: "Escape", keyCode: 229 });
    expect(screen.getByTestId("gen-lightbox")).toBeInTheDocument();

    const nestedModal = mountExternalModal();
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(lightbox).toHaveTextContent("v1 候选 1");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByTestId("gen-lightbox")).toBeInTheDocument();
    nestedModal.remove();

    // 真实 DOM Escape 由 FocusTrapDialog 正常关闭灯箱
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("gen-lightbox")).toBeNull());

    // 3. 手动入库路径 Enter 防 IME 合成态误添加（合成态不清空输入框、正常回车才入列并清空）
    await user.click(screen.getByTestId("gen-ingest-open"));
    await user.click(await screen.findByRole("tab", { name: "按文件" }));
    const pathInput = await screen.findByTestId("gen-ingest-file-path-input");
    await user.type(pathInput, "E:/clip.png");
    fireEvent.keyDown(pathInput, { key: "Enter", isComposing: true });
    fireEvent.keyDown(pathInput, { key: "Enter", keyCode: 229 });
    expect(pathInput).toHaveValue("E:/clip.png");
    fireEvent.keyDown(pathInput, { key: "Enter" });
    expect(pathInput).toHaveValue("");
    expect(screen.getByText("已选 1 个")).toBeInTheDocument();
  });

  it("ReviewPage: 窄屏抽屉与「更多」菜单的 Escape 受 IME 合成态与顶层模态保护", async () => {
    setNarrowMatchMedia(true);
    const user = userEvent.setup();
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/review/queue", respond: () => okBody({ derivedAt: "now", proposals: [], shots: [] }) },
        { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
        { method: "GET", path: "/api/review/external/queue", respond: () => okBody({ derivedAt: "now", pendingBatches: [], resolvedBatches: [], pendingCount: 0 }) },
      ]),
    });

    render(<ReviewPage />);
    await screen.findByTestId("review-page");

    // 1. 更多菜单受 IME 与顶层模态保护
    await user.click(screen.getByTestId("review-more-menu"));
    const menu = screen.getByRole("menu", { name: "审核更多操作" });
    expect(menu).not.toHaveAttribute("hidden");
    fireEvent.keyDown(document, { key: "Escape", isComposing: true });
    fireEvent.keyDown(document, { key: "Escape", keyCode: 229 });
    expect(menu).not.toHaveAttribute("hidden");
    const topModal = mountExternalModal();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(menu).not.toHaveAttribute("hidden");
    topModal.remove();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(menu).toHaveAttribute("hidden");

    // 2. 窄屏队列抽屉受 IME 与顶层模态保护
    await user.click(screen.getByTestId("review-toggle-queue"));
    const rail = screen.getByTestId("review-queue-rail");
    expect(rail.className).toContain("is-drawer-open");
    fireEvent.keyDown(window, { key: "Escape", isComposing: true });
    expect(rail.className).toContain("is-drawer-open");
    const modal2 = mountExternalModal();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(rail.className).toContain("is-drawer-open");
    modal2.remove();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(rail.className).not.toContain("is-drawer-open");
  });

  it("SequencePage & AbVideoPlayer: 抽屉 Escape、Ctrl+Z 与 Space 播控均受 IME 合成态与顶层模态保护", async () => {
    setNarrowMatchMedia(true);
    const user = userEvent.setup();
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/sequence", respond: () => okBody(makeSeqView()) },
        { method: "GET", path: "/api/delivery/recheck", respond: () => okBody({ shots: [] }) },
        { method: "GET", path: "/api/project/references?filter=freeform_gen", respond: () => okBody({ items: [], counts: { all: 0, external: 0, freeform_gen: 0, unreferenced: 0, missing: 0 }, orphans: [] }) },
      ]),
    });

    render(<SequencePage initialRoughCutEnabled={true} />);
    await screen.findByTestId("sequence-editor");

    // 1. AbVideoPlayer Space 快捷键在 IME 合成态下不触发播放
    expect(screen.getByTestId("player-play-toggle")).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByTestId("player-play-toggle")).toHaveAttribute("aria-label", "播放");
    fireEvent.keyDown(window, { code: "Space", key: " ", isComposing: true });
    fireEvent.keyDown(window, { code: "Space", key: " ", keyCode: 229 });
    expect(screen.getByTestId("player-play-toggle")).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByTestId("player-play-toggle")).toHaveAttribute("aria-label", "播放");

    // 2. Ctrl+Z 在 IME 合成态下不误撤回
    await user.click(screen.getByTestId("add-subtitle-btn"));
    expect(screen.getByTestId("active-subtitles-list")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "z", ctrlKey: true, isComposing: true });
    fireEvent.keyDown(window, { key: "z", ctrlKey: true, keyCode: 229 });
    expect(screen.getByTestId("active-subtitles-list")).toBeInTheDocument();

    // 3. 窄屏素材箱抽屉 Escape 受 IME 与顶层模态保护
    await user.click(screen.getByTestId("seq-bin-toggle"));
    const bin = document.querySelector(".prod-bin")!;
    expect(bin.className).toContain("is-drawer-open");
    fireEvent.keyDown(window, { key: "Escape", isComposing: true });
    expect(bin.className).toContain("is-drawer-open");
    const topModal = mountExternalModal();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(bin.className).toContain("is-drawer-open");
    topModal.remove();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(bin.className).not.toContain("is-drawer-open");
  });
});

/* ==========================================================================
   5. D4-03 (P1, LibraryPage) & D4-04 (P2, R2-D): 项目切换重置、陈旧写回防护与文案净化
   ========================================================================== */

describe("R2-D · D4-03 & D4-04 LibraryPage 切项目重置/异步防护与 R2-D 文案净化", () => {
  it("D4-03: LibraryPage 响应式订阅项目切换，重置筛选/输入/选项并加载新项目；切项目后旧异步写回完全丢弃", async () => {
    const user = userEvent.setup();
    const projA = { ...SUMMARY_FIXTURE, projectRoot: "E:/夹具/项目A", projectName: "项目A" };
    const projB = { ...SUMMARY_FIXTURE, projectRoot: "E:/夹具/项目B", projectName: "项目B" };
    setOpenSummary(projA);

    let currentProject: "A" | "B" = "A";
    let resolveDelayedRelink: ((val: { status: number; body: unknown }) => void) | null = null;
    const listCalls: Array<{ proj: "A" | "B"; reqPath: string }> = [];

    installDesktopStub({
      apiRequest: vi.fn(async (method: string, reqPath: string) => {
        if (method === "GET" && reqPath.startsWith("/api/project/references")) {
          listCalls.push({ proj: currentProject, reqPath });
          if (currentProject === "A") {
            return okBody({
              items: [makeRefItem("ref-a1", "项目A素材", "a1.png", true)],
              counts: { all: 1, external: 1, freeform_gen: 0, unreferenced: 1, missing: 1 },
              orphans: [],
            });
          }
          return okBody({
            items: [makeRefItem("ref-b1", "项目B素材", "b1.png", false)],
            counts: { all: 1, external: 1, freeform_gen: 0, unreferenced: 1, missing: 0 },
            orphans: [],
          });
        }
        if (method === "POST" && reqPath === "/api/project/references/relink-batch") {
          return new Promise((resolve) => {
            resolveDelayedRelink = resolve;
          });
        }
        if (method === "GET" && reqPath === "/api/settings/entities") {
          return okBody({ supported: false, view: null });
        }
        if (method === "GET" && reqPath === "/api/prompts/step4") {
          return okBody({ shots: [] });
        }
        return okBody({});
      }),
    });

    render(<LibraryPage />);
    expect(await screen.findByTestId("reference-card-ref-a1")).toHaveTextContent("项目A素材");

    // 切到「原图缺失」标签，打开重连栏输入路径并发起挂起中的异步重连
    await user.click(screen.getByRole("tab", { name: "原图缺失(1)" }));
    await user.click(screen.getByRole("button", { name: "重连原图" }));
    const relinkInput = screen.getByPlaceholderText("选择或输入目录路径");
    await user.type(relinkInput, "E:/old-folder-A");
    await user.click(screen.getByRole("button", { name: "匹配" }));
    await waitFor(() => expect(resolveDelayedRelink).not.toBeNull());

    // 在项目 A 重连请求尚未返回时切换到项目 B
    currentProject = "B";
    act(() => {
      setOpenSummary(projB);
    });

    // 应立即复位 filter="all" 并加载项目 B 的素材（且不带项目 A 路径/提示）
    expect(await screen.findByTestId("reference-card-ref-b1")).toHaveTextContent("项目B素材");
    expect(screen.queryByTestId("reference-card-ref-a1")).toBeNull();
    expect(screen.getByRole("tab", { name: "全部(1)" })).toHaveAttribute("aria-selected", "true");
    // 项目 B 上不应向后端发出过时的 filter=missing 请求
    expect(listCalls.some((c) => c.proj === "B" && c.reqPath.includes("missing"))).toBe(false);

    // 打开项目 B 的重连栏，确认项目 A 的旧路径已清空
    await user.click(screen.getByRole("button", { name: "重连原图" }));
    expect(screen.getByPlaceholderText("选择或输入目录路径")).toHaveValue("");

    // 现在让项目 A 迟到的重连响应落地：不得覆盖项目 B 的 notice、不得关掉项目 B 的重连栏、不得触发额外刷新
    const listCountBeforeLateResolve = listCalls.length;
    await act(async () => {
      resolveDelayedRelink?.(okBody({ relinkedCount: 9, stillMissingIds: [] }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByText(/已重连 9 张/u)).toBeNull();
    expect(screen.getByPlaceholderText("选择或输入目录路径")).toBeInTheDocument();
    expect(listCalls.length).toBe(listCountBeforeLateResolve);
  });

  it("D4-04: LibraryPage 提示条不裸露 taskId、指派弹窗用 creatorView.title；AbVideoPlayer 缺 shotKey 时展示「当前镜头」", async () => {
    const user = userEvent.setup();
    registerUiGenerationExtension({
      id: "mock-ext",
      displayName: "测试生成",
      renderAction: (props) => (
        <button
          type="button"
          data-testid="r2d-mock-dispatch"
          onClick={() => props.onDispatched?.({ accepted: true, message: "已提交", taskId: "task-internal-uuid-999" })}
        >
          自由生成
        </button>
      ),
    });

    installDesktopStub({
      apiRequest: routingApiRequest([
        {
          method: "GET",
          path: /^\/api\/project\/references/u,
          respond: () =>
            okBody({
              items: [makeRefItem("ref-1", "角色定妆 · 林渡", "chr-1234567890abcdef12345678_raw.png", false)],
              counts: { all: 1, external: 1, freeform_gen: 0, unreferenced: 1, missing: 0 },
              orphans: [],
            }),
        },
        { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [{ id: "task-internal-uuid-999", state: "running" }] }) },
        { method: "GET", path: "/api/settings/entities", respond: () => okBody({ supported: false, view: null }) },
        { method: "GET", path: "/api/prompts/step4", respond: () => okBody({ shots: [] }) },
        { method: "GET", path: "/api/project/overview", respond: () => okBody({}) },
        { method: "GET", path: "/api/review/queue", respond: () => okBody({ proposals: [], shots: [] }) },
        { method: "GET", path: "/api/review/external/queue", respond: () => okBody({ pendingBatches: [], resolvedBatches: [], pendingCount: 0 }) },
      ]),
    });

    const libView = render(<LibraryPage />);
    expect(await screen.findByTestId("reference-card-ref-1")).toBeInTheDocument();

    // 自由创作派发回执不暴露 taskId
    await user.click(screen.getByTestId("r2d-mock-dispatch"));
    const statusBanner = screen.getByRole("status");
    expect(statusBanner).toHaveTextContent("已提交生成");
    expect(statusBanner.textContent).not.toContain("task-internal-uuid-999");

    // 指派弹窗标题展示 creatorView.title 而非裸文件名
    await user.click(screen.getByRole("button", { name: "指派" }));
    const assignDialog = await screen.findByRole("dialog", { name: "指派用途" });
    expect(assignDialog).toHaveTextContent("角色定妆 · 林渡");
    expect(assignDialog.textContent).not.toContain("chr-1234567890abcdef12345678_raw.png");
    libView.unmount();

    // AbVideoPlayer 缺素材且 shotKey 为空时不裸露 shot-001
    const missingSeg = makeUsage("u-miss", "shot-001", {
      shotKey: null,
      clipType: "missing_placeholder",
      selection: {
        ...makeUsage().selection,
        status: "missing",
        absolutePath: null,
        fileExists: false,
      },
    });
    render(
      <AbVideoPlayer
        aspectRatio="16:9"
        fps={24}
        projectRoot={SUMMARY_FIXTURE.projectRoot}
        segments={[missingSeg as never]}
        subtitles={[]}
      />,
    );
    const missingStage = screen.getByTestId("player-missing-stage");
    expect(missingStage).toHaveTextContent("当前镜头");
    expect(missingStage.textContent).not.toContain("shot-001");
  });
});

/* ==========================================================================
   6. D4-05 (P2): 浅色模式聚焦态 --wb-input-focus 反馈不被特异性覆盖
   ========================================================================== */

describe("R2-D · D4-05 浅色主题输入框与下拉框聚焦态反馈保护", () => {
  it("views-hubs.css 与 review-external.css 使用 :where(html[data-theme=\"light\"]) 且置于 :focus 之前，不压制 --wb-input-focus", () => {
    const hubsCss = readFileSync(path.resolve(process.cwd(), "src/ui/design/v5/views-hubs.css"), "utf8");
    const extCss = readFileSync(path.resolve(process.cwd(), "src/ui/pages/review/review-external.css"), "utf8");

    expect(hubsCss).toContain(':where(html[data-theme="light"]) .pg-review .comment-input');
    expect(hubsCss).not.toMatch(/(?<!:where\()html\[data-theme="light"\]\s+\.pg-review\s+\.comment-input\s*\{/u);
    const hubsLightIdx = hubsCss.indexOf(':where(html[data-theme="light"]) .pg-review .comment-input');
    const hubsFocusIdx = hubsCss.indexOf(".pg-review .comment-input:focus");
    expect(hubsLightIdx).toBeGreaterThan(-1);
    expect(hubsFocusIdx).toBeGreaterThan(hubsLightIdx);

    expect(extCss).toContain(':where(html[data-theme="light"]) .pg-review .ext-annotate-select');
    expect(extCss).not.toMatch(/(?<!:where\()html\[data-theme="light"\]\s+\.pg-review\s+\.ext-annotate-select\s*\{/u);
    const extLightIdx = extCss.indexOf(':where(html[data-theme="light"]) .pg-review .ext-annotate-select');
    const extFocusIdx = extCss.indexOf(".pg-review .ext-annotate-select:focus");
    expect(extLightIdx).toBeGreaterThan(-1);
    expect(extFocusIdx).toBeGreaterThan(extLightIdx);
  });

  it("C1-02：views-delivery.css 中 .prod-add-narrow .wb-select 覆写宽度、.prod-tl-clip 为紧凑 NLE 块且窄窗 dock >= 256px", () => {
    const deliveryCss = readFileSync(path.resolve(process.cwd(), "src/ui/design/v5/views-delivery.css"), "utf8");
    const baseSelectIdx = deliveryCss.indexOf(".wb-select,");
    const narrowAddSelectIdx = deliveryCss.indexOf(".prod-add-narrow .wb-select");
    expect(baseSelectIdx).toBeGreaterThan(-1);
    expect(narrowAddSelectIdx).toBeGreaterThan(baseSelectIdx);
    expect(deliveryCss.slice(narrowAddSelectIdx, narrowAddSelectIdx + 140)).toContain("max-inline-size: 7.5rem");
    expect(deliveryCss).not.toContain(".prod-tl-clip .wb-select");
    expect(deliveryCss).toContain("container-name: video-clip;");
    expect(deliveryCss).toContain("block-size: 256px");
  });
});
