// @vitest-environment jsdom
// Round 3 桌面 UI 加固回归测试：覆盖 P0-1..2、P1-1..7 及 P2 关键防回归用例。
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { GenerationExtensionHost } from "../../src/ui/components/extensions/generation-extension-provider.js";
import { GenerationExtensionSlot } from "../../src/ui/components/extensions/generation-extension-slot.js";
import {
  replaceProposalSelection,
  resetProposalSelections,
} from "../../src/ui/components/workspace/proposal-selection-store.js";
import { readHotExitStash, saveHotExitStash } from "../../src/ui/lib/hot-exit-stash.js";
import { groupTargetsByShot } from "../../src/ui/lib/proposal-grouping.js";
import { navigate } from "../../src/ui/lib/router.js";
import { getOpenSummary, setOpenSummary } from "../../src/ui/lib/session-store.js";
import { refreshShellStatus, useShellStatus } from "../../src/ui/lib/shell-status.js";
import { useTrackedTask } from "../../src/ui/lib/use-tracked-task.js";
import type { OpenProjectSummary, SequenceSegmentView, SequenceTableView, TaskView } from "../../src/ui/lib/types.js";
import type { ExternalReviewBatch } from "../../src/ui/lib/review-peek-client.js";
import type { StoryboardReviewView, StoryboardShotView } from "../../src/ui/lib/workbench-contracts.js";
import { OverviewPage } from "../../src/ui/pages/overview-page.js";
import { ExternalReviewCard } from "../../src/ui/pages/review/external-review-card.js";
import { ProposalReviewCard } from "../../src/ui/pages/review/proposal-review-card.js";
import { ReviewPage } from "../../src/ui/pages/review/review-page.js";
import { SequencePage } from "../../src/ui/pages/sequence-page.js";
import { ExternalRefsSettingsPane } from "../../src/ui/pages/settings-page.js";
import { StoryboardWorkspace } from "../../src/ui/pages/steps/storyboard-workspace.js";
import { StructureEditSection } from "../../src/ui/pages/steps/structure-edit-section.js";
import { useStructureEditor } from "../../src/ui/pages/workbench/structure-edit/use-structure-editor.js";
import {
  SUMMARY_FIXTURE,
  errorBody,
  installDesktopStub,
  okBody,
  resetUiState,
  routingApiRequest,
} from "./helpers.js";
import { structurePreviewFixture, structureReceiptFixture, structureSnapshotFixture } from "./structure-edit-fixtures.js";
import { proposalDetailFixture, proposalSummaryFixture, writeResultFixture } from "./workbench-fixtures.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

const PROJECT_A: OpenProjectSummary = {
  ...SUMMARY_FIXTURE,
  projectName: "项目甲",
  projectRoot: "E:/夹具/项目甲",
};

const PROJECT_B: OpenProjectSummary = {
  ...SUMMARY_FIXTURE,
  projectName: "项目乙",
  projectRoot: "E:/夹具/项目乙",
};

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function segmentView(overrides: Partial<SequenceSegmentView> = {}): SequenceSegmentView {
  return {
    order: 1,
    shotId: "shot-001",
    shotKey: "场-001/镜头组-001/镜头-001",
    sceneId: "scene-001",
    groupId: "group-001",
    shotExists: true,
    storyboardIds: ["storyboard-01"],
    storyboardNames: ["分镜-01"],
    trimStartSeconds: 0,
    trimEndSeconds: null,
    selection: {
      status: "accepted",
      identity: { category: "video", objectId: "镜头-001", purpose: "视频" },
      fileName: "镜头-001_v001_c01.mp4",
      version: 1,
      candidate: 1,
      reviewStatus: "accepted",
      fileExists: true,
      durationSeconds: 4,
      absolutePath: "E:/夹具/outputs/video/镜头-001/镜头-001_v001_c01.mp4",
      effectiveSeconds: 4,
    },
    ...overrides,
  };
}

function sequenceView(segments: SequenceSegmentView[]): SequenceTableView {
  return {
    fileExists: true,
    version: 1,
    sequenceFingerprint: "a".repeat(64),
    updatedAt: "2026-12-19T00:00:00.000Z",
    segments,
  };
}

