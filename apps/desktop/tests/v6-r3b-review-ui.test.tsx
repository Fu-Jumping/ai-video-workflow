// @vitest-environment jsdom
// Batch 3 Line 3B 集中审核前端回归测试：
// 覆盖 F-P1-04 / F-P1-06 / F-P1-07 / F-P1-08 / F-P2-01 / F-P2-02 / F-P2-03 / F-P2-04。
import "@testing-library/jest-dom/vitest";

import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  categoryForRelPath,
  friendlyObjectLabelFromRelPath,
  friendlyStepNameFromRelPath,
  guessPeekTargetFromRelPath,
  type ExternalReviewBatch,
  type ExternalReviewQueueView,
} from "../src/ui/lib/review-peek-client.js";
import { setOpenSummary } from "../src/ui/lib/session-store.js";
import { refreshShellStatus, useShellStatus } from "../src/ui/lib/shell-status.js";
import { ExternalReviewCard } from "../src/ui/pages/review/external-review-card.js";
import { FieldDiffView } from "../src/ui/pages/review/field-diff.js";
import { ReviewPage } from "../src/ui/pages/review/review-page.js";
import { installDesktopStub, okBody, resetUiState, routingApiRequest, SUMMARY_FIXTURE, type ApiRoute } from "./ui/helpers.js";

function makeBatch(overrides: Partial<ExternalReviewBatch> = {}): ExternalReviewBatch {
  return {
    schemaVersion: 1,
    batchId: "batch-r3b-001",
    source: "external-push",
    status: "pending",
    createdAt: "2026-12-17T09:00:00.000Z",
    title: "测试外部批次",
    summary: "修改镜头参数",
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
            fieldLabel: "核心参数 · 目标时长",
            before: "- 目标时长：10秒",
            after: "- 目标时长：6秒",
          },
        ],
        lineDiffSummary: { added: 1, removed: 1 },
      },
    ],
    ...overrides,
  };
}

function renderReviewWithRoutes(routes: ApiRoute[]) {
  setOpenSummary(SUMMARY_FIXTURE);
  const api = routingApiRequest(routes);
  installDesktopStub({ apiRequest: api });
  render(<ReviewPage />);
  return { api };
}

beforeEach(() => {
  resetUiState();
  window.localStorage.removeItem("avw.review.autoNext");
  window.location.hash = "#/review";
});

afterEach(() => {
  cleanup();
});

