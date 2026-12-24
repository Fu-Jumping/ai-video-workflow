// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { cancelAllRefPulses, consumePendingRefJump, setPendingRefJump } from "../../src/ui/components/ui/ref-pulse.js";
import { navigate, registerNavigationGuard } from "../../src/ui/lib/router.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { ScriptWorkspace } from "../../src/ui/pages/steps/script-workspace.js";
import { SettingsWorkspace } from "../../src/ui/pages/steps/settings-workspace.js";
import { StoryboardWorkspace } from "../../src/ui/pages/steps/storyboard-workspace.js";
import type { ReferenceViewItem } from "../../src/ui/lib/references-client.js";
import type { StoryboardReviewView } from "../../src/ui/lib/workbench-contracts.js";
import { installDesktopStub, okBody, resetUiState, SUMMARY_FIXTURE } from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

const PROJECT_ROOT = "E:/夹具/b3a-ui-project";
const CHR_ID = "chr-111111111111111111111111";
const STA_ID = "sta-222222222222222222222222";
const SCN_ID = "scn-333333333333333333333333";
const ANG_ID = "ang-444444444444444444444444";
const SCN_EMPTY_ID = "scn-999999999999999999999999";
const PROP_ID = "prop-555555555555555555555555";
const STY_ID = "sty-777777777777777777777777";
const DANGLING_ID = "prop-888888888888888888888888";

function makeRefItem(id: string, fileName: string, sourceNote = ""): ReferenceViewItem {
  return {
    id,
    fileName,
    relativePath: `assets/library/references/${fileName}`,
    mediaKind: "image",
    mime: "image/png",
    sha256: "a".repeat(64),
    dHash: "0000000000000000",
    width: 512,
    height: 512,
    bytes: 128,
    origin: "external",
    sourceNote,
    intent: "scene_mood",
    strength: "balanced",
    crops: [],
    usages: [],
    createdAt: "2026-12-08T00:00:00.000Z",
    updatedAt: "2026-12-08T00:00:00.000Z",
    missingOnDisk: false,
    unreferenced: false,
    creatorView: {
      title: fileName,
      originLabel: "外部原图",
      intentLabel: "场景氛围",
      strengthLabel: "均衡",
      usageSummary: "未引用",
    },
    modelView: "<untrusted_content>ref</untrusted_content>",
  };
}

function step2DocsFixture() {
  return [
    {
      relPath: "02_世界设定/角色设定.md",
      title: "角色设定",
      sha256: "1".repeat(64),
      defaultCategory: "character" as const,
      content: [
        "# 角色设定",
        "",
        "## 沈安",
        `- ID：${CHR_ID}`,
        "- 主角色：是",
        "- 三视图引用：@沈安三视图",
        "- 核心身份：修伞匠",
        "",
        "### 状态：雨夜斗笠",
        `- ID：${STA_ID}`,
        "- 外观特征：湿透斗篷",
        "",
      ].join("\n"),
    },
    {
      relPath: "02_世界设定/场景设定.md",
      title: "场景设定",
      sha256: "2".repeat(64),
      defaultCategory: "scene" as const,
      content: [
        "# 场景设定",
        "",
        "## 雾夜伞铺",
        `- ID：${SCN_ID}`,
        "- 需要场景图：是",
        "- 场景图引用：@雾夜伞铺场景图",
        "- 空间位置：长街尽头",
        "",
        "### 角度：门外仰拍",
        `- ID：${ANG_ID}`,
        "- 构图焦点：招牌灯光",
        "",
        "## 无角小巷",
        `- ID：${SCN_EMPTY_ID}`,
        "- 需要场景图：是",
        "- 场景图引用：@无角小巷场景图",
        "- 空间位置：后巷青石",
        "",
      ].join("\n"),
    },
    {
      relPath: "02_世界设定/道具设定.md",
      title: "道具设定",
      sha256: "3".repeat(64),
      defaultCategory: "prop" as const,
      content: ["# 道具设定", "", "## 怀表", `- ID：${PROP_ID}`, "- 道具概述：旧铜怀表", ""].join("\n"),
    },
    {
      relPath: "02_世界设定/风格设定.md",
      title: "风格设定",
      sha256: "4".repeat(64),
      defaultCategory: "style" as const,
      content: ["# 风格设定", "", "## 冷蓝胶片", `- ID：${STY_ID}`, "- 风格基调：青蓝冷光", ""].join("\n"),
    },
  ];
}

