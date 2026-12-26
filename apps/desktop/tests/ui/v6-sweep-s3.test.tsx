// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Step2SettingsWorkspaceView } from "../../src/service/project/setting-entities-service.js";
import { readHotExitStash } from "../../src/ui/lib/hot-exit-stash.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { ScriptWorkspace } from "../../src/ui/pages/steps/script-workspace.js";
import { resetScriptMemories } from "../../src/ui/pages/steps/script-memory.js";
import { getSettingsMemory, resetSettingsMemories } from "../../src/ui/pages/steps/settings-memory.js";
import { SettingsWorkspace } from "../../src/ui/pages/steps/settings-workspace.js";
import { resetStoryboardMemories } from "../../src/ui/pages/steps/storyboard-memory.js";
import { StoryboardWorkspace } from "../../src/ui/pages/steps/storyboard-workspace.js";
import { StructureEditPanel } from "../../src/ui/pages/workbench/structure-edit-panel.js";
import { SUMMARY_FIXTURE, errorBody, installDesktopStub, okBody, resetUiState, routingApiRequest } from "./helpers.js";
import { structurePreviewFixture, structureSnapshotFixture } from "./structure-edit-fixtures.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

const CHR_1 = "chr-aaaaaaaaaaaaaaaaaaaaaaaa";
const SCN_1 = "scn-aaaaaaaaaaaaaaaaaaaaaaaa";
const PROP_1 = "prop-aaaaaaaaaaaaaaaaaaaaaaaa";
const ROOT_DIR = path.resolve(import.meta.dirname, "../..");

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function makeStep2Workspace(projectRoot = "E:/夹具/S3设置项目", variantCount = 2): Step2SettingsWorkspaceView {
  const variants = Array.from({ length: variantCount }, (_, idx) => ({
    entityId: `sta-${String(idx + 1).padStart(24, "a")}`,
    category: "state" as const,
    name: idx === variantCount - 1 && variantCount > 8 ? "状态12" : `雨夜状态-${idx + 1}`,
    parentId: CHR_1,
    parentName: "沈安",
    relPath: "02_世界设定/角色/沈安/00_沈安.md",
    startLine: 15 + idx * 5,
    endLine: 19 + idx * 5,
    fileSha256: "1".repeat(64),
    sectionSha256: String((idx + 2) % 10).repeat(64),
    fields: [{ label: "外观特征", value: `造型 ${idx + 1}`, line: 17 + idx * 5 }],
    overview: `造型 ${idx + 1}`,
    basePrompt: `沈安造型 ${idx + 1}`,
    media: {
      identityKey: `character:sta-${String(idx + 1).padStart(24, "a")}/state`,
      kind: "state" as const,
      selected: null,
      candidateCount: 0,
      acceptedCount: 0,
      recheckCount: 0,
      unreviewedCount: 0,
      candidates: [],
      base: null,
      blocker: null,
      history: [],
    },
    linkedShots: [],
  }));

  return {
    projectRoot,
    groups: [
      {
        category: "character",
        label: "角色",
        relPath: "02_世界设定/角色",
        entities: [
          {
            entityId: CHR_1,
            category: "character",
            name: "沈安",
            relPath: "02_世界设定/角色/沈安/00_沈安.md",
            startLine: 5,
            endLine: 14,
            fileSha256: "1".repeat(64),
            sectionSha256: "2".repeat(64),
            fields: [
              { label: "核心身份", value: "修伞匠", line: 7 },
              { label: "行动习惯", value: "收伞先抖水", line: 8 },
            ],
            overview: "修伞匠",
            basePrompt: "沈安三视图",
            referenceToken: "@沈安三视图",
            isMain: true,
            media: {
              identityKey: `character:${CHR_1}/foundation`,
              kind: "foundation",
              selected: {
                version: 1,
                candidate: 1,
                fileName: "shenan.png",
                relativePath: `outputs/references/角色/${CHR_1}/foundation/shenan.png`,
                sha256: "a".repeat(64),
                readable: true,
              },
              candidateCount: 1,
              acceptedCount: 1,
              recheckCount: 0,
              unreviewedCount: 0,
              candidates: [
                {
                  version: 1,
                  candidate: 1,
                  fileName: "shenan.png",
                  relativePath: `outputs/references/角色/${CHR_1}/foundation/shenan.png`,
                  sha256: "a".repeat(64),
                  fileFound: true,
                  selected: true,
                  reviewStatus: "approved",
                  humanState: "accepted",
                },
              ],
              base: null,
              blocker: null,
              history: [],
            },
            variants,
            linkedShots: [],
          },
        ],
      },
      { category: "scene", label: "场景", relPath: "02_世界设定/场景", entities: [] },
      {
        category: "prop",
        label: "道具",
        relPath: "02_世界设定/道具",
        entities: [
          {
            entityId: PROP_1,
            category: "prop",
            name: "油纸伞",
            relPath: "02_世界设定/道具/油纸伞/00_油纸伞.md",
            startLine: 4,
            endLine: 8,
            fileSha256: "3".repeat(64),
            sectionSha256: "4".repeat(64),
            fields: [{ label: "道具概述", value: "竹骨油纸伞", line: 6 }],
            overview: "竹骨油纸伞",
            basePrompt: "油纸伞",
            referenceToken: "@油纸伞",
            media: {
              identityKey: `prop:${PROP_1}/prop`,
              kind: "prop",
              selected: null,
              candidateCount: 0,
              acceptedCount: 0,
              recheckCount: 0,
              unreviewedCount: 0,
              candidates: [],
              base: null,
              blocker: null,
              history: [],
            },
            variants: [],
            linkedShots: [],
          },
        ],
      },
      { category: "style", label: "风格", relPath: "02_世界设定/风格", entities: [] },
    ],
    overviewRelPath: "02_世界设定/00_设定总表.md",
    documents: [
      { relPath: "02_世界设定/00_设定总表.md", title: "世界设定总表", content: "# 世界设定总表\n", sha256: "5".repeat(64), defaultCategory: "character" },
      { relPath: "02_世界设定/角色/沈安/00_沈安.md", title: "沈安", content: "# 沈安\n", sha256: "1".repeat(64), defaultCategory: "character" },
      { relPath: "02_世界设定/道具/油纸伞/00_油纸伞.md", title: "油纸伞", content: "# 油纸伞\n\n- 所属：沈安\n- 避免：现代塑料\n", sha256: "3".repeat(64), defaultCategory: "prop" },
    ],
    entityCount: 2,
    variantCount,
    warnings: [],
  };
}

