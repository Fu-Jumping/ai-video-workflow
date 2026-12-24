// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { sha256HexSync } from "../../src/ui/lib/steps13-client.js";
import { StepPage } from "../../src/ui/pages/steps/step-page.js";
import { ScriptWorkspace } from "../../src/ui/pages/steps/script-workspace.js";
import { resetScriptMemories } from "../../src/ui/pages/steps/script-memory.js";
import { StoryboardWorkspace } from "../../src/ui/pages/steps/storyboard-workspace.js";
import { SUMMARY_FIXTURE, installDesktopStub, okBody, resetUiState, routingApiRequest } from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

const CHR_ID = "chr-aaaaaaaaaaaaaaaaaaaaaaaa";
const SCN_ID = "scn-bbbbbbbbbbbbbbbbbbbbbbbb";

function buildStoryboardReviewFixture(overrides: Partial<{
  projectRoot: string;
  maxSeconds: number;
  seg1Seconds: number;
  seg2Seconds: number;
  boundScene: boolean;
}> = {}) {
  const projectRoot = overrides.projectRoot ?? "E:/夹具/UI3A项目";
  const seg1Seconds = overrides.seg1Seconds ?? 7;
  const seg2Seconds = overrides.seg2Seconds ?? 9;
  const maxSeconds = overrides.maxSeconds ?? 15;
  const boundScene = overrides.boundScene ?? false;

  const settingRefs = [
    {
      identityKey: `entity:${CHR_ID}`,
      category: "character" as const,
      categoryLabel: "人物",
      name: "沈安",
      token: "@沈安三视图",
      objectId: CHR_ID,
      entityId: CHR_ID,
      version: 1,
      candidate: 1,
      fileName: "shenan.png",
      stateLabel: "已定妆",
      statusKind: "ready" as const,
      dangling: false,
      missingImage: false,
    },
    ...(boundScene
      ? [{
          identityKey: `entity:${SCN_ID}`,
          category: "scene" as const,
          categoryLabel: "场景",
          name: "修伞铺",
          token: "@修伞铺场景图",
          objectId: SCN_ID,
          entityId: SCN_ID,
          version: null,
          candidate: null,
          fileName: null,
          stateLabel: "待生图",
          statusKind: "missing-image" as const,
          dangling: false,
          missingImage: true,
        }]
      : []),
  ];

  return {
    projectRoot,
    projectName: "UI3A测试项目",
    mode: "content-tree" as const,
    shotCount: 1,
    segmentCount: 2,
    overallPending: 0,
    warnings: [],
    generatedAt: "2026-12-09T00:00:00.000Z",
    videoModelLimit: {
      model: "star-video-v2",
      resolvedModel: "star-video-v2",
      modelName: "星光视频 2.0",
      displayName: "星光视频 2.0",
      capability: { kind: "range", min: 1, max: maxSeconds },
      maxSeconds,
    },
    declaredSettings: [
      {
        entityId: CHR_ID,
        category: "character",
        categoryLabel: "人物",
        name: "沈安",
        parentId: null,
        parentName: null,
        relPath: "02_世界设定/角色/沈安/00_沈安.md",
        hasImage: true,
      },
      {
        entityId: SCN_ID,
        category: "scene",
        categoryLabel: "场景",
        name: "修伞铺",
        parentId: null,
        parentName: null,
        relPath: "02_世界设定/场景/修伞铺/00_修伞铺.md",
        hasImage: false,
      },
    ],
    scenes: [
      {
        sceneId: "scene-001",
        name: "云上早市",
        overviewRelPath: "03_分镜与镜头/场-001/00_场总览.md",
        groupCount: 1,
        pendingCount: 0,
        groups: [
          {
            groupId: "group-001",
            sceneId: "scene-001",
            name: "铺内清晨",
            overviewRelPath: "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md",
            shotCount: 1,
            pendingCount: 0,
            shots: [
              {
                shotId: "shot-001",
                sceneId: "scene-001",
                groupId: "group-001",
                name: "开场点灯",
                title: "镜头 001：开场点灯",
                summaryRelPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md",
                summarySha256: "a".repeat(64),
                sceneOverviewRelPath: "03_分镜与镜头/场-001/00_场总览.md",
                sceneOverviewSha256: "b".repeat(64),
                groupOverviewRelPath: "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md",
                groupOverviewSha256: "c".repeat(64),
                status: "complete" as const,
                introduction: "沈安点燃桌上铜灯。",
                introductionSource: "block" as const,
                targetDuration: `${seg1Seconds + seg2Seconds} 秒`,
                duration: {
                  seconds: seg1Seconds + seg2Seconds,
                  total: seg1Seconds + seg2Seconds,
                  complete: true,
                  missingCount: 0,
                  limit: 30,
                  overBy: 0,
                  targetSeconds: seg1Seconds + seg2Seconds,
                  source: "segments" as const,
                },
                segments: [
                  {
                    number: 1,
                    relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
                    sha256: "d".repeat(64),
                    title: "分镜-01",
                    name: "点灯",
                    fields: {
                      shotSize: "中景",
                      camera: "平视",
                      action: `[@沈安](ref:${CHR_ID}) 点亮铜灯。`,
                      movementType: "固定",
                      movement: "稳定",
                      sound: "火柴声",
                      durationSeconds: seg1Seconds,
                    },
                    durationSeconds: seg1Seconds,
                    videoPrompt: "镜头1",
                    keyframes: [{ id: "keyframe-01", number: 1, moment: "点亮铜灯", mappedSegment: 1, prompt: "灯芯亮起", copyablePrompt: null }],
                    candidateKeyframe: "keyframe-01",
                    candidates: [],
                    notes: [],
                  },
                  {
                    number: 2,
                    relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-02.md",
                    sha256: "e".repeat(64),
                    title: "分镜-02",
                    name: "抬头",
                    fields: {
                      shotSize: "近景",
                      camera: "微仰",
                      action: "听见叫卖抬头望向窗外。",
                      movementType: "推",
                      movement: "缓慢推近",
                      sound: "叫卖声",
                      durationSeconds: seg2Seconds,
                    },
                    durationSeconds: seg2Seconds,
                    videoPrompt: "镜头2",
                    keyframes: [],
                    candidateKeyframe: null,
                    candidates: [],
                    notes: [],
                  },
                ],
                script: null,
                referenceTokens: [],
                referenceCategories: [],
                settingReferences: settingRefs,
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

beforeEach(() => {
  resetUiState();
  resetScriptMemories();
  installZeroExternalProbe();
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  try {
    expectNoExternalCalls();
  } finally {
    restoreZeroExternalProbe();
    cleanup();
    resetUiState();
    resetScriptMemories();
  }
});

describe("UI-3A：StepPage 拆壳 + Step 1/Step 3 重建与质量门禁", () => {
  it("StepPage 拆壳：5 个工作台常规视图彻底去掉旧工具栏、修订提案切换和结构折叠横幅，?document= 自动迁移到专属工作台且不触发旧文档拉取", async () => {
    setOpenSummary(SUMMARY_FIXTURE);
    const review = buildStoryboardReviewFixture({ projectRoot: SUMMARY_FIXTURE.projectRoot });
    const api = routingApiRequest([
      { method: "GET", path: /^\/api\/proposals\?status=/, respond: () => okBody({ proposals: [] }) },
      { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [] }) },
      { method: "GET", path: /^\/api\/project\/references/, respond: () => okBody({ items: [], counts: { all: 0, external: 0, freeform_gen: 0, unreferenced: 0, missing: 0 }, orphans: [] }) },
      { method: "GET", path: "/api/project/storyboard", respond: () => okBody(review) },
      { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody({ projectRoot: SUMMARY_FIXTURE.projectRoot, projectName: "夹具项目", aspectRatio: "16:9", projectDefaultAvoidTerms: [], defaultImageModelKey: "lib-image-2.6-s", defaultImagePlatform: "gpt-image-2", libraryItems: [], shots: [] }) },
      { method: "GET", path: "/api/project/prompts/step5", respond: () => okBody({ projectRoot: SUMMARY_FIXTURE.projectRoot, projectName: "夹具项目", aspectRatio: "16:9", projectDefaultStyleLimit: "", defaultVideoModelKey: "star-video2.5", libraryItems: [], shots: [] }) },
      { method: "GET", path: /^\/api\/project\/documents/, respond: () => okBody({ documents: [{ id: "分镜/第一镜.md", title: "第一镜", relPath: "分镜/第一镜.md", content: "# 第一镜", shotId: "shot-001" }] }) },
    ]);
    let resolvePendingCreate: (() => void) | null = null;
    const wrappedApi = vi.fn(async (method: string, endpoint: string, body?: unknown) => {
      if (method === "POST" && endpoint === "/api/project/planning/create") {
        await new Promise<void>((resolve) => { resolvePendingCreate = resolve; });
      }
      return api(method as never, endpoint, body);
    });
    installDesktopStub({ apiRequest: wrappedApi });

    for (const step of ["planning", "settings", "storyboard", "images", "videos"] as const) {
      const { container, unmount } = render(<StepPage step={step} />);
      await waitFor(() => expect(container.querySelector(".workspace-toolbar")).toBeNull());
      expect(screen.queryByRole("tab", { name: /修订提案/ })).not.toBeInTheDocument();
      expect(screen.queryByTestId("settings-structure-panel")).not.toBeInTheDocument();
      expect(screen.queryByTestId("storyboard-structure-panel")).not.toBeInTheDocument();
      expect(container.querySelector('[data-testid="proposal-panel"]')).toBeNull();
      unmount();
    }

    // 显式 ?document= 深链接自动收敛回专属工作台且不挂载旧 WorkspaceDocuments / 触发 projectDocuments 拉取
    wrappedApi.mockClear();
    const deep = render(
      <StepPage
        step="images"
        params={{ document: "04_关键帧生成/00_图片发片提示词总单.md#shot-001-keyframe-01" }}
        documents={[{ id: "04_关键帧生成/00_图片发片提示词总单.md#shot-001-keyframe-01", title: "第一镜", relPath: "04_关键帧生成/00_图片发片提示词总单.md", content: "# 第一镜正文", shotId: "shot-001" }]}
      />,
    );
    expect(deep.container.querySelector(".workspace-toolbar")).toBeNull();
    expect(await screen.findByTestId("images-workspace")).toBeInTheDocument();
    expect(screen.queryByTestId("document-reader")).toBeNull();
    expect(screen.queryByRole("button", { name: "生成素材" })).toBeNull();
    expect(wrappedApi.mock.calls.some(([, ep]) => ep.startsWith("/api/project/documents"))).toBe(false);
  });

  it("Step 1 工作台：故事内核卡片直写（含状态变化曲线与热退恢复）、逐场原地保存保留场头前缀、3-way SHA256 冲突三选一、未保存拦截新建/互斥切换、研究开关、AI 查影响与弹窗 Esc 优先级", async () => {
    const scriptText = [
      "# 云上早市",
      "",
      "## 类型",
      "",
      "奇幻短片",
      "",
      "## 一句话故事",
      "",
      "修伞匠推开雨幕。",
      "",
      "## 第 1 场 修伞铺",
      "",
      "内景 清晨",
      "",
      "沈安点燃桌上铜灯。",
      "",
    ].join("\n");
    const kernelText = [
      "# 故事内核",
      "",
      "## 一、项目基础",
      "",
      "- 项目名称：云上早市",
      "- 项目类型：奇幻短片",
      "",
      "## 二、叙事基线",
      "",
      "- 核心主题：勇气",
      "- 核心冲突：修伞匠害怕离开小镇。",
      "- 状态变化曲线：胆怯 → 迈步",
      "",
    ].join("\n");
    const docs = [
      { id: "01_概念策划/剧本.md", title: "云上早市", relPath: "01_概念策划/剧本.md", content: scriptText },
      { id: "01_概念策划/故事内核.md", title: "故事内核", relPath: "01_概念策划/故事内核.md", content: kernelText },
    ];

    let triggerConflictNext = false;
    const savedBodies: unknown[] = [];
    const resolveBodies: unknown[] = [];
    const createBodies: unknown[] = [];
    const toggleBodies: unknown[] = [];
    const impactBodies: unknown[] = [];

    const api = routingApiRequest([
      { method: "GET", path: "/api/drafts", respond: () => okBody({ schemaVersion: 1, revision: 0, updatedAt: "", drafts: [] }) },
      { method: "GET", path: /^\/api\/project\/references/, respond: () => okBody({ items: [], counts: { all: 0, external: 0, freeform_gen: 0, unreferenced: 0, missing: 0 }, orphans: [] }) },
      { method: "GET", path: /^\/api\/project\/documents\?step=planning/, respond: () => okBody({ documents: docs, warnings: [], researchEnabled: false }) },
      {
        method: "POST",
        path: "/api/project/planning/save",
        respond: (_m, _p, body) => {
          savedBodies.push(body);
          const req = body as { relPath: string; storyCore?: { coreConflict?: string; stateCurve?: string }; sceneEdit?: { nextHeading?: string; nextBody: string }; content?: string };
          if (triggerConflictNext) {
            triggerConflictNext = false;
            return okBody({
              status: "conflict",
              relPath: req.relPath,
              baseSha256: "a".repeat(64),
              diskSha256: "b".repeat(64),
              baseContent: scriptText,
              diskContent: scriptText.replace("点燃桌上铜灯", "磁盘已改写铜灯"),
              incomingContent: scriptText.replace("点燃桌上铜灯", "我的修改版本"),
            });
          }
          const nextContent = req.storyCore
            ? kernelText
                .replace("修伞匠害怕离开小镇。", req.storyCore.coreConflict ?? "修伞匠害怕离开小镇。")
                .replace("胆怯 → 迈步", req.storyCore.stateCurve ?? "胆怯 → 迈步")
            : req.sceneEdit
              ? scriptText
                  .replace("## 第 1 场 修伞铺", `## ${req.sceneEdit.nextHeading ?? "第 1 场 修伞铺"}`)
                  .replace("沈安点燃桌上铜灯。", req.sceneEdit.nextBody)
              : (req.content ?? scriptText);
          return okBody({
            status: "saved",
            relPath: req.relPath,
            sha256: sha256HexSync(nextContent),
            content: nextContent,
            snapshotRelPath: ".cranefilm/snapshots/planning/snap-1.json",
          });
        },
      },
      {
        method: "POST",
        path: "/api/project/planning/resolve-conflict",
        respond: (_m, _p, body) => {
          resolveBodies.push(body);
          const req = body as { relPath: string; content?: string };
          return okBody({
            status: "resolved",
            strategy: "merge",
            relPath: req.relPath,
            sha256: sha256HexSync(req.content ?? ""),
            content: req.content ?? "",
            snapshotRelPath: ".cranefilm/snapshots/planning/snap-2.json",
          });
        },
      },
      {
        method: "POST",
        path: "/api/project/planning/create",
        respond: (_m, _p, body) => {
          createBodies.push(body);
          const req = body as { kind: string; title: string };
          const nextContent = `${scriptText}\n## 第 2 场 ${req.title}\n\n新场内容。\n`;
          return okBody({
            kind: req.kind,
            relPath: "01_概念策划/剧本.md",
            title: req.title,
            sha256: sha256HexSync(nextContent),
            content: nextContent,
            sceneNumber: 2,
            snapshotRelPath: ".cranefilm/snapshots/planning/snap-3.json",
          });
        },
      },
      {
        method: "PUT",
        path: "/api/project/planning/research-toggle",
        respond: (_m, _p, body) => {
          toggleBodies.push(body);
          return okBody({ researchEnabled: (body as { enabled: boolean }).enabled });
        },
      },
      {
        method: "POST",
        path: "/api/project/planning/impact",
        respond: (_m, _p, body) => {
          impactBodies.push(body);
          return okBody({
            relPath: "01_概念策划/剧本.md",
            checkedAt: "2026-12-09T00:00:00.000Z",
            summary: "静态影响检查完成：波及 1 个场次，波及 1 个下游镜头。",
            affectedScenes: [{ sceneNumber: 1, title: "第 1 场 修伞铺", reason: "正在编辑当前场" }],
            affectedSettings: [{ name: "沈安", categoryLabel: "人物", reason: "提及角色设定" }],
            affectedShots: [{ sceneName: "云上早市", groupName: "铺内清晨", shotName: "开场点灯", summaryRelPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md", reason: "行号重合" }],
          });
        },
      },
    ]);
    let resolvePendingCreate: (() => void) | null = null;
    const wrappedApi = vi.fn(async (method: string, endpoint: string, body?: unknown) => {
      if (method === "POST" && endpoint === "/api/project/planning/create") {
        await new Promise<void>((resolve) => { resolvePendingCreate = resolve; });
      }
      return api(method as never, endpoint, body);
    });
    installDesktopStub({ apiRequest: wrappedApi });

    const user = userEvent.setup();
    const mainView = render(<ScriptWorkspace projectRoot="E:/夹具/A" documents={docs} researchEnabled={false} />);

    // 1. 验证右栏目录与工具栏统计（原型单行工具栏以「N 场 / M 人」取代旧字数摘要）
    expect(screen.getByTestId("planning-context-rail")).toBeInTheDocument();
    expect(screen.getByTestId("script-stats")).toHaveTextContent(/\d+ 场 · \d+ 人/);

    // 2. 故事内核结构化卡片（含状态变化曲线 + 热退暂存恢复）直接保存
    await user.click(screen.getByText("故事内核"));
    expect(screen.getByTestId("story-core-cards")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("story-core-coreConflict"), { target: { value: "害怕离开旧铺。" } });
    fireEvent.change(screen.getByTestId("story-core-stateCurve"), { target: { value: "犹豫 → 勇敢出门" } });
    expect(screen.getByTestId("script-dirty-dot")).toBeInTheDocument();
    // 卸载重挂后验证故事内核自动定位且结构化草稿从热退暂存自动恢复
    mainView.unmount();
    const recoveredView = render(<ScriptWorkspace projectRoot="E:/夹具/A" documents={docs} researchEnabled={false} />);
    expect(screen.getByTestId("script-dirty-dot")).toBeInTheDocument();
    expect(screen.getByTestId("story-core-coreConflict")).toHaveValue("害怕离开旧铺。");
    expect(screen.getByTestId("story-core-stateCurve")).toHaveValue("犹豫 → 勇敢出门");
    await user.click(screen.getByTestId("story-core-save"));
    expect(savedBodies).toHaveLength(1);
    expect(api.calls("POST", "/api/project/settings/propose")).toBe(0);

    // 3. 切回剧本并原地单场编辑：验证场号前缀锁定、互斥未保存拦截与 AI 查影响带入当前草稿
    await user.click(screen.getAllByTestId("script-file")[0]!);
    await user.click(screen.getByTestId("script-scene-inline-edit"));
    expect(screen.getByTestId("script-scene-inline-prefix")).toHaveTextContent("第 1 场");
    fireEvent.change(screen.getByTestId("script-scene-inline-heading"), { target: { value: "夜晚修伞铺" } });
    fireEvent.change(screen.getByTestId("script-scene-inline-textarea"), { target: { value: "内景 清晨\n\n我的修改版本。" } });

    // M5：脏态点新建 / 改抬头 / 切目录都先弹出离开拦截，选「留下编辑」不丢失未保存改动
    await user.click(screen.getByTestId("planning-create-open"));
    expect(await screen.findByTestId("script-leave-dialog")).toBeInTheDocument();
    await user.click(screen.getByTestId("script-leave-continue"));
    expect(screen.getByTestId("script-scene-inline-heading")).toHaveValue("夜晚修伞铺");

    await user.click(screen.getByTestId("script-header-edit-btn"));
    expect(await screen.findByTestId("script-leave-dialog")).toBeInTheDocument();
    await user.click(screen.getByTestId("script-leave-continue"));

    // Minor 3 & Minor 1：有未保存单场草稿时点 AI 查影响自动携带 sceneEdit；展开目录后按 Esc 仅关弹窗不关目录
    expect(screen.getByTestId("script-directory-toggle")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("script-directory")).toBeInTheDocument();
    await user.click(screen.getByTestId("script-more-toggle"));
    await user.click(screen.getByTestId("planning-impact-btn"));
    const impactModal = await screen.findByTestId("planning-impact-dialog");
    expect(impactBodies[0]).toMatchObject({
      relPath: "01_概念策划/剧本.md",
      sceneEdit: { nextHeading: "第 1 场 夜晚修伞铺", nextBody: "内景 清晨\n\n我的修改版本。" },
    });
    expect(within(impactModal).getByTestId("planning-impact-shot")).toHaveTextContent("开场点灯");
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("planning-impact-dialog")).not.toBeInTheDocument());
    expect(screen.getByTestId("script-directory-toggle")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("script-directory")).toBeInTheDocument();

    // 触发 3-way 冲突弹窗 -> 合并保存
    triggerConflictNext = true;
    await user.click(screen.getByTestId("script-scene-inline-save"));
    expect((savedBodies[1] as { sceneEdit?: { nextHeading?: string } }).sceneEdit?.nextHeading).toBe("第 1 场 夜晚修伞铺");
    const conflictModal = await screen.findByTestId("planning-conflict-dialog");
    expect(within(conflictModal).getByTestId("planning-conflict-disk")).toHaveTextContent("磁盘已改写铜灯");
    fireEvent.change(within(conflictModal).getByTestId("planning-conflict-merge-input"), { target: { value: `${scriptText}\n<!-- 合并后 -->` } });
    await user.click(within(conflictModal).getByTestId("planning-conflict-merge"));
    expect(resolveBodies).toHaveLength(1);

    // 4. 切换研究阶段开关与新建场次
    await user.click(screen.getByTestId("planning-research-toggle"));
    expect(toggleBodies[0]).toEqual({ enabled: true });

    await user.click(screen.getByTestId("planning-create-open"));
    const createModal = await screen.findByTestId("planning-create-dialog");
    fireEvent.change(within(createModal).getByTestId("planning-create-title"), { target: { value: "雨巷长街" } });
    // Minor 2：提交繁忙态下右上角关闭按钮同步禁用，且点击不提前关闭
    const closeBtn = within(createModal).getByRole("button", { name: "关闭新建弹窗" });
    expect(closeBtn).toBeEnabled();
    await user.click(within(createModal).getByTestId("planning-create-submit"));
    await waitFor(() => expect(closeBtn).toBeDisabled());
    expect(screen.getByTestId("planning-create-dialog")).toBeInTheDocument();
    await act(async () => { resolvePendingCreate?.(); });
    await waitFor(() => expect(screen.queryByTestId("planning-create-dialog")).not.toBeInTheDocument());
    expect(createBodies).toHaveLength(1);
    expect(screen.getByTestId("planning-save-notice")).toHaveTextContent("雨巷长街");
    recoveredView.unmount();

    // 5. 切换 projectRoot 时同步显示 loading 且丢弃旧项目晚到响应
    let resolveOldLoader!: (res: { documents: typeof docs }) => void;
    const loader = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { resolveOldLoader = resolve; }))
      .mockImplementationOnce(() => Promise.resolve({ documents: [{ id: "01_概念策划/剧本.md", title: "新项目剧本", relPath: "01_概念策划/剧本.md", content: "# 新项目剧本\n\n## 第 1 场 码头\n\n新项目正文。\n" }] }));
    const switchView = render(<ScriptWorkspace projectRoot="E:/夹具/旧项目" loadDocuments={loader} />);
    switchView.rerender(<ScriptWorkspace projectRoot="E:/夹具/新项目" loadDocuments={loader} />);
    expect(await screen.findByRole("heading", { name: "新项目剧本" })).toBeInTheDocument();
    await act(async () => {
      resolveOldLoader({ documents: [{ id: "01_概念策划/剧本.md", title: "已过期的旧项目内容", relPath: "01_概念策划/剧本.md", content: "# 已过期的旧项目内容" }] });
    });
    expect(screen.queryByText("已过期的旧项目内容")).not.toBeInTheDocument();
  });

  it("M5 回归：保存离开切编本场重算移位行号（含标题同步）、洁净全文编辑下新增场次自动退出旧编辑框", async () => {
    let liveScript = [
      "# 云上早市",
      "",
      "## 类型",
      "",
      "奇幻短片",
      "",
      "## 一句话故事",
      "",
      "清晨奇遇。",
      "",
      "## 第 1 场 修伞铺",
      "",
      "沈安点灯。",
      "",
      "## 第 2 场 青石阶",
      "",
      "两人沿石阶上行。",
      "",
    ].join("\n");

    const docs = [
      { id: "01_概念策划/剧本.md", title: "云上早市", relPath: "01_概念策划/剧本.md", content: liveScript },
    ];
    const saveCalls: Array<{ headingLine?: number; scriptHeader?: unknown; sceneEdit?: { headingLine: number; nextHeading?: string; nextBody: string } }> = [];

    const api = routingApiRequest([
      { method: "GET", path: "/api/drafts", respond: () => okBody({ schemaVersion: 1, revision: 0, updatedAt: "", drafts: [] }) },
      { method: "GET", path: /^\/api\/project\/references/, respond: () => okBody({ items: [], counts: { all: 0, external: 0, freeform_gen: 0, unreferenced: 0, missing: 0 }, orphans: [] }) },
      {
        method: "POST",
        path: "/api/project/planning/save",
        respond: (_m, _p, body) => {
          const req = body as {
            relPath: string;
            scriptHeader?: { title?: string; workType?: string; logline?: string };
            sceneEdit?: { headingLine: number; nextHeading?: string; nextBody: string };
          };
          saveCalls.push({ headingLine: req.sceneEdit?.headingLine, scriptHeader: req.scriptHeader, sceneEdit: req.sceneEdit });

          if (req.scriptHeader) {
            // 模拟抬头扩展出 2 行，使后续第 2 场从第 15 行下移到第 17 行
            liveScript = [
              `# ${req.scriptHeader.title ?? "云上早市"}`,
              "",
              "## 类型",
              "",
              req.scriptHeader.workType ?? "奇幻短片",
              "",
              "## 一句话故事",
              "",
              req.scriptHeader.logline ?? "清晨奇遇。",
              "",
              "<!-- 抬头扩展注释行 1 -->",
              "<!-- 抬头扩展注释行 2 -->",
              "## 第 1 场 修伞铺",
              "",
              "沈安点灯。",
              "",
              "## 第 2 场 青石阶",
              "",
              "两人沿石阶上行。",
              "",
            ].join("\n");
            return okBody({
              status: "saved",
              relPath: req.relPath,
              sha256: sha256HexSync(liveScript),
              content: liveScript,
              snapshotRelPath: ".cranefilm/snapshots/planning/hdr-shift.json",
            });
          }

          if (req.sceneEdit) {
            const lines = liveScript.split("\n");
            const targetHeading = lines[req.sceneEdit.headingLine - 1] ?? "";
            if (!targetHeading.startsWith("## 第 2 场")) {
              return {
                status: 400,
                body: {
                  ok: false,
                  error: { code: "planning-scene-not-found", message: `第 ${req.sceneEdit.headingLine} 行不是第 2 场` },
                },
              };
            }
            liveScript = liveScript
              .replace("## 第 2 场 青石阶", `## ${req.sceneEdit.nextHeading ?? "第 2 场 青石阶"}`)
              .replace("两人沿石阶上行。", req.sceneEdit.nextBody);
            return okBody({
              status: "saved",
              relPath: req.relPath,
              sha256: sha256HexSync(liveScript),
              content: liveScript,
              snapshotRelPath: ".cranefilm/snapshots/planning/scene2-shift.json",
            });
          }

          return okBody({
            status: "saved",
            relPath: req.relPath,
            sha256: sha256HexSync(liveScript),
            content: liveScript,
            snapshotRelPath: ".cranefilm/snapshots/planning/fallback.json",
          });
        },
      },
      {
        method: "POST",
        path: "/api/project/planning/create",
        respond: (_m, _p, body) => {
          const req = body as { kind: string; title: string };
          liveScript = `${liveScript}\n## 第 3 场 ${req.title}\n\n新场渡船。\n`;
          return okBody({
            kind: req.kind,
            relPath: "01_概念策划/剧本.md",
            title: req.title,
            sha256: sha256HexSync(liveScript),
            content: liveScript,
            sceneNumber: 3,
            snapshotRelPath: ".cranefilm/snapshots/planning/add-scene3.json",
          });
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });

    const user = userEvent.setup();
    render(<ScriptWorkspace projectRoot="E:/夹具/M5回归" documents={docs} researchEnabled={false} />);

    // 1. 抬头改名并制造未保存改动 -> 点第 2 场「编本场」-> 选「保存离开」
    await user.click(screen.getByTestId("script-header-edit-btn"));
    const headerEditor = screen.getByTestId("script-header-editor");
    fireEvent.change(within(headerEditor).getByLabelText("剧本名称"), { target: { value: "云上早市·终版" } });
    fireEvent.change(within(headerEditor).getByLabelText("一句话故事"), { target: { value: "新一行梗概。" } });

    const inlineEditButtons = screen.getAllByTestId("script-scene-inline-edit");
    expect(inlineEditButtons).toHaveLength(2);
    await user.click(inlineEditButtons[1]!);

    expect(await screen.findByTestId("script-leave-dialog")).toBeInTheDocument();
    await user.click(screen.getByTestId("script-leave-save"));

    // 保存后正文抬头同步为新 H1（Minor 4），且第 2 场局部编辑自动开启
    await waitFor(() => expect(screen.getByTestId("script-scene-inline-heading")).toHaveValue("青石阶"));
    expect(within(screen.getByTestId("script-review")).getByText("云上早市·终版")).toBeInTheDocument();

    fireEvent.change(screen.getByTestId("script-scene-inline-textarea"), { target: { value: "石阶尽头灯火通明。" } });
    await user.click(screen.getByTestId("script-scene-inline-save"));

    await waitFor(() => expect(saveCalls).toHaveLength(2));
    // 保存抬头后第 2 场已由第 15 行移位到第 17 行，提交本场必须命中新行号 17 且成功不报 planning-scene-not-found
    expect(saveCalls[1]?.headingLine).toBe(17);
    await waitFor(() => expect(screen.queryByTestId("script-scene-inline-heading")).not.toBeInTheDocument());
    expect(screen.getByTestId("script-reader")).toHaveTextContent("石阶尽头灯火通明。");

    // 2. 在未改动任何文字的「编辑（全文）」状态下新建场次 -> 必须立即退出旧编辑框、不亮未保存、直接渲染新场次
    await user.click(screen.getByTestId("script-edit-toggle"));
    expect(screen.getByTestId("script-editor-pane")).toBeInTheDocument();
    expect(screen.queryByTestId("script-dirty-dot")).not.toBeInTheDocument();

    await user.click(screen.getByTestId("planning-create-open"));
    const modal = await screen.findByTestId("planning-create-dialog");
    fireEvent.change(within(modal).getByTestId("planning-create-title"), { target: { value: "浮云渡口" } });
    await user.click(within(modal).getByTestId("planning-create-submit"));

    await waitFor(() => expect(screen.queryByTestId("planning-create-dialog")).not.toBeInTheDocument());
    expect(screen.queryByTestId("script-editor-pane")).not.toBeInTheDocument();
    expect(screen.queryByTestId("script-dirty-dot")).not.toBeInTheDocument();
    expect(screen.getByTestId("script-reader")).toHaveTextContent("浮云渡口");
  });

  it("Step 3 工作台：6 类景别、整镜总时长黄灯修复、动态滑条上限、直绑/解绑设定与项目切换安全", async () => {
    const initialReview = buildStoryboardReviewFixture({ seg1Seconds: 7, seg2Seconds: 9, maxSeconds: 15, boundScene: false });
    const boundReview = buildStoryboardReviewFixture({ seg1Seconds: 7, seg2Seconds: 9, maxSeconds: 15, boundScene: true });
    let currentReview = initialReview;
    const refBodies: unknown[] = [];
    const storyboardSaveBodies: unknown[] = [];

    const api = routingApiRequest([
      { method: "GET", path: "/api/project/storyboard", respond: () => okBody(currentReview) },
      { method: "GET", path: /^\/api\/project\/documents\?step=storyboard/, respond: () => okBody({ documents: [] }) },
      { method: "GET", path: "/api/drafts", respond: () => okBody({ schemaVersion: 1, revision: 0, updatedAt: "", drafts: [] }) },
      {
        method: "POST",
        path: "/api/project/storyboard/save",
        respond: (_m, _p, body) => {
          storyboardSaveBodies.push(body);
          const updated = buildStoryboardReviewFixture({ seg1Seconds: 6, seg2Seconds: 9, maxSeconds: 15, boundScene: false });
          currentReview = updated;
          return okBody({
            receipt: { id: "rec-ui3a", status: "success", files: [], notes: [] },
            shot: updated.scenes[0]!.groups[0]!.shots[0]!,
            baseline: { summarySha256: "a".repeat(64), segments: [{ relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md", sha256: "d".repeat(64) }, { relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-02.md", sha256: "e".repeat(64) }] },
            notes: [],
          });
        },
      },
      {
        method: "POST",
        path: "/api/project/storyboard/setting-ref",
        respond: (_m, _p, body) => {
          refBodies.push(body);
          const req = body as { action: "bind" | "unbind"; entityId: string };
          currentReview = req.action === "bind" ? boundReview : initialReview;
          return okBody({
            action: req.action,
            entityId: req.entityId,
            entityName: "修伞铺",
            snapshotRelPath: ".cranefilm/snapshots/storyboard-refs/sr-1.json",
            updatedFiles: [{ relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头-001.md", changeCount: 1 }],
            view: currentReview,
            shot: currentReview.scenes[0]!.groups[0]!.shots[0]!,
          });
        },
      },
    ]);
    let resolvePendingCreate: (() => void) | null = null;
    const wrappedApi = vi.fn(async (method: string, endpoint: string, body?: unknown) => {
      if (method === "POST" && endpoint === "/api/project/planning/create") {
        await new Promise<void>((resolve) => { resolvePendingCreate = resolve; });
      }
      return api(method as never, endpoint, body);
    });
    installDesktopStub({ apiRequest: wrappedApi });

    const user = userEvent.setup();
    render(<StoryboardWorkspace projectRoot="E:/夹具/UI3A项目" />);

    expect(await screen.findByTestId("storyboard-compact-structure-bar")).toBeInTheDocument();

    // 2. 完整 6 类景别选项
    const sizeSelect = screen.getByLabelText("景别");
    const sizeOptions = within(sizeSelect).getAllByRole("option").map((o) => o.textContent);
    for (const label of ["远景", "全景", "中景", "中近景", "近景", "特写"]) {
      expect(sizeOptions).toContain(label);
    }

    // 3. 修复后的整镜总时长黄灯判断：seg1=7s + seg2=9s = 16s > 15s（即使两段各自均 <=15s 也应触发黄灯！）
    expect(screen.getByTestId("shot-duration-model-badge")).toHaveTextContent("超 15s");
    expect(screen.getByTestId("storyboard-model-duration-warning")).toHaveTextContent("星光视频 2.0");
    expect(screen.getByTestId("storyboard-model-duration-warning")).toHaveTextContent("合计 16 秒");

    // 4. 动态滑条上限基于创作硬上限 creativeDurationLimit = 30 - otherSegmentsSum(9) = 21（软模型上限只做黄灯提醒）
    const slider = screen.getByLabelText("分镜时长");
    expect(slider).toHaveAttribute("max", "21");

    // 调回 seg1 = 6s（合计 15s <= 15s）后黄灯消失，且允许保持正常保存（脏态）
    fireEvent.change(screen.getByTestId("segment-duration-input"), { target: { value: "6" } });
    await waitFor(() => expect(screen.queryByTestId("storyboard-model-duration-warning")).not.toBeInTheDocument());
    expect(screen.queryByTestId("shot-duration-model-badge")).not.toBeInTheDocument();
    expect(screen.getByTestId("storyboard-save")).toBeEnabled();

    // 5. M4 未保存保护：有未保存改动时先拦截绑定设定，拒绝静默覆盖；选择「保存并切换」先保存再绑定
    await user.click(screen.getByTestId("storyboard-bind-setting-toggle"));
    await user.click(await screen.findByTestId(`setting-picker-toggle-${SCN_ID}`));
    expect(refBodies).toHaveLength(0);
    expect(await screen.findByTestId("storyboard-leave-dialog")).toBeInTheDocument();
    await user.click(screen.getByTestId("storyboard-leave-continue"));
    expect(screen.getByTestId("segment-duration")).toHaveTextContent("6 秒");

    await user.click(screen.getByTestId(`setting-picker-toggle-${SCN_ID}`));
    expect(await screen.findByTestId("storyboard-leave-dialog")).toBeInTheDocument();
    await user.click(screen.getByTestId("storyboard-leave-save"));
    await waitFor(() => expect(storyboardSaveBodies).toHaveLength(1));
    await waitFor(() => expect(refBodies).toHaveLength(1));
    expect(refBodies[0]).toEqual({ shotId: "shot-001", action: "bind", entityId: SCN_ID });
    expect(await screen.findByLabelText("解绑设定 修伞铺")).toBeInTheDocument();

    // 干净态可直接解绑
    await user.click(screen.getByLabelText("解绑设定 修伞铺"));
    await waitFor(() => expect(refBodies).toHaveLength(2));
    expect(refBodies[1]).toEqual({ shotId: "shot-001", action: "unbind", entityId: SCN_ID });
    await waitFor(() => expect(screen.queryByLabelText("解绑设定 修伞铺")).not.toBeInTheDocument());

    // 6. 主画面 UI 元素（排除原始 Markdown textarea 编辑框与折叠 details）零技术 ID 泄露
    const clonedBody = document.body.cloneNode(true) as HTMLElement;
    for (const el of clonedBody.querySelectorAll("textarea, details")) el.remove();
    const visibleUiText = clonedBody.textContent ?? "";
    expect(visibleUiText).not.toContain(CHR_ID);
    expect(visibleUiText).not.toContain(SCN_ID);
    expect(visibleUiText).not.toContain("shot-001");

    // 7. 切换 projectRoot 时立即切为 loading 且丢弃旧项目晚到响应
    let resolveOldProject!: (res: { status: number; body: unknown }) => void;
    const switchApi = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { resolveOldProject = resolve; }))
      .mockImplementationOnce(() => Promise.resolve({ status: 200, body: { ok: true, data: { documents: [] } } }))
      .mockImplementationOnce(() => Promise.resolve({ status: 200, body: { ok: true, data: buildStoryboardReviewFixture({ projectRoot: "E:/夹具/项目B" }) } }))
      .mockImplementation(() => Promise.resolve({ status: 200, body: { ok: true, data: { documents: [] } } }));
    installDesktopStub({ apiRequest: switchApi });
    const sbSwitch = render(<StoryboardWorkspace projectRoot="E:/夹具/项目Old" />);
    sbSwitch.rerender(<StoryboardWorkspace projectRoot="E:/夹具/项目B" />);
    expect(screen.getByText("加载中…")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByDisplayValue("开场点灯")).toBeInTheDocument());
    await act(async () => {
      resolveOldProject({ status: 200, body: { ok: true, data: { ...initialReview, scenes: [{ ...initialReview.scenes[0]!, groups: [{ ...initialReview.scenes[0]!.groups[0]!, shots: [{ ...initialReview.scenes[0]!.groups[0]!.shots[0]!, name: "旧项目幽灵镜头" }] }] }] } } });
    });
    expect(screen.queryByDisplayValue("旧项目幽灵镜头")).not.toBeInTheDocument();
  });

  it("静态源码审计：零 .exec(、零 >=2px border-left、零图标+符号重复、零不存在 CSS 令牌、零禁止文案", () => {
    const desktopSrc = path.resolve(__dirname, "../../src");
    const wave3aFiles = [
      "service/main.ts",
      "service/routes/project-routes.ts",
      "service/project/planning-service.ts",
      "service/project/storyboard-write.ts",
      "service/project/storyboard-review.ts",
      "ui/lib/steps13-client.ts",
      "ui/design/v5/views-steps13.css",
      "ui/pages/steps/step-page.tsx",
      "ui/pages/steps/structure-edit-section.tsx",
      "ui/pages/steps/script-workspace.tsx",
      "ui/pages/steps/storyboard-workspace.tsx",
    ];

    for (const rel of wave3aFiles) {
      const content = readFileSync(path.join(desktopSrc, rel), "utf8");
      expect(content, `${rel} 禁止出现 .exec(`).not.toContain(".exec(");
      expect(content, `${rel} 禁止 >=2px border-left`).not.toMatch(/border-(?:left|inline-start)(?:-width)?:\s*[2-9]\d*px/iu);
      expect(content, `${rel} 禁止 Tailwind border-l-[2..8]`).not.toMatch(/\bborder-l-[2-9]\b/u);
      expect(content, `${rel} 禁止图标旁重复 + 号`).not.toMatch(/<Plus[^>]*>\s*\+/u);
      expect(content, `${rel} 禁止废弃文案「配音」「生产清单」`).not.toMatch(/配音|生产清单/u);
      expect(content, `${rel} 禁止硬编码 platform: "mock"`).not.toMatch(/platform\s*:\s*["']mock["']/u);
      expect(content, `${rel} 禁止使用 tokens.css 未定义的字号/颜色类`).not.toMatch(/\b(?:text-(?:label-sm|heading-sm|title-sm)|hover:text-ink)\b/u);
    }

    const tokensCss = readFileSync(path.join(desktopSrc, "ui/design/tokens.css"), "utf8");
    const definedVars = new Set([...tokensCss.matchAll(/(--[A-Za-z0-9_-]+)\s*:/gu)].map((m) => m[1]!));
    const waveCss = readFileSync(path.join(desktopSrc, "ui/design/v5/views-steps13.css"), "utf8");
    const usedVars = [...waveCss.matchAll(/var\((--[A-Za-z0-9_-]+)\)/gu)].map((m) => m[1]!);
    for (const v of usedVars) {
      expect(definedVars.has(v), `views-steps13.css 使用了 tokens.css 未定义变量 ${v}`).toBe(true);
    }
    expect(waveCss).not.toContain('[data-right-open="false"]');
    expect(waveCss).toContain("container-name: steps13-workspace");
    expect(waveCss).toMatch(/\.ws-left-rail[\s\S]*?inline-size:\s*232px/u);
    expect(waveCss).toMatch(/\.ws-right-rail[\s\S]*?inline-size:\s*272px/u);
  });
});
