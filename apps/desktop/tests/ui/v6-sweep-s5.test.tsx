// @vitest-environment jsdom
// V6 Full UI Sweep — S5 专项回归测试（暗房选片台、素材库、生成扩展弹窗与跟踪 Hook）。
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GenerationExtensionHost } from "../../src/ui/components/extensions/generation-extension-provider.js";
import {
  GenerationExtensionSlot,
  registerUiGenerationExtension,
} from "../../src/ui/components/extensions/generation-extension-slot.js";
import type { DesktopBridge } from "../../src/ui/lib/desktop.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import type { TaskView } from "../../src/ui/lib/types.js";
import { useTrackedTask } from "../../src/ui/lib/use-tracked-task.js";
import { GenerationPage } from "../../src/ui/pages/generation-page.js";
import { LibraryPage } from "../../src/ui/pages/library/library-page.js";
import { SUMMARY_FIXTURE, errorBody, installDesktopStub, okBody, resetUiState, routingApiRequest } from "./helpers.js";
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

function makePickingEntry(overrides: Record<string, unknown> = {}) {
  return {
    entryKey: "keyframe:shot-001",
    kindGroup: "keyframe",
    category: "keyframe",
    categoryLabel: "分镜关键帧",
    objectId: "shot-001",
    objectLabel: "开场推门",
    shotId: "shot-001",
    identityKey: "keyframe:shot-001/keyframe-01",
    purpose: "keyframe-01",
    purposeLabel: "关键帧 01",
    jumpRoute: "images",
    allReady: false,
    needsPick: true,
    hasSelection: false,
    upstreamChanged: false,
    mediaType: "image",
    prompt: "雨夜长街霓虹倒影",
    references: [],
    candidates: [
      {
        version: 1,
        candidate: 1,
        fileName: "shot001_v1_c1.png",
        relativePath: "assets/keyframes/shot001_v1_c1.png",
        fileFound: true,
        selected: false,
        primary: true,
        humanState: "waiting",
        humanStateLabel: "待审核",
        reviewStatusLabel: "待审核",
        knownDefects: [],
      },
      {
        version: 1,
        candidate: 2,
        fileName: "shot001_v1_c2.png",
        relativePath: "assets/keyframes/shot001_v1_c2.png",
        fileFound: true,
        selected: false,
        primary: false,
        humanState: "waiting",
        humanStateLabel: "待审核",
        reviewStatusLabel: "待审核",
        knownDefects: [],
      },
    ],
    ...overrides,
  };
}