function makeStoryboardReview(projectRoot = "E:/夹具/S3分镜项目", maxSeconds = 45) {
  return {
    projectRoot,
    projectName: "S3分镜项目",
    mode: "content-tree" as const,
    shotCount: 2,
    segmentCount: 2,
    overallPending: 0,
    warnings: [],
    generatedAt: "2026-12-18T00:00:00.000Z",
    videoModelLimit: {
      model: "seedance-2.5",
      resolvedModel: "seedance-2.5",
      modelName: "Seedance 2.5",
      displayName: "Seedance 2.5",
      capability: { kind: "range", min: 1, max: maxSeconds },
      maxSeconds,
    },
    declaredSettings: [
      {
        entityId: CHR_1,
        category: "character" as const,
        categoryLabel: "人物",
        name: "沈安",
        parentId: null,
        parentName: null,
        relPath: "02_世界设定/角色/沈安/00_沈安.md",
        hasImage: true,
      },
    ],
    scenes: [
      {
        sceneId: "scene-001",
        name: "Rainy Street",
        overviewRelPath: "03_分镜与镜头/场-001/00_场总览.md",
        groupCount: 1,
        pendingCount: 0,
        groups: [
          {
            groupId: "group-001",
            sceneId: "scene-001",
            name: "开场组",
            overviewRelPath: "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md",
            shotCount: 1,
            pendingCount: 0,
            shots: [
              {
                shotId: "shot-001",
                shotNumberLabel: "01",
                sceneId: "scene-001",
                groupId: "group-001",
                name: "Opening Door",
                title: "镜头 001：Opening Door",
                summaryRelPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md",
                summarySha256: "a".repeat(64),
                sceneOverviewRelPath: "03_分镜与镜头/场-001/00_场总览.md",
                sceneOverviewSha256: "b".repeat(64),
                groupOverviewRelPath: "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md",
                groupOverviewSha256: "c".repeat(64),
                status: "complete" as const,
                introduction: "推门见雨。",
                introductionSource: "block" as const,
                targetDuration: "12 秒",
                duration: { seconds: 12, total: 12, complete: true, missingCount: 0, limit: maxSeconds, overBy: 0, targetSeconds: 12, source: "segments" as const },
                segments: [
                  {
                    number: 1,
                    relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
                    sha256: "d".repeat(64),
                    title: "分镜-01",
                    name: "推门",
                    fields: { shotSize: "中景", camera: "平视", action: `[@沈安](ref:${CHR_1}) 推开门。`, movementType: "推", movement: "慢推", sound: "雨声", durationSeconds: 12 },
                    durationSeconds: 12,
                    videoPrompt: "推门",
                    keyframes: [{ id: "keyframe-01", number: 1, moment: "推门", mappedSegment: 1, prompt: "推门瞬间", copyablePrompt: null }],
                    candidateKeyframe: "keyframe-01",
                    candidates: [],
                    notes: [],
                  },
                ],
                script: null,
                referenceTokens: ["@沈安三视图"],
                referenceCategories: [],
                settingReferences: [
                  {
                    identityKey: `entity:${CHR_1}`,
                    category: "character" as const,
                    categoryLabel: "人物",
                    name: "沈安",
                    token: "@沈安三视图",
                    objectId: CHR_1,
                    entityId: CHR_1,
                    version: 1,
                    candidate: 1,
                    fileName: "shenan.png",
                    stateLabel: "已定妆",
                    statusKind: "dangling-ref" as const,
                    dangling: true,
                    missingImage: false,
                  },
                ],
                imagePromptFiles: [],
                notes: [],
              },
            ],
          },
        ],
      },
      {
        sceneId: "scene-002",
        name: "Quiet Alley",
        overviewRelPath: "03_分镜与镜头/场-002/00_场总览.md",
        groupCount: 1,
        pendingCount: 0,
        groups: [
          {
            groupId: "group-002",
            sceneId: "scene-002",
            name: "巷尾组",
            overviewRelPath: "03_分镜与镜头/场-002/镜头组-002/00_镜头组总览.md",
            shotCount: 1,
            pendingCount: 0,
            shots: [
              {
                shotId: "shot-002",
                shotNumberLabel: "02",
                sceneId: "scene-002",
                groupId: "group-002",
                name: "Alley Walk",
                title: "镜头 002：Alley Walk",
                summaryRelPath: "03_分镜与镜头/场-002/镜头组-002/镜头-002/00_镜头-002.md",
                summarySha256: "e".repeat(64),
                sceneOverviewRelPath: "03_分镜与镜头/场-002/00_场总览.md",
                sceneOverviewSha256: "f".repeat(64),
                groupOverviewRelPath: "03_分镜与镜头/场-002/镜头组-002/00_镜头组总览.md",
                groupOverviewSha256: "g".repeat(64),
                status: "complete" as const,
                introduction: "独行巷尾。",
                introductionSource: "block" as const,
                targetDuration: "8 秒",
                duration: { seconds: 8, total: 8, complete: true, missingCount: 0, limit: maxSeconds, overBy: 0, targetSeconds: 8, source: "segments" as const },
                segments: [
                  {
                    number: 1,
                    relPath: "03_分镜与镜头/场-002/镜头组-002/镜头-002/分镜-01.md",
                    sha256: "h".repeat(64),
                    title: "分镜-01",
                    name: "背影",
                    fields: { shotSize: "远景", camera: "平视", action: "走向雨幕深处。", movementType: "跟", movement: "缓跟", sound: "脚步声", durationSeconds: 8 },
                    durationSeconds: 8,
                    videoPrompt: "独行",
                    keyframes: [{ id: "keyframe-01", number: 1, moment: "独行", mappedSegment: 1, prompt: "背影", copyablePrompt: null }],
                    candidateKeyframe: "keyframe-01",
                    candidates: [],
                    notes: [],
                  },
                ],
                script: null,
                referenceTokens: [],
                referenceCategories: [],
                settingReferences: [],
                imagePromptFiles: [],
                notes: [],
              },
            ],
          },
        ],
      },
    ],
  };
}

