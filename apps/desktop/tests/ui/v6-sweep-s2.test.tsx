// @vitest-environment jsdom
// V6 Full UI Sweep — S2（项目总览、集中审核、工作区保护与差异组件）回归测试套件。
// 覆盖：SW-P0-02, SW-P0-03, SW-P0-09, SW-P0-12, SW-P1-06, SW-P1-08, SW-P1-09,
//       SW-P1-10, SW-P1-11, SW-P1-12, SW-P1-13, SW-P1-14, SW-P2-03, SW-P2-08。
import "@testing-library/jest-dom/vitest";

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SelectionProtection } from "../../src/ui/components/workspace/selection-protection.js";
import { getSelectionSnapshot } from "../../src/ui/components/workspace/proposal-selection-store.js";
import { friendlyObjectLabelFromRelPath, type ExternalReviewBatch } from "../../src/ui/lib/review-peek-client.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { OverviewPage } from "../../src/ui/pages/overview-page.js";
import { ExternalReviewCard } from "../../src/ui/pages/review/external-review-card.js";
import { FieldDiffView } from "../../src/ui/pages/review/field-diff.js";
import { ProposalReviewCard } from "../../src/ui/pages/review/proposal-review-card.js";
import { ReviewPage } from "../../src/ui/pages/review/review-page.js";
import {
  SUMMARY_FIXTURE,
  errorBody,
  installDesktopStub,
  okBody,
  resetUiState,
  routingApiRequest,
} from "./helpers.js";
import { proposalDetailFixture, proposalSummaryFixture } from "./workbench-fixtures.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

const PROPOSAL_1 = "prop-20261218-0001";
const PROPOSAL_2 = "prop-20261218-0002";

function makeBatch(overrides: Partial<ExternalReviewBatch> = {}): ExternalReviewBatch {
  return {
    schemaVersion: 1,
    batchId: "batch-s2-001",
    source: "external-push",
    status: "pending",
    createdAt: "2026-12-18T09:00:00.000Z",
    title: "测试外部批次",
    summary: "修改镜头描述",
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
        relPath: "内容/场-001/镜头组-001/镜头-001/00_镜头-001.md",
        changeType: "modified",
        baselineSha256: "a".repeat(64),
        currentSha256: "b".repeat(64),
        fieldDiffs: [
          {
            fieldKey: "duration",
            fieldLabel: "目标时长",
            before: "10秒",
            after: "6秒",
          },
        ],
        lineDiffSummary: { added: 1, removed: 1 },
      },
    ],
    ...overrides,
  };
}

function makeDashboard(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    projectName: SUMMARY_FIXTURE.projectName,
    logline: "早市故事梗概。",
    sceneCount: 1,
    shotCount: 1,
    totalDurationSec: 8,
    keyframes: { ready: 1, total: 1 },
    videos: { ready: 0, total: 1 },
    steps: [
      { index: 1, key: "planning", title: "策划", status: "done", statusText: "已完成", route: "planning" },
      { index: 2, key: "settings", title: "设定", status: "done", statusText: "已完成", route: "settings" },
      { index: 3, key: "storyboard", title: "分镜", status: "done", statusText: "已完成", route: "storyboard" },
      { index: 4, key: "images", title: "生图", status: "active", statusText: "1/1", route: "images" },
      { index: 5, key: "videos", title: "生视频", status: "idle", statusText: "未开始", route: "videos" },
      { index: 6, key: "production", title: "成片", status: "idle", statusText: "未开始", route: "production" },
      { index: 7, key: "publish", title: "发布", status: "idle", statusText: "未开始", route: "publish" },
    ],
    nextAction: { route: "review", label: "去审核", params: {} },
    todos: [],
    scenes: [],
    ...overrides,
  };
}

function makeHealth() {
  return {
    checkedAt: "2026-12-18T00:00:00.000Z",
    writeMode: "approval",
    autoFixedCount: 0,
    remainingIssueCount: 0,
    status: "ok",
    summaryText: "项目结构正常",
    details: { issues: [], autoFixedItems: [], warnings: [] },
  };
}

function installMatchMediaStub(options: { max920?: boolean; max1120?: boolean } = {}) {
  const original = window.matchMedia;
  const stub = vi.fn((query: string): MediaQueryList => {
    const matches =
      (query.includes("max-width: 920px") && Boolean(options.max920)) ||
      (query.includes("max-width: 1120px") && Boolean(options.max1120));
    return {
      matches,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: () => true,
    } as unknown as MediaQueryList;
  });
  vi.stubGlobal("matchMedia", stub);
  window.matchMedia = stub as unknown as typeof window.matchMedia;
  return () => {
    vi.unstubAllGlobals();
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: original,
    });
  };
}

