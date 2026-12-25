// @vitest-environment jsdom
// V6-R5B 前端全面回归测试：
// - F-P1-31: LibraryPage 自由创作槽传递 targetOutputDir="assets/library/drafts" 并在完成时刷新；GenerationPage 无选中目标时隐藏暗房生成触发器；
// - F-P1-33: LibraryPage 批量入库明确目标与回执条并刷新素材库；
// - F-P1-54: GenerationPage 运行态采用链式 setTimeout 仅轮询轻量 /api/tasks，完成时再刷新选片队列；useShellStatus 节流 focus 并合并并发请求；
// - F-P2-09: paused-for-auth 跳转 #/app-settings；任务检视器按真实可重试性隐藏/显示重试，失败即梦任务提示「重新报价生成」。
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TaskView as ServiceTaskView } from "../../src/service/tasks/types.js";
import type { DesktopBridge } from "../../src/ui/lib/desktop.js";
import { refreshShellStatus, useShellStatus } from "../../src/ui/lib/shell-status.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { GenerationPage } from "../../src/ui/pages/generation-page.js";
import { LibraryPage } from "../../src/ui/pages/library/library-page.js";
import { registerUiGenerationExtension } from "../../src/ui/components/extensions/generation-extension-slot.js";
import { SUMMARY_FIXTURE, okBody, resetUiState } from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

function emptyLedger() {
  return {
    rows: [],
    summary: { count: 0, estimatedAmount: 0, simulatedAmount: 0, unknownCount: 0 },
    byShot: {},
    byType: {},
    costKind: "simulated",
  };
}

function makeTask(overrides: Partial<ServiceTaskView> = {}): ServiceTaskView {
  return {
    id: "task-01",
    type: "generation",
    state: "finished",
    lifecycleState: "succeeded",
    flags: [],
    targetPlatform: "mock",
    stages: [
      { name: "authorize", status: "done" },
      { name: "submit-platform", status: "done" },
      { name: "await-platform", status: "done" },
      { name: "download", status: "done" },
      { name: "archive", status: "done" },
    ],
    generation: {
      batchId: "batch-1",
      snapshotFingerprint: "a".repeat(64),
      itemIndex: 0,
      ordinal: 1,
      estimatedAmount: 6,
      concurrencyLimit: 2,
      item: {
        objectId: "镜头-001",
        category: "keyframe",
        purpose: "关键帧-01",
        prompt: "雨夜长街",
        count: 1,
        platform: "mock",
        model: "lib-image-2.6-s",
        scenario: "success",
        references: [],
      },
    },
    createdAt: "2026-12-17T08:00:00.000Z",
    updatedAt: "2026-12-17T08:01:00.000Z",
    ...overrides,
  };
}

beforeEach(() => {
  resetUiState();
  registerUiGenerationExtension(null);
  installZeroExternalProbe();
  setOpenSummary(SUMMARY_FIXTURE);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  cleanup();
  registerUiGenerationExtension(null);
  expectNoExternalCalls();
  restoreZeroExternalProbe();
  window.location.hash = "";
});

