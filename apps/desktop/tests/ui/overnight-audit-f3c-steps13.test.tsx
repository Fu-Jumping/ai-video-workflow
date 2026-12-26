// @vitest-environment jsdom
// Overnight Audit F3c — Steps 1-3 & Structure Edit UI offline regression tests.
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ApiRequestResult } from "../../electron/ipc-contract.js";
import { PROJECT_FILES_CHANGED_EVENT } from "../../src/ui/components/workspace/external-files-changed-banner.js";
import type { WorkspaceDocument } from "../../src/ui/components/workspace/document-source.js";
import { clearHotExitStash, readHotExitStash, saveHotExitStash } from "../../src/ui/lib/hot-exit-stash.js";
import { markdownOutline } from "../../src/ui/lib/markdown-outline.js";
import { parseScriptDocument } from "../../src/ui/lib/script-document.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { sha256HexSync } from "../../src/ui/lib/steps13-client.js";
import { sanitizeVisibleMessage } from "../../src/ui/lib/structure-edit-view.js";
import type { StoryboardReviewView } from "../../src/ui/lib/workbench-contracts.js";
import { getScriptMemory, rememberScriptFile, resetScriptMemories } from "../../src/ui/pages/steps/script-memory.js";
import { ScriptWorkspace } from "../../src/ui/pages/steps/script-workspace.js";
import { SettingsWorkspace } from "../../src/ui/pages/steps/settings-workspace.js";
import { StoryboardWorkspace } from "../../src/ui/pages/steps/storyboard-workspace.js";
import { StructurePreview } from "../../src/ui/pages/workbench/structure-edit/structure-preview.js";
import { useStructureEditor, type StructureEditorController } from "../../src/ui/pages/workbench/structure-edit/use-structure-editor.js";
import { installDesktopStub, okBody, resetUiState, routingApiRequest, SUMMARY_FIXTURE } from "./helpers.js";
import { structurePreviewFixture, structureSnapshotFixture } from "./structure-edit-fixtures.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

const REFS_ROUTE = /^\/api\/project\/references(?:\?.*)?$/u;
const DOCS_ROUTE = /^\/api\/project\/documents(?:\?.*)?$/u;
const SETTING_MEDIA_ROUTE = /^\/api\/project\/setting-media(?:\?.*)?$/u;

const PROJ_A = "E:/夹具/f3c-proj-a";
const PROJ_B = "E:/夹具/f3c-proj-b";
const CHR_A_ID = "chr-111111111111111111111111";
const STA_A_ID = "sta-222222222222222222222222";
const CHR_B_ID = "chr-333333333333333333333333";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeStoryboardView(projectRoot: string, shotOverrides?: Partial<{ shot1Action: string; shot2Action: string }>): StoryboardReviewView {
  const shot1 = {
    shotId: "shot-001",
    sceneId: "scene-001",
    groupId: "group-001",
    name: "开场推门",
    title: "镜头 001：开场推门",
    summaryRelPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md",
    summarySha256: "a".repeat(64),
    sceneOverviewRelPath: "03_分镜与镜头/场-001/00_场总览.md",
    sceneOverviewSha256: "b".repeat(64),
    groupOverviewRelPath: "03_分镜与镜头/场-001/镜头组-001/00_组总览.md",
    groupOverviewSha256: "c".repeat(64),
    status: "complete" as const,
    introduction: "推门开场",
    introductionSource: "block" as const,
    targetDuration: "6 秒",
    duration: { seconds: 6, complete: true, missingCount: 0, limit: 30, overBy: 0, targetSeconds: 6, source: "segments" as const },
    segments: [
      {
        number: 1,
        relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
        sha256: "d".repeat(64),
        title: "分镜-01",
        name: "推门",
        fields: {
          shotSize: "近景",
          camera: "平视",
          action: shotOverrides?.shot1Action ?? "沈安推开木门",
          movementType: "推",
          movement: "缓推",
          sound: "风铃",
          durationSeconds: 6,
        },
        durationSeconds: 6,
        videoPrompt: null,
        keyframes: [],
        candidateKeyframe: null,
        candidates: [],
        notes: [],
      },
    ],
    script: { relPath: "01_概念策划/剧本.md", range: "10-18", raw: "" },
    keyframeSkipped: false,
    boundSettingPreviews: [],
    imagePromptFiles: [],
    notes: [],
    referenceTokens: [],
    referenceCategories: [],
    settingReferences: [],
  };
  const shot2 = {
    ...shot1,
    shotId: "shot-002",
    name: "长街回望",
    title: "镜头 002：长街回望",
    summaryRelPath: "03_分镜与镜头/场-001/镜头组-001/镜头-002/00_镜头-002.md",
    summarySha256: "e".repeat(64),
    segments: [
      {
        ...shot1.segments[0]!,
        relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-002/分镜-01.md",
        sha256: "f".repeat(64),
        name: "回望",
        fields: {
          ...shot1.segments[0]!.fields,
          action: shotOverrides?.shot2Action ?? "长街灯火微亮",
        },
      },
    ],
    script: { relPath: "01_概念策划/剧本.md", range: "20-28", raw: "" },
  };
  return {
    projectRoot,
    projectName: "F3c 测试项目",
    mode: "content-tree",
    shotCount: 2,
    segmentCount: 2,
    overallPending: 0,
    warnings: [],
    generatedAt: "2026-12-25T00:00:00.000Z",
    scenes: [
      {
        sceneId: "scene-001",
        name: "伞铺",
        overviewRelPath: "03_分镜与镜头/场-001/00_场总览.md",
        groupCount: 1,
        pendingCount: 0,
        groups: [
          {
            groupId: "group-001",
            sceneId: "scene-001",
            name: "开场组",
            overviewRelPath: "03_分镜与镜头/场-001/镜头组-001/00_组总览.md",
            shotCount: 2,
            pendingCount: 0,
            shots: [shot1, shot2],
          },
        ],
      },
    ],
  } as StoryboardReviewView;
}

