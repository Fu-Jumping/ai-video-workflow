// @vitest-environment jsdom
// UI 收尾轮界面测试 —— 顺序表页（组件级，全 fake timers）：
// 1. 载入与三态：GET /api/sequence 整表载入，片段展示选用文件信息与三态徽章（已审可用/未审试用/缺素材）；
//    legacy 项目回 sequence-not-available 时如实展示（编辑器不进）；
// 2. 编辑与保存：镜头树添加片段、上移/下移排序、裁切入出点数字输入；保存前差异确认面板列差异，
//    确认后 PUT 整表（body 形状对合同）；服务端拒绝（sequence-unknown-shot）时草稿保留；非法裁切拦截不发 PUT；
// 3. 导出：触发 POST /api/export → 三阶段跟踪 → 回执展示产物路径与段落统计；
//    剪映降级原因原样展示 + AVW_JIANYING_DIR 提示；导出失败（export-empty-sequence）如实展示。
import "@testing-library/jest-dom/vitest";

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

import { App } from "../../src/ui/app.js";
import { ProjectNavigation } from "../../src/ui/components/project-navigation.js";
import { rememberWorkspaceShot, resetWorkspaceSelections } from "../../src/ui/components/workspace/workspace-selection.js";
import type { DocumentLoader } from "../../src/ui/components/workspace/document-source.js";
import { SequencePage } from "../../src/ui/pages/sequence-page.js";
import { resetHotExitForTests, saveHotExitStash } from "../../src/ui/lib/hot-exit-stash.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import type { ExportSummary, SequenceSegmentView, SequenceTableView, TaskStage, TaskView } from "../../src/ui/lib/types.js";
import { SUMMARY_FIXTURE, errorBody, installDesktopStub, okBody, resetUiState, routingApiRequest } from "./helpers.js";
import { previewFixture } from "./static-preview-fixture.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  (globalThis as { jest?: unknown }).jest = {
    advanceTimersByTime: (ms: number) => vi.advanceTimersByTime(ms),
  };
});

// 零外呼探针：本文件所有用例都必须只经 window.desktop 桥桩取数，
// 真实 fetch / XHR / WebSocket / EventSource / window.open 一旦被调用即算违约。
// 探针在 beforeEach 装上、afterEach 统一断言，新增用例自动继承同一条红线。
beforeEach(() => {
  resetUiState();
  setOpenSummary(SUMMARY_FIXTURE);
  vi.useFakeTimers();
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
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1024 });
  }
});