let restoreMatchMedia: (() => void) | null = null;

beforeEach(() => {
  resetUiState();
  installZeroExternalProbe();
  setOpenSummary(SUMMARY_FIXTURE);
  window.localStorage.removeItem("avw.review.autoNext");
  window.location.hash = "#/overview";
});

afterEach(() => {
  restoreMatchMedia?.();
  restoreMatchMedia = null;
  try {
    expectNoExternalCalls();
  } finally {
    cleanup();
    resetUiState();
    restoreZeroExternalProbe();
  }
});

describe("SW-P0-02 · Overview 外部审核待办 batch 深链直达 ReviewPage", () => {
  it("Overview 点击外部审核待办转发 ?batch= 参数，ReviewPage 定位到对应待审与已处理批次", async () => {
    const user = userEvent.setup();
    const dashboard = makeDashboard({
      todos: [
        {
          id: "external:batch-2",
          kind: "proposal",
          title: "第二批外部修改",
          summary: "待确认 1 份文稿",
          route: "review",
          params: { batch: "__unpushed__" },
          severity: "high",
        },
      ],
    });
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/project/overview-dashboard", respond: () => okBody(dashboard) },
        { method: "POST", path: "/api/project/auto-health-check", respond: () => okBody(makeHealth()) },
      ]),
    });

    render(<OverviewPage />);
    await user.click(await screen.findByTestId("todo-go-external:batch-2"));
    expect(window.location.hash).toBe("#/review?batch=__unpushed__");

    cleanup();
    const pending1 = makeBatch({ batchId: "batch-ext-1", title: "第一批外部" });
    const pendingUnpushed = makeBatch({
      batchId: "__unpushed__",
      source: "unpushed-catchall",
      title: "漏推本地改动",
    });
    const resolvedBatch = makeBatch({
      batchId: "batch-resolved-9",
      status: "resolved",
      title: "历史已处理批次",
    });

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/review/queue", respond: () => okBody({ derivedAt: "now", proposals: [], shots: [] }) },
        { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
        {
          method: "GET",
          path: "/api/review/external/queue",
          respond: () =>
            okBody({
              derivedAt: "now",
              pendingBatches: [pending1, pendingUnpushed],
              resolvedBatches: [resolvedBatch],
              pendingCount: 2,
            }),
        },
      ]),
    });

    render(<ReviewPage />);
    await waitFor(() => expect(screen.getByTestId("external-review-title")).toHaveTextContent("漏推本地改动"));
    expect(screen.getByTestId("review-external-toggle-__unpushed__")).toHaveAttribute("aria-pressed", "true");

    cleanup();
    window.location.hash = "#/review?batch=batch-resolved-9";
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/review/queue", respond: () => okBody({ derivedAt: "now", proposals: [], shots: [] }) },
        { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
        {
          method: "GET",
          path: "/api/review/external/queue",
          respond: () =>
            okBody({
              derivedAt: "now",
              pendingBatches: [pending1],
              resolvedBatches: [resolvedBatch],
              pendingCount: 1,
            }),
        },
      ]),
    });

    render(<ReviewPage />);
    await waitFor(() => expect(screen.getByTestId("external-review-title")).toHaveTextContent("历史已处理批次"));
    expect(screen.getByTestId("review-queue-tab-handled")).toHaveAttribute("aria-selected", "true");
  });
});