describe("Batch 3 Line 3B · ReviewPage & ExternalReviewCard 回归", () => {
  it("F-P1-04：/api/review/external/queue 失败时显式展示错误告警，绝不误显「全部待审改动已清空」", async () => {
    renderReviewWithRoutes([
      { method: "GET", path: "/api/review/queue", respond: () => okBody({ derivedAt: "now", proposals: [], shots: [] }) },
      { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
      {
        method: "GET",
        path: "/api/review/external/queue",
        respond: () => ({
          status: 500,
          body: { ok: false, error: { code: "internal-error", message: "审核基线 manifest.json 格式无效。" } },
        }),
      },
    ]);

    const errCard = await screen.findByTestId("review-error");
    expect(errCard).toHaveTextContent("审核基线");
    expect(screen.queryByTestId("review-empty-stage")).not.toBeInTheDocument();
  });

  it("F-P1-06：目录前缀优先于关键字，且单文件撤销/保留递增 peekNonce 立即刷新右栏速览", async () => {
    const newsShot = "03_分镜与镜头/场-001/镜头组-001/镜头-001_新闻发布会/00_镜头-001.md";
    const imgPromptSheetAnchor = "04_关键帧生成/00_图片发片提示词总单.md#shot-002-keyframe-01";
    const imgPromptMedia = "04_关键帧生成/场-001/镜头组-001/镜头-002_排练剧本/关键帧-01.png";
    expect(guessPeekTargetFromRelPath(newsShot)).toBe("shot:shot-001");
    expect(friendlyStepNameFromRelPath(newsShot)).toBe("分镜");
    expect(friendlyObjectLabelFromRelPath(newsShot)).toBe("第 1 场 · 第 1 镜");
    expect(categoryForRelPath(newsShot)).toBe("storyboard");

    expect(guessPeekTargetFromRelPath(imgPromptSheetAnchor)).toBe("shot:shot-002");
    expect(friendlyStepNameFromRelPath(imgPromptSheetAnchor)).toBe("关键帧");
    expect(categoryForRelPath(imgPromptSheetAnchor)).toBe("prompt");

    expect(guessPeekTargetFromRelPath(imgPromptMedia)).toBe("shot:shot-002");
    expect(friendlyStepNameFromRelPath(imgPromptMedia)).toBe("关键帧");
    expect(categoryForRelPath(imgPromptMedia)).toBe("prompt");

    const user = userEvent.setup();
    let reverted = false;
    let peekCount = 0;
    const batchTwoFiles = makeBatch({
      batchId: "batch-multi-001",
      files: [
        {
          relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md",
          changeType: "modified",
          baselineSha256: "a".repeat(64),
          currentSha256: "b".repeat(64),
          fieldDiffs: [{ fieldKey: "d", fieldLabel: "目标时长", before: "10秒", after: "6秒" }],
          lineDiffSummary: { added: 1, removed: 1 },
        },
        {
          relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-002/00_镜头-002.md",
          changeType: "modified",
          baselineSha256: "c".repeat(64),
          currentSha256: "d".repeat(64),
          fieldDiffs: [{ fieldKey: "d", fieldLabel: "目标时长", before: "10秒", after: "8秒" }],
          lineDiffSummary: { added: 1, removed: 1 },
        },
      ],
    });

    renderReviewWithRoutes([
      { method: "GET", path: "/api/review/queue", respond: () => okBody({ derivedAt: "now", proposals: [], shots: [] }) },
      { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
      {
        method: "GET",
        path: "/api/review/external/queue",
        respond: () =>
          okBody({
            derivedAt: "now",
            pendingBatches: [
              {
                ...batchTwoFiles,
                files: batchTwoFiles.files.map((f, i) =>
                  i === 0 && reverted ? { ...f, resolution: "reverted" as const } : f,
                ),
              },
            ],
            resolvedBatches: [],
            pendingCount: 1,
          }),
      },
      {
        method: "GET",
        path: new RegExp("^/api/review/peek"),
        respond: () => {
          peekCount += 1;
          return okBody({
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
                rows: [{ key: "d", label: "目标时长", value: reverted ? "10秒" : "6秒" }],
              },
            ],
          });
        },
      },
      {
        method: "POST",
        path: "/api/review/external/revert",
        respond: () => {
          reverted = true;
          return okBody({
            revertedRelPaths: ["03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md"],
            reassembled: false,
            updatedBatchIds: ["batch-multi-001"],
            resolvedBatchIds: [],
          });
        },
      },
    ]);

    const peek = await screen.findByTestId("review-peek-pane");
    await waitFor(() => expect(peek).toHaveTextContent("6秒"));
    expect(peekCount).toBe(1);

    await user.click(screen.getByTestId("external-file-revert-03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md"));
    await waitFor(() => expect(peek).toHaveTextContent("10秒"));
    expect(peekCount).toBeGreaterThanOrEqual(2);
  });

  it("F-P1-07 + F-P2-01：FieldDiffView 净化 ref: 实体引用与 HTML 注释，并屏蔽纯 BOM/CRLF 零差异假卡片", () => {
    const { rerender } = render(
      <FieldDiffView
        readOnly
        fieldDiffs={[
          {
            fieldKey: "action",
            fieldLabel: "画面与动作",
            before: "旧：[@老陈三视图](ref:chr-001) 推门。\n<!-- avw:generated-hash: aaa -->",
            after: "新：[@老陈三视图](ref:chr-001) 快速推门。\n<!-- avw:generated-hash: bbb -->",
          },
        ]}
      />,
    );
    const view = screen.getByTestId("field-diff-view");
    expect(view).toHaveTextContent("@老陈三视图");
    expect(view).not.toHaveTextContent("ref:chr-001");
    expect(view).not.toHaveTextContent("avw:generated-hash");

    rerender(
      <FieldDiffView
        readOnly
        fieldDiffs={[
          {
            fieldKey: "document",
            fieldLabel: "文稿正文",
            before: "\uFEFF# 第一幕\n- 动作：推门",
            after: "# 第一幕\r\n- 动作：推门",
          },
        ]}
      />,
    );
    expect(screen.queryByTestId("field-diff-view")).not.toBeInTheDocument();
    expect(screen.getByTestId("field-diff-formatting-only")).toHaveTextContent("仅格式调整，正文无变化");
  });

  it("F-P1-08：提修改在 batch.files 刷新或剪贴板失败时不丢失成功横幅与兜底复制按钮，且不触发重拉队列", async () => {
    const user = userEvent.setup();
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockRejectedValue(new Error("clipboard denied")) },
      configurable: true,
    });
    const origExecCommand = document.execCommand;
    document.execCommand = vi.fn().mockReturnValue(false);

    try {
      const extQueue: ExternalReviewQueueView = {
        derivedAt: "now",
        pendingCount: 1,
        pendingBatches: [makeBatch()],
        resolvedBatches: [],
      };
      const { api } = renderReviewWithRoutes([
        { method: "GET", path: "/api/review/queue", respond: () => okBody({ derivedAt: "now", proposals: [], shots: [] }) },
        { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
        { method: "GET", path: "/api/review/external/queue", respond: () => okBody(extQueue) },
        { method: "GET", path: new RegExp("^/api/review/peek"), respond: () => okBody({ targetKey: "shot:shot-001", typeLabel: "镜头", title: "镜头1", stepLabel: "分镜", touchedHints: [], exists: true, relatedTargets: [], sections: [] }) },
        {
          method: "POST",
          path: "/api/review/external/annotate",
          respond: () =>
            okBody({
              annotationRelPath: "文档/智能体工作区/待返修批注.md",
              writtenAt: "2026-12-17T09:10:00.000Z",
              clipboardText: "ai-video-workflow review push --project .",
            }),
        },
      ]);

      await screen.findByTestId("external-review-title");
      const initialQueueCalls = api.calls("GET", "/api/review/external/queue");
      await user.type(screen.getByTestId("external-annotate-input"), "请补强动作细节");
      await user.click(screen.getByTestId("external-annotate-submit"));

      const notice = await screen.findByTestId("external-review-op-notice");
      expect(notice).toHaveTextContent("请点击下方复制");
      expect(screen.getByTestId("external-copy-again")).toBeInTheDocument();
      // 不因 annotated 触发整页重拉队列
      expect(api.calls("GET", "/api/review/external/queue")).toBe(initialQueueCalls);

      // 即使父组件传入新的 batch.files 数组引用（同一 batchId），提示和兜底按钮也不销毁
      cleanup();
      installDesktopStub({ apiRequest: api });
      const batchV1 = makeBatch();
      const { rerender } = render(<ExternalReviewCard batch={batchV1} />);
      await user.type(screen.getByTestId("external-annotate-input"), "补充细节");
      await user.click(screen.getByTestId("external-annotate-submit"));
      await screen.findByTestId("external-copy-again");
      rerender(<ExternalReviewCard batch={{ ...batchV1, files: [...batchV1.files] }} />);
      expect(screen.getByTestId("external-review-op-notice")).toBeInTheDocument();
      expect(screen.getByTestId("external-copy-again")).toBeInTheDocument();
    } finally {
      document.execCommand = origExecCommand;
    }
  });

  it("F-P2-02：仅修改「正文指纹」且默认隐藏时，点「提修改」默认选中「整份文稿」而非隐藏项", async () => {
    const user = userEvent.setup();
    const fpOnlyBatch = makeBatch({
      files: [
        {
          relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md",
          changeType: "modified",
          baselineSha256: "a".repeat(64),
          currentSha256: "b".repeat(64),
          fieldDiffs: [
            {
              fieldKey: "fp",
              fieldLabel: "核心参数 · 正文指纹",
              before: "111",
              after: "222",
            },
          ],
          lineDiffSummary: { added: 1, removed: 1 },
        },
      ],
    });
    const annotateBodies: unknown[] = [];
    installDesktopStub({
      apiRequest: routingApiRequest([
        {
          method: "POST",
          path: "/api/review/external/annotate",
          respond: (_m, _p, body) => {
            annotateBodies.push(body);
            return okBody({
              annotationRelPath: "文档/智能体工作区/待返修批注.md",
              writtenAt: "2026-12-17T09:15:00.000Z",
              clipboardText: "cmd",
            });
          },
        },
      ]),
    });

    render(<ExternalReviewCard batch={fpOnlyBatch} showTechFingerprint={false} />);
    await user.click(screen.getByTestId(`external-file-annotate-${fpOnlyBatch.files[0]!.relPath}`));
    expect(screen.queryByTestId("external-annotate-field-select")).not.toBeInTheDocument();
    await user.type(screen.getByTestId("external-annotate-input"), "核对整份正文");
    await user.click(screen.getByTestId("external-annotate-submit"));
    await waitFor(() => expect(annotateBodies).toHaveLength(1));
    expect((annotateBodies[0] as { fieldLabel?: string }).fieldLabel).toBeUndefined();
  });

  it("F-P2-03：外部批次工具条提示语、纯外部队列隐藏「全选」、以及 autoNext 开/关切下一条或原地留存", async () => {
    const user = userEvent.setup();
    const b1 = makeBatch({ batchId: "batch-1", title: "第一批" });
    const b2 = makeBatch({
      batchId: "batch-2",
      title: "第二批",
      files: [
        {
          relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-002/00_镜头-002.md",
          changeType: "modified",
          baselineSha256: "c".repeat(64),
          currentSha256: "d".repeat(64),
          fieldDiffs: [{ fieldKey: "d", fieldLabel: "目标时长", before: "10秒", after: "8秒" }],
          lineDiffSummary: { added: 1, removed: 1 },
        },
      ],
    });
    let resolvedIds = new Set<string>();
    const makeRoutes = (): ApiRoute[] => [
      { method: "GET", path: "/api/review/queue", respond: () => okBody({ derivedAt: "now", proposals: [], shots: [] }) },
      { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
      {
        method: "GET",
        path: "/api/review/external/queue",
        respond: () => {
          const all = [b1, b2];
          const pendingBatches = all.filter((b) => !resolvedIds.has(b.batchId));
          const resolvedBatches = all
            .filter((b) => resolvedIds.has(b.batchId))
            .map((b) => ({
              ...b,
              status: "resolved" as const,
              files: b.files.map((f) => ({ ...f, resolution: "kept" as const })),
            }));
          return okBody({ derivedAt: "now", pendingBatches, resolvedBatches, pendingCount: pendingBatches.length });
        },
      },
      { method: "GET", path: new RegExp("^/api/review/peek"), respond: () => okBody({ targetKey: "shot:shot-001", typeLabel: "镜头", title: "镜头1", stepLabel: "分镜", touchedHints: [], exists: true, relatedTargets: [], sections: [] }) },
      {
        method: "POST",
        path: "/api/review/external/keep",
        respond: (_m, _p, body) => {
          const bId = (body as { batchId: string }).batchId;
          resolvedIds.add(bId);
          return okBody({ acceptedRelPaths: ["x"], updatedBatchIds: [bId], resolvedBatchIds: [bId] });
        },
      },
    ];

    renderReviewWithRoutes(makeRoutes());
    await screen.findByTestId("external-review-title");
    // 纯外部待审队列不渲染永久灰置的「全选」
    expect(screen.queryByTestId("review-select-all")).not.toBeInTheDocument();
    // 顶部主按钮 tooltip 准确对应外部批次
    expect(screen.getByTestId("review-adopt-primary")).toHaveAttribute("title", "保留本批未处理改动");
    // 切到已处理页签仍渲染禁用态「全选」
    await user.click(screen.getByTestId("review-queue-tab-handled"));
    expect(screen.getByTestId("review-select-all")).toBeDisabled();
    await user.click(screen.getByTestId("review-queue-tab-pending"));

    // autoNext 开启：保留第1批后自动切入第2批
    await user.click(screen.getByTestId("external-batch-keep"));
    await waitFor(() => expect(screen.getByTestId("external-review-title")).toHaveTextContent("第二批"));

    // 重置并关闭 autoNext：保留第1批后停留在第1批的已处理回执视图
    cleanup();
    resolvedIds = new Set<string>();
    renderReviewWithRoutes(makeRoutes());
    await screen.findByTestId("external-review-title");
    await user.click(screen.getByTestId("review-auto-next"));
    expect(screen.getByTestId("review-auto-next")).toHaveAttribute("aria-pressed", "false");
    await user.click(screen.getByTestId("external-batch-keep"));
    await waitFor(() => expect(screen.getByTestId("external-review-foot")).toHaveTextContent("本批已处理"));
    expect(screen.getByTestId("external-review-title")).toHaveTextContent("第一批");
  });

  it("F-P2-04：useShellStatus 对审阅角标做短 TTL 与 single-flight 去重，refreshShellStatus 立即失效缓存", async () => {
    const api = routingApiRequest([
      { method: "GET", path: "/api/project/overview", respond: () => okBody({ currentStep: "03_分镜与镜头", shotCount: 1 }) },
      { method: "GET", path: "/api/review/queue", respond: () => okBody({ derivedAt: "now", proposals: [], shots: [], totalPendingCount: 3 }) },
      { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [] }) },
      { method: "GET", path: "/api/settings", respond: () => okBody({ aiAutoGenerate: false }) },
    ]);
    installDesktopStub({ apiRequest: api });

    function ShellProbe() {
      const snap = useShellStatus("/mock/proj-ttl", "overview");
      return <span data-testid="shell-badge">{snap.pendingReviewCount}</span>;
    }

    render(
      <>
        <ShellProbe />
        <ShellProbe />
      </>,
    );
    await waitFor(() => expect(screen.getAllByTestId("shell-badge")[0]).toHaveTextContent("3"));
    // 两个同时挂载的组件 + focus 事件，在 2s TTL 内共只请求 1 次 /api/review/queue
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(api.calls("GET", "/api/review/queue")).toBe(1);

    // 显式 refreshShellStatus 立即失效缓存并再拉取 1 次
    await act(async () => {
      refreshShellStatus();
    });
    await waitFor(() => expect(api.calls("GET", "/api/review/queue")).toBe(2));
  });

  it("模块 B：ExternalReviewCard 在存在锁定冲突时渲染第 4 枚黄色胶囊并可展开大白话明细，无冲突时不显示", async () => {
    const user = userEvent.setup();

    // 1. 无锁定冲突（老批次字段缺失）保持 3 枚胶囊不变
    const cleanBatch = makeBatch();
    const { rerender } = render(<ExternalReviewCard batch={cleanBatch} />);
    expect(screen.queryByTestId("external-check-locked")).not.toBeInTheDocument();
    expect(screen.getByTestId("external-checks-bar").querySelectorAll("button")).toHaveLength(3);

    // 2. 存在锁定冲突时渲染第 4 枚黄色胶囊「锁定冲突 2」
    const conflictBatch = makeBatch({
      batchId: "batch-locked-001",
      checks: {
        verifyIssueCount: 0,
        verifyIssues: [],
        lintWarningCount: 0,
        lintWarnings: [],
        staleCount: 0,
        staleItems: [],
        lockedOverrideConflictCount: 2,
        lockedOverrideConflicts: [
          {
            shotId: "shot-001",
            relPaths: ["03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md"],
            lockedKeyframeIds: ["keyframe-01", "keyframe-02"],
            videoPromptLocked: true,
            reason: "该镜头已在桌面端手工锁定",
          },
          {
            shotId: "shot-003a",
            relPaths: ["03_分镜与镜头/场-001/镜头组-001/镜头-003a/分镜-01.md"],
            lockedKeyframeIds: [],
            videoPromptLocked: true,
            reason: "该镜头视频提示词已在桌面端手工锁定",
          },
        ],
      },
    });
    rerender(<ExternalReviewCard batch={conflictBatch} />);
    const lockedPill = screen.getByTestId("external-check-locked");
    expect(lockedPill).toHaveClass("ext-check-pill--warn");
    expect(lockedPill).toHaveTextContent("锁定冲突 2");
    expect(screen.getByTestId("external-checks-bar").querySelectorAll("button")).toHaveLength(4);

    // 点击展开大白话明细
    await user.click(lockedPill);
    const details = screen.getByTestId("external-check-details-locked");
    expect(details).toHaveTextContent("第 1 镜（关键帧 1、2、视频）");
    expect(details).toHaveTextContent("第 3a 镜（视频）");
    expect(details).toHaveTextContent("提示词工作台");
    expect(details).not.toHaveTextContent("shot-001");
    expect(details).not.toHaveTextContent("keyframe-01");

    // 再次点击收起
    await user.click(lockedPill);
    expect(screen.queryByTestId("external-check-details-locked")).not.toBeInTheDocument();
  });
});
