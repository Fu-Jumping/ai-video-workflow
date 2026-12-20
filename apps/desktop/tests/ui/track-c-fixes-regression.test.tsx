// @vitest-environment jsdom
// Track C UI 回归测试：覆盖 P1/P2 修复项（Dreamina 取消重试、LibTV 测连竞态、外部参考全局禁用、
// GenerationPage 错误冒泡与静默保旧、SequencePage 弹窗保存错误与自由视频错误、SelectionProtection
// 禁用与陈旧离开守卫、PublishWorkspace 裁切弹窗保护与底图报错、DeliveryExportReceipt 文案、
// LibraryPage 只读/忙碌禁用、ProposalReviewCard 切换清理、GenerationDispatchModal 模型重试、
// ExternalLinkConfirmDialog 无桥接提示、ProjectNavigation 主题保存报错、errorGuidance 文案）。
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GenerationDispatchModal } from "../../src/ui/components/extensions/generation-dispatch-modal.js";
import { ProjectShell } from "../../src/ui/components/project-navigation.js";
import { ExternalLinkConfirmDialog } from "../../src/ui/components/ui/external-link-confirm-dialog.js";
import {
  cancelSelectionLeave,
  getSelectionLeave,
  replaceProposalSelection,
} from "../../src/ui/components/workspace/proposal-selection-store.js";
import { SelectionProtection } from "../../src/ui/components/workspace/selection-protection.js";
import { darkroomClient } from "../../src/ui/lib/darkroom-client.js";
import { deliveryClient } from "../../src/ui/lib/delivery-client.js";
import { errorGuidance } from "../../src/ui/lib/error-guidance.js";
import { navigate } from "../../src/ui/lib/router.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { refreshShellStatus } from "../../src/ui/lib/shell-status.js";
import type { AppSettingsView, GenerationExtensionSettings } from "../../src/ui/lib/types.js";
import type { ProposalDetail } from "../../src/ui/lib/workbench-contracts.js";
import { DeliveryExportReceipt } from "../../src/ui/pages/delivery/delivery-export-receipt.js";
import { GenerationPage } from "../../src/ui/pages/generation-page.js";
import { LibraryPage } from "../../src/ui/pages/library/library-page.js";
import { ProposalReviewCard } from "../../src/ui/pages/review/proposal-review-card.js";
import { SequencePage } from "../../src/ui/pages/sequence-page.js";
import { SettingsPage } from "../../src/ui/pages/settings-page.js";
import { PublishWorkspace } from "../../src/ui/pages/steps/publish-workspace.js";
import { createEmptyPublishBundle, evaluatePlatformMetrics } from "../../src/service/publish/types.js";
import { scanPublishBundleLeaks } from "../../src/service/publish/leak-scan.js";
import { SUMMARY_FIXTURE, errorBody, installDesktopStub, okBody, resetUiState, routingApiRequest } from "./helpers.js";
import { proposalDetailFixture } from "./workbench-fixtures.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeExtensionSettings(overrides: Partial<GenerationExtensionSettings> = {}): GenerationExtensionSettings {
  return {
    enabled: true,
    provider: "dreamina",
    dreaminaCliPath: null,
    dreaminaProfile: "default",
    libtvAccountBaseUrl: "https://api2.liblib.art",
    libtvCanvasBaseUrl: "https://api.liblib.tv",
    libtvCanvasId: null,
    libtvAllowInsecureLocalHttp: false,
    libtvCredentialsConfigured: false,
    ...overrides,
  };
}

function makeAppSettingsView(extOverrides: Partial<GenerationExtensionSettings> = {}, writeMode: "approval" | "readonly" = "approval"): AppSettingsView {
  return {
    writeMode: {
      value: writeMode,
      source: "settings",
      envVar: "AVW_DESKTOP_WRITE_MODE",
      envValue: null,
      note: writeMode === "readonly" ? "只读" : "审批档",
    },
    themeMode: "dark",
    externalFfmpegPath: null,
    defaultWorkspaceDir: null,
    generationExtension: makeExtensionSettings(extOverrides),
    savedAt: null,
    storage: { persistent: true },
    notes: [],
  };
}