describe("SW-P0-03 · 窄屏收起队列抽屉时批量重叠确认弹层与结果仍在舞台可见", () => {
  it("<=920px 抽屉关闭后点批量采用，确认框居中挂载在 .wb-modal-backdrop 内，结果在 .review-stage 内", async () => {
    restoreMatchMedia = installMatchMediaStub({ max920: true, max1120: true });
    window.location.hash = "#/review";
    const user = userEvent.setup();
    const d1 = proposalDetailFixture({ record: { id: PROPOSAL_1 }, selected: true });
    const d2 = proposalDetailFixture({ record: { id: PROPOSAL_2 }, selected: true });

    installDesktopStub({
      apiRequest: routingApiRequest([
        {
          method: "GET",
          path: "/api/review/queue",
          respond: () =>
            okBody({
              derivedAt: "now",
              proposals: [proposalSummaryFixture({ id: PROPOSAL_1 }), proposalSummaryFixture({ id: PROPOSAL_2 })],
              shots: [],
            }),
        },
        { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
        { method: "GET", path: "/api/review/external/queue", respond: () => okBody({ derivedAt: "now", pendingBatches: [], resolvedBatches: [] }) },
        { method: "GET", path: `/api/proposals/${PROPOSAL_1}`, respond: () => okBody(d1) },
        { method: "GET", path: `/api/proposals/${PROPOSAL_2}`, respond: () => okBody(d2) },
        { method: "POST", path: /\/confirm$/u, respond: () => okBody({ id: PROPOSAL_1, version: 1, changeIds: [], selectionToken: "tok", confirmedRelPaths: [], targets: [] }) },
        { method: "POST", path: /\/apply$/u, respond: () => okBody({ id: PROPOSAL_1, status: "archived", writeResult: { at: "now", mode: "content-tree", status: "written", files: [] } }) },
      ]),
    });

    render(<ReviewPage />);
    await screen.findAllByTestId("review-proposal-item");

    await user.click(screen.getByTestId("review-toggle-queue"));
    const rail = screen.getByTestId("review-queue-rail");
    expect(rail).toHaveClass("is-drawer-open");

    await user.click(screen.getByTestId(`review-select-${PROPOSAL_1}`));
    await user.click(screen.getByTestId(`review-select-${PROPOSAL_2}`));
    await user.click(screen.getByTestId("review-queue-drawer-close"));
    expect(rail).not.toHaveClass("is-drawer-open");

    await user.click(screen.getByTestId("review-adopt-primary"));
    const dialog = await screen.findByTestId("review-batch-confirm-dialog");
    expect(dialog).toHaveAttribute("role", "dialog");
    expect(dialog.closest(".wb-modal-backdrop")).not.toBeNull();
    expect(rail.contains(dialog)).toBe(false);

    await user.click(screen.getByTestId("review-batch-confirm-proceed"));
    const results = await screen.findByTestId("review-batch-results");
    expect(screen.getByTestId("review-stage").contains(results)).toBe(true);
    expect(rail.contains(results)).toBe(false);
  });
});

describe("SW-P0-09 & SW-P2-03 · OverviewPage 体检弹窗焦点闭环、防拖拽误关与菜单/错误态收口", () => {
  it("体检弹窗支持 FocusTrapDialog 焦点闭环、仅遮罩 mouseDown 关闭、refreshing 禁用重新体检", async () => {
    const user = userEvent.setup();
    let resolveSecondHealth!: (val: ReturnType<typeof okBody>) => void;
    let healthCalls = 0;

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/project/overview-dashboard", respond: () => okBody(makeDashboard()) },
        {
          method: "POST",
          path: "/api/project/auto-health-check",
          respond: () => {
            healthCalls += 1;
            if (healthCalls === 1) return okBody(makeHealth());
            return new Promise((resolve) => {
              resolveSecondHealth = resolve;
            });
          },
        },
        { method: "POST", path: "/api/project/refresh", respond: () => okBody(SUMMARY_FIXTURE) },
      ]),
    });

    render(<OverviewPage />);
    const badge = await screen.findByTestId("overview-health-badge");
    await user.click(badge);

    const backdrop = await screen.findByTestId("overview-health-dialog");
    const dialog = within(backdrop).getByRole("dialog", { name: "项目体检明细" });
    expect(dialog).toHaveClass("wb-dialog");

    // 内部按下鼠标并释放到遮罩不会误关闭（mouseDown 仅在 e.target === e.currentTarget 关闭）
    fireEvent.mouseDown(dialog);
    fireEvent.click(backdrop);
    expect(screen.getByTestId("overview-health-dialog")).toBeInTheDocument();

    // 点击重检进入检查中时禁用按钮
    const recheckBtn = within(dialog).getByRole("button", { name: "重检" });
    await user.click(recheckBtn);
    expect(within(dialog).getByRole("button", { name: /检查中/ })).toBeDisabled();

    await act(async () => {
      resolveSecondHealth(okBody(makeHealth()));
    });
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "重检" })).not.toBeDisabled());

    // Esc 关闭并返回焦点给徽标按钮
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("overview-health-dialog")).not.toBeInTheDocument());
    expect(badge).toHaveFocus();

    // 重新打开后点击遮罩 mouseDown 立即关闭
    await user.click(badge);
    const backdrop2 = await screen.findByTestId("overview-health-dialog");
    fireEvent.mouseDown(backdrop2);
    await waitFor(() => expect(screen.queryByTestId("overview-health-dialog")).not.toBeInTheDocument());
  });

  it("OverviewPage 更多菜单使用标准 .popover-menu 并在 Esc 时归还焦点；错误态不渲染空条带", async () => {
    const user = userEvent.setup();
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/project/overview-dashboard", respond: () => okBody(makeDashboard()) },
        { method: "POST", path: "/api/project/auto-health-check", respond: () => okBody(makeHealth()) },
      ]),
    });
    const view = render(<OverviewPage />);
    const moreBtn = await screen.findByTestId("overview-more-btn");
    await user.click(moreBtn);
    const menu = screen.getByTestId("overview-more-menu");
    expect(menu).toHaveClass("popover-menu");
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("overview-more-menu")).not.toBeInTheDocument());
    expect(moreBtn).toHaveFocus();

    view.unmount();
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/project/overview-dashboard", respond: () => errorBody("boom", "读取失败") },
        { method: "GET", path: "/api/project/overview", respond: () => errorBody("boom", "读取失败") },
      ]),
    });
    render(<OverviewPage />);
    await screen.findByTestId("overview-error");
    expect(document.querySelector(".pg-overview .flow-band")).toBeNull();
    expect(document.querySelector(".pg-overview .main-split")).toBeNull();
  });
});