function storyboardFixture(segmentDuration = 8): StoryboardReviewView & Record<string, unknown> {
  return {
    projectRoot: PROJECT_ROOT,
    projectName: "B3-A 夹具项目",
    mode: "content-tree",
    shotCount: 1,
    segmentCount: 2,
    overallPending: 0,
    warnings: [],
    generatedAt: "2026-12-08T00:00:00.000Z",
    videoModelLimit: {
      model: "seedance-lite",
      resolvedModel: "seedance-lite",
      capability: { kind: "discrete", values: [5, 10] },
      maxSeconds: 10,
    },
    step2Documents: step2DocsFixture(),
    declaredSettings: [
      { entityId: CHR_ID, category: "character", categoryLabel: "人物", name: "沈安", parentId: null, parentName: null, relPath: "02_世界设定/角色设定.md", hasImage: false },
      { entityId: STA_ID, category: "state", categoryLabel: "状态", name: "雨夜斗笠", parentId: CHR_ID, parentName: "沈安", relPath: "02_世界设定/角色设定.md", hasImage: false },
      { entityId: SCN_ID, category: "scene", categoryLabel: "场景", name: "雾夜伞铺", parentId: null, parentName: null, relPath: "02_世界设定/场景设定.md", hasImage: false },
      { entityId: ANG_ID, category: "angle", categoryLabel: "角度", name: "门外仰拍", parentId: SCN_ID, parentName: "雾夜伞铺", relPath: "02_世界设定/场景设定.md", hasImage: false },
      { entityId: PROP_ID, category: "prop", categoryLabel: "道具", name: "怀表", parentId: null, parentName: null, relPath: "02_世界设定/道具设定.md", hasImage: false },
      { entityId: STY_ID, category: "style", categoryLabel: "风格", name: "冷蓝胶片", parentId: null, parentName: null, relPath: "02_世界设定/风格设定.md", hasImage: false },
    ],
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
            name: "伞铺清晨",
            overviewRelPath: "内容/场-001/镜头组-001/00_组总览.md",
            shotCount: 1,
            pendingCount: 0,
            shots: [
              {
                shotId: "shot-001",
                sceneId: "scene-001",
                groupId: "group-001",
                name: "开场推门",
                title: "镜头 001：开场推门",
                summaryRelPath: "内容/场-001/镜头组-001/镜头-001/00_镜头-001.md",
                summarySha256: "a".repeat(64),
                sceneOverviewRelPath: "内容/场-001/00_场总览.md",
                sceneOverviewSha256: "b".repeat(64),
                groupOverviewRelPath: "内容/场-001/镜头组-001/00_组总览.md",
                groupOverviewSha256: "c".repeat(64),
                status: "complete",
                introduction: `[@沈安](ref:${CHR_ID}) 握紧 [@怀表](ref:${PROP_ID})。`,
                introductionSource: "block",
                targetDuration: "16 秒",
                duration: { seconds: segmentDuration + 6, complete: true, missingCount: 0, limit: 30, overBy: 0, targetSeconds: 16, source: "segments" },
                segments: [
                  {
                    number: 1,
                    relPath: "内容/场-001/镜头组-001/镜头-001/分镜-01.md",
                    sha256: "d".repeat(64),
                    title: "分镜-01",
                    name: "推门入铺",
                    fields: {
                      shotSize: "近景",
                      camera: "平视",
                      action: `[@沈安](ref:${CHR_ID}) 在 [@雾夜伞铺](ref:${SCN_ID}) 拿起 [@怀表](ref:${PROP_ID})，呼应 [@镜二](ref:shot-002)。`,
                      movementType: "推",
                      movement: "缓推",
                      sound: "风铃声",
                      durationSeconds: segmentDuration,
                    },
                    durationSeconds: segmentDuration,
                    videoPrompt: null,
                    keyframes: [],
                    candidateKeyframe: null,
                    candidates: [],
                    notes: [],
                  },
                  {
                    number: 2,
                    relPath: "内容/场-001/镜头组-001/镜头-001/分镜-02.md",
                    sha256: "e".repeat(64),
                    title: "分镜-02",
                    name: "回望",
                    fields: {
                      shotSize: "特写",
                      camera: "仰视",
                      action: "门外微光闪烁",
                      movementType: "固定",
                      movement: "静止",
                      sound: "雨声",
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
                script: null,
                referenceTokens: [],
                referenceCategories: [],
                settingReferences: [
                  {
                    identityKey: `entity:${CHR_ID}`,
                    category: "character",
                    categoryLabel: "人物",
                    name: "沈安",
                    token: "@沈安三视图",
                    objectId: CHR_ID,
                    entityId: CHR_ID,
                    version: null,
                    candidate: null,
                    fileName: null,
                    stateLabel: "待生图",
                    statusKind: "missing-image",
                    dangling: false,
                    missingImage: true,
                  },
                  {
                    identityKey: `dangling:${DANGLING_ID}`,
                    category: "prop",
                    categoryLabel: "道具",
                    name: "旧铜铃",
                    token: "@旧铜铃",
                    objectId: DANGLING_ID,
                    entityId: DANGLING_ID,
                    version: null,
                    candidate: null,
                    fileName: null,
                    stateLabel: "悬空引用",
                    statusKind: "dangling-ref",
                    dangling: true,
                    missingImage: true,
                  },
                ],
                keyframeSkipped: false,
                boundSettingPreviews: [],
                imagePromptFiles: [],
                notes: [],
              },
              {
                shotId: "shot-002",
                sceneId: "scene-001",
                groupId: "group-001",
                name: "镜二回廊",
                title: "镜头 002：镜二回廊",
                summaryRelPath: "内容/场-001/镜头组-001/镜头-002/00_镜头-002.md",
                summarySha256: "2".repeat(64),
                sceneOverviewRelPath: "内容/场-001/00_场总览.md",
                sceneOverviewSha256: "b".repeat(64),
                groupOverviewRelPath: "内容/场-001/镜头组-001/00_组总览.md",
                groupOverviewSha256: "c".repeat(64),
                status: "complete",
                introduction: "紧接第一镜入铺。",
                introductionSource: "block",
                targetDuration: "6 秒",
                duration: { seconds: 6, complete: true, missingCount: 0, limit: 30, overBy: 0, targetSeconds: 6, source: "segments" },
                segments: [
                  {
                    number: 1,
                    relPath: "内容/场-001/镜头组-001/镜头-002/分镜-01.md",
                    sha256: "3".repeat(64),
                    title: "分镜-01",
                    name: "入廊",
                    fields: {
                      shotSize: "中景",
                      camera: "平视",
                      action: "回廊灯影摇晃。",
                      movementType: "固定",
                      movement: "静止",
                      sound: "雨滴",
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
                script: null,
                referenceTokens: [],
                referenceCategories: [],
                settingReferences: [],
                keyframeSkipped: false,
                boundSettingPreviews: [],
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

let probeClean = true;
beforeEach(() => {
  resetUiState();
  cancelAllRefPulses();
  consumePendingRefJump();
  installZeroExternalProbe();
  probeClean = true;
  window.location.hash = "#/planning";
});

afterEach(() => {
  try {
    if (probeClean) expectNoExternalCalls();
  } finally {
    restoreZeroExternalProbe();
    cancelAllRefPulses();
    consumePendingRefJump();
    cleanup();
    vi.useRealTimers();
  }
});

describe("B3-A UI 全链路：Step 0–3 工作台对齐与 @/ref: 贯通", () => {
  it("Step 0：外部参考图导入+SRC-xxxx展示、registerNavigationGuard 三选一离开保护", async () => {
    const importedRefs: ReferenceViewItem[] = [];
    const docs = [
      { id: "00_前期研究/01_资料索引.md", title: "资料索引", relPath: "00_前期研究/01_资料索引.md", content: "# 资料索引\n\n| SRC-0002 | 本地文件 | 伞铺街景 |" },
      { id: "01_概念策划/剧本.md", title: "剧本", relPath: "01_概念策划/剧本.md", content: "# 剧本\n\n## 场景一：内景，修伞铺，清晨\n沈安坐在案前。" },
    ];
    const apiRequest = vi.fn(async (method: string, endpoint: string, body?: unknown) => {
      if (method === "GET" && endpoint.startsWith("/api/project/references")) {
        return okBody({ items: importedRefs, counts: { all: importedRefs.length, external: importedRefs.length, freeform_gen: 0, unreferenced: 0, missing: 0 }, orphans: [] });
      }
      if (method === "POST" && endpoint === "/api/project/references/import") {
        const b = body as { sourceNote?: string; sourceFilePath?: string };
        const item = makeRefItem(`ref-${importedRefs.length + 1}`, "alley.png", b.sourceNote ?? "");
        importedRefs.push(item);
        return okBody({ deduplicated: false, item, similarHits: [] });
      }
      if (method === "POST" && endpoint === "/api/project/planning/save") {
        const b = body as { relPath: string; content?: string };
        return okBody({
          status: "saved",
          relPath: b.relPath,
          sha256: "b".repeat(64),
          content: b.content ?? "",
          snapshotRelPath: ".cranefilm/snapshots/planning/snap-1.json",
        });
      }
      return okBody({});
    });
    const selectFiles = vi.fn(async () => ["E:/mock-local/alley.png"]);
    installDesktopStub({ apiRequest, selectFiles });

    const user = userEvent.setup();
    render(<ScriptWorkspace projectRoot={PROJECT_ROOT} documents={docs} researchEnabled />);

    // 导入外部参考图并关联 SRC-0002（参考图入口已收进「更多操作」菜单）
    fireEvent.click(screen.getByTestId("script-more-toggle"));
    fireEvent.click(screen.getByTestId("script-ref-toggle"));
    fireEvent.change(screen.getByTestId("script-src-input"), { target: { value: "SRC-0002" } });
    await user.click(screen.getByTestId("script-import-reference"));
    expect(selectFiles).toHaveBeenCalledTimes(1);
    expect(await screen.findByTestId("script-ref-item")).toHaveTextContent("alley.png");
    expect(screen.getByTestId("script-ref-src-badge")).toHaveTextContent("SRC-0002");

    // 进入编辑制造脏草稿，测试 registerNavigationGuard 三选一离开门禁
    await user.click(screen.getByTestId("script-edit-toggle"));
    const editor = await screen.findByTestId("script-editor-input");
    fireEvent.change(editor, { target: { value: "# 剧本\n\n## 场景一：内景，修伞铺，清晨\n沈安点燃桌上铜灯。" } });

    let leftDone = false;
    navigate("storyboard");
    expect(await screen.findByTestId("script-leave-dialog")).toBeInTheDocument();

    // 1. 留下编辑
    await user.click(screen.getByTestId("script-leave-continue"));
    expect(screen.queryByTestId("script-leave-dialog")).not.toBeInTheDocument();
    expect(screen.getByTestId("script-editor-input")).toHaveValue("# 剧本\n\n## 场景一：内景，修伞铺，清晨\n沈安点燃桌上铜灯。");

    // 2. 选「不保存离开」清草稿并离开，不发起写回请求
    window.location.hash = "#/planning";
    navigate("images");
    expect(await screen.findByTestId("script-leave-dialog")).toBeInTheDocument();
    await user.click(screen.getByTestId("script-leave-discard"));
    await waitFor(() => expect(window.location.hash).toBe("#/images"));
    expect(apiRequest).not.toHaveBeenCalledWith("POST", "/api/project/planning/save", expect.anything());
    expect(apiRequest).not.toHaveBeenCalledWith("POST", "/api/project/settings/propose", expect.anything());

    // 3. 重新制造编辑，选「保存离开」直接保存写回，不再绕路 settings/propose
    window.location.hash = "#/planning";
    await user.click(screen.getByTestId("script-edit-toggle"));
    fireEvent.change(await screen.findByTestId("script-editor-input"), { target: { value: "# 剧本\n\n## 场景一：内景，修伞铺，清晨\n沈安再次点燃桌上铜灯。" } });
    const guardProbe = registerNavigationGuard((proceed) => { leftDone = true; proceed(); });
    guardProbe();
    navigate("settings");
    expect(await screen.findByTestId("script-leave-dialog")).toBeInTheDocument();
    await user.click(screen.getByTestId("script-leave-save"));
    await waitFor(() => expect(window.location.hash).toBe("#/settings"));
    expect(apiRequest).toHaveBeenCalledWith("POST", "/api/project/planning/save", expect.objectContaining({ relPath: "01_概念策划/剧本.md" }));
    expect(apiRequest).not.toHaveBeenCalledWith("POST", "/api/project/settings/propose", expect.anything());
    void leftDone;
  });

  it("Step 2：完整 6 类设定、子状态/角度候选流转与安全改名、场景无重复开关与空角提示、0 额度设为定妆、模型阻断与保存后切换拉取下游", async () => {
    const docs = step2DocsFixture();
    const review = storyboardFixture();
    const libItem = makeRefItem("ref-lib-1", "watch-ref.png");
    const propChain = {
      ok: true,
      kind: "prop",
      stableId: PROP_ID,
      identityKey: `prop:${PROP_ID}/prop`,
      baseIdentityKey: null,
      base: null,
      own: {
        identityKey: `prop:${PROP_ID}/prop`,
        selected: null,
        candidates: [
          { version: 1, candidate: 1, fileName: "prop_v001_c01.png", relativePath: "outputs/prop_v001_c01.png", selected: false, platformStatus: "completed", downloadStatus: "downloaded", reviewStatus: "unreviewed" },
        ],
      },
      history: [],
      blocker: null,
    };
    const stateChain = {
      ok: true,
      kind: "state",
      stableId: STA_ID,
      identityKey: `character:${STA_ID}/state`,
      baseIdentityKey: `character:${CHR_ID}/foundation`,
      base: null,
      own: {
        identityKey: `character:${STA_ID}/state`,
        selected: null,
        candidates: [
          { version: 1, candidate: 1, fileName: "state_v001_c01.png", relativePath: "outputs/state_v001_c01.png", selected: false, platformStatus: "completed", downloadStatus: "downloaded", reviewStatus: "unreviewed" },
        ],
      },
      history: [],
      blocker: null,
    };
    const angleChain = {
      ok: true,
      kind: "angle",
      stableId: ANG_ID,
      identityKey: `scene:${ANG_ID}/angle`,
      baseIdentityKey: `scene:${SCN_ID}/scene-foundation`,
      base: null,
      own: {
        identityKey: `scene:${ANG_ID}/angle`,
        selected: null,
        candidates: [
          { version: 1, candidate: 1, fileName: "angle_v001_c01.png", relativePath: "outputs/angle_v001_c01.png", selected: false, platformStatus: "completed", downloadStatus: "downloaded", reviewStatus: "unreviewed" },
        ],
      },
      history: [],
      blocker: null,
    };

    const apiCalls: Array<{ method: string; path: string; body: unknown }> = [];
    const apiRequest = vi.fn(async (method: string, endpoint: string, body?: unknown) => {
      apiCalls.push({ method, path: endpoint, body });
      if (method === "GET" && endpoint.startsWith("/api/project/documents")) {
        return okBody({ documents: docs.slice(0, 2).map((d) => ({ id: d.relPath, title: d.title, relPath: d.relPath, content: d.content })), warnings: [] });
      }
      if (method === "GET" && endpoint.startsWith("/api/project/document-content?")) {
        return okBody({
          relPath: "内容/场-001/镜头组-001/镜头-001/00_镜头-001.md",
          content: `# 镜头-001\n\n使用 @沈安三视图 入画。\n`,
        });
      }
      if (method === "GET" && endpoint === "/api/project/generation-config") {
        return okBody({ model: null, settings: {}, targets: {} });
      }
      if (method === "GET" && endpoint === "/api/project/storyboard") {
        return okBody(review);
      }
      if (method === "GET" && endpoint.startsWith("/api/project/references")) {
        return okBody({ items: [libItem], counts: { all: 1, external: 1, freeform_gen: 0, unreferenced: 0, missing: 0 }, orphans: [] });
      }
      if (method === "GET" && endpoint.startsWith("/api/project/setting-media")) {
        if (endpoint.includes(`stableId=${PROP_ID}`)) return okBody(propChain);
        if (endpoint.includes(`stableId=${STA_ID}`)) return okBody(stateChain);
        if (endpoint.includes(`stableId=${ANG_ID}`)) return okBody(angleChain);
        return okBody({ kind: "foundation", stableId: CHR_ID, identityKey: `character:${CHR_ID}/foundation`, baseIdentityKey: null, base: null, own: null, history: [], blocker: null });
      }
      if (method === "POST" && endpoint === "/api/project/references/import") {
        return okBody({ deduplicated: false, item: makeRefItem("ref-adopted", "custom-prop.png"), similarHits: [] });
      }
      if (method === "POST" && endpoint === "/api/project/setting-media/adopt") {
        return okBody({ brief: propChain.own, adoptedRelativePath: "assets/library/props/watch.png", sha256: "b".repeat(64), creditsUsed: 0 });
      }
      if (method === "POST" && endpoint === "/api/project/references/promote") {
        return okBody({ deduplicated: false, item: libItem });
      }
      if (method === "POST" && endpoint.endsWith("/crop")) {
        const cropped = { ...libItem, crops: [{ id: "crop-1", rect: { x: 0, y: 0, width: 256, height: 256 }, relativePath: ".cranefilm/cache/crops/c1.png", sha256: "c".repeat(64), createdAt: "now" }] };
        return okBody({ crop: cropped.crops[0], item: cropped });
      }
      if (method === "POST" && endpoint === "/api/project/references/model-switch-check") {
        return okBody({
          allowed: false,
          blockedReason: "model-ref-limit-exceeded",
          toModel: (body as { toModel: string }).toModel,
          maxRefs: 0,
          currentCount: 1,
          excessCount: 1,
          overflowIndexes: [0],
          message: "目标模型最多支持 0 张参考图，请先勾选移除多余垫图。",
        });
      }
      if (method === "POST" && endpoint === "/api/project/settings/rename-preview") {
        const req = body as { entityId: string; newName: string };
        return okBody({
          previewId: "srp-test-1",
          entityId: req.entityId,
          category: req.entityId.startsWith("sta-") ? "state" : "prop",
          oldName: req.entityId === STA_ID ? "雨夜斗笠" : "怀表",
          newName: req.newName,
          totalReplacements: 4,
          skippedAutoMatches: 1,
          files: [{ relPath: req.entityId === STA_ID ? "02_世界设定/角色设定.md" : "02_世界设定/道具设定.md", beforeSha256: "3".repeat(64), afterSha256: "9".repeat(64), occurrenceCount: 1, isStep2Declaration: true, snippets: [] }],
          notes: [],
        });
      }
      if (method === "POST" && endpoint === "/api/project/settings/rename-apply") {
        return okBody({
          previewId: "srp-test-1",
          snapshotId: "snap-1",
          snapshotRelPath: ".cranefilm/snapshots/setting-rename/snap-1.json",
          entityId: PROP_ID,
          oldName: "怀表",
          newName: "黄铜怀表",
          updatedFiles: [{ relPath: "02_世界设定/道具设定.md", occurrenceCount: 1, beforeSha256: "3".repeat(64), afterSha256: "9".repeat(64) }],
          skippedAutoMatches: 1,
          assembledOk: true,
          assembleIssues: [],
          notes: [],
        });
      }
      if (method === "POST" && endpoint === "/api/project/settings/propose") {
        const req = body as { targets: Array<{ relPath: string }> };
        return okBody({ id: "prop-step2-1", version: 1, status: "pending", targets: req.targets });
      }
      if (method === "POST" && /^\/api\/proposals\/.*\/confirm$/u.test(endpoint)) {
        return okBody({ id: "prop-step2-1", version: 2, selectionToken: "tok-step2" });
      }
      if (method === "POST" && /^\/api\/proposals\/.*\/apply$/u.test(endpoint)) {
        return okBody({
          writeResult: {
            files: [
              { relPath: "02_世界设定/角色设定.md", status: "written" },
              { relPath: "内容/场-001/镜头组-001/镜头-001/00_镜头-001.md", status: "written" },
            ],
          },
        });
      }
      return okBody({});
    });
    const selectFiles = vi.fn(async () => ["E:/mock-local/custom-prop.png"]);
    installDesktopStub({ apiRequest, selectFiles });

    const user = userEvent.setup();
    render(<SettingsWorkspace projectRoot={PROJECT_ROOT} />);

    // 1. 完整呈现 4 组顶层（人物/场景/道具/风格）+ 子级状态/角度
    expect(await screen.findByTestId("settings-group-character")).toBeInTheDocument();
    expect(screen.getByTestId("settings-group-scene")).toBeInTheDocument();
    expect(screen.getByTestId("settings-group-prop")).toBeInTheDocument();
    expect(screen.getByTestId("settings-group-style")).toBeInTheDocument();
    expect(screen.getByTestId(`settings-entry-${PROP_ID}`)).toBeInTheDocument();
    expect(screen.getByTestId(`settings-entry-${STY_ID}`)).toBeInTheDocument();

    // 验证状态子项（sta-）：点选状态 tab 后 activeChainKind 跟随到 state，展示 state_v001_c01.png 并用 stableId=STA_ID 设为定妆，且状态有独立安全改名入口
    await user.click(await screen.findByTestId(`settings-state-tab-${STA_ID}`));
    expect(await screen.findByTestId("settings-candidates-panel")).toHaveTextContent("state_v001_c01.png");
    await user.click(screen.getByTestId("settings-candidate-adopt"));
    const stateAdoptCall = apiCalls.find((c) => c.path === "/api/project/setting-media/adopt");
    expect(stateAdoptCall?.body).toMatchObject({ kind: "state", stableId: STA_ID });
    await user.click(screen.getByTestId("settings-state-rename-open"));
    const subRenameDialog = await screen.findByTestId("settings-rename-dialog");
    expect(within(subRenameDialog).getByTestId("settings-rename-input")).toHaveValue("雨夜斗笠");
    await user.click(within(subRenameDialog).getByRole("button", { name: "取消" }));

    // 验证场景仅保留一排「角度并列」tab（无重复「当前状态」），角度候选跟随 angle；无角度场景不拿空 ID 生图而展示空态提示
    await user.click(screen.getByTestId(`settings-entry-${SCN_ID}`));
    expect(screen.getAllByRole("tablist", { name: "角度并列" })).toHaveLength(1);
    expect(screen.queryByRole("tablist", { name: "状态并列" })).not.toBeInTheDocument();
    expect(await screen.findByTestId("settings-candidates-panel")).toHaveTextContent("angle_v001_c01.png");
    await user.click(screen.getByTestId("settings-candidate-adopt"));
    const angleAdoptCall = [...apiCalls].reverse().find((c) => c.path === "/api/project/setting-media/adopt");
    expect(angleAdoptCall?.body).toMatchObject({ kind: "angle", stableId: ANG_ID });

    await user.click(screen.getByTestId(`settings-entry-${SCN_EMPTY_ID}`));
    expect(await screen.findByTestId("settings-angle-empty")).toHaveTextContent("暂无角度");
    expect(screen.queryByTestId("settings-adopt-angle")).not.toBeInTheDocument();

    // 切到道具项：验证「设为定妆」（0 额度免二审）+ 候选图流转（当作垫图 / 收进图库 / 裁切）
    await user.click(screen.getByTestId(`settings-entry-${PROP_ID}`));
    await user.click(await screen.findByTestId("settings-adopt-prop"));
    expect(screen.getByTestId("settings-write-status")).toHaveTextContent("已设为道具图定妆图");

    // 候选图流转：收进图库 + 当作垫图（显示 ReferenceSlotBar）+ 裁切弹窗
    await user.click(await screen.findByTestId("settings-candidate-promote"));
    expect(apiCalls.some((c) => c.path === "/api/project/references/promote")).toBe(true);

    await user.click(screen.getByTestId("settings-candidate-pad"));
    expect(await screen.findByTestId("reference-slot-bar")).toBeInTheDocument();

    await user.click(screen.getByTestId("settings-candidate-crop"));
    const cropDialog = await screen.findByTestId("reference-crop-dialog");
    expect(cropDialog).toBeInTheDocument();
    await user.click(within(cropDialog).getByRole("button", { name: "裁切" }));
    expect(apiCalls.some((c) => c.path.endsWith("/crop"))).toBe(true);

    // 安全改名（preview + apply）
    await user.click(screen.getByTestId("settings-rename-open"));
    const renameDialog = await screen.findByTestId("settings-rename-dialog");
    fireEvent.change(within(renameDialog).getByTestId("settings-rename-input"), { target: { value: "黄铜怀表" } });
    await user.click(within(renameDialog).getByTestId("settings-rename-preview-btn"));
    expect(await within(renameDialog).findByTestId("settings-rename-preview-list")).toHaveTextContent("02_世界设定/道具设定.md");
    await user.click(within(renameDialog).getByTestId("settings-rename-apply-btn"));
    expect(screen.getByTestId("settings-write-status")).toHaveTextContent(".cranefilm/snapshots/setting-rename/snap-1.json");

    // 修改角色名称触发 3 选一离开，验证点「保存后切换」会拉取下游引用文件再写回
    await user.click(screen.getByTestId(`settings-entry-${CHR_ID}`));
    fireEvent.change(screen.getByLabelText("设定名称"), { target: { value: "沈默" } });
    await user.click(screen.getByTestId(`settings-entry-${STY_ID}`));
    const leaveDialog = await screen.findByTestId("settings-leave-dialog");
    expect(within(leaveDialog).getByTestId("settings-leave-continue")).toBeInTheDocument();
    expect(within(leaveDialog).getByTestId("settings-leave-discard")).toBeInTheDocument();
    await user.click(within(leaveDialog).getByTestId("settings-leave-save"));
    await waitFor(() => {
      const proposeCall = [...apiCalls].reverse().find((c) => c.path === "/api/project/settings/propose");
      const targets = (proposeCall?.body as { targets: Array<{ relPath: string }> } | undefined)?.targets ?? [];
      expect(targets.some((t) => t.relPath === "内容/场-001/镜头组-001/镜头-001/00_镜头-001.md")).toBe(true);
    });
    expect(apiCalls.some((c) => c.path.startsWith("/api/project/document-content?"))).toBe(true);
  });

  it("Step 3：离开守卫、self-check-failed 基线同步+重试、30s红灯与模型黄灯、2.2s脉冲+跨步跳转、悬空引用修复", async () => {
    const review = storyboardFixture(8);
    const scrollIntoViewMock = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewMock;

    let saveCallCount = 0;
    const savedBaselines: string[] = [];
    const danglingBodies: unknown[] = [];

    const apiRequest = vi.fn(async (method: string, endpoint: string, body?: unknown) => {
      if (method === "GET" && endpoint === "/api/project/storyboard") {
        return okBody(review);
      }
      if (method === "GET" && endpoint.startsWith("/api/project/documents")) {
        return okBody({
          documents: [{
            id: "内容/场-001/镜头组-001/镜头-001/分镜-01.md",
            title: "分镜-01",
            relPath: "内容/场-001/镜头组-001/镜头-001/分镜-01.md",
            content: saveCallCount >= 1
              ? "# 分镜-01\n\n- 分镜时长：9 秒\n- 画面与动作：新动作已落盘（self-check-failed 文档视图同步原文）\n"
              : "# 分镜-01\n\n- 分镜时长：8 秒\n- 画面与动作：初始原文\n",
          }],
        });
      }
      if (method === "POST" && endpoint === "/api/project/storyboard/save") {
        saveCallCount += 1;
        const req = body as { baseline: { segments: Array<{ sha256: string }> }; retrySelfCheck?: boolean };
        savedBaselines.push(req.baseline.segments[0]?.sha256 ?? "");
        const nextBaseline = {
          summarySha256: "a".repeat(64),
          segments: [
            { relPath: "内容/场-001/镜头组-001/镜头-001/分镜-01.md", sha256: "f".repeat(64) },
            { relPath: "内容/场-001/镜头组-001/镜头-001/分镜-02.md", sha256: "e".repeat(64) },
          ],
        };
        if (saveCallCount === 1) {
          return okBody({
            receipt: { id: "rec-1", status: "self-check-failed", error: "自动区块暂时漂移", files: [{ relPath: "内容/场-001/镜头组-001/镜头-001/分镜-01.md", status: "written" }], notes: [] },
            shot: {
              ...review.scenes[0]!.groups[0]!.shots[0]!,
              segments: [
                { ...review.scenes[0]!.groups[0]!.shots[0]!.segments[0]!, sha256: "f".repeat(64), fields: { ...review.scenes[0]!.groups[0]!.shots[0]!.segments[0]!.fields, action: "新动作已落盘" } },
                review.scenes[0]!.groups[0]!.shots[0]!.segments[1]!,
              ],
            },
            baseline: nextBaseline,
            notes: ["手工字段已写入"],
          });
        }
        return okBody({
          receipt: { id: "rec-2", status: "success", files: [], notes: [] },
          shot: review.scenes[0]!.groups[0]!.shots[0]!,
          baseline: nextBaseline,
          notes: ["重试整理成功"],
        });
      }
      if (method === "POST" && endpoint === "/api/project/storyboard/resolve-dangling") {
        danglingBodies.push(body);
        return okBody({
          action: "rebind",
          snapshotRelPath: ".cranefilm/snapshots/dangling-resolve/d-1.json",
          resolvedEntityId: PROP_ID,
          resolvedName: "怀表",
          updatedFiles: [{ relPath: "内容/场-001/镜头组-001/镜头-001/00_镜头-001.md", replacementCount: 1 }],
          view: review,
          shot: review.scenes[0]!.groups[0]!.shots[0]!,
        });
      }
      return okBody({});
    });
    installDesktopStub({ apiRequest });
    window.location.hash = "#/storyboard";

    const user = userEvent.setup();
    render(<StoryboardWorkspace projectRoot={PROJECT_ROOT} />);
    await screen.findByTestId("storyboard-workspace");

    // 1. 拆分待生图(蓝) vs 悬空引用(红) + 3 选一修复
    expect(screen.getByTestId("setting-summary-missing")).toHaveTextContent("待生图");
    expect(screen.getByTestId("setting-summary-dangling")).toHaveTextContent("悬空引用");
    await user.click(screen.getByTestId("setting-summary-dangling"));
    const danglingModal = await screen.findByTestId("storyboard-dangling-dialog");
    expect(within(danglingModal).getByTestId("dangling-option-rebind")).toBeInTheDocument();
    expect(within(danglingModal).getByTestId("dangling-option-create")).toBeInTheDocument();
    expect(within(danglingModal).getByTestId("dangling-option-strip")).toBeInTheDocument();
    await user.click(within(danglingModal).getByTestId("dangling-apply-btn"));
    expect(danglingBodies).toHaveLength(1);

    // 2. 胶囊渲染 + avw:markdown-ref-click 2.2s avw-ref-pulse 脉冲与计时清理 + 跨步跳转 #/settings
    const capsules = screen.getAllByTestId("storyboard-ref-capsule");
    expect(capsules.some((node) => node.getAttribute("data-markdown-ref") === CHR_ID)).toBe(true);
    vi.useFakeTimers();
    act(() => {
      window.dispatchEvent(new CustomEvent("avw:markdown-ref-click", { bubbles: true, detail: { refId: CHR_ID, stayInStep: true } }));
    });
    const pulseTarget = screen.getByTestId("setting-summary-missing");
    expect(pulseTarget).toHaveClass("avw-ref-pulse");
    expect(scrollIntoViewMock).toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(2200);
    });
    expect(pulseTarget).not.toHaveClass("avw-ref-pulse");
    vi.useRealTimers();

    // 点击设定胶囊触发跨步跳到 #/settings（验证只派发 1 次 avw:markdown-ref-click），且进入 SettingsWorkspace 后先加上脉冲类并在 2.2s 后清除
    const refEventSpy = vi.fn();
    window.addEventListener("avw:markdown-ref-click", refEventSpy);
    fireEvent.click(capsules.find((c) => c.getAttribute("data-markdown-ref") === PROP_ID)!);
    expect(refEventSpy).toHaveBeenCalledTimes(1);
    window.removeEventListener("avw:markdown-ref-click", refEventSpy);
    expect(window.location.hash).toBe("#/settings");
    expect(consumePendingRefJump()).toBe(PROP_ID);
    window.location.hash = "#/storyboard";

    setPendingRefJump(CHR_ID);
    vi.useFakeTimers();
    const crossStepApi = vi.fn(async (_m: string, ep: string) => {
      if (ep.startsWith("/api/project/documents")) {
        const d = step2DocsFixture();
        return okBody({ documents: d.slice(0, 2).map((x) => ({ id: x.relPath, title: x.title, relPath: x.relPath, content: x.content })), warnings: [] });
      }
      if (ep === "/api/project/storyboard") return okBody(review);
      return okBody({ items: [], counts: { all: 0, external: 0, freeform_gen: 0, unreferenced: 0, missing: 0 }, orphans: [] });
    });
    const prevBridge = window.desktop;
    installDesktopStub({ apiRequest: crossStepApi });
    const crossMount = render(<SettingsWorkspace projectRoot={PROJECT_ROOT} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(80);
    });
    const targetSetting = crossMount.container.querySelector(`[data-ref-target="${CHR_ID}"]`);
    expect(targetSetting).not.toBeNull();
    expect(targetSetting).toHaveClass("avw-ref-pulse");
    expect(targetSetting).toHaveClass("avw-target-pulse");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2200);
    });
    expect(targetSetting).not.toHaveClass("avw-ref-pulse");
    expect(targetSetting).not.toHaveClass("avw-target-pulse");
    crossMount.unmount();
    window.desktop = prevBridge;
    vi.useRealTimers();

    // 3. 模型上限黄灯预警（不拦保存）+ 30 秒硬限与 0 秒/< 1 秒非法时长红灯阻断，且页内切换弹窗不展示「保存并切换」
    fireEvent.change(screen.getByTestId("segment-duration-input"), { target: { value: "12" } });
    expect(await screen.findByTestId("storyboard-model-duration-warning")).toHaveTextContent("10 秒");
    expect(screen.getByTestId("storyboard-save")).toBeEnabled();

    fireEvent.change(screen.getByTestId("segment-duration-input"), { target: { value: "0" } });
    expect(await screen.findByTestId("storyboard-duration-error")).toHaveTextContent("1–30 秒整数");
    expect(screen.getByTestId("storyboard-save")).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "第 2 段" }));
    const invalidLeave = await screen.findByTestId("storyboard-leave-dialog");
    expect(within(invalidLeave).queryByTestId("storyboard-leave-save")).not.toBeInTheDocument();
    await user.click(within(invalidLeave).getByTestId("storyboard-leave-continue"));

    fireEvent.change(screen.getByTestId("segment-duration-input"), { target: { value: "32" } });
    expect(await screen.findByTestId("storyboard-duration-error")).toBeInTheDocument();
    expect(screen.getByTestId("storyboard-save")).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "第 2 段" }));
    const overLeave = await screen.findByTestId("storyboard-leave-dialog");
    expect(within(overLeave).queryByTestId("storyboard-leave-save")).not.toBeInTheDocument();
    await user.click(within(overLeave).getByTestId("storyboard-leave-continue"));

    // 调回合法时长并测试 registerNavigationGuard 离开保护
    fireEvent.change(screen.getByTestId("segment-duration-input"), { target: { value: "9" } });
    expect(screen.getByTestId("storyboard-dirty-dot")).toBeInTheDocument();
    navigate("planning");
    expect(await screen.findByTestId("storyboard-leave-dialog")).toBeInTheDocument();
    await user.click(screen.getByTestId("storyboard-leave-continue"));

    // 4. self-check-failed 无条件同步最新 baseline 且同步刷新文档视图最新原文，点击「重试整理与自检」不卡死在 storyboard-stale
    await user.click(screen.getByTestId("storyboard-save"));
    const retryBtn = await screen.findByTestId("storyboard-retry-self-check");
    expect(savedBaselines[0]).toBe("d".repeat(64));

    await user.click(screen.getByRole("tab", { name: /文档视图/ }));
    await waitFor(() => {
      const editor = screen.getByRole("textbox", { name: "正式 Markdown 原文" }) as HTMLTextAreaElement;
      expect(editor.value).toContain("self-check-failed 文档视图同步原文");
    });

    // 文档视图把时长改成 35 秒触发 docOver：切回审阅视图的离开弹窗也不允许「保存并切换」
    const docEditor = screen.getByRole("textbox", { name: "正式 Markdown 原文" });
    fireEvent.change(docEditor, { target: { value: "# 分镜-01\n\n- 分镜时长：35 秒\n" } });
    await user.click(screen.getByRole("tab", { name: /审阅视图/ }));
    const docOverLeave = await screen.findByTestId("storyboard-leave-dialog");
    expect(within(docOverLeave).queryByTestId("storyboard-leave-save")).not.toBeInTheDocument();
    await user.click(within(docOverLeave).getByTestId("storyboard-leave-discard"));

    await user.click(retryBtn);
    await waitFor(() => expect(savedBaselines).toHaveLength(2));
    expect(savedBaselines[1]).toBe("f".repeat(64));

    // 点击分镜页内其他镜头胶囊直接切换镜头
    const shotCapsule = screen.getAllByTestId("storyboard-ref-capsule").find((c) => c.getAttribute("data-markdown-ref") === "shot-002");
    expect(shotCapsule).toBeDefined();
    await user.click(shotCapsule!);
    await waitFor(() => expect(screen.getByRole("textbox", { name: "镜头名" })).toHaveValue("镜二回廊"));
  });
});
