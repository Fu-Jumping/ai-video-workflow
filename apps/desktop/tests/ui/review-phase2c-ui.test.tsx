// @vitest-environment jsdom
// 模块 2C 前端 UI 测试：
// 1. 外部批次右栏默认「改后现稿」（view=disk、标「当前改动」），一键切换「改前原稿」（view=baseline、标「改前原句」），
//    added 切 baseline 展示「本文件为本次新建，改前无原稿」，deleted 在 disk 展示「查看改前原稿」引导切换按钮；
// 2. 提案模式右栏保持「原内容速览」与「本条拟改」100% 不动且不展示视角切换与 view= 查询参数；
// 3. 409 自动汇总总单冲突横幅展示「一键重新拼装总单并刷新对比」并调用 POST /api/review/external/realign-auto，
//    非自动总单 409 不展示该按钮；
// 4. 无基线老项目展示引导条与「立即建立对照原稿」，点击调用 POST /api/review/external/baseline-init 并刷新队列；
// 5. 已处理列表展示统计、归档按钮与底部「加载更多历史记录（剩余 X 条）」分页追加。
import "@testing-library/jest-dom/vitest";

import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PROJECT_FILES_CHANGED_EVENT } from "../../src/ui/components/workspace/external-files-changed-banner.js";
import type { ExternalReviewBatchView } from "../../src/ui/lib/review-peek-client.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { ReviewPage } from "../../src/ui/pages/review/review-page.js";
import { installDesktopStub, okBody, resetUiState, routingApiRequest, SUMMARY_FIXTURE } from "./helpers.js";
import { proposalDetailFixture, proposalSummaryFixture } from "./workbench-fixtures.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

function makeExternalBatch(overrides: Partial<ExternalReviewBatchView> = {}): ExternalReviewBatchView {
  return {
    schemaVersion: 1,
    batchId: "batch-2c-ui-001",
    source: "external-push",
    status: "pending",
    createdAt: "2026-12-21T10:00:00.000Z",
    title: "外部 AI 润色故事内核与总单",
    summary: "调整故事前提并同步视频发片提示词总单",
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
        relPath: "01_概念策划/故事内核.md",
        changeType: "modified",
        baselineSha256: "a".repeat(64),
        currentSha256: "b".repeat(64),
        fieldDiffs: [
          { fieldKey: "kv:一句话前提", fieldLabel: "一句话前提", before: "改前旧前提", after: "改后新前提" },
        ],
        lineDiffSummary: { added: 1, removed: 1 },
      },
    ],
    ...overrides,
  };
}