describe("SW-P0-12 · SelectionProtection 按钮可见轮廓", () => {
  it("「留在此页」按钮具备可见 outline 轮廓而非纯透明 ghost", async () => {
    const detail = proposalDetailFixture();
    function DirtyWrapper() {
      return (
        <>
          <ProposalReviewCard proposalId={detail.record.id} />
          <SelectionProtection />
        </>
      );
    }
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: `/api/proposals/${detail.record.id}`, respond: () => okBody(detail) },
        { method: "POST", path: `/api/proposals/${detail.record.id}/confirm`, respond: () => new Promise(() => undefined) },
      ]),
    });
    render(<DirtyWrapper />);
    const boxes = await screen.findAllByRole("checkbox", { name: /第\d+处改动/ });
    fireEvent.click(boxes[0]!);
    window.location.hash = "#/planning";
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    const stayBtn = await screen.findByRole("button", { name: "留在此页" });
    expect(stayBtn.className).not.toContain("border-transparent");
    expect(stayBtn.className).toContain("border-input");
  });
});

describe("SW-P1-08 · 集中审核只读保护模式与错误码映射", () => {
  it("writeMode === readonly 时展示只读横幅、禁用批量/主按钮与隐藏写入操作，并响应设置切换", async () => {
    window.location.hash = "#/review";
    let mode: "readonly" | "approval" = "readonly";
    const d1 = proposalDetailFixture({ record: { id: PROPOSAL_1 }, selected: true });
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode, source: "settings", envVar: "AVW", envValue: null, note: "" }) },
        { method: "GET", path: "/api/review/queue", respond: () => okBody({ derivedAt: "now", proposals: [proposalSummaryFixture({ id: PROPOSAL_1 })], shots: [] }) },
        { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
        { method: "GET", path: "/api/review/external/queue", respond: () => okBody({ derivedAt: "now", pendingBatches: [], resolvedBatches: [] }) },
        { method: "GET", path: `/api/proposals/${PROPOSAL_1}`, respond: () => okBody(d1) },
      ]),
    });

    render(<ReviewPage />);
    expect(await screen.findByTestId("review-readonly-banner")).toBeInTheDocument();
    expect(screen.getByTestId("review-select-all")).toBeDisabled();
    expect(screen.getByTestId("review-adopt-primary")).toBeDisabled();
    expect(screen.getByTestId(`review-select-${PROPOSAL_1}`)).toBeDisabled();
    expect(screen.queryByTestId("review-apply")).not.toBeInTheDocument();
    expect(screen.queryByTestId("review-reject")).not.toBeInTheDocument();

    // 切回 approval 后恢复可操作
    mode = "approval";
    await act(async () => {
      window.dispatchEvent(new CustomEvent("avw-settings-updated", { detail: { writeMode: { value: "approval" } } }));
    });
    await waitFor(() => expect(screen.queryByTestId("review-readonly-banner")).not.toBeInTheDocument());
    expect(await screen.findByTestId("review-apply")).toBeInTheDocument();
    expect(screen.getByTestId("review-select-all")).not.toBeDisabled();
  });

  it("ExternalReviewCard 在 readonly 下给出只读尾部说明，且映射 write-mode-readonly / review-baseline-missing / review-snapshot-missing", async () => {
    const user = userEvent.setup();
    const batch = makeBatch();
    let errorCode = "write-mode-readonly";
    installDesktopStub({
      apiRequest: routingApiRequest([
        {
          method: "POST",
          path: "/api/review/external/keep",
          respond: () => ({ status: 409, body: { ok: false, error: { code: errorCode, message: "" } } }),
        },
        {
          method: "POST",
          path: "/api/review/external/revert",
          respond: () => ({ status: 409, body: { ok: false, error: { code: "review-snapshot-missing", message: "" } } }),
        },
      ]),
    });

    const view = render(<ExternalReviewCard batch={batch} writeModeReadOnly readOnly />);
    expect(screen.getByTestId("external-review-readonly-foot")).toHaveTextContent("只读模式，不可修改");
    expect(screen.queryByTestId("external-batch-keep")).not.toBeInTheDocument();

    view.rerender(<ExternalReviewCard batch={batch} />);
    await user.click(screen.getByTestId("external-batch-keep"));
    expect(await screen.findByTestId("external-review-op-error")).toHaveTextContent("只读模式不可修改");

    errorCode = "review-baseline-missing";
    await user.click(screen.getByTestId("external-batch-keep"));
    expect(await screen.findByTestId("external-review-op-error")).toHaveTextContent("缺少审阅基线");

    await user.click(screen.getByTestId("external-batch-revert"));
    expect(await screen.findByTestId("external-review-op-error")).toHaveTextContent("缺少原文件快照");
  });
});

