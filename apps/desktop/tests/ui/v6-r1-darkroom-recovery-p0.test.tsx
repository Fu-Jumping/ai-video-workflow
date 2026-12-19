// @vitest-environment jsdom
// V6-R1C 暗房中断付费任务恢复与弹窗报价凭证回归测试（F-P0-06 & F-P0-07）：
// 1. 带有 platformReceipt 或 idempotencyKey 的 interrupted 即梦付费任务在暗房显示「重查远端状态 / 续传下载」按钮，点击发起 POST /api/tasks/:id/recheck-remote 并更新为已完成；
// 2. 本地模拟平台（mock）的 interrupted 任务不展示付费远端重查按钮；
// 3. 统一生成报价确认弹窗透传 quoteId，编辑参数后等待重新报价期间禁用确认，双击确认防重放仅发 1 次 /dispatch。
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TaskView as ServiceTaskView } from "../../src/service/tasks/types.js";
import { GenerationDispatchModal } from "../../src/ui/components/extensions/generation-dispatch-modal.js";
import { registerUiGenerationExtension } from "../../src/ui/components/extensions/generation-extension-slot.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { GenerationPage } from "../../src/ui/pages/generation-page.js";
import { SUMMARY_FIXTURE, installDesktopStub, okBody, resetUiState, routingApiRequest } from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

function makeInterruptedTask(overrides: Partial<ServiceTaskView> = {}): ServiceTaskView {
  return {
    id: "task-dreamina-interrupted-01",
    type: "generation",
    state: "finished",
    lifecycleState: "interrupted",
    flags: ["interrupted"],
    authorizedBy: "导演",
    targetPlatform: "dreamina",
    recovery: "accepted-interrupted",
    idempotencyKey: "avw-draft-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    platformReceipt: {
      platform: "dreamina",
      platformTaskId: "11111111-2222-4333-8444-000000000001:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      submittedAt: "2026-12-17T08:00:00.000Z",
    },
    generation: {
      batchId: "ext-00000001",
      snapshotFingerprint: "f".repeat(64),
      itemIndex: 0,
      ordinal: 1,
      estimatedAmount: 24,
      concurrencyLimit: 2,
      idempotencyKey: "avw-draft-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      item: {
        objectId: "镜头-001",
        category: "keyframe",
        purpose: "关键帧-01",
        prompt: "雨夜长街青石板反光",
        count: 1,
        platform: "dreamina",
        model: "seedream_5.5",
        scenario: "success",
        references: [],
        extraParams: {
          canvasId: "11111111-2222-4333-8444-000000000001",
          draftNodeId: "node_image_1",
        },
      },
    },
    stages: [
      { name: "authorize", status: "done" },
      { name: "submit-platform", status: "done" },
      { name: "await-platform", status: "running" },
      { name: "download", status: "pending" },
      { name: "archive", status: "pending" },
    ],
    progressHint: "平台已受理；本端未安全恢复轮询，任务标记为中断且不会自动重试。",
    result: {
      ok: false,
      error: {
        code: "generation-interrupted",
        message: "平台已受理，但缺少安全续传证据，本端标记中断且不自动重试；平台任务可能继续运行。",
      },
    },
    createdAt: "2026-12-17T08:00:00.000Z",
    updatedAt: "2026-12-17T08:05:00.000Z",
    ...overrides,
  };
}

function emptyDarkroomQueue() {
  return {
    derivedAt: "2026-12-17T08:05:00.000Z",
    counts: { total: 0, unpicked: 0, setting: 0, keyframe: 0, video: 0, selected: 0, upstreamChanged: 0 },
    items: [],
  };
}

function emptyLedger() {
  return {
    rows: [],
    summary: { count: 0, estimatedAmount: 0, simulatedAmount: 0, unknownCount: 0 },
    byShot: {},
    byType: {},
    costKind: "real",
  };
}

beforeEach(() => {
  resetUiState();
  registerUiGenerationExtension(null);
  installZeroExternalProbe();
  setOpenSummary(SUMMARY_FIXTURE);
});

afterEach(() => {
  try {
    expectNoExternalCalls();
  } finally {
    cleanup();
    registerUiGenerationExtension(null);
    resetUiState();
    restoreZeroExternalProbe();
  }
});

