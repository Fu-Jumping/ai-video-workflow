// @vitest-environment jsdom
// Batch 6 Line 6A 前端回归测试：useNarrowViewport(920)、F-P1-35..40（窄屏抽屉/Backdrop/Esc、素材库单栏+顶栏槽位、暗房弹窗、主题 system 透传）及 F-P2-10/14/15。
import "@testing-library/jest-dom/vitest";

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GenerationExtensionHost } from "../src/ui/components/extensions/generation-extension-provider.js";
import { setOpenSummary } from "../src/ui/lib/session-store.js";
import { applyDocumentTheme, bindThemeListener } from "../src/ui/lib/theme.js";
import { useNarrowViewport } from "../src/ui/lib/use-narrow-viewport.js";
import { GenerationPage } from "../src/ui/pages/generation-page.js";
import { LibraryPage } from "../src/ui/pages/library/library-page.js";
import { OverviewPage } from "../src/ui/pages/overview-page.js";
import { ReviewPage } from "../src/ui/pages/review/review-page.js";
import { SequencePage } from "../src/ui/pages/sequence-page.js";
import { PublishWorkspace } from "../src/ui/pages/steps/publish-workspace.js";
import { createEmptyPublishBundle } from "../src/service/publish/types.js";
import { installDesktopStub, okBody, resetUiState, routingApiRequest, SUMMARY_FIXTURE } from "./ui/helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./ui/zero-external.js";

function installMatchMediaStub(options: { max920?: boolean; max1120?: boolean; darkScheme?: boolean }) {
  const listenersByQuery = new Map<string, Set<(e: MediaQueryListEvent) => void>>();
  const state = {
    max920: options.max920 ?? false,
    max1120: options.max1120 ?? false,
    darkScheme: options.darkScheme ?? true,
  };

  const matchFor = (query: string): boolean => {
    if (query.includes("max-width: 920px")) return state.max920;
    if (query.includes("max-width: 1120px")) return state.max1120;
    if (query.includes("prefers-color-scheme: dark")) return state.darkScheme;
    if (query.includes("prefers-color-scheme: light")) return !state.darkScheme;
    return false;
  };

  const stub = vi.fn((query: string): MediaQueryList => {
    const listeners = listenersByQuery.get(query) ?? new Set<(e: MediaQueryListEvent) => void>();
    listenersByQuery.set(query, listeners);
    return {
      get matches() {
        return matchFor(query);
      },
      media: query,
      onchange: null,
      addEventListener: (_type: string, cb: EventListenerOrEventListenerObject) => {
        if (typeof cb === "function") listeners.add(cb as (e: MediaQueryListEvent) => void);
      },
      removeEventListener: (_type: string, cb: EventListenerOrEventListenerObject) => {
        if (typeof cb === "function") listeners.delete(cb as (e: MediaQueryListEvent) => void);
      },
      addListener: (cb: ((this: MediaQueryList, ev: MediaQueryListEvent) => unknown) | null) => {
        if (cb) listeners.add(cb as (e: MediaQueryListEvent) => void);
      },
      removeListener: (cb: ((this: MediaQueryList, ev: MediaQueryListEvent) => unknown) | null) => {
        if (cb) listeners.delete(cb as (e: MediaQueryListEvent) => void);
      },
      dispatchEvent: () => true,
    } as MediaQueryList;
  });

  const originalMatchMedia = window.matchMedia;
  vi.stubGlobal("matchMedia", stub);
  window.matchMedia = stub as unknown as typeof window.matchMedia;

  return {
    restore() {
      vi.unstubAllGlobals();
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: originalMatchMedia,
      });
    },
    update(patch: Partial<typeof state>) {
      Object.assign(state, patch);
      for (const [query, listeners] of listenersByQuery.entries()) {
        const matches = matchFor(query);
        for (const cb of listeners) {
          cb({ matches, media: query } as MediaQueryListEvent);
        }
      }
    },
  };
}

let activeMatchMediaRestore: (() => void) | null = null;

