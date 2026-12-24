// @vitest-environment jsdom
// V6 Goal Round 1 — R1-D（集中审核 UI / 暗房 / 素材库 / 第 6 步粗剪播放器 / 第 7 步发布物料）全量回归测试。
// 覆盖全部 22 项修复：U3-01..U3-19 + A1-09, A1-11, A1-12（含 P0 自动保存死循环根治）。
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createEmptyPublishBundle, evaluatePlatformMetrics } from "../../src/service/publish/types.js";
import { scanPublishBundleLeaks } from "../../src/service/publish/leak-scan.js";
import type { TaskView as ServiceTaskView } from "../../src/service/tasks/types.js";
import { registerUiGenerationExtension } from "../../src/ui/components/extensions/generation-extension-slot.js";
import { CropDialog, LightboxCompare } from "../../src/ui/components/references/index.js";
import { deliveryClient } from "../../src/ui/lib/delivery-client.js";
import {
  friendlyObjectLabelFromRelPath,
  guessPeekTargetFromRelPath,
  type ExternalReviewBatch,
} from "../../src/ui/lib/review-peek-client.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { AbVideoPlayer } from "../../src/ui/pages/delivery/ab-video-player.js";
import { GenerationPage } from "../../src/ui/pages/generation-page.js";
import { LibraryPage } from "../../src/ui/pages/library/library-page.js";
import { buildFieldChanges, FieldDiffView } from "../../src/ui/pages/review/field-diff.js";
import { ExternalReviewCard } from "../../src/ui/pages/review/external-review-card.js";
import { ProposalReviewCard } from "../../src/ui/pages/review/proposal-review-card.js";
import { ReviewPage } from "../../src/ui/pages/review/review-page.js";
import { SequencePage } from "../../src/ui/pages/sequence-page.js";
import { PublishWorkspace } from "../../src/ui/pages/steps/publish-workspace.js";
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
    trimEndSeconds: 6,
    availableDurationSnapshot: 6,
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
      durationSeconds: 6,
      absolutePath: `E:/夹具/夹具项目/outputs/video/${shotId}/${shotId}_v001_c01.mp4`,
      effectiveSeconds: 6,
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
    batchId: "batch-20261218-001",
    source: "external-push",
    status: "pending",
    title: "角色设定更新",
    summary: "调整两位角色服装描述",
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
        relPath: "02_世界设定/角色设定.md",
        changeType: "modified",
        baselineSha256: "a".repeat(64),
        currentSha256: "b".repeat(64),
        lineDiffSummary: { added: 2, removed: 2 },
        fieldDiffs: [
          {
            fieldKey: "field-1",
            fieldLabel: "常见服装",
            before: "深蓝风衣",
            after: "黑色短夹克",
          },
          {
            fieldKey: "field-2",
            fieldLabel: "常见服装",
            before: "灰色毛衣",
            after: "棕色工装外套",
          },
        ],
      },
    ],
    ...overrides,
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

beforeEach(() => {
  resetUiState();
  registerUiGenerationExtension(null);
  installZeroExternalProbe();
  setOpenSummary(SUMMARY_FIXTURE);
  window.localStorage.removeItem("avw.review.autoNext");
  window.location.hash = "#/review";
});

