// @vitest-environment jsdom
// 方向 4 切片 3（模块 4D）桌面前端专项测试：
// 1. 暗房（GenerationPage）：候选来源徽章（「外部导入」/「项目生成」）、工具/模型与备注展示；
//    导入弹窗分类含 style、默认折叠「记录来源信息（可选）」、不填时请求体严格零变化、填写时透传 provenance 与 skipDuplicates；
// 2. 素材库（LibraryPage）：批量收编栏含 style、默认折叠来源信息且不填时请求体严格零变化；
//    监听 avw:project-files-changed（.cranefilm/references.json / assets/library/）在空闲时柔和刷新，打开编辑弹窗时绝不打断；
// 3. 扩展宿主（GenerationExtensionHost）：监听 .cranefilm/dreamina-bindings.json 变更自动同步扩展绑定状态。
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GenerationExtensionHost } from "../../src/ui/components/extensions/generation-extension-provider.js";
import { PROJECT_FILES_CHANGED_EVENT } from "../../src/ui/components/workspace/external-files-changed-banner.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { GenerationPage } from "../../src/ui/pages/generation-page.js";
import { LibraryPage } from "../../src/ui/pages/library/library-page.js";
import { SUMMARY_FIXTURE, installDesktopStub, okBody, resetUiState, routingApiRequest } from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

function makeProvenanceQueue() {
  return {
    derivedAt: "2026-12-22T00:00:00.000Z",
    counts: { total: 1, unpicked: 1, setting: 1, keyframe: 0, video: 0, selected: 0, upstreamChanged: 0 },
    items: [
      {
        entryKey: "character:阿岚/三视图",
        identityKey: "character:阿岚/三视图",
        kindGroup: "setting",
        category: "character",
        categoryLabel: "角色",
        objectId: "阿岚",
        objectLabel: "阿岚 · 三视图",
        purpose: "三视图",
        purposeLabel: "三视图",
        settingId: "阿岚",
        settingKind: "foundation",
        displayName: "阿岚_三视图",
        mediaType: "image",
        aspect: "16:9",
        model: "Seedream-3.0",
        prompt: "雨夜女摊主三视图",
        references: [],
        hasSelection: false,
        allReady: false,
        needsPick: true,
        upstreamChanged: false,
        selectedCandidate: null,
        candidates: [
          {
            version: 1,
            candidate: 1,
            fileName: "阿岚_三视图_v001_c01.png",
            relativePath: "02_世界设定/角色/阿岚/阿岚_三视图_v001_c01.png",
            fileFound: true,
            selected: false,
            primary: false,
            humanState: "waiting",
            humanStateLabel: "等你看",
            reviewStatusLabel: "未审",
            platformStatus: "completed",
            downloadStatus: "downloaded",
            source: "imported" as const,
            platform: "Midjourney",
            model: "v6.1",
            prompt: "midjourney portrait sheet",
            note: "外生定妆初稿",
          },
          {
            version: 2,
            candidate: 1,
            fileName: "阿岚_三视图_v002_c01.png",
            relativePath: "02_世界设定/角色/阿岚/阿岚_三视图_v002_c01.png",
            fileFound: true,
            selected: false,
            primary: false,
            humanState: "waiting",
            humanStateLabel: "等你看",
            reviewStatusLabel: "未审",
            platformStatus: "completed",
            downloadStatus: "downloaded",
            source: "generated" as const,
            platform: "即梦",
            model: "Seedream-3.0",
          },
        ],
        jumpRoute: "settings",
        jumpParams: { view: "阿岚" },
      },
    ],
  };
}

function makeReferenceItem(id = "ref_01", title = "雨夜参考图") {
  return {
    id,
    fileName: "rain.png",
    relativePath: "assets/library/references/rain_12345678.png",
    kind: "image",
    mediaKind: "image",
    mime: "image/png",
    sha256: "a".repeat(64),
    dHash: "0123456789abcdef",
    width: 1024,
    height: 1024,
    bytes: 4096,
    origin: "external",
    sourceNote: "初版备注",
    title,
    crops: [],
    usages: [],
    createdAt: "2026-12-22T00:00:00.000Z",
    updatedAt: "2026-12-22T00:00:00.000Z",
    missingOnDisk: false,
    unreferenced: true,
    creatorView: {
      title,
      originLabel: "外部原图",
      intentLabel: "未标意图",
      strengthLabel: "均衡参考",
      usageSummary: "尚未引用",
    },
    modelView: `<untrusted_content>id=${id}</untrusted_content>`,
  };
}