function makeProposalDetail(id: string, version: number): ProposalDetail {
  return {
    record: {
      id,
      version,
      status: "pending",
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:00:00.000Z",
      summary: `提案 ${id}`,
      source: "user",
      targets: [
        {
          relPath: "01_概念策划/01_故事核与梗概.md",
          anchor: { oldText: "旧文本" },
          newText: "新文本",
        },
      ],
      discussion: [],
      writeResult: null,
    },
    changes: [
      {
        changeId: `${id}-chg-1`,
        relPath: "01_概念策划/01_故事核与梗概.md",
        field: "正文",
        oldText: "旧文本",
        newText: "新文本",
      },
    ],
    targetDiffs: [
      {
        relPath: "01_概念策划/01_故事核与梗概.md",
        diffStatus: "changed",
        entries: [
          { kind: "removed", text: "旧文本", beforeLine: 1 },
          { kind: "added", text: "新文本", afterLine: 1 },
        ],
      },
    ],
    selection: { version, changeIds: [] },
  } as unknown as ProposalDetail;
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

function makeSeqView() {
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
    subtitles: [],
    obsoleteSubtitles: [],
    audioTracksExtension: { tracks: [] },
    recalculationAlerts: [],
  };
}

function makePickingQueueItem(entryKey = "keyframe:shot-001/keyframe-01") {
  return {
    entryKey,
    identityKey: entryKey,
    kindGroup: "keyframe" as const,
    category: "keyframe" as const,
    categoryLabel: "分镜关键帧",
    objectId: "shot-001",
    objectLabel: "镜头-001 · 关键帧",
    purpose: "keyframe-01",
    purposeLabel: "关键帧",
    shotId: "shot-001",
    displayName: "开场推门",
    mediaType: "image" as const,
    references: [],
    hasSelection: false,
    allReady: false,
    needsPick: true,
    upstreamChanged: false,
    selectedCandidate: null,
    candidates: [],
    jumpRoute: "images" as const,
    jumpParams: { shot: "shot-001" },
  };
}

beforeEach(() => {
  installZeroExternalProbe();
  resetUiState();
  setOpenSummary(SUMMARY_FIXTURE);
});

afterEach(() => {
  try {
    cleanup();
    resetUiState();
    window.location.hash = "";
    document.documentElement.dataset.theme = "dark";
    expectNoExternalCalls();
  } finally {
    restoreZeroExternalProbe();
  }
});