afterEach(() => {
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
   Section A: Review UI & Cross-AI Collaboration (U3-01..U3-05, A1-09/11/12)
   ========================================================================== */

describe("R1-D Section A · 集中审核 UI 与跨 AI 交互回归", () => {
  it("U3-01: 已处理队列准确区分「已采用」「已撤回」「已拒绝」，缺省 writeResultStatus 时兼容旧行为", async () => {
    const user = userEvent.setup();
    const handled = [
      proposalSummaryFixture({
        id: "prop-adopted",
        status: "archived",
        newGoal: "已采用提案",
        writeResultStatus: "written",
        rolledBack: false,
      }),
      proposalSummaryFixture({
        id: "prop-rolled",
        status: "archived",
        newGoal: "已撤回提案",
        writeResultStatus: "written",
        rolledBack: true,
      }),
      proposalSummaryFixture({
        id: "prop-rejected",
        status: "archived",
        newGoal: "已拒绝提案",
        writeResultStatus: null,
        rolledBack: false,
      }),
      proposalSummaryFixture({
        id: "prop-legacy",
        status: "archived",
        newGoal: "旧接口提案",
      }),
    ];
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/review/queue", respond: () => okBody({ derivedAt: "now", proposals: [], shots: [] }) },
        { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: handled }) },
        { method: "GET", path: "/api/review/external/queue", respond: () => okBody({ derivedAt: "now", pendingBatches: [], resolvedBatches: [], pendingCount: 0 }) },
        { method: "GET", path: /^\/api\/proposals\/prop-/u, respond: (_m, p) => okBody(proposalDetailFixture({ record: { id: p.split("/").pop()! } })) },
        { method: "GET", path: /^\/api\/review\/peek/u, respond: () => okBody({ targetKey: "doc:core", typeLabel: "文稿", title: "原文", stepLabel: "策划", touchedHints: [], exists: true, relatedTargets: [], sections: [] }) },
      ]),
    });

    render(<ReviewPage />);
    await user.click(await screen.findByTestId("review-queue-tab-handled"));

    expect(await screen.findByTestId("review-proposal-toggle-prop-adopted")).toHaveTextContent("已采用");
    expect(screen.getByTestId("review-proposal-toggle-prop-rolled")).toHaveTextContent("已撤回");
    expect(screen.getByTestId("review-proposal-toggle-prop-rejected")).toHaveTextContent("已拒绝");
    expect(screen.getByTestId("review-proposal-toggle-prop-legacy")).toHaveTextContent("已拒绝");
  });

  it("U3-02: 单文件多行锚点（含首行正文指纹）不再重复整段锚点或误藏后续真实变更；同行双句改动各自独立保留", () => {
    const oldAnchor = "- 正文指纹：1111aaaa\n- 目标时长：5s\n- 画面与动作：旧画面推门";
    const newAnchor = "- 正文指纹：2222bbbb\n- 目标时长：8s\n- 画面与动作：新画面缓缓推门";
    const changes = [
      { changeId: "c-fp", relPath: "内容/场-001/镜头组-001/镜头-001/00_镜头-001.md", beforeStart: 7, beforeEnd: 15, oldText: "1111aaaa", newText: "2222bbbb" },
      { changeId: "c-dur", relPath: "内容/场-001/镜头组-001/镜头-001/00_镜头-001.md", beforeStart: 23, beforeEnd: 25, oldText: "5s", newText: "8s" },
      { changeId: "c-act", relPath: "内容/场-001/镜头组-001/镜头-001/00_镜头-001.md", beforeStart: 34, beforeEnd: 39, oldText: "旧画面推门", newText: "新画面缓缓推门" },
    ];
    const anchors = [{ relPath: "内容/场-001/镜头组-001/镜头-001/00_镜头-001.md", oldText: oldAnchor, newText: newAnchor }];

    const fields = buildFieldChanges(changes, undefined, anchors);
    expect(fields.map((f) => ({ id: f.changeId, label: f.label, before: f.before, after: f.after }))).toEqual([
      { id: "c-fp", label: "正文指纹", before: "1111aaaa", after: "2222bbbb" },
      { id: "c-dur", label: "目标时长", before: "5s", after: "8s" },
      { id: "c-act", label: "画面与动作", before: "旧画面推门", after: "新画面缓缓推门" },
    ]);

    render(<FieldDiffView changes={changes} anchors={anchors} showTechFingerprint={false} readOnly />);
    expect(screen.queryByTestId("review-change-c-fp")).toBeNull();
    expect(screen.getByTestId("review-change-c-dur")).toHaveAttribute("data-field", "目标时长");
    expect(screen.getByTestId("review-change-c-dur")).toHaveTextContent("5s");
    expect(screen.getByTestId("review-change-c-dur")).toHaveTextContent("8s");
    expect(screen.getByTestId("review-change-c-act")).toHaveAttribute("data-field", "画面与动作");
    expect(screen.getByTestId("review-change-c-act")).toHaveTextContent("旧画面推门");
    expect(screen.getByTestId("review-change-c-act")).toHaveTextContent("新画面缓缓推门");

    // 同一单行内的两条独立分句改动不被整行锚点覆写重复
    const singleLineFields = buildFieldChanges(
      [
        { changeId: "s-1", relPath: "a.md", beforeStart: 8, beforeEnd: 12, oldText: "推门进入", newText: "缓缓推门" },
        { changeId: "s-2", relPath: "a.md", beforeStart: 13, beforeEnd: 15, oldText: "雨滴", newText: "暴雨" },
      ],
      undefined,
      [{ relPath: "a.md", oldText: "- 画面与动作：阿岚推门进入。雨滴打湿风衣。", newText: "- 画面与动作：阿岚缓缓推门。暴雨打湿风衣。" }],
    );
    expect(singleLineFields[0]).toMatchObject({ label: "画面与动作", before: "推门进入", after: "缓缓推门" });
    expect(singleLineFields[1]).toMatchObject({ label: "画面与动作", before: "雨滴", after: "暴雨" });
  });

  it("U3-03: 采用提案后（autoNext=false）强制递增 peekNonce 刷新右栏原文，且 shots 区块高亮 shot.touched", async () => {
    window.localStorage.setItem("avw.review.autoNext", "0");
    const user = userEvent.setup();
    let applied = false;
    let peekCalls = 0;

    installDesktopStub({
      apiRequest: routingApiRequest([
        {
          method: "GET",
          path: "/api/review/queue",
          respond: () => okBody({ derivedAt: "now", proposals: applied ? [] : [proposalSummaryFixture({ id: "prop-1" })], shots: [] }),
        },
        {
          method: "GET",
          path: "/api/proposals?status=handled",
          respond: () =>
            okBody({
              proposals: applied
                ? [proposalSummaryFixture({ id: "prop-1", status: "archived", writeResultStatus: "written", rolledBack: false })]
                : [],
            }),
        },
        { method: "GET", path: "/api/review/external/queue", respond: () => okBody({ derivedAt: "now", pendingBatches: [], resolvedBatches: [], pendingCount: 0 }) },
        {
          method: "GET",
          path: "/api/proposals/prop-1",
          respond: () =>
            okBody(
              proposalDetailFixture({
                record: {
                  id: "prop-1",
                  status: applied ? "archived" : "pending",
                  ...(applied
                    ? { writeResult: { at: "2026-12-18T00:00:00Z", mode: "content-tree" as const, status: "written" as const, files: [{ relPath: "内容/场-001/镜头组-001/镜头-001/00_镜头-001.md", status: "written" as const, preSha256: "a", postSha256: "b" }], rolledBack: null } }
                    : {}),
                },
                selected: true,
              }),
            ),
        },
        {
          method: "POST",
          path: "/api/proposals/prop-1/confirm",
          respond: () => okBody({ version: 1, changeIds: ["c1"], selectionToken: "tok-1" }),
        },
        {
          method: "POST",
          path: "/api/proposals/prop-1/apply",
          respond: () => {
            applied = true;
            return okBody({
              id: "prop-1",
              status: "archived",
              confirmedChangeIds: ["c1"],
              unappliedChangeIds: [],
              writeResult: { at: "2026-12-18T00:00:00Z", mode: "apply", status: "written", files: [{ relPath: "内容/场-001/镜头组-001/镜头-001/00_镜头-001.md", status: "written" }] },
            });
          },
        },
        {
          method: "GET",
          path: /^\/api\/review\/peek/u,
          respond: () => {
            peekCalls += 1;
            return okBody({
              targetKey: "scene:scn-001",
              typeLabel: "场次总览",
              title: applied ? "第 1 场（已写入新版）" : "第 1 场（旧版）",
              stepLabel: "分镜拆解",
              touchedHints: [],
              exists: true,
              relatedTargets: [],
              sections: [
                {
                  kind: "shots",
                  title: "下属镜头",
                  items: [
                    { targetKey: "shot:shot-001", displayName: "第 1 镜 · 雨夜", touched: true },
                    { targetKey: "shot:shot-002", displayName: "第 2 镜 · 巷口", touched: false },
                  ],
                },
              ],
            });
          },
        },
      ]),
    });

    render(<ReviewPage />);
    await waitFor(() => expect(screen.getByTestId("review-peek-title")).toHaveTextContent("第 1 场（旧版）"));

    // shot.touched 渲染高亮 class / data-touched / 本条拟改
    const touchedShotBtn = screen.getByTestId("review-peek-shot-shot:shot-001");
    expect(touchedShotBtn).toHaveClass("is-touched");
    expect(touchedShotBtn).toHaveAttribute("data-touched", "true");
    expect(touchedShotBtn).toHaveTextContent("本条拟改");
    const untouchedShotBtn = screen.getByTestId("review-peek-shot-shot:shot-002");
    expect(untouchedShotBtn).not.toHaveClass("is-touched");
    expect(untouchedShotBtn).toHaveAttribute("data-touched", "false");

    const callsBefore = peekCalls;
    await user.click(screen.getByTestId("review-apply"));
    await waitFor(() => expect(peekCalls).toBeGreaterThan(callsBefore));
    await waitFor(() => expect(screen.getByTestId("review-peek-title")).toHaveTextContent("第 1 场（已写入新版）"));
  });

  it("U3-04: ProposalReviewCard 独立展开两个技术明细 ref，且 proposal-write-retry 校验 visibleCheckedCount 并受 opBusy 禁用", async () => {
    const user = userEvent.setup();
    type OkResult = ReturnType<typeof okBody>;
    let resolveApply: ((value: OkResult) => void) | null = null;
    const detail = proposalDetailFixture({
      record: {
        id: "prop-err",
        writeResult: {
          at: "2026-12-18T00:00:00Z",
          mode: "content-tree",
          status: "failed",
          files: [{ relPath: "01_概念策划/故事内核.md", status: "failed", reason: "disk error" }],
          rolledBack: null,
        },
      },
      selected: true,
    });

    let applyAttempt = 0;
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/proposals/prop-err", respond: () => okBody(detail) },
        { method: "POST", path: "/api/proposals/prop-err/confirm", respond: () => okBody({ version: 1, changeIds: detail.changes.map((c) => c.changeId), selectionToken: "tok" }) },
        {
          method: "POST",
          path: "/api/proposals/prop-err/apply",
          respond: () => {
            applyAttempt += 1;
            if (applyAttempt === 1) return errorBody("write-failed", "模拟写入失败");
            return new Promise<OkResult>((resolve) => {
              resolveApply = resolve;
            });
          },
        },
      ]),
    });

    render(<ProposalReviewCard proposalId="prop-err" />);
    await screen.findByTestId("proposal-write-result");
    await user.click(screen.getByTestId("review-apply"));
    await screen.findByTestId("proposal-review-op-error");

    const opDetails = screen.getByTestId("proposal-op-technical") as HTMLDetailsElement;
    const writeDetails = screen.getByTestId("proposal-write-technical") as HTMLDetailsElement;
    expect(opDetails.open).toBe(false);
    expect(writeDetails.open).toBe(false);

    await user.click(screen.getByTestId("proposal-op-view-technical"));
    expect(opDetails.open).toBe(true);
    expect(writeDetails.open).toBe(false);

    await user.click(screen.getByTestId("proposal-write-view-technical"));
    expect(writeDetails.open).toBe(true);

    // 触发第二次重试进入 opBusy 时，proposal-write-retry 必须禁用
    const writeRetryBtn = screen.getByTestId("proposal-write-retry");
    fireEvent.click(writeRetryBtn);
    await waitFor(() => expect(screen.getByTestId("proposal-write-retry")).toBeDisabled());
    const finishApply = resolveApply as ((value: OkResult) => void) | null;
    finishApply?.(okBody({ id: "prop-err", status: "archived", confirmedChangeIds: [], unappliedChangeIds: [], writeResult: { at: "now", mode: "enhanced", status: "written", files: [] } }));
    await waitFor(() => expect(applyAttempt).toBe(2));
  });

  it("U3-05 & A1-09: ExternalReviewCard 下拉仅列未处理文件，且同名字段按唯一键提交对应角色的 originalExcerpt", async () => {
    const user = userEvent.setup();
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
              clipboardText: "请按批注返修",
            });
          },
        },
      ]),
    });

    const batch = makeExternalBatch({
      files: [
        {
          relPath: "01_概念策划/故事内核.md",
          changeType: "modified",
          baselineSha256: "1".repeat(64),
          currentSha256: "2".repeat(64),
          resolution: "kept",
          lineDiffSummary: { added: 1, removed: 1 },
          fieldDiffs: [{ fieldKey: "k0", fieldLabel: "核心主题", before: "旧", after: "新" }],
        },
        {
          relPath: "02_世界设定/角色设定.md",
          changeType: "modified",
          baselineSha256: "3".repeat(64),
          currentSha256: "4".repeat(64),
          lineDiffSummary: { added: 2, removed: 2 },
          fieldDiffs: [
            { fieldKey: "f-alan", fieldLabel: "常见服装", before: "阿岚旧衣", after: "阿岚新风衣" },
            { fieldKey: "f-chen", fieldLabel: "常见服装", before: "老陈旧衣", after: "老陈棕色工装" },
          ],
        },
      ],
    });

    render(<ExternalReviewCard batch={batch} />);
    const fileSelect = screen.getByTestId("external-annotate-file-select") as HTMLSelectElement;
    // 已处理的 01_概念策划/故事内核.md 不得出现在下拉选项中
    expect(Array.from(fileSelect.options).map((o) => o.value)).toEqual(["02_世界设定/角色设定.md"]);

    // 选中第 2 个同名字段「常见服装」（老陈），提交时必须携带老陈的 originalExcerpt
    const fieldSelect = screen.getByTestId("external-annotate-field-select") as HTMLSelectElement;
    expect(fieldSelect.options).toHaveLength(3); // 整份文稿 + 2 个字段
    await user.selectOptions(fieldSelect, fieldSelect.options[2]!.value);
    await user.type(screen.getByTestId("external-annotate-input"), "老陈换回深灰棉服");
    await user.click(screen.getByTestId("external-annotate-submit"));

    await waitFor(() => expect(annotateBodies).toHaveLength(1));
    expect(annotateBodies[0]).toMatchObject({
      relPath: "02_世界设定/角色设定.md",
      fieldLabel: "常见服装",
      originalExcerpt: "老陈棕色工装",
      instruction: "老陈换回深灰棉服",
    });
  });

  it("A1-11: guessPeekTargetFromRelPath 将 00_镜头组总览.md 路由到 group: 而非 scene:", () => {
    expect(guessPeekTargetFromRelPath("内容/场-001/镜头组-001/00_镜头组总览.md")).toBe("group:group-001");
    expect(guessPeekTargetFromRelPath("内容/场-002/镜头组-003_雨夜追逐/00_镜头组总览.md")).toBe("group:group-003");
    expect(guessPeekTargetFromRelPath("内容/场-001/00_场总览.md")).toBe("scene:scn-001");
    expect(guessPeekTargetFromRelPath("内容/场-001/镜头组-001/镜头-001/00_镜头-001.md")).toBe("shot:shot-001");
    expect(friendlyObjectLabelFromRelPath("内容/场-001/镜头组-001/00_镜头组总览.md")).toBe("第 1 场 · 第 1 组总览");
  });

  it("A1-12 & U3-05: 窗口 focus/visibilitychange 轻节流刷新外部批次，且深链自动重置 categoryFilter 为 all", async () => {
    let externalFetchCount = 0;
    let batches: ExternalReviewBatch[] = [makeExternalBatch({ batchId: "batch-init", title: "初始批次" })];
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/review/queue", respond: () => okBody({ derivedAt: "now", proposals: [], shots: [] }) },
        { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
        {
          method: "GET",
          path: "/api/review/external/queue",
          respond: () => {
            externalFetchCount += 1;
            return okBody({ derivedAt: "now", pendingBatches: batches, resolvedBatches: [], pendingCount: batches.length });
          },
        },
        { method: "GET", path: /^\/api\/review\/peek/u, respond: () => okBody({ targetKey: "doc:characters", typeLabel: "角色设定", title: "角色设定", stepLabel: "设定", touchedHints: [], exists: true, relatedTargets: [], sections: [] }) },
      ]),
    });

    render(<ReviewPage />);
    await screen.findByTestId("review-external-toggle-batch-init");
    const countAfterMount = externalFetchCount;

    // 模拟外部 AI 推送了新批次，用户 Alt-Tab 回到桌面端（连发 visibilitychange + focus 应合并节流）
    batches = [
      makeExternalBatch({ batchId: "batch-new-ai", title: "AI 新推送剧本", files: [{ relPath: "01_概念策划/剧本.md", changeType: "modified", baselineSha256: "a", currentSha256: "b", lineDiffSummary: { added: 1, removed: 0 }, fieldDiffs: [] }] }),
      ...batches,
    ];
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("focus"));
    });

    await screen.findByTestId("review-external-toggle-batch-new-ai");
    expect(externalFetchCount).toBe(countAfterMount + 1);

    // 先筛选到「设定」分类（此时剧本批次被隐藏），再深链到 batch-new-ai，应重置 categoryFilter="all"
    fireEvent.click(screen.getByTestId("review-cat-setting"));
    expect(screen.queryByTestId("review-external-toggle-batch-new-ai")).toBeNull();
    act(() => {
      window.location.hash = "#/review?batch=batch-new-ai";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await screen.findByTestId("review-external-toggle-batch-new-ai");
  });
});