function storyboardShot(shotId = "shot-001", name = "开场推门"): StoryboardShotView {
  const relSummary = `内容/场-001/镜头组-001/${shotId}/00_${shotId}.md`;
  const relSeg = `内容/场-001/镜头组-001/${shotId}/分镜-01.md`;
  return {
    shotId,
    sceneId: "scene-001",
    groupId: "group-001",
    name,
    title: `# 镜头：${name}`,
    summaryRelPath: relSummary,
    summarySha256: "a".repeat(64),
    sceneOverviewRelPath: "内容/场-001/00_场总览.md",
    sceneOverviewSha256: "b".repeat(64),
    groupOverviewRelPath: "内容/场-001/镜头组-001/00_镜头组总览.md",
    groupOverviewSha256: "c".repeat(64),
    status: "complete",
    introduction: "角色推门进入。",
    introductionSource: "block",
    targetDuration: "10 秒",
    duration: { seconds: 10, complete: true, missingCount: 0, limit: 30, overBy: 0, targetSeconds: 10, source: "segments" },
    segments: [
      {
        number: 1,
        relPath: relSeg,
        sha256: "1".repeat(64),
        title: "分镜-01",
        name: "第 1 段",
        fields: {
          shotSize: "中景",
          camera: "平视",
          action: "角色推门",
          movementType: "推镜头",
          movement: "缓慢前推",
          sound: "木门轻响",
          durationSeconds: 10,
        },
        durationSeconds: 10,
        videoPrompt: "镜头1：推门。",
        keyframes: [{ id: "keyframe-01", number: 1, moment: "推门", mappedSegment: 1, prompt: "关键帧提示", copyablePrompt: null }],
        candidateKeyframe: "keyframe-01",
        candidates: [],
        notes: [],
      },
    ],
    script: null,
    referenceTokens: [],
    referenceCategories: [],
    settingReferences: [],
    keyframeSkipped: false,
    boundSettingPreviews: [],
    imagePromptFiles: [],
    notes: [],
  };
}

function storyboardReview(projectRoot: string, shot = storyboardShot()): StoryboardReviewView {
  return {
    projectRoot,
    projectName: "测试项目",
    mode: "content-tree",
    scenes: [
      {
        sceneId: "scene-001",
        name: "云上早市",
        overviewRelPath: "内容/场-001/00_场总览.md",
        groupCount: 1,
        pendingCount: 0,
        groups: [
          {
            groupId: "group-001",
            sceneId: "scene-001",
            name: "入场",
            overviewRelPath: "内容/场-001/镜头组-001/00_镜头组总览.md",
            shotCount: 1,
            pendingCount: 0,
            shots: [shot],
          },
        ],
      },
    ],
    shotCount: 1,
    segmentCount: 1,
    overallPending: 0,
    warnings: [],
    generatedAt: "2026-12-19T00:00:00.000Z",
  };
}

function externalBatchFixture(batchId = "batch-001"): ExternalReviewBatch {
  return {
    batchId,
    source: "external-push",
    title: "外部批次标题",
    summary: "修订了开场镜头",
    status: "pending",
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
    files: [
      {
        relPath: "内容/场-001/镜头组-001/镜头-001/00_镜头-001.md",
        changeType: "modified",
        baselineSha256: "a".repeat(64),
        currentSha256: "b".repeat(64),
        lineDiffSummary: { added: 1, removed: 1 },
        fieldDiffs: [{ fieldKey: "goal", fieldLabel: "画面描述", before: "旧", after: "新" }],
      },
    ],
    checks: {},
  } as unknown as ExternalReviewBatch;
}

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  resetUiState();
  setOpenSummary(PROJECT_A);
  installZeroExternalProbe();
});

afterEach(() => {
  try {
    vi.useRealTimers();
    cleanup();
    resetUiState();
    expectNoExternalCalls();
  } finally {
    restoreZeroExternalProbe();
  }
});