function makeReferenceItem(overrides: Record<string, unknown> = {}) {
  return {
    id: "ref-1",
    fileName: "hero-ref.png",
    relativePath: "assets/library/external/hero-ref.png",
    sha256: "a".repeat(64),
    origin: "external",
    mediaKind: "image",
    missingOnDisk: false,
    crops: [],
    usages: [],
    creatorView: {
      title: "主角设定原图",
      originLabel: "外部原图",
      intentLabel: "人物参考",
      usageSummary: "未使用",
    },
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

describe("SW-P0-08 / SW-P0-09 / SW-P0-10 · 暗房按钮语义、弹层焦点闭环与非嵌套明细", () => {
  it("并排对比全屏图标使用 btn-icon-sm 且带 title；CSV 关闭钮带无障碍标签；缺失占位明细点击不打开灯箱", async () => {
    const user = userEvent.setup();
    const missingEntry = makePickingEntry({
      entryKey: "keyframe:shot-missing",
      objectId: "shot-002",
      objectLabel: "热气特写",
      shotId: "shot-002",
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: "missing_c1.png",
          relativePath: "assets/keyframes/missing_c1.png",
          fileFound: false,
          selected: false,
          primary: true,
          humanState: "waiting",
          humanStateLabel: "待审核",
          reviewStatusLabel: "待审核",
          knownDefects: [],
        },
      ],
    });

    const api = routingApiRequest([
      { method: "GET", path: "/api/generation/picking-queue", respond: () => okBody({ items: [missingEntry], counts: { total: 1, unpicked: 1, selected: 0 } }) },
      { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [] }) },
      { method: "GET", path: "/api/generation/ledger", respond: () => okBody(emptyLedger()) },
      {
        method: "GET",
        path: "/api/generation/ledger/export",
        respond: () => okBody({ fileName: "ledger.csv", content: "a,b\n1,2", mimeType: "text/csv" }),
      },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<GenerationPage />);

    // SW-P0-10: 缺失候选点击技术明细 summary 不得触发全屏灯箱
    const missingBox = await screen.findByTestId("gen-hero-missing");
    const summaryEl = missingBox.querySelector("summary");
    expect(summaryEl).not.toBeNull();
    expect(missingBox.closest("button")).toBeNull();
    await user.click(summaryEl!);
    expect(screen.queryByTestId("gen-lightbox")).not.toBeInTheDocument();

    // SW-P0-08: 并排对比模式全屏图标按钮为 btn-icon-sm 且有 title
    await user.click(screen.getByTestId("gen-compare-toggle"));
    const grid = await screen.findByTestId("gen-compare-grid");
    const fullscreenBtn = within(grid).getByRole("button", { name: "全屏查看" });
    expect(fullscreenBtn).toHaveClass("btn-icon-sm");
    expect(fullscreenBtn).toHaveAttribute("title", "全屏查看");

    // SW-P0-08: CSV 回执关闭图标按钮带 aria-label 和 title
    await user.click(screen.getByTestId("gen-inspector-tab-ledger"));
    await user.click(await screen.findByTestId("gen-ledger-export"));
    const csvReceipt = await screen.findByTestId("gen-ledger-csv-receipt");
    const closeCsvBtn = within(csvReceipt).getByRole("button", { name: "关闭导出提示" });
    expect(closeCsvBtn).toHaveAttribute("title", "关闭导出提示");
  });

  it("SW-P0-09: 暗房入库弹窗与灯箱接入 FocusTrapDialog，支持 Esc 与遮罩 mouseDown 关闭并归还焦点", async () => {
    const user = userEvent.setup();
    const entry = makePickingEntry();
    const api = routingApiRequest([
      { method: "GET", path: "/api/generation/picking-queue", respond: () => okBody({ items: [entry], counts: { total: 1, unpicked: 1, selected: 0 } }) },
      { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [] }) },
      { method: "GET", path: "/api/generation/ledger", respond: () => okBody(emptyLedger()) },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<GenerationPage />);
    const ingestTrigger = await screen.findByTestId("gen-ingest-open");
    await user.click(ingestTrigger);

    const ingestDialog = await screen.findByRole("dialog", { name: "导入素材" });
    expect(ingestDialog).toBeInTheDocument();
    // 焦点进入弹窗内
    expect(ingestDialog.contains(document.activeElement)).toBe(true);
    // 按 Esc 关闭后归还焦点
    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("gen-ingest-dialog")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(ingestTrigger);

    // 打开灯箱并用遮罩 mouseDown 关闭
    const lightboxTrigger = screen.getByTestId("gen-open-lightbox");
    await user.click(lightboxTrigger);
    const lightboxBackdrop = await screen.findByRole("dialog", { name: "全屏预览" });
    fireEvent.mouseDown(lightboxBackdrop);
    expect(screen.queryByTestId("gen-lightbox")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(lightboxTrigger);
  });
});