describe("模块 4D 桌面前端：暗房来源展示与折叠表单、素材库/扩展监听自动刷新", () => {
  beforeEach(() => {
    installZeroExternalProbe();
    resetUiState();
    setOpenSummary(SUMMARY_FIXTURE);
  });

  afterEach(() => {
    try {
      expectNoExternalCalls();
    } finally {
      cleanup();
      resetUiState();
      restoreZeroExternalProbe();
    }
  });

  it("GenerationPage 展示候选来源徽章/工具/备注，且导入弹窗默认折叠来源并在未填写时保持请求体严格零变化", async () => {
    const ingestBodies: unknown[] = [];
    let queueCalls = 0;

    installDesktopStub({
      selectDirectory: vi.fn(async () => "C:/external/batch-dir"),
      apiRequest: routingApiRequest([
        {
          method: "GET",
          path: "/api/generation/picking-queue",
          respond: () => {
            queueCalls += 1;
            return okBody(makeProvenanceQueue());
          },
        },
        {
          method: "GET",
          path: "/api/tasks",
          respond: () => okBody({ tasks: [] }),
        },
        {
          method: "POST",
          path: "/api/media/ingest",
          respond: (_m, _p, body) => {
            ingestBodies.push(body);
            return okBody({
              mode: (body as { mode?: string })?.mode ?? "batch",
              dryRun: false,
              importedCount: 1,
              skippedCount: 0,
              duplicateCount: 0,
              skippedDuplicateCount: 0,
              reportPath: null,
              items: [],
            });
          },
        },
      ]),
    });

    render(<GenerationPage />);

    // 1. 候选来源徽章（「外部导入」/「项目生成」）、工具/模型与备注渲染
    expect(await screen.findByTestId("gen-stage-source-badge")).toHaveTextContent("外部导入");
    expect(screen.getByTestId("gen-stage-tool")).toHaveTextContent("Midjourney · v6.1");
    expect(screen.getByTestId("gen-stage-note")).toHaveTextContent("外生定妆初稿");
    expect(screen.getByTestId("gen-filmstrip-source-1-1")).toHaveTextContent("外部导入");
    expect(screen.getByTestId("gen-filmstrip-source-2-1")).toHaveTextContent("项目生成");
    expect(screen.getByTestId("gen-detail-source")).toHaveTextContent("外部导入");
    expect(screen.getByTestId("gen-detail-platform")).toHaveTextContent("Midjourney");
    expect(screen.getByTestId("gen-detail-note")).toHaveTextContent("外生定妆初稿");

    // 2. 打开导入弹窗：分类含「风格」，「记录来源信息（可选）」默认折叠
    fireEvent.click(screen.getByTestId("gen-ingest-open"));
    const dialog = await screen.findByTestId("gen-ingest-dialog");
    expect(dialog).toBeInTheDocument();

    const categorySelect = screen.getByTestId("gen-ingest-category") as HTMLSelectElement;
    expect([...categorySelect.options].some((opt) => opt.value === "style" && opt.textContent === "风格")).toBe(true);

    const detailsEl = screen.getByTestId("gen-ingest-provenance-details") as HTMLDetailsElement;
    expect(detailsEl.open).toBe(false);

    // 3. 未填来源信息、未勾跳过重复时提交 -> 请求体与旧契约严格一致（无空字符串键、无 skipDuplicates: false）
    fireEvent.change(screen.getByTestId("gen-ingest-dir-input"), { target: { value: "C:/external/plain-dir" } });
    fireEvent.click(screen.getByTestId("gen-ingest-submit"));
    await waitFor(() => expect(ingestBodies).toHaveLength(1));
    expect(ingestBodies[0]).toEqual({
      mode: "batch",
      sourceDir: "C:/external/plain-dir",
      category: "auto",
      enable: true,
    });

    // 4. 再次打开弹窗并填写来源信息 + style + 跳过重复 -> 正确透传
    fireEvent.click(screen.getByTestId("gen-ingest-open"));
    await screen.findByTestId("gen-ingest-dialog");
    fireEvent.change(screen.getByTestId("gen-ingest-dir-input"), { target: { value: "C:/external/style-dir" } });
    fireEvent.change(screen.getByTestId("gen-ingest-category"), { target: { value: "style" } });
    fireEvent.change(screen.getByTestId("gen-ingest-platform-input"), { target: { value: "Midjourney" } });
    fireEvent.change(screen.getByTestId("gen-ingest-model-input"), { target: { value: "v6.1" } });
    fireEvent.change(screen.getByTestId("gen-ingest-prompt-input"), { target: { value: "ink wash style" } });
    fireEvent.change(screen.getByTestId("gen-ingest-note-input"), { target: { value: "美术基调" } });
    fireEvent.click(screen.getByTestId("gen-ingest-skip-duplicates"));
    fireEvent.click(screen.getByTestId("gen-ingest-submit"));
    await waitFor(() => expect(ingestBodies).toHaveLength(2));
    expect(ingestBodies[1]).toEqual({
      mode: "batch",
      sourceDir: "C:/external/style-dir",
      category: "style",
      enable: true,
      skipDuplicates: true,
      platform: "Midjourney",
      model: "v6.1",
      prompt: "ink wash style",
      note: "美术基调",
    });

    // 5. 空闲时收到 .cranefilm/dreamina-bindings.json / media 文件变更事件 -> 自动柔和刷新
    const callsBeforeEvent = queueCalls;
    (document.activeElement as HTMLElement | null)?.blur?.();
    act(() => {
      window.dispatchEvent(
        new CustomEvent(PROJECT_FILES_CHANGED_EVENT, {
          detail: {
            projectRoot: SUMMARY_FIXTURE.projectRoot,
            categories: ["media"],
            relPaths: ["素材记录/阿岚_三视图.md"],
            at: "2026-12-22T01:00:00.000Z",
          },
        }),
      );
    });
    await waitFor(() => expect(queueCalls).toBeGreaterThan(callsBeforeEvent));
  });

  it("LibraryPage 折叠来源表单保持请求体零变化；文件监听在空闲时刷新参考库、打开编辑弹窗时绝不打断", async () => {
    const ingestBodies: unknown[] = [];
    let listCalls = 0;

    installDesktopStub({
      selectDirectory: vi.fn(async () => "C:/external/lib-batch"),
      apiRequest: routingApiRequest([
        {
          method: "GET",
          path: /^\/api\/project\/references/u,
          respond: () => {
            listCalls += 1;
            return okBody({
              items: [makeReferenceItem("ref_01", `雨夜参考图_${listCalls}`)],
              documents: [],
              counts: { all: 1, external: 1, freeform_gen: 0, unreferenced: 1, missing: 0 },
              orphans: [],
            });
          },
        },
        {
          method: "GET",
          path: "/api/project/settings/catalog",
          respond: () => okBody({ entities: [] }),
        },
        {
          method: "POST",
          path: "/api/media/ingest",
          respond: (_m, _p, body) => {
            ingestBodies.push(body);
            return okBody({
              mode: "batch",
              dryRun: false,
              importedCount: 1,
              skippedCount: 0,
              duplicateCount: 0,
              skippedDuplicateCount: 0,
              reportPath: null,
              items: [],
            });
          },
        },
      ]),
    });

    render(<LibraryPage />);
    await waitFor(() => expect(listCalls).toBeGreaterThanOrEqual(1));
    expect(await screen.findByText("雨夜参考图_1")).toBeInTheDocument();

    // 1. 批量收编工具条：分类含「风格」、来源信息默认折叠、未填写时请求体严格零变化
    fireEvent.click(screen.getByTestId("library-media-ingest"));
    expect(await screen.findByTestId("library-ingest-bar")).toBeInTheDocument();
    const libCategory = screen.getByTestId("library-ingest-category") as HTMLSelectElement;
    expect([...libCategory.options].some((opt) => opt.value === "style" && opt.textContent === "风格")).toBe(true);
    expect((screen.getByTestId("library-ingest-provenance-details") as HTMLDetailsElement).open).toBe(false);

    fireEvent.change(screen.getByTestId("library-ingest-dir-input"), { target: { value: "C:/external/lib-plain" } });
    fireEvent.click(screen.getByTestId("library-ingest-submit"));
    await waitFor(() => expect(ingestBodies).toHaveLength(1));
    expect(ingestBodies[0]).toEqual({
      mode: "batch",
      sourceDir: "C:/external/lib-plain",
      category: "auto",
      enable: true,
    });

    // 2. 空闲状态下收到 .cranefilm/references.json 变更事件 -> 柔和自动刷新参考库
    const callsBeforeIdleEvent = listCalls;
    (document.activeElement as HTMLElement | null)?.blur?.();
    act(() => {
      window.dispatchEvent(
        new CustomEvent(PROJECT_FILES_CHANGED_EVENT, {
          detail: {
            projectRoot: SUMMARY_FIXTURE.projectRoot,
            categories: ["media"],
            relPaths: [".cranefilm/references.json"],
            at: "2026-12-22T01:05:00.000Z",
          },
        }),
      );
    });
    await waitFor(() => expect(listCalls).toBe(callsBeforeIdleEvent + 1));

    // 3. 打开编辑元信息弹窗期间收到变更事件 -> 绝不刷新打断用户输入
    fireEvent.click(screen.getByTestId("reference-meta-btn-ref_01"));
    expect(await screen.findByTestId("ref-meta-dialog")).toBeInTheDocument();
    const callsWhileEditing = listCalls;
    act(() => {
      window.dispatchEvent(
        new CustomEvent(PROJECT_FILES_CHANGED_EVENT, {
          detail: {
            projectRoot: SUMMARY_FIXTURE.projectRoot,
            categories: ["media"],
            relPaths: [".cranefilm/references.json", "assets/library/references/new_ref.png"],
            at: "2026-12-22T01:06:00.000Z",
          },
        }),
      );
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(listCalls).toBe(callsWhileEditing);

    // 4. P1-4 回归：取消批量导入条（及顶栏切换关闭）统一清空残余来源字段与去重开关，避免再打开呈折叠态却静默夹带上次来源
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByTestId("ref-meta-dialog")).not.toBeInTheDocument();

    // (a) 通过条内「取消」按钮关闭
    fireEvent.click(screen.getByTestId("library-media-ingest"));
    expect(await screen.findByTestId("library-ingest-bar")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("library-ingest-dir-input"), { target: { value: "C:/external/stale-dir" } });
    fireEvent.change(screen.getByTestId("library-ingest-category"), { target: { value: "style" } });
    fireEvent.change(screen.getByTestId("library-ingest-platform-input"), { target: { value: "Midjourney" } });
    fireEvent.change(screen.getByTestId("library-ingest-model-input"), { target: { value: "v6.1" } });
    fireEvent.change(screen.getByTestId("library-ingest-prompt-input"), { target: { value: "stale prompt" } });
    fireEvent.change(screen.getByTestId("library-ingest-note-input"), { target: { value: "stale note" } });
    fireEvent.click(screen.getByTestId("library-ingest-skip-duplicates"));
    fireEvent.click(screen.getByTestId("library-ingest-cancel"));
    expect(screen.queryByTestId("library-ingest-bar")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("library-media-ingest"));
    expect(await screen.findByTestId("library-ingest-bar")).toBeInTheDocument();
    expect((screen.getByTestId("library-ingest-dir-input") as HTMLInputElement).value).toBe("");
    expect((screen.getByTestId("library-ingest-category") as HTMLSelectElement).value).toBe("auto");
    expect((screen.getByTestId("library-ingest-platform-input") as HTMLInputElement).value).toBe("");
    expect((screen.getByTestId("library-ingest-model-input") as HTMLInputElement).value).toBe("");
    expect((screen.getByTestId("library-ingest-prompt-input") as HTMLTextAreaElement).value).toBe("");
    expect((screen.getByTestId("library-ingest-note-input") as HTMLInputElement).value).toBe("");
    expect((screen.getByTestId("library-ingest-skip-duplicates") as HTMLInputElement).checked).toBe(false);

    // (b) 再次填写并通过顶栏切换按钮置回关闭，再重开并直接提交 -> 请求体不含残余来源
    fireEvent.change(screen.getByTestId("library-ingest-platform-input"), { target: { value: "即梦" } });
    fireEvent.change(screen.getByTestId("library-ingest-note-input"), { target: { value: "残余备注" } });
    fireEvent.click(screen.getByTestId("library-ingest-skip-duplicates"));
    fireEvent.click(screen.getByTestId("library-media-ingest"));
    expect(screen.queryByTestId("library-ingest-bar")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("library-media-ingest"));
    expect(await screen.findByTestId("library-ingest-bar")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("library-ingest-dir-input"), { target: { value: "C:/external/fresh-dir" } });
    fireEvent.click(screen.getByTestId("library-ingest-submit"));
    await waitFor(() => expect(ingestBodies).toHaveLength(2));
    expect(ingestBodies[1]).toEqual({
      mode: "batch",
      sourceDir: "C:/external/fresh-dir",
      category: "auto",
      enable: true,
    });
  });

  it("GenerationExtensionHost 收到 .cranefilm/dreamina-bindings.json 变更时自动刷新扩展状态", async () => {
    let statusCalls = 0;
    installDesktopStub({
      apiRequest: routingApiRequest([
        {
          method: "GET",
          path: "/api/extensions/generation/status",
          respond: () => {
            statusCalls += 1;
            return okBody({
              mounted: true,
              providerId: "dreamina",
              displayName: "即梦",
              authenticated: true,
              boundCanvas: {
                canvasId: `canvas-${statusCalls}`,
                title: `画布-${statusCalls}`,
                webUrl: null,
              },
            });
          },
        },
      ]),
    });

    render(<GenerationExtensionHost projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    await waitFor(() => expect(statusCalls).toBe(1));

    act(() => {
      window.dispatchEvent(
        new CustomEvent(PROJECT_FILES_CHANGED_EVENT, {
          detail: {
            projectRoot: SUMMARY_FIXTURE.projectRoot,
            categories: ["config"],
            relPaths: [".cranefilm/dreamina-bindings.json"],
            at: "2026-12-22T01:10:00.000Z",
          },
        }),
      );
    });
    await waitFor(() => expect(statusCalls).toBe(2));
  });
});
