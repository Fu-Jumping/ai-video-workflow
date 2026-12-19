// @vitest-environment jsdom
// V6-M3B 前端专项测试：
// 1. 暗房选片台（GenerationPage）：多视角 active_variants[] 启用/停用开关、known_defects[] 瑕疵标签与编辑器、批量外部入库弹窗；
// 2. 素材库（LibraryPage）：批量收编入库工具条（selectDirectory + POST /api/media/ingest）；
// 3. Step 7 发布物料（PublishWorkspace）：已移除内置 AI 起草与直接生图按钮，支持 0 额度本地「导入封面」。
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { GenerationPage } from "../../src/ui/pages/generation-page.js";
import { LibraryPage } from "../../src/ui/pages/library/library-page.js";
import { PublishWorkspace } from "../../src/ui/pages/steps/publish-workspace.js";
import { createEmptyPublishBundle } from "../../src/service/publish/types.js";
import { SUMMARY_FIXTURE, installDesktopStub, okBody, resetUiState, routingApiRequest } from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

function makeDarkroomQueue(overrides: {
  enabled?: boolean;
  defects?: string[];
} = {}) {
  return {
    derivedAt: "2026-12-16T00:00:00.000Z",
    counts: { total: 1, unpicked: 1, setting: 1, keyframe: 0, video: 0, selected: 0, upstreamChanged: 0 },
    items: [
      {
        entryKey: "character:阿岚/character-triview",
        identityKey: "character:阿岚/character-triview",
        kindGroup: "setting",
        category: "character",
        categoryLabel: "角色",
        objectId: "阿岚",
        objectLabel: "阿岚 · 三视图",
        purpose: "character-triview",
        purposeLabel: "character-triview",
        settingId: "阿岚",
        settingKind: "foundation",
        displayName: "阿岚_character-triview",
        mediaType: "image",
        aspect: "16:9",
        model: "外部导入",
        prompt: "年轻女摊主三视图",
        references: [],
        hasSelection: false,
        allReady: false,
        needsPick: true,
        upstreamChanged: false,
        selectedCandidate: null,
        activeVariants: [
          {
            fileName: "阿岚_character-triview_v001_c01.png",
            subtag: "@阿岚_正面三视图",
            enabled: overrides.enabled ?? true,
            status: "unreviewed",
            ...(overrides.defects?.length ? { knownDefects: overrides.defects } : {}),
          },
          {
            fileName: "阿岚_character-triview_v001_c02.png",
            subtag: "@阿岚_侧面三视图",
            enabled: true,
            status: "unreviewed",
          },
        ],
        candidates: [
          {
            version: 1,
            candidate: 1,
            fileName: "阿岚_character-triview_v001_c01.png",
            relativePath: "02_世界设定/_媒体/角色/阿岚_character-triview_v001_c01.png",
            fileFound: true,
            selected: false,
            primary: false,
            humanState: "waiting",
            humanStateLabel: "等你看",
            reviewStatusLabel: "未审",
            platformStatus: "completed",
            downloadStatus: "downloaded",
            subtag: "@阿岚_正面三视图",
            ...(overrides.defects?.length ? { knownDefects: overrides.defects } : {}),
          },
          {
            version: 1,
            candidate: 2,
            fileName: "阿岚_character-triview_v001_c02.png",
            relativePath: "02_世界设定/_媒体/角色/阿岚_character-triview_v001_c02.png",
            fileFound: true,
            selected: false,
            primary: false,
            humanState: "waiting",
            humanStateLabel: "等你看",
            reviewStatusLabel: "未审",
            platformStatus: "completed",
            downloadStatus: "downloaded",
            subtag: "@阿岚_侧面三视图",
          },
        ],
        jumpRoute: "settings",
        jumpParams: { view: "阿岚" },
      },
    ],
  };
}