describe("SW-P0-09 / SW-P0-11 / SW-P1-26 / SW-P2-06 · 素材库竞态、取消回退、弹窗内联错误与自由创作轮询", () => {
  it("loadLibrary 忽略过期响应；selectFiles 返回 [] 不误触 fileInput；拖拽失败在页内报 alert", async () => {
    const user = userEvent.setup();
    let resolveSlowAll: ((val: ReturnType<typeof okBody>) => void) | null = null;
    let callIdx = 0;

    const selectFilesMock = vi.fn(async () => [] as string[]);
    const api = routingApiRequest([
      {
        method: "GET",
        path: /^\/api\/project\/references/u,
        respond: (_m, reqPath) => {
          callIdx += 1;
          if (callIdx === 1 && reqPath.includes("filter=all")) {
            return new Promise((resolve) => {
              resolveSlowAll = resolve;
            });
          }
          if (reqPath.includes("filter=missing")) {
            return okBody({
              items: [makeReferenceItem({ id: "ref-missing", missingOnDisk: true, creatorView: { title: "缺失图", originLabel: "外部原图", intentLabel: "未设置", usageSummary: "未使用" } })],
              counts: { all: 1, external: 1, freeform_gen: 0, unreferenced: 1, missing: 1 },
              orphans: [],
            });
          }
          return okBody({
            items: [],
            counts: { all: 0, external: 0, freeform_gen: 0, unreferenced: 0, missing: 0 },
            orphans: [],
          });
        },
      },
      {
        method: "POST",
        path: "/api/project/references/import",
        respond: () => errorBody("import-failed", "图片格式不受支持"),
      },
    ]);
    installDesktopStub({ apiRequest: api, selectFiles: selectFilesMock });

    const { container } = render(<LibraryPage />);
    // 切换至「原图缺失」页签，先发后到的 all 响应不得覆盖 missing 列表
    await user.click(screen.getByRole("tab", { name: /原图缺失/u }));
    expect(await screen.findByText("缺失图")).toBeInTheDocument();

    await act(async () => {
      resolveSlowAll?.(
        okBody({
          items: [makeReferenceItem({ id: "ref-stale", creatorView: { title: "过期旧图", originLabel: "外部原图", intentLabel: "未设置", usageSummary: "未使用" } })],
          counts: { all: 1, external: 1, freeform_gen: 0, unreferenced: 1, missing: 0 },
          orphans: [],
        }),
      );
      await Promise.resolve();
    });
    expect(screen.queryByText("过期旧图")).not.toBeInTheDocument();
    expect(screen.getByText("缺失图")).toBeInTheDocument();

    // SW-P0-11: selectFiles() 取消返回 [] 不得打开隐藏 fileInput
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const clickSpy = vi.spyOn(fileInput, "click");
    await user.click(screen.getByRole("button", { name: "导入参考图片" }));
    expect(selectFilesMock).toHaveBeenCalledOnce();
    expect(clickSpy).not.toHaveBeenCalled();

    // SW-P0-11: drop 导入抛错时捕获得到 alert，而非未处理拒绝
    const badFile = new File(["bad"], "bad.png", { type: "image/png" });
    fireEvent.drop(screen.getByTestId("library-page"), {
      dataTransfer: { files: [badFile] },
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(/读取|失败|不受支持/u);
  });

  it("SW-P0-09 / SW-P1-26 / SW-P2-06: 弹窗支持 Esc/遮罩关闭与内联报错、各筛选空态文案、指派空值禁用、自由创作失败/取消提示", async () => {
    const user = userEvent.setup();
    let taskResponse: Array<Record<string, unknown>> = [
      { id: "task-fail-1", state: "finished", lifecycleState: "failed", result: { ok: false, error: { code: "gen-fail", message: "模型超时" } } },
    ];
    registerUiGenerationExtension({
      id: "libtv",
      displayName: "LibTV",
      renderAction: (props) => (
        <button
          type="button"
          data-testid="mock-freeform-trigger"
          onClick={() => props.onDispatched?.({ taskId: "task-fail-1", providerId: "libtv", accepted: true, message: "ok" })}
        >
          自由创作
        </button>
      ),
    });

    const api = routingApiRequest([
      {
        method: "GET",
        path: /^\/api\/project\/references/u,
        respond: (_m, reqPath) => {
          const mockOrphans = [{ relativePath: "assets/library/references/orphan-1.png", fileName: "orphan-1.png", directory: "references" as const }];
          if (reqPath.includes("filter=all")) {
            return okBody({
              items: [makeReferenceItem()],
              counts: { all: 1, external: 1, freeform_gen: 0, unreferenced: 1, missing: 0 },
              orphans: mockOrphans,
            });
          }
          return okBody({
            items: [],
            counts: { all: 1, external: 1, freeform_gen: 0, unreferenced: 1, missing: 0 },
            orphans: mockOrphans,
          });
        },
      },
      { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: taskResponse }) },
      { method: "POST", path: "/api/project/references/clean-orphans", respond: () => errorBody("readonly-blocked", "清理接口被拒绝") },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<LibraryPage />);
    expect(await screen.findByText("主角设定原图")).toBeInTheDocument();

    // SW-P1-26: 不再存在内联 style.background 阻断悬停态
    expect(screen.getByRole("button", { name: "导入参考图片" }).style.background).toBe("");

    // SW-P2-06: 不同筛选页签显示独立空态文案
    await user.click(screen.getByRole("tab", { name: /自生素材/u }));
    expect(await screen.findByText(/暂无自生素材/u)).toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: /原图缺失/u }));
    expect(await screen.findByText(/暂无缺失原图/u)).toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: /全部/u }));

    // SW-P0-09: 清理弹窗内部展示 role="alert" 且支持 Esc 关闭
    await user.click(screen.getByRole("button", { name: "清理孤立文件" }));
    const cleanDialog = screen.getByRole("dialog", { name: "清理孤图" });
    await user.click(within(cleanDialog).getByRole("button", { name: "清理" }));
    expect(await within(cleanDialog).findByRole("alert")).toHaveTextContent("清理接口被拒绝");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "清理孤图" })).not.toBeInTheDocument();

    // SW-P2-06: 指派弹窗输入为空时禁用「确定」
    await user.click(screen.getByRole("button", { name: "指派" }));
    const assignDialog = screen.getByRole("dialog", { name: "指派用途" });
    const stableInput = assignDialog.querySelector("input[type='text']") as HTMLInputElement;
    await user.clear(stableInput);
    expect(within(assignDialog).getByRole("button", { name: "确定" })).toBeDisabled();
    fireEvent.mouseDown(assignDialog);
    expect(screen.queryByRole("dialog", { name: "指派用途" })).not.toBeInTheDocument();

    // SW-P1-26: 自由创作任务失败时不误报成功，而在页面报 alert
    await user.click(screen.getByTestId("mock-freeform-trigger"));
    expect(await screen.findByRole("alert", {}, { timeout: 3000 })).toHaveTextContent("模型超时");
  });
});

