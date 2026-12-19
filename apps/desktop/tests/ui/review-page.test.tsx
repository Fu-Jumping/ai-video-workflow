// @vitest-environment jsdom
// 集中审核界面测试 —— V5-P1 原型三栏外壳（ws-toolbar / queue-rail / review-stage / peek-pane）：
// 队列双页签与 chip 筛选、单条与批量写入、自动切下一条、整组勾选、字段级改动视图与全文模式、
// 已处理只读回看、总览待办跳转与 ?proposal= 直达。
import "@testing-library/jest-dom/vitest";

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ReviewPage } from "../../src/ui/pages/review/review-page.js";
import { SUMMARY_FIXTURE, errorBody, installDesktopStub, okBody, resetUiState, routingApiRequest, type ApiRoute } from "./helpers.js";
import { proposalDetailFixture, proposalSummaryFixture } from "./workbench-fixtures.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import type { ExternalReviewQueueView } from "../../src/ui/lib/review-peek-client.js";
import type { ProposalSummaryItem, ReviewQueueView } from "../../src/ui/lib/workbench-contracts.js";

const PROPOSAL_ID = "prop-20261027-0001";
const PROPOSAL_ID_2 = "prop-20261027-0002";

function queueFixture(options: { proposals?: ProposalSummaryItem[] } = {}): ReviewQueueView {
  return {
    derivedAt: "2026-10-28T08:00:00.000Z",
    proposals: options.proposals ?? [proposalSummaryFixture()],
    shots: [],
  };
}

function renderReview(routes: ApiRoute[]) {
  setOpenSummary(SUMMARY_FIXTURE);
  const withDefaultExternal: ApiRoute[] = [
    ...routes,
    {
      method: "GET",
      path: "/api/review/external/queue",
      respond: () => okBody({ derivedAt: "now", pendingBatches: [], resolvedBatches: [], pendingCount: 0 }),
    },
  ];
  const api = routingApiRequest(withDefaultExternal);
  installDesktopStub({ apiRequest: api });
  render(<ReviewPage />);
  return { api };
}

function detailRoutes(ids: string[]): ApiRoute[] {
  return ids.map((id) => ({
    method: "GET",
    path: new RegExp(`^/api/proposals/${id}$`),
    respond: () => okBody(proposalDetailFixture({ record: { id }, selected: true })),
  }));
}

/** 右栏「原内容速览」：一条被本条提案改到的 kv 字段（原型黄框 + 「本条拟改」）。 */
function peekRoute(): ApiRoute {
  return {
    method: "GET",
    path: new RegExp("^/api/review/peek"),
    respond: () =>
      okBody({
        targetKey: "doc:core",
        typeLabel: "镜头设定",
        title: "镜头 001",
        stepLabel: "第 3 步 分镜",
        touchedHints: ["目标时长"],
        exists: true,
        relatedTargets: [],
        sections: [
          {
            kind: "kv",
            title: "镜头参数",
            rows: [
              { key: "duration", label: "目标时长", value: "10秒", touched: true, hint: "本条提案拟改为 6秒" },
              { key: "camera", label: "机位", value: "近景手持" },
            ],
          },
        ],
      }),
  };
}

/** 左栏页签的计数徽标（原型 anchor-tab-num）。 */
function tabNum(testId: string): string {
  return screen.getByTestId(testId).querySelector(".anchor-tab-num")?.textContent ?? "";
}

beforeEach(() => {
  resetUiState();
  window.localStorage.removeItem("avw.review.autoNext");
  window.location.hash = "#/review";
});

afterEach(() => {
  cleanup();
});