/* ==========================================================================
   Section B: Darkroom (U3-06..U3-08)
   ========================================================================== */

describe("R1-D Section B · 暗房选片台回归", () => {
  it("U3-06 & U3-07 & U3-08: 左侧视频缩略图渲染 Film 图标不破图、灯箱暂停底视频并清理僵尸态、缺陷去重且失败保留输入、自由任务跳素材库", async () => {
    const user = userEvent.setup();
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);

    let videoRejected = false;
    let defectFail = true;
    const savedDefectPayloads: unknown[] = [];
    const libraryTask: ServiceTaskView = {
      id: "task-freeform-1",
      type: "generation",
      state: "finished",
      lifecycleState: "succeeded",
      flags: [],
      targetPlatform: "mock",
      stages: [],
      generation: {
        batchId: "b1",
        snapshotFingerprint: "a".repeat(64),
        itemIndex: 0,
        ordinal: 1,
        estimatedAmount: 0,
        concurrencyLimit: 1,
        item: {
          objectId: "library-freeform",
          category: "keyframe",
          purpose: "自由创作",
          prompt: "概念草稿",
          count: 1,
          platform: "mock",
          model: "lib-image",
          scenario: "success",
          references: [],
        },
      },
      createdAt: "2026-12-18T00:00:00.000Z",
      updatedAt: "2026-12-18T00:01:00.000Z",
    };

    const makePickingResponse = () => ({
      derivedAt: "2026-12-18T00:00:00.000Z",
      counts: { total: 2, unpicked: 2, setting: 0, keyframe: 1, video: 1, selected: 0, upstreamChanged: 0 },
      items: [
        {
          entryKey: "video:shot-001",
          kindGroup: "video",
          category: "video",
          categoryLabel: "镜头视频",
          mediaType: "video",
          objectId: "shot-001",
          shotId: "shot-001",
          objectLabel: "第 1 镜 · 雨夜",
          identityKey: "video:shot-001:video",
          jumpRoute: "videos",
          allReady: false,
          upstreamChanged: false,
          prompt: "雨夜推门",
          durationSec: 5,
          references: [],
          candidates: [
            {
              version: 1,
              candidate: 1,
              fileName: "shot-001_v001_c01.mp4",
              relativePath: "outputs/video/shot-001/shot-001_v001_c01.mp4",
              fileFound: true,
              humanState: videoRejected ? "rejected" : "unreviewed",
              reviewStatusLabel: videoRejected ? "不采用" : "待审",
              primary: false,
              selected: false,
              knownDefects: ["闪烁"],
            },
          ],
        },
        {
          entryKey: "keyframe:shot-002",
          kindGroup: "keyframe",
          category: "keyframe",
          categoryLabel: "关键帧",
          mediaType: "image",
          objectId: "shot-002",
          shotId: "shot-002",
          objectLabel: "第 2 镜 · 缺失首项",
          identityKey: "keyframe:shot-002:kf-1",
          jumpRoute: "images",
          allReady: false,
          upstreamChanged: false,
          prompt: "巷口灯火",
          references: [],
          candidates: [
            {
              version: 1,
              candidate: 1,
              fileName: "missing.png",
              relativePath: "outputs/images/shot-002/missing.png",
              fileFound: false,
              humanState: "unreviewed",
              reviewStatusLabel: "待审",
              primary: false,
              selected: false,
            },
            {
              version: 1,
              candidate: 2,
              fileName: "valid.png",
              relativePath: "outputs/images/shot-002/valid.png",
              fileFound: true,
              humanState: "unreviewed",
              reviewStatusLabel: "待审",
              primary: false,
              selected: false,
            },
          ],
        },
      ],
    });

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/generation/picking-queue", respond: () => okBody(makePickingResponse()) },
        { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [libraryTask] }) },
        { method: "GET", path: "/api/generation/ledger", respond: () => okBody(emptyLedger()) },
        {
          method: "POST",
          path: "/api/media/review",
          respond: () => {
            videoRejected = true;
            return okBody({ ok: true });
          },
        },
        {
          method: "POST",
          path: "/api/media/defects",
          respond: (_m, _p, body) => {
            savedDefectPayloads.push(body);
            if (defectFail) return errorBody("defect-save-failed", "模拟缺陷保存失败");
            return okBody({ knownDefects: (body as { knownDefects: string[] }).knownDefects });
          },
        },
      ]),
    });

    render(<GenerationPage />);
    // U3-07: 视频项不渲染 <img>，而是渲染 Film SVG；图片项跳过 fileFound=false 选 valid.png
    const videoRailItem = await screen.findByTestId("gen-pick-item-video:shot-001");
    expect(videoRailItem.querySelector("img")).toBeNull();
    expect(videoRailItem.querySelector(".rail-mini-art svg")).not.toBeNull();

    const imageRailItem = screen.getByTestId("gen-pick-item-keyframe:shot-002");
    expect(imageRailItem.querySelector("img")?.getAttribute("src")).toContain("valid.png");

    // U3-08: 自定义瑕疵保存失败时不清空输入框；重名瑕疵不去重调用服务端；成功后清空
    const defectInput = screen.getByTestId("gen-defect-input") as HTMLInputElement;
    await user.type(defectInput, "构图偏斜");
    await user.click(screen.getByTestId("gen-defect-add"));
    await waitFor(() => expect(savedDefectPayloads).toHaveLength(1));
    expect(defectInput.value).toBe("构图偏斜");

    defectFail = false;
    await user.click(screen.getByTestId("gen-defect-add"));
    await waitFor(() => expect(savedDefectPayloads).toHaveLength(2));
    await waitFor(() => expect(defectInput.value).toBe(""));

    // 重复添加已有「闪烁」不再发请求
    await user.type(defectInput, "闪烁");
    await user.click(screen.getByTestId("gen-defect-add"));
    expect(savedDefectPayloads).toHaveLength(2);

    // U3-06: 切到仅含视频项的筛选后打开灯箱，暂停主舞台 <video>；淘汰最后一条可见项的唯一候选后自动关闭僵尸灯箱
    const videoGroupBtn = within(screen.getByTestId("gen-pick-group-video")).getByRole("button", { name: /^镜头视频/ });
    await user.click(videoGroupBtn);
    const pausesBefore = pauseSpy.mock.calls.length;
    await user.click(screen.getByTestId("gen-open-lightbox"));
    expect(await screen.findByTestId("gen-lightbox")).toBeInTheDocument();
    expect(pauseSpy.mock.calls.length).toBeGreaterThan(pausesBefore);

    // 单候选时按 ArrowRight 不会报错且不切走
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByTestId("gen-lightbox")).toBeInTheDocument();

    // 在灯箱中淘汰最后候选 -> filteredPickingItems 为空，自动清除 lightboxOpen，随后切回「待挑」也不会僵尸复弹
    await user.click(screen.getByTestId("gen-lightbox-rejected"));
    await waitFor(() => expect(screen.queryByTestId("gen-lightbox")).toBeNull());
    await user.click(screen.getByTestId("gen-pick-filter-all"));
    expect(screen.queryByTestId("gen-lightbox")).toBeNull();

    // U3-08: 切到「任务」列表，自由创作任务按钮文案应为「去素材库」而非「去第 2 步」
    await user.click(screen.getByRole("tab", { name: /任务/ }));
    const jumpBtn = await screen.findByTestId("gen-detail-jump-step");
    expect(jumpBtn).toHaveTextContent("去素材库");
    await user.click(jumpBtn);
    expect(window.location.hash).toBe("#/library");
  });
});

