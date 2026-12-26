// @vitest-environment jsdom
// V4′ 交付页（A 子任务）组件测试：导出门槛四条事实与下一步、导出回执（含未验证徽章/
// 技术明细/下一步）、剪映降级与导出失败的可处理下一步、缺素材与未审试用的定位、
// 「需要重看」只读接线（读取失败只提示不阻塞）、主视图不出现任务 id/绝对路径、项目切换隔离。
// 全部经 window.desktop 桥桩，零真实网络（与 tests/ui/helpers.ts 同款夹具）。
import "@testing-library/jest-dom/vitest";

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { SequencePage } from "../../src/ui/pages/sequence-page.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import type { ExportSummary, SequenceSegmentView, SequenceTableView, TaskStage, TaskView } from "../../src/ui/lib/types.js";
import { SUMMARY_FIXTURE, errorBody, installDesktopStub, okBody, resetUiState } from "./helpers.js";
import { previewFixture } from "./static-preview-fixture.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

type StubBody = ReturnType<typeof okBody>;

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  installZeroExternalProbe();
  resetUiState();
  setOpenSummary(SUMMARY_FIXTURE);
  vi.useFakeTimers();
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: vi.fn(async () => undefined) },
  });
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

/* ------------------------------ 夹具 ------------------------------ */

let seq = 0;
function nextId(): string {
  seq += 1;
  return "e0000000-0000-0000-0000-" + String(seq).padStart(12, "0");
}

/** 视图段构造器（缺省 shot-001 已审可用、4 秒源）。 */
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

/** 缺素材段（没有可用视频）。 */
function missingSegment(): SequenceSegmentView {
  return segmentView({
    order: 2,
    shotId: "shot-002",
    shotKey: "场-001/镜头组-001/镜头-002",
    storyboardIds: [],
    storyboardNames: [],
    selection: {
      status: "missing",
      identity: null,
      fileName: null,
      version: null,
      candidate: null,
      reviewStatus: null,
      fileExists: false,
      durationSeconds: null,
      absolutePath: null,
      effectiveSeconds: null,
    },
  });
}

function viewFixture(segments: SequenceSegmentView[], fileExists = true): SequenceTableView {
  return { fileExists, version: 1, sequenceFingerprint: fileExists ? "a".repeat(64) : null, updatedAt: "2026-10-28T08:00:00.000Z", segments };
}

const EXPORT_STAGES: TaskStage[] = [
  { name: "sequence-snapshot", status: "pending" },
  { name: "media-pack", status: "pending" },
  { name: "jianying-draft", status: "pending" },
];

function exportTaskView(id: string, state: "running" | "finished", overrides: Partial<TaskView> = {}): TaskView {
  return {
    id,
    type: "export",
    state,
    flags: [],
    stages:
      state === "finished"
        ? EXPORT_STAGES.map((stage) => ({ ...stage, status: "done" as const }))
        : EXPORT_STAGES.map((stage, index) => ({ ...stage, status: index === 0 ? ("running" as const) : ("pending" as const) })),
    createdAt: "2026-10-28T08:00:00.000Z",
    updatedAt: "2026-10-28T08:00:00.000Z",
    ...overrides,
  };
}

function exportSummaryFixture(options: { generated?: boolean; segments?: ExportSummary["segments"]; routes?: Array<"cross-platform" | "ffmpeg-mp4" | "jianying-draft"> } = {}): ExportSummary & { routes: Array<"cross-platform" | "ffmpeg-mp4" | "jianying-draft"> } {
  return {
    exportedAt: "2026-10-28T08:01:00.000Z",
    sequenceFingerprint: "a".repeat(64),
    exportDir: "E:/夹具/夹具项目/导出/素材包-20261028-080100-000",
    exportRelPath: "导出/素材包-20261028-080100-000",
    manifestPath: "E:/夹具/夹具项目/导出/素材包-20261028-080100-000/00_素材包清单.md",
    instructionsPath: "E:/夹具/夹具项目/导出/素材包-20261028-080100-000/01_粗剪顺序说明.md",
    routes: options.routes ?? ["cross-platform", "jianying-draft"],
    segments: options.segments ?? { total: 1, copied: 1, missing: 0, unreviewed: 0 },
    totalDurationSeconds: 4,
    jianying:
      options.generated === false
        ? { generated: false, degraded: true, reason: "未找到剪映安装目录（环境变量 AVW_JIANYING_DIR 未设置且常规路径探测失败）。" }
        : {
            generated: true,
            draftDir: "C:/Users/xxx/AppData/Local/JianyingPro/User Data/Projects/com.lveditor.draft/cranefilm-desktop-20261028-080100",
            draftName: "cranefilm-desktop-20261028-080100",
            draftId: "draft-1",
            timelineId: "timeline-1",
          },
  };
}

