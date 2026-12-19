// @vitest-environment jsdom
// V6-M5 Wave 2B 生成扩展 UI 与交互验收测试：
// 1. 默认扩展关闭态（enabled=false）：第 2/4/5 步与暗房绝不渲染任何直连生图/生视频按钮；
// 2. 应用设置第 4 页签「生成扩展」：总开关、即梦状态检测/浏览器授权/画布新建与绑定、LibTV 加密保存（保存后清空输入框、不回显明文）/连接测试/清除凭据、Mock 切换与事件广播；
// 3. 全局挂载器 + 统一「生成报价与确认」弹窗：插槽渲染触发按钮、自动加载模型与先报价（0 扣费）、取消不调 dispatch、确认携带 authorized=true/approvedCreditCeiling/draftNodeId 派发、即梦未登录弹窗内联授权恢复且不丢提示词、成功后快捷跳转 #/generation；
// 4. 静态 CSS 视觉红线审计：零 >=2px 左侧彩条、输入框零静态描边、纯图标按钮零框线。
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LIBTV_IMAGE_MODELS, LIBTV_VIDEO_MODELS, MODE_TYPE_LABELS } from "ai-video-workflow/lib/libtv/model-catalog";

import type { Step2SettingsWorkspaceView } from "../../src/service/project/setting-entities-service.js";
import {
  GenerationExtensionHost,
  GENERATION_EXTENSION_CHANGED_EVENT,
} from "../../src/ui/components/extensions/generation-extension-provider.js";
import {
  GenerationExtensionSlot,
  registerUiGenerationExtension,
} from "../../src/ui/components/extensions/generation-extension-slot.js";
import type { MediaAssetView, PromptSyncState } from "../../src/ui/lib/prompt-client.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import type { AppSettingsView, GenerationExtensionSettings } from "../../src/ui/lib/types.js";
import { GenerationPage } from "../../src/ui/pages/generation-page.js";
import { SettingsPage } from "../../src/ui/pages/settings-page.js";
import { ImagesWorkspace } from "../../src/ui/pages/steps/images-workspace.js";
import { SettingsWorkspace } from "../../src/ui/pages/steps/settings-workspace.js";
import { VideosWorkspace } from "../../src/ui/pages/steps/videos-workspace.js";
import { SUMMARY_FIXTURE, installDesktopStub, okBody, resetUiState, routingApiRequest } from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const CHR_1 = "chr-aaaaaaaaaaaaaaaaaaaaaaaa";

const CATALOG_FIXTURE = {
  imageModels: LIBTV_IMAGE_MODELS.slice(0, 2).map((m) => ({ ...m, description: `${m.vendor} 模型` })),
  videoModels: LIBTV_VIDEO_MODELS.slice(0, 2).map((m) => ({ ...m, description: `${m.vendor} 视频模型` })),
  totalCount: 4,
  modeTypeLabels: { ...MODE_TYPE_LABELS },
  pricingUpdatedAt: "2026-12-17",
  defaultImageModelKey: "lib-image-2.6-s",
  defaultVideoModelKey: "star-video2.5",
};

function makeExtensionSettings(overrides: Partial<GenerationExtensionSettings> = {}): GenerationExtensionSettings {
  return {
    enabled: false,
    provider: "dreamina",
    dreaminaCliPath: null,
    dreaminaProfile: "default",
    libtvAccountBaseUrl: "https://api2.liblib.art",
    libtvCanvasBaseUrl: "https://api.liblib.tv",
    libtvCanvasId: null,
    libtvAllowInsecureLocalHttp: false,
    libtvCredentialsConfigured: false,
    ...overrides,
  };
}

function makeAppSettingsView(extOverrides: Partial<GenerationExtensionSettings> = {}): AppSettingsView {
  return {
    writeMode: {
      value: "approval",
      source: "default",
      envVar: "AVW_DESKTOP_WRITE_MODE",
      envValue: null,
      note: "审批档",
    },
    themeMode: "dark",
    externalFfmpegPath: null,
    defaultWorkspaceDir: null,
    generationExtension: makeExtensionSettings(extOverrides),
    savedAt: null,
    storage: { persistent: true },
    notes: [],
  };
}