describe("集中审核 · 原型三栏外壳", () => {
  it("左栏显示待审/已处理计数并自动选中首条展开中区卡；批量条只在勾选后出现", async () => {
    const { api } = renderReview([
      { method: "GET", path: "/api/review/queue", respond: () => okBody(queueFixture()) },
      { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
      ...detailRoutes([PROPOSAL_ID]),
    ]);
    expect(await screen.findByTestId("review-queue-rail")).toBeInTheDocument();
    await waitFor(() => expect(tabNum("review-queue-tab-pending")).toBe("1"));
    expect(tabNum("review-queue-tab-handled")).toBe("0");

    await screen.findByTestId("proposal-review-card");
    await waitFor(() => expect(screen.getByTestId("review-actions")).toHaveTextContent(/已选 3 \/ 3/));
    // 原型行为：未勾选任何队列项时，工具栏不渲染批量条
    expect(screen.queryByTestId("review-batch-bar")).not.toBeInTheDocument();
    expect(api.calls("GET", "/api/review/queue")).toBe(1);
  });

  it("中区渲染字段级改动：字段名 + 旧值删除线 + 新值，右栏速览同步黄框标亮", async () => {
    const user = userEvent.setup();
    renderReview([
      { method: "GET", path: "/api/review/queue", respond: () => okBody(queueFixture()) },
      { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
      ...detailRoutes([PROPOSAL_ID]),
      peekRoute(),
    ]);
    await screen.findByTestId("proposal-review-card");
    const fieldDiff = (await screen.findAllByTestId("field-diff-view"))[0]!;
    expect(fieldDiff).toHaveTextContent("目标时长");
    expect(fieldDiff.querySelector(".kv-val--old")).toHaveTextContent("10秒");
    expect(fieldDiff.querySelector(".kv-val--new")).toHaveTextContent("6秒");

    await user.click(screen.getByTestId("review-peek-open-primary"));
    const peek = await screen.findByTestId("review-peek-pane");
    expect(await screen.findByTestId("review-peek-title")).toHaveTextContent("镜头 001");
    const touched = await waitFor(() => {
      const node = peek.querySelector(".peek-kv-item.is-touched");
      expect(node).not.toBeNull();
      return node as HTMLElement;
    });
    expect(touched.querySelector(".peek-touched-tag")?.textContent ?? "").toContain("本条拟改");
    expect(touched).toHaveTextContent("10秒");
  });

  it("全空待审显示空态；?shot= 参数空态展示前往「生成任务与选片」按钮", async () => {
    const user = userEvent.setup();
    renderReview([
      {
        method: "GET",
        path: "/api/review/queue",
        respond: () => okBody({ derivedAt: "2026-10-28T08:00:00.000Z", proposals: [], shots: [] }),
      },
      { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
    ]);
    await screen.findByTestId("review-empty-stage");
    cleanup();

    window.location.hash = "#/review?shot=shot-002";
    renderReview([
      { method: "GET", path: "/api/review/queue", respond: () => okBody({ derivedAt: "now", proposals: [], shots: [] }) },
      { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
    ]);
    const redirectEmpty = await screen.findByTestId("review-shot-redirect-empty");
    expect(redirectEmpty).toBeInTheDocument();
    await user.click(screen.getByTestId("review-go-generation"));
    expect(window.location.hash).toBe("#/generation");
  });
});

describe("集中审核 · 确认写入与拒绝动作链", () => {
  function routesFor(overrides: ApiRoute[] = []): ApiRoute[] {
    return [
      { method: "GET", path: "/api/review/queue", respond: () => okBody(queueFixture()) },
      { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
      ...detailRoutes([PROPOSAL_ID]),
      ...overrides,
    ];
  }

  it("确认并写入：confirm（全部目标）→ apply，两个端点各一次", async () => {
    const user = userEvent.setup();
    const { api } = renderReview(
      routesFor([
        { method: "POST", path: `/api/proposals/${PROPOSAL_ID}/confirm`, respond: () => okBody({ id: PROPOSAL_ID, version: 1, changeIds: [], selectionToken: "selection-token", confirmedRelPaths: [], targets: [] }) },
        { method: "POST", path: `/api/proposals/${PROPOSAL_ID}/apply`, respond: () => okBody({ id: PROPOSAL_ID, status: "archived", writeResult: { at: "t", mode: "content-tree", status: "written", files: [] } }) },
      ]),
    );
    await screen.findByTestId("review-actions");
    await user.click(screen.getByTestId("review-apply"));
    await waitFor(() => expect(api.calls("POST", `/api/proposals/${PROPOSAL_ID}/confirm`)).toBe(1));
    expect(api.calls("POST", `/api/proposals/${PROPOSAL_ID}/apply`)).toBe(1);
  });

  it("工具栏主按钮「采用勾选」与卡片内「确认采用」等价：都只写入一次", async () => {
    const user = userEvent.setup();
    const { api } = renderReview(
      routesFor([
        { method: "POST", path: `/api/proposals/${PROPOSAL_ID}/confirm`, respond: () => okBody({ id: PROPOSAL_ID, version: 1, changeIds: [], selectionToken: "selection-token", confirmedRelPaths: [], targets: [] }) },
        { method: "POST", path: `/api/proposals/${PROPOSAL_ID}/apply`, respond: () => okBody({ id: PROPOSAL_ID, status: "archived", writeResult: { at: "t", mode: "content-tree", status: "written", files: [] } }) },
      ]),
    );
    await screen.findByTestId("proposal-review-card");
    const primary = await screen.findByTestId("review-adopt-primary");
    await waitFor(() => expect(primary).not.toBeDisabled());
    expect(screen.getByTestId("review-adopt-label")).toHaveTextContent("采用");
    await user.click(primary);
    await waitFor(() => expect(api.calls("POST", `/api/proposals/${PROPOSAL_ID}/confirm`)).toBe(1));
    expect(api.calls("POST", `/api/proposals/${PROPOSAL_ID}/apply`)).toBe(1);
  });

  it("拒绝：POST reject 一次，关闭自动切下一条后停在原地看回执", async () => {
    const user = userEvent.setup();
    const { api } = renderReview(
      routesFor([{ method: "POST", path: `/api/proposals/${PROPOSAL_ID}/reject`, respond: () => okBody({ id: PROPOSAL_ID, status: "archived", handledRelPath: "x" }) }]),
    );
    await screen.findByTestId("review-actions");
    await user.click(screen.getByTestId("review-auto-next"));
    expect(screen.getByTestId("review-auto-next")).toHaveAttribute("aria-pressed", "false");
    await user.click(screen.getByTestId("review-reject"));
    await waitFor(() => expect(api.calls("POST", `/api/proposals/${PROPOSAL_ID}/reject`)).toBe(1));
    await screen.findByTestId("proposal-review-op-notice");
  });
});

describe("集中审核 · 批量写入的逐张隔离性", () => {
  it("两张提案批量写入：第一张成功、第二张冲突失败——互不牵连，回执逐张如实", async () => {
    const user = userEvent.setup();
    const { api } = renderReview([
      { method: "GET", path: "/api/review/queue", respond: () => okBody(queueFixture({ proposals: [proposalSummaryFixture(), proposalSummaryFixture({ id: PROPOSAL_ID_2 })] })) },
      { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
      ...detailRoutes([PROPOSAL_ID, PROPOSAL_ID_2]),
      { method: "POST", path: `/api/proposals/${PROPOSAL_ID}/confirm`, respond: () => okBody({ id: PROPOSAL_ID, version: 1, changeIds: [], selectionToken: "selection-token", confirmedRelPaths: [], targets: [] }) },
      { method: "POST", path: `/api/proposals/${PROPOSAL_ID}/apply`, respond: () => okBody({ id: PROPOSAL_ID, status: "archived", writeResult: { at: "t", mode: "content-tree", status: "written", files: [] } }) },
      { method: "POST", path: `/api/proposals/${PROPOSAL_ID_2}/confirm`, respond: () => okBody({ id: PROPOSAL_ID_2, version: 1, changeIds: [], selectionToken: "selection-token", confirmedRelPaths: [], targets: [] }) },
      { method: "POST", path: `/api/proposals/${PROPOSAL_ID_2}/apply`, respond: () => errorBody("baseline-conflict", "磁盘基线已变化") },
    ]);
    await screen.findAllByTestId("review-proposal-item");
    await user.click(screen.getByTestId(`review-select-${PROPOSAL_ID}`));
    await user.click(screen.getByTestId(`review-select-${PROPOSAL_ID_2}`));
    const bar = await screen.findByTestId("review-batch-bar");
    expect(bar).toHaveTextContent("已选 2");
    expect(screen.getByTestId("review-adopt-label")).toHaveTextContent("采用 (2)");

    await user.click(screen.getByTestId("review-adopt-primary"));
    // 两条提案改同一批文件 → 触发重叠写入确认
    const proceedBtn = await screen.findByTestId("review-batch-confirm-proceed");
    await user.click(proceedBtn);

    const results = await screen.findByTestId("review-batch-results");
    expect(results).toBeInTheDocument();
    expect(screen.getByTestId(`review-batch-result-${PROPOSAL_ID}`)).toHaveTextContent("已写入");
    expect(screen.getByTestId(`review-batch-result-${PROPOSAL_ID_2}`)).toHaveTextContent("磁盘基线已变化");
    expect(api.calls("POST", `/api/proposals/${PROPOSAL_ID}/confirm`)).toBe(1);
    expect(api.calls("POST", `/api/proposals/${PROPOSAL_ID}/apply`)).toBe(1);
    expect(api.calls("POST", `/api/proposals/${PROPOSAL_ID_2}/confirm`)).toBe(1);
    expect(api.calls("POST", `/api/proposals/${PROPOSAL_ID_2}/apply`)).toBe(1);
  });

  it("批量拒绝：逐张 reject，全部成功", async () => {
    const user = userEvent.setup();
    const { api } = renderReview([
      { method: "GET", path: "/api/review/queue", respond: () => okBody(queueFixture({ proposals: [proposalSummaryFixture(), proposalSummaryFixture({ id: PROPOSAL_ID_2 })] })) },
      { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
      { method: "POST", path: `/api/proposals/${PROPOSAL_ID}/reject`, respond: () => okBody({ id: PROPOSAL_ID, status: "archived", handledRelPath: "x" }) },
      { method: "POST", path: `/api/proposals/${PROPOSAL_ID_2}/reject`, respond: () => okBody({ id: PROPOSAL_ID_2, status: "archived", handledRelPath: "y" }) },
    ]);
    await screen.findAllByTestId("review-proposal-item");
    await user.click(screen.getByTestId(`review-select-${PROPOSAL_ID}`));
    await user.click(screen.getByTestId(`review-select-${PROPOSAL_ID_2}`));
    await user.click(await screen.findByTestId("review-batch-reject"));
    await screen.findByTestId("review-batch-results");
    expect(api.calls("POST", `/api/proposals/${PROPOSAL_ID}/reject`)).toBe(1);
    expect(api.calls("POST", `/api/proposals/${PROPOSAL_ID_2}/reject`)).toBe(1);
  });
});

describe("集中审核 · 自动切下一条与分组/阅读模式", () => {
  it("默认开启自动切下一条；写入第一条后自动切入第二条", async () => {
    const user = userEvent.setup();
    let pendingList = [proposalSummaryFixture(), proposalSummaryFixture({ id: PROPOSAL_ID_2 })];
    renderReview([
      { method: "GET", path: "/api/review/queue", respond: () => okBody(queueFixture({ proposals: pendingList })) },
      { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
      ...detailRoutes([PROPOSAL_ID, PROPOSAL_ID_2]),
      { method: "POST", path: `/api/proposals/${PROPOSAL_ID}/confirm`, respond: () => okBody({ id: PROPOSAL_ID, version: 1, changeIds: [], selectionToken: "selection-token", confirmedRelPaths: [], targets: [] }) },
      {
        method: "POST",
        path: `/api/proposals/${PROPOSAL_ID}/apply`,
        respond: () => {
          pendingList = [proposalSummaryFixture({ id: PROPOSAL_ID_2 })];
          return okBody({ id: PROPOSAL_ID, status: "archived", writeResult: { at: "t", mode: "content-tree", status: "written", files: [] } });
        },
      },
    ]);
    const autoNext = await screen.findByTestId("review-auto-next");
    expect(autoNext).toHaveAttribute("aria-pressed", "true");
    await screen.findByTestId("review-actions");
    await user.click(screen.getByTestId("review-apply"));
    await waitFor(() =>
      expect(screen.getByTestId(`review-proposal-toggle-${PROPOSAL_ID_2}`)).toHaveAttribute("aria-pressed", "true"),
    );
  });

  it("整组取消再整组勾选；改动/全文切换会追加上下文块", async () => {
    const user = userEvent.setup();
    const longContext = Array.from({ length: 8 }, (_, index) => `上下文第 ${index + 1} 行`).join("\n");
    const detail = proposalDetailFixture({
      targetDiffs: [
        {
          relPath: "内容/场-001/镜头组-001/镜头-001/00_镜头-001.md",
          diffStatus: "ok",
          added: 1,
          removed: 1,
          context: 16,
          entries: [
            { kind: "context", text: longContext, beforeLine: 1, afterLine: 1, count: 8 },
            { kind: "removed", text: "- 目标时长：10秒", beforeLine: 9, count: 1 },
            { kind: "added", text: "- 目标时长：6秒", afterLine: 9, count: 1 },
            { kind: "context", text: longContext, beforeLine: 10, afterLine: 10, count: 8 },
          ],
        },
      ],
    });
    renderReview([
      { method: "GET", path: "/api/review/queue", respond: () => okBody(queueFixture()) },
      { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
      { method: "GET", path: new RegExp(`^/api/proposals/${PROPOSAL_ID}$`), respond: () => okBody({ ...detail, selection: { version: 1, changeIds: detail.changes.map((c) => c.changeId) } }) },
    ]);
    await screen.findByTestId("review-actions");
    const groupToggle = screen.getAllByTestId("review-group-toggle")[0]!;
    expect(groupToggle).toHaveTextContent("取消本组");
    await user.click(groupToggle);
    expect(screen.getByTestId("review-actions")).toHaveTextContent(/已选 0 \/ 3/);
    await user.click(screen.getAllByTestId("review-group-toggle")[0]!);
    expect(screen.getByTestId("review-actions")).toHaveTextContent(/已选 3 \/ 3/);

    expect(screen.queryByTestId("field-diff-context")).not.toBeInTheDocument();
    await user.click(screen.getByTestId("review-diff-mode"));
    expect(screen.getByTestId("review-diff-mode")).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByTestId("field-diff-context")).toHaveTextContent("上下文第 1 行");
  });

  it("已处理页签只读回看提案详情（不渲染审校操作按钮）", async () => {
    const user = userEvent.setup();
    renderReview([
      { method: "GET", path: "/api/review/queue", respond: () => okBody(queueFixture({ proposals: [] })) },
      { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [proposalSummaryFixture({ status: "archived" as never, flags: ["written"] })] }) },
      ...detailRoutes([PROPOSAL_ID]),
    ]);
    await user.click(await screen.findByTestId("review-queue-tab-handled"));
    await screen.findByTestId("proposal-review-card");
    expect(screen.queryByTestId("review-actions")).not.toBeInTheDocument();
    expect(screen.queryByTestId("review-select-all")).toBeDisabled();
  });
});

describe("总览页待办区 → 审核屏跳转", () => {
  function overviewStubWithReviewData(): void {
    installDesktopStub({
      apiRequest: routingApiRequest([
        {
          method: "GET",
          path: "/api/project/overview",
          respond: () =>
            okBody({
              projectName: SUMMARY_FIXTURE.projectName,
              logline: "夹具梗概。",
              currentStep: "04_图片提示词",
              shotCount: 3,
              pendingProposals: ["工作记录/修改提案/待确认/prop-20261027-0001.proposal.json"],
            }),
        },
        {
          method: "GET",
          path: "/api/project/overview-dashboard",
          respond: () =>
            okBody({
              projectName: SUMMARY_FIXTURE.projectName,
              logline: "夹具梗概。",
              sceneCount: 1,
              shotCount: 2,
              totalDurationSec: 10,
              keyframes: { ready: 1, total: 2 },
              videos: { ready: 0, total: 2 },
              steps: [
                { index: 1, key: "planning", title: "策划", status: "done", statusText: "已完成", route: "planning" },
                { index: 2, key: "settings", title: "设定", status: "done", statusText: "1/1 定妆", route: "settings" },
                { index: 3, key: "storyboard", title: "分镜", status: "done", statusText: "1场 2镜", route: "storyboard" },
                { index: 4, key: "images", title: "生图", status: "active", statusText: "1/2", route: "images" },
                { index: 5, key: "videos", title: "生视频", status: "idle", statusText: "0/2", route: "videos" },
                { index: 6, key: "production", title: "成片", status: "idle", statusText: "未开始", route: "production" },
                { index: 7, key: "publish", title: "发布", status: "idle", statusText: "未开始", route: "publish" },
              ],
              nextAction: { route: "review", label: "确认修改提案", params: {} },
              todos: [
                {
                  id: `proposal-${PROPOSAL_ID}`,
                  kind: "proposal",
                  title: "待确认修改提案",
                  summary: "有一份文本修改建议等待确认",
                  route: "review",
                  params: { proposal: PROPOSAL_ID },
                  severity: "high",
                },
                {
                  id: "media-shot-002",
                  kind: "media",
                  title: "镜头-002 视频待选片",
                  summary: "候选已就绪，请前往生成暗房选定",
                  route: "generation",
                  params: { tab: "pick", category: "video" },
                  shotId: "shot-002",
                  sceneId: "scene-001",
                  severity: "normal",
                },
              ],
              scenes: [
                {
                  sceneId: "scene-001",
                  number: 1,
                  title: "云上早市的清晨",
                  readyUnits: 1,
                  totalUnits: 4,
                  readyPct: 25,
                  shots: [
                    { shotId: "shot-001", number: 1, name: "镜头-001", durationSec: 5, kf: "ok", vid: "todo", todoCount: 0 },
                    { shotId: "shot-002", number: 2, name: "镜头-002", durationSec: 5, kf: "pending", vid: "todo", todoCount: 1 },
                  ],
                },
              ],
            }),
        },
        {
          method: "POST",
          path: "/api/project/auto-health-check",
          respond: () =>
            okBody({
              checkedAt: "2026-12-09T00:00:00Z",
              writeMode: "approval",
              autoFixedCount: 0,
              remainingIssueCount: 0,
              status: "ok",
              summaryText: "项目结构正常",
              details: { issues: [], autoFixedItems: [], warnings: [] },
            }),
        },
        {
          method: "GET",
          path: "/api/project/media-status",
          respond: () =>
            okBody({
              totalAssets: 3,
              readyAssets: 1,
              pending: ["关键帧·镜头-001·keyframe-01 候选1：等你看"],
              byShot: [
                { shotId: "shot-001", totalAssets: 2, readyAssets: 1, pending: ["关键帧·镜头-001·keyframe-01 候选1：等你看"] },
                { shotId: "shot-002", totalAssets: 1, readyAssets: 0, pending: ["视频·镜头-002·视频 候选1：等你看"] },
              ],
            }),
        },
      ]),
    });
  }

  it("总览主推 CTA 进审核屏；待确认提案待办点击带提案参数跳转", async () => {
    const user = userEvent.setup();
    setOpenSummary(SUMMARY_FIXTURE);
    overviewStubWithReviewData();
    const { OverviewPage } = await import("../../src/ui/pages/overview-page.js");
    render(<OverviewPage />);
    await waitFor(() => expect(screen.getByTestId("overview-next-cta")).not.toBeDisabled());
    await user.click(screen.getByTestId("overview-next-cta"));
    expect(window.location.hash).toBe("#/review");

    window.location.hash = "#/overview";
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    await screen.findByTestId(`todo-go-proposal-${PROPOSAL_ID}`);
    await user.click(screen.getByTestId(`todo-go-proposal-${PROPOSAL_ID}`));
    expect(window.location.hash).toBe(`#/review?proposal=${PROPOSAL_ID}`);
  });

  it("素材待办进暗房选片台；场次结构镜头行进入分镜工作区", async () => {
    const user = userEvent.setup();
    setOpenSummary(SUMMARY_FIXTURE);
    overviewStubWithReviewData();
    const { OverviewPage } = await import("../../src/ui/pages/overview-page.js");
    render(<OverviewPage />);
    await screen.findByTestId("todo-go-media-shot-002");
    await user.click(screen.getByTestId("todo-go-media-shot-002"));
    expect(window.location.hash).toBe("#/generation");

    window.location.hash = "#/overview";
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    await user.click(await screen.findByTestId("overview-toggle-all-scenes"));
    await user.click(screen.getByText("镜头-002").closest("button")!);
    expect(window.location.hash).toBe("#/storyboard?shot=shot-002");
  });

  it("#/review?proposal=… 打开即高亮选中对应提案", async () => {
    window.location.hash = `#/review?proposal=${PROPOSAL_ID}`;
    renderReview([
      { method: "GET", path: "/api/review/queue", respond: () => okBody(queueFixture()) },
      { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
      ...detailRoutes([PROPOSAL_ID]),
    ]);
    await screen.findByTestId("proposal-review-card");
    expect(screen.getByTestId(`review-proposal-toggle-${PROPOSAL_ID}`)).toHaveAttribute("aria-pressed", "true");
  });
});

function externalQueueFixture(): ExternalReviewQueueView {
  return {
    derivedAt: "2026-12-16T10:00:00.000Z",
    pendingCount: 2,
    pendingBatches: [
      {
        schemaVersion: 1,
        batchId: "batch-ext-001",
        source: "external-push",
        status: "pending",
        createdAt: "2026-12-16T09:50:00.000Z",
        title: "优化镜头 001 时长与动作描述",
        summary: "把镜头 001 的目标时长压缩至 6 秒，加强推门压迫感。",
        groupNote: "第 1 组：节奏收紧",
        checks: {
          verifyIssueCount: 0,
          verifyIssues: [],
          lintWarningCount: 1,
          lintWarnings: [{ code: "prompt-meta-language", message: "镜头 001 英文关键词缺少镜头焦段说明", path: "内容/场-001/镜头组-001/镜头-001/00_镜头-001.md" }],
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
                fieldKey: "targetDuration",
                fieldLabel: "核心参数 · 目标时长",
                before: "- 目标时长：10秒",
                after: "- 目标时长：6秒",
              },
            ],
            lineDiffSummary: { added: 1, removed: 1 },
          },
        ],
      },
      {
        schemaVersion: 1,
        batchId: "__unpushed__",
        source: "unpushed-catchall",
        status: "pending",
        createdAt: "2026-12-16T09:55:00.000Z",
        title: "未推送的本地改动",
        summary: "检测到 1 个未经过 review push 登记的改动文件。",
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
            relPath: "内容/场-001/镜头组-001/镜头-002/00_镜头-002.md",
            changeType: "modified",
            baselineSha256: "c".repeat(64),
            currentSha256: "d".repeat(64),
            fieldDiffs: [
              {
                fieldKey: "targetDuration",
                fieldLabel: "核心参数 · 目标时长",
                before: "- 目标时长：10秒",
                after: "- 目标时长：15秒",
              },
            ],
            lineDiffSummary: { added: 1, removed: 1 },
          },
        ],
      },
    ],
    resolvedBatches: [
      {
        schemaVersion: 1,
        batchId: "batch-ext-old",
        source: "external-push",
        status: "resolved",
        createdAt: "2026-12-16T08:00:00.000Z",
        resolvedAt: "2026-12-16T08:05:00.000Z",
        title: "已保留的历史批次",
        summary: "先前已确认保留。",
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
            relPath: "01_概念策划/01_核心概念.md",
            changeType: "modified",
            baselineSha256: "e".repeat(64),
            currentSha256: "f".repeat(64),
            fieldDiffs: [],
            lineDiffSummary: { added: 1, removed: 0 },
            resolution: "kept",
            resolvedAt: "2026-12-16T08:05:00.000Z",
          },
        ],
      },
    ],
  };
}

