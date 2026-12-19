// @vitest-environment jsdom
// V6 Goal Audit Round 2 R2-C 专项回归测试：
// 覆盖 D1-01, D1-02, D1-09, D1-10, D3-03, D3-08, D3-09, D3-14, D4-01, D4-02, D4-03, D4-04。
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { App } from "../../src/ui/app.js";
import { GenerationDispatchModal } from "../../src/ui/components/extensions/generation-dispatch-modal.js";
import { peekPendingRefJump, setPendingRefJump } from "../../src/ui/components/ui/ref-pulse.js";
import { WriteModeBadge } from "../../src/ui/components/workspace/write-mode-notice.js";
import { desktopClient } from "../../src/ui/lib/api-client.js";
import { consumeGenerationHandoff, setGenerationHandoff } from "../../src/ui/lib/darkroom-client.js";
import { cancelDreaminaAuth } from "../../src/ui/lib/generation-extension-client.js";
import { hasOpenModalDialog, isImeComposing } from "../../src/ui/lib/keyboard-guards.js";
import { mediaFileUrl, projectMediaScopeToken } from "../../src/ui/lib/media-files.js";
import { consumeSettingEntityHandoff, setSettingEntityHandoff } from "../../src/ui/lib/overview-generation-client.js";
import { normalizeSpeakerName, parseScriptDocument } from "../../src/ui/lib/script-document.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import {
  invalidateReviewBadgeCache,
  useShellStatus,
} from "../../src/ui/lib/shell-status.js";
import type { AppSettingsView, GenerationExtensionSettings } from "../../src/ui/lib/types.js";
import { OpenProjectPage } from "../../src/ui/pages/open-project-page.js";
import { OverviewPage } from "../../src/ui/pages/overview-page.js";
import { SettingsPage } from "../../src/ui/pages/settings-page.js";
import { ImagesWorkspace } from "../../src/ui/pages/steps/images-workspace.js";
import { ScriptWorkspace } from "../../src/ui/pages/steps/script-workspace.js";
import { StoryboardWorkspace } from "../../src/ui/pages/steps/storyboard-workspace.js";
import { VideosWorkspace } from "../../src/ui/pages/steps/videos-workspace.js";
import {
  SUMMARY_FIXTURE,
  errorBody,
  installDesktopStub,
  mediaBody,
  okBody,
  overviewBody,
  resetUiState,
  routingApiRequest,
} from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

const SHA_1 = "a".repeat(64);
const SHA_2 = "b".repeat(64);
const ORIGINAL_RESIZE_OBSERVER = globalThis.ResizeObserver;
const ORIGINAL_MATCH_MEDIA = window.matchMedia;

function mockNarrowViewport(width = 760): void {
  globalThis.ResizeObserver = class MockNarrowResizeObserver {
    private readonly cb: ResizeObserverCallback;
    constructor(cb: ResizeObserverCallback) {
      this.cb = cb;
    }
    observe(target: Element) {
      this.cb(
        [{ target, contentRect: { width } as DOMRectReadOnly } as ResizeObserverEntry],
        this as unknown as ResizeObserver,
      );
    }
    unobserve() {}
    disconnect() {}
  };
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  window.matchMedia = vi.fn((query: string) => {
    const maxMatch = query.match(/max-width:\s*(\d+)px/u);
    const matches = maxMatch ? width <= Number(maxMatch[1]) : false;
    return {
      matches,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(() => false),
    } as unknown as MediaQueryList;
  });
}