/* ==========================================================================
   Section C: Reference Library & CropDialog / LightboxCompare (U3-09..U3-11)
   ========================================================================== */

describe("R1-D Section C · 参考图库、灯箱视频与裁切弹窗回归", () => {
  it("U3-09: 自由创作轮询完成与失败时真实落盘提示（不被 useEffect cleanup 自取消）", async () => {
    vi.useFakeTimers();
    let listCalls = 0;
    let taskOutcome: "running" | "succeeded" | "failed" = "running";
    registerUiGenerationExtension({
      id: "mock-ext",
      displayName: "MockExt",
      renderAction: ({ onDispatched }) => (
        <button
          type="button"
          data-testid="trigger-freeform-task"
          onClick={() => onDispatched?.({ accepted: true, taskId: "task-ff-1", message: "已提交" })}
        >
          触发生成
        </button>
      ),
    });

    installDesktopStub({
      apiRequest: routingApiRequest([
        {
          method: "GET",
          path: /^\/api\/project\/references/u,
          respond: () => {
            listCalls += 1;
            return okBody({
              items: [],
              counts: { all: 0, external: 0, freeform_gen: 0, unreferenced: 0, missing: 0 },
              orphans: [],
            });
          },
        },
        { method: "GET", path: "/api/step2/settings", respond: () => okBody({ supported: true, view: { groups: [] } }) },
        { method: "GET", path: "/api/prompts/step4", respond: () => okBody({ shots: [] }) },
        {
          method: "GET",
          path: "/api/tasks",
          respond: () =>
            okBody({
              tasks: [
                {
                  id: "task-ff-1",
                  state: taskOutcome === "running" ? "running" : "finished",
                  lifecycleState: taskOutcome,
                  flags: [],
                  result: taskOutcome === "failed" ? { ok: false, error: { code: "gen-err", message: "配额不足" } } : { ok: true },
                },
              ],
            }),
        },
      ]),
    });

    render(<LibraryPage />);
    await act(async () => {
      await Promise.resolve();
    });

    fireEvent.click(screen.getByTestId("trigger-freeform-task"));
    taskOutcome = "succeeded";
    const callsBeforePoll = listCalls;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(900);
    });

    expect(listCalls).toBeGreaterThan(callsBeforePoll);
    expect(screen.getByText("草稿已生成")).toBeInTheDocument();

    // 再次派发并模拟失败，应真实显示「生成失败：配额不足」
    taskOutcome = "failed";
    fireEvent.click(screen.getByTestId("trigger-freeform-task"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(900);
    });
    expect(screen.getByRole("alert")).toHaveTextContent("生成失败：配额不足");
  });

  it("U3-10: 第 2 步默认指派 kind 与 stableId 同步、handleNativeSelect 提示 similarHits 且部分失败仍刷新、视频灯箱渲染 <video>", async () => {
    const user = userEvent.setup();
    const assignPayloads: unknown[] = [];
    let importCount = 0;
    let libraryListCount = 0;

    const imageItem = {
      id: "ref-img-1",
      fileName: "scene-ref.png",
      relativePath: "assets/library/references/scene-ref.png",
      mediaKind: "image",
      mime: "image/png",
      width: 1024,
      height: 1024,
      missingOnDisk: false,
      crops: [],
      creatorView: { title: "场景参考图", originLabel: "外部", intentLabel: "", usageSummary: "" },
    };
    const videoItem = {
      id: "ref-vid-1",
      fileName: "draft-motion.mp4",
      relativePath: "assets/library/drafts/draft-motion.mp4",
      mediaKind: "video",
      mime: "video/mp4",
      width: 1280,
      height: 720,
      missingOnDisk: false,
      crops: [],
      creatorView: { title: "自由草稿视频", originLabel: "自生", intentLabel: "", usageSummary: "" },
    };

    installDesktopStub({
      selectFiles: vi.fn().mockResolvedValue(["E:/tmp/a.png", "E:/tmp/bad.png"]),
      apiRequest: routingApiRequest([
        {
          method: "GET",
          path: /^\/api\/project\/references/u,
          respond: () => {
            libraryListCount += 1;
            return okBody({
              items: [imageItem, videoItem],
              counts: { all: 2, external: 1, freeform_gen: 1, unreferenced: 2, missing: 0 },
              orphans: [],
            });
          },
        },
        {
          method: "GET",
          path: "/api/project/settings-entities",
          respond: () =>
            okBody({
              // 注意：刻意不提供 chr-001，首项为 scene-foundation，次项为 foundation，复现旧版 kind/stableId 错配
              groups: [
                {
                  label: "场景",
                  entities: [{ entityId: "scn-001", name: "老巷茶馆", category: "scene", variants: [] }],
                },
                {
                  label: "角色",
                  entities: [{ entityId: "chr-002", name: "阿岚", category: "character", variants: [] }],
                },
              ],
            }),
        },
        { method: "GET", path: "/api/prompts/step4", respond: () => okBody({ shots: [] }) },
        {
          method: "POST",
          path: "/api/project/references/assign",
          respond: (_m, _p, body) => {
            assignPayloads.push(body);
            return okBody({ ok: true });
          },
        },
        {
          method: "POST",
          path: "/api/project/references/import",
          respond: () => {
            importCount += 1;
            if (importCount === 1) {
              return okBody({
                item: imageItem,
                deduplicated: false,
                similarHits: [{ id: "ref-old", fileName: "existing-ref.png", distance: 2 }],
              });
            }
            return errorBody("invalid-image", "第二张文件格式损坏");
          },
        },
      ]),
    });

    render(<LibraryPage />);
    await screen.findByTestId("reference-card-ref-img-1");

    // 1. 直接点击「指派」→「确定」，必须发送同步后的 { kind: "scene-foundation", stableId: "scn-001" }
    await user.click(within(screen.getByTestId("reference-card-ref-img-1")).getByRole("button", { name: "指派" }));
    await user.click(screen.getByRole("button", { name: "确定" }));
    await waitFor(() => expect(assignPayloads).toHaveLength(1));
    expect(assignPayloads[0]).toMatchObject({ kind: "scene-foundation", stableId: "scn-001" });

    // 2. 点击视频参考卡缩略图，LightboxCompare 必须渲染 <video controls> 而非 <img>
    await user.click(screen.getByRole("button", { name: "查看大图 draft-motion.mp4" }));
    const lightbox = await screen.findByTestId("reference-lightbox-compare");
    expect(lightbox.querySelector("video")).not.toBeNull();
    expect(lightbox.querySelector("video")).toHaveAttribute("controls");
    expect(lightbox.querySelector("img")).toBeNull();
    await user.click(within(lightbox).getByRole("button", { name: "关闭" }));

    // 3. handleNativeSelect 第 1 张成功（带 similarHits）第 2 张失败 -> 仍刷新图库、显示 similarHits 提示并保留报错横幅
    const listsBefore = libraryListCount;
    await user.click(screen.getByRole("button", { name: "导入参考图片" }));
    await waitFor(() => expect(libraryListCount).toBeGreaterThan(listsBefore));
    expect(screen.getByRole("alert")).toHaveTextContent("第二张文件格式损坏");
    expect(screen.getByRole("status")).toHaveTextContent("existing-ref.png");
  });

  it("U3-11: CropDialog 宽高钳制结合 X/Y 偏移，且 LightboxCompare 支持单独 video 渲染", () => {
    const item = {
      id: "ref-crop-1",
      fileName: "frame.png",
      relativePath: "assets/library/references/frame.png",
      mediaKind: "image" as const,
      mime: "image/png",
      width: 1000,
      height: 800,
      missingOnDisk: false,
      crops: [],
      creatorView: { title: "帧图", originLabel: "外部", intentLabel: "", usageSummary: "" },
    };
    render(<CropDialog item={item as never} projectRoot={SUMMARY_FIXTURE.projectRoot} onClose={() => undefined} onCropped={() => undefined} />);

    const xInput = screen.getByLabelText("X") as HTMLInputElement;
    const yInput = screen.getByLabelText("Y") as HTMLInputElement;
    const wInput = screen.getByLabelText("宽度") as HTMLInputElement;
    const hInput = screen.getByLabelText("高度") as HTMLInputElement;

    fireEvent.change(xInput, { target: { value: "800" } });
    fireEvent.blur(xInput);
    expect(wInput.max).toBe("200");
    expect(wInput.value).toBe("200");

    fireEvent.change(wInput, { target: { value: "500" } });
    fireEvent.blur(wInput);
    expect(wInput.value).toBe("200");

    fireEvent.change(yInput, { target: { value: "650" } });
    fireEvent.blur(yInput);
    expect(hInput.max).toBe("150");
    expect(hInput.value).toBe("150");

    cleanup();
    render(
      <LightboxCompare
        title="视频预览"
        items={[{ label: "测试视频", src: "file:///tmp/demo.mp4", mediaKind: "video" }]}
        onClose={() => undefined}
      />,
    );
    expect(screen.getByTestId("reference-lightbox-compare").querySelector("video")).not.toBeNull();
  });
});