function makeScriptDocs() {
  return [
    {
      id: "01_概念策划/剧本.md",
      title: "云上早市",
      relPath: "01_概念策划/剧本.md",
      content: [
        "# 云上早市",
        "",
        "## 第 1 场 修伞铺",
        "",
        "内景 清晨",
        "",
        "[@沈安](ref:" + CHR_1 + ") 站在柜台后修伞。",
        "",
        "## 第 2 场 长巷",
        "",
        "外景 雨夜",
        "",
        "雨水顺着檐角落下。",
        "",
      ].join("\n"),
    },
    {
      id: "01_概念策划/故事内核.md",
      title: "故事内核",
      relPath: "01_概念策划/故事内核.md",
      content: [
        "# 故事内核",
        "",
        "## 一、项目基础",
        "",
        "- 项目名称：云上早市",
        "",
        "## 二、叙事基线",
        "",
        "- 核心冲突：恐惧与出发",
        "",
      ].join("\n"),
    },
  ];
}

interface MatchMediaStub {
  setWidth: (nextWidth: number) => void;
  restore: () => void;
}

function installMatchMediaStub(initialWidth = 1280): MatchMediaStub {
  let width = initialWidth;
  const originalMatchMedia = window.matchMedia;
  const registries = new Set<{ query: string; listeners: Set<(event: MediaQueryListEvent) => void> }>();

  const evalQuery = (query: string): boolean => {
    const maxMatch = query.match(/\(max-width:\s*(\d+)px\)/);
    if (maxMatch) return width <= Number(maxMatch[1]);
    const minMatch = query.match(/\(min-width:\s*(\d+)px\)/);
    if (minMatch) return width >= Number(minMatch[1]);
    return false;
  };

  Object.defineProperty(window, "innerWidth", { value: width, configurable: true, writable: true });
  window.matchMedia = ((query: string): MediaQueryList => {
    const entry = { query, listeners: new Set<(event: MediaQueryListEvent) => void>() };
    registries.add(entry);
    return {
      media: query,
      get matches() {
        return evalQuery(query);
      },
      onchange: null,
      addEventListener: (_type: string, listener: EventListenerOrEventListenerObject | null) => {
        if (typeof listener === "function") entry.listeners.add(listener as (event: MediaQueryListEvent) => void);
      },
      removeEventListener: (_type: string, listener: EventListenerOrEventListenerObject | null) => {
        if (typeof listener === "function") entry.listeners.delete(listener as (event: MediaQueryListEvent) => void);
      },
      addListener: (listener: ((this: MediaQueryList, ev: MediaQueryListEvent) => void) | null) => {
        if (typeof listener === "function") entry.listeners.add(listener as (event: MediaQueryListEvent) => void);
      },
      removeListener: (listener: ((this: MediaQueryList, ev: MediaQueryListEvent) => void) | null) => {
        if (typeof listener === "function") entry.listeners.delete(listener as (event: MediaQueryListEvent) => void);
      },
      dispatchEvent: () => true,
    } as MediaQueryList;
  }) as typeof window.matchMedia;

  return {
    setWidth(nextWidth: number) {
      width = nextWidth;
      Object.defineProperty(window, "innerWidth", { value: nextWidth, configurable: true, writable: true });
      for (const entry of registries) {
        const event = { matches: evalQuery(entry.query), media: entry.query } as MediaQueryListEvent;
        for (const listener of entry.listeners) listener(event);
      }
      window.dispatchEvent(new Event("resize"));
    },
    restore() {
      window.matchMedia = originalMatchMedia;
      registries.clear();
    },
  };
}