describe("Batch 6 Line 6A：窄屏抽屉、视觉收口与系统主题透传", () => {
  beforeEach(() => {
    resetUiState();
    setOpenSummary(SUMMARY_FIXTURE);
    installZeroExternalProbe();
  });

  afterEach(() => {
    activeMatchMediaRestore?.();
    activeMatchMediaRestore = null;
    cleanup();
    expectNoExternalCalls();
    restoreZeroExternalProbe();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("useNarrowViewport(920) 响应断点变化", () => {
    const mm = installMatchMediaStub({ max920: false });
    activeMatchMediaRestore = mm.restore;
    function Probe() {
      const narrow = useNarrowViewport(920);
      return <span data-testid="narrow-flag">{String(narrow)}</span>;
    }
    render(<Probe />);
    expect(screen.getByTestId("narrow-flag")).toHaveTextContent("false");
    act(() => mm.update({ max920: true }));
    expect(screen.getByTestId("narrow-flag")).toHaveTextContent("true");
  });

  it("F-P1-40：applyDocumentTheme('system') 向主进程透传 'system' 并跟随系统深浅变化", () => {
    const mm = installMatchMediaStub({ darkScheme: true });
    activeMatchMediaRestore = mm.restore;
    const setWindowTheme = vi.fn().mockResolvedValue(undefined);
    installDesktopStub({});
    window.desktop!.setWindowTheme = setWindowTheme;

    applyDocumentTheme("system");
    expect(setWindowTheme).toHaveBeenCalledWith("system");
    expect(document.documentElement.dataset.theme).toBe("dark");

    const stop = bindThemeListener("system");
    act(() => mm.update({ darkScheme: false }));
    expect(document.documentElement.dataset.theme).toBe("light");
    stop();
  });

  it("F-P1-35：ReviewPage 在窄屏下默认收起双栏，点击开关打开、点击遮罩与按 Esc 均能关闭", async () => {
    const mm = installMatchMediaStub({ max920: true, max1120: true });
    activeMatchMediaRestore = mm.restore;
    const api = routingApiRequest([
      { method: "GET", path: "/api/review/queue", respond: () => okBody({ derivedAt: "now", proposals: [], shots: [] }) },
      { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
      { method: "GET", path: "/api/review/external/queue", respond: () => okBody({ derivedAt: "now", pendingBatches: [], resolvedBatches: [], pendingCount: 0 }) },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<ReviewPage />);
    await screen.findByTestId("review-empty-stage");

    const queueRail = screen.getByTestId("review-queue-rail");
    const peekPane = screen.getByTestId("review-peek-pane");
    expect(queueRail).not.toHaveClass("is-drawer-open");
    expect(peekPane).toHaveAttribute("hidden");

    fireEvent.click(screen.getByTestId("review-toggle-queue"));
    expect(queueRail).toHaveClass("is-drawer-open");
    expect(screen.getByTestId("review-rail-backdrop")).toHaveClass("is-open");

    fireEvent.click(screen.getByTestId("review-rail-backdrop"));
    expect(queueRail).not.toHaveClass("is-drawer-open");

    fireEvent.click(screen.getByTestId("review-toggle-queue"));
    expect(queueRail).toHaveClass("is-drawer-open");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(queueRail).not.toHaveClass("is-drawer-open");

    fireEvent.click(screen.getByTestId("review-toggle-peek"));
    expect(peekPane).not.toHaveAttribute("hidden");
    expect(peekPane).toHaveClass("is-drawer-open");
    expect(screen.getByTestId("review-peek-backdrop")).toHaveClass("is-open");
    fireEvent.click(screen.getByTestId("review-peek-backdrop"));
    expect(peekPane).toHaveAttribute("hidden");
  });

  it("F-P1-35 / F-P1-39：GenerationPage 窄屏抽屉收起与关闭，暗房外部入库弹窗含 wb-dialog-body 与激活态标签", async () => {
    const mm = installMatchMediaStub({ max920: true, max1120: true });
    activeMatchMediaRestore = mm.restore;
    const api = routingApiRequest([
      { method: "GET", path: "/api/generation/picking-queue", respond: () => okBody({ items: [], counts: { all: 0, selected: 0 } }) },
      { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [] }) },
      { method: "GET", path: "/api/generation/continuations", respond: () => okBody({ continuations: [] }) },
      {
        method: "GET",
        path: "/api/generation/ledger",
        respond: () => okBody({ rows: [], summary: { count: 0, estimatedAmount: 0, simulatedAmount: 0, unknownCount: 0 }, byShot: {}, byType: {}, costKind: "simulated" }),
      },
      { method: "GET", path: "/api/generation/platform-status", respond: () => okBody({ mounted: false, available: false, providerId: null, displayName: "外部创作模式", statusMessage: "" }) },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<GenerationPage />);
    const railToggle = await screen.findByTestId("gen-rail-toggle");
    const inspToggle = screen.getByTestId("gen-inspector-toggle");
    expect(railToggle).toHaveAttribute("aria-pressed", "false");
    expect(inspToggle).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(railToggle);
    expect(railToggle).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("gen-rail-backdrop")).toHaveClass("is-open");
    fireEvent.click(screen.getByTestId("gen-rail-backdrop"));
    expect(railToggle).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(inspToggle);
    expect(inspToggle).toHaveAttribute("aria-pressed", "true");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(inspToggle).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(screen.getByTestId("gen-ingest-open"));
    const dialog = await screen.findByTestId("gen-ingest-dialog");
    expect(dialog.querySelector(".wb-dialog-head")).not.toBeNull();
    expect(dialog.querySelector(".wb-dialog-body")).not.toBeNull();
    expect(dialog.querySelector(".wb-dialog-foot")).not.toBeNull();
    const batchTab = dialog.querySelector('.wb-seg-pill button[aria-selected="true"]');
    expect(batchTab).toHaveClass("is-active");
  });

  it("F-P1-36 / F-P2-10 / F-P2-15：Step 6 粗剪与 Step 7 发布支持窄屏抽屉开关、遮罩与 Esc 关闭", async () => {
    const mm = installMatchMediaStub({ max920: true, max1120: true });
    activeMatchMediaRestore = mm.restore;
    const api = routingApiRequest([
      {
        method: "GET",
        path: "/api/sequence",
        respond: () => okBody({ fileExists: true, version: 1, schemaVersion: 2, fps: 24, aspectRatio: "16:9", sequenceFingerprint: null, updatedAt: null, segments: [], usages: [], subtitles: [], obsoleteSubtitles: [], audioTracksExtension: { tracks: [] }, recalculationAlerts: [] }),
      },
      { method: "GET", path: /^\/api\/project\/references/u, respond: () => okBody({ items: [] }) },
      { method: "GET", path: "/api/project/recheck", respond: () => okBody({ derivedAt: "2026-12-17T00:00:00.000Z", shots: [] }) },
      { method: "GET", path: /^\/api\/static-preview/u, respond: () => okBody({ derivedAt: "now", timelineSeconds: 0, totalDurationSeconds: 0, segments: [], missingShots: [], audioTracksExtension: { tracks: [] } }) },
      { method: "POST", path: "/api/export/preflight", respond: () => okBody({ routes: [], warnings: [], missingClips: [] }) },
      { method: "GET", path: "/api/delivery/edl-checklist", respond: () => okBody({ roughCutEnabled: true, checkedCount: 0, totalCount: 0, items: [] }) },
      { method: "GET", path: "/api/project/config", respond: () => okBody({ roughCutEnabled: true }) },
      { method: "GET", path: /^\/api\/publish(?:\/|$)/u, respond: () => okBody({ bundle: createEmptyPublishBundle(), leaks: [], metrics: {}, coverSources: [] }) },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<SequencePage initialRoughCutEnabled />);
    const binToggle = await screen.findByTestId("seq-bin-toggle");
    const seqTree = await screen.findByTestId("sequence-tree");
    expect(seqTree).not.toHaveClass("is-drawer-open");

    fireEvent.click(binToggle);
    expect(seqTree).toHaveClass("is-drawer-open");
    expect(screen.getByTestId("sequence-backdrop")).toHaveClass("is-open");
    fireEvent.click(screen.getByTestId("sequence-backdrop"));
    expect(seqTree).not.toHaveClass("is-drawer-open");

    expect(screen.getByLabelText("缩小时间线")).toHaveClass("prod-icon-btn");
    expect(screen.getByLabelText("放大时间线")).toHaveClass("prod-icon-btn");

    cleanup();

    render(<PublishWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    const pubRailToggle = await screen.findByTestId("publish-rail-toggle");
    const pubRail = screen.getByTestId("publish-rail");
    const pubPreview = screen.getByTestId("publish-phone-preview");
    expect(pubRail).not.toHaveClass("is-drawer-open");
    expect(pubPreview).not.toHaveClass("is-drawer-open");

    fireEvent.click(pubRailToggle);
    expect(pubRail).toHaveClass("is-drawer-open");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(pubRail).not.toHaveClass("is-drawer-open");

    fireEvent.click(screen.getByTestId("publish-preview-toggle"));
    expect(pubPreview).toHaveClass("is-drawer-open");
    fireEvent.click(screen.getByTestId("publish-backdrop"));
    expect(pubPreview).not.toHaveClass("is-drawer-open");
  });

  it("F-P1-37 & F-P2-14：LibraryPage 自由创作槽位收进顶栏，OverviewPage 移除重复项目配置按钮", async () => {
    const mm = installMatchMediaStub({});
    activeMatchMediaRestore = mm.restore;
    const api = routingApiRequest([
      {
        method: "GET",
        path: "/api/generation/platform-status",
        respond: () => okBody({
          mounted: true,
          available: true,
          providerId: "mock",
          displayName: "即梦模拟通道",
          statusMessage: "ready",
          capabilities: { image: { available: true }, video: { available: true } },
        }),
      },
      { method: "GET", path: "/api/project/config", respond: () => okBody({ model: "lib-image-2", settings: {}, targets: {} }) },
      { method: "GET", path: "/api/references/library", respond: () => okBody({ items: [], counts: { all: 0, character: 0, scene: 0, prop: 0, style: 0, freeform: 0, missing: 0 }, orphans: [] }) },
      { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [] }) },
      { method: "GET", path: "/api/project/settings-entities", respond: () => okBody({ groups: [], entries: [] }) },
      { method: "GET", path: "/api/project/storyboard", respond: () => okBody({ scenes: [], shotCount: 0 }) },
      {
        method: "GET",
        path: "/api/project/overview-dashboard",
        respond: () => okBody({
          projectName: SUMMARY_FIXTURE.projectName,
          logline: "早市故事",
          sceneCount: 1,
          shotCount: 1,
          totalDurationSec: 5,
          keyframes: { ready: 0, total: 1 },
          videos: { ready: 0, total: 1 },
          steps: [
            { index: 1, key: "planning", title: "策划", status: "done", statusText: "已完成", route: "planning" },
            { index: 2, key: "settings", title: "设定", status: "idle", statusText: "未开始", route: "settings" },
            { index: 3, key: "storyboard", title: "分镜", status: "idle", statusText: "未开始", route: "storyboard" },
            { index: 4, key: "images", title: "生图", status: "idle", statusText: "未开始", route: "images" },
            { index: 5, key: "videos", title: "生视频", status: "idle", statusText: "未开始", route: "videos" },
            { index: 6, key: "production", title: "成片", status: "idle", statusText: "未开始", route: "production" },
            { index: 7, key: "publish", title: "发布", status: "idle", statusText: "未开始", route: "publish" },
          ],
          nextAction: { route: "planning", label: "继续", params: {} },
          todos: [],
          scenes: [],
        }),
      },
      { method: "GET", path: "/api/project/auto-health-check", respond: () => okBody({ checkedAt: "now", writeMode: "direct", autoFixedCount: 0, remainingIssueCount: 0, status: "ok", summaryText: "正常", details: { issues: [], autoFixedItems: [], warnings: [] } }) },
      { method: "GET", path: "/api/project/refresh", respond: () => okBody(SUMMARY_FIXTURE) },
      { method: "GET", path: "/api/project/overview", respond: () => okBody({ projectName: SUMMARY_FIXTURE.projectName, logline: "早市故事", currentStep: "01", shotCount: 1, issues: [], warnings: [] }) },
      { method: "GET", path: "/api/project/media-status", respond: () => okBody({ shots: [] }) },
      { method: "GET", path: "/api/shell/status", respond: () => okBody({ steps: [], pendingReviewCount: 0, activeTaskCount: 0, failedTaskCount: 0 }) },
    ]);
    installDesktopStub({ apiRequest: api });

    render(
      <>
        <GenerationExtensionHost />
        <LibraryPage />
      </>,
    );
    const libPage = await screen.findByTestId("library-page");
    await waitFor(() => {
      const slot = libPage.querySelector('[data-slot-id="library-freeform"]');
      if (slot) {
        expect(slot.closest(".library-body")).toBeNull();
      }
      expect(screen.getByTestId("library-media-ingest")).toBeInTheDocument();
    });

    cleanup();

    render(<OverviewPage />);
    await screen.findByTestId("overview-page");
    expect(screen.queryByTestId("overview-config-btn")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("overview-more-btn"));
    fireEvent.click(screen.getByTestId("overview-more-config"));
    expect(window.location.hash).toBe("#/project-config");
  });
});
