// @vitest-environment jsdom
// 模块 2A 前端 UI 测试：
// 1. 顶部工具栏下方紧凑可折叠「待返修工单」区（未解决徽标、显示已解决切换、历史手写温和提示、带边框清晰按钮）；
// 2. 状态切换与提交批注均仅本地增量更新，绝不额外 refetch /api/review/external/queue；
// 3. 外部审核批次卡片头部展示绿色「本批解决：ANN-xxx」胶囊与悬停摘要，且不破坏 external-checks-bar 按钮数（3/4）；
// 4. 收到 avw:project-files-changed 含 "annotations" 类别时静默刷新工单列表（输入框聚焦时跳过）；
// 5. 全程零外呼（守住 zero-external.ts）。
import "@testing-library/jest-dom/vitest";

import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PROJECT_FILES_CHANGED_EVENT } from "../../src/ui/components/workspace/external-files-changed-banner.js";
import type {
  ExternalReviewBatchView,
  RevisionAnnotationItem,
} from "../../src/ui/lib/review-peek-client.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { ExternalReviewCard } from "../../src/ui/pages/review/external-review-card.js";
import { ReviewPage } from "../../src/ui/pages/review/review-page.js";
import {
  installDesktopStub,
  okBody,
  resetUiState,
  routingApiRequest,
  SUMMARY_FIXTURE,
  type ApiRoute,
} from "./helpers.js";
import {
  expectNoExternalCalls,
  installZeroExternalProbe,
  restoreZeroExternalProbe,
} from "./zero-external.js";

function makeAnnotation(overrides: Partial<RevisionAnnotationItem> = {}): RevisionAnnotationItem {
  return {
    id: "ANN-001",
    status: "open",
    createdAt: "2026-12-21T09:00:00.000Z",
    updatedAt: "2026-12-21T09:00:00.000Z",
    relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md",
    fieldKey: "duration",
    fieldLabel: "目标时长",
    instruction: "改成 8 秒更稳妥",
    clipboardText: 'cranefilm review push --project . --resolves ANN-001 --title "返修" --summary "改成 8 秒"',
    ...overrides,
  };
}

function makeBatch(overrides: Partial<ExternalReviewBatchView> = {}): ExternalReviewBatchView {
  return {
    schemaVersion: 1,
    batchId: "batch-2a-001",
    source: "external-push",
    status: "pending",
    createdAt: "2026-12-21T09:10:00.000Z",
    title: "返修镜头 001 时长",
    summary: "按导演工单调整目标时长",
    resolvedAnnotationIds: ["ANN-001"],
    resolvedAnnotations: [
      {
        id: "ANN-001",
        relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md",
        fieldLabel: "目标时长",
        instruction: "改成 8 秒更稳妥",
      },
    ],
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
        relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md",
        changeType: "modified",
        baselineSha256: "a".repeat(64),
        currentSha256: "b".repeat(64),
        fieldDiffs: [
          {
            fieldKey: "duration",
            fieldLabel: "目标时长",
            before: "10秒",
            after: "8秒",
          },
        ],
        lineDiffSummary: { added: 1, removed: 1 },
      },
    ],
    ...overrides,
  };
}