/** 待重看清单样例（两条；第一条带展示名）。 */
function recheckFixture(): StubBody {
  return okBody({
    derivedAt: "2026-11-01T00:00:00.000Z",
    shots: [
      { shotId: "shot-002", displayName: "热气特写", reasons: [{ kind: "media-marked", label: "人工标记要重看", candidates: [] }] },
      { shotId: "shot-001", reasons: [{ kind: "media-changed", label: "文件已变化", candidates: [] }] },
    ],
  });
}

interface PageOptions {
  sequence?: SequenceTableView;
  roughCutEnabled?: boolean;
  recheck?: () => StubBody;
  exportReply?: () => StubBody;
  finished?: (id: string) => StubBody;
}

/** 桥桩：按端点回答（顺序表 / 预演 / 重看 / 导出 / 任务轮询），任务默认先 running 后 finished。 */
function renderDelivery(options: PageOptions = {}) {
  const sequence = options.sequence ?? viewFixture([segmentView()]);
  const recheckPaths: string[] = [];
  const exportBodies: unknown[] = [];
  let sequenceReads = 0;
  const pollCounts = new Map<string, number>();
  let exportCount = 0;

  const api = vi.fn(async (method: string, path: string, body?: unknown) => {
    if (method === "GET" && path === "/api/project/config") {
      return okBody({
        configPath: "project.config.yaml",
        aspectRatio: "16:9",
        workflowMode: "storyboard-first",
        workflowProfile: "standard",
        keyframeMode: "all",
        roughCutEnabled: options.roughCutEnabled ?? false,
        styleMode: "text",
        imageModel: "lib-image-2.6-s",
        videoModel: "star-video2.5",
        imageSettings: {},
        videoSettings: {},
        availableImageModels: [],
        availableVideoModels: [],
        turnaroundKeepWhiteBg: true,
        pricingUpdatedAt: "2026-12-16",
      });
    }
    if (method === "GET" && path === "/api/sequence") {
      sequenceReads += 1;
      return okBody(sequence);
    }
    if (method === "GET" && path === "/api/project/recheck") {
      recheckPaths.push(path);
      return (options.recheck ?? (() => okBody({ derivedAt: "2026-11-01T00:00:00.000Z", shots: [] })))();
    }
    if (path.startsWith("/api/static-preview")) {
      return okBody(previewFixture([2]));
    }
    if (method === "POST" && path === "/api/export/preflight") {
      return okBody({
        canProceed: true,
        sequenceFingerprint: sequence.sequenceFingerprint ?? null,
        totalUsages: sequence.segments.length,
        missingCount: 0,
        unreviewedCount: 0,
        needsRecheckCount: 0,
        placeholderStillCount: 0,
        intentionalStillCount: 0,
        needsMissingStrategyChoice: false,
        blockers: [],
        warnings: [],
        summary: {
          readyVideoCount: sequence.segments.length,
          stillCount: 0,
          totalDurationSeconds: 4,
          aspectRatio: "16:9",
          fps: 24,
        },
      });
    }
    if (method === "POST" && path === "/api/export") {
      exportBodies.push(body);
      exportCount += 1;
      return (options.exportReply ?? (() => okBody(exportTaskView("export-" + String(exportCount), "running"))))();
    }
    if (method === "GET" && path.startsWith("/api/tasks/")) {
      const id = decodeURIComponent(path.slice("/api/tasks/".length));
      const count = (pollCounts.get(id) ?? 0) + 1;
      pollCounts.set(id, count);
      if (count === 1) return okBody(exportTaskView(id, "running"));
      return (options.finished ?? ((taskId: string) => okBody(exportTaskView(taskId, "finished", { result: { ok: true, data: exportSummaryFixture() } }))))(id);
    }
    return errorBody("unexpected-api", method + " " + path);
  });
  installDesktopStub({ apiRequest: api });
  const mounted = render(<SequencePage loadDocuments={async () => ({ documents: [] })} />);
  return {
    api,
    mounted,
    recheckReads: () => recheckPaths.length,
    exportBodies,
    sequenceReads: () => sequenceReads,
  };
}

