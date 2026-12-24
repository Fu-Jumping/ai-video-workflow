// @vitest-environment jsdom
// 夜间审计 F3f 集中审核中枢回归测试（覆盖 D06_ui_review_center-01 至 09，全程离线零外呼）。
import "@testing-library/jest-dom/vitest";

import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PROJECT_FILES_CHANGED_EVENT } from "../../src/ui/components/workspace/external-files-changed-banner.js";
import type {
  ExternalReviewBatchView,
  RevisionAnnotationItem,
} from "../../src/ui/lib/review-peek-client.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { copyTextSafely, ExternalReviewCard } from "../../src/ui/pages/review/external-review-card.js";
import { buildFieldChanges } from "../../src/ui/pages/review/field-diff.js";
import { ProposalReviewCard } from "../../src/ui/pages/review/proposal-review-card.js";
import { ReviewPage } from "../../src/ui/pages/review/review-page.js";
import {
  errorBody,
  installDesktopStub,
  okBody,
  resetUiState,
  routingApiRequest,
  SUMMARY_FIXTURE,
} from "./helpers.js";
import { proposalDetailFixture, proposalSummaryFixture, writeResultFixture } from "./workbench-fixtures.js";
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

function makeBatch(overrides: Partial<ExternalReviewBatchView> = {}): ExternalReviewBatchView {
  return {
    schemaVersion: 1,
    batchId: "batch-f3f-001",
    source: "external-push",
    status: "pending",
    createdAt: "2026-12-24T10:00:00.000Z",
    title: "外部推送镜头修订",
    summary: "调整台词与时长",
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
          { fieldKey: "kv:核心主题", fieldLabel: "核心主题", before: "旧主题", after: "新主题" },
        ],
        lineDiffSummary: { added: 1, removed: 1 },
      },
    ],
    ...overrides,
  };
}

function makeResolvedBatches(count: number, prefix = "batch-res"): ExternalReviewBatchView[] {
  return Array.from({ length: count }, (_, idx) =>
    makeBatch({
      batchId: `${prefix}-${String(idx + 1).padStart(3, "0")}`,
      status: "resolved",
      title: `历史批次 ${idx + 1}`,
      files: [
        {
          relPath: "01_概念策划/故事内核.md",
          changeType: "modified",
          baselineSha256: "a".repeat(64),
          currentSha256: "b".repeat(64),
          resolution: "kept",
          fieldDiffs: [{ fieldKey: "kv:核心主题", fieldLabel: "核心主题", before: "旧", after: "新" }],
          lineDiffSummary: { added: 1, removed: 1 },
        },
      ],
    }),
  );
}

function makeAnnotation(overrides: Partial<RevisionAnnotationItem> = {}): RevisionAnnotationItem {
  return {
    id: "ANN-001",
    status: "open",
    createdAt: "2026-12-24T09:00:00.000Z",
    updatedAt: "2026-12-24T09:00:00.000Z",
    relPath: "01_概念策划/故事内核.md",
    fieldKey: "kv:核心主题",
    fieldLabel: "核心主题",
    instruction: "收紧主题表述",
    clipboardText: 'cranefilm review push --project . --resolves ANN-001 --title "返修" --summary "收紧"',
    ...overrides,
  };
}

function emitFilesChanged(projectRoot: string, categories: string[]): void {
  act(() => {
    window.dispatchEvent(
      new CustomEvent(PROJECT_FILES_CHANGED_EVENT, {
        detail: {
          projectRoot,
          categories,
          relPaths: [".cranefilm/review-queue/batch.json"],
          at: "2026-12-24T12:00:00.000Z",
        },
      }),
    );
  });
}

function peekOk() {
  return okBody({
    targetKey: "doc:core",
    typeLabel: "文稿",
    title: "故事内核",
    stepLabel: "策划",
    touchedHints: [],
    exists: true,
    view: "disk",
    relatedTargets: [],
    sections: [],
  });
}