describe("模块 2A：集中审核返修工单面板与批次解决胶囊 UI", () => {
  beforeEach(() => {
    installZeroExternalProbe();
    resetUiState();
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

  it("工单折叠区展示未解决工单、历史提示、显示已解决切换，状态切换与提修改均不 refetch /queue", async () => {
    const user = userEvent.setup();
    const clipboardSpy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: clipboardSpy },
      configurable: true,
    });

    let records: RevisionAnnotationItem[] = [
      makeAnnotation({ id: "ANN-001", status: "open", instruction: "改成 8 秒更稳妥" }),
      makeAnnotation({
        id: "ANN-002",
        status: "resolved",
        instruction: "已解决的旧工单",
        resolvedAt: "2026-12-21T08:30:00.000Z",
        resolvedBy: "push",
        resolvedByBatchId: "batch-prev",
      }),
    ];

    const routes: ApiRoute[] = [
      { method: "GET", path: "/api/review/queue", respond: () => okBody({ derivedAt: "now", proposals: [], shots: [] }) },
      { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
      {
        method: "GET",
        path: "/api/review/external/queue",
        respond: () =>
          okBody({
            derivedAt: "now",
            pendingBatches: [makeBatch()],
            resolvedBatches: [],
            pendingCount: 1,
          }),
      },
      {
        method: "GET",
        path: new RegExp("^/api/review/peek"),
        respond: () =>
          okBody({
            targetKey: "shot:shot-001",
            typeLabel: "镜头",
            title: "镜头 001",
            stepLabel: "分镜",
            touchedHints: [],
            exists: true,
            relatedTargets: [],
            sections: [],
          }),
      },
      {
        method: "GET",
        path: new RegExp("^/api/review/external/annotations"),
        respond: (_m, reqPath) => {
          const includeResolved = reqPath.includes("includeResolved=1");
          const openItems = records.filter((r) => r.status === "open");
          const resolvedItems = records.filter((r) => r.status === "resolved");
          return okBody({
            annotations: includeResolved ? [...openItems, ...resolvedItems] : openItems,
            openCount: openItems.length,
            resolvedCount: resolvedItems.length,
            totalCount: records.length,
            hasLegacyNotes: true,
            updatedAt: "2026-12-21T09:10:00.000Z",
            annotationsRelPath: ".cranefilm/review-annotations.json",
            markdownRelPath: "文档/智能体工作区/待返修批注.md",
          });
        },
      },
      {
        method: "POST",
        path: "/api/review/external/annotations/status",
        respond: (_m, _p, body) => {
          const payload = body as { annotationId: string; status: "open" | "resolved" };
          records = records.map((r) =>
            r.id === payload.annotationId ? { ...r, status: payload.status } : r,
          );
          const target = records.find((r) => r.id === payload.annotationId)!;
          return okBody({
            record: target,
            openCount: records.filter((r) => r.status === "open").length,
            resolvedCount: records.filter((r) => r.status === "resolved").length,
            hasLegacyNotes: true,
          });
        },
      },
      {
        method: "POST",
        path: "/api/review/external/annotate",
        respond: (_m, _p, body) => {
          const payload = body as { relPath: string; fieldKey?: string; fieldLabel?: string; instruction: string };
          const next = makeAnnotation({
            id: "ANN-003",
            status: "open",
            relPath: payload.relPath,
            ...(payload.fieldKey ? { fieldKey: payload.fieldKey } : {}),
            ...(payload.fieldLabel ? { fieldLabel: payload.fieldLabel } : {}),
            instruction: payload.instruction,
            clipboardText: 'cranefilm review push --project . --resolves ANN-003 --title "返修" --summary "新增"',
          });
          records = [...records, next];
          return okBody({
            annotationId: next.id,
            status: next.status,
            record: next,
            annotationRelPath: "文档/智能体工作区/待返修批注.md",
            writtenAt: next.createdAt,
            clipboardText: next.clipboardText,
          });
        },
      },
    ];

    setOpenSummary(SUMMARY_FIXTURE);
    const api = routingApiRequest(routes);
    installDesktopStub({ apiRequest: api });
    render(<ReviewPage />);

    // 1. 待返修工单折叠区呈现未解决数量徽标、历史提示、ANN-001，以及外部批次绿色「本批解决」胶囊
    expect(await screen.findByTestId("review-annotations-panel")).toBeInTheDocument();
    expect(screen.getByTestId("review-annotations-open-count")).toHaveTextContent("1");
    expect(screen.getByTestId("review-annotations-legacy-hint")).toHaveTextContent("历史手写批注");
    expect(screen.getByTestId("review-annotation-item-ANN-001")).toBeInTheDocument();
    expect(screen.queryByTestId("review-annotation-item-ANN-002")).not.toBeInTheDocument();

    const resolvedPill = screen.getByTestId("external-resolved-annotations-pill");
    expect(resolvedPill).toHaveTextContent("本批解决：ANN-001");
    expect(resolvedPill.getAttribute("title")).toContain("改成 8 秒更稳妥");
    // 守护 external-checks-bar 按钮数严格为 3
    expect(screen.getByTestId("external-checks-bar").querySelectorAll("button")).toHaveLength(3);

    const queueCallsBefore = api.calls("GET", "/api/review/external/queue");

    // 2. 点击「复制返修指令」
    await user.click(screen.getByTestId("review-annotation-copy-ANN-001"));
    expect(clipboardSpy).toHaveBeenCalledWith(expect.stringContaining("--resolves ANN-001"));

    // 3. 点击「显示已解决」拉取 ?includeResolved=1 并展示 ANN-002
    await user.click(screen.getByTestId("review-annotations-toggle-resolved"));
    expect(await screen.findByTestId("review-annotation-item-ANN-002")).toBeInTheDocument();

    // 4. 点击「标为已解决」与「重新打开」仅更新本地工单，绝不 refetch /api/review/external/queue
    await user.click(screen.getByTestId("review-annotation-resolve-ANN-001"));
    await waitFor(() => expect(screen.getByTestId("review-annotations-open-count")).toHaveTextContent("0"));
    expect(screen.getByTestId("review-annotation-status-ANN-001")).toHaveTextContent("已解决");
    expect(api.calls("GET", "/api/review/external/queue")).toBe(queueCallsBefore);

    await user.click(screen.getByTestId("review-annotation-reopen-ANN-002"));
    await waitFor(() => expect(screen.getByTestId("review-annotations-open-count")).toHaveTextContent("1"));
    expect(screen.getByTestId("review-annotation-status-ANN-002")).toHaveTextContent("未解决");
    expect(api.calls("GET", "/api/review/external/queue")).toBe(queueCallsBefore);

    // 5. 在 ExternalReviewCard 提交新批注 → 本地立刻出现 ANN-003 且绝不 refetch /api/review/external/queue
    await user.type(screen.getByTestId("external-annotate-input"), "把转场改柔和");
    await user.click(screen.getByTestId("external-annotate-submit"));
    expect(await screen.findByTestId("review-annotation-item-ANN-003")).toBeInTheDocument();
    expect(screen.getByTestId("review-annotations-open-count")).toHaveTextContent("2");
    expect(api.calls("GET", "/api/review/external/queue")).toBe(queueCallsBefore);

    // 6. 收起与重新展开折叠区
    await user.click(screen.getByTestId("review-annotations-toggle"));
    expect(screen.queryByTestId("review-annotations-body")).not.toBeInTheDocument();
    await user.click(screen.getByTestId("review-annotations-toggle"));
    expect(screen.getByTestId("review-annotations-body")).toBeInTheDocument();

    // 7. 收到含 "annotations" 的 avw:project-files-changed 事件时静默刷新工单列表（不刷 queue，输入框聚焦时跳过）
    const annCallsBeforeEvent = api.mock.calls.filter(
      (call) => call[0] === "GET" && String(call[1]).startsWith("/api/review/external/annotations"),
    ).length;

    const inputEl = screen.getByTestId("external-annotate-input");
    inputEl.focus();
    act(() => {
      window.dispatchEvent(
        new CustomEvent(PROJECT_FILES_CHANGED_EVENT, {
          detail: {
            projectRoot: SUMMARY_FIXTURE.projectRoot,
            categories: ["annotations"],
            relPaths: [".cranefilm/review-annotations.json"],
            at: "2026-12-21T09:20:00.000Z",
          },
        }),
      );
    });
    expect(
      api.mock.calls.filter(
        (call) => call[0] === "GET" && String(call[1]).startsWith("/api/review/external/annotations"),
      ).length,
    ).toBe(annCallsBeforeEvent);

    inputEl.blur();
    act(() => {
      window.dispatchEvent(
        new CustomEvent(PROJECT_FILES_CHANGED_EVENT, {
          detail: {
            projectRoot: SUMMARY_FIXTURE.projectRoot,
            categories: ["annotations"],
            relPaths: [".cranefilm/review-annotations.json"],
            at: "2026-12-21T09:21:00.000Z",
          },
        }),
      );
    });
    await waitFor(() =>
      expect(
        api.mock.calls.filter(
          (call) => call[0] === "GET" && String(call[1]).startsWith("/api/review/external/annotations"),
        ).length,
      ).toBe(annCallsBeforeEvent + 1),
    );
    expect(api.calls("GET", "/api/review/external/queue")).toBe(queueCallsBefore);
  });

  it("ExternalReviewCard 无 resolvedAnnotationIds 时不显示解决胶囊，有锁冲突时仍保持 checks-bar 为 4 枚按钮", () => {
    const { rerender } = render(<ExternalReviewCard batch={makeBatch({ resolvedAnnotationIds: undefined, resolvedAnnotations: undefined })} />);
    expect(screen.queryByTestId("external-resolved-annotations")).not.toBeInTheDocument();
    expect(screen.getByTestId("external-checks-bar").querySelectorAll("button")).toHaveLength(3);

    rerender(
      <ExternalReviewCard
        batch={makeBatch({
          resolvedAnnotationIds: ["ANN-001", "ANN-002"],
          checks: {
            verifyIssueCount: 0,
            verifyIssues: [],
            lintWarningCount: 0,
            lintWarnings: [],
            staleCount: 0,
            staleItems: [],
            lockedOverrideConflictCount: 1,
            lockedOverrideConflicts: [
              {
                shotId: "shot-001",
                relPaths: ["03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md"],
                lockedKeyframeIds: [],
                videoPromptLocked: true,
                reason: "锁定冲突",
              },
            ],
          },
        })}
      />,
    );
    expect(screen.getByTestId("external-resolved-annotations-pill")).toHaveTextContent("本批解决：ANN-001、ANN-002");
    expect(screen.getByTestId("external-checks-bar").querySelectorAll("button")).toHaveLength(4);
  });
});