async function flush(): Promise<void> {
  await act(async () => {});
  await act(async () => {});
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function setupUser(): ReturnType<typeof userEvent.setup> {
  return userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
}

/** 触发导出并推进到回执（第一次轮询 running，第二次 finished）。 */
async function exportAndSettle(): Promise<void> {
  fireEvent.click(screen.getByTestId("export-trigger"));
  await flush();
  await advance(1000);
  await advance(1000);
  await flush();
}

function mainViewText(): string {
  const clone = document.body.cloneNode(true) as HTMLElement;
  clone.querySelectorAll("details").forEach((node) => node.remove());
  return clone.textContent ?? "";
}

/* ------------------------------ 1. 非阻塞默认导出路线与回执缺口清单 ------------------------------ */

describe("交付页 · 非阻塞导出路线与预检", () => {
  it("默认勾选跨平台交付包与直出 MP4，剪映草稿保持可选，导出入口唯一", async () => {
    renderDelivery();
    await flush();

    expect(screen.getByTestId("route-cross-platform")).toBeChecked();
    expect(screen.getByTestId("route-ffmpeg-mp4")).toBeChecked();
    expect(screen.getByTestId("route-jianying-draft")).not.toBeChecked();
    expect(screen.getAllByTestId("export-trigger")).toHaveLength(1);
    expect(screen.queryByTestId("delivery-gate")).toBeNull();
  });

  it("缺视频片段不阻断导出，导出完成后在回执卡清晰列出缺片与待重看镜头", async () => {
    renderDelivery({
      sequence: viewFixture([segmentView(), missingSegment()]),
      recheck: recheckFixture,
      finished: (taskId) =>
        okBody(
          exportTaskView(taskId, "finished", {
            result: { ok: true, data: exportSummaryFixture({ segments: { total: 2, copied: 1, missing: 1, unreviewed: 0 } }) },
          }),
        ),
    });
    await flush();
    await exportAndSettle();

    const gapList = screen.getByTestId("export-receipt-gap-list");
    expect(gapList).toHaveTextContent("缺片镜头（1）：");
    expect(gapList).toHaveTextContent("待重看（2）：");
    expect(screen.getByRole("button", { name: "去补视频" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "打开目录" })).toBeInTheDocument();
  });
});

/* ------------------------------ 2. 导出回执 ------------------------------ */

describe("交付页 · 导出回执", () => {
  it("导出成功：未验证徽章 + 技术明细含回执 id + 下一步含查看发布物料；主视图不出现任务 id 与绝对路径", async () => {
    const harness = renderDelivery();
    await flush();
    await exportAndSettle();

    // 回执锚点契约：人读材料入口按这个 id 在页内定位（勿改名），可聚焦。
    const receiptEl = screen.getByTestId("export-receipt");
    expect(receiptEl).toHaveAttribute("id", "delivery-export-receipt");
    expect(receiptEl).toHaveAttribute("tabindex", "-1");
    // 剪映已生成时：未验证徽章，文案不暗示已验证/已发布。
    expect(screen.getByTestId("export-jianying-ok")).toHaveTextContent("剪映草稿：");
    expect(screen.getByTestId("export-jianying-unverified")).toHaveTextContent("未验证");
    expect(screen.getByTestId("export-receipt-title")).toHaveTextContent("导出完成");
    // 技术明细默认收起，回执 id 与确认版本指纹只在里面。
    const details = screen.getByText("导出明细").closest("details")!;
    expect(details).not.toHaveAttribute("open");
    const taskId = screen.getByTestId("export-receipt-id").textContent!.split("：")[1]!;
    expect(taskId).toMatch(/^export-\d+$/u);
    expect(screen.getByTestId("export-receipt-version")).toHaveTextContent("a".repeat(64));

    // 下一步：成功时给「去发布」与「复制路径」；点击查看 → 跳转到独立 Step 7 发布物料页。
    const nextSteps = screen.getByTestId("export-next-steps");
    const viewMaterials = within(nextSteps).getByRole("button", { name: "去发布" });
    fireEvent.click(viewMaterials);
    expect(window.location.hash).toBe("#/publish");

    // 主视图（去掉折叠技术区）不出现任务 id、素材包绝对路径。
    const text = mainViewText();
    expect(text).not.toContain(taskId);
    expect(text).not.toContain("E:/夹具");
    expect(text).not.toContain("素材包-20261028-080100-000");
    expect(harness.recheckReads()).toBe(2); // 载入后一次 + 导出 finished 后一次
  });

  it("剪映降级回执：降级说明 + 重新导出按钮，点击重新导出再次触发导出", async () => {
    renderDelivery({
      finished: (id) => okBody(exportTaskView(id, "finished", { result: { ok: true, data: exportSummaryFixture({ generated: false }) } })),
    });
    await flush();
    await exportAndSettle();

    const degraded = screen.getByTestId("export-jianying-degraded");
    expect(degraded).toHaveTextContent("剪映草稿未生成");
    expect(degraded).toHaveTextContent("AVW_JIANYING_DIR");
    expect(screen.getByTestId("export-degraded-reason")).toHaveTextContent("未找到剪映安装目录");

    const nextSteps = screen.getByTestId("export-next-steps");
    expect(within(nextSteps).queryByRole("button", { name: "去审核" })).toBeNull();
    fireEvent.click(within(nextSteps).getByRole("button", { name: "重新导出" }));
    await flush();
    expect(screen.getAllByTestId("export-progress").length).toBeGreaterThanOrEqual(1);
  });

  it("导出失败：可处理错误 + 重试导出 / 查看技术明细 / 回到集中审核；错误码只在技术明细里", async () => {
    renderDelivery({
      finished: (id) =>
        okBody(
          exportTaskView(id, "finished", {
            result: { ok: false, error: { code: "export-empty-sequence", message: "顺序表为空：请先写入片段再导出。" } },
          }),
        ),
    });
    await flush();
    await exportAndSettle();

    const failure = screen.getByTestId("export-failure");
    expect(failure).toHaveTextContent("顺序表为空");
    const failureSteps = screen.getByTestId("export-failure-next-steps");
    expect(within(failureSteps).getByRole("button", { name: "重试导出" })).toBeEnabled();
    const failureDetails = failure.querySelector("details")!;
    expect(failureDetails).not.toHaveAttribute("open");
    expect(mainViewText()).not.toContain("export-empty-sequence");

    fireEvent.click(within(failureSteps).getByRole("button", { name: "技术明细" }));
    expect(failureDetails).toHaveAttribute("open");
    expect(failure).toHaveTextContent("export-empty-sequence");
    // 回执只在成功时出现。
    expect(screen.queryByTestId("export-receipt")).toBeNull();
  });
});

/* ------------------------------ 3. 回执下一步 ------------------------------ */

describe("交付页 · 下一步与需要重看", () => {
  it("缺素材与未审试用：按回执计数给定位与回到审核；定位滚动并聚焦第一条缺素材行", async () => {
    renderDelivery({
      roughCutEnabled: true,
      sequence: viewFixture([segmentView(), missingSegment()]),
      finished: (id) =>
        okBody(exportTaskView(id, "finished", { result: { ok: true, data: exportSummaryFixture({ segments: { total: 2, copied: 1, missing: 1, unreviewed: 1 } }) } })),
    });
    await flush();
    await exportAndSettle();

    const nextSteps = screen.getByTestId("export-next-steps");
    const locate = within(nextSteps).getByRole("button", { name: "定位缺片" });
    fireEvent.click(locate);
    const rows = screen.getAllByTestId("sequence-row");
    expect(rows[0]).not.toHaveAttribute("data-missing");
    expect(rows[1]).toHaveAttribute("data-missing", "true");
    expect(rows[1]).toHaveFocus();

    fireEvent.click(within(nextSteps).getByRole("button", { name: "去审核" }));
    expect(window.location.hash).toBe("#/review");
  });

  it("需要重看：载入后读一次并显示数量与首条镜头名，定位回到集中审核的该镜头", async () => {
    const harness = renderDelivery({ recheck: recheckFixture });
    await flush();

    const recheck = screen.getByTestId("delivery-recheck");
    expect(recheck).toHaveTextContent("2 镜待重看");
    expect(recheck).toHaveTextContent("热气特写");
    expect(harness.recheckReads()).toBe(1);

    fireEvent.click(screen.getByTestId("delivery-recheck-locate"));
    expect(window.location.hash).toBe("#/review?shot=shot-002");
  });

  it("重看清单读取失败：给 role=status 的可处理提示与重试，且不阻塞导出与回执", async () => {
    let fail = true;
    const harness = renderDelivery({
      recheck: () => {
        if (fail) return errorBody("recheck-failed", "待重看清单读取失败");
        return recheckFixture();
      },
    });
    await flush();

    const error = screen.getByTestId("delivery-recheck-error");
    expect(error).toHaveAttribute("role", "status");
    expect(error).toHaveTextContent("重看清单读取失败");
    // 不阻塞导出：导出按钮可用并能拿到回执。
    await exportAndSettle();
    expect(screen.getByTestId("export-receipt")).toBeInTheDocument();
    // 不编造空事实：失败后不显示 0 条。
    expect(screen.queryByTestId("delivery-recheck")).toBeNull();
    expect(screen.getByTestId("delivery-recheck-error")).toBeInTheDocument();

    fail = false;
    fireEvent.click(screen.getByTestId("delivery-recheck-retry"));
    await flush();
    expect(screen.getByTestId("delivery-recheck")).toHaveTextContent("2 镜待重看");
    expect(harness.recheckReads()).toBeGreaterThanOrEqual(2);
  });

  it("有需要重看时回执给「去重看」下一步", async () => {
    renderDelivery({ recheck: recheckFixture });
    await flush();
    await exportAndSettle();
    const nextSteps = screen.getByTestId("export-next-steps");
    fireEvent.click(within(nextSteps).getByRole("button", { name: "去重看" }));
    expect(window.location.hash).toBe("#/review?shot=shot-002");
  });

  it("复制素材包位置：成功给提示；剪贴板不可用时给可处理提示而不抛异常", async () => {
    renderDelivery();
    await flush();
    await exportAndSettle();

    const nextSteps = screen.getByTestId("export-next-steps");
    fireEvent.click(within(nextSteps).getByRole("button", { name: "复制路径" }));
    await flush();
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith("E:/夹具/夹具项目/导出/素材包-20261028-080100-000");
    expect(screen.getByTestId("export-copy-notice")).toHaveTextContent("已复制路径");

    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    fireEvent.click(within(nextSteps).getByRole("button", { name: "复制路径" }));
    await flush();
    expect(screen.getByTestId("export-copy-notice")).toHaveTextContent("复制失败");
  });
});

/* ------------------------------ 4. 项目切换隔离 ------------------------------ */

describe("交付页 · 项目切换隔离", () => {
  it("换成另一个 projectRoot 后重新挂载：不显示上一个项目的导出回执与重看事实", async () => {
    const first = renderDelivery({ recheck: recheckFixture });
    await flush();
    await exportAndSettle();
    expect(screen.getByTestId("export-receipt")).toBeInTheDocument();
    expect(screen.getByTestId("delivery-recheck")).toHaveTextContent("2 镜待重看");

    first.mounted.unmount();
    resetUiState();
    setOpenSummary({ ...SUMMARY_FIXTURE, projectName: "另一个项目", projectRoot: "E:/夹具/另一个项目" });
    renderDelivery();
    await flush();

    expect(screen.queryByTestId("export-receipt")).toBeNull();
    expect(screen.queryByTestId("export-failure")).toBeNull();
    expect(screen.queryByTestId("delivery-recheck")).toBeNull();
    expect(screen.getByTestId("export-trigger")).toBeEnabled();
  });
});