function makeSettingsWorkspaceView(
  projectRoot: string,
  options?: {
    chrASha?: string;
    chrAOverview?: string;
    staASha?: string;
    staALook?: string;
  },
) {
  const chrASha = options?.chrASha ?? "1".repeat(64);
  const staASha = options?.staASha ?? "2".repeat(64);
  const chrAOverview = options?.chrAOverview ?? "旧修伞匠";
  const staALook = options?.staALook ?? "旧斗篷";
  return {
    projectRoot,
    groups: [
      {
        category: "character",
        label: "角色设定",
        relPath: "02_世界设定/角色设定.md",
        entities: [
          {
            entityId: CHR_A_ID,
            category: "character",
            name: "沈安",
            relPath: "02_世界设定/角色设定.md",
            startLine: 1,
            endLine: 12,
            fileSha256: "a".repeat(64),
            sectionSha256: chrASha,
            isMain: true,
            overview: chrAOverview,
            basePrompt: "清瘦青年",
            referenceToken: "@沈安三视图",
            fields: [
              { label: "核心身份", value: chrAOverview, line: 4 },
              { label: "性格", value: "沉静", line: 5 },
            ],
            media: { selected: null, candidateCount: 0, totalCount: 0, selectedCount: 0, candidates: [] },
            linkedShots: [],
            variants: [
              {
                entityId: STA_A_ID,
                category: "state",
                name: "雨夜斗笠",
                startLine: 13,
                endLine: 18,
                sectionSha256: staASha,
                fields: [{ label: "外观特征", value: staALook, line: 15 }],
                media: { selected: null, candidateCount: 0, totalCount: 0, selectedCount: 0, candidates: [] },
              },
            ],
          },
          {
            entityId: CHR_B_ID,
            category: "character",
            name: "小满",
            relPath: "02_世界设定/角色设定.md",
            startLine: 20,
            endLine: 28,
            fileSha256: "a".repeat(64),
            sectionSha256: "3".repeat(64),
            isMain: true,
            overview: "茶馆伙计",
            basePrompt: "少年",
            referenceToken: "@小满三视图",
            fields: [{ label: "核心身份", value: "茶馆伙计", line: 23 }],
            media: { selected: null, candidateCount: 0, totalCount: 0, selectedCount: 0, candidates: [] },
            linkedShots: [],
            variants: [],
          },
        ],
      },
    ],
    documents: [
      {
        relPath: "02_世界设定/角色设定.md",
        title: "角色设定",
        content: "# 角色设定\n\n## 沈安\n",
      },
    ],
    entityCount: 2,
    variantCount: 1,
    warnings: [],
  };
}

function conflictResponse(entityId: string, diskSectionText: string, proposedSectionText: string): ApiRequestResult {
  return {
    status: 409,
    body: {
      ok: false,
      error: {
        code: "setting-conflict",
        message: "文件已被外部修改",
        details: {
          entityId,
          relPath: "02_世界设定/角色设定.md",
          expectedSectionSha256: "1".repeat(64),
          currentSectionSha256: "9".repeat(64),
          expectedFileSha256: "a".repeat(64),
          currentFileSha256: "8".repeat(64),
          diskSectionText,
          diskFields: [],
          proposedSectionText,
        },
      },
    },
  };
}

function dispatchFilesChanged(projectRoot: string, relPaths: string[]): void {
  act(() => {
    window.dispatchEvent(
      new CustomEvent(PROJECT_FILES_CHANGED_EVENT, {
        detail: {
          projectRoot,
          categories: ["config"],
          relPaths,
          at: "2026-12-25T00:00:00.000Z",
        },
      }),
    );
  });
}

