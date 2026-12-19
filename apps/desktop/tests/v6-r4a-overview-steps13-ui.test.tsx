// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { consumeGenerationHandoff } from "../src/ui/lib/darkroom-client.js";
import { consumeSettingEntityHandoff } from "../src/ui/lib/overview-generation-client.js";
import {
  friendlyObjectLabelFromRelPath,
  guessPeekTargetFromRelPath,
  navigateForProjectRef,
  parseShotIdFromRelPath,
  sanitizeForCreatorView,
} from "../src/ui/lib/review-peek-client.js";
import { resetOpenSummary, setOpenSummary } from "../src/ui/lib/session-store.js";
import { OpenProjectPage } from "../src/ui/pages/open-project-page.js";
import { OverviewPage } from "../src/ui/pages/overview-page.js";
import { ProjectConfigModal } from "../src/ui/pages/project-config-modal.js";
import { SettingsWorkspace } from "../src/ui/pages/steps/settings-workspace.js";
import { StoryboardWorkspace } from "../src/ui/pages/steps/storyboard-workspace.js";
import {
  SUMMARY_FIXTURE,
  installDesktopStub,
  okBody,
  resetUiState,
  routingApiRequest,
} from "./ui/helpers.js";

const CHR_ID = "chr-aaaaaaaaaaaaaaaaaaaaaaaa";