/* ==========================================================================
   Section D: Step 6 Rough Cut & Player (U3-12 P0, U3-13..U3-15)
   ========================================================================== */

describe("R1-D Section D · 第 6 步粗剪台与 A/B 播放器回归", () => {
  it("U3-12 (P0): 自动保存报错后不再触发 550ms 无限重试循环或锁定输入，新编辑/还原后清空错误恢复自动保存", async () => {
    vi.useFakeTimers();
    let putCalls = 0;
    let shouldFailPut = true;
    const initialView = makeSeqView({ usages: [makeUsage("usage-001", "shot-001")] });

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
        { method: "GET", path: "/api/project/config", respond: () => okBody({ roughCutEnabled: true, aspectRatio: "16:9", fps: 24 }) },
        { method: "GET", path: "/api/sequence", respond: () => okBody(initialView) },
        { method: "GET", path: "/api/project/references?filter=freeform_gen", respond: () => okBody({ items: [] }) },
        { method: "GET", path: "/api/media/recheck", respond: () => okBody({ shots: [] }) },
        { method: "POST", path: "/api/export/preflight", respond: () => okBody({ ok: true, warnings: [], blockers: [], routes: [] }) },
        {
          method: "PUT",
          path: "/api/sequence",
          respond: () => {
            putCalls += 1;
            if (shouldFailPut) {
              return errorBody("sequence-conflict", "外部已更新顺序表，请核对");
            }
            return okBody(initialView);
          },
        },
      ]),
    });

    render(<SequencePage />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId("sequence-editor")).toBeInTheDocument();

    // 触发一次编辑（点击入点或添加镜头）→ 550ms 后发起 1 次自动保存并报错
    fireEvent.click(screen.getByTestId("add-subtitle-btn"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(700);
    });
    expect(putCalls).toBe(1);
    expect(screen.getByTestId("sequence-save-error")).toBeInTheDocument();

    // 再推进 5 秒：绝对不允许再自动重试，且「加字幕」按钮与输入框保持可编辑不闪烁
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(putCalls).toBe(1);
    expect(screen.getByTestId("add-subtitle-btn")).toBeEnabled();

    // 用户继续新编辑 → 清空 saveError 并恢复自动保存
    shouldFailPut = false;
    fireEvent.click(screen.getByTestId("add-subtitle-btn"));
    expect(screen.queryByTestId("sequence-save-error")).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(700);
    });
    expect(putCalls).toBe(2);
  });

  it("U3-13: listFreeDraftVideos 请求 ?filter=freeform_gen 且严格 && 筛选 drafts 下视频", async () => {
    const requestedPaths: string[] = [];
    installDesktopStub({
      apiRequest: vi.fn(async (_method: string, reqPath: string) => {
        requestedPaths.push(reqPath);
        return okBody({
          items: [
            { id: "d-vid", mediaKind: "video", relativePath: "assets/library/drafts/a.mp4", fileName: "a.mp4" },
            { id: "d-img", mediaKind: "image", relativePath: "assets/library/drafts/b.png", fileName: "b.png" },
            { id: "o-vid", mediaKind: "video", relativePath: "outputs/video/shot-001/c.mp4", fileName: "c.mp4" },
          ],
        });
      }),
    });

    const list = await deliveryClient.listFreeDraftVideos();
    expect(requestedPaths).toEqual(["/api/project/references?filter=freeform_gen"]);
    expect(list.map((i) => i.id)).toEqual(["d-vid"]);
  });

  it("U3-14: AbVideoPlayer 覆盖灯箱续播、单段 rVFC 循环不死锁、末尾重播归零与 loadedmetadata 应用入点", () => {
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);

    const rvfcQueue = new Map<HTMLVideoElement, Array<(now: number, meta: { mediaTime: number }) => void>>();
    let nextHandle = 1;
    Object.defineProperty(HTMLVideoElement.prototype, "requestVideoFrameCallback", {
      configurable: true,
      writable: true,
      value: function (this: HTMLVideoElement, cb: (now: number, meta: { mediaTime: number }) => void) {
        const list = rvfcQueue.get(this) ?? [];
        list.push(cb);
        rvfcQueue.set(this, list);
        return nextHandle++;
      },
    });
    Object.defineProperty(HTMLVideoElement.prototype, "cancelVideoFrameCallback", {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });

    try {
      const trimmedSeg = makeUsage("u1", "shot-001", {
        trimStartSeconds: 1.5,
        trimEndSeconds: 3.5,
        selection: {
          ...makeUsage("u1", "shot-001").selection,
          durationSeconds: 6,
          effectiveSeconds: 2,
        },
      });

      render(
        <AbVideoPlayer
          aspectRatio="16:9"
          fps={24}
          projectRoot={SUMMARY_FIXTURE.projectRoot}
          segments={[trimmedSeg as never]}
          subtitles={[]}
        />,
      );

      // (4) loadedmetadata 到达时应用 trimStartSeconds = 1.5
      const videoA = screen.getByTestId("ab-video-a") as HTMLVideoElement;
      videoA.currentTime = 0;
      fireEvent.loadedMetadata(videoA);
      expect(videoA.currentTime).toBeCloseTo(1.5, 3);

      // (2) 单片段 loopEnabled=true 时，播到末尾应 seek 回 trimStartSeconds=1.5、调 play() 并重新注册 rVFC
      fireEvent.click(screen.getByTestId("player-loop-toggle"));
      fireEvent.click(screen.getByTestId("player-play-toggle"));
      const initialCbs = rvfcQueue.get(videoA) ?? [];
      expect(initialCbs.length).toBeGreaterThan(0);
      const playsBeforeLoop = playSpy.mock.calls.length;
      const firstCb = initialCbs.shift()!;
      act(() => {
        firstCb(100, { mediaTime: 3.5 });
      });
      expect(videoA.currentTime).toBeCloseTo(1.5, 3);
      expect(playSpy.mock.calls.length).toBeGreaterThan(playsBeforeLoop);
      expect((rvfcQueue.get(videoA) ?? []).length).toBeGreaterThan(0);

      // (1) 播放中切换灯箱，新挂载的 <video> 必须重新调用 play() 并保持当前位置不冻结
      const playsBeforeLightbox = playSpy.mock.calls.length;
      fireEvent.click(screen.getByTestId("player-lightbox-toggle"));
      const lightboxVideoA = screen.getByTestId("ab-video-a") as HTMLVideoElement;
      expect(playSpy.mock.calls.length).toBeGreaterThan(playsBeforeLightbox);
      expect((rvfcQueue.get(lightboxVideoA) ?? []).length).toBeGreaterThan(0);
      // 关回普通视图
      fireEvent.click(screen.getByTestId("player-lightbox-toggle"));

      // (3) 单遍播到末尾停止后，再点播放 / 按 Space 应归零重播
      fireEvent.click(screen.getByTestId("player-loop-toggle")); // 关循环
      const currentVideoA = screen.getByTestId("ab-video-a") as HTMLVideoElement;
      const endCb = (rvfcQueue.get(currentVideoA) ?? []).pop()!;
      act(() => {
        endCb(200, { mediaTime: 3.5 });
      });
      expect(screen.getByTestId("player-timecode")).toHaveTextContent("00:02:00 / 00:02:00");
      expect(screen.getByTestId("player-play-toggle")).toHaveAttribute("aria-pressed", "false");
      expect(screen.getByTestId("player-play-toggle")).toHaveAttribute("aria-label", "播放");

      fireEvent.click(screen.getByTestId("player-play-toggle"));
      expect(screen.getByTestId("player-play-toggle")).toHaveAttribute("aria-pressed", "true");
      expect(screen.getByTestId("player-play-toggle")).toHaveAttribute("aria-label", "暂停");
      expect(screen.getByTestId("player-timecode")).toHaveTextContent("00:00:00 / 00:02:00");
    } finally {
      delete (HTMLVideoElement.prototype as { requestVideoFrameCallback?: unknown }).requestVideoFrameCallback;
      delete (HTMLVideoElement.prototype as { cancelVideoFrameCallback?: unknown }).cancelVideoFrameCallback;
    }
  });

  it("U3-15: 连续拆分片段生成唯一字幕 ID、同毫秒 addSubtitle 不碰撞，且字幕上限读取实时裁剪时长", async () => {
    vi.useFakeTimers();
    const putPayloads: Array<{ subtitles: Array<{ id: string }> }> = [];
    const initialView = makeSeqView({
      usages: [makeUsage("usage-001", "shot-001", { trimStartSeconds: 0, trimEndSeconds: 8, availableDurationSnapshot: 8, selection: { ...makeUsage().selection, durationSeconds: 8, effectiveSeconds: 8 } })],
      subtitles: [
        {
          id: "sub-1",
          primaryText: "长对白跨越两次拆分",
          secondaryText: "",
          speaker: "",
          anchorUsageId: "usage-001",
          offsetStart: 0,
          offsetEnd: 8,
          resolvedAbsStart: 0,
          resolvedAbsEnd: 8,
          absStart: null,
          absEnd: null,
          staleScript: false,
        },
      ],
    });

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
        { method: "GET", path: "/api/project/config", respond: () => okBody({ roughCutEnabled: true, aspectRatio: "16:9", fps: 24 }) },
        { method: "GET", path: "/api/sequence", respond: () => okBody(initialView) },
        { method: "GET", path: "/api/project/references?filter=freeform_gen", respond: () => okBody({ items: [] }) },
        { method: "GET", path: "/api/media/recheck", respond: () => okBody({ shots: [] }) },
        { method: "POST", path: "/api/export/preflight", respond: () => okBody({ ok: true, warnings: [], blockers: [], routes: [] }) },
        {
          method: "PUT",
          path: "/api/sequence",
          respond: (_m, _p, body) => {
            putPayloads.push(body as { subtitles: Array<{ id: string }> });
            return okBody(initialView);
          },
        },
      ]),
    });

    render(<SequencePage />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // 连续拆分 usage-001 两次：第一次生成 sub-1-r，第二次再拆左侧 usage-001 必须生成唯一 sub-1-r-2
    fireEvent.click(screen.getAllByTestId("segment-split")[0]!);
    fireEvent.click(screen.getAllByTestId("segment-split")[0]!);

    // 同毫秒连续点击「加字幕」两次，ID 也必须唯一
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1734500000000);
    fireEvent.click(screen.getByTestId("add-subtitle-btn"));
    fireEvent.click(screen.getByTestId("add-subtitle-btn"));
    nowSpy.mockRestore();

    // 左侧 usage-001 被拆两半后实时时长为 2s（旧 viewByUsageId 仍是 8s），点击首条字幕块并在右侧检查器校验出点输入 5 后按实时 2s 钳制而非旧 8s
    const subRows = screen.getByTestId("active-subtitles-list").querySelectorAll("li");
    fireEvent.click(subRows[0]!);
    const firstSubEndInput = screen.getByTestId("subtitle-end-input") as HTMLInputElement;
    fireEvent.focus(firstSubEndInput);
    fireEvent.change(firstSubEndInput, { target: { value: "5" } });
    fireEvent.blur(firstSubEndInput);
    expect(firstSubEndInput.value).toBe("2");

    // 触发自动保存并校验所有字幕 ID 全部唯一无碰撞
    await act(async () => {
      await vi.advanceTimersByTimeAsync(700);
    });
    expect(putPayloads).toHaveLength(1);
    const ids = putPayloads[0]!.subtitles.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("sub-1");
    expect(ids).toContain("sub-1-r");
    expect(ids).toContain("sub-1-r-2");
  });
});