function makeStep2Fixture(): Step2SettingsWorkspaceView {
  return {
    projectRoot: SUMMARY_FIXTURE.projectRoot,
    groups: [
      {
        category: "character",
        label: "角色",
        relPath: "02_世界设定/角色设定.md",
        entities: [
          {
            entityId: CHR_1,
            category: "character",
            name: "林澈",
            relPath: "02_世界设定/角色设定.md",
            startLine: 5,
            endLine: 14,
            fileSha256: SHA_A,
            sectionSha256: SHA_B,
            fields: [{ label: "核心身份", value: "云端摊主", line: 7 }],
            overview: "云端摊主",
            basePrompt: "林澈三视图，清透日光质感",
            referenceToken: "@林澈三视图",
            isMain: true,
            media: {
              identityKey: `character:${CHR_1}/foundation`,
              kind: "foundation",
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
    ],
    documents: [{ relPath: "02_世界设定/角色设定.md", title: "角色设定", content: "# 角色设定\n", sha256: SHA_A, defaultCategory: "character" }],
    entityCount: 1,
    variantCount: 0,
    warnings: [],
  };
}

function makeStep4Fixture() {
  return {
    projectRoot: SUMMARY_FIXTURE.projectRoot,
    projectName: SUMMARY_FIXTURE.projectName,
    aspectRatio: "16:9",
    styleMode: "text" as const,
    styleModeNotice: "文字定风",
    turnaroundKeepWhiteBg: true,
    projectDefaultAvoidTerms: ["水印"],
    defaultImageModelKey: "lib-image-2.6-s",
    defaultImagePlatform: "gpt-image-2" as const,
    defaultImageSettings: {},
    pricingUpdatedAt: "2026-12-17",
    libraryItems: [],
    shots: [
      {
        shotId: "shot-001",
        sceneId: "scene-001",
        groupId: "group-001",
        displayName: "清晨推门",
        activeKeyframeId: "keyframe-01",
        isOverridden: false,
        recheckReasons: [],
        keyframes: [
          {
            id: "keyframe-01",
            no: "01",
            segmentNumber: 1,
            moment: "推门入室",
            relPath: "04_图片提示词/镜头组-001/镜头-001-关键帧-01.md",
            fileExists: true,
            isCustomAdded: false,
            syncState: "auto" as PromptSyncState,
            autoUpdatedFromUpstream: false,
            fileSha256: SHA_A,
            storedBaseSha256: SHA_A,
            upstreamBaseSha256: SHA_A,
            modelKey: "lib-image-2.6-s",
            modeType: "image2image",
            platform: "gpt-image-2" as const,
            params: { ratio: "16:9", resolution: "2K", count: 1 },
            validCounts: [1, 2],
            ruleNotices: [],
            modelValidation: { valid: true },
            isOverridden: false,
            recheckReasons: [],
            avoidMode: "inherit" as const,
            avoidTerms: ["水印"],
            avoidTermsEn: ["watermark"],
            projectDefaultAvoidTerms: ["水印"],
            turnaroundKeepWhiteBg: true,
            referenceOrder: [
              {
                id: "ref-001",
                referenceId: "ref-001",
                path: "assets/library/references/hero.png",
                sha256: SHA_A,
                title: "林澈定妆参考",
                intent: "character" as const,
                strength: "strict" as const,
              },
            ],
            unlinkedRefs: [],
            leadText: "参考{{Image 1}}（林澈定妆参考）。",
            visualBody: "清晨日光洒在木门上",
            avoidTail: "避免：水印。",
            assembledPrompt: "参考{{Image 1}}（林澈定妆参考）。清晨日光洒在木门上。",
            upstreamText: "",
            manualText: "",
            wordCount: 28,
            warnings: [],
            candidates: [] as MediaAssetView[],
          },
        ],
      },
    ],
  };
}

function makeStep5Fixture() {
  const defaultVideoModel = LIBTV_VIDEO_MODELS[0]!;
  return {
    projectRoot: SUMMARY_FIXTURE.projectRoot,
    projectName: SUMMARY_FIXTURE.projectName,
    aspectRatio: "16:9",
    styleMode: "text" as const,
    styleModeNotice: "文字定风",
    projectDefaultStyleLimit: "冷峻写实电影质感",
    projectDefaultSoundConstraints: { keepAmbient: true, noMusic: true, noSubtitle: true },
    projectDefaultIncludeSegmentDuration: false,
    defaultVideoModelKey: defaultVideoModel.key,
    defaultVideoSettings: {},
    pricingUpdatedAt: "2026-12-17",
    libraryItems: [],
    shots: [
      {
        shotId: "shot-001",
        sceneId: "scene-001",
        groupId: "group-001",
        displayName: "清晨推门",
        relPath: "05_视频提示词/镜头组-001/镜头-001.md",
        fileExists: true,
        syncState: "auto" as PromptSyncState,
        autoUpdatedFromUpstream: false,
        fileSha256: SHA_A,
        storedBaseSha256: SHA_A,
        upstreamBaseSha256: SHA_A,
        modelKey: defaultVideoModel.key,
        modeType: "mixed2video",
        isFrames2Video: false,
        frames2VideoNotice: null,
        params: { ratio: "16:9", duration: 6, count: 1 },
        validCounts: defaultVideoModel.counts,
        ruleNotices: [],
        modelValidation: { valid: true },
        isOverridden: false,
        recheckReasons: [],
        targetDurationSeconds: 6,
        effectiveGenDurationSeconds: 6,
        durationDeltaSeconds: 0,
        proportionalDurations: [6],
        durationAllocationError: null,
        durationWarning: null,
        includeSegmentDuration: false,
        styleLimitMode: "inherit" as const,
        styleLimit: "冷峻写实电影质感",
        projectDefaultStyleLimit: "冷峻写实电影质感",
        soundConstraints: { keepAmbient: true, noMusic: true, noSubtitle: true },
        soundConflicts: [],
        strippedImageFlags: [],
        referenceOrder: [
          {
            id: "ref-001",
            referenceId: "ref-001",
            path: "assets/library/references/hero.png",
            sha256: SHA_A,
            title: "林澈定妆参考",
            intent: "character" as const,
            strength: "strict" as const,
          },
        ],
        unlinkedRefs: [],
        leadBinding: "参考主体{{Mixed 1}}（林澈定妆参考）。",
        overviewTask: "推门入室缓推镜头。",
        segments: [{ storyboardId: "sb-1", number: 1, durationSeconds: 6, rawText: "推门入室", renderedText: "推门入室" }],
        tailStyle: "冷峻写实电影质感。",
        assembledPrompt: "参考主体{{Mixed 1}}（林澈定妆参考）。推门入室缓推镜头。",
        upstreamText: "",
        manualText: "",
        wordCount: 30,
        warnings: [],
        keyframeGate: { passed: true, total: 1, accepted: 1, unreviewedKeyframeIds: [], message: "关键帧已就绪" },
        candidates: [] as MediaAssetView[],
      },
    ],
  };
}

beforeEach(() => {
  resetUiState();
  registerUiGenerationExtension(null);
  installZeroExternalProbe();
});

afterEach(() => {
  try {
    expectNoExternalCalls();
  } finally {
    restoreZeroExternalProbe();
    registerUiGenerationExtension(null);
    cleanup();
    resetUiState();
  }
});

describe("V6-M5 · 默认关闭扩展态保持 100% 清爽外部模式", () => {
  it("generationExtension.enabled=false 时第 2/4/5 步与暗房不渲染任何直连生图/生视频触发按钮", async () => {
    setOpenSummary(SUMMARY_FIXTURE);
    const api = routingApiRequest(
      [
        {
          method: "GET",
          path: "/api/extensions/generation/status",
          respond: () =>
            okBody({
              mounted: false,
              available: false,
              providerId: null,
              displayName: "外部创作模式",
              statusMessage: "当前未挂载内置生图/生视频扩展",
              dreaminaInstalled: false,
              dreaminaVersion: null,
              dreaminaLoggedIn: false,
              dreaminaAccountLabel: null,
              canvas: null,
            }),
        },
        { method: "GET", path: "/api/project/settings-entities", respond: () => okBody(makeStep2Fixture()) },
        { method: "GET", path: /^\/api\/project\/documents/u, respond: () => okBody({ step: "settings", documents: [] }) },
        { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody(makeStep4Fixture()) },
        { method: "GET", path: "/api/project/prompts/step5", respond: () => okBody(makeStep5Fixture()) },
        { method: "GET", path: "/api/project/prompts/model-catalog", respond: () => okBody(CATALOG_FIXTURE) },
        { method: "GET", path: "/api/project/references", respond: () => okBody({ items: [], summary: { total: 0 } }) },
        { method: "GET", path: "/api/project/storyboard", respond: () => okBody({ scenes: [] }) },
        { method: "GET", path: /^\/api\/project\/setting-media/u, respond: () => okBody({ kind: "foundation", stableId: CHR_1, identityKey: "", baseIdentityKey: null, base: null, own: null, history: [], blocker: null }) },
        { method: "GET", path: "/api/generation/picking-queue", respond: () => okBody({ derivedAt: "2026-12-17T00:00:00.000Z", counts: { total: 0, unpicked: 0, setting: 0, keyframe: 0, video: 0, selected: 0, upstreamChanged: 0 }, items: [] }) },
        { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [] }) },
        { method: "GET", path: "/api/generation/ledger", respond: () => okBody({ costKind: "simulated", rows: [], summary: { count: 0, estimatedAmount: 0, simulatedAmount: 0, actualCreditsTotal: 0 } }) },
      ],
      () => okBody({}),
    );
    installDesktopStub({ apiRequest: api });

    const { rerender } = render(
      <>
        <GenerationExtensionHost projectRoot={SUMMARY_FIXTURE.projectRoot} />
        <SettingsWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />
      </>,
    );
    await screen.findByText("人物基底图");
    expect(screen.queryByTestId("gen-ext-trigger-step2-setting")).toBeNull();

    rerender(
      <>
        <GenerationExtensionHost projectRoot={SUMMARY_FIXTURE.projectRoot} />
        <ImagesWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />
      </>,
    );
    await screen.findByTestId("step4-assembled-prompt");
    expect(screen.queryByTestId("gen-ext-trigger-step4-keyframe")).toBeNull();

    rerender(
      <>
        <GenerationExtensionHost projectRoot={SUMMARY_FIXTURE.projectRoot} />
        <VideosWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />
      </>,
    );
    await screen.findByTestId("step5-assembled-prompt");
    expect(screen.queryByTestId("gen-ext-trigger-step5-video")).toBeNull();

    rerender(
      <>
        <GenerationExtensionHost projectRoot={SUMMARY_FIXTURE.projectRoot} />
        <GenerationPage />
      </>,
    );
    await screen.findByTestId("generation-page");
    expect(screen.queryByTestId("gen-ext-trigger-darkroom-batch")).toBeNull();
  });
});

describe("V6-M5 · 应用设置第 4 页签「生成扩展」完整流程", () => {
  it("4 页签切换、总开关、即梦浏览器授权与画布绑定、LibTV 密文凭据（不回显明文）与 Mock 模式", async () => {
    setOpenSummary(SUMMARY_FIXTURE);
    let view = makeAppSettingsView({ enabled: false, provider: "dreamina" });
    let dreaminaLoggedIn = false;
    let boundCanvas: { projectId: string; canvasId: string; title: string; webUrl: string | null } = {
      projectId: "canvas-01",
      canvasId: "canvas-01",
      title: "旧画布一号",
      webUrl: "https://dreamina.example.invalid/canvas/canvas-01",
    };
    const canvasList = [
      boundCanvas,
      {
        projectId: "canvas-02",
        canvasId: "canvas-02",
        title: "续集分镜画布",
        webUrl: "https://dreamina.example.invalid/canvas/canvas-02",
      },
    ];
    const openExternalUrl = vi.fn(async () => true);
    const extensionChangedSpy = vi.fn();
    window.addEventListener(GENERATION_EXTENSION_CHANGED_EVENT, extensionChangedSpy);

    const api = routingApiRequest([
      { method: "GET", path: "/api/settings", respond: () => okBody(view) },
      {
        method: "PUT",
        path: "/api/settings",
        respond: (_m, _p, body) => {
          const patch = body as { generationExtension?: Partial<GenerationExtensionSettings> };
          if (patch.generationExtension) {
            view = {
              ...view,
              generationExtension: {
                ...(view.generationExtension ?? makeExtensionSettings()),
                ...patch.generationExtension,
              },
            };
          }
          return okBody(view);
        },
      },
      {
        method: "GET",
        path: "/api/extensions/generation/dreamina/auth",
        respond: () =>
          okBody({
            installed: true,
            cliAvailable: true,
            cliVersion: "1.4.2",
            version: "1.4.2",
            loggedIn: dreaminaLoggedIn,
            authenticated: dreaminaLoggedIn,
            authRequired: !dreaminaLoggedIn,
            accountLabel: dreaminaLoggedIn ? "创作者小影" : null,
            accountIdMasked: dreaminaLoggedIn ? "usr****89" : null,
            membership: dreaminaLoggedIn ? "Pro" : null,
            credits: dreaminaLoggedIn ? 240 : null,
            message: dreaminaLoggedIn ? "即梦已登录：创作者小影" : "即梦 CLI 已安装，尚未登录账号。",
          }),
      },
      {
        method: "POST",
        path: "/api/extensions/generation/dreamina/auth/start",
        respond: () =>
          okBody({
            status: "authorization_required",
            verificationUriComplete: "https://dreamina.example.invalid/oauth?code=WXYZ-9988",
            verificationUri: "https://dreamina.example.invalid/oauth",
            userCode: "WXYZ-9988",
            deviceCode: "dev-code-001",
            expiresIn: 300,
            message: "请在浏览器完成授权。",
          }),
      },
      {
        method: "POST",
        path: "/api/extensions/generation/dreamina/auth/wait",
        respond: () => {
          dreaminaLoggedIn = true;
          return okBody({
            status: "logged_in",
            accountLabel: "创作者小影",
            message: "即梦授权登录成功。",
          });
        },
      },
      {
        method: "GET",
        path: "/api/extensions/generation/dreamina/canvas?includeList=1",
        respond: () =>
          okBody({
            projectOpen: true,
            canvas: boundCanvas,
            items: canvasList,
            listOk: true,
          }),
      },
      {
        method: "POST",
        path: "/api/extensions/generation/dreamina/canvas/bind",
        respond: (_m, _p, body) => {
          const req = body as { action: "create" | "bind"; projectId?: string; title?: string; webUrl?: string | null };
          if (req.action === "create") {
            boundCanvas = {
              projectId: "canvas-new-03",
              canvasId: "canvas-new-03",
              title: req.title || "新专属画布",
              webUrl: "https://dreamina.example.invalid/canvas/canvas-new-03",
            };
          } else {
            boundCanvas = {
              projectId: req.projectId || "canvas-02",
              canvasId: req.projectId || "canvas-02",
              title: req.title || "续集分镜画布",
              webUrl: req.webUrl ?? null,
            };
          }
          return okBody({ action: req.action, canvas: boundCanvas });
        },
      },
      {
        method: "POST",
        path: "/api/extensions/generation/libtv/credentials",
        respond: () => {
          view = {
            ...view,
            generationExtension: {
              ...(view.generationExtension ?? makeExtensionSettings()),
              libtvCredentialsConfigured: true,
            },
          };
          return okBody({ configured: true, view });
        },
      },
      {
        method: "POST",
        path: "/api/extensions/generation/libtv/test-connection",
        respond: () =>
          okBody({
            ok: true,
            message: "LibTV 接口连接正常，账号与画布校验通过。",
            projectsCount: 3,
          }),
      },
      {
        method: "POST",
        path: "/api/extensions/generation/libtv/credentials/clear",
        respond: () => {
          view = {
            ...view,
            generationExtension: {
              ...(view.generationExtension ?? makeExtensionSettings()),
              libtvCredentialsConfigured: false,
            },
          };
          return okBody({ configured: false, view });
        },
      },
    ]);
    installDesktopStub({ apiRequest: api, openExternalUrl });

    try {
      render(<SettingsPage />);
      const genTab = await screen.findByTestId("settings-tab-generation");
      expect(genTab).toHaveTextContent("生成扩展");
      fireEvent.click(genTab);

      // 默认关闭态：只显示一句简洁说明
      expect(await screen.findByTestId("settings-gen-ext-closed-note")).toHaveTextContent(
        "已关闭，不展示软件内生成入口",
      );
      expect(screen.queryByTestId("settings-provider-dreamina")).toBeNull();

      // 开启生成扩展 -> 广播变更事件并自动加载即梦状态与画布
      fireEvent.click(screen.getByTestId("settings-gen-ext-toggle"));
      await screen.findByTestId("settings-dreamina-panel");
      expect(extensionChangedSpy).toHaveBeenCalled();

      await waitFor(() =>
        expect(screen.getByTestId("settings-dreamina-install-info")).toHaveTextContent("已安装 · v1.4.2"),
      );
      await waitFor(() =>
        expect(screen.getByTestId("settings-dreamina-bound-canvas")).toHaveTextContent("旧画布一号"),
      );

      // 点击「打开网页画布」外链按钮 -> 必须先弹出外链二次确认弹窗再打开
      fireEvent.click(screen.getByTestId("settings-dreamina-open-canvas"));
      expect(openExternalUrl).not.toHaveBeenCalled();
      expect(await screen.findByTestId("about-external-link-dialog")).toBeInTheDocument();
      expect(screen.getByTestId("about-external-domain")).toHaveTextContent("dreamina.example.invalid");
      fireEvent.click(screen.getByTestId("about-external-confirm"));
      await waitFor(() =>
        expect(openExternalUrl).toHaveBeenCalledWith("https://dreamina.example.invalid/canvas/canvas-01"),
      );

      // 点击「浏览器授权登录」：调 start -> 弹出外链确认 -> 确认打开 -> wait -> 自动刷新已登录账号
      fireEvent.click(screen.getByTestId("settings-dreamina-login"));
      expect(await screen.findByTestId("about-external-link-dialog")).toBeInTheDocument();
      expect(screen.getByTestId("about-external-url")).toHaveTextContent(
        "https://dreamina.example.invalid/oauth?code=WXYZ-9988",
      );
      fireEvent.click(screen.getByTestId("about-external-confirm"));
      await waitFor(() =>
        expect(openExternalUrl).toHaveBeenCalledWith("https://dreamina.example.invalid/oauth?code=WXYZ-9988"),
      );
      await waitFor(() =>
        expect(screen.getByTestId("settings-dreamina-account-info")).toHaveTextContent("创作者小影"),
      );

      // 切换绑定已有画布
      fireEvent.change(screen.getByTestId("settings-dreamina-canvas-select"), {
        target: { value: "canvas-02" },
      });
      fireEvent.click(screen.getByTestId("settings-dreamina-bind-canvas"));
      await waitFor(() =>
        expect(screen.getByTestId("settings-dreamina-bound-canvas")).toHaveTextContent("续集分镜画布"),
      );

      // 切到 LibTV：保存凭据后清空输入框且不泄露明文、测试连接、清除凭据
      fireEvent.click(screen.getByTestId("settings-provider-libtv"));
      await screen.findByTestId("settings-libtv-panel");
      expect(screen.getByTestId("settings-libtv-cred-status")).toHaveTextContent("未配置");

      const secretSentinel = "libtv-secret-token-should-never-echo";
      const tokenInput = screen.getByTestId("settings-libtv-token-input") as HTMLInputElement;
      fireEvent.change(tokenInput, { target: { value: secretSentinel } });
      fireEvent.click(screen.getByTestId("settings-libtv-save-cred"));

      await waitFor(() =>
        expect(screen.getByTestId("settings-libtv-cred-status")).toHaveTextContent("已配置"),
      );
      expect(tokenInput.value).toBe("");
      expect(document.body.textContent ?? "").not.toContain(secretSentinel);

      fireEvent.click(screen.getByTestId("settings-libtv-test"));
      const testRes = await screen.findByTestId("settings-libtv-test-result");
      expect(testRes).toHaveAttribute("data-ok", "true");
      expect(testRes).toHaveTextContent("· 3 个画布");

      fireEvent.click(screen.getByTestId("settings-libtv-clear-cred"));
      await waitFor(() =>
        expect(screen.getByTestId("settings-libtv-cred-status")).toHaveTextContent("未配置"),
      );

      // 切到 Mock
      fireEvent.click(screen.getByTestId("settings-provider-mock"));
      const mockDesc = await screen.findByTestId("settings-mock-description");
      expect(mockDesc).toHaveTextContent("离线模拟生成并写入暗房，0 费用");
    } finally {
      window.removeEventListener(GENERATION_EXTENSION_CHANGED_EVENT, extensionChangedSpy);
    }
  });
});

describe("V6-M5 · 全局扩展挂载、先报价后确认闸门、取消零派发与暗房直达", () => {
  it("开启即梦扩展后插槽渲染动作按钮，点开自动报价，点取消零派发，点确认带授权与上限派发并支持跳转暗房", async () => {
    const dispatchBodies: unknown[] = [];
    const onDispatched = vi.fn();

    const api = routingApiRequest([
      {
        method: "GET",
        path: "/api/extensions/generation/status",
        respond: () =>
          okBody({
            mounted: true,
            available: true,
            providerId: "dreamina",
            displayName: "即梦（Dreamina）",
            statusMessage: "即梦已登录：创作者小影",
            authRequired: false,
            accountLabel: "创作者小影",
            cliVersion: "1.4.2",
            canvasId: "canvas-01",
            canvasWebUrl: "https://dreamina.example.invalid/canvas/canvas-01",
            dreaminaInstalled: true,
            dreaminaVersion: "1.4.2",
            dreaminaLoggedIn: true,
            dreaminaAccountLabel: "创作者小影",
            canvas: {
              projectId: "canvas-01",
              canvasId: "canvas-01",
              title: "主作品画布",
              webUrl: "https://dreamina.example.invalid/canvas/canvas-01",
            },
          }),
      },
      {
        method: "GET",
        path: "/api/extensions/generation/models?modality=image",
        respond: () =>
          okBody({
            mounted: true,
            providerId: "dreamina",
            modality: "image",
            items: [
              {
                key: "seedream_5.5",
                name: "即梦生图 Seedream 5.5",
                maxRefs: 6,
                modes: ["t2i", "i2i"],
                ratios: ["16:9", "9:16", "1:1"],
                resolutions: ["2K", "1K"],
                durations: [],
              },
            ],
            message: "已加载 1 个图像模型配置。",
          }),
      },
      {
        method: "POST",
        path: "/api/extensions/generation/quote",
        respond: () =>
          okBody({
            mounted: true,
            supported: true,
            quoteId: "dq_ui_test_001",
            estimatedCredits: 16,
            minimumCreditCeiling: 20,
            creditUnit: "积分",
            requiresConfirmation: true,
            draftNodeId: "node-draft-01",
            canvasId: "canvas-01",
            canvasWebUrl: "https://dreamina.example.invalid/canvas/canvas-01",
            mode: "i2i",
            model: "seedream_5.5",
            warnings: ["已挂载 1 张参考图，将自动映射为 {{Image 1}}"],
            message: "即梦权威报价：预计 16 积分（本次最多消耗上限 20 积分）。",
          }),
      },
      {
        method: "POST",
        path: "/api/extensions/generation/dispatch",
        respond: (_m, _p, body) => {
          dispatchBodies.push(body);
          return okBody({
            accepted: true,
            taskId: "task-dreamina-9001",
            providerId: "dreamina",
            canvasId: "canvas-01",
            canvasWebUrl: "https://dreamina.example.invalid/canvas/canvas-01",
            message: "生成任务已提交后台队列，完成后将自动下载并归档入暗房选片台。",
          });
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });

    render(
      <>
        <GenerationExtensionHost projectRoot={SUMMARY_FIXTURE.projectRoot} />
        <GenerationExtensionSlot
          slotId="step4-keyframe"
          modality="image"
          category="keyframe"
          targetId="shot-001"
          purpose="keyframe-01"
          title="镜头-001 清晨推门 · 关键帧 01"
          prompt="参考{{Image 1}}（林澈定妆参考），清晨推开木门。"
          aspect="16:9"
          references={[{ path: "assets/library/references/hero.png", label: "林澈定妆参考" }]}
          onDispatched={onDispatched}
        />
      </>,
    );

    const triggerBtn = await screen.findByTestId("gen-ext-trigger-step4-keyframe");
    expect(triggerBtn).toHaveTextContent("即梦生图");

    // 第一次点击：打开弹窗 -> 自动 quote -> 点取消，严禁调用 dispatch
    fireEvent.click(triggerBtn);
    expect(await screen.findByTestId("gen-ext-dispatch-modal")).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByTestId("gen-ext-quote-credits")).toHaveTextContent("预计消耗：16 积分"),
    );
    expect(screen.getByTestId("gen-ext-ref-list")).toHaveTextContent("林澈定妆参考");
    expect(api.calls("POST", "/api/extensions/generation/quote")).toBeGreaterThanOrEqual(1);

    fireEvent.click(screen.getByTestId("gen-ext-cancel-dispatch"));
    expect(screen.queryByTestId("gen-ext-dispatch-modal")).toBeNull();
    expect(api.calls("POST", "/api/extensions/generation/dispatch")).toBe(0);
    expect(dispatchBodies).toHaveLength(0);

    // 第二次点击：打开弹窗 -> 确认消耗并开始生成 -> 校验 authorized=true 与 approvedCreditCeiling
    fireEvent.click(triggerBtn);
    await waitFor(() =>
      expect(screen.getByTestId("gen-ext-confirm-dispatch")).not.toBeDisabled(),
    );
    fireEvent.click(screen.getByTestId("gen-ext-confirm-dispatch"));

    await screen.findByTestId("gen-ext-dispatch-success");
    expect(screen.getByTestId("gen-ext-dispatch-task-id")).toHaveTextContent("task-dreamina-9001");
    expect(onDispatched).toHaveBeenCalledTimes(1);
    expect(dispatchBodies).toHaveLength(1);
    expect(dispatchBodies[0]).toMatchObject({
      modality: "image",
      category: "keyframe",
      objectId: "shot-001",
      purpose: "keyframe-01",
      authorized: true,
      authorizedBy: "creator-ui",
      approvedCreditCeiling: 20,
      quoteId: "dq_ui_test_001",
      draftNodeId: "node-draft-01",
    });

    // 点击「前往暗房选片查看」跳转到 #/generation 并关闭弹窗
    fireEvent.click(screen.getByTestId("gen-ext-goto-darkroom"));
    expect(window.location.hash).toBe("#/generation");
    expect(screen.queryByTestId("gen-ext-dispatch-modal")).toBeNull();
  });

  it("即梦报价返回未登录时支持弹窗内一键浏览器授权并自动重算报价，保留已编辑提示词", async () => {
    let loggedIn = false;
    const openExternalUrl = vi.fn(async () => true);

    const api = routingApiRequest([
      {
        method: "GET",
        path: "/api/extensions/generation/status",
        respond: () =>
          okBody({
            mounted: true,
            available: loggedIn,
            providerId: "dreamina",
            displayName: "即梦（Dreamina）",
            statusMessage: loggedIn ? "即梦已登录" : "尚未登录即梦账号",
            authRequired: !loggedIn,
            dreaminaInstalled: true,
            dreaminaVersion: "1.4.2",
            dreaminaLoggedIn: loggedIn,
            dreaminaAccountLabel: loggedIn ? "创作者小影" : null,
            canvas: null,
          }),
      },
      {
        method: "GET",
        path: "/api/extensions/generation/models?modality=video",
        respond: () =>
          okBody({
            mounted: true,
            providerId: "dreamina",
            modality: "video",
            items: [
              {
                key: "seedance_2.5",
                name: "即梦视频 Seedance 2.5",
                maxRefs: 4,
                modes: ["t2v", "first_last_frame", "m2v"],
                ratios: ["16:9"],
                resolutions: ["720P", "1080P"],
                durations: [5, 10, 15],
              },
            ],
            message: "ok",
          }),
      },
      {
        method: "POST",
        path: "/api/extensions/generation/quote",
        respond: () => {
          if (!loggedIn) {
            return okBody({
              mounted: true,
              supported: false,
              estimatedCredits: 0,
              code: "generation-auth-expired",
              message: "即梦尚未登录，请先在浏览器完成授权。",
            });
          }
          return okBody({
            mounted: true,
            supported: true,
            estimatedCredits: 40,
            minimumCreditCeiling: 40,
            creditUnit: "积分",
            requiresConfirmation: true,
            draftNodeId: "node-video-draft-02",
            canvasId: "canvas-01",
            message: "即梦权威报价：预计 40 积分。",
          });
        },
      },
      {
        method: "POST",
        path: "/api/extensions/generation/dreamina/auth/start",
        respond: () =>
          okBody({
            status: "authorization_required",
            verificationUriComplete: "https://dreamina.example.invalid/oauth?code=AUTH-2026",
            userCode: "AUTH-2026",
            deviceCode: "dev-modal-01",
            message: "请完成授权",
          }),
      },
      {
        method: "POST",
        path: "/api/extensions/generation/dreamina/auth/wait",
        respond: () => {
          loggedIn = true;
          return okBody({ status: "logged_in", accountLabel: "创作者小影", message: "授权成功" });
        },
      },
    ]);
    installDesktopStub({ apiRequest: api, openExternalUrl });

    render(
      <>
        <GenerationExtensionHost projectRoot={SUMMARY_FIXTURE.projectRoot} />
        <GenerationExtensionSlot
          slotId="step5-video"
          modality="video"
          category="video"
          targetId="shot-001"
          purpose="视频"
          prompt="原始镜头提示词"
          duration={10}
        />
      </>,
    );

    const triggerBtn = await screen.findByTestId("gen-ext-trigger-step5-video");
    expect(triggerBtn).toHaveTextContent("即梦生视频");
    fireEvent.click(triggerBtn);

    // 初始未登录报价失败 -> 确认按钮禁用，弹窗内展示去授权按钮
    const authBtn = await screen.findByTestId("gen-ext-modal-dreamina-auth");
    expect(screen.getByTestId("gen-ext-confirm-dispatch")).toBeDisabled();

    // 用户编辑提示词
    const promptArea = screen.getByTestId("gen-ext-prompt-input") as HTMLTextAreaElement;
    fireEvent.change(promptArea, { target: { value: "精修后的镜头推轨视频提示词" } });

    // 点击弹窗内一键授权 -> 自动重算报价并保留精修提示词
    fireEvent.click(authBtn);
    await waitFor(() =>
      expect(screen.getByTestId("gen-ext-quote-credits")).toHaveTextContent("预计消耗：40 积分"),
    );
    expect(promptArea.value).toBe("精修后的镜头推轨视频提示词");
    expect(screen.getByTestId("gen-ext-confirm-dispatch")).not.toBeDisabled();
  });

  it("模拟模式（Mock）报价显示 0 积分，且生成扩展 CSS 严格守住 0.2.0 视觉红线", async () => {
    const cssPath = [
      path.resolve(process.cwd(), "src/ui/design/v5/generation-extension.css"),
      path.resolve(process.cwd(), "apps/desktop/src/ui/design/v5/generation-extension.css"),
    ].find((candidate) => existsSync(candidate));
    expect(cssPath).toBeDefined();
    const css = readFileSync(cssPath!, "utf8");
    expect(css).not.toMatch(/border-(?:left|inline-start)(?:-width)?:\s*[2-9]\d*px/iu);
    expect(css).not.toContain("backdrop-filter");
    expect(css).toMatch(/\.gen-ext-icon-btn\s*\{[^}]*border:\s*1px solid transparent;[^}]*background:\s*transparent;/su);
    expect(css).toMatch(/\.gen-ext-input,\s*\.gen-ext-select,\s*\.gen-ext-textarea\s*\{[^}]*border:\s*1px solid transparent;[^}]*background:\s*var\(--wb-input-bg\);/su);

    const api = routingApiRequest([
      {
        method: "GET",
        path: "/api/extensions/generation/status",
        respond: () =>
          okBody({
            mounted: true,
            available: true,
            providerId: "mock",
            displayName: "本地模拟平台（Mock）",
            statusMessage: "本地模拟生成扩展已就绪",
            dreaminaInstalled: false,
            dreaminaVersion: null,
            dreaminaLoggedIn: false,
            dreaminaAccountLabel: null,
            canvas: null,
          }),
      },
      {
        method: "GET",
        path: "/api/extensions/generation/models?modality=image",
        respond: () =>
          okBody({
            mounted: true,
            providerId: "mock",
            modality: "image",
            items: [
              {
                key: "lib-image-2.6-s",
                name: "模拟图像模型",
                maxRefs: 4,
                modes: ["t2i", "i2i"],
                ratios: ["16:9"],
                resolutions: ["2K"],
                durations: [],
              },
            ],
            message: "ok",
          }),
      },
      {
        method: "POST",
        path: "/api/extensions/generation/quote",
        respond: () =>
          okBody({
            mounted: true,
            supported: true,
            estimatedCredits: 0,
            minimumCreditCeiling: 0,
            creditUnit: "模拟点数",
            requiresConfirmation: true,
            message: "本地模拟平台生成不消耗真实积分。",
          }),
      },
    ]);
    installDesktopStub({ apiRequest: api });

    render(
      <>
        <GenerationExtensionHost projectRoot={SUMMARY_FIXTURE.projectRoot} />
        <GenerationExtensionSlot
          slotId="step2-setting"
          modality="image"
          category="character"
          targetId={CHR_1}
          purpose="foundation"
          prompt="林澈三视图"
        />
      </>,
    );

    const triggerBtn = await screen.findByTestId("gen-ext-trigger-step2-setting");
    expect(triggerBtn).toHaveTextContent("模拟生图");
    await act(async () => {
      fireEvent.click(triggerBtn);
    });
    await waitFor(() =>
      expect(screen.getByTestId("gen-ext-quote-credits")).toHaveTextContent("预计消耗：0 积分"),
    );
  });

  it("P0/P1-1/P1-3/P2-2 回归：暗房即梦账本实扣展示、候选实际模型优先展示、0 积分显式传 0 与脚本零 shell: true", async () => {
    // 1. P0 静态审计：v6-m5-verify.mjs 零 shell: true / 零 shell: / 零 .exec(
    const verifyScriptPath = [
      path.resolve(process.cwd(), "tests/ui/screenshots/v6-m5-verify.mjs"),
      path.resolve(process.cwd(), "apps/desktop/tests/ui/screenshots/v6-m5-verify.mjs"),
    ].find((candidate) => existsSync(candidate));
    expect(verifyScriptPath).toBeDefined();
    const verifyScript = readFileSync(verifyScriptPath!, "utf8");
    expect(verifyScript).not.toMatch(/\bshell\s*:/u);
    expect(verifyScript).not.toContain(".exec(");

    // 2. P1-3 & P2-2：暗房账本展示即梦徽标与实扣 24 点，详情优先展示候选实际生成模型 seedream_5.5
    setOpenSummary(SUMMARY_FIXTURE);
    const dreaminaApi = routingApiRequest(
      [
        {
          method: "GET",
          path: "/api/extensions/generation/status",
          respond: () =>
            okBody({
              mounted: true,
              available: true,
              providerId: "dreamina",
              displayName: "即梦（Dreamina）",
              statusMessage: "即梦已登录",
              dreaminaInstalled: true,
              dreaminaVersion: "1.5.4",
              dreaminaLoggedIn: true,
              dreaminaAccountLabel: "即梦创作者",
              canvas: null,
            }),
        },
        {
          method: "GET",
          path: "/api/generation/picking-queue",
          respond: () =>
            okBody({
              derivedAt: "2026-12-17T00:00:00.000Z",
              counts: { total: 1, unpicked: 1, setting: 0, keyframe: 1, video: 0, selected: 0, upstreamChanged: 0 },
              items: [
                {
                  entryKey: "keyframe:shot-001/keyframe-01",
                  identityKey: "keyframe:shot-001/keyframe-01",
                  kindGroup: "keyframe",
                  category: "keyframe",
                  categoryLabel: "关键帧",
                  objectId: "shot-001",
                  objectLabel: "镜头-001 · 关键帧 01",
                  purpose: "keyframe-01",
                  purposeLabel: "关键帧 01",
                  shotId: "shot-001",
                  displayName: "镜头-001 · 关键帧 01",
                  mediaType: "image",
                  model: "lib-image-2.6-s",
                  prompt: "雨夜长街",
                  references: [],
                  hasSelection: true,
                  allReady: false,
                  needsPick: true,
                  upstreamChanged: false,
                  selectedCandidate: {
                    version: 2,
                    candidate: 1,
                    fileName: "shot-001_kf01_v2_c1.png",
                    relativePath: "04_图片提示词/_媒体/shot-001_kf01_v2_c1.png",
                  },
                  candidates: [
                    {
                      version: 1,
                      candidate: 1,
                      fileName: "shot-001_kf01_v1_c1.png",
                      relativePath: "04_图片提示词/_媒体/shot-001_kf01_v1_c1.png",
                      fileFound: true,
                      selected: false,
                      primary: false,
                      humanState: "waiting",
                      humanStateLabel: "待审核",
                      reviewStatusLabel: "未审",
                      platformStatus: "completed",
                      downloadStatus: "downloaded",
                    },
                    {
                      version: 2,
                      candidate: 1,
                      fileName: "shot-001_kf01_v2_c1.png",
                      relativePath: "04_图片提示词/_媒体/shot-001_kf01_v2_c1.png",
                      fileFound: true,
                      selected: true,
                      primary: true,
                      humanState: "waiting",
                      humanStateLabel: "待审核",
                      reviewStatusLabel: "未审",
                      platformStatus: "completed",
                      downloadStatus: "downloaded",
                      model: "seedream_5.5",
                    },
                  ],
                  jumpRoute: "images",
                  jumpParams: { shot: "shot-001" },
                },
              ],
            }),
        },
        { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [] }) },
        {
          method: "GET",
          path: "/api/generation/ledger",
          respond: () =>
            okBody({
              costKind: "real",
              estimatedAmount: 24,
              actualCreditsTotal: 24,
              realActualCreditsTotal: 24,
              simulatedAmountTotal: 0,
              rows: [
                {
                  taskId: "task-dreamina-ledger-1",
                  batchId: "ext-001",
                  snapshotFingerprint: "a".repeat(64),
                  objectId: "shot-001",
                  category: "keyframe",
                  authorizedBy: "creator-ui",
                  platform: "dreamina",
                  model: "seedream_5.5",
                  status: "succeeded",
                  costKind: "real",
                  estimatedAmount: 24,
                  simulatedAmount: 0,
                  actualCredits: 24,
                  settlement: "actual",
                  at: "2026-12-17T00:00:00.000Z",
                },
              ],
              summary: {
                count: 1,
                estimatedAmount: 24,
                simulatedAmount: 0,
                actualCredits: 24,
                actualCreditsTotal: 24,
                realEstimatedAmount: 24,
                realActualCreditsTotal: 24,
                simulatedEstimatedAmount: 0,
                unknownCount: 0,
              },
              byShot: {},
              byType: {},
            }),
        },
      ],
      () => okBody({}),
    );
    installDesktopStub({ apiRequest: dreaminaApi });

    render(<GenerationPage />);
    // 默认选中 v2（实际模型 seedream_5.5），详情优先展示 seedream_5.5 而非对象默认 lib-image-2.6-s
    await waitFor(() => expect(screen.getByTestId("gen-detail-model")).toHaveTextContent("seedream_5.5"));

    // 切到 v1（无批次模型记录），回落对象默认模型 lib-image-2.6-s
    const v1Tile = screen.getByTestId("gen-filmstrip-1-1");
    fireEvent.click(v1Tile.querySelector("button")!);
    await waitFor(() => expect(screen.getByTestId("gen-detail-model")).toHaveTextContent("lib-image-2.6-s"));

    // 切换到账本页签：校验即梦徽标与实扣 24 点，绝不显示模拟/不扣费文案
    fireEvent.click(screen.getByTestId("gen-inspector-tab-ledger"));
    const actualTotal = await screen.findByTestId("ledger-actual-total");
    expect(actualTotal).toHaveTextContent("24 点");
    const ledgerRow = await screen.findByTestId("gen-ledger-row-task-dreamina-ledger-1");
    expect(ledgerRow).toHaveTextContent("即梦");
    expect(ledgerRow).toHaveTextContent("实扣 24 点");
    expect(ledgerRow.textContent ?? "").not.toContain("模拟");
    expect(screen.getByTestId("gen-ledger-actual-col").textContent ?? "").not.toContain("本地测试模式不扣费");

    // 3. P1-1 UI：0 积分即梦报价时前端显式传出 approvedCreditCeiling: 0 与 draftNodeId
    cleanup();
    const zeroDispatchBodies: unknown[] = [];
    const zeroQuoteApi = routingApiRequest([
      {
        method: "GET",
        path: "/api/extensions/generation/status",
        respond: () =>
          okBody({
            mounted: true,
            available: true,
            providerId: "dreamina",
            displayName: "即梦（Dreamina）",
            statusMessage: "即梦已登录",
            dreaminaInstalled: true,
            dreaminaVersion: "1.5.4",
            dreaminaLoggedIn: true,
            dreaminaAccountLabel: "即梦创作者",
            canvas: null,
          }),
      },
      {
        method: "GET",
        path: "/api/extensions/generation/models?modality=image",
        respond: () =>
          okBody({
            mounted: true,
            providerId: "dreamina",
            modality: "image",
            items: [{ key: "seedream_5.5", name: "Seedream 5.5", maxRefs: 6, modes: ["t2i"], ratios: ["16:9"], resolutions: ["2K"], durations: [] }],
            message: "ok",
          }),
      },
      {
        method: "POST",
        path: "/api/extensions/generation/quote",
        respond: () =>
          okBody({
            mounted: true,
            supported: true,
            estimatedCredits: 0,
            minimumCreditCeiling: 0,
            creditUnit: "积分",
            requiresConfirmation: false,
            draftNodeId: "node-free-01",
            canvasId: "canvas-01",
            message: "即梦限时免积分活动：0 积分。",
          }),
      },
      {
        method: "POST",
        path: "/api/extensions/generation/dispatch",
        respond: (_m, _p, body) => {
          zeroDispatchBodies.push(body);
          return okBody({ accepted: true, taskId: "task-free-01", providerId: "dreamina", message: "已提交" });
        },
      },
    ]);
    installDesktopStub({ apiRequest: zeroQuoteApi });
    render(
      <>
        <GenerationExtensionHost projectRoot={SUMMARY_FIXTURE.projectRoot} />
        <GenerationExtensionSlot
          slotId="step4-keyframe"
          modality="image"
          category="keyframe"
          targetId="shot-001"
          purpose="keyframe-01"
          prompt="限时零积分测试"
        />
      </>,
    );
    fireEvent.click(await screen.findByTestId("gen-ext-trigger-step4-keyframe"));
    await waitFor(() => expect(screen.getByTestId("gen-ext-confirm-dispatch")).not.toBeDisabled());
    fireEvent.click(screen.getByTestId("gen-ext-confirm-dispatch"));
    await screen.findByTestId("gen-ext-dispatch-success");
    expect(zeroDispatchBodies).toHaveLength(1);
    expect(zeroDispatchBodies[0]).toMatchObject({
      approvedCreditCeiling: 0,
      draftNodeId: "node-free-01",
      authorized: true,
    });
  });
});
