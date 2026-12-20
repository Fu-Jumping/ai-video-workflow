// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { OverviewDashboardData } from "../../src/ui/lib/overview-generation-client.js";
import type { Step4WorkspaceView, Step5WorkspaceView } from "../../src/ui/lib/prompt-client.js";
import type { Step2SettingsWorkspaceView } from "../../src/ui/lib/step2-settings-client.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { OverviewPage } from "../../src/ui/pages/overview-page.js";
import { ImagesWorkspace } from "../../src/ui/pages/steps/images-workspace.js";
import { ScriptWorkspace } from "../../src/ui/pages/steps/script-workspace.js";
import { resetScriptMemories } from "../../src/ui/pages/steps/script-memory.js";
import { SettingsWorkspace } from "../../src/ui/pages/steps/settings-workspace.js";
import { StoryboardWorkspace } from "../../src/ui/pages/steps/storyboard-workspace.js";
import { VideosWorkspace } from "../../src/ui/pages/steps/videos-workspace.js";
import { installDesktopStub, okBody, resetUiState, routingApiRequest, SUMMARY_FIXTURE } from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

const PROJECT_ROOT = "E:/夹具/V6M3A项目";

function installClipboardSpy(): ReturnType<typeof vi.fn> {
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  return writeText;
}