describe("模块 2C：右栏双视角、总单冲突一键重拼、无基线引导与已处理分页归档 UI", () => {
  beforeEach(() => {
    installZeroExternalProbe();
    resetUiState();
    setOpenSummary(SUMMARY_FIXTURE);
    window.localStorage.removeItem("avw.review.autoNext");
    window.location.hash = "#/review";
  });

  afterEach(() => {
    try {
      expectNoExternalCalls();
    } finally {
      cleanup();
      restoreZeroExternalProbe();
    }
  });

  it("外部右栏默认改后现稿（disk）并支持一键切换改前原稿（baseline），added 温和空态与 deleted 切换引导完整可用", async () => {
    const user = userEvent.setup();
    const peekUrls: string[] = [];

    const mixedBatch = makeExternalBatch({
      batchId: "batch-dual-001",
      files: [
        {
          relPath: "01_概念策划/故事内核.md",
          changeType: "modified",
          baselineSha256: "a".repeat(64),
          currentSha256: "b".repeat(64),
          fieldDiffs: [{ fieldKey: "kv:一句话前提", fieldLabel: "一句话前提", before: "旧前提", after: "新前提" }],
          lineDiffSummary: { added: 1, removed: 1 },
        },
        {
          relPath: "01_概念策划/新增番外.md",
          changeType: "added",
          baselineSha256: null,
          currentSha256: "c".repeat(64),
          fieldDiffs: [{ fieldKey: "kv:简介", fieldLabel: "简介", before: "", after: "新番外内容" }],
          lineDiffSummary: { added: 2, removed: 0 },
        },
        {
          relPath: "01_概念策划/待删旧稿.md",
          changeType: "deleted",
          baselineSha256: "d".repeat(64),
          currentSha256: null,
          fieldDiffs: [{ fieldKey: "kv:旧段落", fieldLabel: "旧段落", before: "删除前原句", after: "" }],
          lineDiffSummary: { added: 0, removed: 2 },
        },
      ],
    });

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/review/queue", respond: () => okBody({ derivedAt: "now", proposals: [], shots: [] }) },
        { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
        { method: "GET", path: "/api/review/external/annotations", respond: () => okBody({ annotations: [], openCount: 0, resolvedCount: 0 }) },
        {
          method: "GET",
          path: "/api/review/external/queue",
          respond: () =>
            okBody({
              derivedAt: "now",
              baselineStatus: "ready",
              pendingBatches: [mixedBatch],
              resolvedBatches: [],
              resolvedTotalCount: 0,
              resolvedHasMore: false,
              archivedCount: 0,
              pendingCount: 1,
            }),
        },
        {
          method: "GET",
          path: /^\/api\/review\/peek/u,
          respond: (_m, urlPath) => {
            peekUrls.push(urlPath);
            const parsed = new URL(urlPath, "http://127.0.0.1");
            const view = parsed.searchParams.get("view") ?? "disk";
            const rel = parsed.searchParams.get("path") ?? "";
            if (rel.includes("新增番外") && view === "baseline") {
              return okBody({
                targetKey: "doc:core",
                typeLabel: "文稿",
                title: "新增番外",
                stepLabel: "概念策划",
                touchedHints: [],
                exists: false,
                view: "baseline",
                baselineMissing: true,
                content: "",
                relatedTargets: [],
                sections: [],
              });
            }
            if (rel.includes("待删旧稿") && view === "disk") {
              return okBody({
                targetKey: "doc:core",
                typeLabel: "文稿",
                title: "待删旧稿",
                stepLabel: "概念策划",
                touchedHints: [],
                exists: false,
                view: "disk",
                relatedTargets: [],
                sections: [],
              });
            }
            if (rel.includes("待删旧稿") && view === "baseline") {
              return okBody({
                targetKey: "doc:core",
                typeLabel: "文稿",
                title: "待删旧稿",
                stepLabel: "概念策划",
                touchedHints: ["删除前原句"],
                exists: true,
                view: "baseline",
                baselineMissing: false,
                content: "删除前原句",
                relatedTargets: [],
                sections: [
                  {
                    kind: "prose",
                    title: "改前对照原稿",
                    text: "删除前原句",
                    lines: [{ lineNumber: 1, text: "删除前原句", touched: true }],
                  },
                ],
              });
            }
            if (view === "baseline") {
              return okBody({
                targetKey: "doc:core",
                typeLabel: "故事内核",
                title: "故事内核",
                stepLabel: "概念策划",
                touchedHints: ["旧前提"],
                exists: true,
                view: "baseline",
                baselineMissing: false,
                content: "- 一句话前提：旧前提",
                relatedTargets: [],
                sections: [
                  {
                    kind: "kv",
                    title: "设定字段",
                    rows: [{ key: "k1", label: "一句话前提", value: "旧前提", touched: true }],
                  },
                ],
              });
            }
            return okBody({
              targetKey: "doc:core",
              typeLabel: "故事内核",
              title: "故事内核",
              stepLabel: "概念策划",
              touchedHints: ["新前提"],
              exists: true,
              view: "disk",
              relatedTargets: [],
              sections: [
                {
                  kind: "kv",
                  title: "设定字段",
                  rows: [{ key: "k1", label: "一句话前提", value: "新前提", touched: true }],
                },
              ],
            });
          },
        },
      ]),
    });

    render(<ReviewPage />);

    // 默认选中「改后现稿」（disk）并标注「当前改动」
    const peekPane = await screen.findByTestId("review-peek-pane");
    const diskBtn = await screen.findByTestId("review-peek-view-disk");
    const baseBtn = await screen.findByTestId("review-peek-view-baseline");
    expect(diskBtn).toHaveAttribute("aria-pressed", "true");
    expect(baseBtn).toHaveAttribute("aria-pressed", "false");
    await waitFor(() => expect(peekPane).toHaveTextContent("新前提"));
    expect(peekPane).toHaveTextContent("当前改动");
    expect(peekUrls.some((u) => u.includes("view=disk"))).toBe(true);

    // 切到「改前原稿」（baseline）-> 标「改前原句」
    await user.click(baseBtn);
    await waitFor(() => expect(peekPane).toHaveTextContent("旧前提"));
    expect(peekPane).toHaveTextContent("改前原句");
    expect(peekUrls.some((u) => u.includes("view=baseline"))).toBe(true);

    // 点选「新增番外」（在 baseline 视角下显示温和空态）
    await user.click(screen.getByTestId("external-file-peek-01_概念策划/新增番外.md"));
    const missingBox = await screen.findByTestId("review-peek-baseline-missing");
    expect(missingBox).toHaveTextContent("本文件为本次新建，改前无原稿");

    // 切回 disk 视角点选「待删旧稿」-> 展示引导按钮，点击一键切换查看删除前原稿
    await user.click(diskBtn);
    await user.click(screen.getByTestId("external-file-peek-01_概念策划/待删旧稿.md"));
    const switchBtn = await screen.findByTestId("review-peek-switch-baseline-btn");
    await user.click(switchBtn);
    await waitFor(() => expect(peekPane).toHaveTextContent("删除前原句"));
    expect(peekPane).toHaveTextContent("改前原句");
  });

  it("提案模式右栏保持「原内容速览」与「本条拟改」红线不动，不渲染双视角切换且不发 view= 参数", async () => {
    const peekUrls: string[] = [];
    installDesktopStub({
      apiRequest: routingApiRequest([
        {
          method: "GET",
          path: "/api/review/queue",
          respond: () =>
            okBody({
              derivedAt: "now",
              proposals: [proposalSummaryFixture({ id: "prop-legacy-01", newGoal: "微调镜头一时长" })],
              shots: [],
            }),
        },
        { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
        { method: "GET", path: "/api/review/external/annotations", respond: () => okBody({ annotations: [], openCount: 0, resolvedCount: 0 }) },
        {
          method: "GET",
          path: "/api/review/external/queue",
          respond: () =>
            okBody({
              derivedAt: "now",
              baselineStatus: "ready",
              pendingBatches: [],
              resolvedBatches: [],
              resolvedTotalCount: 0,
              resolvedHasMore: false,
              archivedCount: 0,
              pendingCount: 0,
            }),
        },
        {
          method: "GET",
          path: "/api/proposals/prop-legacy-01",
          respond: () => okBody(proposalDetailFixture({ record: { id: "prop-legacy-01" }, selected: true })),
        },
        {
          method: "GET",
          path: /^\/api\/review\/peek/u,
          respond: (_m, urlPath) => {
            peekUrls.push(urlPath);
            return okBody({
              targetKey: "shot:shot-001",
              typeLabel: "原内容",
              title: "原内容速览",
              stepLabel: "分镜拆解",
              touchedHints: ["10秒"],
              exists: true,
              relatedTargets: [],
              sections: [
                {
                  kind: "kv",
                  title: "镜头属性",
                  rows: [{ key: "duration", label: "目标时长", value: "10秒", touched: true }],
                },
              ],
            });
          },
        },
      ]),
    });

    render(<ReviewPage />);

    const peekPane = await screen.findByTestId("review-peek-pane");
    await waitFor(() => expect(peekPane).toHaveTextContent("本条拟改"));
    expect(screen.getByTestId("review-peek-title")).toHaveTextContent("原内容速览");
    expect(screen.queryByTestId("review-peek-view-toggle")).not.toBeInTheDocument();
    expect(peekUrls.length).toBeGreaterThan(0);
    expect(peekUrls.every((u) => !u.includes("view="))).toBe(true);
  });

  it("409 自动汇总总单冲突横幅展示一键重拼按钮并调用 /realign-auto，非总单 409 不展示该按钮", async () => {
    const user = userEvent.setup();
    const realignPayloads: unknown[] = [];
    let realigned = false;
    const summaryRel = "05_视频生成/00_视频发片提示词总单.md";
    const shotRel = "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md";

    const conflictBatch = makeExternalBatch({
      batchId: "batch-conflict-001",
      files: [
        {
          relPath: summaryRel,
          changeType: "modified",
          baselineSha256: "a".repeat(64),
          currentSha256: "b".repeat(64),
          fieldDiffs: [{ fieldKey: "kv:镜头1", fieldLabel: "镜头1", before: "旧词", after: "新词" }],
          lineDiffSummary: { added: 1, removed: 1 },
        },
        {
          relPath: shotRel,
          changeType: "modified",
          baselineSha256: "c".repeat(64),
          currentSha256: "d".repeat(64),
          fieldDiffs: [{ fieldKey: "kv:目标时长", fieldLabel: "目标时长", before: "10秒", after: "8秒" }],
          lineDiffSummary: { added: 1, removed: 1 },
        },
      ],
    });

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/review/queue", respond: () => okBody({ derivedAt: "now", proposals: [], shots: [] }) },
        { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
        { method: "GET", path: "/api/review/external/annotations", respond: () => okBody({ annotations: [], openCount: 0, resolvedCount: 0 }) },
        {
          method: "GET",
          path: "/api/review/external/queue",
          respond: () =>
            okBody({
              derivedAt: "now",
              baselineStatus: "ready",
              pendingBatches: [
                {
                  ...conflictBatch,
                  files: conflictBatch.files.map((f) =>
                    f.relPath === summaryRel && realigned ? { ...f, currentSha256: "e".repeat(64) } : f,
                  ),
                },
              ],
              resolvedBatches: [],
              resolvedTotalCount: 0,
              resolvedHasMore: false,
              archivedCount: 0,
              pendingCount: 1,
            }),
        },
        {
          method: "GET",
          path: /^\/api\/review\/peek/u,
          respond: () =>
            okBody({
              targetKey: "doc:video-prompts",
              typeLabel: "总单",
              title: "视频发片提示词总单",
              stepLabel: "视频生成",
              touchedHints: [],
              exists: true,
              view: "disk",
              relatedTargets: [],
              sections: [],
            }),
        },
        {
          method: "POST",
          path: "/api/review/external/keep",
          respond: (_m, _p, body) => {
            const payload = body as { relPaths: string[] };
            if (payload.relPaths[0] === summaryRel) {
              return {
                status: 409,
                body: {
                  ok: false,
                  error: {
                    code: "review-file-drifted",
                    message: "检测到总单已在磁盘更新",
                    driftedFiles: [
                      {
                        relPath: summaryRel,
                        expectedSha256: "b".repeat(64),
                        actualSha256: "e".repeat(64),
                        autoSummaryTier: 1,
                        autoSummaryLabel: "视频发片提示词总单",
                      },
                    ],
                    autoSummaryRealignable: true,
                    driftedAutoSummaryPaths: [summaryRel],
                  },
                },
              };
            }
            return {
              status: 409,
              body: {
                ok: false,
                error: {
                  code: "review-file-drifted",
                  message: "检测到主分镜文件已被外部再次改动",
                  driftedFiles: [{ relPath: shotRel, expectedSha256: "d".repeat(64), actualSha256: "f".repeat(64) }],
                  autoSummaryRealignable: false,
                  driftedAutoSummaryPaths: [],
                },
              },
            };
          },
        },
        {
          method: "POST",
          path: "/api/review/external/realign-auto",
          respond: (_m, _p, body) => {
            realignPayloads.push(body);
            realigned = true;
            return okBody({
              batchId: "batch-conflict-001",
              realignedRelPaths: [summaryRel],
              matchesBaselineRelPaths: [],
              files: [
                {
                  relPath: summaryRel,
                  tier: 1,
                  label: "视频发片提示词总单",
                  status: "updated",
                  previousSha256: "b".repeat(64),
                  currentSha256: "e".repeat(64),
                },
              ],
              batchUpdated: true,
            });
          },
        },
      ]),
    });

    render(<ReviewPage />);

    // 1. 先点非总单文件（镜头 001）保留 -> 409 冲突横幅不出现一键重拼按钮
    await user.click(await screen.findByTestId(`external-file-keep-${shotRel}`));
    await screen.findByTestId("external-review-op-error");
    expect(screen.queryByTestId("external-drift-realign-btn")).not.toBeInTheDocument();

    // 2. 再点自动总单保留 -> 409 冲突横幅出现「一键重新拼装总单并刷新对比」
    await user.click(screen.getByTestId(`external-file-keep-${summaryRel}`));
    const realignBtn = await screen.findByTestId("external-drift-realign-btn");
    expect(realignBtn).toHaveTextContent("一键重新拼装总单并刷新对比");

    // 3. 点击一键重拼 -> 发 POST /api/review/external/realign-auto 并刷新对比视图
    await user.click(realignBtn);
    await waitFor(() => expect(realignPayloads).toHaveLength(1));
    expect(realignPayloads[0]).toEqual({
      batchId: "batch-conflict-001",
      relPaths: [summaryRel],
    });
    expect(await screen.findByTestId("external-review-op-notice")).toHaveTextContent("已重拼 1 份总单并刷新对比");
  });

  it("无基线老项目展示引导条与「立即建立对照原稿」按钮，点击初始化并刷新消除引导条", async () => {
    const user = userEvent.setup();
    let initialized = false;
    let initCalls = 0;

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/review/queue", respond: () => okBody({ derivedAt: "now", proposals: [], shots: [] }) },
        { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
        { method: "GET", path: "/api/review/external/annotations", respond: () => okBody({ annotations: [], openCount: 0, resolvedCount: 0 }) },
        {
          method: "GET",
          path: "/api/review/external/queue",
          respond: () =>
            okBody({
              derivedAt: "now",
              baselineStatus: initialized ? "ready" : "missing",
              ...(initialized ? { baselineFileCount: 12 } : {}),
              pendingBatches: [],
              resolvedBatches: [],
              resolvedTotalCount: 0,
              resolvedHasMore: false,
              archivedCount: 0,
              pendingCount: 0,
            }),
        },
        {
          method: "POST",
          path: "/api/review/external/baseline-init",
          respond: () => {
            initCalls += 1;
            initialized = true;
            return okBody({
              alreadyInitialized: false,
              baselineStatus: "ready",
              baselineFileCount: 12,
              baselineInitializedAt: "2026-12-21T10:30:00.000Z",
            });
          },
        },
      ]),
    });

    render(<ReviewPage />);

    const banner = await screen.findByTestId("review-baseline-missing-banner");
    expect(banner).toHaveTextContent("尚未建立对照原稿");
    const initBtn = within(banner).getByTestId("review-baseline-init-btn");
    expect(initBtn).toHaveTextContent("立即建立对照原稿");

    await user.click(initBtn);
    await waitFor(() => expect(initCalls).toBe(1));
    await waitFor(() => expect(screen.queryByTestId("review-baseline-missing-banner")).not.toBeInTheDocument());
  });

  it("已处理列表展示总数/已归档数、归档按钮，并支持点击「加载更多历史记录」按偏移追加", async () => {
    const user = userEvent.setup();
    const queueUrls: string[] = [];
    let archiveCalls = 0;

    const allResolved: ExternalReviewBatchView[] = Array.from({ length: 24 }, (_, idx) =>
      makeExternalBatch({
        batchId: `batch-resolved-${String(idx + 1).padStart(2, "0")}`,
        status: "resolved",
        title: `历史批次 ${idx + 1}`,
        files: [
          {
            relPath: "01_概念策划/故事内核.md",
            changeType: "modified",
            baselineSha256: "a".repeat(64),
            currentSha256: "b".repeat(64),
            resolution: "kept",
            fieldDiffs: [{ fieldKey: "kv:主题", fieldLabel: "主题", before: "旧", after: "新" }],
            lineDiffSummary: { added: 1, removed: 1 },
          },
        ],
      }),
    );

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/review/queue", respond: () => okBody({ derivedAt: "now", proposals: [], shots: [] }) },
        { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
        { method: "GET", path: "/api/review/external/annotations", respond: () => okBody({ annotations: [], openCount: 0, resolvedCount: 0 }) },
        {
          method: "GET",
          path: /^\/api\/review\/external\/queue/u,
          respond: (_m, urlPath) => {
            queueUrls.push(urlPath);
            const parsed = new URL(urlPath, "http://127.0.0.1");
            const limit = Number(parsed.searchParams.get("resolvedLimit") ?? "20");
            const offset = Number(parsed.searchParams.get("resolvedOffset") ?? "0");
            const page = allResolved.slice(offset, offset + limit);
            return okBody({
              derivedAt: "now",
              baselineStatus: "ready",
              pendingBatches: [],
              resolvedBatches: page,
              resolvedTotalCount: allResolved.length,
              resolvedHasMore: offset + page.length < allResolved.length,
              archivedCount: 5 + archiveCalls * 4,
              pendingCount: 0,
            });
          },
        },
        {
          method: "GET",
          path: /^\/api\/review\/peek/u,
          respond: () =>
            okBody({
              targetKey: "doc:core",
              typeLabel: "文稿",
              title: "故事内核",
              stepLabel: "概念策划",
              touchedHints: [],
              exists: true,
              view: "disk",
              relatedTargets: [],
              sections: [],
            }),
        },
        {
          method: "POST",
          path: "/api/review/external/archive",
          respond: () => {
            archiveCalls += 1;
            return okBody({
              archivedCount: 4,
              archivedBatchIds: ["batch-resolved-21", "batch-resolved-22", "batch-resolved-23", "batch-resolved-24"],
              remainingResolvedCount: 20,
              archivePaths: [],
            });
          },
        },
      ]),
    });

    render(<ReviewPage />);

    // 切到「已处理」页签
    await user.click(await screen.findByTestId("review-queue-tab-handled"));
    const meta = await screen.findByTestId("review-handled-meta");
    expect(meta).toHaveTextContent("已处理 24 条 · 已归档 5 条");
    expect(within(meta).getByTestId("review-archive-old-btn")).toHaveTextContent("归档旧记录");

    // 初始加载 20 条，底部展示「加载更多历史记录（剩余 4 条）」
    expect(screen.getAllByTestId("review-external-item")).toHaveLength(20);
    const loadMoreBtn = screen.getByTestId("review-load-more-resolved");
    expect(loadMoreBtn).toHaveTextContent("加载更多历史记录（剩余 4 条）");

    // 点击「加载更多」-> 按偏移拉取并追加至 24 条，按钮消失
    await user.click(loadMoreBtn);
    await waitFor(() => expect(screen.getAllByTestId("review-external-item")).toHaveLength(24));
    expect(queueUrls.some((u) => u.includes("resolvedOffset=20"))).toBe(true);
    expect(screen.queryByTestId("review-load-more-resolved")).not.toBeInTheDocument();

    // 点击「归档旧记录」调用 POST /api/review/external/archive
    await user.click(screen.getByTestId("review-archive-old-btn"));
    await waitFor(() => expect(archiveCalls).toBe(1));
  });

  it("P1-5 & P2-4：加载超过 20 条已处理记录后静默刷新保留条数与选中项；baselineMissing 优先展示服务端精确说明", async () => {
    const user = userEvent.setup();
    const queueUrls: string[] = [];

    const allResolved: ExternalReviewBatchView[] = Array.from({ length: 25 }, (_, idx) =>
      makeExternalBatch({
        batchId: `batch-p15-${String(idx + 1).padStart(2, "0")}`,
        status: "resolved",
        title: `已处理批次 ${idx + 1}`,
        files: [
          {
            relPath: "01_概念策划/故事内核.md",
            changeType: "modified",
            baselineSha256: "a".repeat(64),
            currentSha256: "b".repeat(64),
            resolution: "kept",
            fieldDiffs: [{ fieldKey: "kv:主题", fieldLabel: "主题", before: "旧", after: "新" }],
            lineDiffSummary: { added: 1, removed: 1 },
          },
        ],
      }),
    );

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/review/queue", respond: () => okBody({ derivedAt: "now", proposals: [], shots: [] }) },
        { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
        { method: "GET", path: "/api/review/external/annotations", respond: () => okBody({ annotations: [], openCount: 0, resolvedCount: 0 }) },
        {
          method: "GET",
          path: /^\/api\/review\/external\/queue/u,
          respond: (_m, urlPath) => {
            queueUrls.push(urlPath);
            const parsed = new URL(urlPath, "http://127.0.0.1");
            const limit = Number(parsed.searchParams.get("resolvedLimit") ?? "20");
            const offset = Number(parsed.searchParams.get("resolvedOffset") ?? "0");
            const page = allResolved.slice(offset, offset + limit);
            return okBody({
              derivedAt: "now",
              baselineStatus: "ready",
              pendingBatches: [],
              resolvedBatches: page,
              resolvedTotalCount: allResolved.length,
              resolvedHasMore: offset + page.length < allResolved.length,
              archivedCount: 0,
              pendingCount: 0,
            });
          },
        },
        {
          method: "GET",
          path: /^\/api\/review\/peek/u,
          respond: (_m, urlPath) => {
            const parsed = new URL(urlPath, "http://127.0.0.1");
            const view = parsed.searchParams.get("view") ?? "disk";
            if (view === "baseline") {
              return okBody({
                targetKey: "doc:core",
                typeLabel: "文稿",
                title: "故事内核",
                stepLabel: "概念策划",
                summary: "项目尚未建立对照原稿，无法查看改前原稿。",
                touchedHints: [],
                exists: false,
                view: "baseline",
                baselineMissing: true,
                content: "",
                relatedTargets: [],
                sections: [],
              });
            }
            return okBody({
              targetKey: "doc:core",
              typeLabel: "文稿",
              title: "故事内核",
              stepLabel: "概念策划",
              touchedHints: [],
              exists: true,
              view: "disk",
              relatedTargets: [],
              sections: [],
            });
          },
        },
      ]),
    });

    render(<ReviewPage />);
    await user.click(await screen.findByTestId("review-queue-tab-handled"));
    expect(screen.getAllByTestId("review-external-item")).toHaveLength(20);
    // 初始加载未超 20 条，请求 URL 不带多余 resolvedLimit 参数
    expect(queueUrls[0]).toBe("/api/review/external/queue");

    // 点击「加载更多」加载到 25 条，并选中第 25 条
    await user.click(screen.getByTestId("review-load-more-resolved"));
    await waitFor(() => expect(screen.getAllByTestId("review-external-item")).toHaveLength(25));
    const items = screen.getAllByTestId("review-external-item");
    await user.click(within(items[24]!).getByRole("button"));
    expect(items[24]!).toHaveAttribute("data-active", "true");

    // 切到改前原稿，验证 P2-4 优先显示服务端精确说明
    await user.click(await screen.findByTestId("review-peek-view-baseline"));
    expect(await screen.findByTestId("review-peek-baseline-missing")).toHaveTextContent(
      "项目尚未建立对照原稿，无法查看改前原稿。",
    );

    // 外部文件变更触发静默刷新：必须以 resolvedLimit=25 拉取，保留 25 条与第 25 条选中态
    const callsBefore = queueUrls.length;
    act(() => {
      window.dispatchEvent(
        new CustomEvent(PROJECT_FILES_CHANGED_EVENT, {
          detail: {
            projectRoot: SUMMARY_FIXTURE.projectRoot,
            categories: ["review-queue"],
            relPaths: [".cranefilm/review-queue/batch-ext.json"],
            at: "2026-12-21T10:55:00.000Z",
          },
        }),
      );
    });
    await waitFor(() => expect(queueUrls.length).toBeGreaterThan(callsBefore));
    expect(queueUrls[queueUrls.length - 1]).toContain("resolvedLimit=25");
    expect(screen.getAllByTestId("review-external-item")).toHaveLength(25);
    expect(screen.getAllByTestId("review-external-item")[24]!).toHaveAttribute("data-active", "true");
  });
});