let viewportStub: MatchMediaStub | null = null;

beforeEach(() => {
  resetUiState();
  resetScriptMemories();
  resetSettingsMemories();
  resetStoryboardMemories();
  viewportStub = installMatchMediaStub(1280);
  window.scrollTo = vi.fn();
  Element.prototype.scrollIntoView = vi.fn();
  installZeroExternalProbe();
});

afterEach(() => {
  try {
    expectNoExternalCalls();
  } finally {
    viewportStub?.restore();
    viewportStub = null;
    restoreZeroExternalProbe();
    cleanup();
    resetUiState();
    resetScriptMemories();
    resetSettingsMemories();
    resetStoryboardMemories();
  }
});

describe("V6 Full UI Sweep · S3 Steps 1-3 & Structure Edit", () => {
  it("SW-P0-04: SettingsWorkspace 冲突覆盖失败后重置 busy 状态、展示错误提示并允许退出对话框", async () => {
    const ws = makeStep2Workspace("E:/夹具/S3冲突");
    const api = routingApiRequest([
      { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
      { method: "GET", path: "/api/project/settings-entities", respond: () => okBody(cloneJson(ws)) },
      { method: "GET", path: "/api/generation/platform-status", respond: () => okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "模拟" }) },
      { method: "GET", path: "/api/project/generation-config", respond: () => okBody({ model: "lib-image-2", settings: {}, targets: {} }) },
      { method: "GET", path: /^\/api\/project\/references/, respond: () => okBody({ items: [], counts: {}, orphans: [] }) },
      { method: "GET", path: /^\/api\/project\/setting-media/, respond: () => okBody({ kind: "foundation", stableId: CHR_1, identityKey: `character:${CHR_1}/foundation`, baseIdentityKey: null, base: null, own: null, history: [], blocker: null }) },
      {
        method: "POST",
        path: "/api/project/settings-entities/save",
        respond: (_m, _p, body) => {
          const req = body as { resolution?: "check" | "overwrite" };
          if (req.resolution === "overwrite") {
            return errorBody("disk-readonly", "目标设定文件写入被拒绝");
          }
          return {
            status: 409,
            body: {
              ok: false,
              error: {
                code: "setting-conflict",
                message: "冲突",
                details: {
                  entityId: CHR_1,
                  relPath: "02_世界设定/角色/沈安/00_沈安.md",
                  expectedSectionSha256: "2".repeat(64),
                  currentSectionSha256: "9".repeat(64),
                  expectedFileSha256: null,
                  currentFileSha256: "1".repeat(64),
                  diskSectionText: "## 沈安\n- 概述：外部版本",
                  diskFields: [],
                  proposedSectionText: "## 沈安\n- 概述：我的版本",
                },
              },
            },
          };
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<SettingsWorkspace projectRoot={ws.projectRoot} />);
    const overviewInput = await screen.findByLabelText("概述");
    fireEvent.change(overviewInput, { target: { value: "我的新版概述" } });

    fireEvent.click(await screen.findByTestId("settings-write-formal"));
    const dialog = await screen.findByTestId("settings-conflict-dialog");
    const overwriteBtn = within(dialog).getByTestId("settings-conflict-overwrite");
    fireEvent.click(overwriteBtn);

    const errBanner = await within(dialog).findByTestId("settings-conflict-error");
    expect(errBanner).toHaveAttribute("role", "alert");
    expect(errBanner).toHaveTextContent(/覆盖保存失败/);
    expect(overwriteBtn).toBeEnabled();

    fireEvent.click(within(dialog).getByRole("button", { name: "继续编辑" }));
    await waitFor(() => expect(screen.queryByTestId("settings-conflict-dialog")).not.toBeInTheDocument());
  });

  it("SW-P1-08: 只读模式下 Steps 1-3 工作台与 StructureEditPanel 展示只读提醒并禁用所有写入动作", async () => {
    setOpenSummary({ ...SUMMARY_FIXTURE, projectRoot: "E:/夹具/S3只读" });
    const ws = makeStep2Workspace("E:/夹具/S3只读");
    const sb = makeStoryboardReview("E:/夹具/S3只读");
    const docs = makeScriptDocs();

    const api = routingApiRequest([
      { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "readonly" }) },
      { method: "GET", path: /^\/api\/project\/documents\?step=planning/, respond: () => okBody({ documents: docs, warnings: [], researchEnabled: false }) },
      { method: "GET", path: /^\/api\/project\/documents\?step=storyboard/, respond: () => okBody({ documents: [], warnings: [] }) },
      { method: "GET", path: "/api/drafts", respond: () => okBody({ schemaVersion: 1, revision: 0, updatedAt: "", drafts: [] }) },
      { method: "GET", path: /^\/api\/project\/references/, respond: () => okBody({ items: [], counts: {}, orphans: [] }) },
      { method: "GET", path: "/api/project/storyboard", respond: () => okBody(sb) },
      { method: "GET", path: "/api/project/settings-entities", respond: () => okBody(ws) },
      { method: "GET", path: "/api/generation/platform-status", respond: () => okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "模拟" }) },
      { method: "GET", path: "/api/project/generation-config", respond: () => okBody({ model: "lib-image-2", settings: {}, targets: {} }) },
      { method: "GET", path: /^\/api\/project\/setting-media/, respond: () => okBody({ kind: "foundation", stableId: CHR_1, identityKey: `character:${CHR_1}/foundation`, baseIdentityKey: null, base: null, own: null, history: [], blocker: null }) },
      { method: "GET", path: "/api/project/structure", respond: () => okBody(structureSnapshotFixture()) },
      { method: "GET", path: "/api/project/structure/draft", respond: () => okBody(null) },
    ]);
    installDesktopStub({ apiRequest: api });

    // 1) Step 1 ScriptWorkspace
    const s1 = render(<ScriptWorkspace projectRoot={ws.projectRoot} />);
    expect(await screen.findByTestId("script-readonly-banner")).toBeInTheDocument();
    expect(screen.getByTestId("planning-save-btn")).toBeDisabled();
    expect(screen.getByTestId("script-add-scene-btn")).toBeDisabled();
    expect(screen.getByTestId("planning-create-open")).toBeDisabled();
    expect(screen.getByTestId("planning-research-toggle")).toBeDisabled();
    expect(screen.getByTestId("script-edit-toggle")).toBeDisabled();
    expect(screen.getByTestId("planning-impact-btn")).toBeEnabled();
    s1.unmount();

    // 2) Step 2 SettingsWorkspace
    const s2 = render(<SettingsWorkspace projectRoot={ws.projectRoot} />);
    expect(await screen.findByTestId("settings-readonly-banner")).toBeInTheDocument();
    expect(screen.getByTestId("settings-write-formal")).toBeDisabled();
    expect(screen.getByTestId("settings-save-draft")).toBeDisabled();
    expect(screen.getByTestId("settings-add-base-field")).toBeDisabled();
    expect(screen.getByTestId("settings-adopt-人物基底图")).toBeDisabled();
    expect(screen.getByLabelText("设定名称")).toHaveAttribute("readonly");
    expect(screen.queryByTestId("settings-create-character")).not.toBeInTheDocument();
    s2.unmount();

    // 3) Step 3 StoryboardWorkspace
    const s3 = render(<StoryboardWorkspace projectRoot={sb.projectRoot} />);
    expect(await screen.findByTestId("storyboard-readonly-banner")).toBeInTheDocument();
    expect(screen.getByTestId("storyboard-save")).toBeDisabled();
    expect(screen.getByTestId("storyboard-compact-structure-bar")).toBeDisabled();
    expect(screen.getByTestId("storyboard-bar-add-scene")).toBeDisabled();
    expect(screen.getByTestId("segment-duration-input")).toBeDisabled();
    expect(screen.getByTestId("storyboard-bind-setting-toggle")).toBeDisabled();
    expect(screen.getByLabelText("画面与动作")).toHaveAttribute("readonly");
    expect(screen.getByTestId("storyboard-materials-toggle")).toBeInTheDocument();
    s3.unmount();

    // 4) StructureEditPanel
    const s4 = render(<StructureEditPanel defaultOpen shotId="shot-001" />);
    expect(await screen.findByTestId("structure-readonly-notice")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "预览影响" })).toBeDisabled());
    s4.unmount();
  });

  it("SW-P1-15: StoryboardWorkspace 时长数字输入严格绑定 creativeLimit 上限", async () => {
    const sb = makeStoryboardReview("E:/夹具/S3上限", 45);
    const api = routingApiRequest([
      { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
      { method: "GET", path: "/api/project/storyboard", respond: () => okBody(sb) },
      { method: "GET", path: /^\/api\/project\/documents\?step=storyboard/, respond: () => okBody({ documents: [], warnings: [] }) },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<StoryboardWorkspace projectRoot={sb.projectRoot} />);
    const numInput = await screen.findByTestId("segment-duration-input");
    expect(numInput).toHaveAttribute("max", "45");
    fireEvent.change(numInput, { target: { value: "42" } });
    expect(screen.getByTestId("segment-duration")).toHaveTextContent("42 秒");
    expect(screen.queryByTestId("storyboard-duration-error")).not.toBeInTheDocument();
  });

  it("SW-P1-16: ScriptWorkspace 独立跟踪 storyboardDocsLoaded 且切换文件时重置 activeKey", async () => {
    const docs = makeScriptDocs();
    const sb = makeStoryboardReview("E:/夹具/S3来源");
    const api = routingApiRequest([
      { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
      { method: "GET", path: /^\/api\/project\/documents\?step=planning/, respond: () => okBody({ documents: docs, warnings: [], researchEnabled: false }) },
      { method: "GET", path: /^\/api\/project\/references/, respond: () => okBody({ items: [], counts: {}, orphans: [] }) },
      { method: "GET", path: "/api/project/storyboard", respond: () => okBody(sb) },
      {
        method: "GET",
        path: /^\/api\/project\/documents\?step=storyboard/,
        respond: () => okBody({ documents: [{ id: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md", title: "分镜-01", relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md", content: "# 分镜" }], warnings: [] }),
      },
    ]);
    installDesktopStub({ apiRequest: api });

    const user = userEvent.setup();
    render(<ScriptWorkspace projectRoot="E:/夹具/S3来源" />);
    await screen.findByTestId("script-stats");

    const scriptDirEntries = screen.getAllByTestId("script-directory-entry");
    await user.click(scriptDirEntries[1]!);
    await waitFor(() => expect(scriptDirEntries[1]).toHaveAttribute("aria-current", "location"));

    // 切到故事内核文件后，目录高亮应重置（不沿用旧剧本场次的 activeKey）
    const kernelBtn = within(screen.getByTestId("script-files")).getByRole("button", { name: /故事内核/ });
    await user.click(kernelBtn);
    expect(await screen.findByTestId("story-core-cards")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /长巷/ })).not.toBeInTheDocument();

    // 打开关联资料抽屉时，应独立加载下游分镜文件列表（storyboardDocsLoaded）
    await user.click(screen.getByTestId("script-more-toggle"));
    await user.click(screen.getByTestId("script-source-toggle"));
    await waitFor(() => expect(api.calls("GET", "/api/project/documents?step=storyboard")).toBeGreaterThanOrEqual(1));
  });

  it("SW-P1-17 & SW-P2-04: SettingsWorkspace 窄屏状态选择器显示真实名称、道具清单过滤与项目切换清理缓存", async () => {
    viewportStub?.setWidth(640);
    const wsA = makeStep2Workspace("E:/夹具/S3项目A", 10);
    const wsB = makeStep2Workspace("E:/夹具/S3项目B", 2);
    wsB.groups[0]!.entities[0]!.media.selected = null;
    wsB.groups[0]!.entities[0]!.media.candidates = [];

    const api = routingApiRequest([
      { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
      { method: "GET", path: "/api/project/settings-entities", respond: () => okBody(cloneJson(currentRoot === wsA.projectRoot ? wsA : wsB)) },
      { method: "GET", path: "/api/generation/platform-status", respond: () => okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "模拟" }) },
      { method: "GET", path: "/api/project/generation-config", respond: () => okBody({ model: "lib-image-2", settings: {}, targets: {} }) },
      { method: "GET", path: /^\/api\/project\/references/, respond: () => okBody({ items: [], counts: {}, orphans: [] }) },
      {
        method: "GET",
        path: /^\/api\/project\/setting-media/,
        respond: () => {
          if (currentRoot === wsA.projectRoot) {
            return okBody({
              kind: "foundation",
              stableId: CHR_1,
              identityKey: `character:${CHR_1}/foundation`,
              baseIdentityKey: null,
              base: null,
              own: { identityKey: `character:${CHR_1}/foundation`, selected: wsA.groups[0]!.entities[0]!.media.selected, candidates: wsA.groups[0]!.entities[0]!.media.candidates },
              history: [],
              blocker: null,
            });
          }
          return okBody({ kind: "foundation", stableId: CHR_1, identityKey: `character:${CHR_1}/foundation`, baseIdentityKey: null, base: null, own: null, history: [], blocker: null });
        },
      },
    ]);
    let currentRoot = wsA.projectRoot;
    installDesktopStub({ apiRequest: api });

    const { rerender } = render(<SettingsWorkspace projectRoot={wsA.projectRoot} />);
    const select = await screen.findByTestId("settings-state-select");
    const optionTexts = Array.from(select.querySelectorAll("option")).map((opt) => opt.textContent);
    expect(optionTexts[0]).toBe("雨夜状态-1");
    expect(optionTexts.at(-1)).toBe("12");

    // 窄屏右侧参考图抽屉展开态切换 aria-expanded
    const rightToggle = screen.getByTestId("settings-right-toggle");
    expect(rightToggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(rightToggle);
    expect(rightToggle).toHaveAttribute("aria-expanded", "true");

    // 旧道具清单总表已退役；按角色过滤时隐藏道具实体，恢复全类型后点击道具实体同步更新 entryId 记忆
    expect(screen.queryByTestId("settings-prop-inventory-nav")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("类型筛选"), { target: { value: "character" } });
    expect(screen.queryByTestId(`settings-entry-${PROP_1}`)).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("类型筛选"), { target: { value: "all" } });
    fireEvent.click(screen.getByTestId(`settings-entry-${PROP_1}`));
    expect(getSettingsMemory(wsA.projectRoot).entryId).toBe(PROP_1);

    // 切换 projectRoot 后清理旧项目媒体缓存
    currentRoot = wsB.projectRoot;
    rerender(<SettingsWorkspace projectRoot={wsB.projectRoot} />);
    await waitFor(() => expect(screen.getByTestId("settings-image-empty-人物基底图")).toBeInTheDocument());
  });

  it("SW-P1-18 & SW-P2-04: StoryboardWorkspace 清理干净草稿、响应 initialShotId、拦截脏草稿开结构弹窗、大小写无关检索及窄屏预览遮罩", async () => {
    const sb = makeStoryboardReview("E:/夹具/S3联动");

    const api = routingApiRequest([
      { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
      { method: "GET", path: "/api/project/storyboard", respond: () => okBody(sb) },
      { method: "GET", path: /^\/api\/project\/documents\?step=storyboard/, respond: () => okBody({ documents: [], warnings: [] }) },
      { method: "GET", path: "/api/project/structure", respond: () => okBody(structureSnapshotFixture()) },
      { method: "GET", path: "/api/project/structure/draft", respond: () => okBody(null) },
    ]);
    installDesktopStub({ apiRequest: api });

    const { rerender } = render(<StoryboardWorkspace projectRoot={sb.projectRoot} initialShotId="shot-001" />);
    await screen.findByTestId("storyboard-workspace");

    // 变更触发热退暂存、恢复干净值自动清理暂存；再次改脏后点击顶部结构编辑应拦截
    const actionArea = await screen.findByLabelText("画面与动作");
    fireEvent.change(actionArea, { target: { value: "未保存的新动作" } });
    await waitFor(() => expect(readHotExitStash(`storyboard:${sb.projectRoot}:shot-001`)).not.toBeNull());
    fireEvent.change(actionArea, { target: { value: `[@沈安](ref:${CHR_1}) 推开门。` } });
    await waitFor(() => expect(readHotExitStash(`storyboard:${sb.projectRoot}:shot-001`)).toBeNull());
    fireEvent.change(actionArea, { target: { value: "未保存的新动作" } });
    await waitFor(() => expect(readHotExitStash(`storyboard:${sb.projectRoot}:shot-001`)).not.toBeNull());

    fireEvent.click(screen.getByTestId("storyboard-compact-structure-bar"));
    const leaveDialog = await screen.findByTestId("storyboard-leave-dialog");
    expect(leaveDialog).toBeInTheDocument();
    fireEvent.click(within(leaveDialog).getByTestId("storyboard-leave-discard"));

    // 放弃后干净状态：热退缓存被清理，结构弹窗以 defaultOpen 立即展开
    await waitFor(() => expect(readHotExitStash(`storyboard:${sb.projectRoot}:shot-001`)).toBeNull());
    const structureDialog = await screen.findByTestId("storyboard-structure-dialog");
    expect(within(structureDialog).getByLabelText("名称")).toBeInTheDocument();
    fireEvent.click(within(structureDialog).getByRole("button", { name: "关闭结构编辑" }));

    // 外部 initialShotId 变更时，干净状态自动切到 shot-002
    rerender(<StoryboardWorkspace projectRoot={sb.projectRoot} initialShotId="shot-002" />);
    await waitFor(() => expect(screen.getByTestId("storyboard-shot-title")).toHaveTextContent("Alley Walk"));

    // 大小写无关按 shotId 过滤并隐藏空场
    fireEvent.change(screen.getByLabelText("筛选场名"), { target: { value: "OPENING" } });
    const scenes = screen.getAllByTestId("storyboard-scene");
    expect(scenes).toHaveLength(1);
    expect(scenes[0]).toHaveTextContent("Rainy Street");

    // 窄屏下预览遮罩可点击关闭
    fireEvent.change(screen.getByLabelText("筛选场名"), { target: { value: "" } });
    await act(async () => {
      viewportStub?.setWidth(640);
    });
    const previewToggle = await screen.findByTestId("storyboard-preview-toggle");
    fireEvent.click(previewToggle);
    const backdrop = await screen.findByTestId("storyboard-preview-backdrop");
    fireEvent.click(backdrop);
    await waitFor(() => expect(screen.queryByTestId("storyboard-preview-backdrop")).not.toBeInTheDocument());
  });

  it("SW-P1-18: StructureEditPanel 切换 shotId 时清空上一个镜头的旧预览状态", async () => {
    const user = userEvent.setup();
    setOpenSummary(SUMMARY_FIXTURE);
    const api = routingApiRequest([
      { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
      { method: "GET", path: "/api/project/structure", respond: () => okBody(structureSnapshotFixture()) },
      { method: "GET", path: "/api/project/structure/draft", respond: () => okBody(null) },
      { method: "POST", path: "/api/project/structure/preview", respond: () => okBody(structurePreviewFixture()) },
    ]);
    installDesktopStub({ apiRequest: api });

    const { rerender } = render(<StructureEditPanel defaultOpen shotId="shot-001" />);
    const nameInput = await screen.findByLabelText<HTMLInputElement>("名称");
    await waitFor(() => expect(nameInput).toBeEnabled());
    await user.type(nameInput, "·改");
    const previewBtn = await screen.findByRole("button", { name: "预览影响" });
    await waitFor(() => expect(previewBtn).toBeEnabled());
    await user.click(previewBtn);
    expect(await screen.findByTestId("structure-preview")).toBeInTheDocument();

    rerender(<StructureEditPanel defaultOpen shotId="shot-002" />);
    await waitFor(() => expect(screen.queryByTestId("structure-preview")).not.toBeInTheDocument());
  });

  it("SW-P2-04: ScriptWorkspace 批量导入参考图在部分失败时仍于 finally 刷新图库", async () => {
    let importCount = 0;
    const docs = makeScriptDocs();
    const api = routingApiRequest([
      { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
      { method: "GET", path: /^\/api\/project\/documents\?step=planning/, respond: () => okBody({ documents: docs, warnings: [], researchEnabled: false }) },
      { method: "GET", path: /^\/api\/project\/references/, respond: () => okBody({ items: [], counts: { all: 0, external: 0, freeform_gen: 0, unreferenced: 0, missing: 0 }, orphans: [] }) },
      {
        method: "POST",
        path: "/api/project/references/import",
        respond: () => {
          importCount += 1;
          if (importCount === 2) return errorBody("bad-file", "第二张文件损坏");
          return okBody({
            item: {
              id: "ref-1",
              fileName: "a.png",
              relativePath: "assets/references/a.png",
              sha256: "a".repeat(64),
              origin: "external",
              intent: "scene_mood",
              strength: "balanced",
            },
          });
        },
      },
    ]);
    installDesktopStub({
      apiRequest: api,
      selectFiles: vi.fn(async () => ["C:/fake/a.png", "C:/fake/b.png"]),
    });

    render(<ScriptWorkspace projectRoot="E:/夹具/S3导入" />);
    await screen.findByTestId("script-workspace");
    fireEvent.click(screen.getByTestId("script-ref-toggle"));
    const importBtn = await screen.findByTestId("script-import-reference");
    const listCallsBefore = api.calls("GET", "/api/project/references?filter=all");
    fireEvent.click(importBtn);

    await waitFor(() => expect(api.calls("GET", "/api/project/references?filter=all")).toBeGreaterThan(listCallsBefore));
  });

  it("SW-P0-12 / SW-P1-06 / SW-P2-08 / FP-06: 源码、CSS 清理与设计系统不变量护栏", () => {
    expect(existsSync(path.join(ROOT_DIR, "src/ui/pages/workbench/media-status-section.tsx"))).toBe(false);

    const step2Client = readFileSync(path.join(ROOT_DIR, "src/ui/lib/step2-settings-client.ts"), "utf8");
    for (const removed of ["planGeneration", "submitGeneration", "selectSettingCandidate", "reviewCandidate", "selectMediaCandidate", "getPlatformStatus"]) {
      expect(step2Client).not.toContain(removed);
    }

    const stepPageSource = readFileSync(path.join(ROOT_DIR, "src/ui/pages/steps/step-page.tsx"), "utf8");
    expect(stepPageSource).toContain("documents");
    expect(stepPageSource).toContain("loadDocuments");

    const storyboardSource = readFileSync(path.join(ROOT_DIR, "src/ui/pages/steps/storyboard-workspace.tsx"), "utf8");
    expect(storyboardSource).not.toContain("text-amber-300");
    expect(storyboardSource).not.toContain("text-sky-300");
    expect(storyboardSource).not.toContain("text-white");
    expect(storyboardSource).toContain("m3-sb-ref-fan-icon");

    const css = readFileSync(path.join(ROOT_DIR, "src/ui/design/v5/views-steps13.css"), "utf8");
    expect(css).toContain("container-name: steps13-workspace");
    expect(css).toContain(".cc-slider");
    expect(css).toContain('[data-theme="light"] .m3-drawer-backdrop.is-open');
    expect(css).toContain('[data-theme="light"] .pg-settings .m3-set-modal-backdrop');
    expect(css).toContain("@media (max-width: 960px)");
    for (const deadSelector of [
      ".planning-composer",
      ".planning-sync-grid",
      ".m3-set-cand-grid",
      ".m3-set-platform-banner",
      ".set-catalog-rail",
      ".storyboard-inline-field",
      ".m3-accent-link",
      ".writing-mode-vertical",
    ]) {
      expect(css).not.toContain(deadSelector);
    }
  });
});