/* ==========================================================================
   Section E: Step 7 Publish Workspace & CSS (U3-16..U3-19)
   ========================================================================== */

describe("R1-D Section E · 第 7 步发布物料与裁切样式回归", () => {
  it("U3-16 & U3-17 & U3-19: 上传新主封面清空旧 exportedRelPath、切不同宽高比底图自动重算裁切框、只读禁用比例写改、pointercancel 释放拖拽锁", async () => {
    const user = userEvent.setup();
    const initialBundle = createEmptyPublishBundle();
    initialBundle.cover.masterCoverRelPath = "07_发布物料/old-master.png";
    initialBundle.cover.masterWidth = 1920;
    initialBundle.cover.masterHeight = 1080;
    initialBundle.cover.activeRatio = "3:4";
    initialBundle.cover.crops["3:4"] = {
      x: 0.319,
      y: 0.07,
      width: 0.363,
      height: 0.86,
      exportedRelPath: "07_发布物料/old-exported-3x4.png",
      updatedAt: "2026-12-17T00:00:00.000Z",
    };

    const putBundles: Array<ReturnType<typeof createEmptyPublishBundle>> = [];
    installDesktopStub({
      selectFiles: vi.fn().mockResolvedValue(["E:/tmp/new-cover.png"]),
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
        { method: "GET", path: "/api/publish", respond: () => okBody(makePublishPayload(initialBundle)) },
        {
          method: "PUT",
          path: "/api/publish",
          respond: (_m, _p, body) => {
            const b = body as ReturnType<typeof createEmptyPublishBundle>;
            putBundles.push(b);
            return okBody(makePublishPayload(b));
          },
        },
        {
          method: "POST",
          path: "/api/publish/cover/upload",
          respond: () =>
            okBody({
              masterCoverRelPath: "07_发布物料/new-master-2026.png",
              width: 1080,
              height: 1920,
            }),
        },
        {
          method: "GET",
          path: "/api/publish/cover/sources",
          respond: () =>
            okBody({
              sources: [
                { relPath: "outputs/wide.png", label: "wide.png", group: "镜头", format: "png", width: 1920, height: 1080 },
                { relPath: "outputs/tall.png", label: "tall.png", group: "设定", format: "png", width: 900, height: 1600 },
              ],
            }),
        },
      ]),
    });

    render(<PublishWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    await screen.findByTestId("publish-workspace");

    // 初始展示旧导出裁切图
    expect(screen.getByAltText("当前主封面").getAttribute("src")).toContain("old-exported-3x4.png");
    expect(screen.getByAltText("封面预览底图").getAttribute("src")).toContain("old-exported-3x4.png");

    // U3-16: 上传新主封面后，立即清空所有比例陈旧 exportedRelPath，缩略图与手机预览立即显示新主封面
    await user.click(screen.getByTestId("publish-upload-cover"));
    await waitFor(() => expect(screen.getByAltText("当前主封面").getAttribute("src")).toContain("new-master-2026.png"));
    expect(screen.getByAltText("封面预览底图").getAttribute("src")).toContain("new-master-2026.png");

    // U3-17: 打开裁切弹窗，从竖图切到 16:9 横图 wide.png，归一化裁切框按 3:4 自动重新适配不扭曲
    await user.click(screen.getByTestId("publish-open-crop-modal"));
    await screen.findByTestId("crop-source-wide.png");
    await user.click(screen.getByTestId("crop-source-wide.png"));
    await waitFor(() => {
      const w = Number((screen.getByTestId("crop-width-input") as HTMLInputElement).value);
      const h = Number((screen.getByTestId("crop-height-input") as HTMLInputElement).value);
      const actualAspect = (w * (1920 / 1080)) / h;
      expect(Math.abs(actualAspect - 3 / 4)).toBeLessThanOrEqual(0.02);
    });

    // 再切回 9:16 竖图 tall.png，裁切框再次自动重算适配 3:4
    await user.click(screen.getByTestId("crop-source-tall.png"));
    await waitFor(() => {
      const w = Number((screen.getByTestId("crop-width-input") as HTMLInputElement).value);
      const h = Number((screen.getByTestId("crop-height-input") as HTMLInputElement).value);
      const actualAspect = (w * (900 / 1600)) / h;
      expect(Math.abs(actualAspect - 3 / 4)).toBeLessThanOrEqual(0.02);
    });

    // U3-19: 拖拽中遇到 pointercancel / blur 后自动释放 isDraggingCrop，防抖保存恢复运行
    const dragBox = screen.getByTestId("crop-drag-box");
    const putsBeforeDrag = putBundles.length;
    fireEvent.pointerDown(dragBox, { clientX: 100, clientY: 100 });
    fireEvent.pointerMove(window, { clientX: 120, clientY: 110 });
    fireEvent.pointerCancel(window);
    await waitFor(() => expect(putBundles.length).toBeGreaterThan(putsBeforeDrag), { timeout: 2500 });

    // U3-19: 只读模式下禁用比例切换按钮，不触发脏态
    act(() => {
      window.dispatchEvent(new CustomEvent("avw-settings-updated", { detail: { writeMode: { value: "readonly" } } }));
    });
    await waitFor(() => expect(screen.getByTestId("crop-ratio-16:9")).toBeDisabled());
    expect(screen.getByTestId("crop-ratio-4:3")).toBeDisabled();
  });

  it("U3-18: views-delivery.css 中 @media (max-width: 760px) 窄屏裁切规则位于桌面规则之后不被覆盖", () => {
    const cssPath = path.resolve(process.cwd(), "src/ui/design/v5/views-delivery.css");
    const css = readFileSync(cssPath, "utf8");
    const desktopStageIdx = css.indexOf(".pub-crop-stage {");
    const mediaIdx = css.indexOf("@media (max-width: 760px)");
    expect(desktopStageIdx).toBeGreaterThan(-1);
    expect(mediaIdx).toBeGreaterThan(desktopStageIdx);
  });
});
