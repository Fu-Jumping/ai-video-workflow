// @vitest-environment jsdom
// B3-C 测试 3：Step 6 时间线界面 + Step 7 独立发布物料界面与导航/视觉纪律（零外呼验证）。
import "@testing-library/jest-dom/vitest";

import { readFileSync } from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { App } from "../../src/ui/app.js";
import { LibraryPage } from "../../src/ui/pages/library/library-page.js";
import { SequencePage } from "../../src/ui/pages/sequence-page.js";
import { PublishWorkspace, formatPlatformCopyBundle } from "../../src/ui/pages/steps/publish-workspace.js";
import { navigate } from "../../src/ui/lib/router.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { errorBody, installDesktopStub, okBody, resetUiState, routingApiRequest, SUMMARY_FIXTURE } from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";
import { previewFixture } from "./static-preview-fixture.js";
import { createEmptyPublishBundle, evaluatePlatformMetrics } from "../../src/service/publish/types.js";
import { scanPublishBundleLeaks } from "../../src/service/publish/leak-scan.js";

function seqViewFixture(opts: { usages?: unknown[]; subtitles?: unknown[] } = {}) {
  const usages = opts.usages ?? [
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
      clipType: "video",
      draftRelativePath: null,
      trimStartSeconds: 0,
      trimEndSeconds: 4,
      availableDurationSnapshot: 4,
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
        durationSeconds: 4,
        absolutePath: "E:/夹具/夹具项目/outputs/video/镜头-001/镜头-001_v001_c01.mp4",
        effectiveSeconds: 4,
      },
      recalculation: null,
      recalculationBlocked: false,
    },
  ];
  const subtitles = opts.subtitles ?? [
    {
      id: "sub-001",
      primaryText: "开场白",
      secondaryText: "Opening line",
      speaker: "主角",
      anchorUsageId: "usage-001",
      offsetStart: 0.2,
      offsetEnd: 2.0,
      absStart: null,
      absEnd: null,
      resolvedAbsStart: 0.2,
      resolvedAbsEnd: 2.0,
    },
  ];
  return {
    fileExists: true,
    version: 1,
    schemaVersion: 2,
    fps: 24,
    aspectRatio: "16:9",
    sequenceFingerprint: "a".repeat(64),
    updatedAt: "2026-12-09T00:00:00.000Z",
    segments: usages,
    usages,
    subtitles,
    obsoleteSubtitles: [],
    audioTracksExtension: { tracks: [] },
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

describe("B3-C UI：Step 6 成片时间线（A/B 双视频 · 闪回 · 自由视频 · 撤销重做 · 预检）", () => {
  it("下线双层确认弹窗与页尾发布物料；默认不读取 Step 7；双 <video> 真实 play/pause/currentTime/rVFC + 闪回 + 静图拆分明确出点 + 删镜进待处置字幕 + Ctrl+Z/Y", async () => {
    const putCalls: unknown[] = [];
    const apiSpy = routingApiRequest([
      { method: "GET", path: "/api/project/config", respond: () => okBody({ roughCutEnabled: false }) },
      {
        method: "PUT",
        path: "/api/project/config",
        respond: (_m, _p, body) => okBody({ roughCutEnabled: Boolean((body as { roughCutEnabled?: boolean }).roughCutEnabled) }),
      },
      {
        method: "GET",
        path: "/api/delivery/edl-checklist",
        respond: () =>
          okBody({
            roughCutEnabled: false,
            edlRelPath: "06_执行计划/03_剪映后期剪辑清单.md",
            edlFileExists: false,
            updatedAt: null,
            totalCount: 0,
            checkedCount: 0,
            items: [],
          }),
      },
      {
        method: "GET",
        path: "/api/sequence",
        respond: () => okBody(seqViewFixture({ usages: [{ ...(seqViewFixture().usages[0] as object), trimStartSeconds: 1, trimEndSeconds: 4, selection: { ...(seqViewFixture().usages[0] as { selection: object }).selection, effectiveSeconds: 3 } }] })),
      },
      { method: "PUT", path: "/api/sequence", respond: (_m, _p, body) => { putCalls.push(body); return okBody(seqViewFixture()); } },
      { method: "GET", path: "/api/static-preview", respond: () => okBody(previewFixture([3])) },
      { method: "GET", path: "/api/project/recheck", respond: () => okBody({ derivedAt: "2026-12-09T00:00:00.000Z", shots: [] }) },
      {
        method: "GET",
        path: /^\/api\/project\/references/,
        respond: () =>
          okBody({
            items: [
              {
                id: "ref-draft-1",
                fileName: "broll-city.mp4",
                relativePath: "assets/library/drafts/broll-city.mp4",
                mediaKind: "video",
                creatorView: { title: "城市空镜草稿" },
              },
            ],
          }),
      },
      {
        method: "POST",
        path: "/api/export/preflight",
        respond: () =>
          okBody({
            canProceed: true,
            sequenceFingerprint: "a".repeat(64),
            totalUsages: 1,
            missingCount: 0,
            unreviewedCount: 1,
            needsRecheckCount: 0,
            placeholderStillCount: 0,
            intentionalStillCount: 0,
            needsMissingStrategyChoice: false,
            blockers: [],
            warnings: [{ id: "w1", level: "warning", code: "preflight-unreviewed-clips", message: "有未审试用视频" }],
            summary: { readyVideoCount: 1, stillCount: 0, totalDurationSeconds: 3, aspectRatio: "16:9", fps: 24 },
          }),
      },
    ]);
    installDesktopStub({ apiRequest: apiSpy });

    // B-1：打桩真实 HTMLMediaElement.play / pause / rVFC，验证播放器真实驱动 <video>
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => undefined);
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
    let rvfCallback: ((now: number, meta: { mediaTime: number }) => void) | null = null;
    Object.defineProperty(HTMLVideoElement.prototype, "requestVideoFrameCallback", {
      configurable: true,
      value: vi.fn((cb: (now: number, meta: { mediaTime: number }) => void) => {
        rvfCallback = cb;
        return 7;
      }),
    });
    Object.defineProperty(HTMLVideoElement.prototype, "cancelVideoFrameCallback", {
      configurable: true,
      value: vi.fn(),
    });

    try {
      // B-4：不传 loadDocuments 替身渲染默认 SequencePage（默认展示 EDL 清单，切换后展开时间线），严禁拉取或呈现 Step 7 07_发布物料/
      render(<SequencePage />);
      await waitFor(() => expect(screen.getByTestId("step6-edl-checklist")).toBeInTheDocument());
      fireEvent.click(screen.getByTestId("step6-rough-cut-toggle"));
      await waitFor(() => expect(screen.getByTestId("ab-video-player")).toBeInTheDocument());

      expect(apiSpy.mock.calls.some(([, reqPath]) => String(reqPath).includes("/api/project/documents"))).toBe(false);
      expect(document.body.textContent ?? "").not.toContain("07_发布物料");
      expect(screen.queryByTestId("delivery-documents")).not.toBeInTheDocument();
      expect(screen.queryByTestId("sequence-save-confirm")).not.toBeInTheDocument();
      expect(screen.queryByTestId("delivery-release-materials")).not.toBeInTheDocument();

      // 双 <video> 槽位中 Standby 强制静音 + activeRef 映射到 trimStartSeconds(1.0)
      const videoA = screen.getByTestId("ab-video-a") as HTMLVideoElement;
      const videoB = screen.getByTestId("ab-video-b") as HTMLVideoElement;
      const active = videoA.getAttribute("data-role") === "active" ? videoA : videoB;
      const standby = videoA.getAttribute("data-role") === "standby" ? videoA : videoB;
      expect(standby.muted).toBe(true);
      expect(active.currentTime).toBeCloseTo(1.0, 2);

      // 进一帧更新 currentTime = trimStart(1.0) + 1/24
      expect(screen.getByTestId("player-timecode")).toHaveTextContent("00:00:00 / 00:03:00");
      fireEvent.click(screen.getByTestId("player-step-forward"));
      expect(screen.getByTestId("player-timecode")).toHaveTextContent("00:00:01 / 00:03:00");
      expect(active.currentTime).toBeCloseTo(1 + 1 / 24, 3);

      // 点击播放真实调用 .play()；rVFC 推进 mediaTime 更新时间码；点击暂停真实调用 .pause()
      fireEvent.click(screen.getByTestId("player-play-toggle"));
      expect(playSpy).toHaveBeenCalled();
      expect(rvfCallback).not.toBeNull();
      act(() => {
        rvfCallback?.(16, { mediaTime: 2.0 });
      });
      expect(screen.getByTestId("player-timecode")).toHaveTextContent("00:01:00 / 00:03:00");
      fireEvent.click(screen.getByTestId("player-play-toggle"));
      expect(pauseSpy).toHaveBeenCalled();

      // 预检无缺片时，不冗余展示缺片处置单选框
      await waitFor(() => expect(screen.getByTestId("preflight-report")).toBeInTheDocument());
      expect(screen.queryByTestId("preflight-missing-strategy")).not.toBeInTheDocument();

      // B-5：实测 SequencePage 动作按钮汉字长度 <= 4（顶栏、播放器、行操作、字幕编辑、导出预检）
      const seqButtons = [
        ...Array.from(screen.getByTestId("sequence-header").querySelectorAll("button")),
        ...Array.from(screen.getByTestId("ab-video-player").querySelectorAll("button")),
        ...Array.from(screen.getByTestId("export-preflight-panel").querySelectorAll("button")),
        screen.getByTestId("sequence-reload"),
        screen.getByTestId("add-subtitle-btn"),
        ...Array.from(screen.getByTestId("clip-inspector").querySelectorAll("button")),
      ];
      for (const btn of seqButtons) {
        const han = (btn.textContent ?? "").match(/[\u4e00-\u9fff]/gu) ?? [];
        expect(han.length, `按钮「${btn.textContent}」汉字不得超过 4 个`).toBeLessThanOrEqual(4);
      }

      // 支持同镜闪回多次加入 + 自由视频点按加入 + Ctrl+Z/Ctrl+Y 撤销重做
      expect(screen.getAllByTestId("sequence-row")).toHaveLength(1);
      fireEvent.click(screen.getByTestId("tree-add-shot-001"));
      expect(screen.getAllByTestId("sequence-row")).toHaveLength(2);

      // I-5：点选第二段后在右侧检查器改为 placeholder_still（出点留空 = 3s），拆分后总时长严格保持 3+3=6s（右段明确 trimEnd=3，不白多 3s）
      const rowsBeforeSplit = screen.getAllByTestId("sequence-row");
      fireEvent.click(rowsBeforeSplit[1]!);
      fireEvent.change(screen.getByTestId("clip-inspector").querySelector('[data-testid="segment-clip-type"]')!, { target: { value: "placeholder_still" } });
      expect(screen.getByTestId("player-timecode")).toHaveTextContent("/ 00:06:00");
      fireEvent.click(screen.getByTestId("clip-inspector").querySelector('[data-testid="segment-split"]')!);
      const rowsAfterSplit = screen.getAllByTestId("sequence-row");
      expect(rowsAfterSplit).toHaveLength(3);
      fireEvent.click(rowsAfterSplit[2]!);
      expect((screen.getByTestId("clip-inspector").querySelector('[data-testid="segment-trim-end"]') as HTMLInputElement).value).toBe("3");
      expect(screen.getByTestId("player-timecode")).toHaveTextContent("/ 00:06:00");

      fireEvent.click(screen.getByTestId("tree-add-draft-0"));
      expect(screen.getAllByTestId("sequence-row")).toHaveLength(4);
      expect(screen.getAllByTestId("sequence-row")[3]).toHaveTextContent("assets/library/drafts/broll-city.mp4");

      // 点选首段（绑有 sub-001）并在右侧检查器删除 → 字幕安全落入待处置字幕抽屉（无 0 秒飘字）
      fireEvent.click(screen.getAllByTestId("sequence-row")[0]!);
      fireEvent.click(screen.getByTestId("clip-inspector").querySelector('[data-testid="segment-remove"]')!);
      expect(screen.getByTestId("obsolete-subtitles-drawer")).toBeInTheDocument();
      expect(screen.getByTestId("obsolete-subtitles-drawer")).toHaveTextContent("开场白");

      // Ctrl+Z 撤销删除 → 恢复片段与激活字幕
      fireEvent.keyDown(window, { key: "z", ctrlKey: true });
      expect(screen.getAllByTestId("sequence-row")).toHaveLength(4);
      expect(screen.queryByTestId("obsolete-subtitles-drawer")).not.toBeInTheDocument();

      // Ctrl+Y 重做删除
      fireEvent.keyDown(window, { key: "y", ctrlKey: true });
      expect(screen.getAllByTestId("sequence-row")).toHaveLength(3);
      expect(screen.getByTestId("obsolete-subtitles-drawer")).toBeInTheDocument();

      // B-2：有未保存改动时离开页面弹确认框，点「留在本页」拦截、点「放弃离开」放行 proceed()
      window.location.hash = "#/delivery";
      act(() => { navigate("overview"); });
      expect(screen.getByTestId("sequence-leave-dialog")).toBeInTheDocument();
      expect(window.location.hash).toBe("#/delivery");
      fireEvent.click(screen.getByTestId("sequence-leave-stay"));
      expect(screen.queryByTestId("sequence-leave-dialog")).not.toBeInTheDocument();
      expect(window.location.hash).toBe("#/delivery");

      act(() => { navigate("overview"); });
      expect(screen.getByTestId("sequence-leave-dialog")).toBeInTheDocument();
      fireEvent.click(screen.getByTestId("sequence-leave-discard"));
      expect(window.location.hash).toBe("#/overview");
    } finally {
      playSpy.mockRestore();
      pauseSpy.mockRestore();
      delete (HTMLVideoElement.prototype as { requestVideoFrameCallback?: unknown }).requestVideoFrameCallback;
      delete (HTMLVideoElement.prototype as { cancelVideoFrameCallback?: unknown }).cancelVideoFrameCallback;
    }
  });
});