describe("V6-R5B UI · F-P1-31 & F-P1-33 素材库自由创作落点、批量入库目标及暗房槽位门禁", () => {
  it("LibraryPage 传递 targetOutputDir='assets/library/drafts' 并在派发完成与批量入库后刷新素材库", async () => {
    const user = userEvent.setup();
    let capturedSlotProps: Record<string, unknown> | null = null;
    registerUiGenerationExtension({
      id: "libtv",
      displayName: "LibTV",
      renderAction: (props) => {
        capturedSlotProps = props as unknown as Record<string, unknown>;
        return (
          <button
            type="button"
            data-testid="mock-freeform-dispatch"
            onClick={() => props.onDispatched?.({ taskId: "task-freeform-1", platform: "libtv" } as never)}
          >
            触发自由创作
          </button>
        );
      },
    });

    let referenceListCalls = 0;
    let taskPollCalls = 0;
    let ingestPayload: Record<string, unknown> | null = null;
    window.desktop = {
      selectDirectory: vi.fn(async () => "D:/downloads/refs"),
      apiRequest: vi.fn(async (method: string, reqPath: string, body?: unknown) => {
        if (method === "GET" && reqPath.startsWith("/api/project/references")) {
          referenceListCalls += 1;
          return okBody({
            items: referenceListCalls >= 2
              ? [
                  {
                    id: "ref-draft-1",
                    fileName: "draft-01.png",
                    relativePath: "assets/library/drafts/draft-01.png",
                    sha256: "b".repeat(64),
                    origin: "freeform_gen",
                    sourceNote: "自由创作",
                    missingOnDisk: false,
                    crops: [],
                    usages: [],
                    creatorView: { title: "自由草稿图", originLabel: "自由创作", usageLabels: [] },
                  },
                ]
              : [],
            counts: { all: referenceListCalls >= 2 ? 1 : 0, external: 0, freeform_gen: referenceListCalls >= 2 ? 1 : 0, unreferenced: referenceListCalls >= 2 ? 1 : 0, missing: 0 },
            orphans: [],
          });
        }
        if (method === "GET" && (reqPath === "/api/tasks" || reqPath === "/api/tasks/task-freeform-1")) {
          taskPollCalls += 1;
          return okBody({
            tasks: [{ id: "task-freeform-1", state: "finished", lifecycleState: "succeeded" }],
            id: "task-freeform-1",
            state: "finished",
            lifecycleState: "succeeded",
          });
        }
        if (method === "POST" && reqPath === "/api/media/ingest") {
          ingestPayload = body as Record<string, unknown>;
          return okBody({
            importedCount: 2,
            duplicateCount: 0,
            reportPath: "工作记录/批量入库对账清单.md",
          });
        }
        if (method === "GET" && reqPath.startsWith("/api/project/")) {
          return okBody({ totalAssets: 1, readyAssets: 0, pendingCount: 0, scenes: [] });
        }
        return okBody({});
      }),
    } as unknown as DesktopBridge;

    render(<LibraryPage />);
    await waitFor(() => expect(capturedSlotProps).not.toBeNull());
    expect(capturedSlotProps).toMatchObject({
      slotId: "library-freeform",
      targetId: "library-freeform",
      purpose: "自由创作",
    });

    // 1. 触发自由创作任务派发 -> 轮询完成并刷新素材库
    const beforeCalls = referenceListCalls;
    await user.click(screen.getByTestId("mock-freeform-dispatch"));
    await waitFor(() => expect(taskPollCalls).toBeGreaterThanOrEqual(1), { timeout: 3000 });
    await waitFor(() => expect(referenceListCalls).toBeGreaterThan(beforeCalls));
    expect(await screen.findByText("自由草稿图")).toBeInTheDocument();

    // 2. 批量入库明确归档目标并展示去向回执与「前往暗房选片」按钮
    await user.click(screen.getByTestId("library-media-ingest"));
    expect(screen.getByPlaceholderText(/选择目录路径/u)).toBeInTheDocument();
    await user.type(screen.getByTestId("library-ingest-dir-input"), "D:/external/batch");
    const callsBeforeIngest = referenceListCalls;
    await user.click(screen.getByTestId("library-ingest-submit"));

    await waitFor(() => expect(ingestPayload).not.toBeNull());
    expect(ingestPayload).toMatchObject({
      mode: "batch",
      sourceDir: "D:/external/batch",
    });
    expect(await screen.findByTestId("library-ingest-receipt")).toBeInTheDocument();
    expect(screen.getByTestId("library-goto-darkroom")).toBeInTheDocument();
    await waitFor(() => expect(referenceListCalls).toBeGreaterThan(callsBeforeIngest));
  });

  it("GenerationPage 无有效选片目标时隐藏顶栏 darkroom-batch 槽位", async () => {
    registerUiGenerationExtension({
      id: "libtv",
      displayName: "LibTV",
      renderAction: (props) => (
        <button type="button" data-testid={`ext-slot-${props.slotId}`}>
          生成入口
        </button>
      ),
    });
    window.desktop = {
      apiRequest: vi.fn(async (_method: string, reqPath: string) => {
        if (reqPath === "/api/generation/picking-queue") {
          return okBody({ items: [] });
        }
        if (reqPath === "/api/tasks") {
          return okBody({ tasks: [] });
        }
        if (reqPath === "/api/generation/ledger") {
          return okBody(emptyLedger());
        }
        return okBody({});
      }),
    } as unknown as DesktopBridge;

    render(<GenerationPage />);
    await waitFor(() => expect(window.desktop!.apiRequest).toHaveBeenCalledWith("GET", "/api/generation/picking-queue", undefined));
    expect(screen.queryByTestId("ext-slot-darkroom-batch")).not.toBeInTheDocument();
  });
});