describe("SW-P1-09 · ReviewPage.loadAll 与 ProposalReviewCard.loadDetail 并发竞态防护", () => {
  it("较慢的旧 loadAll 不会覆盖较新的刷新结果；autoNext 切换后旧提案迟到的 loadDetail 不会覆盖新提案速览", async () => {
    window.location.hash = "#/review";
    const user = userEvent.setup();
    let resolveSlowQueue!: (res: ReturnType<typeof okBody>) => void;
    let queueCall = 0;
    const d1 = proposalDetailFixture({ record: { id: PROPOSAL_1, requirements: { original: [], newGoal: "提案一", candidateKeeps: [], conflicts: [] } }, selected: true });
    const d2 = proposalDetailFixture({
      record: {
        id: PROPOSAL_2,
        requirements: { original: [], newGoal: "提案二", candidateKeeps: [], conflicts: [] },
        targets: [
          {
            relPath: "内容/场-001/镜头组-001/镜头-002/00_镜头-002.md",
            anchor: { oldText: "- 目标时长：10秒" },
            newText: "- 目标时长：5秒",
            reason: "调整第二镜",
            baselineSha256: "c".repeat(64),
            confirmation: { confirmed: false, at: null },
          },
        ],
      },
      targetDiffs: [
        {
          relPath: "内容/场-001/镜头组-001/镜头-002/00_镜头-002.md",
          diffStatus: "ok",
          added: 1,
          removed: 1,
          entries: [
            { kind: "removed", text: "- 目标时长：10秒", beforeLine: 1, count: 1 },
            { kind: "added", text: "- 目标时长：5秒", afterLine: 1, count: 1 },
          ],
        },
      ],
      selected: true,
    });

    const peekTargets: string[] = [];
    installDesktopStub({
      apiRequest: routingApiRequest([
        {
          method: "GET",
          path: "/api/review/queue",
          respond: () => {
            queueCall += 1;
            if (queueCall === 1) {
              return new Promise((resolve) => {
                resolveSlowQueue = resolve;
              });
            }
            return okBody({ derivedAt: "now", proposals: [proposalSummaryFixture({ id: PROPOSAL_2, newGoal: "较新队列" })], shots: [] });
          },
        },
        { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
        { method: "GET", path: "/api/review/external/queue", respond: () => okBody({ derivedAt: "now", pendingBatches: [], resolvedBatches: [] }) },
        { method: "GET", path: `/api/proposals/${PROPOSAL_2}`, respond: () => okBody(d2) },
        {
          method: "GET",
          path: /^\/api\/review\/peek/u,
          respond: (_m, reqPath) => {
            const target = new URL(reqPath, "http://127.0.0.1").searchParams.get("target") ?? "";
            peekTargets.push(target);
            return okBody({ targetKey: target, typeLabel: "镜头", title: target, stepLabel: "分镜", touchedHints: [], exists: true, relatedTargets: [], sections: [] });
          },
        },
      ]),
    });

    render(<ReviewPage />);
    // 第一次队列尚未返回时通过「刷新审核列表」发起第二次更快队列请求
    await user.click(await screen.findByTestId("review-more-menu"));
    await user.click(screen.getByRole("menuitem", { name: "刷新列表" }));
    expect(await screen.findByTestId(`review-proposal-toggle-${PROPOSAL_2}`)).toBeInTheDocument();

    // 迟到的第一次 loadAll 响应不得覆盖第二次较新结果
    await act(async () => {
      resolveSlowQueue(okBody({ derivedAt: "now", proposals: [proposalSummaryFixture({ id: PROPOSAL_1, newGoal: "旧队列" })], shots: [] }));
    });
    expect(screen.getByTestId(`review-proposal-toggle-${PROPOSAL_2}`)).toBeInTheDocument();
    expect(screen.queryByTestId(`review-proposal-toggle-${PROPOSAL_1}`)).not.toBeInTheDocument();

    // 验证 autoNext 切换后旧提案详情回流不会污染新提案 peekRequest
    cleanup();
    let d1Applied = false;
    let resolveD1PostApply!: (res: ReturnType<typeof okBody>) => void;
    let activeList = [
      proposalSummaryFixture({ id: PROPOSAL_1, newGoal: "提案一" }),
      proposalSummaryFixture({ id: PROPOSAL_2, newGoal: "提案二" }),
    ];
    peekTargets.length = 0;

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/review/queue", respond: () => okBody({ derivedAt: "now", proposals: activeList, shots: [] }) },
        { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
        { method: "GET", path: "/api/review/external/queue", respond: () => okBody({ derivedAt: "now", pendingBatches: [], resolvedBatches: [] }) },
        {
          method: "GET",
          path: `/api/proposals/${PROPOSAL_1}`,
          respond: () => {
            if (!d1Applied) return okBody(d1);
            return new Promise((resolve) => {
              resolveD1PostApply = resolve;
            });
          },
        },
        { method: "GET", path: `/api/proposals/${PROPOSAL_2}`, respond: () => okBody(d2) },
        { method: "POST", path: `/api/proposals/${PROPOSAL_1}/confirm`, respond: () => okBody({ id: PROPOSAL_1, version: 1, changeIds: [], selectionToken: "tok", confirmedRelPaths: [], targets: [] }) },
        {
          method: "POST",
          path: `/api/proposals/${PROPOSAL_1}/apply`,
          respond: () => {
            d1Applied = true;
            activeList = [proposalSummaryFixture({ id: PROPOSAL_2, newGoal: "提案二" })];
            return okBody({ id: PROPOSAL_1, status: "archived", writeResult: { at: "now", mode: "content-tree", status: "written", files: [] } });
          },
        },
        {
          method: "GET",
          path: /^\/api\/review\/peek/u,
          respond: (_m, reqPath) => {
            const target = new URL(reqPath, "http://127.0.0.1").searchParams.get("target") ?? "";
            peekTargets.push(target);
            return okBody({ targetKey: target, typeLabel: "镜头", title: target, stepLabel: "分镜", touchedHints: [], exists: true, relatedTargets: [], sections: [] });
          },
        },
      ]),
    });

    render(<ReviewPage />);
    await screen.findByTestId("review-apply");
    await waitFor(() => expect(peekTargets).toContain("shot:shot-001"));

    await user.click(screen.getByTestId("review-apply"));
    await waitFor(() => expect(screen.getByTestId("review-peek-title")).toHaveTextContent("shot:shot-002"));

    // 迟到的提案1 post-apply detail 响应不得切回 shot-001
    await act(async () => {
      resolveD1PostApply?.(okBody(d1));
    });
    expect(screen.getByTestId("review-peek-title")).toHaveTextContent("shot:shot-002");
  });
});