describe("Track C 回归测试", () => {
  it("C1.1: 即梦授权等待中取消后立即解锁重试，且延迟取消回包不覆盖新一轮等待态", async () => {
    let startCalls = 0;
    const firstWait = deferred<{ status: number; body: unknown }>();
    const cancelGate = deferred<{ status: number; body: unknown }>();
    const secondWait = deferred<{ status: number; body: unknown }>();
    const view = makeAppSettingsView({ enabled: true, provider: "dreamina" });

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings", respond: () => okBody(view) },
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
        { method: "GET", path: "/api/extensions/generation/dreamina/auth", respond: () => okBody({ installed: true, cliAvailable: true, loggedIn: false, authenticated: false, message: "未登录" }) },
        { method: "GET", path: /^\/api\/extensions\/generation\/dreamina\/canvas/, respond: () => okBody({ projectOpen: true, canvas: null, items: [], listOk: true }) },
        {
          method: "POST",
          path: "/api/extensions/generation/dreamina/auth/start",
          respond: () => {
            startCalls += 1;
            return okBody({
              status: "authorization_required",
              deviceCode: `dev-${startCalls}`,
              verificationUri: "https://dreamina.example.invalid/auth",
            });
          },
        },
        {
          method: "POST",
          path: "/api/extensions/generation/dreamina/auth/wait",
          respond: () => (startCalls === 1 ? firstWait.promise : secondWait.promise),
        },
        {
          method: "POST",
          path: "/api/extensions/generation/dreamina/auth/cancel",
          respond: () => cancelGate.promise,
        },
      ]),
    });

    render(<SettingsPage />);
    fireEvent.click(await screen.findByTestId("settings-tab-generation"));
    const loginBtn = await screen.findByTestId("settings-dreamina-login");
    fireEvent.click(loginBtn);

    const cancelBtn = await screen.findByTestId("settings-dreamina-cancel-wait");
    fireEvent.click(cancelBtn);

    // 取消发起后即便 cancel API 尚未返回，开始按钮也不应永久卡死
    expect(loginBtn).not.toBeDisabled();
    fireEvent.click(loginBtn);
    await waitFor(() => expect(startCalls).toBe(2));
    await screen.findByTestId("settings-dreamina-cancel-wait");

    await act(async () => {
      cancelGate.resolve(okBody({ cancelled: true }));
      firstWait.resolve(okBody({ status: "timeout", message: "旧请求超时" }));
      await Promise.resolve();
      await Promise.resolve();
    });

    // 旧取消回包完成与旧等待回包不得清掉第二轮授权等待状态
    expect(screen.getByTestId("settings-dreamina-cancel-wait")).toBeInTheDocument();
    expect(screen.getByTestId("settings-dreamina-login")).toBeDisabled();

    await act(async () => {
      secondWait.resolve(okBody({ status: "logged_in", accountLabel: "新账号" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(await screen.findByTestId("settings-dreamina-message")).toHaveTextContent("已授权（新账号）");
  });

  it("C2.2 & C2.3: LibTV 陈旧测连结果被丢弃，外部参考操作中全部行按钮统一禁用", async () => {
    const testDeferred = deferred<{ status: number; body: unknown }>();
    const selectFilesDeferred = deferred<string[]>();
    let view = makeAppSettingsView({ enabled: true, provider: "libtv", libtvCredentialsConfigured: true });

    installDesktopStub({
      selectFiles: vi.fn(() => selectFilesDeferred.promise),
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings", respond: () => okBody(view) },
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
        { method: "POST", path: "/api/extensions/generation/libtv/test-connection", respond: () => testDeferred.promise },
        {
          method: "POST",
          path: "/api/extensions/generation/libtv/credentials",
          respond: () => {
            view = makeAppSettingsView({ enabled: true, provider: "libtv", libtvCredentialsConfigured: true });
            return okBody({ configured: true, view });
          },
        },
        {
          method: "GET",
          path: "/api/project/external-refs",
          respond: () =>
            okBody({
              refs: [
                { id: "r1", path: "E:/a.md", kind: "file", label: "a.md", addedAt: "2026-12-10T00:00:00.000Z", source: "settings", grant: "persistent", exists: false },
                { id: "r2", path: "E:/b.md", kind: "file", label: "b.md", addedAt: "2026-12-10T00:00:00.000Z", source: "settings", grant: "persistent", exists: true },
              ],
            }),
        },
      ]),
    });

    render(<SettingsPage />);
    fireEvent.click(await screen.findByTestId("settings-tab-generation"));
    const testBtn = await screen.findByTestId("settings-libtv-test");
    fireEvent.click(testBtn);
    expect(testBtn).toBeDisabled();

    fireEvent.change(screen.getByTestId("settings-libtv-token-input"), { target: { value: "fresh-token" } });
    fireEvent.click(screen.getByTestId("settings-libtv-save-cred"));
    await waitFor(() => expect(screen.getByTestId("settings-libtv-message")).toHaveTextContent("已保存凭据"));
    expect(screen.getByTestId("settings-libtv-test")).not.toBeDisabled();

    await act(async () => {
      testDeferred.resolve(okBody({ ok: true, message: "旧连接结果不应显示" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByTestId("settings-libtv-test-result")).toBeNull();

    fireEvent.click(screen.getByTestId("settings-tab-extrefs"));
    const rows = await screen.findAllByTestId("external-ref-row");
    fireEvent.click(within(rows[0]!).getByTestId("external-ref-relink"));
    expect(within(rows[0]!).getByTestId("external-ref-relink")).toBeDisabled();
    expect(within(rows[0]!).getByTestId("external-ref-remove")).toBeDisabled();
    expect(within(rows[1]!).getByTestId("external-ref-remove")).toBeDisabled();

    await act(async () => {
      selectFilesDeferred.resolve([]);
      await Promise.resolve();
    });
  });

  it("C1.2: darkroomClient 不再吞掉 reviewQueue 错误，GenerationPage 展示非 not-open 错误且静默刷新保留旧数据", async () => {
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/generation/picking-queue", respond: () => errorBody("service-unreachable", "端点缺失") },
        { method: "GET", path: "/api/review/queue", respond: () => errorBody("review-read-failed", "审阅队列读取崩溃") },
      ]),
    });
    await expect(darkroomClient.getGenerationPickingQueue()).rejects.toThrow("审阅队列读取崩溃");

    let queueCalls = 0;
    let tasksCalls = 0;
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/generation/ledger", respond: () => okBody({ rows: [], summary: { totalCount: 0, estimatedTotal: 0, actualTotal: 0, failedCount: 0 } }) },
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
        {
          method: "GET",
          path: "/api/generation/picking-queue",
          respond: () => {
            queueCalls += 1;
            if (queueCalls === 1) return errorBody("queue-boom", "选片接口故障");
            return okBody({
              derivedAt: "2026-12-10T00:00:00.000Z",
              counts: { total: 1, unpicked: 1, setting: 0, keyframe: 1, video: 0, selected: 0, upstreamChanged: 0 },
              items: [makePickingQueueItem()],
            });
          },
        },
        {
          method: "GET",
          path: "/api/tasks",
          respond: () => {
            tasksCalls += 1;
            if (tasksCalls === 1) return errorBody("tasks-boom", "任务接口故障");
            return okBody({ tasks: [] });
          },
        },
      ]),
    });

    const first = render(<GenerationPage />);
    const errBadge = await screen.findByTestId("gen-error");
    expect(errBadge).toHaveTextContent("选片接口故障");
    expect(errBadge).toHaveTextContent("任务接口故障");
    first.unmount();

    // 验证静默刷新失败时保留已加载项
    queueCalls = 0;
    tasksCalls = 0;
    const itemWithCandidate = {
      ...makePickingQueueItem(),
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: "shot-001_v001_c01.png",
          relativePath: "outputs/images/shot-001/shot-001_v001_c01.png",
          fileFound: true,
          selected: false,
          primary: false,
          humanState: "unreviewed" as const,
          humanStateLabel: "待审",
          reviewStatusLabel: "未审",
          platformStatus: "completed",
          downloadStatus: "downloaded",
        },
      ],
    };
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/generation/ledger", respond: () => okBody({ rows: [], summary: { totalCount: 0, estimatedTotal: 0, actualTotal: 0, failedCount: 0 } }) },
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
        {
          method: "GET",
          path: "/api/generation/picking-queue",
          respond: () => {
            queueCalls += 1;
            if (queueCalls === 1) {
              return okBody({
                derivedAt: "2026-12-10T00:00:00.000Z",
                counts: { total: 1, unpicked: 1, setting: 0, keyframe: 1, video: 0, selected: 0, upstreamChanged: 0 },
                items: [itemWithCandidate],
              });
            }
            return errorBody("queue-silent-fail", "刷新队列失败");
          },
        },
        {
          method: "GET",
          path: "/api/tasks",
          respond: () => okBody({ tasks: [] }),
        },
        {
          method: "POST",
          path: "/api/media/select",
          respond: () => okBody({ candidate: {} }),
        },
      ]),
    });
    render(<GenerationPage />);
    expect(await screen.findByTestId("gen-pick-item-keyframe:shot-001/keyframe-01")).toBeInTheDocument();
    const selectBtn = screen.getByRole("button", { name: /选用/ });
    fireEvent.click(selectBtn);
    await waitFor(() => expect(queueCalls).toBe(2));
    expect(await screen.findByTestId("gen-error")).toHaveTextContent("刷新队列失败");
    expect(screen.getByTestId("gen-pick-item-keyframe:shot-001/keyframe-01")).toBeInTheDocument();
  });

  it("C1.3 & C2.11: SequencePage 在两个弹窗中显示保存失败原因，且自由视频失败不再静默为空", async () => {
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/project/references?filter=freeform_gen", respond: () => errorBody("refs-down", "自由视频服务异常") },
      ]),
    });
    await expect(deliveryClient.listFreeDraftVideos()).rejects.toThrow("自由视频服务异常");

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
        { method: "GET", path: "/api/project/config", respond: () => okBody({ roughCutEnabled: true }) },
        { method: "GET", path: "/api/sequence", respond: () => okBody(makeSeqView()) },
        { method: "GET", path: "/api/project/references?filter=freeform_gen", respond: () => errorBody("refs-down", "自由视频接口出错") },
        { method: "GET", path: "/api/delivery/edl-checklist", respond: () => okBody({ roughCutEnabled: true, items: [], updatedAt: null }) },
        { method: "GET", path: "/api/media/recheck", respond: () => okBody({ shots: [] }) },
        { method: "PUT", path: "/api/sequence", respond: () => errorBody("sequence-conflict", "磁盘文件已变更") },
      ]),
    });

    render(<SequencePage />);
    expect(await screen.findByTestId("draft-videos-error")).toHaveTextContent("自由视频接口出错");

    // 制造未保存改动并打开离开确认弹窗
    fireEvent.click(screen.getByTestId("add-subtitle-btn"));
    window.location.hash = "#/production";
    act(() => { navigate("overview"); });
    expect(screen.getByTestId("sequence-leave-dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("sequence-leave-save"));
    expect(await screen.findByTestId("sequence-leave-save-error")).toHaveTextContent("磁盘文件已变更");
    fireEvent.click(screen.getByTestId("sequence-leave-stay"));

    // 打开关闭粗剪确认弹窗并触发保存失败
    act(() => {
      window.dispatchEvent(new CustomEvent("avw:project-config-updated", { detail: { roughCutEnabled: false } }));
    });
    expect(screen.getByTestId("roughcut-disable-dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("roughcut-disable-save"));
    expect(await screen.findByTestId("roughcut-disable-save-error")).toHaveTextContent("磁盘文件已变更");
  });

  it("C2.1: SelectionProtection 忙时禁用留在此页，finishSelectionLeave 忽略已取消或已切换的旧 leave", async () => {
    const confirmDeferred = deferred<{ status: number; body: unknown }>();
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
        { method: "POST", path: "/api/proposals/prop-s/confirm", respond: () => confirmDeferred.promise },
      ]),
    });

    render(<SelectionProtection />);
    const detail = makeProposalDetail("prop-s", 1);
    act(() => {
      replaceProposalSelection(detail, ["prop-s-chg-1"]);
      navigate("overview");
    });

    expect(await screen.findByRole("dialog", { name: "选择尚未保存" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "保存离开" }));
    expect(screen.getByRole("button", { name: "留在此页" })).toBeDisabled();

    // 在旧 finishSelectionLeave 的 await 返回前模拟取消并替换成新的 leave 守卫
    cancelSelectionLeave();
    act(() => {
      navigate("settings");
    });
    const activeNewLeave = getSelectionLeave();
    expect(activeNewLeave).not.toBeNull();
    // 旧的在途保存完成后，不得触发或清空新的 leave 守卫
    await act(async () => {
      confirmDeferred.resolve(okBody({ ok: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getSelectionLeave()).toBe(activeNewLeave);
    expect(window.location.hash).not.toBe("#/settings");
  });

  it("C2.4: PublishWorkspace 裁切弹窗报错显示、无底图禁用导出、导出中拦截关闭", async () => {
    const cropDeferred = deferred<{ status: number; body: unknown }>();
    const bundle = createEmptyPublishBundle();
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
        { method: "GET", path: "/api/publish", respond: () => okBody(makePublishPayload(bundle)) },
        { method: "GET", path: "/api/publish/cover/sources", respond: () => errorBody("sources-err", "无法枚举封面底图") },
      ]),
    });

    const first = render(<PublishWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    await screen.findByTestId("publish-workspace");
    fireEvent.click(screen.getByTestId("publish-open-crop-modal"));
    expect(await screen.findByTestId("crop-sources-error")).toHaveTextContent("无法枚举封面底图");
    expect(screen.getByTestId("crop-export-btn")).toBeDisabled();
    first.unmount();

    const bundleWithCover = createEmptyPublishBundle();
    bundleWithCover.cover.masterCoverRelPath = "02_世界设定/主角.png";
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
        { method: "GET", path: "/api/publish", respond: () => okBody(makePublishPayload(bundleWithCover)) },
        { method: "GET", path: "/api/publish/cover/sources", respond: () => okBody({ sources: [] }) },
        { method: "POST", path: "/api/publish/cover/crop", respond: () => cropDeferred.promise },
        { method: "PUT", path: "/api/publish", respond: () => okBody(makePublishPayload(bundleWithCover)) },
      ]),
    });

    render(<PublishWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    await screen.findByTestId("publish-workspace");
    fireEvent.click(screen.getByTestId("publish-open-crop-modal"));
    const exportBtn = screen.getByTestId("crop-export-btn");
    expect(exportBtn).not.toBeDisabled();
    fireEvent.click(exportBtn);

    const dialog = screen.getByTestId("publish-crop-modal");
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.getByTestId("publish-crop-modal")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "关闭" })).toBeDisabled();

    await act(async () => {
      cropDeferred.resolve(okBody({
        exportedRelPath: "07_发布物料/封面素材/c.png",
        exportedWidth: 1080,
        exportedHeight: 1440,
        lowResolutionWarning: false,
      }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "关闭" })).not.toBeDisabled());
  });

  it("C2.5: DeliveryExportReceipt 打开目录提示准确说明打开的是项目目录", async () => {
    installDesktopStub({ revealProject: vi.fn(async () => true) });
    render(
      <DeliveryExportReceipt
        receipt={{
          exportedAt: "2026-12-10T00:00:00.000Z",
          exportDir: "E:/proj/export",
          exportRelPath: "export",
          manifestPath: "E:/proj/export/manifest.json",
          instructionsPath: "E:/proj/export/instructions.md",
          totalDurationSeconds: 10,
          segments: { total: 1, copied: 1, missing: 0, unreviewed: 0 },
          jianying: { generated: false, degraded: false, reason: "未启用" },
        }}
        taskId="t1"
        recheckCount={0}
        onRetryExport={() => undefined}
        onLocateMissing={() => undefined}
        onReviewUnreviewed={() => undefined}
        onHandleRecheck={() => undefined}
        onViewMaterials={() => undefined}
      />,
    );

    fireEvent.click(within(screen.getByTestId("export-next-steps")).getByRole("button", { name: "打开目录" }));
    expect(await screen.findByTestId("export-copy-notice")).toHaveTextContent("已打开项目目录（导出文件见明细路径）");
  });

  it("C2.6: LibraryPage 在忙态下禁用批量入库与重连选目录按钮", async () => {
    const ingestDeferred = deferred<{ status: number; body: unknown }>();
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
        { method: "GET", path: /^\/api\/project\/references/, respond: () => okBody({ items: [], counts: { all: 0, external: 0, freeform_gen: 0, unreferenced: 0, missing: 0 }, orphans: [] }) },
        { method: "GET", path: "/api/project/settings-entities", respond: () => okBody({ groups: [], documents: [], entityCount: 0, variantCount: 0, warnings: [] }) },
        { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody({ shots: [] }) },
        { method: "POST", path: /ingest/i, respond: () => ingestDeferred.promise },
      ]),
    });
    refreshShellStatus();
    render(<LibraryPage />);
    fireEvent.click(await screen.findByTestId("library-media-ingest"));
    fireEvent.click(screen.getByRole("button", { name: "重连原图" }));
    expect(screen.getByTestId("library-ingest-select-dir")).toBeEnabled();
    expect(screen.getByTestId("library-select-relink-dir")).toBeEnabled();

    fireEvent.change(screen.getByTestId("library-ingest-dir-input"), { target: { value: "E:/tmp/media" } });
    fireEvent.click(screen.getByTestId("library-ingest-submit"));
    await waitFor(() => {
      expect(screen.getByTestId("library-ingest-select-dir")).toBeDisabled();
      expect(screen.getByTestId("library-select-relink-dir")).toBeDisabled();
    });
    await act(async () => {
      ingestDeferred.resolve(okBody({ importedCount: 0, duplicateCount: 0, items: [] }));
      await Promise.resolve();
      await Promise.resolve();
    });
  });

  it("C2.7: ProposalReviewCard 切换 proposalId 时取消旧版本对比请求", async () => {
    const compareDeferred = deferred<{ status: number; body: unknown }>();
    const detailA = proposalDetailFixture({ record: { id: "prop-a", version: 2 } });
    const detailB = proposalDetailFixture({ record: { id: "prop-b", version: 1 } });

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
        { method: "GET", path: "/api/proposals/prop-a?compareVersion=1", respond: () => compareDeferred.promise },
        { method: "GET", path: "/api/proposals/prop-a", respond: () => okBody(detailA) },
        { method: "GET", path: "/api/proposals/prop-b", respond: () => okBody(detailB) },
      ]),
    });

    const { rerender } = render(<ProposalReviewCard proposalId="prop-a" />);
    await screen.findByTestId("proposal-review-card");
    const compareBtn = await screen.findByRole("button", { name: /对比/ });
    fireEvent.click(compareBtn);
    rerender(<ProposalReviewCard proposalId="prop-b" />);
    await waitFor(() => expect(screen.getByTestId("proposal-review-card")).toHaveTextContent("prop-b"));

    await act(async () => {
      compareDeferred.resolve(okBody({ ...detailA, versionCompare: { fromVersion: 1, toVersion: 2, entries: [] } }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByText("无上一版快照")).toBeNull();
  });

  it("C2.8: GenerationDispatchModal 模型拉取失败展示错误并支持重试", async () => {
    let modelCalls = 0;
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
        {
          method: "GET",
          path: /^\/api\/extensions\/generation\/models/,
          respond: () => {
            modelCalls += 1;
            if (modelCalls === 1) return errorBody("models-err", "模型接口暂不可用");
            return okBody({
              items: [{ key: "seedream_5.5", name: "Seedream 5.5", maxRefs: 4, modes: ["t2i"], ratios: ["16:9"], resolutions: ["2K"], durations: [] }],
              message: "ok",
            });
          },
        },
        { method: "POST", path: "/api/extensions/generation/quote", respond: () => okBody({ supported: false, message: "暂不报价" }) },
      ]),
    });

    render(
      <GenerationDispatchModal
        request={{ slotId: "step4-keyframe", modality: "image", title: "测试图", prompt: "云海" }}
        status={{
          mounted: true,
          available: true,
          enabled: true,
          providerId: "dreamina",
          displayName: "即梦",
          ready: true,
          authRequired: false,
          message: "ok",
        } as never}
        onClose={() => undefined}
      />,
    );

    expect(await screen.findByTestId("gen-ext-models-error")).toHaveTextContent("模型接口暂不可用");
    fireEvent.click(screen.getByTestId("gen-ext-models-retry"));
    await waitFor(() => expect(modelCalls).toBe(2));
    await waitFor(() => expect(screen.queryByTestId("gen-ext-models-error")).toBeNull());
    expect(screen.getByTestId("gen-ext-model-select")).toHaveValue("seedream_5.5");
  });

  it("C2.9: ExternalLinkConfirmDialog 在无桌面外链桥接时展示错误提示而不静默关闭", async () => {
    const onClose = vi.fn();
    window.desktop = {} as never;
    render(<ExternalLinkConfirmDialog url="https://safe.example.test/docs" onClose={onClose} />);
    fireEvent.click(screen.getByTestId("external-link-confirm"));
    expect(await screen.findByTestId("external-link-blocked-error")).toHaveTextContent(
      "当前环境不支持直接打开外部网页，请复制链接访问。",
    );
    expect(onClose).not.toHaveBeenCalled();
  });

  it("C2.10: ProjectNavigation 主题保存失败时在顶栏显示非阻塞错误提示", async () => {
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/project/overview", respond: () => okBody({ currentStep: "01_概念策划", shotCount: 0 }) },
        { method: "GET", path: "/api/review/queue", respond: () => okBody({ proposals: [], shots: [] }) },
        { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [] }) },
        { method: "GET", path: "/api/settings", respond: () => okBody(makeAppSettingsView()) },
        { method: "PUT", path: "/api/settings", respond: () => errorBody("settings-write-fail", "磁盘只读") },
      ]),
    });

    render(
      <ProjectShell current="overview">
        <div>主体</div>
      </ProjectShell>,
    );
    fireEvent.click(screen.getByTestId("sidebar-theme-toggle"));
    expect(await screen.findByTestId("titlebar-error")).toHaveTextContent("主题设置未保存");
  });

  it("C2.12: errorGuidance cover-crop-invalid-image 文案包含 PNG / JPEG / WebP 说明", () => {
    expect(errorGuidance("cover-crop-invalid-image").advice).toBe(
      "仅支持未损坏的 PNG / JPEG / WebP 图片（PNG 需为标准 8 位非隔行格式）。",
    );
  });
});