describe("外部 AI 推送审阅与漏推兜底", () => {
  it("展示外部推送批次与漏推兜底项、校验徽标展开、字段改动、右栏黄框联动以及保留/撤销/提修改操作", async () => {
    const user = userEvent.setup();
    const writeTextSpy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: writeTextSpy },
      configurable: true,
    });

    const extQueue = externalQueueFixture();
    const peekBatches: string[] = [];
    const keptPayloads: unknown[] = [];
    const revertedPayloads: unknown[] = [];
    const annotatePayloads: unknown[] = [];

    renderReview([
      { method: "GET", path: "/api/review/queue", respond: () => okBody(queueFixture({ proposals: [] })) },
      { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
      { method: "GET", path: "/api/review/external/queue", respond: () => okBody(extQueue) },
      {
        method: "GET",
        path: new RegExp("^/api/review/peek"),
        respond: (_method, reqPath) => {
          const url = new URL(reqPath, "http://127.0.0.1");
          peekBatches.push(url.searchParams.get("batchId") ?? "");
          return okBody({
            targetKey: "doc:内容/场-001/镜头组-001/镜头-001/00_镜头-001.md",
            typeLabel: "镜头设定",
            title: "镜头 001",
            stepLabel: "第 3 步 分镜",
            touchedHints: ["目标时长"],
            exists: true,
            relatedTargets: [],
            sections: [
              {
                kind: "kv",
                title: "镜头参数",
                rows: [{ key: "duration", label: "目标时长", value: "6秒", touched: true, hint: "本次外部推送已改动" }],
              },
            ],
          });
        },
      },
      {
        method: "POST",
        path: "/api/review/external/keep",
        respond: (_method, _reqPath, body) => {
          keptPayloads.push(body);
          return okBody({
            acceptedRelPaths: ["内容/场-001/镜头组-001/镜头-001/00_镜头-001.md"],
            updatedBatchIds: ["batch-ext-001"],
            resolvedBatchIds: ["batch-ext-001"],
          });
        },
      },
      {
        method: "POST",
        path: "/api/review/external/revert",
        respond: (_method, _reqPath, body) => {
          revertedPayloads.push(body);
          return okBody({
            revertedRelPaths: ["内容/场-001/镜头组-001/镜头-001/00_镜头-001.md"],
            reassembled: true,
            updatedBatchIds: ["batch-ext-001"],
            resolvedBatchIds: ["batch-ext-001"],
          });
        },
      },
      {
        method: "POST",
        path: "/api/review/external/annotate",
        respond: (_method, _reqPath, body) => {
          annotatePayloads.push(body);
          return okBody({
            annotationRelPath: "文档/智能体工作区/待返修批注.md",
            writtenAt: "2026-12-16T10:05:00.000Z",
            clipboardText: "请按批注返修：把时长改为 8 秒，然后执行 review push",
          });
        },
      },
    ]);

    // 1. 左栏计数与外部批次标题渲染
    await waitFor(() => expect(tabNum("review-queue-tab-pending")).toBe("2"));
    expect(tabNum("review-queue-tab-handled")).toBe("1");
    expect(await screen.findByTestId("external-review-title")).toHaveTextContent("优化镜头 001 时长与动作描述");
    expect(screen.getByTestId("external-review-source-badge")).toHaveTextContent("外部推送");
    expect(screen.getByTestId("review-external-toggle-__unpushed__")).toHaveTextContent("未推送");

    // 2. 右栏联动附带 batchId 并标黄
    await waitFor(() => expect(peekBatches).toContain("batch-ext-001"));
    await waitFor(() => {
      const touchedRow = document.querySelector('.peek-kv-item.is-touched[data-touched="true"]');
      expect(touchedRow).not.toBeNull();
      expect(touchedRow).toHaveTextContent("目标时长");
    });

    // 3. 校验徽标展开
    await user.click(screen.getByTestId("external-check-lint"));
    expect(await screen.findByTestId("external-check-details-lint")).toHaveTextContent("镜头 001 英文关键词缺少镜头焦段说明");

    // 4. 提修改（写批注文件 + 自动复制返修指令）
    const relPath = "内容/场-001/镜头组-001/镜头-001/00_镜头-001.md";
    await user.click(screen.getByTestId(`external-file-annotate-${relPath}`));
    await user.type(screen.getByTestId("external-annotate-input"), "改成 8 秒并补充推门风声");
    await user.click(screen.getByTestId("external-annotate-submit"));
    await waitFor(() => expect(annotatePayloads).toHaveLength(1));
    expect(annotatePayloads[0]).toMatchObject({
      batchId: "batch-ext-001",
      relPath,
      instruction: "改成 8 秒并补充推门风声",
    });
    expect(writeTextSpy).toHaveBeenCalledWith("请按批注返修：把时长改为 8 秒，然后执行 review push");
    expect(await screen.findByTestId("external-review-op-notice")).toHaveTextContent("待返修批注.md");

    // 5. 保留单文件（自动切下一条到 __unpushed__）
    await user.click(screen.getByTestId(`external-file-keep-${relPath}`));
    await waitFor(() => expect(keptPayloads).toHaveLength(1));
    expect(keptPayloads[0]).toEqual({ batchId: "batch-ext-001", relPaths: [relPath] });
    await waitFor(() =>
      expect(screen.getByTestId("review-external-toggle-__unpushed__")).toHaveAttribute("aria-pressed", "true"),
    );

    // 6. 对自动切入的 __unpushed__ 执行整批撤销
    await user.click(screen.getByTestId("external-batch-revert"));
    await waitFor(() => expect(revertedPayloads).toHaveLength(1));
    expect(revertedPayloads[0]).toEqual({
      batchId: "__unpushed__",
      relPaths: ["内容/场-001/镜头组-001/镜头-002/00_镜头-002.md"],
    });
  });

  it("外部批次保留遇到 409 review-file-drifted 冲突时，展示中文冲突标题与可读提示", async () => {
    const user = userEvent.setup();
    const relPath = "01_概念策划/故事内核.md";
    const extQueue: ExternalReviewQueueView = {
      derivedAt: "2026-12-17T08:00:00.000Z",
      pendingCount: 1,
      pendingBatches: [
        {
          schemaVersion: 1,
          batchId: "batch-drift-001",
          source: "external-push",
          status: "pending",
          createdAt: "2026-12-17T08:00:00.000Z",
          title: "修订故事内核",
          summary: "旧批次改动",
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
              relPath,
              changeType: "modified",
              baselineSha256: "a".repeat(64),
              currentSha256: "b".repeat(64),
              fieldDiffs: [{ fieldKey: "section:root", fieldLabel: "正文", before: "V0", after: "V1" }],
              lineDiffSummary: { added: 1, removed: 1 },
            },
          ],
        },
      ],
      resolvedBatches: [],
    };
    renderReview([
      { method: "GET", path: "/api/review/queue", respond: () => okBody(queueFixture({ proposals: [] })) },
      { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
      { method: "GET", path: "/api/review/external/queue", respond: () => okBody(extQueue) },
      peekRoute(),
      {
        method: "POST",
        path: "/api/review/external/keep",
        respond: () => ({
          status: 409,
          body: {
            ok: false,
            error: {
              code: "review-file-drifted",
              message:
                "以下文稿自本批次推送后已被外部再次修改：01_概念策划/故事内核.md。请刷新审核队列并核对最新批次。",
            },
          },
        }),
      },
    ]);

    await screen.findByTestId("external-review-title");
    await user.click(screen.getByTestId(`external-file-keep-${relPath}`));
    const errBox = await screen.findByTestId("external-review-op-error");
    expect(errBox).toHaveTextContent("文稿已变动，存在冲突");
    expect(errBox).toHaveTextContent("刷新审核队列");
  });

  it("右栏速览切换 is-collapsed-desktop、review-more-menu 展开/关闭，且默认隐藏「正文指纹」支持切换显示", async () => {
    const user = userEvent.setup();
    const proposalWithFingerprint = proposalDetailFixture({
      record: {
        id: PROPOSAL_ID,
        targets: [
          {
            relPath: "内容/场-001/镜头组-001/镜头-001/05_视频提示词.md",
            anchor: { oldText: "- 正文指纹：111122223333" },
            newText: "- 正文指纹：444455556666",
            reason: "更新正文指纹",
            baselineSha256: "a".repeat(64),
            confirmation: { confirmed: false, at: null },
          },
          {
            relPath: "内容/场-001/镜头组-001/镜头-001/05_视频提示词.md",
            anchor: { oldText: "- 目标时长：10秒" },
            newText: "- 目标时长：6秒",
            reason: "调整时长",
            baselineSha256: "a".repeat(64),
            confirmation: { confirmed: false, at: null },
          },
        ],
      },
      selected: true,
      targetDiffs: [
        {
          relPath: "内容/场-001/镜头组-001/镜头-001/05_视频提示词.md",
          diffStatus: "ok",
          added: 2,
          removed: 2,
          entries: [
            { kind: "removed", text: "- 正文指纹：111122223333", beforeLine: 1, count: 1 },
            { kind: "added", text: "- 正文指纹：444455556666", afterLine: 1, count: 1 },
            { kind: "removed", text: "- 目标时长：10秒", beforeLine: 2, count: 1 },
            { kind: "added", text: "- 目标时长：6秒", afterLine: 2, count: 1 },
          ],
        },
      ],
    });
    renderReview([
      { method: "GET", path: "/api/review/queue", respond: () => okBody(queueFixture()) },
      { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
      { method: "GET", path: new RegExp(`^/api/proposals/${PROPOSAL_ID}$`), respond: () => okBody(proposalWithFingerprint) },
      {
        method: "GET",
        path: new RegExp("^/api/review/peek"),
        respond: () =>
          okBody({
            targetKey: "shot:shot-001",
            typeLabel: "镜头分镜",
            title: "镜头 001",
            stepLabel: "分镜拆解",
            touchedHints: [],
            exists: true,
            relatedTargets: [],
            sections: [
              {
                kind: "kv",
                title: "镜头属性",
                rows: [
                  { key: "duration", label: "目标时长", value: "10秒" },
                  { key: "fp", label: "技术 · 正文指纹", value: "abcdef123456" },
                ],
              },
              {
                kind: "prose",
                title: "视频提示词正文",
                text: "- 正文指纹：abcdef123456\n画面推近门口。",
                lines: [
                  { lineNumber: 1, text: "- 正文指纹：abcdef123456" },
                  { lineNumber: 2, text: "画面推近门口。" },
                ],
              },
            ],
          }),
      },
    ]);

    const peek = await screen.findByTestId("review-peek-pane");
    expect(peek).not.toHaveAttribute("hidden");
    expect(peek).not.toHaveClass("is-collapsed-desktop");

    await waitFor(() => expect(peek).toHaveTextContent("画面推近门口。"));
    expect(peek).not.toHaveTextContent("正文指纹");

    await user.click(screen.getByTestId("review-toggle-peek"));
    expect(peek).toHaveClass("is-collapsed-desktop");
    expect(peek).not.toHaveAttribute("hidden");

    const fieldDiff = await screen.findByTestId("field-diff-view");
    expect(fieldDiff).toHaveTextContent("目标时长");
    expect(fieldDiff).not.toHaveTextContent("正文指纹");

    const moreBtn = screen.getByTestId("review-more-menu");
    const menu = document.querySelector('[aria-label="审核更多操作"]') as HTMLElement;
    expect(menu).not.toBeNull();
    expect(menu).toHaveAttribute("hidden");

    await user.click(moreBtn);
    expect(screen.getByRole("menu", { name: "审核更多操作" })).not.toHaveAttribute("hidden");

    await user.keyboard("{Escape}");
    expect(menu).toHaveAttribute("hidden");

    await user.click(moreBtn);
    expect(menu).not.toHaveAttribute("hidden");
    await user.click(screen.getByTestId("review-toggle-fingerprint"));
    expect(menu).toHaveAttribute("hidden");
    expect(screen.getByTestId("field-diff-view")).toHaveTextContent("正文指纹");
    expect(peek).toHaveTextContent("正文指纹");
  });
});