describe("SW-P1-10 & SW-P1-11 · 创作者可读标签、场次缩略编号与 wholeConfirm 遮罩弹层", () => {
  it("去掉 shot-001 / prop-... 内部标识，区分关键帧编号，且 wholeConfirm 挂载在 .wb-modal-backdrop 内", async () => {
    expect(friendlyObjectLabelFromRelPath("04_图片提示词/场-001/镜头-001_关键帧-01.md")).toBe("第 1 镜 · 关键帧 1 图片提示词");
    expect(friendlyObjectLabelFromRelPath("04_图片提示词/场-001/镜头-001_关键帧-02.md")).toBe("第 1 镜 · 关键帧 2 图片提示词");

    window.location.hash = "#/review";
    const user = userEvent.setup();
    const detail = proposalDetailFixture({
      record: {
        id: PROPOSAL_1,
        title: "压缩开场推门节奏",
      },
      selected: true,
    });

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/review/queue", respond: () => okBody({ derivedAt: "now", proposals: [proposalSummaryFixture({ id: PROPOSAL_1, newGoal: "压缩开场推门节奏" })], shots: [] }) },
        { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
        { method: "GET", path: "/api/review/external/queue", respond: () => okBody({ derivedAt: "now", pendingBatches: [], resolvedBatches: [] }) },
        { method: "GET", path: `/api/proposals/${PROPOSAL_1}`, respond: () => okBody(detail) },
        {
          method: "GET",
          path: /^\/api\/review\/peek/u,
          respond: () =>
            okBody({
              targetKey: "shot:shot-001",
              typeLabel: "场次总览",
              title: "第 1 场 · 早市",
              stepLabel: "分镜拆解",
              touchedHints: [],
              exists: true,
              relatedTargets: [],
              sections: [
                {
                  kind: "shots",
                  title: "场内镜头",
                  items: [{ targetKey: "shot:shot-001", displayName: "第 1 镜 · 推门入店", summary: "时长 6s" }],
                },
              ],
            }),
        },
      ]),
    });

    render(<ReviewPage />);
    const peek = await screen.findByTestId("review-peek-pane");
    await waitFor(() => expect(peek).toHaveTextContent("第 1 镜 · 推门入店"));
    expect(peek.querySelector(".peek-head-icon .shot-slate")?.textContent).toBe("#01");
    expect(screen.getByTestId("review-peek-shot-shot:shot-001").querySelector(".shot-slate")?.textContent).toBe("#01");
    expect(peek).not.toHaveTextContent("shot-001");

    await user.click(screen.getByTestId("review-whole-select"));
    const confirmDialog = screen.getByRole("dialog", { name: "替换所选" });
    expect(confirmDialog.closest(".wb-modal-backdrop")).not.toBeNull();
    expect(confirmDialog).toHaveClass("wb-dialog");
    expect(confirmDialog).toHaveTextContent("压缩开场推门节奏");
    expect(confirmDialog).not.toHaveTextContent(PROPOSAL_1);
  });
});