describe("SW-P1-08 · 只读保护模式（GenerationPage / LibraryPage / GenerationDispatchModal）", () => {
  it("readonly 模式下三处均展示只读横幅并禁用写入/派发动作，同时保留浏览与复制", async () => {
    const user = userEvent.setup();
    const entry = makePickingEntry();
    const refItem = makeReferenceItem();
    const api = routingApiRequest([
      { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "readonly", source: "settings", envVar: "AVW_WRITE_MODE" }) },
      { method: "GET", path: "/api/generation/picking-queue", respond: () => okBody({ items: [entry], counts: { total: 1, unpicked: 1, selected: 0 } }) },
      { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [] }) },
      { method: "GET", path: "/api/generation/ledger", respond: () => okBody(emptyLedger()) },
      {
        method: "GET",
        path: /^\/api\/project\/references/u,
        respond: () => okBody({ items: [refItem], counts: { all: 1, external: 1, freeform_gen: 0, unreferenced: 1, missing: 0 }, orphans: [] }),
      },
      {
        method: "GET",
        path: "/api/extensions/generation/status",
        respond: () => okBody({ mounted: true, available: true, providerId: "mock", displayName: "Mock", statusMessage: "就绪" }),
      },
      {
        method: "GET",
        path: "/api/extensions/generation/models",
        respond: () => okBody({ mounted: true, providerId: "mock", modality: "image", items: [{ key: "mock-v1", name: "Mock" }] }),
      },
      {
        method: "POST",
        path: "/api/extensions/generation/quote",
        respond: () => okBody({ mounted: true, supported: true, quoteId: "q1", estimatedCredits: 0, minimumCreditCeiling: 0, creditUnit: "积分", requiresConfirmation: true, model: "mock-v1", message: "ok" }),
      },
    ]);
    installDesktopStub({ apiRequest: api });

    // 1. GenerationPage
    const genView = render(<GenerationPage />);
    expect(await screen.findByTestId("gen-readonly-banner")).toBeInTheDocument();
    expect(screen.getByTestId("gen-ingest-open")).toBeDisabled();
    expect(screen.getByTestId("gen-pick-select")).toBeDisabled();
    expect(screen.getByTestId("gen-review-accepted")).toBeDisabled();
    expect(screen.getByTestId("gen-defect-input")).toBeDisabled();
    expect(screen.getByTestId("gen-open-lightbox")).not.toBeDisabled();
    genView.unmount();

    // 2. LibraryPage
    const libView = render(<LibraryPage />);
    expect(await screen.findByTestId("library-readonly-banner")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "导入参考图片" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "清理孤立文件" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "指派" })).toBeDisabled();
    expect(screen.getByRole("button", { name: /查看大图/u })).not.toBeDisabled();
    libView.unmount();

    // 3. GenerationDispatchModal
    render(
      <>
        <GenerationExtensionHost projectRoot={SUMMARY_FIXTURE.projectRoot} />
        <GenerationExtensionSlot slotId="step4-keyframe" modality="image" targetId="shot-001" prompt="只读可复制提示词" />
      </>,
    );
    await user.click(await screen.findByTestId("gen-ext-trigger-step4-keyframe"));
    expect(await screen.findByTestId("gen-ext-readonly-banner")).toHaveTextContent("只读模式：不可报价与生成");
    expect(screen.getByTestId("gen-ext-prompt-input")).toHaveAttribute("readonly");
    expect(screen.getByTestId("gen-ext-model-select")).toBeDisabled();
    expect(screen.getByTestId("gen-ext-requote-btn")).toBeDisabled();
    expect(screen.getByTestId("gen-ext-quote-credits")).toHaveTextContent("只读模式不可报价");
    expect(screen.getByTestId("gen-ext-confirm-dispatch")).toBeDisabled();
  });
});