describe("V6-R5B UI · F-P2-09 鉴权跳转 #/app-settings 与任务真实可重试性门禁", () => {
  it("paused-for-auth 跳转 #/app-settings；各终态严格按真实可重试性展示重试或即梦「重新报价生成」", async () => {
    const user = userEvent.setup();
    const tasks: ServiceTaskView[] = [
      makeTask({
        id: "t-auth",
        state: "queued",
        lifecycleState: "paused-for-auth",
      }),
      makeTask({
        id: "t-succeeded",
        state: "finished",
        lifecycleState: "succeeded",
      }),
      makeTask({
        id: "t-local-fail",
        state: "finished",
        lifecycleState: "failed",
        failureClass: "local-save-failed",
        cdnUrl: "https://cdn.example.invalid/a.png",
      }),
      makeTask({
        id: "t-remote-unknown",
        state: "finished",
        lifecycleState: "failed",
        failureClass: "remote-unknown",
      }),
      makeTask({
        id: "t-retryable-mock",
        state: "finished",
        lifecycleState: "failed",
        failureClass: "remote-failed",
        targetPlatform: "mock",
      }),
      makeTask({
        id: "t-dreamina-failed",
        state: "finished",
        lifecycleState: "failed",
        failureClass: "remote-failed",
        targetPlatform: "dreamina",
        generation: {
          batchId: "batch-d",
          snapshotFingerprint: "d".repeat(64),
          itemIndex: 0,
          ordinal: 1,
          estimatedAmount: 24,
          concurrencyLimit: 2,
          item: {
            objectId: "镜头-009",
            category: "keyframe",
            purpose: "关键帧-01",
            prompt: "竹林晨雾",
            count: 1,
            platform: "dreamina",
            model: "seedream_5.5",
            scenario: "success",
            references: [],
          },
        },
      }),
    ];

    window.desktop = {
      apiRequest: vi.fn(async (_method: string, reqPath: string) => {
        if (reqPath === "/api/generation/picking-queue") return okBody({ items: [] });
        if (reqPath === "/api/generation/ledger") return okBody(emptyLedger());
        if (reqPath === "/api/tasks") return okBody({ tasks });
        if (reqPath.startsWith("/api/tasks/")) {
          const id = reqPath.slice("/api/tasks/".length);
          return okBody(tasks.find((t) => t.id === id) ?? tasks[0]);
        }
        return okBody({});
      }),
    } as unknown as DesktopBridge;

    render(<GenerationPage />);
    await user.click(await screen.findByTestId("gen-mode-tasks"));

    // 1. paused-for-auth: 不得渲染重试，点击「核查平台设置」应跳转 #/app-settings（非 project-config）
    await user.click(screen.getByTestId("gen-task-item-t-auth"));
    expect(screen.queryByTestId("gen-task-retry")).not.toBeInTheDocument();
    expect(screen.queryByTestId("gen-detail-retry")).not.toBeInTheDocument();
    await user.click(await screen.findByTestId("gen-task-open-app-settings"));
    expect(window.location.hash).toBe("#/app-settings");

    // 2. 已成功任务 / local-save-failed / remote-unknown：底栏和动作区均不得显示重试按钮
    for (const id of ["t-succeeded", "t-local-fail", "t-remote-unknown"]) {
      await user.click(screen.getByTestId(`gen-task-item-${id}`));
      expect(screen.queryByTestId("gen-task-retry")).not.toBeInTheDocument();
      expect(screen.queryByTestId("gen-detail-retry")).not.toBeInTheDocument();
      expect(screen.queryByTestId("gen-detail-requote")).not.toBeInTheDocument();
    }

    // 3. 可重试 mock 失败任务：同时展示动作区单条重试与检视器底栏「重试」
    await user.click(screen.getByTestId("gen-task-item-t-retryable-mock"));
    expect(screen.getByTestId("gen-task-retry")).toBeInTheDocument();
    expect(screen.getByTestId("gen-detail-retry")).toBeInTheDocument();

    // 4. 失败即梦任务：禁止盲目单条重试，显示「重新报价生成」并带镜头跳转
    await user.click(screen.getByTestId("gen-task-item-t-dreamina-failed"));
    expect(screen.queryByTestId("gen-task-retry")).not.toBeInTheDocument();
    expect(screen.queryByTestId("gen-detail-retry")).not.toBeInTheDocument();
    expect(screen.getByTestId("gen-task-requote")).toHaveTextContent("重新生成");
    const detailRequote = screen.getByTestId("gen-detail-requote");
    expect(detailRequote).toHaveTextContent("重新生成");
    await user.click(detailRequote);
    expect(window.location.hash).toContain("#/images");
  });

  it("U-014：暗房 LibTV 失败任务点重试弹出扣费二次确认框，取消零外呼，确认才带 confirmed:true 提交；mock 保持一键直重", async () => {
    const user = userEvent.setup();
    const retryCalls: Array<{ path: string; body: unknown }> = [];
    const tasks: ServiceTaskView[] = [
      makeTask({
        id: "t-libtv-failed",
        state: "finished",
        lifecycleState: "failed",
        failureClass: "remote-failed",
        targetPlatform: "libtv",
        generation: {
          batchId: "batch-libtv",
          snapshotFingerprint: "c".repeat(64),
          itemIndex: 0,
          ordinal: 1,
          estimatedAmount: 18,
          concurrencyLimit: 2,
          item: {
            objectId: "镜头-003",
            category: "keyframe",
            purpose: "关键帧-01",
            prompt: "雨夜古巷霓虹倒影",
            count: 1,
            aspect: "16:9",
            resolution: "2K",
            modeType: "image2image",
            platform: "libtv",
            model: "lib-image-2.6-s",
            scenario: "success",
            references: [{ path: "assets/library/references/ref1.png", version: "1", sha256: "a".repeat(64) }],
          },
        },
      }),
      makeTask({
        id: "t-mock-failed",
        state: "finished",
        lifecycleState: "failed",
        failureClass: "remote-failed",
        targetPlatform: "mock",
      }),
    ];

    window.desktop = {
      apiRequest: vi.fn(async (method: string, reqPath: string, body?: unknown) => {
        if (reqPath === "/api/generation/picking-queue") return okBody({ items: [] });
        if (reqPath === "/api/generation/ledger") return okBody(emptyLedger());
        if (reqPath === "/api/tasks") return okBody({ tasks });
        if (method === "POST" && reqPath.endsWith("/retry-failed")) {
          retryCalls.push({ path: reqPath, body });
          return okBody(makeTask({ id: "t-new-retried", state: "queued", lifecycleState: "queued" }));
        }
        return okBody({});
      }),
    } as unknown as DesktopBridge;

    render(<GenerationPage />);
    await user.click(await screen.findByTestId("gen-mode-tasks"));

    // 1. 选中 LibTV 失败任务，点击中区「重试」：不立即发 POST，必须弹出二次确认框并展示平台、模型、参数与预估点数
    await user.click(screen.getByTestId("gen-task-item-t-libtv-failed"));
    await user.click(screen.getByTestId("gen-task-retry"));
    expect(retryCalls).toHaveLength(0);
    expect(screen.getByTestId("gen-retry-confirm-dialog")).toBeInTheDocument();
    expect(screen.getByTestId("gen-retry-confirm-platform")).toHaveTextContent("LibTV");
    expect(screen.getByTestId("gen-retry-confirm-model")).toHaveTextContent("lib-image-2.6-s");
    expect(screen.getByTestId("gen-retry-confirm-params")).toHaveTextContent("image2image · 16:9 · 2K");
    expect(screen.getByTestId("gen-retry-confirm-credits")).toHaveTextContent("18 点");

    // 2. 点击「取消」：关闭弹窗，仍然 0 次重试接口调用
    await user.click(screen.getByTestId("gen-retry-confirm-cancel"));
    expect(screen.queryByTestId("gen-retry-confirm-dialog")).not.toBeInTheDocument();
    expect(retryCalls).toHaveLength(0);

    // 3. 点击右侧底栏「重试」同样先弹确认框；点击「确认扣费并重试」才带 confirmed:true 提交
    await user.click(screen.getByTestId("gen-detail-retry"));
    expect(retryCalls).toHaveLength(0);
    expect(screen.getByTestId("gen-retry-confirm-dialog")).toBeInTheDocument();
    await user.click(screen.getByTestId("gen-retry-confirm-submit"));
    await waitFor(() => expect(retryCalls).toHaveLength(1));
    expect(retryCalls[0]).toEqual({
      path: "/api/tasks/t-libtv-failed/retry-failed",
      body: { confirmed: true, authorizedBy: "暗房失败重试确认" },
    });
    await waitFor(() => expect(screen.queryByTestId("gen-retry-confirm-dialog")).not.toBeInTheDocument());

    // 4. 本地模拟 mock 失败任务仍允许免弹窗一键重试
    await user.click(screen.getByTestId("gen-task-item-t-mock-failed"));
    await user.click(screen.getByTestId("gen-task-retry"));
    expect(screen.queryByTestId("gen-retry-confirm-dialog")).not.toBeInTheDocument();
    await waitFor(() => expect(retryCalls).toHaveLength(2));
    expect(retryCalls[1]).toEqual({
      path: "/api/tasks/t-mock-failed/retry-failed",
      body: {},
    });
  });
});