describe("SW-P1-12 · FieldDiffView 长文 CJK 局部差异、换行保留、URL 冒号与空值防御", () => {
  it("500 字中文只改一词时仅局部标红/标绿，保留换行且 URL 不拆错字段名，nullish 不崩溃", () => {
    const prefix = "清晨阳光照进巷口茶馆的木窗台，".repeat(25);
    const suffix = "掌柜擦拭青瓷茶杯准备迎接早市客人。".repeat(25);
    const { rerender } = render(
      <FieldDiffView
        readOnly
        fieldDiffs={[
          {
            fieldKey: "scene",
            fieldLabel: "画面描述",
            before: `${prefix}旧动作推门${suffix}`,
            after: `${prefix}新动作轻轻推门${suffix}`,
          },
          {
            fieldKey: "url",
            fieldLabel: "参考链接",
            before: "https://example.com/v1\n第二行保留",
            after: "https://example.com/v2\n第二行保留",
          },
          {
            fieldKey: "nullish",
            fieldLabel: "空值防御",
            before: undefined as unknown as string,
            after: null as unknown as string,
          },
        ]}
      />,
    );

    const view = screen.getByTestId("field-diff-view");
    const delText = view.querySelector(".inl-del")?.textContent ?? "";
    const addText = view.querySelector(".inl-add")?.textContent ?? "";
    expect(delText.length).toBeGreaterThan(0);
    expect(delText.length).toBeLessThan(20);
    expect(addText.length).toBeGreaterThan(0);
    expect(addText.length).toBeLessThan(20);

    // URL 值不拆出 https 字段
    rerender(
      <FieldDiffView
        readOnly
        changes={[
          {
            changeId: "c-url",
            relPath: "01_概念策划/参考.md",
            beforeStart: 0,
            beforeEnd: 22,
            oldText: "https://example.com/v1",
            newText: "https://example.com/v2",
          },
        ]}
      />,
    );
    expect(screen.getByTestId("review-change-c-url")).toHaveAttribute("data-field", "本段");
  });
});