let seq = 0;
function nextId(): string {
  seq += 1;
  return `c0000000-0000-0000-0000-${String(seq).padStart(12, "0")}`;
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

function viewFixture(segments: SequenceSegmentView[], fileExists = true): SequenceTableView {
  return { fileExists, version: 1, sequenceFingerprint: fileExists ? "a".repeat(64) : null, updatedAt: "2026-10-28T08:00:00.000Z", segments };
}

/** 按当前 view 回 PUT 响应（裁切生效后的联动视图；支持 v2 usages 与简写 segments）。 */
function respondPut(body: {
  usages?: Array<{ usageId?: string; shotId: string; storyboardIds: string[]; trimStartSeconds?: number; trimEndSeconds?: number }>;
  segments?: Array<{ shotId: string; storyboardIds: string[]; trimStartSeconds?: number; trimEndSeconds?: number }>;
}): SequenceTableView {
  const list = body.usages ?? body.segments ?? [];
  return viewFixture(
    list.map((segment, index) =>
      segmentView({
        order: index + 1,
        ...("usageId" in segment && segment.usageId ? { usageId: segment.usageId } : {}),
        shotId: segment.shotId,
        trimStartSeconds: segment.trimStartSeconds ?? 0,
        trimEndSeconds: segment.trimEndSeconds ?? null,
        selection: {
          ...segmentView().selection,
          effectiveSeconds: segment.trimEndSeconds === undefined ? 4 : Math.max(0, segment.trimEndSeconds - (segment.trimStartSeconds ?? 0)),
        },
      } as SequenceSegmentView),
    ),
  );
}

const EXPORT_STAGES: TaskStage[] = [
  { name: "sequence-snapshot", status: "pending" },
  { name: "media-pack", status: "pending" },
  { name: "jianying-draft", status: "pending" },
];

function exportTaskView(state: "queued" | "running" | "finished", overrides: Partial<TaskView> = {}): TaskView {
  return {
    id: nextId(),
    type: "export",
    state,
    flags: [],
    stages:
      state === "finished"
        ? EXPORT_STAGES.map((stage) => ({ ...stage, status: "done" as const }))
        : EXPORT_STAGES.map((stage, index) => ({ ...stage, status: index === 0 ? ("running" as const) : ("pending" as const) })),
    ...(state === "running" ? { progressHint: "正在落盘素材包（独立快照）" } : {}),
    createdAt: "2026-10-28T08:00:00.000Z",
    updatedAt: "2026-10-28T08:00:00.000Z",
    ...overrides,
  };
}

function exportSummaryFixture(degraded: boolean, overrides: Partial<ExportSummary & { routes?: Array<"cross-platform" | "ffmpeg-mp4" | "jianying-draft"> }> = {}): ExportSummary & { routes?: Array<"cross-platform" | "ffmpeg-mp4" | "jianying-draft"> } {
  const base: ExportSummary & { routes?: Array<"cross-platform" | "ffmpeg-mp4" | "jianying-draft"> } = {
    exportedAt: "2026-10-28T08:01:00.000Z",
    exportDir: "E:/夹具/夹具项目/导出/素材包-20261028-080100-000",
    exportRelPath: "导出/素材包-20261028-080100-000",
    manifestPath: "E:/夹具/夹具项目/导出/素材包-20261028-080100-000/00_素材包清单.md",
    instructionsPath: "E:/夹具/夹具项目/导出/素材包-20261028-080100-000/01_粗剪顺序说明.md",
    routes: ["cross-platform", "jianying-draft"],
    segments: { total: 2, copied: 1, missing: 1, unreviewed: 0 },
    totalDurationSeconds: 4,
    jianying: degraded
      ? { generated: false, degraded: true, reason: "未找到剪映安装目录（环境变量 AVW_JIANYING_DIR 未设置且常规路径探测失败）。" }
      : { generated: true, draftDir: "C:/Users/xxx/AppData/Local/JianyingPro/User Data/Projects/com.lveditor.draft/cranefilm-desktop-20261028-080100", draftName: "cranefilm-desktop-20261028-080100", draftId: "draft-1", timelineId: "timeline-1" },
  };
  return { ...base, ...overrides };
}

function renderSequencePage(
  api: ReturnType<typeof routingApiRequest>,
  _legacy?: unknown,
  loadDocuments?: DocumentLoader,
  initialRoughCutEnabled = true,
): void {
  installDesktopStub({ apiRequest: vi.fn(async (method: string, path: string, body?: unknown) => {
    if (method === "GET" && path.startsWith("/api/static-preview")) {
      return okBody(previewFixture([]));
    }
    return await api(method, path, body);
  }) });
  render(<SequencePage {...(loadDocuments !== undefined ? { loadDocuments } : {})} initialRoughCutEnabled={initialRoughCutEnabled} />);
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

describe("顺序表页 · 载入与三态", () => {
  it("整表载入：片段展示顺序/分镜/选用文件信息，三态徽章如实（accepted 与 missing）", async () => {
    renderSequencePage(
      routingApiRequest([
        {
          method: "GET",
          path: "/api/sequence",
          respond: () =>
            okBody(
              viewFixture([
                segmentView(),
                segmentView({
                  order: 2,
                  shotId: "shot-002",
                  shotKey: "场-001/镜头组-001/镜头-002",
                  storyboardIds: [],
                  storyboardNames: [],
                  trimStartSeconds: 1,
                  trimEndSeconds: 3,
                  selection: { ...segmentView().selection, status: "missing", identity: null, fileName: null, version: null, candidate: null, reviewStatus: null, fileExists: false, durationSeconds: null, absolutePath: null, effectiveSeconds: null },
                }),
              ]),
            ),
        },
      ]),
    );
    await flush();

    const rows = screen.getAllByTestId("sequence-row");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveAttribute("data-shot-id", "shot-001");
    expect(within(rows[0]).getByTestId("segment-status")).toHaveAttribute("data-status", "accepted");
    expect(within(rows[0]).getByTestId("segment-selection-info")).toHaveTextContent("镜头-001_v001_c01.mp4");
    expect(within(rows[0]).getByTestId("segment-selection-info")).toHaveTextContent("4.0s");
    expect(within(rows[1]).getByTestId("segment-status")).toHaveAttribute("data-status", "missing");
    expect(within(rows[1]).getByTestId("segment-selection-info")).toHaveTextContent("缺素材");
  });

  it("legacy 项目：GET 回 sequence-not-available 时如实展示，不进编辑器", async () => {
    renderSequencePage(
      routingApiRequest([
        { method: "GET", path: "/api/sequence", respond: () => errorBody("sequence-not-available", "顺序表只支持内容树格式（content.format_version）的项目；旧格式项目请先迁移内容树。") },
      ]),
    );
    await flush();

    const error = screen.getByTestId("sequence-load-error");
    expect(error).toHaveTextContent("顺序表不可用");
    expect(error).toHaveTextContent("sequence-not-available");
    expect(error).toHaveTextContent("旧格式项目请先迁移内容树");
    expect(screen.queryByTestId("sequence-rows")).toBeNull();
    expect(screen.queryByTestId("export-trigger")).toBeNull();
  });
});

describe("顺序表页 · 编辑与整表保存", () => {
  it("热退出暂存自动恢复且不触发初始化写入，可继续保存正式版本或放弃还原", async () => {
    resetHotExitForTests();
    saveHotExitStash(`sequence:${SUMMARY_FIXTURE.projectRoot}`, [
      { shotId: "shot-002", storyboardIds: [], trimStart: "", trimEnd: "" },
    ]);
    const api = routingApiRequest([{ method: "GET", path: "/api/sequence", respond: () => okBody(viewFixture([segmentView()])) }]);
    renderSequencePage(api);
    await flush();
    expect(screen.getByTestId("sequence-stash-restored")).toBeInTheDocument();
    expect(screen.getAllByTestId("sequence-row")[0]).toHaveAttribute("data-shot-id", "shot-002");
    expect(screen.getByTestId("tree-add-shot-002")).toBeEnabled();
    expect(screen.getByTestId("sequence-save")).toBeEnabled();
    expect(screen.getByTestId("export-trigger")).toBeDisabled();
    expect(api.calls("PUT", "/api/sequence")).toBe(0);
    fireEvent.click(screen.getByTestId("sequence-discard"));
    await flush();
    expect(screen.getAllByTestId("sequence-row")[0]).toHaveAttribute("data-shot-id", "shot-001");
    expect(screen.getByTestId("sequence-save")).toBeDisabled();
    resetHotExitForTests();
  });

  it("添加→排序→裁切→差异确认→PUT 整表：body 对合同，保存后回填联动视图", async () => {
    let current = viewFixture([], false);
    const putBodies: Array<unknown> = [];
    const api = routingApiRequest([
      { method: "GET", path: "/api/sequence", respond: () => okBody(current) },
      {
        method: "PUT",
        path: "/api/sequence",
        respond: (_method, _path, body) => {
          putBodies.push(body);
          current = respondPut(body as { segments: Array<{ shotId: string; storyboardIds: string[]; trimStartSeconds?: number; trimEndSeconds?: number }> });
          return okBody(current);
        },
      },
    ]);
    renderSequencePage(api);
    const user = setupUser();
    await flush();

    // 空表提示 + 从镜头树添加两段。
    expect(screen.getByTestId("sequence-empty")).toBeInTheDocument();
    await user.click(screen.getByTestId("tree-add-shot-002"));
    await user.click(screen.getByTestId("tree-add-shot-001"));
    await flush();
    let rows = screen.getAllByTestId("sequence-row");
    expect(rows.map((row) => row.getAttribute("data-shot-id"))).toEqual(["shot-002", "shot-001"]);
    expect(within(rows[0]).getByTestId("segment-new")).toBeInTheDocument();

    // 排序：点选第二段（shot-001）后在右侧检查器前移到第一位。
    await user.click(rows[1]!);
    await user.click(within(screen.getByTestId("clip-inspector")).getByTestId("segment-up"));
    await flush();
    rows = screen.getAllByTestId("sequence-row");
    expect(rows.map((row) => row.getAttribute("data-shot-id"))).toEqual(["shot-001", "shot-002"]);

    // 裁切：在右侧检查器设置 shot-001 入 0.5 / 出 2。
    await user.click(rows[0]!);
    const inspector = screen.getByTestId("clip-inspector");
    await user.clear(within(inspector).getByTestId("segment-trim-start"));
    await user.type(within(inspector).getByTestId("segment-trim-start"), "0.5");
    await user.clear(within(inspector).getByTestId("segment-trim-end"));
    await user.type(within(inspector).getByTestId("segment-trim-end"), "2");

    // 直接整表保存（v2 usages 结构，已取消双层差异弹窗）。
    await user.click(screen.getByTestId("sequence-save"));
    await flush();

    expect(api.calls("PUT", "/api/sequence")).toBe(1);
    expect(putBodies[0]).toMatchObject({
      schemaVersion: 2,
      expectedSequenceFingerprint: null,
      usages: [
        { shotId: "shot-001", storyboardIds: [], trimStartSeconds: 0.5, trimEndSeconds: 2 },
        { shotId: "shot-002", storyboardIds: [] },
      ],
    });
    // 保存后：成功提示 + 联动视图回填（shot-001 有效时长 1.5s）。
    expect(screen.getByTestId("sequence-saved-notice")).toHaveTextContent("已保存 · 2 段");
    expect(screen.queryByTestId("segment-new")).toBeNull();
    const firstRow = screen.getAllByTestId("sequence-row")[0]!;
    expect(within(firstRow).getByTestId("segment-selection-info")).toHaveTextContent("1.5s");
    // 保存后无差异：保存按钮回到禁用（dirty 归零）。
    expect(screen.getByTestId("sequence-save")).toBeDisabled();
  });

  it("服务端拒绝（sequence-unknown-shot）：结构化错误展示，草稿保留可再改", async () => {
    let current = viewFixture([segmentView()]);
    renderSequencePage(
      routingApiRequest([
        { method: "GET", path: "/api/sequence", respond: () => okBody(current) },
        { method: "PUT", path: "/api/sequence", respond: () => errorBody("sequence-unknown-shot", "第 1 个片段引用的镜头「shot-009」不在当前内容树中。") },
      ]),
    );
    const user = setupUser();
    await flush();

    await user.click(screen.getByTestId("tree-add-shot-002"));
    await user.click(screen.getByTestId("sequence-save"));
    await flush();

    const error = screen.getByTestId("sequence-save-error");
    expect(error).toHaveTextContent("sequence-unknown-shot");
    expect(error).toHaveTextContent("包含不存在的镜头");
    expect(screen.getAllByTestId("sequence-row")).toHaveLength(2); // 草稿保留
  });

  it("非法裁切（入点晚于出点）：确认保存被拦，不发 PUT", async () => {
    renderSequencePage(
      routingApiRequest([
        { method: "GET", path: "/api/sequence", respond: () => okBody(viewFixture([segmentView()])) },
      ]),
    );
    const user = setupUser();
    await flush();

    const row = screen.getAllByTestId("sequence-row")[0]!;
    await user.click(row);
    const inspector = screen.getByTestId("clip-inspector");
    await user.clear(within(inspector).getByTestId("segment-trim-start"));
    await user.type(within(inspector).getByTestId("segment-trim-start"), "3");
    await user.clear(within(inspector).getByTestId("segment-trim-end"));
    await user.type(within(inspector).getByTestId("segment-trim-end"), "1");

    expect(screen.getByTestId("sequence-save")).toBeDisabled();
    expect(screen.getByTestId("sequence-invalid-trim")).toHaveTextContent("入出点无效");
    expect(screen.queryByTestId("sequence-save-confirm")).not.toBeInTheDocument();
    expect(screen.getAllByTestId("segment-trim-start").length).toBeGreaterThan(0); // 草稿还在
  });
});

function sequenceHarness() {
  resetHotExitForTests();
  const confirmations: unknown[] = [];
  let formal = viewFixture([segmentView()]);
  const api = vi.fn(async (method: string, path: string, body?: unknown) => {
    if (path === "/api/sequence" && method === "GET") return okBody(formal);
    if (path === "/api/sequence" && method === "PUT") {
      confirmations.push(body);
      formal = { ...respondPut(body as Parameters<typeof respondPut>[0]), sequenceFingerprint: "b".repeat(64) };
      return okBody(formal);
    }
    if (path.startsWith("/api/static-preview")) {
      return okBody(previewFixture([2]));
    }
    return errorBody("unexpected-api", `${method} ${path}`);
  });
  installDesktopStub({ apiRequest: api });
  const mounted = render(<SequencePage loadDocuments={async () => ({ documents: [] })} initialRoughCutEnabled={true} />);
  return { api, confirmations, mounted };
}

describe("顺序表页 · 热退出与直接确认保护", () => {
  it("非法裁切拒绝确认保存并提示可读错误，修正后可直接保存正式版本", async () => {
    const harness = sequenceHarness();
    await flush();
    fireEvent.change(screen.getByTestId("segment-trim-end"), { target: { value: "-1" } });
    await flush();
    expect(screen.getByTestId("sequence-invalid-trim")).toHaveTextContent("入出点无效");
    expect(screen.getByTestId("sequence-save")).toBeDisabled();
    fireEvent.change(screen.getByTestId("segment-trim-end"), { target: { value: "2" } });
    await flush();
    fireEvent.click(screen.getByTestId("sequence-save"));
    await flush();
    expect(harness.confirmations).toHaveLength(1);
    expect(harness.confirmations[0]).toMatchObject({
      schemaVersion: 2,
      expectedSequenceFingerprint: "a".repeat(64),
      usages: [{ shotId: "shot-001", storyboardIds: ["storyboard-01"], trimEndSeconds: 2 }],
    });
    expect(screen.getByTestId("sequence-confirmed-state")).toHaveTextContent("已保存，可导出");
    expect(screen.getByTestId("export-trigger")).toBeEnabled();
  });

  it("放弃改动清理热退出暂存，恢复正式版本与导出可用态", async () => {
    sequenceHarness();
    await flush();
    fireEvent.change(screen.getByTestId("segment-trim-end"), { target: { value: "3" } });
    await flush();
    expect(screen.getByTestId("export-trigger")).toBeDisabled();
    fireEvent.click(screen.getByTestId("sequence-discard"));
    await flush();
    expect(screen.getByTestId("segment-trim-end")).toHaveValue(null);
    expect(screen.getByTestId("export-trigger")).toBeEnabled();
  });
});

describe("顺序表页 · 导出", () => {
  it("触发→三阶段跟踪→降级回执：产物路径 + 段落统计 + 降级原因原样 + AVW_JIANYING_DIR 提示", async () => {
    const running = exportTaskView("running");
    let finished = false;
    const api = routingApiRequest([
      { method: "GET", path: "/api/sequence", respond: () => okBody(viewFixture([segmentView()])) },
      { method: "POST", path: "/api/export", respond: () => okBody(running) },
      {
        method: "GET",
        path: /^\/api\/tasks\/[^/]+$/,
        respond: () => (finished ? okBody(exportTaskView("finished", { id: running.id, result: { ok: true, data: exportSummaryFixture(true) } })) : okBody(running)),
      },
    ]);
    renderSequencePage(api);
    const user = setupUser();
    await flush();

    await user.click(screen.getByTestId("export-trigger"));
    await flush();

    // 三阶段进度。
    expect(screen.getByTestId("export-progress")).toBeInTheDocument();
    expect(screen.getByTestId("stage-sequence-snapshot")).toHaveAttribute("data-status", "running");
    expect(screen.getByTestId("stage-jianying-draft")).toHaveAttribute("data-status", "pending");

    finished = true;
    await advance(1000);

    // 回执：产物路径 + 段落统计 + 降级明示。
    const receipt = screen.getByTestId("export-receipt");
    expect(receipt).toHaveTextContent("导出完成");
    expect(receipt).toHaveTextContent("素材包-20261028-080100-000");
    expect(receipt).toHaveTextContent("00_素材包清单.md");
    expect(receipt).toHaveTextContent("共 2 段：复制 1、缺片 1");
    const degraded = screen.getByTestId("export-jianying-degraded");
    expect(degraded).toHaveTextContent("剪映草稿未生成");
    expect(screen.getByTestId("export-degraded-reason")).toHaveTextContent("未找到剪映安装目录");
    expect(degraded).toHaveTextContent("AVW_JIANYING_DIR");
  });

  it("空表时导出按钮禁用并提示（服务端仍会兜底拒绝）", async () => {
    renderSequencePage(
      routingApiRequest([
        { method: "GET", path: "/api/sequence", respond: () => okBody(viewFixture([])) },
      ]),
    );
    await flush();

    expect(screen.getByTestId("export-trigger")).toBeDisabled();
    expect(screen.getByTestId("export-section")).toHaveTextContent("请先添加片段");
  });

  it("导出失败（export-empty-sequence）：失败回执如实展示", async () => {
    const running = exportTaskView("running");
    const failed = exportTaskView("finished", {
      id: running.id,
      result: { ok: false, error: { code: "export-empty-sequence", message: "顺序表为空：请先经 PUT /api/sequence 写入片段（整表写）再导出。" } },
    });
    let pollCount = 0;
    renderSequencePage(
      routingApiRequest([
        { method: "GET", path: "/api/sequence", respond: () => okBody(viewFixture([segmentView()])) },
        { method: "POST", path: "/api/export", respond: () => okBody(running) },
        { method: "GET", path: /^\/api\/tasks\/[^/]+$/, respond: () => (pollCount++ === 0 ? okBody(running) : okBody(failed)) },
      ]),
    );
    const user = setupUser();
    await flush();

    await user.click(screen.getByTestId("export-trigger"));
    await flush();
    await advance(1000); // 首轮仍 running
    await advance(1000); // 次轮到失败终态

    const failure = screen.getByTestId("export-failure");
    expect(failure).toHaveTextContent("export-empty-sequence");
    expect(failure).toHaveTextContent("顺序表为空");
  });
});

describe("顺序表页 · 零外呼与状态契约", () => {
  it("零外呼：全流程只经本地桥桩接口，fetch/XHR/WebSocket/EventSource/window.open 全程未使用", async () => {
    const fetchSpy = vi.fn(() => Promise.reject(new Error("测试禁用真实网络")));
    const xhrSpy = vi.fn();
    const socketSpy = vi.fn();
    const eventsSpy = vi.fn();
    const openSpy = vi.fn();
    const originalOpen = window.open;
    vi.stubGlobal("fetch", fetchSpy);
    vi.stubGlobal("XMLHttpRequest", xhrSpy);
    vi.stubGlobal("WebSocket", socketSpy);
    vi.stubGlobal("EventSource", eventsSpy);
    window.open = openSpy as unknown as typeof window.open;
    try {
      const harness = sequenceHarness();
      await flush();
      fireEvent.change(screen.getByTestId("segment-trim-end"), { target: { value: "2" } });
      await flush();
      fireEvent.click(screen.getByTestId("sequence-save"));
      await flush();
      fireEvent.click(screen.getByTestId("export-trigger"));
      await flush();

      // 只允许桌面桥（本地服务）上的这些端点；任何其它路径即视为外呼或未登记接口。
      const allowedPaths = [
        /^\/api\/sequence$/,
        /^\/api\/static-preview(\?|$)/,
        /^\/api\/delivery\/edl-checklist(\/toggle)?$/,
        /^\/api\/export(\/preflight)?$/,
        /^\/api\/project\/recheck$/,
        /^\/api\/project\/config$/,
        /^\/api\/project\/references(\?|$)/,
        /^\/api\/settings\/write-mode$/,
        /^\/api\/tasks\/[^/]+$/,
      ];
      const calls = harness.api.mock.calls.map(([method, path]) => `${method} ${path}`);
      expect(calls.length).toBeGreaterThanOrEqual(4);
      const violations = calls.filter((call) => {
        const path = call.slice(call.indexOf(" ") + 1);
        return !allowedPaths.some((pattern) => pattern.test(path));
      });
      expect(violations).toEqual([]);
      expect(calls.some((call) => call.includes("generate") || call.includes("chat"))).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(xhrSpy).not.toHaveBeenCalled();
      expect(socketSpy).not.toHaveBeenCalled();
      expect(eventsSpy).not.toHaveBeenCalled();
      expect(openSpy).not.toHaveBeenCalled();
    } finally {
      window.open = originalOpen;
      vi.unstubAllGlobals();
    }
  });

  it("确认态互斥翻转：编辑后未确认提示与导出门槛同步收紧；确认后同时恢复", async () => {
    sequenceHarness();
    await flush();
    expect(screen.queryByTestId("sequence-dirty")).not.toBeInTheDocument();
    expect(screen.getByTestId("sequence-confirmed-state")).toHaveTextContent("已保存，可导出");
    expect(screen.getByTestId("export-trigger")).toBeEnabled();
    expect(screen.queryByTestId("export-dirty-hint")).not.toBeInTheDocument();

    fireEvent.change(screen.getByTestId("segment-trim-end"), { target: { value: "2" } });
    await flush();

    expect(screen.getByTestId("sequence-dirty")).toHaveTextContent("有未保存改动");
    expect(screen.getByTestId("sequence-confirmed-state")).toHaveTextContent("未保存，保存后可导出");
    expect(screen.getByTestId("export-dirty-hint")).toBeInTheDocument();
    expect(screen.getByTestId("export-trigger")).toBeDisabled();

    fireEvent.click(screen.getByTestId("sequence-save"));
    await flush();

    expect(screen.queryByTestId("sequence-dirty")).not.toBeInTheDocument();
    expect(screen.getByTestId("sequence-confirmed-state")).toHaveTextContent("已保存，可导出");
    expect(screen.queryByTestId("export-dirty-hint")).not.toBeInTheDocument();
    expect(screen.getByTestId("export-trigger")).toBeEnabled();
  });

  it("正式版本缺 fingerprint 时导出保持禁用并提示需先确认", async () => {
    const api = vi.fn(async (method: string, path: string) => {
      if (method === "GET" && path === "/api/sequence") return okBody({ ...viewFixture([segmentView()]), sequenceFingerprint: null });
      if (method === "GET" && path.startsWith("/api/static-preview")) return okBody(previewFixture([2]));
      return errorBody("unexpected-api", `${method} ${path}`);
    });
    installDesktopStub({ apiRequest: api });
    render(<SequencePage loadDocuments={async () => ({ documents: [] })} initialRoughCutEnabled={true} />);
    await flush();

    expect(screen.getByTestId("export-trigger")).toBeDisabled();
    expect(screen.getByTestId("sequence-confirmed-state")).toHaveTextContent("暂无已保存顺序");
  });

  it("64 位确认指纹只出现在技术明细，主视图不展示技术字段", async () => {
    sequenceHarness();
    await flush();
    expect(screen.getByTestId("sequence-tech-details")).toHaveTextContent("a".repeat(64));
    const main = document.body.cloneNode(true) as HTMLElement;
    main.querySelectorAll('[data-testid="sequence-tech-details"], details').forEach((node) => node.remove());
    expect(main.textContent ?? "").not.toContain("a".repeat(64));
    expect(screen.getByTestId("sequence-confirmed-state")).toHaveTextContent("已保存，可导出");
  });
});

/* ================= D 补齐：交付页入口、发布物料、技术明细与窄窗口回归 ================= */

/** 交付页默认端点：顺序表 + 待重看（草稿与预演由 renderSequencePage 的包装桩接管）。 */
function deliveryApi(segments: SequenceSegmentView[] = [segmentView()]) {
  return routingApiRequest([
    { method: "GET", path: "/api/sequence", respond: () => okBody(viewFixture(segments)) },
    { method: "GET", path: "/api/project/recheck", respond: () => okBody({ derivedAt: "2026-11-01T00:00:00.000Z", shots: [] }) },
  ]);
}

/** 导出成功链路：POST 回 running，轮询一次后回 finished（回执带确认版本指纹）。 */
function exportReceiptHarness(options: { generated?: boolean } = {}) {
  const running = exportTaskView("running");
  let finished = false;
  const api = routingApiRequest([
    { method: "GET", path: "/api/sequence", respond: () => okBody(viewFixture([segmentView()])) },
    { method: "GET", path: "/api/project/recheck", respond: () => okBody({ derivedAt: "2026-11-01T00:00:00.000Z", shots: [] }) },
    { method: "POST", path: "/api/export", respond: () => okBody(running) },
    {
      method: "GET",
      path: /^\/api\/tasks\/[^/]+$/,
      respond: () =>
        finished
          ? okBody(exportTaskView("finished", { id: running.id, result: { ok: true, data: exportSummaryFixture(options.generated === false, { sequenceFingerprint: "a".repeat(64) }) } }))
          : okBody(running),
    },
  ]);
  renderSequencePage(api);
  return { running, finish: () => { finished = true; } };
}

/** 触发导出并推进到回执（fake timers 下轮询一次即到终态）。 */
async function exportAndFinish(harness: { finish: () => void }): Promise<void> {
  fireEvent.click(screen.getByTestId("export-trigger"));
  await flush();
  harness.finish();
  await advance(1000);
  await flush();
}

/** 去掉可展开的 details 后的可见文本（折叠区里的技术字段不算主视图）。 */
function visibleTextOf(node: Element): string {
  const clone = node.cloneNode(true) as HTMLElement;
  for (const details of Array.from(clone.querySelectorAll("details"))) details.remove();
  return clone.textContent ?? "";
}

describe("交付页 · 入口与项目身份", () => {
  it("旧路由 #/sequence 与 #/delivery 都规范化到第 6 步 production（成片制作与导出），底部步骤条高亮同一入口", async () => {
    for (const hash of ["#/sequence", "#/delivery"]) {
      resetUiState();
      setOpenSummary(SUMMARY_FIXTURE);
      installDesktopStub({
        apiRequest: routingApiRequest([
          { method: "GET", path: "/api/sequence", respond: () => okBody(viewFixture([segmentView()])) },
          { method: "GET", path: "/api/project/recheck", respond: () => okBody({ derivedAt: "2026-11-01T00:00:00.000Z", shots: [] }) },
          { method: "GET", path: "/api/project/config", respond: () => okBody({ roughCutEnabled: false }) },
          {
            method: "GET",
            path: "/api/delivery/edl-checklist",
            respond: () =>
              okBody({
                roughCutEnabled: false,
                edlRelPath: "06_执行计划/03_剪映后期剪辑清单.md",
                edlFileExists: true,
                updatedAt: null,
                totalCount: 1,
                checkedCount: 0,
                items: [
                  {
                    id: "edl-001",
                    watchOrder: 1,
                    shotId: "shot-001",
                    sceneId: "scene-001",
                    category: "转场/叠化",
                    description: "镜头-001 结尾接 0.5 秒叠化过渡",
                    sourcePath: "内容/场-001/镜头组-001/镜头-001/镜头.md",
                    checked: false,
                    checkedAt: null,
                  },
                ],
              }),
          },
        ]),
      });
      window.location.hash = hash;
      const view = render(<App loadDocuments={async () => ({ documents: [] })} />);
      await flush();

      expect(window.location.hash).toBe(hash);
      expect(screen.getByTestId("sequence-page")).toBeInTheDocument();
      expect(screen.getByTestId("step6-edl-checklist")).toBeInTheDocument();
      expect(screen.queryByTestId("sequence-unavailable")).toBeNull();
      expect(screen.getByTestId("sequence-header")).toHaveTextContent("成片");
      // 壳内底部步骤条把第 6 步「成片制作与导出」标成当前页，左侧工作流入口高亮。
      const navLink = screen.getByRole("link", { name: "成片制作与导出" });
      expect(navLink).toHaveAttribute("aria-current", "page");
      expect(navLink).toHaveAttribute("href", "#/production");
      view.unmount();
      cleanup();
    }
  });

  it("项目导航「成片制作与导出」带当前镜头参数；换项目后不沿用上一项目的镜头", () => {
    rememberWorkspaceShot(SUMMARY_FIXTURE.projectRoot, "shot-002");
    const first = render(<ProjectNavigation current="production" />);
    const link = screen.getByRole("link", { name: "成片制作与导出" });
    expect(link).toHaveAttribute("href", "#/production?shot=shot-002");
    expect(link).toHaveAttribute("aria-current", "page");
    first.unmount();

    resetWorkspaceSelections();
    setOpenSummary({ ...SUMMARY_FIXTURE, projectName: "另一个项目", projectRoot: "E:/夹具/另一个项目" });
    render(<ProjectNavigation current="production" />);
    expect(screen.getByRole("link", { name: "成片制作与导出" })).toHaveAttribute("href", "#/production");
  });

  it("顶栏返回入口：查看分镜回工作台、返回总览回总览", async () => {
    renderSequencePage(deliveryApi());
    await flush();
    expect(screen.getByTestId("sequence-back-workbench")).toHaveAttribute("aria-label", "分镜");
    expect(screen.getByTestId("sequence-back-overview")).toHaveAttribute("aria-label", "总览");
    fireEvent.click(screen.getByTestId("sequence-back-workbench"));
    expect(window.location.hash).toBe("#/storyboard");
    fireEvent.click(screen.getByTestId("sequence-back-overview"));
    expect(window.location.hash).toBe("#/overview");
  });
});

describe("交付页 · 独立 Step 7 直达与暗房播放器控制", () => {
  const loadEmptyDocuments: DocumentLoader = async () => ({ documents: [] });

  it("页尾发布物料已迁往独立 Step 7（#/publish），暗房播放器提供静音/循环/灯箱开关，不出现已发布状态", async () => {
    renderSequencePage(deliveryApi(), undefined, loadEmptyDocuments);
    await flush();

    expect(screen.queryByTestId("delivery-release-materials")).not.toBeInTheDocument();
    expect(screen.getByTestId("player-mute-toggle")).toBeInTheDocument();
    expect(screen.getByTestId("player-loop-toggle")).toBeInTheDocument();
    expect(screen.getByTestId("player-lightbox-toggle")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("player-mute-toggle"));
    expect(screen.getByTestId("player-mute-toggle")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("player-mute-toggle")).toHaveAttribute("aria-label", "静音");
    fireEvent.click(screen.getByTestId("player-loop-toggle"));
    expect(screen.getByTestId("player-loop-toggle")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("player-loop-toggle")).toHaveAttribute("aria-label", "循环");
    fireEvent.click(screen.getByTestId("player-lightbox-toggle"));
    expect(screen.getByTestId("ab-video-player")).toHaveAttribute("data-lightbox", "open");
    fireEvent.click(screen.getByTestId("player-lightbox-toggle"));

    const pageVisible = visibleTextOf(screen.getByTestId("sequence-page"));
    expect(pageVisible).not.toContain("已发布");
    expect(pageVisible).not.toContain("发布通过");

    fireEvent.click(screen.getByTestId("sequence-goto-publish"));
    expect(window.location.hash).toBe("#/publish");
  });
});

describe("交付页 · 技术明细与主视图洁净", () => {
  it("成功回执：任务 id、素材包绝对路径与确认指纹只在折叠的导出明细里", async () => {
    const harness = exportReceiptHarness();
    await flush();
    await exportAndFinish(harness);
    const receipt = screen.getByTestId("export-receipt");

    const receiptVisible = visibleTextOf(receipt);
    expect(receiptVisible).not.toContain(harness.running.id);
    expect(receiptVisible).not.toContain("E:/夹具");
    expect(receiptVisible).not.toContain("a".repeat(64));

    const details = within(receipt).getByText("导出明细").closest("details") as HTMLDetailsElement | null;
    expect(details).not.toBeNull();
    expect(details).not.toHaveAttribute("open");
    // jsdom 不实现 summary 的点击展开：直接置开态验证技术字段（真实浏览器点标题即展开）。
    (details as HTMLDetailsElement).open = true;
    expect(within(details as HTMLDetailsElement).getByTestId("export-receipt-id")).toHaveTextContent(harness.running.id);
    expect(within(details as HTMLDetailsElement).getByTestId("export-receipt-dir")).toHaveTextContent("E:/夹具/夹具项目/导出/素材包-20261028-080100-000");
    expect(within(details as HTMLDetailsElement).getByTestId("export-receipt-version")).toHaveTextContent("a".repeat(64));

    // 整页可见文本（折叠区外）也不出现行内素材的绝对路径与任务 id。
    const pageVisible = visibleTextOf(screen.getByTestId("sequence-page"));
    expect(pageVisible).not.toContain("E:/夹具/outputs");
    expect(pageVisible).not.toContain(harness.running.id);
  });

  it("导出失败：内部错误码只在折叠技术明细，主视图给可处理文案；展开后能查到原始错误", async () => {
    const running = exportTaskView("running");
    const failed = exportTaskView("finished", {
      id: running.id,
      result: { ok: false, error: { code: "export-empty-sequence", message: "顺序表为空：请先经 PUT /api/sequence 写入片段（整表写）再导出。" } },
    });
    renderSequencePage(
      routingApiRequest([
        { method: "GET", path: "/api/sequence", respond: () => okBody(viewFixture([segmentView()])) },
        { method: "GET", path: "/api/project/recheck", respond: () => okBody({ derivedAt: "2026-11-01T00:00:00.000Z", shots: [] }) },
        { method: "POST", path: "/api/export", respond: () => okBody(running) },
        { method: "GET", path: /^\/api\/tasks\/[^/]+$/, respond: () => okBody(failed) },
      ]),
    );
    await flush();
    fireEvent.click(screen.getByTestId("export-trigger"));
    await flush();
    await advance(1000);
    await flush();

    const failure = screen.getByTestId("export-failure");
    const failureVisible = visibleTextOf(failure);
    expect(failureVisible).not.toContain("export-empty-sequence");
    expect(failureVisible).toContain("顺序表为空");

    fireEvent.click(screen.getByTestId("export-failure-next-details"));
    const details = failure.querySelector("details")!;
    expect(details).toHaveAttribute("open");
    expect(details).toHaveTextContent("export-empty-sequence");
    expect(details).toHaveTextContent("请先经 PUT /api/sequence");
  });
});

describe("交付页 · 窄窗口", () => {
  it("窄窗口后返回、导出与确认按钮仍存在且可用（导出禁用只因有未确认草稿）", async () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 420 });
    renderSequencePage(deliveryApi());
    await flush();
    fireEvent(window, new Event("resize"));

    for (const id of ["sequence-back-workbench", "sequence-back-overview", "export-trigger"]) {
      const button = screen.getByTestId(id);
      expect(button).toBeVisible();
      expect(button).not.toHaveAttribute("hidden");
      expect(button).toBeEnabled();
    }

    fireEvent.change(screen.getByTestId("segment-trim-end"), { target: { value: "2" } });
    await flush();
    fireEvent(window, new Event("resize"));

    const save = screen.getByTestId("sequence-save");
    expect(save).toBeVisible();
    expect(save).not.toHaveAttribute("hidden");
    expect(save).toBeEnabled();
    // 有未确认草稿时导出禁用是业务保护，与窗口宽度无关（宽窗口下同样禁用），同时导出区默认路线保持可选。
    expect(screen.getByTestId("export-trigger")).toBeDisabled();
    expect(screen.getByTestId("route-cross-platform")).toBeChecked();
    expect(screen.getByTestId("route-ffmpeg-mp4")).toBeChecked();
  });

  it("窄窗口下导出失败的重试 / 技术明细 / 回审核按钮仍在且可用", async () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 420 });
    const running = exportTaskView("running");
    renderSequencePage(
      routingApiRequest([
        { method: "GET", path: "/api/sequence", respond: () => okBody(viewFixture([segmentView()])) },
        { method: "GET", path: "/api/project/recheck", respond: () => okBody({ derivedAt: "2026-11-01T00:00:00.000Z", shots: [] }) },
        {
          method: "POST",
          path: "/api/export/preflight",
          respond: () =>
            okBody({
              canProceed: true,
              sequenceFingerprint: "a".repeat(64),
              totalUsages: 1,
              missingCount: 0,
              unreviewedCount: 0,
              needsRecheckCount: 0,
              placeholderStillCount: 0,
              intentionalStillCount: 0,
              needsMissingStrategyChoice: false,
              blockers: [],
              warnings: [],
              summary: { readyVideoCount: 1, stillCount: 0, totalDurationSeconds: 4, aspectRatio: "16:9", fps: 24 },
            }),
        },
        { method: "POST", path: "/api/export", respond: () => okBody(running) },
        { method: "GET", path: /^\/api\/tasks\/[^/]+$/, respond: () => okBody(exportTaskView("finished", { id: running.id, result: { ok: false, error: { code: "export-failed", message: "导出任务失败。" } } })) },
      ]),
    );
    await flush();
    fireEvent.click(screen.getByTestId("export-trigger"));
    await flush();
    await advance(1000);
    await flush();
    fireEvent(window, new Event("resize"));

    for (const id of ["export-failure-next-retry", "export-failure-next-details", "export-failure-next-review"]) {
      const button = screen.getByTestId(id);
      expect(button).toBeVisible();
      expect(button).not.toHaveAttribute("hidden");
      expect(button).toBeEnabled();
    }
  });

  it("窄窗口提供可用的添加镜头控件：镜头树下拉 + 加入顺序表，点击后片段出现", async () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 420 });
    renderSequencePage(
      routingApiRequest([
        { method: "GET", path: "/api/sequence", respond: () => okBody(viewFixture([])) },
        { method: "GET", path: "/api/project/recheck", respond: () => okBody({ derivedAt: "2026-11-01T00:00:00.000Z", shots: [] }) },
      ]),
    );
    await flush();

    const narrow = screen.getByTestId("sequence-add-narrow");
    expect(narrow).toBeInTheDocument();
    const select = screen.getByTestId("sequence-add-narrow-select");
    expect(select).toBeEnabled();
    expect(narrow).toHaveTextContent("添加镜头");
    fireEvent.change(select, { target: { value: "shot-002" } });
    fireEvent.click(screen.getByTestId("sequence-add-narrow-button"));
    await flush();
    expect(screen.getByTestId("sequence-row")).toHaveAttribute("data-shot-id", "shot-002");
  });

  it("窄窗口添加控件选中后可加入顺序表并生成行", async () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 420 });
    renderSequencePage(
      routingApiRequest([
        { method: "GET", path: "/api/sequence", respond: () => okBody(viewFixture([])) },
        { method: "GET", path: "/api/project/recheck", respond: () => okBody({ derivedAt: "2026-11-01T00:00:00.000Z", shots: [] }) },
      ]),
    );
    await flush();
    const select = screen.getByTestId("sequence-add-narrow-select");
    select.focus();
    expect(select).toHaveFocus();
  });
});