describe("F3f 集中审核中枢 UI 夜间审计回归", () => {
  let originalClipboardDesc: PropertyDescriptor | undefined;
  let originalExecCommandDesc: PropertyDescriptor | undefined;

  beforeEach(() => {
    installZeroExternalProbe();
    resetUiState();
    setOpenSummary(SUMMARY_FIXTURE);
    window.localStorage.removeItem("avw.review.autoNext");
    window.location.hash = "#/review";
    originalClipboardDesc = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    originalExecCommandDesc = Object.getOwnPropertyDescriptor(document, "execCommand");
  });

  afterEach(() => {
    try {
      if (originalClipboardDesc) {
        Object.defineProperty(navigator, "clipboard", originalClipboardDesc);
      } else {
        delete (navigator as { clipboard?: unknown }).clipboard;
      }
      if (originalExecCommandDesc) {
        Object.defineProperty(document, "execCommand", originalExecCommandDesc);
      } else {
        delete (document as { execCommand?: unknown }).execCommand;
      }
      expectNoExternalCalls();
    } finally {
      cleanup();
      restoreZeroExternalProbe();
    }
  });

  it("D06_ui_review_center-01: 静默刷新与非静默局部失败均保留现有队列、勾选、选中草稿与 40 条已处理分页", async () => {
    const user = userEvent.setup();
    const allResolved = makeResolvedBatches(45);
    const pendingProposals = [
      proposalSummaryFixture({ id: "prop-01", newGoal: "调整开场时长" }),
      proposalSummaryFixture({ id: "prop-02", newGoal: "调整结尾节奏" }),
    ];
    const extPending = [makeBatch({ batchId: "batch-keep-01", title: "外部批次保留测试" })];
    let failQueue = false;
    let failExternal = false;
    const queueUrls: string[] = [];

    installDesktopStub({
      apiRequest: routingApiRequest([
        {
          method: "GET",
          path: "/api/review/queue",
          respond: () =>
            failQueue
              ? errorBody("read-failed", "模拟队列读取失败")
              : okBody({ derivedAt: "now", proposals: pendingProposals, shots: [] }),
        },
        { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
        {
          method: "GET",
          path: /^\/api\/review\/external\/annotations/u,
          respond: () => okBody({ annotations: [], openCount: 0, resolvedCount: 0, totalCount: 0, hasLegacyNotes: false }),
        },
        {
          method: "GET",
          path: /^\/api\/review\/external\/queue/u,
          respond: (_m, urlPath) => {
            queueUrls.push(urlPath);
            if (failExternal) return errorBody("read-failed", "模拟外部队列读取失败");
            const parsed = new URL(urlPath, "http://127.0.0.1");
            const limit = Number(parsed.searchParams.get("resolvedLimit") ?? "20");
            const offset = Number(parsed.searchParams.get("resolvedOffset") ?? "0");
            const page = allResolved.slice(offset, offset + limit);
            return okBody({
              derivedAt: "now",
              baselineStatus: "ready",
              pendingBatches: extPending,
              resolvedBatches: page,
              resolvedTotalCount: allResolved.length,
              resolvedHasMore: offset + page.length < allResolved.length,
              archivedCount: 0,
              pendingCount: extPending.length,
            });
          },
        },
        {
          method: "GET",
          path: /^\/api\/proposals\/prop-/u,
          respond: (_m, urlPath) => {
            const id = urlPath.split("/").at(-1) ?? "prop-01";
            return okBody(proposalDetailFixture({ record: { id }, selected: true }));
          },
        },
        { method: "GET", path: /^\/api\/review\/peek/u, respond: () => peekOk() },
      ]),
    });

    render(<ReviewPage />);
    expect(await screen.findByTestId("review-external-toggle-batch-keep-01")).toBeInTheDocument();

    // 勾选一条提案并在当前外部批次输入框里写入草稿
    const propCheck = screen.getByTestId("review-select-prop-01");
    await user.click(propCheck);
    expect(propCheck).toBeChecked();
    const draftInput = screen.getByTestId("external-annotate-input");
    await user.type(draftInput, "保留这段草稿");
    draftInput.blur();

    // 切到已处理页签，加载到 40 条
    await user.click(screen.getByTestId("review-queue-tab-handled"));
    await user.click(await screen.findByTestId("review-load-more-resolved"));
    await waitFor(() => expect(screen.getAllByTestId("review-external-item")).toHaveLength(40));

    // 切回待审页签确认外部批次仍在选中态（且草稿需重新输入验证外部失败不卸载卡片）
    await user.click(screen.getByTestId("review-queue-tab-pending"));
    const draftInputAgain = await screen.findByTestId("external-annotate-input");
    await user.type(draftInputAgain, "草稿仍在");
    draftInputAgain.blur();

    // 1) 静默刷新：仅 external 队列失败
    failExternal = true;
    const callsBeforeExtFail = queueUrls.length;
    emitFilesChanged(SUMMARY_FIXTURE.projectRoot, ["review-queue"]);
    await waitFor(() => expect(queueUrls.length).toBeGreaterThan(callsBeforeExtFail));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.queryByTestId("review-error")).not.toBeInTheDocument();
    expect(screen.getByTestId("review-external-toggle-batch-keep-01")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("external-annotate-input")).toHaveValue("草稿仍在");
    expect(screen.getByTestId("review-select-prop-01")).toBeChecked();

    // 2) 非静默局部失败：点击刷新时 external 队列失败，展示错误但不清空数据与 40 条分页记忆
    const callsBeforeRefresh = queueUrls.length;
    await user.click(screen.getByTestId("review-refresh"));
    await waitFor(() => expect(queueUrls.length).toBeGreaterThan(callsBeforeRefresh));
    expect(queueUrls[queueUrls.length - 1]).toContain("resolvedLimit=40");
    expect(await screen.findByTestId("review-error")).toBeInTheDocument();
    expect(screen.getByTestId("review-external-toggle-batch-keep-01")).toBeInTheDocument();
    expect(screen.getByTestId("external-annotate-input")).toHaveValue("草稿仍在");
    expect(screen.getByTestId("review-select-prop-01")).toBeChecked();

    // 3) 静默刷新：仅 proposal 队列失败，勾选与提案项仍完好
    failExternal = false;
    failQueue = true;
    const callsBeforeQueueFail = queueUrls.length;
    emitFilesChanged(SUMMARY_FIXTURE.projectRoot, ["review-queue"]);
    await waitFor(() => expect(queueUrls.length).toBeGreaterThan(callsBeforeQueueFail));
    expect(queueUrls[queueUrls.length - 1]).toContain("resolvedLimit=40");
    expect(screen.getByTestId("review-select-prop-01")).toBeChecked();
    expect(screen.getByTestId("review-proposal-toggle-prop-01")).toBeInTheDocument();

    // 切回已处理页签确认仍保留 40 条
    await user.click(screen.getByTestId("review-queue-tab-handled"));
    expect(screen.getAllByTestId("review-external-item")).toHaveLength(40);
  });

  it("D06_ui_review_center-02: 并发工单刷新不双计 openCount，且旧 loadAnnotations 不回滚新状态或新工单", async () => {
    const user = userEvent.setup();
    const clipboardDeferred = deferred<void>();
    let clipboardCallCount = 0;
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: vi.fn(() => {
          clipboardCallCount += 1;
          return clipboardCallCount === 1 ? clipboardDeferred.promise : Promise.resolve();
        }),
      },
      configurable: true,
    });

    const ann1 = makeAnnotation({ id: "ANN-001", status: "open", instruction: "工单 1" });
    const ann2 = makeAnnotation({ id: "ANN-002", status: "open", instruction: "工单 2" });
    const ann3 = makeAnnotation({ id: "ANN-003", status: "open", instruction: "工单 3" });
    let serverAnnotations: RevisionAnnotationItem[] = [ann1];
    let delayedListDeferred: ReturnType<typeof deferred<ReturnType<typeof okBody>>> | null = null;
    let listCallIdx = 0;

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/review/queue", respond: () => okBody({ derivedAt: "now", proposals: [], shots: [] }) },
        { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
        {
          method: "GET",
          path: "/api/review/external/queue",
          respond: () => okBody({ derivedAt: "now", baselineStatus: "ready", pendingBatches: [makeBatch()], resolvedBatches: [], pendingCount: 1 }),
        },
        { method: "GET", path: /^\/api\/review\/peek/u, respond: () => peekOk() },
        {
          method: "GET",
          path: /^\/api\/review\/external\/annotations/u,
          respond: () => {
            listCallIdx += 1;
            if ((listCallIdx === 3 || listCallIdx === 4) && delayedListDeferred !== null) {
              return delayedListDeferred.promise;
            }
            const openItems = serverAnnotations.filter((item) => item.status === "open");
            const resolvedItems = serverAnnotations.filter((item) => item.status === "resolved");
            return okBody({
              annotations: openItems,
              openCount: openItems.length,
              resolvedCount: resolvedItems.length,
              totalCount: serverAnnotations.length,
              hasLegacyNotes: false,
            });
          },
        },
        {
          method: "POST",
          path: "/api/review/external/annotate",
          respond: (_m, _p, body) => {
            const payload = body as { instruction: string };
            const created = payload.instruction.includes("工单 2") ? ann2 : ann3;
            serverAnnotations = [...serverAnnotations, created];
            return okBody({
              annotationId: created.id,
              status: created.status,
              record: created,
              annotationRelPath: "文档/智能体工作区/待返修批注.md",
              writtenAt: created.createdAt,
              clipboardText: created.clipboardText,
            });
          },
        },
        {
          method: "POST",
          path: "/api/review/external/annotations/status",
          respond: (_m, _p, body) => {
            const payload = body as { annotationId: string; status: "open" | "resolved" };
            serverAnnotations = serverAnnotations.map((item) =>
              item.id === payload.annotationId ? { ...item, status: payload.status } : item,
            );
            const target = serverAnnotations.find((item) => item.id === payload.annotationId)!;
            const openItems = serverAnnotations.filter((item) => item.status === "open");
            const resolvedItems = serverAnnotations.filter((item) => item.status === "resolved");
            return okBody({
              record: target,
              openCount: openItems.length,
              resolvedCount: resolvedItems.length,
              hasLegacyNotes: false,
            });
          },
        },
      ]),
    });

    render(<ReviewPage />);
    expect(await screen.findByTestId("review-annotations-open-count")).toHaveTextContent("1");

    // 1) 提交 ANN-002：在 copyTextSafely 尚未 resolve 前，模拟 watcher 推送并完成 listAnnotations（含 ANN-002，openCount=2）
    await user.type(screen.getByTestId("external-annotate-input"), "新增工单 2");
    await user.click(screen.getByTestId("external-annotate-submit"));
    await waitFor(() => expect(clipboardCallCount).toBe(1));

    emitFilesChanged(SUMMARY_FIXTURE.projectRoot, ["annotations"]);
    expect(await screen.findByTestId("review-annotation-item-ANN-002")).toBeInTheDocument();
    expect(screen.getByTestId("review-annotations-open-count")).toHaveTextContent("2");

    // 再放行 copyTextSafely，触发 onBatchUpdated("annotated") -> 不得重复插入或将 openCount 误加到 3
    await act(async () => {
      clipboardDeferred.resolve();
      await clipboardDeferred.promise;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.getAllByTestId("review-annotation-item-ANN-002")).toHaveLength(1);
    expect(screen.getByTestId("review-annotations-open-count")).toHaveTextContent("2");

    // 2) 先发出延迟的 listAnnotations（第 3 次请求），然后 resolve ANN-001，最后让旧响应返回 -> 不得回滚状态和计数
    delayedListDeferred = deferred<ReturnType<typeof okBody>>();
    emitFilesChanged(SUMMARY_FIXTURE.projectRoot, ["annotations"]);
    await waitFor(() => expect(listCallIdx).toBe(3));

    await user.click(screen.getByTestId("review-annotation-resolve-ANN-001"));
    await waitFor(() => expect(screen.getByTestId("review-annotations-open-count")).toHaveTextContent("1"));
    expect(screen.queryByTestId("review-annotation-item-ANN-001")).not.toBeInTheDocument();

    await act(async () => {
      delayedListDeferred!.resolve(
        okBody({
          annotations: [ann1, ann2],
          openCount: 2,
          resolvedCount: 0,
          totalCount: 2,
          hasLegacyNotes: false,
        }),
      );
      await delayedListDeferred!.promise;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.getByTestId("review-annotations-open-count")).toHaveTextContent("1");
    expect(screen.queryByTestId("review-annotation-item-ANN-001")).not.toBeInTheDocument();

    // 3) 先发出延迟的 listAnnotations，再提交新工单 ANN-003，最后让旧响应返回 -> 不得抹掉 ANN-003
    delayedListDeferred = deferred<ReturnType<typeof okBody>>();
    const prevListIdx = listCallIdx;
    emitFilesChanged(SUMMARY_FIXTURE.projectRoot, ["annotations"]);
    await waitFor(() => expect(listCallIdx).toBe(prevListIdx + 1));
    await user.type(screen.getByTestId("external-annotate-input"), "新增工单 3");
    await user.click(screen.getByTestId("external-annotate-submit"));
    expect(await screen.findByTestId("review-annotation-item-ANN-003")).toBeInTheDocument();
    expect(screen.getByTestId("review-annotations-open-count")).toHaveTextContent("2");
    await act(async () => {
      delayedListDeferred!.resolve(
        okBody({
          annotations: [ann2],
          openCount: 1,
          resolvedCount: 1,
          totalCount: 2,
          hasLegacyNotes: false,
        }),
      );
      await delayedListDeferred!.promise;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.getByTestId("review-annotation-item-ANN-003")).toBeInTheDocument();
    expect(screen.getByTestId("review-annotations-open-count")).toHaveTextContent("2");
  });

  it("D06_ui_review_center-03: 过期分页响应不复活已归档历史、200 条封顶且切换项目时不误清 B 项目忙碌态", async () => {
    const user = userEvent.setup();
    const allResolved = makeResolvedBatches(40);
    const loadMoreDeferred = deferred<ReturnType<typeof okBody>>();
    let archived = false;

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/review/queue", respond: () => okBody({ derivedAt: "now", proposals: [], shots: [] }) },
        { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
        {
          method: "GET",
          path: /^\/api\/review\/external\/annotations/u,
          respond: () => okBody({ annotations: [], openCount: 0, resolvedCount: 0, totalCount: 0, hasLegacyNotes: false }),
        },
        {
          method: "GET",
          path: /^\/api\/review\/external\/queue/u,
          respond: (_m, urlPath) => {
            const parsed = new URL(urlPath, "http://127.0.0.1");
            const offset = Number(parsed.searchParams.get("resolvedOffset") ?? "0");
            if (offset === 20) return loadMoreDeferred.promise;
            const remaining = archived ? allResolved.slice(0, 20) : allResolved;
            return okBody({
              derivedAt: "now",
              baselineStatus: "ready",
              pendingBatches: [],
              resolvedBatches: remaining.slice(0, 20),
              resolvedTotalCount: remaining.length,
              resolvedHasMore: !archived,
              archivedCount: archived ? 20 : 0,
              pendingCount: 0,
            });
          },
        },
        {
          method: "POST",
          path: "/api/review/external/archive",
          respond: () => {
            archived = true;
            return okBody({ archivedCount: 20, archivedBatchIds: allResolved.slice(20).map((b) => b.batchId), remainingResolvedCount: 20, archivePaths: [] });
          },
        },
        { method: "GET", path: /^\/api\/review\/peek/u, respond: () => peekOk() },
      ]),
    });

    render(<ReviewPage />);
    await user.click(await screen.findByTestId("review-queue-tab-handled"));
    expect(screen.getAllByTestId("review-external-item")).toHaveLength(20);

    // 启动分页加载（挂起）
    await user.click(screen.getByTestId("review-load-more-resolved"));
    expect(screen.getByTestId("review-load-more-resolved")).toBeDisabled();

    // 在分页返回前完成归档，loadAll(true) 将只剩 20 条且 resolvedHasMore=false
    await user.click(screen.getByTestId("review-archive-old-btn"));
    await waitFor(() => expect(screen.getByTestId("review-handled-notice")).toHaveTextContent("已归档 20 条"));
    expect(screen.queryByTestId("review-load-more-resolved")).not.toBeInTheDocument();

    // 放行过期分页响应（携带已归档的第 21..40 条） -> 不得复活
    await act(async () => {
      loadMoreDeferred.resolve(
        okBody({
          derivedAt: "now",
          baselineStatus: "ready",
          pendingBatches: [],
          resolvedBatches: allResolved.slice(20, 40),
          resolvedTotalCount: 40,
          resolvedHasMore: true,
          archivedCount: 0,
          pendingCount: 0,
        }),
      );
      await loadMoreDeferred.promise;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.getAllByTestId("review-external-item")).toHaveLength(20);
    expect(screen.queryByTestId("review-external-toggle-batch-res-021")).not.toBeInTheDocument();
    expect(screen.queryByTestId("review-load-more-resolved")).not.toBeInTheDocument();

    cleanup();

    // 200 条上限封顶校验（190 + 10）
    const manyResolved = makeResolvedBatches(210, "batch-cap");
    const capQueueUrls: string[] = [];
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/review/queue", respond: () => okBody({ derivedAt: "now", proposals: [], shots: [] }) },
        { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
        {
          method: "GET",
          path: /^\/api\/review\/external\/annotations/u,
          respond: () => okBody({ annotations: [], openCount: 0, resolvedCount: 0, totalCount: 0, hasLegacyNotes: false }),
        },
        {
          method: "GET",
          path: /^\/api\/review\/external\/queue/u,
          respond: (_m, urlPath) => {
            capQueueUrls.push(urlPath);
            const parsed = new URL(urlPath, "http://127.0.0.1");
            const offset = Number(parsed.searchParams.get("resolvedOffset") ?? "0");
            const limit = Number(parsed.searchParams.get("resolvedLimit") ?? "190");
            return okBody({
              derivedAt: "now",
              baselineStatus: "ready",
              pendingBatches: [],
              resolvedBatches: manyResolved.slice(offset, offset + limit),
              resolvedTotalCount: 250,
              resolvedHasMore: true,
              archivedCount: 0,
              pendingCount: 0,
            });
          },
        },
        { method: "GET", path: /^\/api\/review\/peek/u, respond: () => peekOk() },
      ]),
    });
    render(<ReviewPage />);
    await user.click(await screen.findByTestId("review-queue-tab-handled"));
    await waitFor(() => expect(screen.getAllByTestId("review-external-item")).toHaveLength(190));
    await user.click(screen.getByTestId("review-load-more-resolved"));
    await waitFor(() => expect(screen.getAllByTestId("review-external-item")).toHaveLength(200));
    expect(capQueueUrls.some((u) => u.includes("resolvedLimit=10") && u.includes("resolvedOffset=190"))).toBe(true);
    expect(screen.queryByTestId("review-load-more-resolved")).not.toBeInTheDocument();

    cleanup();

    // 切换项目时，旧项目 A 的 baseline-init 完成后不得清除项目 B 的忙碌态
    const initA = deferred<ReturnType<typeof okBody>>();
    const initB = deferred<ReturnType<typeof okBody>>();
    let initCalls = 0;
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/review/queue", respond: () => okBody({ derivedAt: "now", proposals: [], shots: [] }) },
        { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
        {
          method: "GET",
          path: /^\/api\/review\/external\/annotations/u,
          respond: () => okBody({ annotations: [], openCount: 0, resolvedCount: 0, totalCount: 0, hasLegacyNotes: false }),
        },
        {
          method: "GET",
          path: /^\/api\/review\/external\/queue/u,
          respond: () => okBody({ derivedAt: "now", baselineStatus: "missing", pendingBatches: [], resolvedBatches: [], pendingCount: 0 }),
        },
        {
          method: "POST",
          path: "/api/review/external/baseline-init",
          respond: () => {
            initCalls += 1;
            return initCalls === 1 ? initA.promise : initB.promise;
          },
        },
      ]),
    });

    setOpenSummary({ ...SUMMARY_FIXTURE, projectRoot: "E:/夹具/项目A", projectName: "项目A" });
    render(<ReviewPage />);
    await user.click(await screen.findByTestId("review-baseline-init-btn"));
    expect(screen.getByTestId("review-baseline-init-btn")).toBeDisabled();

    // 切到项目 B 并启动初始化
    act(() => {
      setOpenSummary({ ...SUMMARY_FIXTURE, projectRoot: "E:/夹具/项目B", projectName: "项目B" });
    });
    const initBtnB = await screen.findByTestId("review-baseline-init-btn");
    await waitFor(() => expect(initBtnB).not.toBeDisabled());
    await user.click(initBtnB);
    expect(screen.getByTestId("review-baseline-init-btn")).toBeDisabled();

    // 项目 A 响应先回来 -> 项目 B 按钮仍保持禁用
    await act(async () => {
      initA.resolve(okBody({ alreadyInitialized: false, baselineStatus: "ready", baselineFileCount: 1, baselineInitializedAt: "now" }));
      await initA.promise;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.getByTestId("review-baseline-init-btn")).toBeDisabled();

    // 项目 B 响应回来 -> 恢复可点击
    await act(async () => {
      initB.resolve(okBody({ alreadyInitialized: false, baselineStatus: "ready", baselineFileCount: 1, baselineInitializedAt: "now" }));
      await initB.promise;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() => expect(screen.getByTestId("review-baseline-init-btn")).not.toBeDisabled());
  });

  it("D06_ui_review_center-04: 空舞台时右上角「采用」主按钮自动禁用", async () => {
    let empty = false;
    installDesktopStub({
      apiRequest: routingApiRequest([
        {
          method: "GET",
          path: "/api/review/queue",
          respond: () =>
            okBody({
              derivedAt: "now",
              proposals: empty ? [] : [proposalSummaryFixture({ id: "prop-01" })],
              shots: [],
            }),
        },
        { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
        {
          method: "GET",
          path: /^\/api\/review\/external\/queue/u,
          respond: () => okBody({ derivedAt: "now", baselineStatus: "ready", pendingBatches: [], resolvedBatches: [], pendingCount: 0 }),
        },
        {
          method: "GET",
          path: /^\/api\/review\/external\/annotations/u,
          respond: () => okBody({ annotations: [], openCount: 0, resolvedCount: 0, totalCount: 0, hasLegacyNotes: false }),
        },
        {
          method: "GET",
          path: "/api/proposals/prop-01",
          respond: () => okBody(proposalDetailFixture({ record: { id: "prop-01" }, selected: true })),
        },
        { method: "GET", path: /^\/api\/review\/peek/u, respond: () => peekOk() },
      ]),
    });

    render(<ReviewPage />);
    const adoptBtn = await screen.findByTestId("review-adopt-primary");
    await waitFor(() => expect(adoptBtn).not.toBeDisabled());

    empty = true;
    emitFilesChanged(SUMMARY_FIXTURE.projectRoot, ["review-queue"]);
    expect(await screen.findByTestId("review-empty-stage")).toBeInTheDocument();
    expect(screen.getByTestId("review-adopt-primary")).toBeDisabled();
  });

  it("D06_ui_review_center-05: 局部保留模式下脱敏后相等的可编辑字段仍可查看和勾选，不产生隐藏保留计数", async () => {
    const user = userEvent.setup();
    const relPath = "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md";
    const batch = makeBatch({
      files: [
        {
          relPath,
          changeType: "modified",
          baselineSha256: "a".repeat(64),
          currentSha256: "b".repeat(64),
          partialCapable: true,
          editableFieldKeys: ["kv:人物引用", "kv:台词正文"],
          autoBlockFieldKeys: [],
          fieldDiffs: [
            { fieldKey: "kv:人物引用", fieldLabel: "人物引用", before: "提到 @林浅", after: "提到 [@林浅](ref:chr-001)" },
            { fieldKey: "kv:台词正文", fieldLabel: "台词正文", before: "旧台词", after: "新台词" },
          ],
          lineDiffSummary: { added: 2, removed: 2 },
        },
      ],
    });
    render(<ExternalReviewCard batch={batch} />);

    // 两个字段均可见且可勾选，脱敏相等字段显示「内部引用/注释变更」而不泄露 ref:chr-001
    expect(screen.getByTestId("field-sanitized-only-kv:人物引用")).toHaveTextContent("内部引用/注释变更");
    expect(screen.getByTestId("external-review-card")).not.toHaveTextContent("ref:chr-001");

    const refCheckbox = screen.getByRole("checkbox", { name: /人物引用/u });
    const dialogueCheckbox = screen.getByRole("checkbox", { name: /台词正文/u });
    expect(refCheckbox).toBeChecked();
    expect(dialogueCheckbox).toBeChecked();

    await user.click(dialogueCheckbox);
    expect(screen.getByTestId(`external-file-partial-apply-${relPath}`)).toHaveTextContent("保留 1 处 / 撤回 1 处");

    await user.click(refCheckbox);
    expect(screen.getByTestId(`external-file-all-unchecked-hint-${relPath}`)).toHaveTextContent("已取消全部勾选");
  });

  it.each([
    ["anchor_in_auto_block", "涉及自动汇总区"],
    ["new_text_in_auto_block", "涉及自动汇总区"],
    ["read-failed", "无法读取文稿"],
    ["path-refused", "无法读取文稿"],
  ] as const)("D06_ui_review_center-06: diffStatus=%s 时禁用采用并展示阻断横幅", async (diffStatus, expectedTitle) => {
    const onToolbarState = vi.fn();
    const detail = proposalDetailFixture({
      record: { id: `prop-blk-${diffStatus}` },
      selected: true,
      targetDiffs: [
        {
          relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md",
          diffStatus,
          message: "阻断测试说明",
        },
      ],
    });
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: /^\/api\/proposals\//u, respond: () => okBody(detail) },
      ]),
    });

    render(<ProposalReviewCard proposalId={`prop-blk-${diffStatus}`} onToolbarState={onToolbarState} />);
    expect(await screen.findByTestId("proposal-conflict-banner")).toHaveTextContent(expectedTitle);
    expect(screen.getByTestId("review-apply")).toBeDisabled();
    await waitFor(() => {
      expect(onToolbarState).toHaveBeenLastCalledWith(
        expect.objectContaining({ canApply: false, conflict: true }),
      );
    });
  });

  it("D06_ui_review_center-07: 已撤回提案标题与摘要显示「已撤回」且不再显示「已应用 N 处」", async () => {
    const detail = proposalDetailFixture({
      record: {
        id: "prop-rolled-01",
        status: "archived",
        writeResult: writeResultFixture({
          status: "written",
          rolledBack: {
            at: "2026-12-24T11:00:00.000Z",
            files: ["03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md"],
            verified: true,
          },
        }),
      },
    });
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/proposals/prop-rolled-01", respond: () => okBody(detail) },
      ]),
    });

    render(<ProposalReviewCard proposalId="prop-rolled-01" readOnly />);
    const writeCard = await screen.findByTestId("proposal-write-result");
    expect(within(writeCard).getByText("已撤回", { selector: "strong" })).toBeInTheDocument();
    expect(writeCard).not.toHaveTextContent("已写入");
    expect(screen.getByTestId("proposal-write-summary")).toHaveTextContent("已撤回（恢复 1 份）");
    expect(screen.queryByTestId("proposal-applied")).not.toBeInTheDocument();
  });

  it("D06_ui_review_center-08: 工单复制失败展示错误并清除「已复制」态，execCommand 抛错不泄漏 textarea", async () => {
    const user = userEvent.setup();
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
      configurable: true,
    });
    const execMock = vi.fn().mockReturnValue(true);
    Object.defineProperty(document, "execCommand", { value: execMock, configurable: true });

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/review/queue", respond: () => okBody({ derivedAt: "now", proposals: [], shots: [] }) },
        { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
        {
          method: "GET",
          path: "/api/review/external/queue",
          respond: () => okBody({ derivedAt: "now", baselineStatus: "ready", pendingBatches: [], resolvedBatches: [], pendingCount: 0 }),
        },
        {
          method: "GET",
          path: /^\/api\/review\/external\/annotations/u,
          respond: () =>
            okBody({
              annotations: [makeAnnotation()],
              openCount: 1,
              resolvedCount: 0,
              totalCount: 1,
              hasLegacyNotes: false,
            }),
        },
      ]),
    });

    render(<ReviewPage />);
    const copyBtn = await screen.findByTestId("review-annotation-copy-ANN-001");
    await user.click(copyBtn);
    await waitFor(() => expect(copyBtn).toHaveTextContent("已复制"));

    execMock.mockReturnValue(false);
    await user.click(copyBtn);
    expect(await screen.findByTestId("review-annotations-action-error")).toHaveTextContent("复制失败，请手动选中复制");
    expect(copyBtn).toHaveTextContent("复制返修指令");

    execMock.mockImplementation(() => {
      throw new Error("execCommand failed");
    });
    const ok = await copyTextSafely("fallback text");
    expect(ok).toBe(false);
    expect(document.body.querySelectorAll("textarea")).toHaveLength(0);
  });

  it("D06_ui_review_center-09: buildFieldChanges 对纯文本单行编辑对称展开旧行与新行", () => {
    const expanded = buildFieldChanges(
      [
        {
          changeId: "c-insert",
          relPath: "01_概念策划/剧本.md",
          beforeStart: 1,
          beforeEnd: 1,
          oldText: "",
          newText: "推门",
        },
      ],
      [
        { kind: "removed", text: "他走进房间", beforeLine: 1, count: 1 },
        { kind: "added", text: "他推门走进房间", afterLine: 1, count: 1 },
      ],
    );
    expect(expanded).toHaveLength(1);
    expect(expanded[0]!.before).toBe("他走进房间");
    expect(expanded[0]!.after).toBe("他推门走进房间");

    const pureAdd = buildFieldChanges(
      [
        {
          changeId: "c-add-line",
          relPath: "01_概念策划/剧本.md",
          beforeStart: 0,
          beforeEnd: 0,
          oldText: "",
          newText: "新增一行",
        },
      ],
      [{ kind: "added", text: "新增一行", afterLine: 2, count: 1 }],
    );
    expect(pureAdd[0]!.before).toBe("");
    expect(pureAdd[0]!.after).toBe("新增一行");
  });
});