describe("V6-R1C · 暗房中断付费任务恢复入口（F-P0-07）", () => {
  it("带 platformReceipt 的 interrupted 即梦任务展示「重查远端状态 / 续传下载」按钮，点击触发 recheck-remote 并刷新恢复", async () => {
    let currentTask = makeInterruptedTask();
    const recheckCalls: string[] = [];

    const api = routingApiRequest(
      [
        { method: "GET", path: "/api/generation/picking-queue", respond: () => okBody(emptyDarkroomQueue()) },
        { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [currentTask] }) },
        { method: "GET", path: "/api/generation/ledger", respond: () => okBody(emptyLedger()) },
        {
          method: "POST",
          path: /^\/api\/tasks\/([^/]+)\/recheck-remote$/u,
          respond: (_m, routePath) => {
            recheckCalls.push(routePath);
            currentTask = {
              ...currentTask,
              state: "finished",
              lifecycleState: "succeeded",
              flags: [],
              recovery: "completed-from-checkpoint",
              progressHint: "已按原幂等键反查到远端产出并保存归档。",
              result: { ok: true, data: { relativePath: "outputs/kf.png" } },
            };
            return okBody(currentTask);
          },
        },
      ],
      () => okBody({}),
    );
    installDesktopStub({ apiRequest: api });

    render(<GenerationPage />);
    await screen.findByTestId("generation-page");

    fireEvent.click(screen.getByTestId("gen-mode-tasks"));
    const recheckBtn = await screen.findByTestId("gen-task-recheck");
    expect(recheckBtn).toBeVisible();
    expect(recheckBtn).toHaveTextContent("重查续下");

    fireEvent.click(recheckBtn);
    await waitFor(() => expect(recheckCalls).toEqual(["/api/tasks/task-dreamina-interrupted-01/recheck-remote"]));
    expect(await screen.findByTestId("gen-notice")).toHaveTextContent("已重查远端状态");

    // 刷新后任务恢复为成功状态，不再滞留中断态
    await waitFor(() => expect(screen.queryByTestId("gen-task-recheck")).toBeNull());
  });

  it("仅带 idempotencyKey（无 platformReceipt）的 interrupted 即梦任务同样开放重查恢复入口，而 mock 中断任务不展示", async () => {
    const dreaminaIdemOnly = makeInterruptedTask({
      id: "task-dreamina-idem-only",
      platformReceipt: undefined,
      idempotencyKey: "avw-draft-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      createdAt: "2026-12-17T08:02:00.000Z",
    });
    const mockInterrupted = makeInterruptedTask({
      id: "task-mock-interrupted",
      targetPlatform: "mock",
      createdAt: "2026-12-17T08:00:00.000Z",
      platformReceipt: {
        platform: "mock",
        platformTaskId: "mock-gen-0001",
        submittedAt: "2026-12-17T08:00:00.000Z",
      },
      generation: {
        ...makeInterruptedTask().generation!,
        item: {
          ...makeInterruptedTask().generation!.item,
          platform: "mock",
        },
      },
    });
    const recheckCalls: string[] = [];

    const api = routingApiRequest(
      [
        { method: "GET", path: "/api/generation/picking-queue", respond: () => okBody(emptyDarkroomQueue()) },
        { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [dreaminaIdemOnly, mockInterrupted] }) },
        { method: "GET", path: "/api/generation/ledger", respond: () => okBody(emptyLedger()) },
        {
          method: "POST",
          path: /^\/api\/tasks\/([^/]+)\/recheck-remote$/u,
          respond: (_m, routePath) => {
            recheckCalls.push(routePath);
            return okBody(dreaminaIdemOnly);
          },
        },
      ],
      () => okBody({}),
    );
    installDesktopStub({ apiRequest: api });

    render(<GenerationPage />);
    await screen.findByTestId("generation-page");
    fireEvent.click(screen.getByTestId("gen-mode-tasks"));

    // 第 1 条为即梦中断任务（仅带 idempotencyKey）→ 展示按钮并可触发重查
    const recheckBtn = await screen.findByTestId("gen-task-recheck");
    expect(recheckBtn).toHaveTextContent("重查续下");
    fireEvent.click(recheckBtn);
    await waitFor(() => expect(recheckCalls).toEqual(["/api/tasks/task-dreamina-idem-only/recheck-remote"]));

    // 切换到第 2 条 mock 中断任务 → 不展示付费远端重查按钮
    const mockRailBtn = await screen.findByTestId("gen-task-item-task-mock-interrupted");
    fireEvent.click(mockRailBtn);
    await waitFor(() => expect(screen.queryByTestId("gen-task-recheck")).toBeNull());
  });
});