function makeExtensionSettings(overrides: Partial<GenerationExtensionSettings> = {}): GenerationExtensionSettings {
  return {
    enabled: true,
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

function makeSettingsView(
  writeModeValue: "readonly" | "approval" | "direct" = "approval",
  extOverrides: Partial<GenerationExtensionSettings> = {},
): AppSettingsView {
  return {
    writeMode: {
      value: writeModeValue,
      source: "settings",
      envVar: "AVW_DESKTOP_WRITE_MODE",
      envValue: null,
      note: writeModeValue === "readonly" ? "只读档" : "审批档",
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

function makeStep4View(overrides: Record<string, unknown> = {}) {
  return {
    projectRoot: SUMMARY_FIXTURE.projectRoot,
    aspectRatio: "16:9",
    styleMode: "text",
    workflowProfile: "standard",
    keyframeMode: "full",
    libraryItems: [
      {
        id: "ref-001",
        fileName: "linche.png",
        relativePath: "assets/library/linche.png",
        sha256: SHA_1,
        intent: "character",
        strength: "balanced",
        crops: [],
        creatorView: { title: "林澈三视图", originLabel: "外部", intentLabel: "人物", strengthLabel: "均衡", usageSummary: "已用" },
      },
    ],
    shots: [
      {
        shotId: "shot-001",
        sceneId: "scene-001",
        sceneName: "清晨",
        groupId: "group-001",
        groupName: "开场组",
        displayName: "开场推门",
        shotNumberLabel: "01",
        activeKeyframeId: "keyframe-01",
        isOverridden: false,
        recheckReasons: [],
        keyframes: [
          {
            id: "keyframe-01",
            no: "01",
            segmentNumber: 1,
            moment: "推门瞬间",
            relPath: "04_图片提示词/shot-001/keyframe-01.md",
            modelKey: "lib-image-2.6-s",
            platform: "gpt-image-2",
            modeType: "image2image",
            params: { ratio: "auto", resolution: "2K", count: 1 },
            avoidMode: "override",
            avoidTerms: ["现代文字", "水印"],
            avoidTermsEn: ["text", "watermark"],
            projectDefaultAvoidTerms: ["水印"],
            leadText: "参考 {{Image 1}}。",
            visualBody: "主体 {{Image 1}} 推开木门。",
            assembledPrompt: "参考 {{Image 1}}。\n\n主体 {{Image 1}} 推开木门。\n\n避免：现代文字、水印。",
            syncState: "auto",
            isOverridden: false,
            shotSize: "中景",
            camera: "平视",
            referenceOrder: [
              { id: "ref-001", referenceId: "ref-001", path: "assets/library/linche.png", sha256: SHA_1, title: "林澈三视图", intent: "character", strength: "balanced" },
            ],
            unlinkedRefs: [],
            warnings: [],
            recheckReasons: [],
            candidates: [],
          },
        ],
      },
    ],
    ...overrides,
  };
}

function makeStep5View(overrides: Record<string, unknown> = {}) {
  return {
    projectRoot: SUMMARY_FIXTURE.projectRoot,
    aspectRatio: "16:9",
    workflowProfile: "standard",
    keyframeMode: "full",
    maxShotSeconds: 15,
    libraryItems: [
      {
        id: "ref-001",
        fileName: "linche.png",
        relativePath: "assets/library/linche.png",
        sha256: SHA_1,
        intent: "character",
        strength: "balanced",
        crops: [],
        creatorView: { title: "林澈三视图", originLabel: "外部", intentLabel: "人物", strengthLabel: "均衡", usageSummary: "已用" },
      },
    ],
    shots: [
      {
        shotId: "shot-001",
        sceneId: "scene-001",
        sceneName: "清晨",
        groupId: "group-001",
        groupName: "开场组",
        displayName: "开场推门",
        shotNumberLabel: "01",
        relPath: "05_视频提示词/shot-001.md",
        modelKey: "seedance-2.5",
        modeType: "mixed2video",
        isFrames2Video: false,
        params: { ratio: "auto", duration: 5 },
        includeSegmentDuration: false,
        styleLimitMode: "override",
        styleLimit: "电影自然光",
        projectDefaultStyleLimit: "写实胶片",
        soundConstraints: { keepAmbient: true, noMusic: true, noSubtitle: true },
        tailStyle: "电影自然光。 保留环境声、无配乐、无字幕。",
        leadBinding: "人物参考 {{Mixed 1}}。",
        overviewTask: "基于 {{Mixed 1}} 推门进入。",
        segments: [
          {
            storyboardId: "sb-1",
            number: 1,
            shotSize: "中景",
            movementType: "推",
            camera: "平视",
            movement: "缓推",
            sound: "风声",
            durationSeconds: 5,
            rawText: "{{Mixed 1}} 缓步推开木门。",
          },
        ],
        assembledPrompt:
          "人物参考 {{Mixed 1}}。\n\n基于 {{Mixed 1}} 推门进入。\n\n{{Mixed 1}} 缓步推开木门。\n\n电影自然光。 保留环境声、无配乐、无字幕。",
        syncState: "auto",
        isOverridden: false,
        targetDurationSeconds: 5,
        effectiveGenDurationSeconds: 5,
        durationDeltaSeconds: 0,
        proportionalDurations: [5],
        keyframeGate: { passed: true, total: 1, unreviewedKeyframeIds: [], message: "" },
        referenceOrder: [
          { id: "ref-001", referenceId: "ref-001", path: "assets/library/linche.png", sha256: SHA_1, title: "林澈三视图", intent: "character", strength: "balanced" },
        ],
        unlinkedRefs: [],
        warnings: [],
        soundConflicts: [],
        recheckReasons: [],
        candidates: [],
      },
    ],
    ...overrides,
  };
}

function makeStoryboardReviewView() {
  return {
    workflowProfile: "standard",
    keyframeMode: "full",
    shotCount: 1,
    videoModelLimit: {
      model: "seedance-15s",
      resolvedModel: "seedance-15s",
      displayName: "测试15s模型",
      maxSeconds: 15,
      maxShotSeconds: 15,
    },
    declaredSettings: [],
    scenes: [
      {
        sceneId: "scene-001",
        name: "场-01 早市",
        groups: [
          {
            groupId: "group-001",
            name: "开场组",
            shots: [
              {
                shotId: "shot-001",
                sceneId: "scene-001",
                groupId: "group-001",
                name: "开场推门",
                title: "镜头 001：开场推门",
                shotNumberLabel: "01",
                status: "pending",
                summaryRelPath: "内容/场-001/镜头组-001/镜头-001/00_镜头概述.md",
                summarySha256: SHA_1,
                sceneOverviewRelPath: "内容/场-001/00_场总览.md",
                sceneOverviewSha256: SHA_1,
                groupOverviewRelPath: "内容/场-001/镜头组-001/00_镜头组总览.md",
                groupOverviewSha256: SHA_1,
                introduction: "初始介绍",
                script: null,
                duration: { total: 6, limit: 30, overBy: 0 },
                referenceCategories: [
                  {
                    category: "character",
                    label: "人物",
                    matchedCount: 1,
                    items: [
                      {
                        identityKey: "character:chr-1/foundation",
                        category: "character",
                        categoryLabel: "人物",
                        displayName: "沈安",
                        objectId: "chr-1",
                        version: 1,
                        candidate: 1,
                        fileName: "shen-an.png",
                        selected: true,
                        fileFound: true,
                        humanState: "accepted",
                        stateLabel: "已审可用",
                        absolutePath: `${SUMMARY_FIXTURE.projectRoot}/assets/shen-an.png`,
                        matched: true,
                        referenceToken: "@沈安三视图",
                      },
                    ],
                  },
                ],
                referenceTokens: ["@沈安三视图"],
                settingReferences: [],
                videoStatus: { label: "待同步", tone: "muted" },
                segments: [
                  {
                    relPath: "内容/场-001/镜头组-001/镜头-001/分镜-01.md",
                    sha256: SHA_1,
                    number: 1,
                    durationSeconds: 6,
                    fields: { shotSize: "中景", camera: "平视", action: "推门", movementType: "固定", movement: "", sound: "风声" },
                    notes: [],
                    keyframes: [{ id: "keyframe-02", number: 2, prompt: "图片提示词正文", copyablePrompt: "可复制图片提示词" }],
                    candidateKeyframe: "keyframe-02",
                    candidates: [
                      {
                        identityKey: "kf:shot-001/keyframe-02",
                        version: 1,
                        candidate: 1,
                        fileName: "raw-secret-frame.png",
                        absolutePath: `${SUMMARY_FIXTURE.projectRoot}/assets/raw-secret-frame.png`,
                        fileFound: true,
                        selected: false,
                        humanState: "waiting",
                        humanStateLabel: "待看",
                        reviewStatusLabel: "待定",
                        matchedKeyframe: "keyframe-02",
                      },
                    ],
                    videoPrompt: null,
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  };
}

describe("V6 Goal Audit Round 2 R2-C 专项回归", () => {
  beforeEach(() => {
    installZeroExternalProbe();
    resetUiState();
    invalidateReviewBadgeCache();
    setOpenSummary(SUMMARY_FIXTURE);
  });

  afterEach(() => {
    globalThis.ResizeObserver = ORIGINAL_RESIZE_OBSERVER;
    window.matchMedia = ORIGINAL_MATCH_MEDIA;
    window.location.hash = "";
    try {
      expectNoExternalCalls();
    } finally {
      restoreZeroExternalProbe();
      cleanup();
      resetUiState();
      invalidateReviewBadgeCache();
    }
  });

  it("D1-01 (P0): Step 4 & Step 5 已保存的手改锁定正文绝不被首键结构化修改抹掉，显式「刷新预览」才解锁；纯结构化保存仍正常重拼", async () => {
    // 1) Step 4: 手改完整正文 -> 保存进入 manual-locked -> 再改视觉正文 -> 必须保护手改正文
    const view4 = makeStep4View();
    const customStep4Prompt = "创作者手工精修终稿：保留 {{Image 1}} 侧逆光剪影，镜头微颤。";
    const step4SavedPayloads: Array<Record<string, unknown>> = [];
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody(view4) },
        {
          method: "POST",
          path: "/api/project/prompts/step4/save",
          respond: (_m, _p, body) => {
            const b = body as Record<string, unknown>;
            step4SavedPayloads.push(b);
            const kf = view4.shots[0]!.keyframes[0]!;
            return okBody({
              keyframe: {
                ...kf,
                syncState: "manual-locked",
                leadText: String(b.leadText ?? kf.leadText),
                visualBody: String(b.visualBody ?? kf.visualBody),
                assembledPrompt: String(b.assembledPrompt ?? kf.assembledPrompt),
              },
              snapshotRelPath: ".avw/snapshots/s4.json",
            });
          },
        },
        {
          method: "POST",
          path: "/api/project/prompts/step4/preview",
          respond: (_m, _p, body) => {
            const b = body as { visualBody?: string; leadText?: string };
            const kf = view4.shots[0]!.keyframes[0]!;
            return okBody({
              ...kf,
              syncState: "manual-locked",
              leadText: b.leadText ?? kf.leadText,
              visualBody: b.visualBody ?? kf.visualBody,
              assembledPrompt: `${b.leadText ?? kf.leadText}\n\n${b.visualBody ?? kf.visualBody}\n\n避免：现代文字、水印。`,
            });
          },
        },
      ]),
    });

    const s4 = render(<ImagesWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    expect(await screen.findByTestId("images-workspace")).toBeInTheDocument();

    fireEvent.change(screen.getByTestId("step4-assembled-prompt"), { target: { value: customStep4Prompt } });
    fireEvent.click(screen.getByTestId("step4-save-btn"));
    await waitFor(() => expect(step4SavedPayloads).toHaveLength(1));
    expect(screen.getByTestId("step4-manual-lock-notice")).toBeInTheDocument();

    // 保存后已落盘为 diverged manual-locked，编辑结构化字段绝不能静默覆写手改正文
    fireEvent.change(screen.getByTestId("step4-visual-body-input"), { target: { value: "结构化改写：雨夜撑伞" } });
    expect((screen.getByTestId("step4-assembled-prompt") as HTMLTextAreaElement).value).toBe(customStep4Prompt);
    expect(screen.getByTestId("step4-manual-lock-notice")).toBeInTheDocument();

    // 显式点击「刷新预览」才解除手动锁定并按结构化字段重拼
    fireEvent.click(screen.getByTestId("step4-reassemble-preview"));
    await waitFor(() =>
      expect((screen.getByTestId("step4-assembled-prompt") as HTMLTextAreaElement).value).toContain("结构化改写：雨夜撑伞"),
    );
    expect(screen.queryByTestId("step4-manual-lock-notice")).not.toBeInTheDocument();
    s4.unmount();

    // 2) Step 5: 手改完整正文 -> 保存进入 manual-locked -> 再改概述与声音开关 -> 必须保护手改正文
    const view5 = makeStep5View();
    const customStep5Prompt = "创作者手工定稿视频指令：慢速拉远，保留木门吱呀声。";
    const step5SavedPayloads: Array<Record<string, unknown>> = [];
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        { method: "GET", path: "/api/project/prompts/step5", respond: () => okBody(view5) },
        {
          method: "POST",
          path: "/api/project/prompts/step5/save",
          respond: (_m, _p, body) => {
            const b = body as Record<string, unknown>;
            step5SavedPayloads.push(b);
            const shot = view5.shots[0]!;
            return okBody({
              shot: {
                ...shot,
                syncState: "manual-locked",
                overviewTask: String(b.overviewTask ?? shot.overviewTask),
                assembledPrompt: String(b.assembledPrompt ?? shot.assembledPrompt),
              },
              snapshotRelPath: ".avw/snapshots/s5.json",
            });
          },
        },
        {
          method: "POST",
          path: "/api/project/prompts/step5/preview",
          respond: (_m, _p, body) => {
            const b = body as { overviewTask?: string; manualEdit?: boolean; assembledPrompt?: string };
            const shot = view5.shots[0]!;
            return okBody({
              ...shot,
              syncState: "manual-locked",
              overviewTask: b.overviewTask ?? shot.overviewTask,
              assembledPrompt: b.manualEdit
                ? (b.assembledPrompt ?? customStep5Prompt)
                : `人物参考 {{Mixed 1}}。\n\n${b.overviewTask ?? shot.overviewTask}\n\n{{Mixed 1}} 缓步推开木门。\n\n电影自然光。 保留环境声、无配乐、无字幕。`,
            });
          },
        },
      ]),
    });

    const s5 = render(<VideosWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    expect(await screen.findByTestId("videos-workspace")).toBeInTheDocument();

    fireEvent.change(screen.getByTestId("step5-assembled-prompt"), { target: { value: customStep5Prompt } });
    fireEvent.click(screen.getByTestId("step5-save-btn"));
    await waitFor(() => expect(step5SavedPayloads).toHaveLength(1));
    expect(screen.getByTestId("step5-manual-lock-notice")).toBeInTheDocument();

    fireEvent.change(screen.getByTestId("step5-overview-input"), { target: { value: "结构化概述：快步冲出雨巷" } });
    fireEvent.click(screen.getByTestId("step5-sound-noMusic"));
    expect((screen.getByTestId("step5-assembled-prompt") as HTMLTextAreaElement).value).toBe(customStep5Prompt);
    expect(screen.getByTestId("step5-manual-lock-notice")).toBeInTheDocument();

    // 点击「刷新预览」后显式重拼
    fireEvent.click(screen.getByRole("button", { name: "刷新预览" }));
    await waitFor(() =>
      expect((screen.getByTestId("step5-assembled-prompt") as HTMLTextAreaElement).value).toContain("结构化概述：快步冲出雨巷"),
    );
    expect(screen.queryByTestId("step5-manual-lock-notice")).not.toBeInTheDocument();
    s5.unmount();
  });

  it("D1-02 (P0): mediaFileUrl 注入稳定项目隔离 ?v=p<hash8> 防止跨项目 MemoryCache 串图，并安全组合/截断 cacheKey", () => {
    const urlA = mediaFileUrl("assets/library/hero.png", "E:/workspace/project-alpha");
    const urlB = mediaFileUrl("assets/library/hero.png", "E:/workspace/project-beta");
    expect(urlA).toMatch(/^avw-media:\/\/project\/assets\/library\/hero\.png\?v=p[0-9a-f]{8}$/u);
    expect(urlB).toMatch(/^avw-media:\/\/project\/assets\/library\/hero\.png\?v=p[0-9a-f]{8}$/u);
    expect(urlA).not.toBe(urlB);

    // Windows 反斜杠、尾斜杠与大小写归一后必须命中同一哈希
    const urlAWin = mediaFileUrl("assets/library/hero.png", "e:\\WORKSPACE\\Project-Alpha\\");
    expect(urlAWin).toBe(urlA);

    // 传入合法 cacheKey 时按 p<hash8>_<cacheKey> 拼接，超长自动截断到 <= 64 字符且符合安全字符集
    const tokenA = projectMediaScopeToken("E:/workspace/project-alpha");
    expect(tokenA).toMatch(/^p[0-9a-f]{8}$/u);
    const withKey = mediaFileUrl("assets/library/hero.png", "E:/workspace/project-alpha", { cacheKey: "rev_42" });
    expect(withKey).toBe(`avw-media://project/assets/library/hero.png?v=${tokenA}_rev_42`);

    const longKey = "a".repeat(64);
    const withLongKey = mediaFileUrl("assets/library/hero.png", "E:/workspace/project-alpha", { cacheKey: longKey });
    const parsedV = new URL(withLongKey).searchParams.get("v") ?? "";
    expect(parsedV.startsWith(`${tokenA}_`)).toBe(true);
    expect(parsedV.length).toBeLessThanOrEqual(64);
    expect(parsedV).toMatch(/^[A-Za-z0-9._-]{1,64}$/u);
    expect(parsedV).not.toContain("..");

    // 非法 cacheKey 被过滤但项目隔离令牌仍保留
    const withBadKey = mediaFileUrl("assets/library/hero.png", "E:/workspace/project-alpha", { cacheKey: "../bad/key" });
    expect(withBadKey).toBe(urlA);

    // 未显式传 projectRoot 时自动读取 session-store 当前项目根路径
    setOpenSummary({ ...SUMMARY_FIXTURE, projectRoot: "E:/workspace/session-one" });
    const fromSessionOne = mediaFileUrl("assets/library/hero.png");
    setOpenSummary({ ...SUMMARY_FIXTURE, projectRoot: "E:/workspace/session-two" });
    const fromSessionTwo = mediaFileUrl("assets/library/hero.png");
    expect(fromSessionOne).not.toBe(fromSessionTwo);
  });

  it("D1-09 (P2): Step 5 & Step 4 窄窗点击添加参考展开 refs 区并滚入选择器，右栏抽屉提供独立关闭图标按钮", async () => {
    mockNarrowViewport(760);
    const rafOriginal = window.requestAnimationFrame;
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    }) as typeof window.requestAnimationFrame;

    try {
      // Step 5
      installDesktopStub({
        apiRequest: routingApiRequest([
          { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
          { method: "GET", path: "/api/project/prompts/step5", respond: () => okBody(makeStep5View()) },
        ]),
      });
      const v5 = render(<VideosWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
      expect(await screen.findByTestId("videos-workspace")).toBeInTheDocument();

      // 先折叠右栏「参考」区
      const refsToggle5 = screen.getByRole("button", { name: /^参考/ });
      fireEvent.click(refsToggle5);
      expect(refsToggle5).toHaveAttribute("aria-expanded", "false");

      // 点工具区「加参考」-> 打开右抽屉 + 展开 refs + 滚入选择器
      fireEvent.click(screen.getByRole("button", { name: "加参考" }));
      expect(screen.getByTestId("step5-right-pane").className).toContain("is-drawer-open");
      expect(refsToggle5).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByTestId("step5-library-picker")).toBeInTheDocument();
      expect(scrollSpy).toHaveBeenCalledWith({ block: "nearest" });

      // 点右栏 panel-head 的窄窗关闭按钮
      const closeBtn5 = screen.getByTestId("step5-right-drawer-close");
      fireEvent.click(closeBtn5);
      expect(screen.getByTestId("step5-right-pane").className).not.toContain("is-drawer-open");
      v5.unmount();

      // Step 4 对称检查
      scrollSpy.mockClear();
      installDesktopStub({
        apiRequest: routingApiRequest([
          { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
          { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody(makeStep4View()) },
        ]),
      });
      const v4 = render(<ImagesWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
      expect(await screen.findByTestId("images-workspace")).toBeInTheDocument();

      fireEvent.click(screen.getByTestId("images-right-toggle"));
      expect(screen.getByTestId("step4-right-pane").className).toContain("is-drawer-open");
      const refsToggle4 = screen.getByRole("button", { name: /^参考/ });
      fireEvent.click(refsToggle4);
      expect(refsToggle4).toHaveAttribute("aria-expanded", "false");

      fireEvent.click(screen.getByRole("button", { name: "从库添加" }));
      expect(refsToggle4).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByTestId("step4-library-picker")).toBeInTheDocument();
      expect(scrollSpy).toHaveBeenCalledWith({ block: "nearest" });

      fireEvent.click(screen.getByTestId("step4-right-drawer-close"));
      expect(screen.getByTestId("step4-right-pane").className).not.toContain("is-drawer-open");
      v4.unmount();
    } finally {
      window.requestAnimationFrame = rafOriginal;
    }
  });

  it("D1-10 (P2): 剧本解析支持说话人尾部括号修饰且去重计角色数；Step 3 分镜控制行容器断点提升至 980px", async () => {
    expect(normalizeSpeakerName("阿汐（轻声）")).toBe("阿汐");
    expect(normalizeSpeakerName("阿汐(微笑)")).toBe("阿汐");
    const md = [
      "# 第一集",
      "",
      "## 主要人物",
      "- 阿汐：修伞匠",
      "",
      "## 第 1 场 雨巷",
      "",
      "阿汐（轻声）：快走，雨要大了。",
      "",
      "阿汐（微笑）：伞在这儿。",
      "",
      "阿汐(低声):别回头。",
    ].join("\n");
    const parsed = parseScriptDocument(md);
    expect(parsed.scenes).toHaveLength(1);
    const dialogues = parsed.scenes[0]!.paragraphs.filter((p) => p.kind === "dialogue");
    expect(dialogues).toHaveLength(3);
    expect(dialogues[0]!.speaker).toBe("阿汐（轻声）");
    expect(dialogues[1]!.speaker).toBe("阿汐（微笑）");

    // ScriptWorkspace 头部统计按去括号后的角色名去重计数为「1 场 · 1 人」
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        { method: "GET", path: "/api/drafts", respond: () => okBody({ schemaVersion: 1, revision: 0, updatedAt: "", drafts: [] }) },
        { method: "GET", path: /^\/api\/project\/documents\?step=storyboard/u, respond: () => okBody({ documents: [] }) },
        { method: "GET", path: "/api/project/storyboard", respond: () => okBody({ scenes: [], shotCount: 0, segmentCount: 0, overallPending: 0, warnings: [], generatedAt: "" }) },
      ]),
    });
    render(
      <ScriptWorkspace
        projectRoot={SUMMARY_FIXTURE.projectRoot}
        documents={[{ id: "01_概念策划/剧本.md", relPath: "01_概念策划/剧本.md", title: "剧本", content: md }]}
      />,
    );
    expect(await screen.findByTestId("script-stats")).toHaveTextContent("1 场 · 1 人");

    // 静态检查 views-steps13.css 的 @container workspace 断点已升至 980px
    const cssPath = [
      path.resolve(process.cwd(), "src/ui/design/v5/views-steps13.css"),
      path.resolve(process.cwd(), "apps/desktop/src/ui/design/v5/views-steps13.css"),
    ].find((candidate) => existsSync(candidate));
    expect(cssPath).toBeDefined();
    const cssText = readFileSync(cssPath!, "utf8");
    expect(cssText).toContain("@container workspace (inline-size < 980px)");
  });

  it("D3-03 & D3-09 (P1): LibTV 仅发送合法枚举且切换模型自动对等收敛；派发失败或被拒自动清空过期报价防撞 409", async () => {
    const quotePayloads: Array<Record<string, unknown>> = [];
    const dispatchPayloads: Array<Record<string, unknown>> = [];
    let dispatchMode: "reject-body" | "throw-409" | "accept" = "reject-body";
    let quoteSeq = 0;

    const libtvStatus = {
      mounted: true,
      available: true,
      providerId: "libtv" as const,
      displayName: "LibTV",
      statusMessage: "已就绪",
      authRequired: false,
      dreaminaInstalled: false,
      dreaminaVersion: null,
      dreaminaLoggedIn: false,
      dreaminaAccountLabel: null,
      canvas: null,
    };

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        { method: "GET", path: "/api/extensions/generation/status", respond: () => okBody(libtvStatus) },
        {
          method: "GET",
          path: /^\/api\/extensions\/generation\/models/u,
          respond: () =>
            okBody({
              mounted: true,
              providerId: "libtv",
              items: [
                {
                  key: "seedance-2.5",
                  name: "Seedance 2.5",
                  modality: "video",
                  modes: ["mixed2video", "frames2video"],
                  ratios: ["16:9"],
                  resolutions: ["720P"],
                  durations: [5],
                },
                {
                  key: "t2v-only-model",
                  name: "纯文生视频模型",
                  modality: "video",
                  modes: ["text2video"],
                  ratios: ["16:9"],
                  resolutions: ["720P"],
                  durations: [5],
                },
              ],
            }),
        },
        {
          method: "POST",
          path: "/api/extensions/generation/quote",
          respond: (_m, _p, body) => {
            quoteSeq += 1;
            const b = body as Record<string, unknown>;
            quotePayloads.push(b);
            return okBody({
              mounted: true,
              supported: true,
              quoteId: `q-${quoteSeq}`,
              estimatedCredits: 20,
              minimumCreditCeiling: 20,
              creditUnit: "积分",
              mode: String(b.modeType ?? "mixed2video"),
              model: String(b.modelKey ?? "seedance-2.5"),
              message: "报价成功",
            });
          },
        },
        {
          method: "POST",
          path: "/api/extensions/generation/dispatch",
          respond: (_m, _p, body) => {
            dispatchPayloads.push(body as Record<string, unknown>);
            if (dispatchMode === "reject-body") {
              return okBody({
                mounted: true,
                accepted: false,
                status: "rejected",
                message: "余额不足，请重新核价",
              });
            }
            if (dispatchMode === "throw-409") {
              return {
                status: 409,
                body: { ok: false, error: { code: "dreamina-quote-already-consumed", message: "报价已消费，请重新获取报价" } },
              };
            }
            return okBody({
              mounted: true,
              accepted: true,
              taskId: "task-libtv-8801",
              status: "queued",
              message: "已提交生成任务",
            });
          },
        },
      ]),
    });

    render(
      <GenerationDispatchModal
        status={libtvStatus}
        request={{
          slotId: "step5-video",
          modality: "video",
          category: "video",
          targetId: "shot-001",
          purpose: "shot-001",
          title: "镜头 01 视频",
          prompt: "角色 {{Mixed 1}} 推门进入",
          modelKey: "seedance-2.5",
          modeType: "m2v",
          references: [{ path: "assets/library/linche.png", label: "林澈" }],
        }}
        onClose={vi.fn()}
        onStatusRefresh={vi.fn()}
      />,
    );

    // D3-03: 传入 Dreamina 枚举 m2v 时，LibTV 自动对等转换为 mixed2video，绝不发 m2v
    await waitFor(() => expect(quotePayloads.length).toBeGreaterThanOrEqual(1));
    expect(quotePayloads[0]!.modeType).toBe("mixed2video");
    expect(screen.getByTestId("gen-ext-dispatch-modal")).toHaveTextContent("{{Mixed 1}}");

    // 切换到只支持 text2video 的模型 -> modeType 自动收敛为 text2video
    fireEvent.change(screen.getByTestId("gen-ext-model-select"), { target: { value: "t2v-only-model" } });
    fireEvent.click(screen.getByTestId("gen-ext-requote-btn"));
    await waitFor(() => expect(quotePayloads.length).toBeGreaterThanOrEqual(2));
    expect(quotePayloads.at(-1)!.modeType).toBe("text2video");

    // D3-09 Case A: accepted=false 时自动清空 quote，确认按钮变为禁用且提示重新获取报价
    const confirmBtn = screen.getByTestId("gen-ext-confirm-dispatch");
    expect(confirmBtn).toBeEnabled();
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(dispatchPayloads).toHaveLength(1));
    expect(dispatchPayloads[0]!.modeType).toBe("text2video");
    expect(screen.getByTestId("gen-ext-confirm-dispatch")).toBeDisabled();
    expect(screen.getByTestId("gen-ext-quote-error")).toHaveTextContent("刷新报价");

    // 重新报价后模拟 409 抛错 -> 同样清空 quote 并禁用确认按钮
    dispatchMode = "throw-409";
    fireEvent.click(screen.getByTestId("gen-ext-requote-btn"));
    await waitFor(() => expect(screen.getByTestId("gen-ext-confirm-dispatch")).toBeEnabled());
    fireEvent.click(screen.getByTestId("gen-ext-confirm-dispatch"));
    await waitFor(() => expect(dispatchPayloads).toHaveLength(2));
    expect(screen.getByTestId("gen-ext-confirm-dispatch")).toBeDisabled();
    expect(screen.getByTestId("gen-ext-dispatch-error")).toHaveTextContent("报价已消费");
    expect(screen.getByTestId("gen-ext-quote-error")).toHaveTextContent("当前报价已失效，请点击刷新报价后重试。");

    // D4-04: 再次报价并派发成功 -> taskId 收纳在 <details> 内且保留 data-testid
    dispatchMode = "accept";
    fireEvent.click(screen.getByTestId("gen-ext-requote-btn"));
    await waitFor(() => expect(screen.getByTestId("gen-ext-confirm-dispatch")).toBeEnabled());
    fireEvent.click(screen.getByTestId("gen-ext-confirm-dispatch"));
    const taskIdNode = await screen.findByTestId("gen-ext-dispatch-task-id");
    expect(taskIdNode).toHaveTextContent("task-libtv-8801");
    expect(taskIdNode.closest("details")).not.toBeNull();
  });

  it("D3-08 & D3-14 & D4-04: 只读模式禁用即梦授权与画布操作；清理废弃 API 与非重名画布 ID 展示", async () => {
    // D3-14: checkForUpdates 无参、settingGenerationSelect 已移除、cancelDreaminaAuth 走统一客户端
    const apiCalls: Array<{ method: string; path: string; body: unknown }> = [];
    installDesktopStub({
      apiRequest: routingApiRequest([
        {
          method: "POST",
          path: "/api/settings/check-update",
          respond: (_m, p, body) => {
            apiCalls.push({ method: "POST", path: p, body });
            return okBody({
              checkedAt: "2026-12-18T00:00:00Z",
              currentVersion: "0.1.0",
              status: "up-to-date",
              available: false,
              latestVersion: "0.1.0",
              message: "已是最新",
            });
          },
        },
        {
          method: "POST",
          path: "/api/extensions/generation/dreamina/auth/cancel",
          respond: (_m, p, body) => {
            apiCalls.push({ method: "POST", path: p, body });
            return okBody({ cancelled: 1 });
          },
        },
      ]),
    });

    expect("settingGenerationSelect" in desktopClient).toBe(false);
    await desktopClient.checkForUpdates();
    expect(apiCalls[0]).toEqual({ method: "POST", path: "/api/settings/check-update", body: {} });
    const cancelRes = await cancelDreaminaAuth({ deviceCode: "dev-1" });
    expect(cancelRes.cancelled).toBe(1);
    expect(apiCalls[1]).toEqual({
      method: "POST",
      path: "/api/extensions/generation/dreamina/auth/cancel",
      body: { deviceCode: "dev-1" },
    });

    // D3-08 + D4-04: SettingsPage 在 readonly 模式下禁用即梦授权/新建画布/绑定画布，且非重名画布不拼 projectId
    const dreaminaMutations: string[] = [];
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings", respond: () => okBody(makeSettingsView("readonly", { enabled: true, provider: "dreamina" })) },
        { method: "GET", path: "/api/project/external-refs", respond: () => okBody({ refs: [] }) },
        { method: "GET", path: "/api/diagnostics/preview", respond: () => okBody({ ok: true, fileName: "d.zip", generatedAt: "", entries: [], checks: [] }) },
        { method: "GET", path: "/api/app/updates/status", respond: () => okBody({ currentVersion: "0.1.0", feedConfigured: false, state: "idle", message: "" }) },
        {
          method: "GET",
          path: "/api/extensions/generation/dreamina/auth",
          respond: () =>
            okBody({
              installed: true,
              cliAvailable: true,
              cliVersion: "1.0.0",
              version: "1.0.0",
              loggedIn: true,
              authenticated: true,
              authRequired: false,
              accountLabel: "测试账号",
              accountIdMasked: "u***1",
              membership: "标准",
              credits: 100,
              message: "已连接即梦",
            }),
        },
        {
          method: "GET",
          path: /^\/api\/extensions\/generation\/dreamina\/canvas/u,
          respond: () =>
            okBody({
              projectOpen: true,
              canvas: { projectId: "cvs-unique-1", title: "雨巷主画布", webUrl: "https://example.invalid/1" },
              items: [
                { projectId: "cvs-unique-1", title: "雨巷主画布", webUrl: "https://example.invalid/1" },
                { projectId: "cvs-dup-001", title: "分镜草稿", webUrl: "https://example.invalid/2" },
                { projectId: "cvs-dup-002", title: "分镜草稿", webUrl: "https://example.invalid/3" },
              ],
              listOk: true,
            }),
        },
        {
          method: "POST",
          path: "/api/extensions/generation/dreamina/auth/start",
          respond: (_m, p) => {
            dreaminaMutations.push(p);
            return okBody({});
          },
        },
        {
          method: "POST",
          path: "/api/extensions/generation/dreamina/canvas/bind",
          respond: (_m, p) => {
            dreaminaMutations.push(p);
            return okBody({});
          },
        },
      ]),
    });

    render(<SettingsPage onClose={vi.fn()} />);
    const genExtTab = await screen.findByTestId("settings-tab-generation");
    fireEvent.click(genExtTab);

    expect(await screen.findByTestId("settings-dreamina-readonly-notice")).toBeInTheDocument();
    expect(screen.getByTestId("settings-dreamina-login")).toBeDisabled();
    expect(screen.getByTestId("settings-dreamina-create-canvas")).toBeDisabled();
    expect(screen.getByTestId("settings-dreamina-bind-canvas")).toBeDisabled();

    // 确认画布选项：唯一标题「雨巷主画布」不暴露 cvs-unique-1，重名「分镜草稿」才附加区分后缀
    const selectEl = screen.getByTestId("settings-dreamina-canvas-select") as HTMLSelectElement;
    const optionTexts = Array.from(selectEl.options).map((o) => o.textContent ?? "");
    expect(optionTexts).toContain("雨巷主画布");
    expect(optionTexts.some((t) => t.includes("cvs-unique-1"))).toBe(false);
    expect(optionTexts.filter((t) => t.startsWith("分镜草稿（")).length).toBe(2);

    fireEvent.click(screen.getByTestId("settings-dreamina-login"));
    fireEvent.click(screen.getByTestId("settings-dreamina-create-canvas"));
    fireEvent.click(screen.getByTestId("settings-dreamina-bind-canvas"));
    expect(dreaminaMutations).toHaveLength(0);
  });

  it("D4-01 (P1): 键盘守卫拦截 IME 合成态与顶层弹窗穿透，绝不误提交或误关底层浮层/菜单", async () => {
    expect(isImeComposing({ isComposing: true, key: "Enter" })).toBe(true);
    expect(isImeComposing({ keyCode: 229, key: "Escape" })).toBe(true);
    expect(isImeComposing({ key: "Process" })).toBe(true);
    expect(isImeComposing({ nativeEvent: { isComposing: true }, key: "Enter" })).toBe(true);
    expect(isImeComposing({ isComposing: false, keyCode: 13, key: "Enter" })).toBe(false);
    expect(hasOpenModalDialog()).toBe(false);

    // 1) OpenProjectPage: IME Enter 绝不触发 /api/project/open
    let openCalls = 0;
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/recent-projects", respond: () => okBody({ projects: [] }) },
        { method: "GET", path: "/api/settings", respond: () => okBody(makeSettingsView("approval")) },
        { method: "GET", path: "/api/diagnostics/environment", respond: () => okBody({ checks: [] }) },
        {
          method: "POST",
          path: "/api/project/open",
          respond: () => {
            openCalls += 1;
            return okBody(SUMMARY_FIXTURE);
          },
        },
      ]),
    });
    const openPage = render(<OpenProjectPage />);
    fireEvent.click(await screen.findByTestId("toggle-manual-path"));
    const pathInput = await screen.findByLabelText("项目路径");
    fireEvent.change(pathInput, { target: { value: "E:/demo/ime-project" } });
    fireEvent.keyDown(pathInput, { key: "Enter", isComposing: true });
    fireEvent.keyDown(pathInput, { key: "Enter", keyCode: 229 });
    expect(openCalls).toBe(0);
    openPage.unmount();

    // 2) WriteModeBadge: 顶层有打开的 modal dialog 时，按 Escape 绝不穿透关闭底层的写入模式浮层；IME Escape 同样不关闭
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval", source: "settings", envVar: "AVW_DESKTOP_WRITE_MODE" }) },
      ]),
    });
    const badge = render(
      <div>
        <WriteModeBadge />
        <div role="dialog" aria-modal="true" data-testid="top-modal-sentinel">
          顶层弹窗
        </div>
      </div>,
    );
    expect(hasOpenModalDialog()).toBe(true);
    fireEvent.click(await screen.findByTestId("write-mode-notice"));
    expect(screen.getByTestId("write-mode-menu")).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByTestId("write-mode-menu")).toBeInTheDocument();

    // 移除顶层弹窗后：IME Escape 仍不关闭，真实 Escape 才关闭
    screen.getByTestId("top-modal-sentinel").remove();
    expect(hasOpenModalDialog()).toBe(false);
    fireEvent.keyDown(document, { key: "Escape", isComposing: true });
    expect(screen.getByTestId("write-mode-menu")).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("write-mode-menu")).not.toBeInTheDocument();
    badge.unmount();

    // 3) OverviewPage: moreMenuOpen 在有顶层弹窗时按 Escape 不被穿透关闭
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        { method: "GET", path: "/api/project/overview", respond: () => overviewBody() },
        { method: "GET", path: "/api/project/media", respond: () => mediaBody() },
        { method: "GET", path: "/api/review/queue", respond: () => okBody({ proposals: [], total: 0 }) },
      ]),
    });
    const ov = render(
      <div>
        <OverviewPage />
        <div role="dialog" aria-modal="true" data-testid="ov-top-modal">
          顶层弹层
        </div>
      </div>,
    );
    const moreBtn = await screen.findByTestId("overview-more-btn");
    fireEvent.click(moreBtn);
    expect(screen.getByTestId("overview-more-menu")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByTestId("overview-more-menu")).toBeInTheDocument();
    ov.unmount();
  });

  it("D4-02 & D4-04 (P1/P2): Step 3 窄窗所有弹窗收进 .wb-modal-backdrop、openAdd 关左抽屉、预览抽屉避让 38px 顶栏且隐藏内部编码与原文件名", async () => {
    mockNarrowViewport(760);
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        { method: "GET", path: "/api/project/storyboard", respond: () => okBody(makeStoryboardReviewView()) },
        { method: "GET", path: /^\/api\/project\/documents\?step=storyboard/u, respond: () => okBody({ documents: [] }) },
        { method: "GET", path: "/api/drafts", respond: () => okBody({ schemaVersion: 1, revision: 0, updatedAt: "", drafts: [] }) },
        { method: "POST", path: "/api/project/storyboard/save", respond: () => errorBody("STALE_HASH_INTERNAL", "文件已被外部修改") },
      ]),
    });

    render(<StoryboardWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    await screen.findByDisplayValue("推门");

    // 1) 窄窗预览抽屉避让顶栏 38px（绝不使用 inset-y-0 覆盖 .app-titlebar）
    fireEvent.click(screen.getByTestId("storyboard-preview-toggle"));
    const previewOverlay = await screen.findByTestId("storyboard-preview-overlay");
    expect(previewOverlay.className).toContain("top-[var(--app-titlebar-h,38px)]");
    expect(previewOverlay.className).not.toContain("inset-y-0");

    // 2) CandidateDialog 包裹在 .wb-modal-backdrop 内，且主视觉不暴露 raw-secret-frame.png 与 keyframe-02
    fireEvent.click(screen.getByTestId("storyboard-preview-candidates"));
    const candDlg = await screen.findByTestId("storyboard-candidates");
    expect(candDlg.closest(".wb-modal-backdrop")).not.toBeNull();
    expect(within(candDlg).getByText(/关键帧 02/)).toBeInTheDocument();
    expect(candDlg.querySelector("details")).toHaveTextContent("raw-secret-frame.png");
    fireEvent.click(within(candDlg).getByLabelText("关闭候选"));

    // 3) ReferenceDialog 包裹在 .wb-modal-backdrop 内
    fireEvent.click(screen.getByTestId("storyboard-all-references"));
    const refDlg = await screen.findByTestId("storyboard-references-dialog");
    expect(refDlg.closest(".wb-modal-backdrop")).not.toBeNull();
    fireEvent.click(within(refDlg).getByLabelText("关闭参考"));

    // 4) MaterialDialog 包裹在 .wb-modal-backdrop 内
    fireEvent.click(screen.getByTestId("storyboard-materials-toggle"));
    fireEvent.click(screen.getByRole("menuitem", { name: "图片提示词" }));
    const matDlg = await screen.findByTestId("storyboard-material");
    expect(matDlg.closest(".wb-modal-backdrop")).not.toBeNull();
    expect(matDlg).toHaveTextContent("当前关键帧：关键帧 02");
    fireEvent.click(within(matDlg).getByLabelText("关闭图片提示词"));

    // 5) 打开左抽屉再点新增场 -> 左抽屉自动收起，AddDialog 包裹在 .wb-modal-backdrop 内
    fireEvent.click(screen.getByTestId("storyboard-directory-toggle"));
    expect(screen.getByTestId("storyboard-directory").className).toContain("is-drawer-open");
    fireEvent.click(screen.getByTestId("storyboard-bar-add-scene"));
    const addDlg = await screen.findByTestId("storyboard-add-dialog");
    expect(addDlg.closest(".wb-modal-backdrop")).not.toBeNull();
    expect(screen.getByTestId("storyboard-directory").className).not.toContain("is-drawer-open");
    fireEvent.click(within(addDlg).getByRole("button", { name: "取消" }));

    // 6) D4-04: 保存报错不暴露原始英文错误码 STALE_HASH_INTERNAL
    fireEvent.change(screen.getByLabelText("画面与动作"), { target: { value: "触发错误测试" } });
    fireEvent.click(screen.getByTestId("storyboard-save"));
    const errBanner = await screen.findByTestId("storyboard-banner");
    expect(errBanner).toHaveTextContent("文件已被外部修改");
    expect(errBanner).not.toHaveTextContent("STALE_HASH_INTERNAL");
  });

  it("D4-03 (P1): 切换项目同步清空跨项目交接与脉冲跳转；shell-status 在途响应切项目后绝不串染缓存", async () => {
    // 1) App 层：切项目瞬间同步清 pendingGenerationHandoff / pendingSettingEntityHandoff / pendingJumpRefId
    const projectA = { ...SUMMARY_FIXTURE, projectName: "项目甲", projectRoot: "E:/workspace/proj-a" };
    const projectB = { ...SUMMARY_FIXTURE, projectName: "项目乙", projectRoot: "E:/workspace/proj-b" };
    setOpenSummary(projectA);
    window.location.hash = "#/overview";

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        { method: "GET", path: "/api/settings", respond: () => okBody(makeSettingsView("approval", { enabled: false })) },
        { method: "GET", path: "/api/project/current", respond: () => okBody(projectA) },
        { method: "GET", path: "/api/project/overview", respond: () => overviewBody() },
        { method: "GET", path: "/api/project/media", respond: () => mediaBody() },
        { method: "GET", path: "/api/review/queue", respond: () => okBody({ proposals: [], total: 0 }) },
        { method: "GET", path: "/api/tasks", respond: () => okBody({ tasks: [] }) },
        { method: "GET", path: "/api/recent-projects", respond: () => okBody({ projects: [] }) },
        { method: "GET", path: "/api/generation/status", respond: () => okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "mock" }) },
        { method: "GET", path: "/api/extensions/generation/status", respond: () => okBody({ mounted: false, enabled: false, ready: false, message: "off" }) },
      ]),
    });

    const app = render(<App />);
    await screen.findByTestId("overview-page");

    setGenerationHandoff({ tab: "tasks", shotId: "shot-001" });
    setSettingEntityHandoff("chr-aaaaaaaaaaaaaaaaaaaaaaaa");
    setPendingRefJump("shot-001");

    act(() => {
      setOpenSummary(projectB);
    });

    expect(consumeGenerationHandoff()).toBeNull();
    expect(consumeSettingEntityHandoff()).toBeNull();
    expect(peekPendingRefJump()).toBeNull();
    app.unmount();

    // 2) shell-status.ts: 在途请求返回前项目已切换 -> 绝不把项目甲的结果缓存成项目甲或项目乙的脏缓存
    let resolveReviewA!: (value: unknown) => void;
    let resolveOverviewA!: (value: unknown) => void;
    let reviewCalls = 0;
    let overviewCalls = 0;

    setOpenSummary(projectA);
    installDesktopStub({
      apiRequest: vi.fn((method: string, reqPath: string) => {
        if (method === "GET" && reqPath === "/api/project/overview") {
          overviewCalls += 1;
          if (overviewCalls === 1) {
            return new Promise((resolve) => {
              resolveOverviewA = resolve;
            });
          }
          return Promise.resolve(overviewBody());
        }
        if (method === "GET" && reqPath === "/api/review/queue") {
          reviewCalls += 1;
          if (reviewCalls === 1) {
            return new Promise((resolve) => {
              resolveReviewA = resolve;
            });
          }
          return Promise.resolve(okBody({ proposals: [], total: 0 }));
        }
        if (method === "GET" && reqPath === "/api/tasks") {
          return Promise.resolve(okBody({ tasks: [] }));
        }
        if (method === "GET" && reqPath === "/api/settings") {
          return Promise.resolve(okBody(makeSettingsView("approval", { enabled: false })));
        }
        return Promise.resolve(okBody({}));
      }),
    });

    function ShellStatusProbe({ projectRoot }: { projectRoot: string }) {
      const snap = useShellStatus(projectRoot, "overview");
      return (
        <div data-testid="shell-probe">
          <span data-testid="shell-probe-review">{snap.pendingReviewCount}</span>
        </div>
      );
    }

    const probe = render(<ShellStatusProbe projectRoot={projectA.projectRoot} />);
    await waitFor(() => expect(reviewCalls).toBe(1));

    // 在途尚未返回时切换到项目乙
    act(() => {
      setOpenSummary(projectB);
    });
    probe.rerender(<ShellStatusProbe projectRoot={projectB.projectRoot} />);
    await waitFor(() => expect(reviewCalls).toBe(2));

    // 此时项目甲的旧响应才到达（携带 9 条脏待审），绝不能写进项目甲的 2s 缓存
    await act(async () => {
      resolveOverviewA(overviewBody());
      resolveReviewA(
        okBody({
          proposals: Array.from({ length: 9 }, (_, i) => ({
            id: `p-${i}`,
            status: "pending",
            title: `旧提案 ${i}`,
          })),
          total: 9,
        }),
      );
      await Promise.resolve();
    });

    // 立即切回项目甲：因为旧在途响应切项目后未落入缓存，必须重新发起真实请求（第 3 次）而非命中 9 条脏缓存
    act(() => {
      setOpenSummary(projectA);
    });
    probe.rerender(<ShellStatusProbe projectRoot={projectA.projectRoot} />);
    await waitFor(() => {
      expect(reviewCalls).toBe(3);
      expect(screen.getByTestId("shell-probe-review")).toHaveTextContent("0");
    });
    probe.unmount();
  });
});