function buildStoryboardReviewFixture(overrides: Partial<{ projectRoot: string; maxSeconds: number }> = {}) {
  const projectRoot = overrides.projectRoot ?? "E:/夹具/夹具项目";
  const maxSeconds = overrides.maxSeconds ?? 15;
  return {
    projectRoot,
    shotCount: 1,
    segmentCount: 1,
    overallPending: 0,
    warnings: [],
    workflowProfile: "standard",
    keyframeMode: "full",
    videoModelLimit: {
      model: "star-video2.0",
      resolvedModel: "star-video2.0",
      modelName: "星光视频 2.0",
      displayName: "星光视频 2.0",
      maxShotSeconds: maxSeconds,
      maxSeconds,
    },
    declaredSettings: [],
    scenes: [
      {
        sceneId: "scene-001",
        name: "云上早市",
        overviewRelPath: "内容/场-001/00_场总览.md",
        shotCount: 1,
        pendingCount: 0,
        groups: [
          {
            groupId: "group-001",
            sceneId: "scene-001",
            name: "开场",
            overviewRelPath: "内容/场-001/镜头组-001/00_镜头组总览.md",
            shotCount: 1,
            pendingCount: 0,
            shots: [
              {
                shotId: "shot-002",
                shotNumberLabel: "02",
                sceneId: "scene-001",
                groupId: "group-001",
                name: "推门入店",
                title: "推门入店",
                summaryRelPath: "内容/场-001/镜头组-001/镜头-002/00_镜头-002.md",
                summarySha256: "a".repeat(64),
                sceneOverviewRelPath: "内容/场-001/00_场总览.md",
                sceneOverviewSha256: "b".repeat(64),
                groupOverviewRelPath: "内容/场-001/镜头组-001/00_镜头组总览.md",
                groupOverviewSha256: "c".repeat(64),
                status: "complete",
                introduction: "主角推门进入茶馆。",
                introductionSource: "block",
                targetDuration: "5秒",
                duration: {
                  seconds: 5,
                  total: 5,
                  complete: true,
                  missingCount: 0,
                  limit: 30,
                  overBy: 0,
                  targetSeconds: 5,
                  source: "segments",
                },
                segments: [
                  {
                    number: 1,
                    relPath: "内容/场-001/镜头组-001/镜头-002/分镜-01.md",
                    sha256: "d".repeat(64),
                    title: "分镜-01",
                    name: "推门",
                    fields: {
                      shotSize: "近景",
                      camera: "平视",
                      action: "主角推门走入屋内。",
                      movementType: "推",
                      movement: "缓慢推进",
                      sound: "风铃轻响",
                      durationSeconds: 5,
                    },
                    durationSeconds: 5,
                    videoPrompt: "近景推门",
                    keyframes: [{ id: "keyframe-01", number: 1, moment: "手推门把", mappedSegment: 1, prompt: "hand on wooden door", copyablePrompt: "hand on wooden door" }],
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

beforeEach(() => {
  resetUiState();
  Element.prototype.scrollIntoView = vi.fn();
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  resetUiState();
});

describe("Batch 4 Line 4A UI 回归（F-P1-10/13/14/16, F-P2-05/06/07）", () => {
  it("F-P1-10 & F-P2-05: review-peek-client 统一保留 007a 插镜并剥离旧 { document } 导航", () => {
    expect(parseShotIdFromRelPath("04_图片提示词/场-001/镜头-007a-关键帧-01.md")).toBe("shot-007a");
    expect(parseShotIdFromRelPath("05_视频提示词/shot-007end.png")).toBe("shot-007");
    expect(guessPeekTargetFromRelPath("内容/场-001/镜头组-001/镜头-007a/00_镜头-007a.md")).toBe("shot:shot-007a");
    expect(friendlyObjectLabelFromRelPath("04_图片提示词/场-001/镜头-007a-关键帧-01.md")).toBe("第 7a 镜 · 关键帧 1 图片提示词");
    expect(sanitizeForCreatorView("修改 shot-007a 的关键帧")).toBe("修改 第 7a 镜 的关键帧");

    navigateForProjectRef("02_世界设定/道具清单.md");
    expect(window.location.hash).toBe("#/settings");
    expect(consumeSettingEntityHandoff()).toBe("prop-inventory");

    navigateForProjectRef("01_概念策划/剧本.md");
    expect(window.location.hash).toBe("#/planning");
  });

  it("F-P1-13: 切到道具清单总表时右栏与「…」菜单隔离上一个实体，看原文指向 道具清单.md", async () => {
    setOpenSummary(SUMMARY_FIXTURE);
    const wsPayload = {
      projectRoot: SUMMARY_FIXTURE.projectRoot,
      groups: [
        {
          category: "character",
          label: "角色",
          relPath: "02_世界设定/角色设定.md",
          entities: [
            {
              entityId: CHR_ID,
              category: "character",
              name: "沈安",
              relPath: "02_世界设定/角色设定.md",
              startLine: 5,
              endLine: 10,
              fileSha256: "a".repeat(64),
              sectionSha256: "b".repeat(64),
              fields: [{ label: "核心身份", value: "茶馆掌柜", line: 7 }],
              overview: "茶馆掌柜",
              basePrompt: "中式木质茶馆内的青年掌柜",
              referenceToken: "@沈安三视图",
              isMain: true,
              media: { kind: "foundation", candidates: [] },
              variants: [],
              linkedShots: [],
            },
          ],
        },
        { category: "scene", label: "场景", relPath: "02_世界设定/场景设定.md", entities: [] },
        { category: "prop", label: "道具", relPath: "02_世界设定/道具清单.md", entities: [] },
        { category: "style", label: "风格", relPath: "02_世界设定/风格规范.md", entities: [] },
      ],
      documents: [
        { relPath: "02_世界设定/角色设定.md", title: "角色设定", content: "# 角色设定\n\n## 沈安\n", sha256: "a".repeat(64), defaultCategory: "character" },
        { relPath: "02_世界设定/道具清单.md", title: "道具清单", content: "# 道具清单原文\n\n| 道具-001 | 青瓷茶壶 |\n", sha256: "c".repeat(64), defaultCategory: "prop" },
      ],
      propInventory: {
        relPath: "02_世界设定/道具清单.md",
        rows: [{ code: "道具-001", name: "青瓷茶壶", owner: "沈安", needsImage: "是", referenceToken: "@青瓷茶壶道具图", appearance: "青瓷温润质感", imageRelPath: "", avoidTerms: "" }],
      },
      entityCount: 1,
      variantCount: 0,
      warnings: [],
    };
    const api = routingApiRequest([
      { method: "GET", path: "/api/project/settings-entities", respond: () => okBody(wsPayload) },
      { method: "GET", path: "/api/generation/platform-status", respond: () => okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "本地测试渠道" }) },
      { method: "GET", path: "/api/project/generation-config", respond: () => okBody({ model: "lib-image-2.6-s", settings: {}, targets: {} }) },
      { method: "GET", path: /^\/api\/project\/references/, respond: () => okBody({ items: [], counts: { all: 0, external: 0, freeform_gen: 0, unreferenced: 0, missing: 0 }, orphans: [] }) },
      { method: "GET", path: /^\/api\/project\/setting-media/, respond: () => okBody({ kind: "foundation", stableId: CHR_ID, own: { candidates: [] }, references: [] }) },
      { method: "GET", path: "/api/generation/extensions", respond: () => okBody({ extensions: [] }) },
    ]);
    installDesktopStub({ apiRequest: api });

    const user = userEvent.setup();
    render(<SettingsWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    await screen.findByTestId(`settings-entry-${CHR_ID}`);
    expect(screen.getByText("人物基底图")).toBeInTheDocument();

    await user.click(screen.getByTestId("settings-prop-inventory-nav"));
    expect(await screen.findByTestId("settings-prop-inventory-view")).toBeInTheDocument();
    expect(await screen.findByTestId("settings-prop-inventory-inspector")).toBeInTheDocument();
    expect(screen.queryByText("人物基底图")).not.toBeInTheDocument();

    await user.click(screen.getByTestId("settings-more-toggle"));
    expect(screen.queryByTestId("settings-rename-open")).not.toBeInTheDocument();
    expect(screen.queryByTestId("settings-pin")).not.toBeInTheDocument();

    await user.click(screen.getByTestId("settings-source"));
    const sourceDialog = await screen.findByTestId("settings-source-dialog");
    expect(sourceDialog).toHaveTextContent("道具清单原文");
    expect(sourceDialog).not.toHaveTextContent("沈安");
  });

  it("F-P1-14 & F-P1-16: 保存项目配置广播事件刷新已挂载分镜上限；Step 3 跳转 Step 4/5 携带 shot 参数", async () => {
    setOpenSummary(SUMMARY_FIXTURE);
    let currentLimit = 15;
    let currentVideoModel = "star-video2.0";

    const buildReview = () => {
      const review = buildStoryboardReviewFixture({ projectRoot: SUMMARY_FIXTURE.projectRoot });
      review.videoModelLimit = {
        model: currentVideoModel,
        resolvedModel: currentVideoModel,
        modelName: currentVideoModel === "star-video2.5" ? "Seedance 2.5" : "星光视频 2.0",
        displayName: currentVideoModel === "star-video2.5" ? "Seedance 2.5" : "星光视频 2.0",
        maxShotSeconds: currentLimit,
        maxSeconds: currentLimit,
      };
      return review;
    };

    const configBase = {
      aspectRatio: "16:9",
      fps: 24,
      researchStepEnabled: true,
      enhancedFlowEnabled: true,
      roughCutEnabled: false,
      imageModel: "lib-image-2.6-s",
      videoModel: currentVideoModel,
      imageSettings: {},
      videoSettings: {},
      maxShotSeconds: currentLimit,
      styleMode: "off" as const,
      turnaroundKeepWhiteBg: true,
      imageAvoidWords: "",
      videoStyleLimit: "",
      videoNoMusic: false,
      videoNoSubtitle: false,
      videoKeepAmbient: false,
      videoIncludeSegDuration: false,
      pricingUpdatedAt: "2026-12-01",
      overrides: { totalShots: 1, imageModelOverrides: 0, videoModelOverrides: 0, imageAvoidOverrides: 0, videoStyleOverrides: 0 },
    };

    const api = routingApiRequest([
      { method: "GET", path: "/api/project/storyboard", respond: () => okBody(buildReview()) },
      { method: "GET", path: /^\/api\/project\/documents/, respond: () => okBody({ documents: [] }) },
      { method: "GET", path: "/api/project/config", respond: () => okBody({ ...configBase, videoModel: currentVideoModel, maxShotSeconds: currentLimit }) },
      {
        method: "PUT",
        path: "/api/project/config",
        respond: () => {
          currentVideoModel = "star-video2.5";
          currentLimit = 30;
          return okBody({ ...configBase, videoModel: currentVideoModel, maxShotSeconds: currentLimit });
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });

    const user = userEvent.setup();
    render(
      <>
        <StoryboardWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} initialShotId="shot-002" />
        <ProjectConfigModal onClose={() => {}} />
      </>,
    );

    expect(await screen.findByTestId("storyboard-workflow-badge")).toHaveTextContent("单镜上限 15s");

    // Step 3 -> Step 4/5 携带 shot=shot-002
    await user.click(screen.getByTestId("storyboard-next-step"));
    expect(window.location.hash).toBe("#/images?shot=shot-002");

    await user.click(screen.getByRole("button", { name: "去视频" }));
    expect(window.location.hash).toBe("#/videos?shot=shot-002");

    // 切换配置保存后，广播事件驱动已挂载的 StoryboardWorkspace 自动重拉并显示 30s
    await user.click(screen.getByTestId("project-config-save"));
    await waitFor(() => {
      expect(screen.getByTestId("storyboard-workflow-badge")).toHaveTextContent("单镜上限 30s");
    });
  });

  it("F-P2-06: 总览页「…」按钮弹出菜单且诊断跳转通过 navigateToTarget 保留手递参数", async () => {
    setOpenSummary(SUMMARY_FIXTURE);
    const dashboard = {
      projectName: "测试项目",
      logline: "梗概",
      sceneCount: 1,
      shotCount: 1,
      totalDurationSec: 5,
      keyframes: { ready: 0, total: 1 },
      videos: { ready: 0, total: 1 },
      steps: [
        { index: 1, key: "planning", title: "策划与剧本", status: "done", statusText: "已完成", route: "planning" },
        { index: 2, key: "settings", title: "世界设定", status: "idle", statusText: "未开始", route: "settings" },
        { index: 3, key: "storyboard", title: "分镜脚本", status: "active", statusText: "1场 1镜", route: "storyboard" },
        { index: 4, key: "images", title: "图片提示词", status: "idle", statusText: "待编写", route: "images" },
        { index: 5, key: "videos", title: "视频提示词", status: "idle", statusText: "待编写", route: "videos" },
        { index: 6, key: "production", title: "成片制作与导出", status: "idle", statusText: "未开始", route: "production" },
        { index: 7, key: "publish", title: "发布物料", status: "idle", statusText: "未开始", route: "publish" },
      ],
      nextAction: { route: "images", label: "生成关键帧画面" },
      todos: [],
      scenes: [],
      promptLintSummary: {
        errorCount: 1,
        warningCount: 0,
        items: [
          {
            severity: "error",
            code: "prompt-lint",
            message: "第 2 镜图片提示词需要补充主体",
            shotId: "shot-002",
            targetLabel: "第 2 镜图片",
            route: "generation",
            params: { tab: "pick", shot: "shot-002" },
          },
        ],
      },
      freshnessSummary: { staleCount: 0, items: [] },
    };
    const api = routingApiRequest([
      { method: "GET", path: "/api/project/overview-dashboard", respond: () => okBody(dashboard) },
      { method: "POST", path: "/api/project/auto-health-check", respond: () => okBody({ status: "ok", autoFixedCount: 0, autoFixedItems: [], issues: [] }) },
    ]);
    installDesktopStub({ apiRequest: api });

    const user = userEvent.setup();
    render(<OverviewPage />);

    const moreBtn = await screen.findByTestId("overview-more-btn");
    await user.click(moreBtn);
    expect(screen.getByTestId("overview-more-menu")).toBeInTheDocument();
    expect(window.location.hash).not.toBe("#/review");

    await user.click(screen.getByTestId("overview-more-review"));
    expect(window.location.hash).toBe("#/review");

    await user.click(screen.getByTestId("overview-diagnostic-jump"));
    expect(window.location.hash).toBe("#/generation");
    expect(consumeGenerationHandoff()?.shotId).toBe("shot-002");
  });

  it("F-P2-07: 新建弹层取消时重置草稿表单，避免污染后续「在此文件夹直接新建」", async () => {
    resetOpenSummary();
    const createPayloads: unknown[] = [];
    const api = routingApiRequest([
      {
        method: "POST",
        path: "/api/project/open",
        respond: () => ({ status: 200, body: { ok: false, error: { code: "empty-directory", message: "所选目录为空" } } }),
      },
      {
        method: "POST",
        path: "/api/project/create",
        respond: (_method, _path, body) => {
          createPayloads.push(body);
          return okBody(SUMMARY_FIXTURE);
        },
      },
    ]);
    installDesktopStub({
      apiRequest: api,
      selectDirectory: vi.fn().mockResolvedValue("E:/tmp/empty-target"),
    });

    const user = userEvent.setup();
    render(<OpenProjectPage />);

    await user.click(screen.getByTestId("open-create-modal"));
    const nameInput = await screen.findByTestId("create-project-name");
    fireEvent.change(nameInput, { target: { value: "被取消的片名" } });
    await user.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByTestId("create-project-dialog")).not.toBeInTheDocument();

    // 触发 empty-directory 后点击「在此文件夹直接新建」
    await user.click(screen.getByTestId("open-existing-button"));
    const quickCreate = await screen.findByTestId("error-create-here");
    await user.click(quickCreate);

    await waitFor(() => expect(createPayloads).toHaveLength(1));
    expect(createPayloads[0]).toEqual({ path: "E:/tmp/empty-target" });
  });
});