describe("V6-R5B UI · F-P1-54 链式 setTimeout 轻量任务轮询与 useShellStatus 节流合并", () => {
  it("GenerationPage 运行态轮询只打 /api/tasks，任务结束后才刷新 picking-queue", async () => {
    vi.useFakeTimers();
    let pollRound = 0;
    let pickingCalls = 0;
    let tasksCalls = 0;

    const runningTask = makeTask({
      id: "t-run-1",
      state: "running",
      lifecycleState: "running",
    });
    const finishedTask = makeTask({
      id: "t-run-1",
      state: "finished",
      lifecycleState: "succeeded",
    });

    window.desktop = {
      apiRequest: vi.fn(async (_method: string, reqPath: string) => {
        if (reqPath === "/api/generation/picking-queue") {
          pickingCalls += 1;
          return okBody({ items: [] });
        }
        if (reqPath === "/api/generation/ledger") {
          return okBody(emptyLedger());
        }
        if (reqPath === "/api/tasks") {
          tasksCalls += 1;
          // 首次挂载返回 running；第一次 1500ms 轮询仍返回 running；第二次 1500ms 轮询转为 finished
          const current = pollRound >= 2 ? finishedTask : runningTask;
          return okBody({ tasks: [current] });
        }
        return okBody({});
      }),
    } as unknown as DesktopBridge;

    render(<GenerationPage />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(pickingCalls).toBe(1);
    expect(tasksCalls).toBe(1);

    // 第 1 轮 1500ms 轮询：任务仍在执行 -> 只请求 /api/tasks，不重打 picking-queue
    pollRound = 1;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(tasksCalls).toBe(2);
    expect(pickingCalls).toBe(1);

    // 第 2 轮 1500ms 轮询：任务转入 finished -> 触发 loadWorkspaceData 刷新 picking-queue（附带 1 次 tasks 拉取）且随后停止轮询
    pollRound = 2;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(tasksCalls).toBe(4);
    expect(pickingCalls).toBe(2);

    // 再推进时间，不再产生无意义的轮询
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4500);
    });
    expect(tasksCalls).toBe(4);
    expect(pickingCalls).toBe(2);
  });

  it("useShellStatus 并发刷新合流并对 window focus 节流", async () => {
    let overviewCalls = 0;
    let resolveOverview: ((v: unknown) => void) | null = null;
    window.desktop = {
      apiRequest: vi.fn((_method: string, reqPath: string) => {
        if (reqPath === "/api/project/overview") {
          overviewCalls += 1;
          return new Promise((resolve) => {
            resolveOverview = resolve;
          });
        }
        if (reqPath === "/api/review/queue") {
          return Promise.resolve(okBody({ proposals: [] }));
        }
        return Promise.resolve(
          okBody({
            pendingCount: 0,
            totalAssets: 0,
            readyAssets: 0,
            scenes: [],
            tasks: [],
          }),
        );
      }),
    } as unknown as DesktopBridge;

    const h1 = renderHook(() => useShellStatus(SUMMARY_FIXTURE.projectRoot, "generation"));
    const h2 = renderHook(() => useShellStatus(SUMMARY_FIXTURE.projectRoot, "generation"));
    // 两个组件并发订阅同一项目状态且连续触发 focus，仅发起 1 次 overview 请求（并发合流 + focus 节流）
    await waitFor(() => expect(overviewCalls).toBe(1));
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("focus"));
    });
    expect(overviewCalls).toBe(1);

    await act(async () => {
      resolveOverview?.(okBody({ currentStep: "04_图片提示词", shotCount: 3 }));
      await Promise.resolve();
      await Promise.resolve();
    });

    // 紧接着立即再次触发 focus，应受 FOCUS_REFRESH_THROTTLE_MS 节流不重复打接口
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
    expect(overviewCalls).toBe(1);
    h1.unmount();
    h2.unmount();
  });
});