describe("V6-M3A UI 诊断、对齐与一键复制", () => {
  beforeEach(() => {
    resetUiState();
    resetScriptMemories();
    window.location.hash = "#/overview";
    installZeroExternalProbe();
  });

  afterEach(() => {
    cleanup();
    expectNoExternalCalls();
    restoreZeroExternalProbe();
  });

  it("OverviewPage 展示规则体检与过期提醒面板、07a 镜头编号并支持点击跳转", async () => {
    const dashboard: OverviewDashboardData = {
      projectName: "云上早市",
      logline: "修伞匠在云雾早市寻回铜铃。",
      sceneCount: 1,
      shotCount: 2,
      totalDurationSec: 25,
      keyframes: { ready: 1, total: 1 },
      videos: { ready: 0, total: 2 },
      steps: [
        { index: 1, key: "planning", title: "策划与剧本", status: "done", statusText: "已完成", route: "planning" },
        { index: 2, key: "settings", title: "世界设定", status: "done", statusText: "2/2 定妆", route: "settings" },
        { index: 3, key: "storyboard", title: "分镜与镜头", status: "done", statusText: "1场 2镜", route: "storyboard" },
        { index: 4, key: "images", title: "关键帧生成", status: "done", statusText: "1/1", route: "images" },
        { index: 5, key: "videos", title: "视频生成", status: "active", statusText: "0/2", route: "videos" },
        { index: 6, key: "production", title: "成片制作与导出", status: "idle", statusText: "未开始", route: "production" },
        { index: 7, key: "publish", title: "发布物料", status: "idle", statusText: "未开始", route: "publish" },
      ],
      nextAction: { route: "videos", label: "生成镜头视频" },
      todos: [],
      scenes: [
        {
          sceneId: "scene-001",
          number: 1,
          title: "早市巷口",
          readyUnits: 1,
          totalUnits: 4,
          readyPct: 25,
          shots: [
            { shotId: "shot-007", number: 7, shotNumberLabel: "07", name: "推门入巷", durationSec: 5, kf: "ok", vid: "todo", todoCount: 1 },
            { shotId: "shot-007a", number: 7, shotNumberLabel: "07a", name: "插入脚部特写", durationSec: 20, kf: "ok", vid: "todo", todoCount: 1 },
          ],
        },
      ],
      workflowProfile: "agile",
      keyframeMode: "on_demand",
      maxShotSeconds: 30,
      promptLintSummary: {
        errorCount: 1,
        warningCount: 1,
        items: [
          {
            severity: "error",
            code: "prompt-meta-language",
            message: "正文出现元语言“作为提示词”，建议改为直接画面描述。",
            relPath: "04_关键帧生成/00_图片发片提示词总单.md#shot-007-keyframe-01",
            shotId: "shot-007",
            targetLabel: "第 4 步关键帧 · 推门入巷",
            route: "images",
            params: { shot: "shot-007" },
          },
          {
            severity: "warning",
            code: "prompt-compass-word",
            message: "出现方位词“左边”，建议改为朝向与构图关系。",
            relPath: "05_视频生成/00_视频发片提示词总单.md#shot-007a",
            shotId: "shot-007a",
            targetLabel: "第 5 步视频生成 · 插入脚部特写",
            route: "videos",
            params: { shot: "shot-007a" },
          },
        ],
      },
      freshnessSummary: {
        staleCount: 1,
        items: [
          {
            relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-007a/分镜-01.md",
            upstreamRelPath: "01_概念策划/剧本.md",
            reason: "第 3 步分镜 · 插入脚部特写落后于第 1 步剧本（修改时间晚于下游 30 秒）",
            shotId: "shot-007a",
            targetLabel: "第 3 步分镜 · 插入脚部特写",
            route: "storyboard",
            params: { shot: "shot-007a" },
          },
          {
            relPath: "06_执行计划/01_剪映后期.md",
            upstreamRelPath: "03_分镜与镜头/场-001/镜头组-001/镜头-007a/分镜-01.md",
            reason: "第 6 步成片制作与导出落后于上游分镜",
            targetLabel: "第 6 步成片制作与导出",
            route: "production",
          },
          {
            relPath: "_views/obsidian/manifest.json",
            upstreamRelPath: "01_概念策划/剧本.md",
            reason: "项目阅读视图内容落后于最新上游文稿，建议重新整理阅读视图。",
            targetLabel: "项目阅读视图",
            route: "overview",
          },
        ],
      },
    };
    dashboard.freshnessSummary!.staleCount = dashboard.freshnessSummary!.items.length;

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/project/overview-dashboard", respond: () => okBody(dashboard) },
      ]),
    });
    setOpenSummary({ ...SUMMARY_FIXTURE, projectRoot: PROJECT_ROOT, projectName: "云上早市" });

    render(<OverviewPage />);

    await waitFor(() => {
      expect(screen.getByTestId("overview-diagnostics-panel")).toBeInTheDocument();
    });
    expect(screen.getByTestId("overview-diagnostics-counts")).toHaveTextContent("错误 1 · 提醒 1 · 过期 3");
    expect(screen.getByTestId("overview-workflow-summary")).toHaveTextContent("敏捷模式 · 按需关键帧 · 单镜上限 30s");
    expect(screen.getByTestId("overview-shot-shot-007a")).toHaveTextContent("07a");

    // overview 路由的过期项不显示无意义的「去对应镜头」空跳按钮；production 路由显示「去第 6 步」
    const jumpButtons = screen.getAllByTestId("overview-diagnostic-jump");
    expect(jumpButtons).toHaveLength(4);
    expect(jumpButtons[3]).toHaveTextContent("去第 6 步");
    fireEvent.click(jumpButtons[0]!);
    expect(window.location.hash).toBe("#/images?shot=shot-007");
    fireEvent.click(jumpButtons[1]!);
    expect(window.location.hash).toBe("#/videos?shot=shot-007a");
    fireEvent.click(jumpButtons[2]!);
    expect(window.location.hash).toBe("#/storyboard?shot=shot-007a");
    fireEvent.click(jumpButtons[3]!);
    expect(window.location.hash).toBe("#/production");
  });

  it("Step 1 展示 00_决策记录.md（P0 进度）与自由抽卡沙盒", async () => {
    installDesktopStub({
      apiRequest: routingApiRequest([
        {
          method: "GET",
          path: /^\/api\/project\/documents(?:\?.*)?$/u,
          respond: () =>
            okBody({
              researchEnabled: false,
              documents: [
                { id: "doc-script", title: "剧本", relPath: "01_概念策划/剧本.md", content: "# 云上早市\n\n## 第 1 场 早市\n\n外景 清晨\n\n主角登场。\n" },
                { id: "doc-kernel", title: "故事内核", relPath: "01_概念策划/故事内核.md", content: "# 故事内核\n\n## 一、项目基础\n\n- 项目名称：云上早市\n" },
                {
                  id: "doc-decision",
                  title: "00_决策记录",
                  relPath: "01_概念策划/00_决策记录.md",
                  content: "# 决策记录\n\n- [x] P0-01 确认时代背景\n- [ ] P0-02 确认结局走向\n",
                },
                {
                  id: "doc-sandbox",
                  title: "01_自由抽卡沙盒",
                  relPath: "01_概念策划/01_自由抽卡沙盒.md",
                  content: "# 自由抽卡对比沙盒\n\n| 轮次 | 结论 |\n| --- | --- |\n| Round 1 | 选定胶片冷光 |\n",
                },
              ],
              warnings: [],
            }),
        },
        { method: "GET", path: "/api/project/storyboard", respond: () => okBody({ scenes: [] }) },
        { method: "GET", path: "/api/project/references", respond: () => okBody({ items: [] }) },
      ]),
    });
    setOpenSummary({ ...SUMMARY_FIXTURE, projectRoot: PROJECT_ROOT });

    render(<ScriptWorkspace projectRoot={PROJECT_ROOT} />);

    await waitFor(() => {
      expect(screen.getByTestId("script-decision-log-row")).toBeInTheDocument();
    });
    expect(screen.getByTestId("script-decision-log-row")).toHaveTextContent("P0 1/2");
    expect(screen.getByTestId("script-sandbox-row")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("script-decision-log-row"));
    await waitFor(() => {
      expect(screen.getByTestId("script-decision-log-summary")).toHaveTextContent("P0 1/2");
    });

    fireEvent.click(screen.getByTestId("script-sandbox-row"));
    await waitFor(() => {
      expect(screen.getByTestId("script-reader")).toHaveTextContent("选定胶片冷光");
    });
  });

  it("Step 2 按 D64 导航单对象道具文档 02_世界设定/道具/<对象名>/00_<对象名>.md 并阅读 00_设定总表.md（旧道具清单已退役）", async () => {
    const propId = "prop-111111111111111111111111";
    const step2View: Step2SettingsWorkspaceView = {
      projectRoot: PROJECT_ROOT,
      overviewRelPath: "02_世界设定/00_设定总表.md",
      groups: [
        { category: "character", label: "人物", relPath: "02_世界设定/角色", entities: [] },
        { category: "scene", label: "场景", relPath: "02_世界设定/场景", entities: [] },
        {
          category: "prop",
          label: "道具",
          relPath: "02_世界设定/道具",
          entities: [
            {
              entityId: propId,
              category: "prop",
              name: "黄铜修伞钳",
              relPath: "02_世界设定/道具/黄铜修伞钳/00_黄铜修伞钳.md",
              startLine: 4,
              endLine: 10,
              fileSha256: "a".repeat(64),
              sectionSha256: "b".repeat(64),
              overview: "老式磨砂黄铜修伞钳",
              basePrompt: "黄铜修伞钳道具图，避免现代塑料手柄",
              referenceToken: "@黄铜修伞钳道具图",
              fields: [
                { label: "所属", value: "沈安", line: 6 },
                { label: "避免", value: "现代塑料手柄", line: 8 },
              ],
              media: {
                identityKey: `prop:${propId}/prop`,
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
      documents: [
        {
          relPath: "02_世界设定/00_设定总表.md",
          title: "世界设定总表",
          defaultCategory: "prop",
          content: "# 世界设定总表\n\n| 类别 | 名称 | 主文档 |\n| --- | --- | --- |\n| 道具 | 黄铜修伞钳 | `02_世界设定/道具/黄铜修伞钳/00_黄铜修伞钳.md` |\n",
          sha256: "a".repeat(64),
        },
        {
          relPath: "02_世界设定/道具/黄铜修伞钳/00_黄铜修伞钳.md",
          title: "黄铜修伞钳",
          defaultCategory: "prop",
          content: "# 黄铜修伞钳\n\n- 所属：沈安\n- 避免：现代塑料手柄\n",
          sha256: "b".repeat(64),
        },
      ],
      entityCount: 1,
      variantCount: 0,
      warnings: [],
    };

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/project/settings-entities", respond: () => okBody(step2View) },
        { method: "GET", path: "/api/project/references", respond: () => okBody({ items: [] }) },
      ]),
    });
    setOpenSummary({ ...SUMMARY_FIXTURE, projectRoot: PROJECT_ROOT });

    render(<SettingsWorkspace projectRoot={PROJECT_ROOT} />);

    const propNav = await screen.findByTestId(`settings-entry-${propId}`);
    expect(screen.queryByTestId("settings-prop-inventory-nav")).not.toBeInTheDocument();
    expect(screen.queryByTestId("settings-prop-inventory-table")).not.toBeInTheDocument();
    fireEvent.click(propNav);
    expect(await screen.findByDisplayValue("黄铜修伞钳")).toBeInTheDocument();
    expect(screen.getByDisplayValue("老式磨砂黄铜修伞钳")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("settings-mode-review"));
    const docView = await screen.findByTestId("settings-document-view");
    expect(docView).toHaveTextContent("世界设定总表");
    expect(docView).toHaveTextContent("道具 · 黄铜修伞钳");
    expect(docView).toHaveTextContent("现代塑料手柄");
  });

  it("Step 3 展示工作流模式、Seedance 2.5 上限 30s 与插入镜头 07a", async () => {
    installDesktopStub({
      apiRequest: routingApiRequest([
        {
          method: "GET",
          path: "/api/project/storyboard",
          respond: () =>
            okBody({
              projectRoot: PROJECT_ROOT,
              projectName: "云上早市",
              mode: "content-tree",
              shotCount: 1,
              segmentCount: 1,
              overallPending: 0,
              warnings: [],
              generatedAt: "2026-12-16T00:00:00.000Z",
              workflowProfile: "agile",
              keyframeMode: "on_demand",
              maxShotSeconds: 30,
              videoModelLimit: {
                model: "star-video2.5",
                resolvedModel: "star-video2.5",
                modelName: "Seedance 2.5",
                displayName: "Seedance 2.5",
                maxShotSeconds: 30,
                capability: { kind: "range", min: 4, max: 30 },
                maxSeconds: 30,
              },
              declaredSettings: [],
              scenes: [
                {
                  sceneId: "scene-001",
                  name: "早市巷口",
                  overviewRelPath: "03_分镜与镜头/场-001/00_场总览.md",
                  groupCount: 1,
                  pendingCount: 0,
                  groups: [
                    {
                      groupId: "group-001",
                      sceneId: "scene-001",
                      name: "对峙",
                      overviewRelPath: "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md",
                      shotCount: 1,
                      pendingCount: 0,
                      shots: [
                        {
                          shotId: "shot-007a",
                          shotNumberLabel: "07a",
                          sceneId: "scene-001",
                          groupId: "group-001",
                          name: "插入脚部特写",
                          title: "镜头-007a：插入脚部特写",
                          summaryRelPath: "03_分镜与镜头/场-001/镜头组-001/镜头-007a/00_镜头-007a.md",
                          summarySha256: "1".repeat(64),
                          sceneOverviewRelPath: "03_分镜与镜头/场-001/00_场总览.md",
                          sceneOverviewSha256: "2".repeat(64),
                          groupOverviewRelPath: "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md",
                          groupOverviewSha256: "3".repeat(64),
                          status: "complete",
                          introduction: "木屐踩过水洼。",
                          introductionSource: "block",
                          targetDuration: "20 秒",
                          duration: { seconds: 20, total: 20, complete: true, missingCount: 0, limit: 30, overBy: 0, targetSeconds: 20, source: "segments" },
                          segments: [
                            {
                              number: 1,
                              relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-007a/分镜-01.md",
                              sha256: "4".repeat(64),
                              title: "分镜 01",
                              name: "分镜 01",
                              fields: { shotSize: "特写", camera: "低角度", action: "踏过水洼", movementType: "跟拍", movement: "低机位跟拍", sound: "水声", durationSeconds: 20 },
                              durationSeconds: 20,
                              videoPrompt: "",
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
                          imagePromptFiles: [],
                          notes: [],
                        },
                      ],
                    },
                  ],
                },
              ],
            }),
        },
        { method: "GET", path: /^\/api\/project\/documents(?:\?.*)?$/u, respond: () => okBody({ documents: [], warnings: [] }) },
      ]),
    });
    setOpenSummary({ ...SUMMARY_FIXTURE, projectRoot: PROJECT_ROOT });

    render(<StoryboardWorkspace projectRoot={PROJECT_ROOT} />);

    await waitFor(() => {
      expect(screen.getByTestId("storyboard-workflow-badge")).toBeInTheDocument();
    });
    expect(screen.getByTestId("storyboard-workflow-badge")).toHaveTextContent("Seedance 2.5 · 单镜上限 30s");
    expect(screen.getByTestId("storyboard-shot-title")).toHaveTextContent("镜头-07a");
  });

  it("Step 4 优雅承接 on_demand 零关键帧并提供画布执行卡/外部AI返修双复制按钮", async () => {
    const clipboardSpy = installClipboardSpy();
    const emptyKfView: Step4WorkspaceView = {
      projectRoot: PROJECT_ROOT,
      projectName: "云上早市",
      aspectRatio: "16:9",
      styleMode: "text",
      styleModeNotice: "文字定风",
      turnaroundKeepWhiteBg: true,
      projectDefaultAvoidTerms: ["水印"],
      defaultImageModelKey: "lib-image-2.6-s",
      defaultImagePlatform: "gpt-image-2",
      defaultImageSettings: {},
      pricingUpdatedAt: "2026-12-16",
      workflowProfile: "agile",
      keyframeMode: "on_demand",
      libraryItems: [],
      shots: [
        {
          shotId: "shot-007a",
          shotNumberLabel: "07a",
          sceneId: "scene-001",
          groupId: "group-001",
          displayName: "插入脚部特写",
          activeKeyframeId: "keyframe-01",
          keyframeSkipped: true,
          isOverridden: false,
          recheckReasons: [],
          keyframes: [],
        },
        {
          shotId: "shot-008",
          shotNumberLabel: "08",
          sceneId: "scene-001",
          groupId: "group-001",
          displayName: "巷尾转身",
          activeKeyframeId: "keyframe-01",
          keyframeSkipped: false,
          isOverridden: false,
          recheckReasons: [],
          keyframes: [
            {
              id: "keyframe-01",
              no: "01",
              segmentNumber: 1,
              moment: "转身定格",
              relPath: "04_关键帧生成/00_图片发片提示词总单.md#shot-008-keyframe-01",
              mediaDirRelPath: "04_关键帧生成/场-001/镜头组-001/镜头-008",
              fileExists: true,
              isCustomAdded: false,
              syncState: "auto",
              autoUpdatedFromUpstream: false,
              fileSha256: "2".repeat(64),
              storedBaseSha256: "2".repeat(64),
              upstreamBaseSha256: "2".repeat(64),
              modelKey: "lib-image-2.6-s",
              modeType: "text2image",
              platform: "gpt-image-2",
              params: {},
              validCounts: [1, 2, 4],
              ruleNotices: [],
              modelValidation: { valid: true },
              isOverridden: false,
              recheckReasons: [],
              avoidMode: "inherit",
              avoidTerms: [],
              avoidTermsEn: [],
              projectDefaultAvoidTerms: [],
              turnaroundKeepWhiteBg: true,
              referenceOrder: [],
              unlinkedRefs: [],
              leadText: "",
              visualBody: "巷尾转身望雨",
              avoidTail: "",
              assembledPrompt: "巷尾转身望雨",
              upstreamText: "巷尾转身望雨",
              manualText: "巷尾转身望雨",
              wordCount: 6,
              warnings: [],
              candidates: [],
            },
          ],
        },
      ],
    };

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody(emptyKfView) },
        { method: "GET", path: "/api/project/prompts/model-catalog", respond: () => okBody({ imageModels: [], videoModels: [] }) },
      ]),
    });
    setOpenSummary({ ...SUMMARY_FIXTURE, projectRoot: PROJECT_ROOT });

    render(<ImagesWorkspace projectRoot={PROJECT_ROOT} />);
    await waitFor(() => {
      expect(screen.getByTestId("step4-keyframe-mode-notice")).toBeInTheDocument();
    });
    expect(screen.getByTestId("step4-keyframe-mode-notice")).toHaveTextContent("按需关键帧");
    expect(screen.getByTestId("step4-left-rail")).toBeInTheDocument();
    expect(screen.getByTestId("step4-shot-shot-008")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("step4-shot-shot-008"));
    await waitFor(() => {
      expect(screen.getByTestId("step4-assembled-prompt")).toHaveValue("巷尾转身望雨");
    });

    cleanup();
    const fullKfView: Step4WorkspaceView = {
      ...emptyKfView,
      shots: [
        {
          ...emptyKfView.shots[0]!,
          keyframes: [
            {
              id: "keyframe-01",
              no: "01",
              segmentNumber: 1,
              moment: "木屐落水瞬间",
              relPath: "04_关键帧生成/00_图片发片提示词总单.md#shot-007a-keyframe-01",
              mediaDirRelPath: "04_关键帧生成/场-001/镜头组-001/镜头-007a",
              fileExists: true,
              isCustomAdded: false,
              syncState: "auto",
              autoUpdatedFromUpstream: false,
              fileSha256: "1".repeat(64),
              storedBaseSha256: "1".repeat(64),
              upstreamBaseSha256: "1".repeat(64),
              modelKey: "lib-image-2.6-s",
              modeType: "text2image",
              platform: "gpt-image-2",
              params: {},
              validCounts: [1, 2, 4],
              ruleNotices: [],
              modelValidation: { valid: true },
              isOverridden: false,
              recheckReasons: [],
              avoidMode: "inherit",
              avoidTerms: ["现代塑料"],
              avoidTermsEn: ["plastic"],
              projectDefaultAvoidTerms: ["现代塑料"],
              turnaroundKeepWhiteBg: true,
              referenceOrder: [],
              unlinkedRefs: [],
              leadText: "",
              visualBody: "木屐踏过水洼",
              avoidTail: "避免：现代塑料。",
              assembledPrompt: "木屐踏过水洼\n\n避免：现代塑料。",
              upstreamText: "木屐踏过水洼\n\n避免：现代塑料。",
              manualText: "木屐踏过水洼\n\n避免：现代塑料。",
              wordCount: 16,
              warnings: ["不要出现多余文字"],
              canvasCardText: "- 生图平台 / 模型：LibTV\n- 比例：16:9",
              negativeConstraints: ["避免：现代塑料", "不要出现水印"],
              negativeConstraintsText: "- 避免：现代塑料\n- 不要出现水印",
              candidates: [],
            },
          ],
        },
      ],
    };

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody(fullKfView) },
        { method: "GET", path: "/api/project/prompts/model-catalog", respond: () => okBody({ imageModels: [], videoModels: [] }) },
        { method: "GET", path: "/api/generation/platform-status", respond: () => okBody({ activePlatform: "libtv", effectivePlatform: "libtv", libtvReady: true, configured: true, message: "就绪" }) },
      ]),
    });

    render(<ImagesWorkspace projectRoot={PROJECT_ROOT} />);
    await waitFor(() => {
      expect(screen.getByTestId("step4-copy-canvas-card")).toBeInTheDocument();
    });
    expect(screen.getByTestId("step4-copy-external-ai")).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByTestId("step4-copy-canvas-card"));
    });
    expect(clipboardSpy).toHaveBeenCalledTimes(1);
    expect(clipboardSpy.mock.calls[0]![0]).toContain("木屐踏过水洼");
    expect(clipboardSpy.mock.calls[0]![0]).toContain("画布执行卡");
    expect(clipboardSpy.mock.calls[0]![0]).toContain("避免：现代塑料");

    await act(async () => {
      fireEvent.click(screen.getByTestId("step4-copy-external-ai"));
    });
    expect(clipboardSpy).toHaveBeenCalledTimes(2);
    expect(clipboardSpy.mock.calls[1]![0]).toContain("第 4 步关键帧生成");
    expect(clipboardSpy.mock.calls[1]![0]).toContain("04_关键帧生成/00_图片发片提示词总单.md#shot-007a-keyframe-01");
    expect(clipboardSpy.mock.calls[1]![0]).toContain("只读汇总总单");
    expect(clipboardSpy.mock.calls[1]![0]).toContain("03_分镜与镜头/");
    expect(clipboardSpy.mock.calls[1]![0]).toContain("木屐踏过水洼");
    expect(clipboardSpy.mock.calls[1]![0]).toContain("不要出现水印");
    expect(clipboardSpy.mock.calls[1]![0]).toContain("review push");
    expect(screen.getByText(/总单：04_关键帧生成\/00_图片发片提示词总单\.md#shot-007a-keyframe-01（只读汇总）/u)).toBeInTheDocument();
    expect(screen.getByText(/素材目录：04_关键帧生成\/场-001\/镜头组-001\/镜头-007a/u)).toBeInTheDocument();

    // 剪贴板写入失败时不误报已复制
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn(async () => { throw new Error("denied"); }) },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("step4-copy-canvas-card"));
    });
    expect(screen.getByTestId("step4-banner")).toHaveTextContent("无法写入剪贴板");
  });

  it("Step 5 展示 Seedance 2.5/30s/07a/衔接帧并提供画布执行卡与外部 AI 返修双复制按钮", async () => {
    const clipboardSpy = installClipboardSpy();
    const step5View: Step5WorkspaceView = {
      projectRoot: PROJECT_ROOT,
      projectName: "云上早市",
      aspectRatio: "16:9",
      styleMode: "text",
      styleModeNotice: "文字定风",
      projectDefaultStyleLimit: "冷色调胶片",
      projectDefaultSoundConstraints: { keepAmbient: true, noMusic: true, noSubtitle: true },
      projectDefaultIncludeSegmentDuration: false,
      defaultVideoModelKey: "star-video2.5",
      defaultVideoSettings: {},
      pricingUpdatedAt: "2026-12-16",
      workflowProfile: "agile",
      keyframeMode: "on_demand",
      maxShotSeconds: 30,
      videoModelDisplayName: "Seedance 2.5",
      transitionFrames: [
        {
          fileName: "镜头-007a_衔接帧.png",
          relPath: "05_视频生成/_衔接帧/镜头-007a_衔接帧.png",
          token: "@镜头-007a_衔接帧",
          matchedShotIds: ["shot-007a"],
          boundToCurrentShot: true,
        },
      ],
      libraryItems: [],
      shots: [
        {
          shotId: "shot-007a",
          shotNumberLabel: "07a",
          sceneId: "scene-001",
          groupId: "group-001",
          displayName: "插入脚部特写",
          relPath: "05_视频生成/00_视频发片提示词总单.md#shot-007a",
          mediaDirRelPath: "05_视频生成/场-001/镜头组-001/镜头-007a",
          fileExists: true,
          keyframeSkipped: true,
          syncState: "auto",
          autoUpdatedFromUpstream: false,
          fileSha256: "1".repeat(64),
          storedBaseSha256: "1".repeat(64),
          upstreamBaseSha256: "1".repeat(64),
          modelKey: "star-video2.5",
          modeType: "mixed2video",
          isFrames2Video: false,
          frames2VideoNotice: null,
          params: {},
          validCounts: [1, 2],
          ruleNotices: [],
          modelValidation: { valid: true },
          isOverridden: false,
          recheckReasons: [],
          targetDurationSeconds: 20,
          effectiveGenDurationSeconds: 20,
          durationDeltaSeconds: 0,
          proportionalDurations: [20],
          durationAllocationError: null,
          durationWarning: null,
          includeSegmentDuration: false,
          styleLimitMode: "inherit",
          styleLimit: "冷色调胶片",
          projectDefaultStyleLimit: "冷色调胶片",
          soundConstraints: { keepAmbient: true, noMusic: true, noSubtitle: true },
          soundConflicts: [],
          strippedImageFlags: [],
          referenceOrder: [],
          unlinkedRefs: [],
          leadBinding: "参考衔接帧",
          overviewTask: "低机位跟拍木屐踏过水洼",
          segments: [],
          tailStyle: "冷色调胶片；保留环境声、无配乐、无字幕。",
          assembledPrompt: "参考衔接帧\n\n低机位跟拍木屐踏过水洼\n\n冷色调胶片；保留环境声、无配乐、无字幕。",
          upstreamText: "参考衔接帧",
          manualText: "参考衔接帧",
          wordCount: 40,
          warnings: [],
          keyframeGate: { passed: true, total: 0, accepted: 0, unreviewedKeyframeIds: [], message: "本镜头无关键帧门槛。" },
          canvasCardText: "- 上传顺序 1（{{Mixed 1}}）：@镜头-007a_衔接帧",
          negativeConstraints: ["无配乐、无字幕。", "不要出现现代球鞋。"],
          negativeConstraintsText: "- 无配乐、无字幕。\n- 不要出现现代球鞋。",
          transitionFrames: [
            {
              fileName: "镜头-007a_衔接帧.png",
              relPath: "05_视频生成/_衔接帧/镜头-007a_衔接帧.png",
              token: "@镜头-007a_衔接帧",
              matchedShotIds: ["shot-007a"],
              boundToCurrentShot: true,
            },
          ],
          candidates: [],
        },
      ],
    };

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/project/prompts/step5", respond: () => okBody(step5View) },
        { method: "GET", path: "/api/project/prompts/model-catalog", respond: () => okBody({ imageModels: [], videoModels: [] }) },
        { method: "GET", path: "/api/generation/platform-status", respond: () => okBody({ activePlatform: "libtv", effectivePlatform: "libtv", libtvReady: true, configured: true, message: "就绪" }) },
      ]),
    });
    setOpenSummary({ ...SUMMARY_FIXTURE, projectRoot: PROJECT_ROOT });

    render(<VideosWorkspace projectRoot={PROJECT_ROOT} />);
    await waitFor(() => {
      expect(screen.getByTestId("step5-workflow-badge")).toBeInTheDocument();
    });
    expect(screen.getByTestId("step5-workflow-badge")).toHaveTextContent("Seedance 2.5（上限 30s）");
    expect(screen.getByTestId("step5-keyframe-mode-notice")).toBeInTheDocument();
    expect(screen.getByTestId("step5-transition-frames")).toHaveTextContent("镜头-007a_衔接帧.png");
    expect(screen.getByTestId("step5-copy-canvas-card")).toBeInTheDocument();
    expect(screen.getByTestId("step5-copy-external-ai")).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByTestId("step5-copy-canvas-card"));
    });
    expect(clipboardSpy).toHaveBeenCalledTimes(1);
    expect(clipboardSpy.mock.calls[0]![0]).toContain("低机位跟拍木屐踏过水洼");
    expect(clipboardSpy.mock.calls[0]![0]).toContain("@镜头-007a_衔接帧");
    expect(clipboardSpy.mock.calls[0]![0]).toContain("不要出现现代球鞋。");

    await act(async () => {
      fireEvent.click(screen.getByTestId("step5-copy-external-ai"));
    });
    expect(clipboardSpy).toHaveBeenCalledTimes(2);
    expect(clipboardSpy.mock.calls[1]![0]).toContain("第 5 步视频生成");
    expect(clipboardSpy.mock.calls[1]![0]).toContain("05_视频生成/00_视频发片提示词总单.md#shot-007a");
    expect(clipboardSpy.mock.calls[1]![0]).toContain("只读汇总总单");
    expect(clipboardSpy.mock.calls[1]![0]).toContain("03_分镜与镜头/");
    expect(clipboardSpy.mock.calls[1]![0]).toContain("低机位跟拍木屐踏过水洼");
    expect(clipboardSpy.mock.calls[1]![0]).toContain("review push");
    expect(screen.getByText(/总单：05_视频生成\/00_视频发片提示词总单\.md#shot-007a（只读汇总）/u)).toBeInTheDocument();
    expect(screen.getByText(/素材目录：05_视频生成\/场-001\/镜头组-001\/镜头-007a/u)).toBeInTheDocument();
  });
});