beforeEach(() => {
  resetUiState();
  installZeroExternalProbe();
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

describe("V6-M3B 暗房多视角/瑕疵/入库、素材库批量入库与 Step 7 本地封面", () => {
  it("GenerationPage 支持多视角 active_variants 开关、known_defects 标签增删与批量外部入库", async () => {
    let variantEnabled = true;
    let currentDefects = ["手部畸形"];
    const variantCalls: unknown[] = [];
    const defectCalls: unknown[] = [];
    const ingestCalls: unknown[] = [];

    const apiSpy = routingApiRequest([
      {
        method: "GET",
        path: "/api/generation/picking-queue",
        respond: () => okBody(makeDarkroomQueue({ enabled: variantEnabled, defects: currentDefects })),
      },
      { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [] }) },
      {
        method: "GET",
        path: "/api/generation/ledger",
        respond: () =>
          okBody({
            rows: [],
            summary: { count: 0, estimatedAmount: 0, simulatedAmount: 0, unknownCount: 0 },
            byShot: {},
            byType: {},
            costKind: "simulated",
          }),
      },
      {
        method: "POST",
        path: "/api/media/variants/toggle",
        respond: (_m, _p, body) => {
          variantCalls.push(body);
          variantEnabled = Boolean((body as { enabled: boolean }).enabled);
          return okBody({ identityKey: "character:阿岚/character-triview", activeVariants: [] });
        },
      },
      {
        method: "POST",
        path: "/api/media/defects",
        respond: (_m, _p, body) => {
          defectCalls.push(body);
          currentDefects = [...((body as { knownDefects: string[] }).knownDefects ?? [])];
          return okBody({
            identityKey: "character:阿岚/character-triview",
            version: 1,
            candidate: 1,
            fileName: "阿岚_character-triview_v001_c01.png",
            knownDefects: currentDefects,
          });
        },
      },
      {
        method: "POST",
        path: "/api/media/ingest",
        respond: (_m, _p, body) => {
          ingestCalls.push(body);
          return okBody({
            mode: "batch",
            dryRun: false,
            importedCount: 3,
            skippedCount: 0,
            duplicateCount: 0,
            reportPath: "工作记录/批量入库对账清单.md",
            items: [],
          });
        },
      },
    ]);
    const selectDir = vi.fn(async () => "/tmp/external-batch");
    installDesktopStub({ apiRequest: apiSpy, selectDirectory: selectDir });

    render(<GenerationPage />);

    // 渲染多视角启用开关与初始瑕疵标签
    expect(await screen.findByTestId("gen-active-variants")).toBeInTheDocument();
    const firstVarToggle = screen.getByTestId("gen-variant-toggle-阿岚_character-triview_v001_c01.png");
    expect(firstVarToggle).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("gen-candidate-defects")).toHaveTextContent("手部畸形");

    // 切换第一个视角为停用
    fireEvent.click(firstVarToggle);
    await waitFor(() => expect(variantCalls).toHaveLength(1));
    expect(variantCalls[0]).toMatchObject({
      identityKey: "character:阿岚/character-triview",
      fileName: "阿岚_character-triview_v001_c01.png",
      enabled: false,
    });

    // 新增自定义瑕疵标签
    fireEvent.change(screen.getByTestId("gen-defect-input"), { target: { value: "光影漂移" } });
    fireEvent.click(screen.getByTestId("gen-defect-add"));
    await waitFor(() => expect(defectCalls).toHaveLength(1));
    expect(defectCalls[0]).toMatchObject({
      knownDefects: ["手部畸形", "光影漂移"],
    });
    await waitFor(() => expect(screen.getByTestId("gen-candidate-defects")).toHaveTextContent("光影漂移"));

    // 清空瑕疵标签
    fireEvent.click(screen.getByTestId("gen-defect-clear"));
    await waitFor(() => expect(defectCalls).toHaveLength(2));
    expect(defectCalls[1]).toMatchObject({ knownDefects: [] });

    // 打开批量外部入库弹窗并提交
    fireEvent.click(screen.getByTestId("gen-ingest-open"));
    expect(screen.getByTestId("gen-ingest-dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("gen-ingest-pick-dir"));
    await waitFor(() => expect(selectDir).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByTestId("gen-ingest-submit"));
    await waitFor(() => expect(ingestCalls).toHaveLength(1));
    expect(ingestCalls[0]).toMatchObject({
      mode: "batch",
      sourceDir: "/tmp/external-batch",
      category: "auto",
      enable: true,
    });
    expect(await screen.findByTestId("gen-notice")).toHaveTextContent("已导入 3 个素材");
  });

  it("LibraryPage 支持批量收编入库（selectDirectory + POST /api/media/ingest）", async () => {
    const ingestCalls: unknown[] = [];
    const selectDir = vi.fn(async () => "/tmp/library-ingest");
    const apiSpy = routingApiRequest([
      {
        method: "GET",
        path: /^\/api\/project\/references/,
        respond: () => okBody({ items: [], counts: { all: 0, external: 0, freeform_gen: 0, unreferenced: 0, missing: 0 }, orphans: [] }),
      },
      { method: "GET", path: "/api/project/settings-entities", respond: () => okBody({ groups: [], documents: [], entityCount: 0, variantCount: 0, warnings: [] }) },
      { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody({ shots: [] }) },
      {
        method: "POST",
        path: "/api/media/ingest",
        respond: (_m, _p, body) => {
          ingestCalls.push(body);
          return okBody({
            mode: "batch",
            dryRun: false,
            importedCount: 2,
            skippedCount: 0,
            duplicateCount: 0,
            reportPath: "工作记录/批量入库对账清单.md",
          });
        },
      },
    ]);
    installDesktopStub({ apiRequest: apiSpy, selectDirectory: selectDir });

    render(<LibraryPage />);
    await waitFor(() => expect(screen.getByTestId("library-media-ingest")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("library-media-ingest"));
    expect(screen.getByTestId("library-ingest-bar")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("library-ingest-select-dir"));
    await waitFor(() => expect(selectDir).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByTestId("library-ingest-submit"));
    await waitFor(() => expect(ingestCalls).toHaveLength(1));
    expect(ingestCalls[0]).toMatchObject({ mode: "batch", sourceDir: "/tmp/library-ingest", enable: true });
    expect(await screen.findByRole("status")).toHaveTextContent("已导入 2 个素材至暗房");
  });

  it("PublishWorkspace 精简内置 AI 起草与生图按钮，支持 0 额度本地导入封面", async () => {
    const uploadCalls: unknown[] = [];
    const selectFiles = vi.fn(async () => ["/tmp/local-cover.png"]);
    const apiSpy = routingApiRequest([
      {
        method: "GET",
        path: "/api/publish",
        respond: () => okBody({ bundle: createEmptyPublishBundle(), leaks: [], metrics: {} }),
      },
      {
        method: "PUT",
        path: "/api/publish",
        respond: (_m, _p, body) => okBody({ bundle: body, leaks: [], metrics: {} }),
      },
      {
        method: "POST",
        path: "/api/publish/cover/upload",
        respond: (_m, _p, body) => {
          uploadCalls.push(body);
          return okBody({
            masterCoverRelPath: "07_发布物料/封面素材/master-local-cover.png",
            width: 1280,
            height: 720,
            format: "png",
          });
        },
      },
    ]);
    installDesktopStub({ apiRequest: apiSpy, selectFiles });

    render(<PublishWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    await waitFor(() => expect(screen.getByTestId("publish-workspace")).toBeInTheDocument());

    expect(screen.queryByTestId("publish-ai-draft")).not.toBeInTheDocument();
    expect(screen.queryByTestId("publish-gen-cover-16x9")).not.toBeInTheDocument();
    expect(screen.queryByTestId("publish-gen-cover-3x4")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("publish-upload-cover"));
    await waitFor(() => expect(uploadCalls).toHaveLength(1));
    expect(uploadCalls[0]).toEqual({ sourceFilePath: "/tmp/local-cover.png" });
    expect(await screen.findByTestId("cover-master-info")).toHaveTextContent("master-local-cover.png（1280×720）");
  });
});