describe("F3c overnight audit regression suite", () => {
  beforeEach(() => {
    resetUiState();
    resetScriptMemories();
    installZeroExternalProbe();
  });

  afterEach(() => {
    cleanup();
    restoreZeroExternalProbe();
    resetUiState();
    resetScriptMemories();
    vi.unstubAllGlobals();
  });

  it("D03_ui_steps13-01 & -11: ScriptWorkspace switching projectRoot preserves Project B stash and remembered fileId", async () => {
    const docA: WorkspaceDocument = {
      id: "doc-a",
      title: "剧本A",
      relPath: "01_概念策划/剧本.md",
      content: "# 剧本A\n\n## 第 1 场 伞铺\n\n沈安擦伞。\n",
    };
    const docBContent = "# 剧本B\n\n## 第 1 场 茶馆\n\n小满沏茶。\n";
    const docBSha = sha256HexSync(docBContent);
    const stashB = { kind: "full" as const, baseSha256: docBSha, content: `${docBContent}\nProject B 未保存草稿。` };
    saveHotExitStash(`planning:${PROJ_B}:01_概念策划/剧本.md`, stashB);
    rememberScriptFile(PROJ_B, "doc-b");

    const projBLoad = deferred<{ documents: WorkspaceDocument[]; warnings: string[] }>();
    const api = routingApiRequest([
      { method: "GET", path: REFS_ROUTE, respond: () => okBody({ items: [], counts: {}, orphans: [] }) },
      { method: "GET", path: "/api/project/storyboard", respond: () => okBody(makeStoryboardView(PROJ_A)) },
    ]);
    installDesktopStub({ apiRequest: api });

    const { rerender } = render(
      <ScriptWorkspace
        projectRoot={PROJ_A}
        documents={[docA]}
        warnings={["00_前期研究/00_研究总览.md：缺失"]}
        researchEnabled
      />,
    );

    // D02-03 check: literal Step 0 filename span is marked with data-i18n-skip="true"
    const gap = await screen.findByTestId("script-research-gap");
    const skippedSpan = gap.querySelector('[data-i18n-skip="true"]');
    expect(skippedSpan).toHaveTextContent("00_研究总览.md");

    // Make Project A dirty in draft mode before switching to Project B
    await userEvent.click(screen.getByTestId("script-edit-toggle"));
    const editor = await screen.findByTestId("script-editor-input");
    fireEvent.change(editor, { target: { value: `${docA.content}\nProject A 脏草稿` } });
    expect(screen.getByTestId("script-dirty-dot")).toBeInTheDocument();

    rerender(
      <ScriptWorkspace
        projectRoot={PROJ_B}
        loadDocuments={() => projBLoad.promise}
      />,
    );

    expect(readHotExitStash(`planning:${PROJ_B}:01_概念策划/剧本.md`)).toEqual(stashB);
    expect(getScriptMemory(PROJ_B).fileId).toBe("doc-b");

    projBLoad.resolve({ documents: [{ id: "doc-b", title: "剧本B", relPath: "01_概念策划/剧本.md", content: docBContent }], warnings: [] });
    await waitFor(() => {
      expect(readHotExitStash(`planning:${PROJ_B}:01_概念策划/剧本.md`)).toEqual(stashB);
    });
    expect(getScriptMemory(PROJ_B).fileId).toBe("doc-b");
    expectNoExternalCalls();
  });

  it("D03_ui_steps13-02: StoryboardWorkspace switching projectRoot leaves Project B shot-001 stash untouched before Project B finishes loading", async () => {
    const viewA = makeStoryboardView(PROJ_A);
    const projBReview = deferred<ApiRequestResult>();
    const stashB = {
      draft: {
        name: "Project B 暂存名",
        introduction: "Project B 简介",
        segments: [],
      },
      docDraft: null,
    };
    saveHotExitStash(`storyboard:${PROJ_B}:shot-001`, stashB);

    let onProjectB = false;
    const api = routingApiRequest([
      { method: "GET", path: "/api/project/storyboard", respond: () => (onProjectB ? projBReview.promise : okBody(viewA)) },
      { method: "GET", path: DOCS_ROUTE, respond: () => okBody({ documents: [], warnings: [] }) },
      { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "default", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
    ]);
    installDesktopStub({ apiRequest: api });

    const { rerender } = render(<StoryboardWorkspace projectRoot={PROJ_A} initialShotId="shot-001" />);
    const nameInput = await screen.findByLabelText("镜头名");
    expect(nameInput).toHaveValue("开场推门");

    // Dirty Project A before switching
    fireEvent.change(nameInput, { target: { value: "Project A 脏镜头名" } });
    onProjectB = true;
    rerender(<StoryboardWorkspace projectRoot={PROJ_B} initialShotId="shot-001" />);

    expect(readHotExitStash(`storyboard:${PROJ_B}:shot-001`)).toEqual(stashB);
    projBReview.resolve(okBody(makeStoryboardView(PROJ_B)));
    await waitFor(() => expect(screen.getByLabelText("镜头名")).toHaveValue("开场推门"));
    expectNoExternalCalls();
  });

  it("D03_ui_steps13-03: SettingsWorkspace preserveDirtyDraft silent refresh does not advance sectionSha256", async () => {
    const refreshDeferred = deferred<ApiRequestResult>();
    let wsCalls = 0;
    let savedBaseSha: string | undefined;
    const api = routingApiRequest([
      {
        method: "GET",
        path: "/api/project/settings-entities",
        respond: () => {
          wsCalls += 1;
          return wsCalls === 1 ? okBody(makeSettingsWorkspaceView(PROJ_A, { chrASha: "1".repeat(64) })) : refreshDeferred.promise;
        },
      },
      { method: "GET", path: REFS_ROUTE, respond: () => okBody({ items: [], counts: {}, orphans: [] }) },
      { method: "GET", path: SETTING_MEDIA_ROUTE, respond: () => okBody({ kind: "foundation", stableId: CHR_A_ID, identityKey: `character:${CHR_A_ID}/foundation`, baseIdentityKey: null, base: null, own: null, history: [], blocker: null }) },
      { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "default", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
      {
        method: "POST",
        path: "/api/project/settings-entities/save",
        respond: (_m, _p, body) => {
          savedBaseSha = (body as { baseSectionSha256?: string }).baseSectionSha256;
          return conflictResponse(CHR_A_ID, "## 沈安\n- 性格：外改", "## 沈安\n- 概述：手改");
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<SettingsWorkspace projectRoot={PROJ_A} />);
    const overviewInput = await screen.findByLabelText("概述");

    // Start a clean silent refresh, then edit before it resolves
    dispatchFilesChanged(PROJ_A, ["02_世界设定/角色设定.md"]);
    await waitFor(() => expect(wsCalls).toBe(2));

    fireEvent.change(overviewInput, { target: { value: "本地修改概述" } });

    await act(async () => {
      refreshDeferred.resolve(okBody(makeSettingsWorkspaceView(PROJ_A, { chrASha: "9".repeat(64), chrAOverview: "外部改写概述" })));
      await Promise.resolve();
    });

    await userEvent.click(screen.getByTestId("settings-write-formal"));
    await waitFor(() => expect(screen.getByTestId("settings-conflict-dialog")).toBeInTheDocument());
    expect(savedBaseSha).toBe("1".repeat(64));
    expectNoExternalCalls();
  });

  it("D03_ui_steps13-04: StoryboardWorkspace in-flight reload does not revert shotId after switching shots", async () => {
    const viewA = makeStoryboardView(PROJ_A);
    const refreshDeferred = deferred<ApiRequestResult>();
    let storyboardCalls = 0;
    const api = routingApiRequest([
      {
        method: "GET",
        path: "/api/project/storyboard",
        respond: () => {
          storyboardCalls += 1;
          return storyboardCalls === 1 ? okBody(viewA) : refreshDeferred.promise;
        },
      },
      { method: "GET", path: DOCS_ROUTE, respond: () => okBody({ documents: [], warnings: [] }) },
      { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "default", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<StoryboardWorkspace projectRoot={PROJ_A} initialShotId="shot-001" />);
    await screen.findByLabelText("镜头名");

    dispatchFilesChanged(PROJ_A, ["03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md"]);
    await waitFor(() => expect(storyboardCalls).toBe(2));

    const shot2Row = screen.getAllByTestId("storyboard-shot-row").find((el) => el.getAttribute("data-shot-id") === "shot-002")!;
    await userEvent.click(within(shot2Row).getByRole("button", { name: /长街回望/u }));
    const actionInput = await screen.findByLabelText("画面与动作");
    fireEvent.change(actionInput, { target: { value: "长街灯火骤亮" } });

    await act(async () => {
      refreshDeferred.resolve(okBody(viewA));
      await Promise.resolve();
    });

    expect(screen.getByTestId("storyboard-shot-title")).toHaveTextContent("长街回望");
    expect(screen.getByLabelText("画面与动作")).toHaveValue("长街灯火骤亮");
    expectNoExternalCalls();
  });

  it("D03_ui_steps13-05: SettingsWorkspace in-flight reload does not revert entity selection after switching entries", async () => {
    const wsView = makeSettingsWorkspaceView(PROJ_A);
    const refreshDeferred = deferred<ApiRequestResult>();
    let wsCalls = 0;
    const api = routingApiRequest([
      {
        method: "GET",
        path: "/api/project/settings-entities",
        respond: () => {
          wsCalls += 1;
          return wsCalls === 1 ? okBody(wsView) : refreshDeferred.promise;
        },
      },
      { method: "GET", path: REFS_ROUTE, respond: () => okBody({ items: [], counts: {}, orphans: [] }) },
      { method: "GET", path: SETTING_MEDIA_ROUTE, respond: () => okBody({ kind: "foundation", stableId: CHR_A_ID, identityKey: `character:${CHR_A_ID}/foundation`, baseIdentityKey: null, base: null, own: null, history: [], blocker: null }) },
      { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "default", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<SettingsWorkspace projectRoot={PROJ_A} />);
    await screen.findByLabelText("设定名称");

    dispatchFilesChanged(PROJ_A, ["02_世界设定/角色设定.md"]);
    await waitFor(() => expect(wsCalls).toBe(2));

    await userEvent.click(screen.getByTestId(`settings-entry-${CHR_B_ID}`));
    expect(screen.getByLabelText("设定名称")).toHaveValue("小满");

    await act(async () => {
      refreshDeferred.resolve(okBody(wsView));
      await Promise.resolve();
    });

    expect(screen.getByLabelText("设定名称")).toHaveValue("小满");
    expectNoExternalCalls();
  });

  it("D03_ui_steps13-06: conflict dialog overwrite only passes resolution=overwrite for the reviewed parent entity", async () => {
    const saveCalls: Array<{ entityId: string; resolution?: string }> = [];
    const api = routingApiRequest([
      { method: "GET", path: "/api/project/settings-entities", respond: () => okBody(makeSettingsWorkspaceView(PROJ_A)) },
      { method: "GET", path: REFS_ROUTE, respond: () => okBody({ items: [], counts: {}, orphans: [] }) },
      { method: "GET", path: SETTING_MEDIA_ROUTE, respond: () => okBody({ kind: "foundation", stableId: CHR_A_ID, identityKey: `character:${CHR_A_ID}/foundation`, baseIdentityKey: null, base: null, own: null, history: [], blocker: null }) },
      { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "default", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
      {
        method: "POST",
        path: "/api/project/settings-entities/save",
        respond: (_m, _p, body) => {
          const payload = body as { entityId: string; resolution?: string };
          saveCalls.push({ entityId: payload.entityId, resolution: payload.resolution });
          if (payload.entityId === CHR_A_ID && payload.resolution !== "overwrite") {
            return conflictResponse(CHR_A_ID, "## 沈安\n磁盘版", "## 沈安\n本地版");
          }
          if (payload.entityId === CHR_A_ID && payload.resolution === "overwrite") {
            return okBody({
              entityId: CHR_A_ID,
              relPath: "02_世界设定/角色设定.md",
              fileSha256: "b".repeat(64),
              sectionSha256: "c".repeat(64),
              snapshotRelPath: ".cranefilm/snapshots/p.json",
              sectionText: "## 沈安\n新概述",
            });
          }
          return conflictResponse(STA_A_ID, "### 状态：雨夜斗笠\n磁盘版", "### 状态：雨夜斗笠\n本地版");
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<SettingsWorkspace projectRoot={PROJ_A} />);
    const overviewInput = await screen.findByLabelText("概述");
    fireEvent.change(overviewInput, { target: { value: "新概述" } });

    await userEvent.click(screen.getByTestId(`settings-state-tab-${STA_A_ID}`));
    const stateInput = await screen.findByLabelText("雨夜斗笠 · 外观特征");
    fireEvent.change(stateInput, { target: { value: "新斗篷" } });

    await userEvent.click(screen.getByTestId("settings-write-formal"));
    const dialog = await screen.findByTestId("settings-conflict-dialog");
    expect(within(dialog).getByTestId("settings-conflict-disk")).toHaveTextContent("沈安");

    saveCalls.length = 0;
    await userEvent.click(within(dialog).getByTestId("settings-conflict-overwrite"));

    await waitFor(() => {
      expect(saveCalls).toEqual([
        { entityId: CHR_A_ID, resolution: "overwrite" },
        { entityId: STA_A_ID, resolution: "check" },
      ]);
    });
    expect(screen.getByTestId("settings-conflict-disk")).toHaveTextContent("雨夜斗笠");
    expectNoExternalCalls();
  });

  it("D03_ui_steps13-07: ScriptWorkspace preserves concurrent edits typed during in-flight savePlanning", async () => {
    const docA: WorkspaceDocument = {
      id: "doc-a",
      title: "剧本A",
      relPath: "01_概念策划/剧本.md",
      content: "# 剧本A\n\n## 第 1 场 伞铺\n\n沈安擦伞。\n",
    };
    const saveDeferred = deferred<ApiRequestResult>();
    const api = routingApiRequest([
      { method: "GET", path: REFS_ROUTE, respond: () => okBody({ items: [], counts: {}, orphans: [] }) },
      { method: "GET", path: "/api/project/storyboard", respond: () => okBody(makeStoryboardView(PROJ_A)) },
      { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "default", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
      { method: "POST", path: "/api/project/planning/save", respond: () => saveDeferred.promise },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<ScriptWorkspace projectRoot={PROJ_A} documents={[docA]} />);
    await userEvent.click(screen.getByTestId("script-edit-toggle"));
    const editor = await screen.findByTestId("script-editor-input");
    fireEvent.change(editor, { target: { value: `${docA.content}\n第一版修改` } });
    await userEvent.click(screen.getByTestId("script-save-draft"));

    // Type additional content while savePlanning is still pending
    fireEvent.change(editor, { target: { value: `${docA.content}\n第一版修改\n并发追加` } });

    await act(async () => {
      saveDeferred.resolve(okBody({ status: "saved", relPath: docA.relPath, content: `${docA.content}\n第一版修改`, sha256: "e".repeat(64) }));
      await Promise.resolve();
    });

    expect(screen.getByTestId("script-editor-input")).toHaveValue(`${docA.content}\n第一版修改\n并发追加`);
    expect(screen.getByTestId("script-dirty-dot")).toBeInTheDocument();
    expectNoExternalCalls();
  });

  it("D03_ui_steps13-08: StoryboardWorkspace preserves concurrent edits typed during in-flight saveStoryboard", async () => {
    const viewA = makeStoryboardView(PROJ_A);
    const saveDeferred = deferred<ApiRequestResult>();
    const savedBodies: Array<{ segments?: Array<{ relPath: string; storyboardNumber?: number }> }> = [];
    const api = routingApiRequest([
      { method: "GET", path: "/api/project/storyboard", respond: () => okBody(viewA) },
      { method: "GET", path: DOCS_ROUTE, respond: () => okBody({ documents: [], warnings: [] }) },
      { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "default", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
      {
        method: "POST",
        path: "/api/project/storyboard/save",
        respond: (_method, _path, body) => {
          savedBodies.push(body as { segments?: Array<{ relPath: string; storyboardNumber?: number }> });
          return saveDeferred.promise;
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<StoryboardWorkspace projectRoot={PROJ_A} initialShotId="shot-001" />);
    const actionInput = await screen.findByLabelText("画面与动作");
    fireEvent.change(actionInput, { target: { value: "沈安推开木门V1" } });
    await userEvent.click(screen.getByTestId("storyboard-save"));

    // Edit again while save is in flight
    fireEvent.change(actionInput, { target: { value: "沈安推开木门V1并发追加" } });

    const savedShot = {
      ...viewA.scenes[0]!.groups[0]!.shots[0]!,
      summarySha256: "1".repeat(64),
      segments: [
        {
          ...viewA.scenes[0]!.groups[0]!.shots[0]!.segments[0]!,
          sha256: "2".repeat(64),
          fields: {
            ...viewA.scenes[0]!.groups[0]!.shots[0]!.segments[0]!.fields,
            action: "沈安推开木门V1",
          },
        },
      ],
    };
    await act(async () => {
      saveDeferred.resolve(okBody({
        shot: savedShot,
        baseline: { summarySha256: "1".repeat(64), segments: [{ relPath: savedShot.segments[0]!.relPath, sha256: "2".repeat(64) }] },
        receipt: { status: "success", files: [] },
        notes: [],
      }));
      await Promise.resolve();
    });

    expect(savedBodies[0]?.segments?.[0]).toMatchObject({
      relPath: viewA.scenes[0]!.groups[0]!.shots[0]!.segments[0]!.relPath,
      storyboardNumber: viewA.scenes[0]!.groups[0]!.shots[0]!.segments[0]!.number,
    });
    expect(screen.getByLabelText("画面与动作")).toHaveValue("沈安推开木门V1并发追加");
    expect(screen.getByTestId("storyboard-save")).toBeEnabled();
    expectNoExternalCalls();
  });

  it("CR3 #5: narrow storyboard-preview-overlay stacks above .ws-toolbar (z-[60])", async () => {
    const OriginalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class MockNarrowResizeObserver {
      private readonly cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) { this.cb = cb; }
      observe(target: Element) {
        this.cb([{ target, contentRect: { width: 600 } as DOMRectReadOnly } as ResizeObserverEntry], this as unknown as ResizeObserver);
      }
      unobserve() {}
      disconnect() {}
    };
    try {
      const api = routingApiRequest([
        { method: "GET", path: "/api/project/storyboard", respond: () => okBody(makeStoryboardView(PROJ_A)) },
        { method: "GET", path: DOCS_ROUTE, respond: () => okBody({ documents: [], warnings: [] }) },
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "default", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
      ]);
      installDesktopStub({ apiRequest: api });
      render(<StoryboardWorkspace projectRoot={PROJ_A} initialShotId="shot-001" />);
      await screen.findByLabelText("画面与动作");
      fireEvent.click(await screen.findByTestId("storyboard-preview-toggle"));
      const overlay = await screen.findByTestId("storyboard-preview-overlay");
      expect(overlay.className).toContain("z-[60]");
      expect(overlay.className).not.toContain("z-[45]");
      expectNoExternalCalls();
    } finally {
      globalThis.ResizeObserver = OriginalResizeObserver;
    }
  });

  it("D03_ui_steps13-09: SettingsWorkspace preserves concurrent edits typed during in-flight saveEntity", async () => {
    const saveDeferred = deferred<ApiRequestResult>();
    const api = routingApiRequest([
      { method: "GET", path: "/api/project/settings-entities", respond: () => okBody(makeSettingsWorkspaceView(PROJ_A)) },
      { method: "GET", path: REFS_ROUTE, respond: () => okBody({ items: [], counts: {}, orphans: [] }) },
      { method: "GET", path: SETTING_MEDIA_ROUTE, respond: () => okBody({ kind: "foundation", stableId: CHR_A_ID, identityKey: `character:${CHR_A_ID}/foundation`, baseIdentityKey: null, base: null, own: null, history: [], blocker: null }) },
      { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "default", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
      { method: "POST", path: "/api/project/settings-entities/save", respond: () => saveDeferred.promise },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<SettingsWorkspace projectRoot={PROJ_A} />);
    const overviewInput = await screen.findByLabelText("概述");
    fireEvent.change(overviewInput, { target: { value: "修伞匠V1" } });
    await userEvent.click(screen.getByTestId("settings-write-formal"));

    // Type extra text while saveEntity is pending
    fireEvent.change(overviewInput, { target: { value: "修伞匠V1并发追加" } });

    await act(async () => {
      saveDeferred.resolve(okBody({
        entityId: CHR_A_ID,
        relPath: "02_世界设定/角色设定.md",
        fileSha256: "b".repeat(64),
        sectionSha256: "c".repeat(64),
        snapshotRelPath: ".cranefilm/snapshots/s1.json",
        sectionText: "## 沈安\n修伞匠V1",
      }));
      await Promise.resolve();
    });

    expect(screen.getByLabelText("概述")).toHaveValue("修伞匠V1并发追加");
    expect(screen.getByTestId("settings-write-formal")).toBeEnabled();
    expectNoExternalCalls();
  });

  it("D03_ui_steps13-10: ScriptWorkspace sourceLinks excludes shots starting on the next scene heading line", async () => {
    const scriptContent = [
      "# 测试剧本",
      "",
      "## 主要人物",
      "- 沈安",
      "",
      "",
      "",
      "",
      "",
      "## 第 1 场 伞铺", // line 10, endLine = 20 (exclusive)
      "",
      "沈安：早。",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "## 第 2 场 长街", // line 20
      "",
      "沈安：走吧。",
    ].join("\n");
    const docA: WorkspaceDocument = {
      id: "doc-script",
      title: "测试剧本",
      relPath: "01_概念策划/剧本.md",
      content: scriptContent,
    };
    const api = routingApiRequest([
      { method: "GET", path: REFS_ROUTE, respond: () => okBody({ items: [], counts: {}, orphans: [] }) },
      { method: "GET", path: "/api/project/storyboard", respond: () => okBody(makeStoryboardView(PROJ_A)) },
      { method: "GET", path: DOCS_ROUTE, respond: () => okBody({ documents: [], warnings: [] }) },
      { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "default", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<ScriptWorkspace projectRoot={PROJ_A} documents={[docA]} />);
    await userEvent.click(screen.getByTestId("script-more-toggle"));
    await userEvent.click(screen.getByTestId("script-source-toggle"));
    const panel = await screen.findByTestId("script-panel");
    await waitFor(() => {
      const links = within(panel).getAllByTestId("script-source-link");
      expect(links.some((el) => el.textContent?.includes("开场推门"))).toBe(true);
      expect(links.some((el) => el.textContent?.includes("长街回望"))).toBe(false);
    });
    expectNoExternalCalls();
  });

  it("D03_ui_steps13-12 (hook guard): useStructureEditor refuses re-checking confirmed after applyStructure fails", async () => {
    const api = routingApiRequest([
      { method: "GET", path: "/api/project/structure", respond: () => okBody(structureSnapshotFixture()) },
      { method: "GET", path: "/api/project/structure/draft", respond: () => okBody(null) },
      { method: "POST", path: "/api/project/structure/preview", respond: () => okBody(structurePreviewFixture()) },
      {
        method: "POST",
        path: /\/api\/project\/structure\/preview\/.+\/apply$/u,
        respond: () => {
          throw new Error("transient apply failure");
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });
    setOpenSummary(SUMMARY_FIXTURE);

    const { result } = renderHook(() => useStructureEditor({ shotId: "shot-001", summary: SUMMARY_FIXTURE, defaultOpen: true }));
    await waitFor(() => expect(result.current.stage).toBe("ready"));

    await act(async () => {
      await result.current.previewOperation();
    });
    expect(result.current.stage).toBe("awaiting-confirmation");

    act(() => {
      result.current.setConfirmed(true);
    });
    expect(result.current.canWrite).toBe(true);

    await act(async () => {
      await result.current.applyPreview();
    });
    expect(result.current.stage).toBe("failed");
    expect(result.current.confirmed).toBe(false);
    expect(result.current.canWrite).toBe(false);

    // Attempting to re-check confirmation while failed must not flip confirmed back to true
    act(() => {
      result.current.setConfirmed(true);
    });
    expect(result.current.confirmed).toBe(false);
    expect(result.current.canWrite).toBe(false);
    expectNoExternalCalls();
  });

  it("D03_ui_steps13-13: sanitizeVisibleMessage preserves ratios and CJK slash phrases while shortening paths", () => {
    expect(sanitizeVisibleMessage("已写入 0/3 项，每镜保留 1/6 个分镜")).toBe("已写入 0/3 项，每镜保留 1/6 个分镜");
    expect(sanitizeVisibleMessage("请检查 场/组/镜头 层级")).toBe("请检查 场/组/镜头 层级");
    expect(sanitizeVisibleMessage("读取失败：03_分镜与镜头/场-01/镜头-001.md")).toBe("读取失败：镜头-001.md");
  });

  it("D03_ui_steps13-14: markdownOutline handles nested fences, info-string closing lines, and trailing #", () => {
    const md = [
      "# 总标题",
      "````markdown",
      "```js",
      "# comment inside nested fence",
      "```",
      "````not-a-close",
      "# still inside fence",
      "````",
      "## C#",
      "### Heading With Closing ###",
    ].join("\n");
    expect(markdownOutline(md)).toEqual([
      { level: 1, text: "总标题", line: 1 },
      { level: 2, text: "C#", line: 9 },
      { level: 3, text: "Heading With Closing", line: 10 },
    ]);
  });

  it("D03_ui_steps13-15: sceneParagraphs splits consecutive speakers and supports wrapped dialogue", () => {
    const script = [
      "# 雨夜",
      "",
      "## 主要人物",
      "- 小满",
      "- 沈安",
      "",
      "## 第 1 场 伞铺",
      "",
      "小满：你听见了吗？",
      "沈安：听见了，",
      "别慌先关门。",
    ].join("\n");
    const parsed = parseScriptDocument(script);
    const dialogues = parsed.scenes[0]!.paragraphs.filter((p) => p.kind === "dialogue");
    expect(dialogues).toHaveLength(2);
    expect(dialogues[0]).toMatchObject({ speaker: "小满", speech: "你听见了吗？" });
    expect(dialogues[1]).toMatchObject({ speaker: "沈安", speech: "听见了，\n别慌先关门。" });
    const castCount = new Set(dialogues.map((d) => d.speaker)).size;
    expect(castCount).toBe(2);
  });

  it("D03_ui_steps13-16: SettingsWorkspace disables settings-leave-save and shows read-only notice for recovered stash in read-only mode", async () => {
    saveHotExitStash(`settings:${PROJ_A}`, {
      draft: {
        [CHR_A_ID]: {
          overview: "从暂存恢复的未保存概述",
        },
      },
    });
    const api = routingApiRequest([
      { method: "GET", path: "/api/project/settings-entities", respond: () => okBody(makeSettingsWorkspaceView(PROJ_A)) },
      { method: "GET", path: REFS_ROUTE, respond: () => okBody({ items: [], counts: {}, orphans: [] }) },
      { method: "GET", path: SETTING_MEDIA_ROUTE, respond: () => okBody({ kind: "foundation", stableId: CHR_A_ID, identityKey: `character:${CHR_A_ID}/foundation`, baseIdentityKey: null, base: null, own: null, history: [], blocker: null }) },
      { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "readonly", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<SettingsWorkspace projectRoot={PROJ_A} />);
    await waitFor(() => expect(screen.getByLabelText("概述")).toHaveValue("从暂存恢复的未保存概述"));
    await waitFor(() => expect(screen.getByLabelText("概述")).toHaveAttribute("readonly"));

    await userEvent.click(screen.getByTestId(`settings-entry-${CHR_B_ID}`));
    const leaveDialog = await screen.findByTestId("settings-leave-dialog");
    expect(within(leaveDialog).getByTestId("settings-leave-save")).toBeDisabled();
    expect(within(leaveDialog).getByTestId("settings-leave-readonly-notice")).toHaveTextContent("只读模式：仅可查看，不可修改");
    clearHotExitStash(`settings:${PROJ_A}`);
    expectNoExternalCalls();
  });

  it("D03_ui_steps13-12: StructurePreview disables confirmation checkbox and shows re-preview hint on failed stage", () => {
    const controller = {
      stage: "failed",
      preview: structurePreviewFixture(),
      nodesById: new Map(structureSnapshotFixture().nodes.map((node) => [node.id, node])),
      receipt: null,
      confirmed: false,
      busy: false,
      readOnly: false,
      canWrite: false,
      setConfirmed: vi.fn(),
      applyPreview: vi.fn(async () => undefined),
    } as unknown as StructureEditorController;

    render(<StructurePreview controller={controller} />);
    expect(screen.getByRole("checkbox")).toBeDisabled();
    expect(screen.getByTestId("structure-repreview-hint")).toHaveTextContent("请重新点击预览后再确认写入。");
  });
});