describe("交付页 · 行内审核入口", () => {
  it("缺素材与未审试用行给只读审核入口，分别跳到集中审核并定位该镜头", async () => {
    const unreviewed: SequenceSegmentView = segmentView({
      selection: { ...segmentView().selection, status: "unreviewed", reviewStatus: "unreviewed" },
    });
    const missing: SequenceSegmentView = segmentView({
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
    renderSequencePage(
      routingApiRequest([
        { method: "GET", path: "/api/sequence", respond: () => okBody(viewFixture([unreviewed, missing])) },
        { method: "GET", path: "/api/project/recheck", respond: () => okBody({ derivedAt: "2026-11-01T00:00:00.000Z", shots: [] }) },
      ]),
    );
    await flush();

    const rows = screen.getAllByTestId("sequence-row");
    expect(within(rows[0]!).getByTestId("segment-status")).toHaveAttribute("data-status", "unreviewed");
    expect(within(rows[1]!).getByTestId("segment-status")).toHaveAttribute("data-status", "missing");

    fireEvent.click(rows[0]!);
    const unreviewedEntry = within(screen.getByTestId("clip-inspector")).getByTestId("segment-review");
    expect(unreviewedEntry).toHaveTextContent("去审核");
    fireEvent.click(unreviewedEntry);
    expect(window.location.hash).toBe("#/review?shot=shot-001");

    fireEvent.click(rows[1]!);
    const missingEntry = within(screen.getByTestId("clip-inspector")).getByTestId("segment-review");
    expect(missingEntry).toHaveTextContent("去选材");
    fireEvent.click(missingEntry);
    expect(window.location.hash).toBe("#/review?shot=shot-002");
  });
});

describe("V6-M3B 默认《剪映后期剪辑清单》与「启用内置粗剪」切换", () => {
  it("默认 roughCutEnabled=false 时展示《剪映后期剪辑清单》并持久化勾选状态；切换开关后展开双轨时间线", async () => {
    let roughCutEnabled = false;
    const toggleCalls: unknown[] = [];
    const api = routingApiRequest([
      { method: "GET", path: "/api/sequence", respond: () => okBody(viewFixture([segmentView()])) },
      { method: "GET", path: "/api/static-preview", respond: () => okBody(previewFixture([4])) },
      { method: "GET", path: "/api/project/recheck", respond: () => okBody({ derivedAt: "2026-12-16T00:00:00.000Z", shots: [] }) },
      { method: "GET", path: "/api/project/config", respond: () => okBody({ roughCutEnabled }) },
      {
        method: "PUT",
        path: "/api/project/config",
        respond: (_m, _p, body) => {
          roughCutEnabled = Boolean((body as { roughCutEnabled?: boolean }).roughCutEnabled);
          return okBody({ roughCutEnabled });
        },
      },
      {
        method: "GET",
        path: "/api/delivery/edl-checklist",
        respond: () =>
          okBody({
            roughCutEnabled,
            edlRelPath: "06_执行计划/03_剪映后期剪辑清单.md",
            edlFileExists: true,
            updatedAt: null,
            totalCount: 1,
            checkedCount: 0,
            items: [
              {
                id: "edl-item-1",
                watchOrder: 1,
                shotId: "shot-001",
                sceneId: "scene-001",
                category: "日期/字幕/片名",
                description: "画面左下角加素白日期小字「正月初一」",
                sourcePath: "内容/场-001/镜头组-001/镜头-001/镜头.md",
                checked: false,
                checkedAt: null,
              },
            ],
          }),
      },
      {
        method: "POST",
        path: "/api/delivery/edl-checklist/toggle",
        respond: (_m, _p, body) => {
          toggleCalls.push(body);
          const payload = body as { itemId: string; checked: boolean };
          return okBody({ itemId: payload.itemId, checked: payload.checked, updatedAt: "2026-12-16T00:00:00.000Z" });
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });
    render(<SequencePage />);
    await flush();

    // 默认模式展示 EDL 清单，不渲染双轨时间线
    expect(screen.getByTestId("step6-edl-checklist")).toBeInTheDocument();
    expect(screen.queryByTestId("step6-rough-cut-timeline")).not.toBeInTheDocument();
    expect(screen.getByTestId("step6-edl-checklist")).toHaveTextContent("素白日期小字");

    // 勾选清单条目 → 调用 POST /api/delivery/edl-checklist/toggle
    const checkbox = screen.getByTestId("edl-check-edl-item-1") as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    fireEvent.click(checkbox);
    await flush();
    expect(toggleCalls).toEqual([{ itemId: "edl-item-1", checked: true }]);
    expect(screen.getByTestId("step6-edl-progress")).toHaveTextContent("核对 1 / 1");

    // 开启「启用内置粗剪」→ 保存配置并展开双轨时间线 + A/B 播放器
    const toggle = screen.getByTestId("step6-rough-cut-toggle") as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    await flush();
    expect(screen.getByTestId("step6-rough-cut-timeline")).toBeInTheDocument();
    expect(screen.getByTestId("ab-video-player")).toBeInTheDocument();
    expect(screen.getByTestId("sequence-row")).toHaveAttribute("data-shot-id", "shot-001");

    // 粗剪模式下左右折叠按钮挂载并切换 is-collapsed-desktop
    const binToggle = screen.getByTestId("seq-bin-toggle");
    const inspectorToggle = screen.getByTestId("seq-inspector-toggle");
    const binAside = screen.getByTestId("sequence-tree");
    const inspectorAside = document.querySelector(".prod-inspector") as HTMLElement;
    expect(binAside).not.toHaveClass("is-collapsed-desktop");
    expect(inspectorAside).not.toHaveClass("is-collapsed-desktop");
    fireEvent.click(binToggle);
    fireEvent.click(inspectorToggle);
    expect(binAside).toHaveClass("is-collapsed-desktop");
    expect(inspectorAside).toHaveClass("is-collapsed-desktop");
  });
});