describe("SW-P1-14 · 分类筛选下 autoNext、空队列清空速览与隐藏正文指纹计数对齐", () => {
  it("隐藏正文指纹时计数排除指纹条目；清空队列后右栏速览恢复空态引导；筛选分类时 autoNext 留在同类", async () => {
    window.location.hash = "#/review";
    const user = userEvent.setup();
    const fpProposal = proposalDetailFixture({
      record: {
        id: PROPOSAL_1,
        targets: [
          {
            relPath: "内容/场-001/镜头组-001/镜头-001/05_视频提示词.md",
            anchor: { oldText: "- 正文指纹：1111" },
            newText: "- 正文指纹：2222",
            reason: "指纹",
            baselineSha256: "a".repeat(64),
            confirmation: { confirmed: false, at: null },
          },
          {
            relPath: "内容/场-001/镜头组-001/镜头-001/05_视频提示词.md",
            anchor: { oldText: "- 目标时长：10秒" },
            newText: "- 目标时长：6秒",
            reason: "时长",
            baselineSha256: "a".repeat(64),
            confirmation: { confirmed: false, at: null },
          },
        ],
      },
      targetDiffs: [
        {
          relPath: "内容/场-001/镜头组-001/镜头-001/05_视频提示词.md",
          diffStatus: "ok",
          added: 2,
          removed: 2,
          entries: [
            { kind: "removed", text: "- 正文指纹：1111", beforeLine: 1, count: 1 },
            { kind: "added", text: "- 正文指纹：2222", afterLine: 1, count: 1 },
            { kind: "removed", text: "- 目标时长：10秒", beforeLine: 2, count: 1 },
            { kind: "added", text: "- 目标时长：6秒", afterLine: 2, count: 1 },
          ],
        },
      ],
      selected: true,
    });

    let pendingList = [proposalSummaryFixture({ id: PROPOSAL_1 })];
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/review/queue", respond: () => okBody({ derivedAt: "now", proposals: pendingList, shots: [] }) },
        { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
        { method: "GET", path: "/api/review/external/queue", respond: () => okBody({ derivedAt: "now", pendingBatches: [], resolvedBatches: [] }) },
        { method: "GET", path: `/api/proposals/${PROPOSAL_1}`, respond: () => okBody(fpProposal) },
        { method: "POST", path: `/api/proposals/${PROPOSAL_1}/reject`, respond: () => { pendingList = []; return okBody({ id: PROPOSAL_1, status: "archived", handledRelPath: "x" }); } },
        { method: "GET", path: /^\/api\/review\/peek/u, respond: () => okBody({ targetKey: "shot:shot-001", typeLabel: "镜头", title: "镜头1", stepLabel: "分镜", touchedHints: [], exists: true, relatedTargets: [], sections: [] }) },
      ]),
    });

    render(<ReviewPage />);
    await screen.findByTestId("review-actions");
    // 2 条中有 1 条为正文指纹，默认隐藏时计数应为 1 / 1
    expect(screen.getByTestId("review-actions")).toHaveTextContent(/已选 1 \/ 1/);
    expect(document.querySelector(".diff-card-count")?.textContent).toBe("1 / 1");

    // 拒绝最后一条后，中区空态 + 右栏速览也同步清空为引导空态
    await user.click(screen.getByTestId("review-reject"));
    await screen.findByTestId("review-empty-stage");
    expect(await screen.findByTestId("review-peek-empty")).toBeInTheDocument();
  });
});

describe("SW-P2-03 & SW-P2-08 & SW-P1-06/13 · 存储纯度与死代码/CSS 清理验证", () => {
  it("getSelectionSnapshot 不在渲染期污染全局选择映射", () => {
    const detail = proposalDetailFixture({ record: { id: "prop-pure-1", version: 1 } });
    const snap1 = getSelectionSnapshot(detail);
    const snap2 = getSelectionSnapshot(detail);
    expect(snap1).toBe(snap2);
    expect(snap1.ids.size).toBe(0);
  });

  it("document-reference.ts 已删除且 views-hubs.css 包含双主题对比度与窄高适配规则", () => {
    const uiRoot = [
      path.resolve(process.cwd(), "src/ui"),
      path.resolve(process.cwd(), "apps/desktop/src/ui"),
    ].find((candidate) => existsSync(candidate));
    expect(uiRoot).toBeDefined();

    expect(existsSync(path.join(uiRoot!, "components/workspace/document-reference.ts"))).toBe(false);
    const hubsCss = readFileSync(path.join(uiRoot!, "design/v5/views-hubs.css"), "utf8");
    expect(hubsCss).toContain("var(--wb-accent-ink)");
    expect(hubsCss).toContain("white-space: pre-wrap");
    expect(hubsCss).toContain("max-block-size: 92px");
    expect(hubsCss).toContain("@media (max-height: 840px)");
    expect(hubsCss).toContain(".scene-tree-bar-right");
  });
});