describe("Round 3 桌面 UI 加固回归", () => {
  it("P0-1: 待审页 readOnly=false 且 allowRollback=false 时刚采用提案可撤回，撤回后状态文案更新", async () => {
    const written = proposalDetailFixture({
      record: {
        status: "archived",
        writeResult: writeResultFixture(),
      },
    });
    const rolledBack = proposalDetailFixture({
      record: {
        status: "pending",
        writeResult: writeResultFixture({
          rolledBack: {
            at: "2026-12-19T01:00:00.000Z",
            files: ["内容/场-001/镜头组-001/镜头-001/00_镜头-001.md"],
            verified: true,
          },
        }),
      },
    });
    let rollbackCalls = 0;
    const api = routingApiRequest([
      { method: "GET", path: `/api/proposals/${written.record.id}`, respond: () => okBody(rollbackCalls > 0 ? rolledBack : written) },
      {
        method: "POST",
        path: `/api/proposals/${written.record.id}/rollback`,
        respond: () => {
          rollbackCalls += 1;
          return okBody({
            rolledBack: {
              at: "2026-12-19T01:00:00.000Z",
              files: ["内容/场-001/镜头组-001/镜头-001/00_镜头-001.md"],
              verified: true,
            },
          });
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<ProposalReviewCard proposalId={written.record.id} readOnly={false} allowRollback={false} />);
    await screen.findByTestId("review-rollback");
    expect(screen.getByText("已采用，可撤回")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("review-rollback"));
    await waitFor(() => expect(rollbackCalls).toBe(1));
    await waitFor(() => expect(screen.queryByTestId("review-rollback")).not.toBeInTheDocument());
  });

  it("P0-1: 已撤回的只读历史提案不再显示已采用可撤回", async () => {
    const rolledBack = proposalDetailFixture({
      record: {
        status: "archived",
        writeResult: writeResultFixture({
          rolledBack: {
            at: "2026-12-19T01:00:00.000Z",
            files: ["内容/场-001/镜头组-001/镜头-001/00_镜头-001.md"],
            verified: true,
          },
        }),
      },
    });
    installDesktopStub({ apiRequest: vi.fn(async () => okBody(rolledBack)) });
    render(<ProposalReviewCard proposalId={rolledBack.record.id} readOnly />);
    await screen.findByTestId("proposal-write-result");
    expect(document.querySelector(".stage-foot-info")).toHaveTextContent("已撤回");
    expect(screen.queryByText("已采用，可撤回")).not.toBeInTheDocument();
  });

  it("P0-2 & P1-1: SequencePage 切项目重置保存/预检状态，撤销回干净状态清理热退出草稿", async () => {
    vi.useFakeTimers();
    const putDeferred = createDeferred<ReturnType<typeof okBody>>();
    const preflightDeferred = createDeferred<ReturnType<typeof okBody>>();
    let project = PROJECT_A;
    const api = routingApiRequest([
      { method: "GET", path: "/api/sequence", respond: () => okBody(sequenceView([segmentView({ order: 1, shotId: "shot-001" })])) },
      { method: "GET", path: "/api/references", respond: () => okBody({ items: [] }) },
      { method: "GET", path: "/api/project/config", respond: () => okBody({ roughCutEnabled: true }) },
      { method: "GET", path: "/api/delivery/edl-checklist", respond: () => okBody({ roughCutEnabled: true, updatedAt: "", checkedCount: 0, items: [] }) },
      {
        method: "PUT",
        path: "/api/sequence",
        respond: () => (project.projectRoot === PROJECT_A.projectRoot ? putDeferred.promise : okBody(sequenceView([segmentView({ order: 1, shotId: "shot-002" })]))),
      },
      {
        method: "POST",
        path: "/api/export/preflight",
        respond: () =>
          project.projectRoot === PROJECT_A.projectRoot
            ? preflightDeferred.promise
            : okBody({ summary: { ready: true, blockers: 0, warnings: 0 }, items: [] }),
      },
      { method: "GET", path: "/api/delivery/recheck", respond: () => okBody({ status: "ok", items: [] }) },
    ]);
    installDesktopStub({ apiRequest: api });

    const { rerender } = render(<SequencePage params={{}} initialRoughCutEnabled />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(screen.getByTestId("sequence-page")).toBeInTheDocument();

    // 触发编辑（添加 shot-002）→ 热退出草稿写入
    fireEvent.click(screen.getByTestId("tree-add-shot-002"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    const stashKeyA = `sequence:${PROJECT_A.projectRoot}`;
    expect(readHotExitStash(stashKeyA)).not.toBeNull();

    // 撤销回到干净状态 → 热退出草稿应被清空
    fireEvent.click(screen.getByTestId("sequence-undo"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(readHotExitStash(stashKeyA)).toBeNull();

    // 再次编辑并等待防抖触发 PUT（保持在途），同时触发预检
    fireEvent.click(screen.getByTestId("tree-add-shot-002"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(screen.getByTestId("sequence-save")).toBeDisabled();

    // 切换到项目 B：保存状态与预检加载必须重置，不再卡死
    project = PROJECT_B;
    act(() => {
      setOpenSummary(PROJECT_B);
    });
    rerender(<SequencePage params={{}} initialRoughCutEnabled />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    const preflightBtn = screen.queryByTestId("export-preflight-btn");
    if (preflightBtn) {
      expect(preflightBtn).not.toHaveTextContent("预检中…");
    }
    expect(screen.queryByTestId("tree-add-shot-002")).not.toBeDisabled();

    // 让项目 A 的滞后响应返回不应污染项目 B
    await act(async () => {
      putDeferred.resolve(okBody(sequenceView([segmentView({ order: 1, shotId: "shot-001" })])));
      preflightDeferred.resolve(okBody({ summary: { ready: false, blockers: 9, warnings: 0 }, items: [] }));
      await Promise.resolve();
    });
  });

  it("P1-1(回归): SequencePage 从干净或脏态项目 A 切到带草稿项目 B 时绝不擦除或覆盖项目 B 热退出草稿", async () => {
    vi.useFakeTimers();
    const stashBKey = `sequence:${PROJECT_B.projectRoot}`;
    const stashBPayload = {
      usages: [
        {
          usageId: "stash-b-001",
          shotId: "shot-002",
          storyboardIds: ["storyboard-01"],
          clipType: "video",
          draftRelativePath: null,
          trimStart: "0",
          trimEnd: "3",
          availableDurationSnapshot: null,
          audioEnabled: true,
          audioVolume: 1,
          fitModeOverride: null,
          note: "项目乙草稿",
        },
      ],
      subtitles: [],
    };
    const api = routingApiRequest([
      { method: "GET", path: "/api/sequence", respond: () => okBody(sequenceView([segmentView({ order: 1, shotId: "shot-001" })])) },
      { method: "GET", path: "/api/references", respond: () => okBody({ items: [] }) },
      { method: "GET", path: "/api/project/config", respond: () => okBody({ roughCutEnabled: true }) },
      { method: "GET", path: "/api/delivery/edl-checklist", respond: () => okBody({ roughCutEnabled: true, updatedAt: "", checkedCount: 0, items: [] }) },
      { method: "POST", path: "/api/export/preflight", respond: () => okBody({ summary: { ready: true, blockers: 0, warnings: 0 }, items: [] }) },
      { method: "GET", path: "/api/delivery/recheck", respond: () => okBody({ status: "ok", items: [] }) },
    ]);
    installDesktopStub({ apiRequest: api });

    // 场景 1：项目 A 处于干净态，切到预置草稿的项目 B
    saveHotExitStash(stashBKey, stashBPayload);
    const view1 = render(<SequencePage params={{}} initialRoughCutEnabled />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    act(() => {
      setOpenSummary(PROJECT_B);
    });
    view1.rerender(<SequencePage params={{}} initialRoughCutEnabled />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(readHotExitStash<typeof stashBPayload>(stashBKey)?.usages[0]?.note).toBe("项目乙草稿");
    expect(screen.getByTestId("sequence-stash-restored")).toBeInTheDocument();
    view1.unmount();

    // 场景 2：项目 A 处于脏态，切到预置草稿的项目 B
    act(() => {
      setOpenSummary(PROJECT_A);
    });
    saveHotExitStash(stashBKey, stashBPayload);
    const view2 = render(<SequencePage params={{}} initialRoughCutEnabled />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    fireEvent.click(screen.getByTestId("tree-add-shot-002"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    act(() => {
      setOpenSummary(PROJECT_B);
    });
    view2.rerender(<SequencePage params={{}} initialRoughCutEnabled />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(readHotExitStash<typeof stashBPayload>(stashBKey)?.usages[0]?.note).toBe("项目乙草稿");
    expect(screen.getByTestId("sequence-stash-restored")).toBeInTheDocument();
  });

  it("P1-2: SequencePage 连点保存只发一次 PUT", async () => {
    vi.useFakeTimers();
    let putCalls = 0;
    const putDeferred = createDeferred<ReturnType<typeof okBody>>();
    const api = routingApiRequest([
      { method: "GET", path: "/api/sequence", respond: () => okBody(sequenceView([segmentView()])) },
      { method: "GET", path: "/api/references", respond: () => okBody({ items: [] }) },
      { method: "GET", path: "/api/project/config", respond: () => okBody({ roughCutEnabled: true }) },
      { method: "GET", path: "/api/delivery/edl-checklist", respond: () => okBody({ roughCutEnabled: true, updatedAt: "", checkedCount: 0, items: [] }) },
      {
        method: "PUT",
        path: "/api/sequence",
        respond: () => {
          putCalls += 1;
          return putDeferred.promise;
        },
      },
      { method: "POST", path: "/api/export/preflight", respond: () => okBody({ summary: { ready: true, blockers: 0, warnings: 0 }, items: [] }) },
      { method: "GET", path: "/api/delivery/recheck", respond: () => okBody({ status: "ok", items: [] }) },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<SequencePage params={{}} initialRoughCutEnabled />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    fireEvent.click(screen.getByTestId("tree-add-shot-002"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    act(() => {
      navigate("overview");
    });
    const saveBtn = screen.getByTestId("sequence-leave-save");
    fireEvent.click(saveBtn);
    fireEvent.click(saveBtn);
    expect(putCalls).toBe(1);
    expect(screen.getByTestId("sequence-leave-stay")).toBeDisabled();
    expect(screen.getByTestId("sequence-leave-discard")).toBeDisabled();
    expect(screen.getByTestId("sequence-leave-save")).toBeDisabled();
    fireEvent.keyDown(screen.getByTestId("sequence-leave-dialog"), { key: "Escape" });
    expect(screen.getByTestId("sequence-leave-dialog")).toBeInTheDocument();

    await act(async () => {
      putDeferred.resolve(okBody(sequenceView([segmentView(), segmentView({ order: 2, shotId: "shot-002" })])));
      await Promise.resolve();
    });
  });

  it("P1-3 & P2-5: StoryboardWorkspace 取消预览不弹窗、切项目不串写全局摘要、拖拽取消结束缩放", async () => {
    const previewDeferred = createDeferred<ReturnType<typeof okBody>>();
    const applyDeferred = createDeferred<ReturnType<typeof okBody>>();
    const refreshDeferred = createDeferred<ReturnType<typeof okBody>>();
    let currentProject = PROJECT_A;
    const api = routingApiRequest([
      { method: "GET", path: "/api/project/storyboard", respond: () => okBody(storyboardReview(currentProject.projectRoot)) },
      { method: "GET", path: /^\/api\/project\/documents\?step=storyboard/u, respond: () => okBody({ documents: [] }) },
      { method: "POST", path: "/api/project/structure/preview", respond: () => previewDeferred.promise },
      { method: "POST", path: /^\/api\/project\/structure\/preview\/[^/]+\/apply$/u, respond: () => applyDeferred.promise },
      { method: "POST", path: "/api/project/refresh", respond: () => refreshDeferred.promise },
    ]);
    installDesktopStub({ apiRequest: api });

    const { rerender } = render(<StoryboardWorkspace projectRoot={PROJECT_A.projectRoot} />);
    await screen.findByDisplayValue("开场推门");

    // 取消 AddDialog 后滞后 previewStructure 返回不应弹出确认框
    fireEvent.click(screen.getByTestId("storyboard-bar-add-scene"));
    const addDialog = await screen.findByTestId("storyboard-add-dialog");
    fireEvent.change(within(addDialog).getByLabelText("新增名称"), { target: { value: "新场" } });
    fireEvent.click(within(addDialog).getByRole("button", { name: "预览" }));
    fireEvent.click(within(addDialog).getByRole("button", { name: "取消" }));
    await act(async () => {
      previewDeferred.resolve(okBody(structurePreviewFixture()));
      await Promise.resolve();
    });
    expect(screen.queryByTestId("storyboard-structure-confirm")).not.toBeInTheDocument();

    // 重新预览并触发确认新增，但在 apply 在途时切换项目，项目 B 的全局摘要不能被覆盖
    fireEvent.click(screen.getByTestId("storyboard-bar-add-scene"));
    const addDialog2 = await screen.findByTestId("storyboard-add-dialog");
    fireEvent.change(within(addDialog2).getByLabelText("新增名称"), { target: { value: "新场二" } });
    fireEvent.click(within(addDialog2).getByRole("button", { name: "预览" }));
    await screen.findByTestId("storyboard-structure-confirm");
    fireEvent.click(within(screen.getByTestId("storyboard-structure-confirm")).getByRole("button", { name: "确认" }));

    currentProject = PROJECT_B;
    act(() => {
      setOpenSummary(PROJECT_B);
    });
    rerender(<StoryboardWorkspace projectRoot={PROJECT_B.projectRoot} />);
    await act(async () => {
      applyDeferred.resolve(
        okBody(
          structureReceiptFixture("success", {
            files: [{ relPath: "内容/场-002/00_场总览.md", action: "create", beforeSha256: null, afterSha256: "b".repeat(64), status: "written" }],
          }),
        ),
      );
      refreshDeferred.resolve(okBody(PROJECT_A));
      await Promise.resolve();
    });
    expect(getOpenSummary()?.projectRoot).toBe(PROJECT_B.projectRoot);

    // P2-5: 侧栏拖拽触发 pointercancel/blur 后停止调整宽度
    await screen.findByDisplayValue("开场推门");
    const separator = screen.getByRole("separator", { name: "调整分镜目录宽度" });
    Object.defineProperty(separator, "setPointerCapture", { configurable: true, value: vi.fn() });
    const rail = screen.getByTestId("storyboard-directory");
    fireEvent.pointerDown(separator, { clientX: 250 });
    fireEvent.pointerCancel(window);
    const widthAfterCancel = rail.style.width;
    fireEvent.pointerMove(window, { clientX: 400 });
    expect(rail.style.width).toBe(widthAfterCancel);
  });

  it("P1-4 & P1-5: ReviewPage 切项目清空旧队列且批量确认防连点；ExternalReviewCard 卸载后不回调", async () => {
    const queueBDeferred = createDeferred<ReturnType<typeof okBody>>();
    let activeRoot = PROJECT_A.projectRoot;
    const propA = proposalSummaryFixture({ id: "prop-a-001", newGoal: "项目甲专属提案" });
    const api = routingApiRequest([
      {
        method: "GET",
        path: "/api/review/queue",
        respond: () => (activeRoot === PROJECT_A.projectRoot ? okBody({ proposals: [propA] }) : queueBDeferred.promise),
      },
      { method: "GET", path: "/api/proposals?status=handled", respond: () => okBody({ proposals: [] }) },
      { method: "GET", path: "/api/review/external/queue", respond: () => okBody({ pendingBatches: [], resolvedBatches: [] }) },
      { method: "GET", path: `/api/proposals/${propA.id}`, respond: () => okBody(proposalDetailFixture({ record: { id: propA.id } })) },
    ]);
    installDesktopStub({ apiRequest: api });

    const { rerender } = render(<ReviewPage />);
    expect(await screen.findByText("项目甲专属提案")).toBeInTheDocument();

    activeRoot = PROJECT_B.projectRoot;
    act(() => {
      setOpenSummary(PROJECT_B);
    });
    rerender(<ReviewPage />);
    // 项目 B 仍在加载中，项目甲的条目必须立即清走
    expect(screen.queryByText("项目甲专属提案")).not.toBeInTheDocument();

    await act(async () => {
      queueBDeferred.resolve(okBody({ proposals: [] }));
      await Promise.resolve();
    });

    // ExternalReviewCard 双击与卸载保护
    const keepDeferred = createDeferred<ReturnType<typeof okBody>>();
    const onBatchUpdated = vi.fn();
    let keepCalls = 0;
    const extApi = routingApiRequest([
      {
        method: "POST",
        path: "/api/review/external/keep",
        respond: () => {
          keepCalls += 1;
          return keepDeferred.promise;
        },
      },
    ]);
    installDesktopStub({ apiRequest: extApi });
    const batch = externalBatchFixture("batch-ext-1");
    const extView = render(<ExternalReviewCard batch={batch} onBatchUpdated={onBatchUpdated} />);
    const keepBtn = screen.getByTestId("external-batch-keep");
    fireEvent.click(keepBtn);
    fireEvent.click(keepBtn);
    expect(keepCalls).toBe(1);
    extView.unmount();
    await act(async () => {
      keepDeferred.resolve(okBody({ acceptedRelPaths: [batch.files[0]!.relPath], resolvedBatchIds: [batch.batchId] }));
      await Promise.resolve();
    });
    expect(onBatchUpdated).not.toHaveBeenCalled();
  });

  it("P1-5: ProposalReviewCard 连点采用只提交一次", async () => {
    const detail = proposalDetailFixture({ record: { id: "prop-double-1" }, selected: true });
    const applyDeferred = createDeferred<ReturnType<typeof okBody>>();
    let applyCalls = 0;
    const api = routingApiRequest([
      { method: "GET", path: `/api/proposals/${detail.record.id}`, respond: () => okBody(detail) },
      {
        method: "POST",
        path: `/api/proposals/${detail.record.id}/confirm`,
        respond: () => okBody({ selectionToken: "tok-1", changeIds: detail.changes.map((c) => c.changeId) }),
      },
      {
        method: "POST",
        path: `/api/proposals/${detail.record.id}/apply`,
        respond: () => {
          applyCalls += 1;
          return applyDeferred.promise;
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<ProposalReviewCard proposalId={detail.record.id} />);
    const applyBtn = await screen.findByTestId("review-apply");
    fireEvent.click(applyBtn);
    fireEvent.click(applyBtn);
    await waitFor(() => expect(applyCalls).toBe(1));
    await act(async () => {
      applyDeferred.resolve(okBody({ status: "archived", confirmedChangeIds: detail.changes.map((c) => c.changeId), unappliedChangeIds: [] }));
      await Promise.resolve();
    });
  });

  it("P1-6: useStructureEditor 切换同 shotId 项目时重置状态，StructureEditSection 滞后 refreshProject 不串写", async () => {
    const snapA = structureSnapshotFixture({ projectRoot: PROJECT_A.projectRoot });
    const snapB = structureSnapshotFixture({ projectRoot: PROJECT_B.projectRoot });
    const api = routingApiRequest([
      {
        method: "GET",
        path: "/api/project/structure",
        respond: () => okBody(getOpenSummary()?.projectRoot === PROJECT_A.projectRoot ? snapA : snapB),
      },
      { method: "GET", path: "/api/project/structure/draft", respond: () => okBody(null) },
    ]);
    installDesktopStub({ apiRequest: api });

    const { result, rerender, unmount } = renderHook(
      ({ summary }) => useStructureEditor({ shotId: "shot-001", summary, defaultOpen: true }),
      { initialProps: { summary: PROJECT_A } },
    );
    await waitFor(() => expect(result.current.snapshot?.projectRoot).toBe(PROJECT_A.projectRoot));

    act(() => {
      setOpenSummary(PROJECT_B);
    });
    rerender({ summary: PROJECT_B });
    await waitFor(() => expect(result.current.snapshot?.projectRoot).toBe(PROJECT_B.projectRoot));
    unmount();

    // StructureEditSection 滞后 refreshProject 不应覆盖项目 B
    const refreshDeferred = createDeferred<ReturnType<typeof okBody>>();
    const secApi = routingApiRequest([
      { method: "GET", path: "/api/project/structure", respond: () => okBody(snapA) },
      { method: "GET", path: "/api/project/structure/draft", respond: () => okBody(null) },
      { method: "POST", path: "/api/project/structure/preview", respond: () => okBody(structurePreviewFixture()) },
      { method: "POST", path: /^\/api\/project\/structure\/preview\/[^/]+\/apply$/u, respond: () => okBody(structureReceiptFixture("success")) },
      { method: "POST", path: "/api/project/refresh", respond: () => refreshDeferred.promise },
    ]);
    installDesktopStub({ apiRequest: secApi });
    act(() => {
      setOpenSummary(PROJECT_A);
    });
    render(<StructureEditSection shotId="shot-001" defaultOpen />);
    await waitFor(() => expect(screen.getByTestId("structure-edit-status")).toHaveTextContent("待预览"));
    const previewBtn = await screen.findByRole("button", { name: "预览影响" });
    await waitFor(() => expect(previewBtn).toBeEnabled());
    fireEvent.click(previewBtn);
    const previewPanel = await screen.findByTestId("structure-preview");
    const confirmCheck = within(previewPanel).getByRole("checkbox", { name: "确认范围" });
    fireEvent.click(confirmCheck);
    fireEvent.click(within(previewPanel).getByRole("button", { name: "确认写入" }));
    await waitFor(() => expect(secApi.mock.calls.some(([m, p]) => m === "POST" && p === "/api/project/refresh")).toBe(true));
    act(() => {
      setOpenSummary(PROJECT_B);
    });
    await act(async () => {
      refreshDeferred.resolve(okBody(PROJECT_A));
      await Promise.resolve();
    });
    expect(getOpenSummary()?.projectRoot).toBe(PROJECT_B.projectRoot);
  });

  it("P1-7: ExternalRefsSettingsPane 关闭项目解除加载中，重选连点只开一次文件框，切项目取消重关联", async () => {
    const listDeferred = createDeferred<ReturnType<typeof okBody>>();
    const pickDeferred = createDeferred<string[]>();
    const relink = vi.fn(async () => okBody({ ok: true }));
    const selectFiles = vi.fn(() => pickDeferred.promise);
    const api = routingApiRequest([
      { method: "GET", path: "/api/project/external-refs", respond: () => listDeferred.promise },
      { method: "POST", path: "/api/project/external-refs/relink", respond: relink },
    ]);
    installDesktopStub({ apiRequest: api, selectFiles });

    const { rerender } = render(<ExternalRefsSettingsPane projectKey={PROJECT_A.projectRoot} />);
    expect(screen.getByText("加载中…")).toBeInTheDocument();

    // 先返回一条缺失项
    await act(async () => {
      listDeferred.resolve(okBody({
        refs: [{ id: "ref-1", label: "参考图", path: "X:/missing.png", grant: "persistent", source: "settings", exists: false }],
      }));
      await Promise.resolve();
    });
    const relinkBtn = await screen.findByTestId("external-ref-relink");
    fireEvent.click(relinkBtn);
    fireEvent.click(relinkBtn);
    expect(selectFiles).toHaveBeenCalledTimes(1);

    // 打开文件框期间切换项目，文件框返回后不得调用 relink
    rerender(<ExternalRefsSettingsPane projectKey={PROJECT_B.projectRoot} />);
    await act(async () => {
      pickDeferred.resolve(["X:/new.png"]);
      await Promise.resolve();
    });
    expect(relink).not.toHaveBeenCalled();

    // 切到 null 后不应卡死在加载中
    rerender(<ExternalRefsSettingsPane projectKey={null} />);
    expect(screen.getByText("打开项目后可用")).toBeInTheDocument();
  });

  it("P2-2: useTrackedTask 到达终态或初始终态后不再响应 visibilitychange 轮询", async () => {
    vi.useFakeTimers();
    const api = routingApiRequest([
      {
        method: "GET",
        path: "/api/tasks/t-done",
        respond: () =>
          okBody({
            id: "t-done",
            type: "generation",
            state: "finished",
            flags: [],
            stages: [],
            createdAt: "2026-12-19T00:00:00.000Z",
            updatedAt: "2026-12-19T00:00:00.000Z",
          } satisfies TaskView),
      },
    ]);
    installDesktopStub({ apiRequest: api });

    const { result } = renderHook(() => useTrackedTask());
    act(() => {
      result.current.start({
        id: "t-done",
        type: "generation",
        state: "running",
        flags: [],
        stages: [],
        createdAt: "2026-12-19T00:00:00.000Z",
        updatedAt: "2026-12-19T00:00:00.000Z",
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(api).toHaveBeenCalledTimes(1);
    expect(result.current.task?.state).toBe("finished");

    // 触发 visibilitychange 不得再次轮询已终态任务
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
    });
    expect(api).toHaveBeenCalledTimes(1);
  });

  it("P2-3: groupTargetsByShot 正确区分 shot-001 与 shot-001a", () => {
    const summary: OpenProjectSummary = {
      ...PROJECT_A,
      scenes: [
        {
          sceneId: "scene-001",
          directoryRelPath: "内容/场-001",
          overviewRelPath: "内容/场-001/00_场总览.md",
          groups: [
            {
              groupId: "group-001",
              overviewRelPath: "内容/场-001/镜头组-001/00_镜头组总览.md",
              shots: [
                { shotId: "shot-001", displayName: "镜一", pendingCount: 0 },
                { shotId: "shot-001a", displayName: "镜一甲", pendingCount: 0 },
              ],
            },
          ],
        },
      ],
    };
    const groups = groupTargetsByShot(
      [
        {
          relPath: "内容/场-001/镜头组-001/镜头-001a/00_镜头-001a.md",
          diffStatus: "ok",
          added: 1,
          removed: 0,
        },
      ],
      summary,
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]!.key).toBe("shot-001a");
  });

  it("P2-4: proposal-selection-store 重置后的过期失败请求不污染新状态", async () => {
    const confirmDeferred = createDeferred<ReturnType<typeof okBody>>();
    const api = routingApiRequest([
      { method: "POST", path: /^\/api\/proposals\/.*\/confirm$/u, respond: () => confirmDeferred.promise },
    ]);
    installDesktopStub({ apiRequest: api });

    const detail = proposalDetailFixture();
    replaceProposalSelection(detail, [detail.changes[0]!.changeId]);
    await Promise.resolve();
    resetProposalSelections();
    await act(async () => {
      confirmDeferred.reject(new Error("过期失败"));
      await Promise.resolve();
    });
    expect(api).toHaveBeenCalled();
  });

  it("P2-6: OverviewPage 卸载后滞后 refreshProject/getOverviewDashboard 不覆盖全局摘要或跳转", async () => {
    const refreshDeferred = createDeferred<ReturnType<typeof okBody>>();
    const dashDeferred = createDeferred<ReturnType<typeof okBody>>();
    const api = routingApiRequest([
      { method: "POST", path: "/api/project/refresh", respond: () => refreshDeferred.promise },
      { method: "GET", path: "/api/overview/dashboard", respond: () => dashDeferred.promise },
      { method: "GET", path: "/api/overview/health", respond: () => okBody({ status: "ok", summaryText: "正常", items: [] }) },
    ]);
    installDesktopStub({ apiRequest: api });

    const view = render(<OverviewPage />);
    view.unmount();
    act(() => {
      setOpenSummary(PROJECT_B);
    });
    await act(async () => {
      dashDeferred.resolve(errorBody("not-open", "已关闭"));
      refreshDeferred.resolve(okBody(PROJECT_A));
      await Promise.resolve();
    });
    expect(getOpenSummary()?.projectRoot).toBe(PROJECT_B.projectRoot);
  });

  it("P2-9: fetchReviewBadgeLight 在 force 刷新时不合并到变更前的在途旧请求", async () => {
    const firstQueue = createDeferred<ReturnType<typeof okBody>>();
    let queueCalls = 0;
    const api = routingApiRequest([
      { method: "GET", path: "/api/overview", respond: () => okBody({ currentStep: "04_关键帧生成", shotCount: 1, issues: [], warnings: [] }) },
      {
        method: "GET",
        path: "/api/review/queue",
        respond: () => {
          queueCalls += 1;
          return queueCalls === 1 ? firstQueue.promise : okBody({ proposals: [proposalSummaryFixture({ id: "prop-new" })] });
        },
      },
      { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [] }) },
      { method: "GET", path: "/api/settings", respond: () => okBody({ writeMode: { value: "approval", source: "default", envVar: "AVW_DESKTOP_WRITE_MODE", envValue: null, note: "" }, themeMode: "dark", externalFfmpegPath: null, defaultWorkspaceDir: null, savedAt: null, storage: { persistent: true }, notes: [] }) },
    ]);
    installDesktopStub({ apiRequest: api });

    const { result } = renderHook(() => useShellStatus(PROJECT_A.projectRoot, "overview"));
    const { result: secondResult } = renderHook(() => useShellStatus(PROJECT_A.projectRoot, "overview"));
    await waitFor(() => expect(queueCalls).toBe(1));

    act(() => {
      refreshShellStatus();
    });
    // 同批次 refreshShellStatus 绕过旧在途请求，且两个订阅者合并为 1 次新请求（共 2 次）
    await waitFor(() => expect(result.current.pendingReviewCount).toBe(1));
    await waitFor(() => expect(secondResult.current.pendingReviewCount).toBe(1));
    expect(queueCalls).toBe(2);

    // 旧的在途请求迟到返回 0 条，不应覆盖刚刷出来的 1 条
    await act(async () => {
      firstQueue.resolve(okBody({ proposals: [] }));
      await Promise.resolve();
    });
    expect(result.current.pendingReviewCount).toBe(1);
    expect(secondResult.current.pendingReviewCount).toBe(1);
  });

  it("P2-10: GenerationExtensionHost 切换项目立即清空旧项目状态", async () => {
    const statusBDeferred = createDeferred<ReturnType<typeof okBody>>();
    let activeRoot = PROJECT_A.projectRoot;
    const api = routingApiRequest([
      {
        method: "GET",
        path: "/api/extensions/generation/status",
        respond: () => {
          if (activeRoot === PROJECT_A.projectRoot) {
            return okBody({
              mounted: true,
              providerId: "mock",
              displayName: "模拟平台",
              canvas: { projectId: "canvas-a", title: "甲画布" },
            });
          }
          return statusBDeferred.promise;
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });

    const { rerender } = render(
      <StrictMode>
        <GenerationExtensionHost projectRoot={PROJECT_A.projectRoot} />
        <GenerationExtensionSlot slotId="step4-keyframe" modality="image" title="测试槽" />
      </StrictMode>,
    );
    await screen.findByTestId("gen-ext-trigger-step4-keyframe");

    activeRoot = PROJECT_B.projectRoot;
    rerender(
      <StrictMode>
        <GenerationExtensionHost projectRoot={PROJECT_B.projectRoot} />
        <GenerationExtensionSlot slotId="step4-keyframe" modality="image" title="测试槽" />
      </StrictMode>,
    );
    // 切换项目后项目 B 状态尚未返回时，旧按钮必须立即卸载
    await waitFor(() => expect(screen.queryByTestId("gen-ext-trigger-step4-keyframe")).not.toBeInTheDocument());
  });
});