describe("B3-C / V5 P4 UI：Step 7 独立发布物料页（#/publish）与手机预览 / 拖拽裁切 / 授权门禁", () => {
  it("按原型恢复右侧手机端预览框且绝无「搜索关键词」；抖音/快手独立且同抖音；B站/YouTube UTF-8 计数；按钮<=4汉字；项目选图与鼠标拖拽裁切", async () => {
    const bundle = createEmptyPublishBundle();
    bundle.platforms.douyin.title = "抖音原声标题";
    bundle.platforms.douyin.titleCandidates = ["备选：纯干净备选标题"];
    bundle.platforms.douyin.body = "正文测试";
    bundle.platforms.douyin.tags = ["标签一"];
    bundle.platforms.bilibili.mainTopic = "单主话题";
    bundle.platforms.bilibili.tags = ["标签A", "标签B"];

    const payloadOf = (b: typeof bundle) => ({
      bundle: b,
      leaks: scanPublishBundleLeaks(b),
      metrics: {
        douyin: evaluatePlatformMetrics("douyin", b.platforms.douyin),
        kuaishou: evaluatePlatformMetrics("kuaishou", b.platforms.kuaishou),
        channels: evaluatePlatformMetrics("channels", b.platforms.channels),
        xiaohongshu: evaluatePlatformMetrics("xiaohongshu", b.platforms.xiaohongshu),
        bilibili: evaluatePlatformMetrics("bilibili", b.platforms.bilibili),
        youtube: evaluatePlatformMetrics("youtube", b.platforms.youtube),
      },
    });

    let cropCall = 0;
    const putCalls: unknown[] = [];
    const apiSpy = routingApiRequest([
      { method: "GET", path: "/api/publish", respond: () => okBody(payloadOf(bundle)) },
      { method: "PUT", path: "/api/publish", respond: (_m, _p, body) => { putCalls.push(body); return okBody(payloadOf(body as typeof bundle)); } },
      {
        method: "GET",
        path: "/api/publish/cover/sources",
        respond: () =>
          okBody({
            sources: [
              { relPath: "02_世界设定/主角定妆.png", label: "主角定妆.png", group: "设定原图", width: 1024, height: 1024, format: "png" },
            ],
          }),
      },
      {
        method: "POST",
        path: "/api/publish/cover/crop",
        respond: () => {
          cropCall += 1;
          if (cropCall === 2) return errorBody("cover-crop-invalid-image", "主封面必须是未损坏的标准 8 位 PNG");
          return okBody({
            exportedRelPath: "07_发布物料/封面素材/cover-3x4.png",
            exportedWidth: 540,
            exportedHeight: 720,
            lowResolutionWarning: true,
            lowResolutionMessage: "当前裁切输出分辨率偏低（540x720，建议短边或宽度达到 720px 以上）。",
            safeZoneGuidesOverlayOnly: [{ label: "底部互动区", topPct: 76, bottomPct: 100, leftPct: 0, rightPct: 100 }],
          });
        },
      },
    ]);
    installDesktopStub({ apiRequest: apiSpy });

    render(<PublishWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    await waitFor(() => expect(screen.getByTestId("publish-workspace")).toBeInTheDocument());

    // V6-M3B：已移除内置「AI起草」与「生成横版/竖版」生图按钮，保留本地 0 额度「导入封面」
    expect(screen.queryByTestId("publish-ai-draft")).not.toBeInTheDocument();
    expect(screen.queryByTestId("publish-gen-cover-16x9")).not.toBeInTheDocument();
    expect(screen.queryByTestId("publish-gen-cover-3x4")).not.toBeInTheDocument();
    expect(screen.getByTestId("publish-upload-cover")).toBeInTheDocument();

    // 严禁出现搜索关键词框；右侧手机端预览框按 09-第7步发布-dark.png 恢复（含完成圆点与主推/备选切换）
    expect(screen.queryByPlaceholderText(/搜索关键词/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/搜索关键词/)).not.toBeInTheDocument();
    const phonePreview = screen.getByTestId("publish-phone-preview");
    expect(phonePreview).toBeInTheDocument();
    expect(phonePreview).toHaveTextContent("抖音原声标题");
    fireEvent.click(phonePreview.querySelector('button[aria-pressed="false"]')!);
    expect(phonePreview).toHaveTextContent("纯干净备选标题");
    expect(screen.getByTestId("publish-completion-dots")).toHaveTextContent("标题");
    // 绝对不请求 /api/sequence
    expect(apiSpy.mock.calls.some(([, pathUrl]) => String(pathUrl).includes("sequence"))).toBe(false);

    // B-5：真实校验 PublishWorkspace 全部渲染按钮汉字长度 <= 4
    for (const btn of Array.from(screen.getByTestId("publish-workspace").querySelectorAll("button"))) {
      const han = (btn.textContent ?? "").match(/[\u4e00-\u9fff]/gu) ?? [];
      expect(han.length, `发布页按钮「${btn.textContent}」汉字不得超过 4 个`).toBeLessThanOrEqual(4);
    }

    // 备选标题复制绝不带「备选：」前缀
    fireEvent.click(screen.getByTestId("publish-copy-candidate-0"));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith("纯干净备选标题");
    expect(formatPlatformCopyBundle(bundle.platforms.douyin)).not.toContain("搜索关键词");

    // 切到快手勾选「同抖音」，实时镜像抖音标题
    fireEvent.click(screen.getByTestId("publish-select-kuaishou"));
    expect(screen.getByTestId("kuaishou-same-as-douyin")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("kuaishou-same-as-douyin"));
    expect((screen.getByTestId("publish-title-input") as HTMLInputElement).value).toBe("抖音原声标题");

    // 切到 B 站验证主话题与普通标签严格分离计数
    fireEvent.click(screen.getByTestId("publish-select-bilibili"));
    expect(screen.getByTestId("publish-bili-maintopic-counter")).toHaveTextContent("1 / 1");
    expect(screen.getByTestId("publish-tags-counter")).toHaveTextContent("2 / 10");

    // 切到 YouTube 验证 100 / 5000 UTF-8 字节 / 60 计数区
    fireEvent.click(screen.getByTestId("publish-select-youtube"));
    expect(screen.getByTestId("publish-title-counter")).toHaveTextContent("/ 100 字符");
    expect(screen.getByTestId("publish-body-counter")).toHaveTextContent("/ 5000 UTF-8 字节");
    expect(screen.getByTestId("publish-tags-counter")).toHaveTextContent("/ 60");

    // 打开裁切弹窗 → 切换比例 + 叠加安全线 + <720px 预警 + 报错横幅捕获
    fireEvent.click(screen.getByTestId("publish-open-crop-modal"));
    expect(screen.getByTestId("publish-crop-modal")).toBeInTheDocument();
    for (const btn of Array.from(screen.getByTestId("publish-crop-modal").querySelectorAll("button"))) {
      const han = (btn.textContent ?? "").match(/[\u4e00-\u9fff]/gu) ?? [];
      expect(han.length, `裁切弹窗按钮「${btn.textContent}」汉字不得超过 4 个`).toBeLessThanOrEqual(4);
    }
    fireEvent.click(screen.getByTestId("crop-ratio-3:4"));
    await waitFor(() => expect(screen.getByTestId("crop-source-主角定妆.png")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("crop-source-主角定妆.png"));
    expect(screen.getByTestId("crop-drag-box")).toBeInTheDocument();
    expect(screen.getByTestId("crop-resize-handle")).toBeInTheDocument();
    expect(document.querySelectorAll('[data-overlay-only="true"]').length).toBeGreaterThan(0);
    fireEvent.click(screen.getByTestId("crop-export-btn"));
    await waitFor(() => expect(screen.getByTestId("crop-low-res-warning")).toBeInTheDocument());

    // 第二次触发失败时，try/catch 捕获错误并展示 crop-modal-error，不抛未捕获拒信
    fireEvent.click(screen.getByTestId("crop-export-btn"));
    await waitFor(() => expect(screen.getByTestId("crop-modal-error")).toHaveTextContent("PNG"));
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));

    // B-2：PublishWorkspace 脏状态离开弹确认框，点击「保存离开」先 PUT 再调用 proceed() 跳转
    window.location.hash = "#/publish";
    act(() => { navigate("overview"); });
    expect(screen.getByTestId("publish-leave-dialog")).toBeInTheDocument();
    expect(window.location.hash).toBe("#/publish");
    fireEvent.click(screen.getByTestId("publish-leave-save"));
    await waitFor(() => expect(putCalls.length).toBeGreaterThan(0));
    await waitFor(() => expect(window.location.hash).toBe("#/overview"));
  });

  it("App 路由 #/publish 真可访问，且 Step 6/7 UI 源文件零 border-l-、零 .exec(、零 shell: true", async () => {
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/publish", respond: () => okBody({ bundle: createEmptyPublishBundle(), leaks: [], metrics: {} }) },
        { method: "GET", path: /^\/api\/proposals\?status=/, respond: () => okBody({ proposals: [] }) },
        { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [] }) },
      ]),
    });
    window.location.hash = "#/publish";
    render(<App />);
    await waitFor(() => expect(screen.getByTestId("step-publish")).toBeInTheDocument());
    expect(await screen.findByTestId("publish-workspace")).toBeInTheDocument();

    // 静态审计 B3-C 新增/改动代码：零 border-l-、零 .exec(、零 shell: true
    const filesToCheck = [
      "src/ui/pages/sequence-page.tsx",
      "src/ui/pages/delivery/ab-video-player.tsx",
      "src/ui/pages/delivery/export-preflight-panel.tsx",
      "src/ui/pages/steps/publish-workspace.tsx",
      "src/service/export/ffmpeg-runner.ts",
      "src/service/tasks/jianying-draft-runner.ts",
    ];
    for (const rel of filesToCheck) {
      const content = readFileSync(path.resolve(import.meta.dirname, "..", "..", rel), "utf8");
      expect(content, `${rel} 不得存在 >=2px 左彩条 border-l-`).not.toContain("border-l-");
      expect(content, `${rel} 禁止出现 .exec(`).not.toContain(".exec(");
      expect(content, `${rel} 禁止出现 shell: true`).not.toContain("shell: true");
    }
  });

  it("素材库（LibraryPage）：提供读取 Step 2 目录的真实实体下拉选择器与原生 selectDirectory 批量重连入口", async () => {
    const selectDir = vi.fn(async () => "E:/mock-relink-folder");
    const apiSpy = routingApiRequest([
      {
        method: "GET",
        path: /^\/api\/project\/references/,
        respond: () =>
          okBody({
            items: [
              {
                id: "ref-01",
                fileName: "hero-face.png",
                relativePath: "assets/library/imported/hero-face.png",
                mediaKind: "image",
                origin: "external",
                missingOnDisk: false,
                sha256: "b".repeat(64),
                dHash: "0".repeat(16),
                crops: [],
                bindings: [],
                creatorView: { title: "主角定妆图", originLabel: "外部原图", intentLabel: "角色", usageSummary: "未引用", noticeText: null },
              },
            ],
            counts: { all: 1, external: 1, freeform_gen: 0, unreferenced: 1, missing: 0 },
            orphans: [],
          }),
      },
      {
        method: "GET",
        path: "/api/generation/platform-status",
        respond: () => okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false }),
      },
      {
        method: "GET",
        path: "/api/project/settings-entities",
        respond: () =>
          okBody({
            projectRoot: SUMMARY_FIXTURE.projectRoot,
            groups: [
              {
                category: "character",
                label: "角色设定",
                relPath: "02_世界设定/01_角色.md",
                entities: [
                  {
                    entityId: "chr-aman",
                    category: "character",
                    name: "阿满",
                    relPath: "02_世界设定/01_角色.md",
                    startLine: 1,
                    endLine: 10,
                    fileSha256: "a".repeat(64),
                    sectionSha256: "a".repeat(64),
                    fields: [],
                    overview: "",
                    basePrompt: "",
                    referenceToken: "@chr-aman",
                    media: { totalCount: 0, selectedCount: 0 },
                    variants: [],
                  },
                ],
              },
            ],
            documents: [],
            entityCount: 1,
            variantCount: 0,
            warnings: [],
          }),
      },
      {
        method: "GET",
        path: "/api/project/prompts/step4",
        respond: () =>
          okBody({
            shots: [{ shotId: "shot-001", sceneId: "s1", groupId: "g1", sceneName: "早市", displayName: "开场推镜", activeKeyframeId: "kf1", isOverridden: false, recheckReasons: [], keyframes: [] }],
          }),
      },
    ]);
    installDesktopStub({ apiRequest: apiSpy, selectDirectory: selectDir });
    render(<LibraryPage />);

    await waitFor(() => expect(screen.getByTestId("reference-card-ref-01")).toBeInTheDocument());

    // 原生目录重连按钮调用 selectDirectory
    fireEvent.click(screen.getByRole("button", { name: "重连原图" }));
    fireEvent.click(screen.getByTestId("library-select-relink-dir"));
    await waitFor(() => expect(selectDir).toHaveBeenCalledOnce());

    // 设为定妆弹窗内展示真实 Step 2 实体下拉选择器（而非裸文本框）
    fireEvent.click(screen.getByRole("button", { name: "指派" }));
    const settingSelect = await screen.findByTestId("assign-setting-select");
    expect(settingSelect).toHaveTextContent("角色设定 · 阿满");
  });
});