describe("V6-R1C · 报价确认弹窗透传 quoteId 与防双击重放（F-P0-06）", () => {
  it("编辑提示词后立即失效旧报价，待新报价返回新 quoteId 后派发携带最新 quoteId 且双击仅发 1 次请求", async () => {
    let quoteSeq = 0;
    const dispatchBodies: Array<Record<string, unknown>> = [];
    const releaseDispatchRef: { current: (() => void) | null } = { current: null };

    const api = routingApiRequest(
      [
        {
          method: "GET",
          path: "/api/extensions/generation/models?modality=image",
          respond: () =>
            okBody({
              mounted: true,
              providerId: "dreamina",
              modality: "image",
              items: [
                {
                  key: "seedream_5.5",
                  name: "Seedream 5.5",
                  maxRefs: 6,
                  modes: ["t2i", "i2i"],
                  ratios: ["16:9"],
                  resolutions: ["2K"],
                  durations: [],
                },
              ],
              message: "ok",
            }),
        },
        {
          method: "POST",
          path: "/api/extensions/generation/quote",
          respond: () => {
            quoteSeq += 1;
            return okBody({
              mounted: true,
              supported: true,
              quoteId: `dq_modal_seq_${quoteSeq}`,
              estimatedCredits: 24,
              minimumCreditCeiling: 30,
              creditUnit: "积分",
              requiresConfirmation: true,
              draftNodeId: `node_draft_${quoteSeq}`,
              canvasId: "canvas-01",
              canvasWebUrl: "https://dreamina.example.invalid/canvas/canvas-01",
              mode: "t2i",
              model: "seedream_5.5",
              message: "即梦权威报价：预计 24 积分。",
            });
          },
        },
        {
          method: "POST",
          path: "/api/extensions/generation/dispatch",
          respond: (_m, _p, body) =>
            new Promise((resolve) => {
              dispatchBodies.push((body ?? {}) as Record<string, unknown>);
              releaseDispatchRef.current = () =>
                resolve(
                  okBody({
                    accepted: true,
                    taskId: "task-modal-01",
                    providerId: "dreamina",
                    canvasId: "canvas-01",
                    message: "已提交后台队列",
                  }),
                );
            }),
        },
      ],
      () => okBody({}),
    );
    installDesktopStub({ apiRequest: api });

    render(
      <GenerationDispatchModal
        request={{
          slotId: "step4-keyframe",
          modality: "image",
          category: "keyframe",
          targetId: "镜头-001",
          purpose: "关键帧-01",
          prompt: "初始提示词",
          modelKey: "seedream_5.5",
          aspect: "16:9",
        }}
        status={{
          mounted: true,
          available: true,
          providerId: "dreamina",
          displayName: "即梦（Dreamina）",
          statusMessage: "已登录",
          canvasId: "canvas-01",
          canvasWebUrl: "https://dreamina.example.invalid/canvas/canvas-01",
          dreaminaInstalled: true,
          dreaminaVersion: "1.5.4",
          dreaminaLoggedIn: true,
          dreaminaAccountLabel: "测试号",
          canvas: {
            projectId: "canvas-01",
            canvasId: "canvas-01",
            title: "主画布",
            webUrl: "https://dreamina.example.invalid/canvas/canvas-01",
          },
        }}
        onClose={vi.fn()}
      />,
    );

    const confirmBtn = await screen.findByTestId("gen-ext-confirm-dispatch");
    await waitFor(() => expect(confirmBtn).not.toBeDisabled());
    const seqAfterInitial = quoteSeq;

    // 修改提示词后，报价立即失效并禁用确认按钮，需显式点击重新报价按钮获取新 quoteId
    fireEvent.change(screen.getByTestId("gen-ext-prompt-input"), { target: { value: "修改后的新提示词" } });
    expect(confirmBtn).toBeDisabled();
    expect(screen.getByTestId("gen-ext-quote-stale")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("gen-ext-requote-btn"));

    // 等待手动刷新后的新报价完成
    await waitFor(() => expect(quoteSeq).toBeGreaterThan(seqAfterInitial));
    await waitFor(() => expect(confirmBtn).not.toBeDisabled());
    const latestSeq = quoteSeq;

    // 连续快速双击确认按钮 → 仅发 1 次 /dispatch 且携带最新 quoteId
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(dispatchBodies).toHaveLength(1));
    expect(dispatchBodies[0]).toMatchObject({
      prompt: "修改后的新提示词",
      quoteId: `dq_modal_seq_${latestSeq}`,
      draftNodeId: `node_draft_${latestSeq}`,
      approvedCreditCeiling: 30,
    });

    releaseDispatchRef.current?.();
    await screen.findByTestId("gen-ext-dispatch-success");
    expect(dispatchBodies).toHaveLength(1);
  });
});