describe("SW-P1-03 / SW-P1-07 / SW-P1-23 / SW-P1-25 · 状态同步、跨项目清理与扩展报价恢复", () => {
  it("SW-P1-03: useTrackedTask 在项目切换后丢弃旧项目轮询结果", async () => {
    vi.useFakeTimers();
    let resolveTask: ((val: ReturnType<typeof okBody>) => void) | null = null;
    const api = routingApiRequest([
      {
        method: "GET",
        path: "/api/tasks/t-track-1",
        respond: () => new Promise((resolve) => {
          resolveTask = resolve;
        }),
      },
    ]);
    installDesktopStub({ apiRequest: api });

    const { result } = renderHook(() => useTrackedTask());
    const initial: TaskView = {
      id: "t-track-1",
      type: "generation",
      state: "running",
      flags: [],
      stages: [],
      createdAt: "2026-12-18T00:00:00.000Z",
      updatedAt: "2026-12-18T00:00:00.000Z",
    };

    act(() => {
      result.current.start(initial);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });

    // 在途请求返回前切换项目
    setOpenSummary({ ...SUMMARY_FIXTURE, projectRoot: "E:/夹具/另一个项目", projectName: "另一个项目" });
    await act(async () => {
      resolveTask?.(okBody({ ...initial, state: "finished", progressHint: "旧项目完成" }));
      await Promise.resolve();
    });
    expect(result.current.task?.state).toBe("running");
  });

  it("SW-P1-23: 暗房已选定口径准确、空筛选同步清空主屏、切换候选重置瑕疵草稿与防连点、入库支持手输路径", async () => {
    const user = userEvent.setup();
    const rejectedOnlyEntry = makePickingEntry({
      entryKey: "keyframe:shot-rejected",
      objectId: "shot-002",
      objectLabel: "全淘汰对象",
      shotId: "shot-002",
      needsPick: false,
      allReady: false,
      hasSelection: false,
      candidates: [
        {
          version: 1,
          candidate: 1,
          fileName: "rej.png",
          relativePath: "assets/keyframes/rej.png",
          fileFound: true,
          selected: false,
          primary: false,
          humanState: "rejected",
          humanStateLabel: "不采用",
          reviewStatusLabel: "不采用",
          knownDefects: [],
        },
      ],
    });
    const activeEntry = makePickingEntry();
    let resolveDefect: ((val: ReturnType<typeof okBody>) => void) | null = null;
    let defectCallCount = 0;
    let ingestPayload: Record<string, unknown> | null = null;

    const api = routingApiRequest([
      { method: "GET", path: "/api/generation/picking-queue", respond: () => okBody({ items: [activeEntry, rejectedOnlyEntry], counts: { total: 2, unpicked: 1, selected: 0 } }) },
      { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [] }) },
      { method: "GET", path: "/api/generation/ledger", respond: () => okBody(emptyLedger()) },
      {
        method: "POST",
        path: "/api/media/defects",
        respond: () => {
          defectCallCount += 1;
          return new Promise((resolve) => {
            resolveDefect = resolve;
          });
        },
      },
      {
        method: "POST",
        path: "/api/media/ingest",
        respond: (_m, _p, body) => {
          ingestPayload = body as Record<string, unknown>;
          return okBody({ mode: "files", dryRun: false, importedCount: 1, skippedCount: 0, duplicateCount: 0, reportPath: null });
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<GenerationPage />);
    await screen.findByTestId("gen-stage-title");

    // 1. 「已选定」计数应为 0（全淘汰对象不得被算入已选定），点入后主屏应清空为空态
    const selectedFilterBtn = screen.getByTestId("gen-pick-filter-selected");
    expect(selectedFilterBtn).toHaveTextContent("0");
    await user.click(selectedFilterBtn);
    expect(screen.queryByTestId("gen-stage-title")).not.toBeInTheDocument();
    expect(screen.getByText("暂无待选素材")).toBeInTheDocument();

    // 切回全部待选
    await user.click(screen.getByTestId("gen-pick-filter-all"));
    expect(await screen.findByTestId("gen-stage-title")).toHaveTextContent("开场推门");

    // 2. 切换候选时重置瑕疵输入草稿
    const defectInput = screen.getByTestId("gen-defect-input") as HTMLInputElement;
    await user.type(defectInput, "半截草稿");
    await user.click(within(screen.getByTestId("gen-filmstrip-1-2")).getByRole("button", { name: "预览" }));
    expect(defectInput.value).toBe("");

    // 3. 快速连续按 Enter 不会发出重复瑕疵提交
    await user.type(defectInput, "残影");
    fireEvent.keyDown(defectInput, { key: "Enter" });
    fireEvent.keyDown(defectInput, { key: "Enter" });
    expect(defectCallCount).toBe(1);
    await act(async () => {
      resolveDefect?.(okBody({ identityKey: activeEntry.identityKey, version: 1, candidate: 2, fileName: "shot001_v1_c2.png", knownDefects: ["残影"] }));
      await Promise.resolve();
    });

    // 4. 按文件模式具备文本路径输入框并正常提交
    await user.click(screen.getByTestId("gen-ingest-open"));
    const ingestDialog = await screen.findByTestId("gen-ingest-dialog");
    await user.click(within(ingestDialog).getByRole("tab", { name: "按文件" }));
    await user.type(screen.getByTestId("gen-ingest-file-path-input"), "/ext/manual-frame.png");
    await user.click(screen.getByTestId("gen-ingest-add-file-path"));
    await user.click(screen.getByTestId("gen-ingest-submit"));
    await waitFor(() => expect(ingestPayload).not.toBeNull());
    expect(ingestPayload).toMatchObject({ mode: "files", files: ["/ext/manual-frame.png"] });
  });

  it("SW-P1-07 / SW-P1-25: 切换项目关闭扩展弹窗；即梦首报失败或清空重写后可自动重报；外链确认层级高于扩展遮罩", async () => {
    const user = userEvent.setup();
    let quoteShouldFail = true;
    let quoteCount = 0;

    const api = routingApiRequest([
      {
        method: "GET",
        path: "/api/extensions/generation/status",
        respond: () => okBody({
          mounted: true,
          available: true,
          providerId: "dreamina",
          displayName: "即梦",
          statusMessage: "就绪",
          canvasId: "c1",
          canvasWebUrl: "https://jimeng.jianying.com/canvas/c1",
        }),
      },
      {
        method: "GET",
        path: "/api/extensions/generation/models",
        respond: () => okBody({ mounted: true, providerId: "dreamina", modality: "image", items: [{ key: "seedream_5.5", name: "Seedream 5.5" }] }),
      },
      {
        method: "POST",
        path: "/api/extensions/generation/quote",
        respond: () => {
          quoteCount += 1;
          if (quoteShouldFail) {
            return okBody({ mounted: true, supported: false, message: "暂未登录即梦" });
          }
          return okBody({
            mounted: true,
            supported: true,
            quoteId: `q-${quoteCount}`,
            estimatedCredits: 15,
            minimumCreditCeiling: 20,
            creditUnit: "积分",
            requiresConfirmation: true,
            draftNodeId: `d-${quoteCount}`,
            canvasWebUrl: "https://jimeng.jianying.com/canvas/c1",
            model: "seedream_5.5",
            message: "报价成功",
          });
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });

    const { rerender } = render(
      <>
        <GenerationExtensionHost projectRoot="E:/proj-a" />
        <GenerationExtensionSlot slotId="step2-setting" modality="image" targetId="阿岚" prompt="初始词" />
      </>,
    );

    await user.click(await screen.findByTestId("gen-ext-trigger-step2-setting"));
    expect(await screen.findByTestId("gen-ext-quote-error")).toHaveTextContent("暂未登录即梦");

    // SW-P1-07: 外链确认弹窗使用 z-[90]，不被扩展弹窗 z-75 压住
    await user.click(screen.getByTestId("gen-ext-quote-open-canvas"));
    const extLinkDialog = await screen.findByTestId("gen-ext-external-link-dialog");
    expect(extLinkDialog.className).toContain("z-[90]");
    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("gen-ext-external-link-dialog")).not.toBeInTheDocument();

    // SW-P1-25: 首报失败后修改提示词可再次自动报价；成功后清空提示词再填写也可自动重报
    quoteShouldFail = false;
    await user.type(screen.getByTestId("gen-ext-prompt-input"), "补充词");
    await waitFor(() => expect(screen.getByTestId("gen-ext-quote-credits")).toHaveTextContent("预计消耗：15 积分"));
    const countAfterSuccess = quoteCount;

    await user.clear(screen.getByTestId("gen-ext-prompt-input"));
    await user.type(screen.getByTestId("gen-ext-prompt-input"), "全新提示词");
    await waitFor(() => expect(quoteCount).toBeGreaterThan(countAfterSuccess));

    // SW-P1-25: projectRoot 切换时关闭已打开的扩展弹窗
    rerender(
      <>
        <GenerationExtensionHost projectRoot="E:/proj-b" />
        <GenerationExtensionSlot slotId="step2-setting" modality="image" targetId="阿岚" prompt="初始词" />
      </>,
    );
    expect(screen.queryByTestId("gen-ext-dispatch-modal")).not.toBeInTheDocument();
  });
});
