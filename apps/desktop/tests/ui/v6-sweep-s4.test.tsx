// @vitest-environment jsdom
// V6 Full UI Sweep S4（Step 4-5 工作台与参考组件）专项回归测试：
// - SW-P0-05：冲突弹窗与未保存离开弹窗固定遮罩（pt-11）、.wb-dialog 容器与 mouseDown 遮罩关闭；
// - SW-P0-06：Step 4/5 结构化编辑同步重算 assembledPrompt 并透传至保存、复制与生成扩展槽；
// - SW-P0-12：Step 4/5、CropDialog、ReferenceSlotBar 零裸纯文字按钮；
// - SW-P1-08：writeMode === "readonly" 只读横幅、禁写与保留复制/预览；
// - SW-P1-19：step5-reassemble-preview 测试锚点；
// - SW-P1-21：候选晋升同步更新 libraryItems 供即时裁剪，以及「从库添加」全量过滤列表；
// - SW-P1-22：防双击锁、热刷新保脏草稿、补帧放弃清暂存、删槽标点清理与 CropDialog NaN/卸载竞态；
// - SW-P2-05：externalRefsClient 契约、LightboxCompare initialIndex、衔接帧空路径保护、声音冲突与无障碍属性。
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { registerUiGenerationExtension } from "../../src/ui/components/extensions/generation-extension-slot.js";
import {
  CropDialog,
  LightboxCompare,
  ReferenceSlotBar,
  reindexPromptAfterRemoval,
  type AttachedReferenceSlot,
} from "../../src/ui/components/references/index.js";
import { externalRefsClient } from "../../src/ui/lib/external-refs-client.js";
import { clearHotExitStash, readHotExitStash } from "../../src/ui/lib/hot-exit-stash.js";
import type { Step4WorkspaceView, Step5WorkspaceView } from "../../src/ui/lib/prompt-client.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { ImagesWorkspace } from "../../src/ui/pages/steps/images-workspace.js";
import { VideosWorkspace } from "../../src/ui/pages/steps/videos-workspace.js";
import { SUMMARY_FIXTURE, installDesktopStub, okBody, resetUiState, routingApiRequest } from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const SHA_C = "c".repeat(64);

function makeLibraryItem(index: number, overrides: Record<string, unknown> = {}) {
  const id = `ref-${String(index).padStart(3, "0")}`;
  return {
    id,
    fileName: `ref-${index}.png`,
    relativePath: `assets/library/references/ref-${index}.png`,
    mediaKind: "image" as const,
    mime: "image/png",
    sha256: SHA_A,
    dHash: "0000000000000000",
    width: 512,
    height: 512,
    bytes: 1024,
    origin: "external" as const,
    sourceNote: `参考图 ${index}`,
    intent: "character" as const,
    strength: "balanced" as const,
    crops: [],
    usages: [],
    createdAt: "2026-12-08T00:00:00.000Z",
    updatedAt: "2026-12-08T00:00:00.000Z",
    missingOnDisk: false,
    unreferenced: false,
    creatorView: {
      title: `角色参考 ${index}`,
      originLabel: "外部导入",
      intentLabel: "人物参考",
      strengthLabel: "均衡",
      usageSummary: "未使用",
    },
    modelView: id,
    ...overrides,
  };
}

function makeStep4View(overrides: Partial<Step4WorkspaceView> = {}): Step4WorkspaceView {
  const lib1 = makeLibraryItem(1, { creatorView: { title: "林澈三视图", originLabel: "外部导入", intentLabel: "人物参考", strengthLabel: "均衡", usageSummary: "未使用" } });
  const lib2 = makeLibraryItem(2, { sha256: SHA_B, creatorView: { title: "雨夜巷口场景图", originLabel: "外部导入", intentLabel: "场景氛围", strengthLabel: "均衡", usageSummary: "未使用" } });
  return {
    projectRoot: SUMMARY_FIXTURE.projectRoot,
    projectName: SUMMARY_FIXTURE.projectName,
    aspectRatio: "16:9",
    styleMode: "text",
    styleModeNotice: "文字定风",
    turnaroundKeepWhiteBg: true,
    projectDefaultAvoidTerms: ["现代文字", "水印"],
    defaultImageModelKey: "lib-image-2.6-s",
    defaultImagePlatform: "gpt-image-2",
    defaultImageSettings: {},
    pricingUpdatedAt: "2026-12-16",
    workflowProfile: "agile",
    keyframeMode: "on_demand",
    maxShotSeconds: 30,
    libraryItems: [lib1, lib2],
    shots: [
      {
        shotId: "shot-001",
        shotNumberLabel: "01",
        sceneId: "scene-001",
        groupId: "group-001",
        displayName: "雨夜推门",
        activeKeyframeId: "keyframe-01",
        keyframeSkipped: false,
        isOverridden: false,
        recheckReasons: [],
        keyframes: [
          {
            id: "keyframe-01",
            no: "01",
            segmentNumber: 1,
            moment: "推门瞬间",
            relPath: "04_图片提示词/场-001/镜头组-001/镜头-001-关键帧-01.md",
            fileExists: true,
            isCustomAdded: false,
            syncState: "auto",
            autoUpdatedFromUpstream: false,
            fileSha256: SHA_A,
            storedBaseSha256: SHA_A,
            upstreamBaseSha256: SHA_A,
            modelKey: "lib-image-2.6-s",
            modeType: "image2image",
            platform: "gpt-image-2",
            params: { ratio: "16:9", count: 1 },
            validCounts: [1, 2, 4],
            ruleNotices: [],
            modelValidation: { valid: true },
            isOverridden: false,
            recheckReasons: [],
            avoidMode: "inherit",
            avoidTerms: ["现代文字", "水印"],
            avoidTermsEn: ["watermark", "text"],
            projectDefaultAvoidTerms: ["现代文字", "水印"],
            turnaroundKeepWhiteBg: true,
            referenceOrder: [
              { id: "ref-001", referenceId: "ref-001", path: lib1.relativePath, sha256: SHA_A, title: "林澈三视图", intent: "character", strength: "balanced" },
            ],
            unlinkedRefs: [
              { token: "@木门道具", name: "木门道具", kind: "prop", message: "未绑定", suggestedRoute: "#/library" },
            ],
            leadText: "参考{{Image 1}}（林澈三视图）。",
            visualBody: "初始雨夜木门特写",
            avoidTail: "避免：现代文字、水印。",
            assembledPrompt: "参考{{Image 1}}（林澈三视图）。\n\n初始雨夜木门特写\n\n避免：现代文字、水印。",
            upstreamText: "上游雨夜木门特写",
            manualText: "手工雨夜木门特写",
            wordCount: 30,
            warnings: ["注意保持人物服饰连贯"],
            canvasCardText: "- 生图平台 / 模型：LibTV（lib-image-2.6-s）",
            negativeConstraints: ["避免：现代文字"],
            negativeConstraintsText: "- 避免：现代文字",
            candidates: [
              {
                identityKey: "keyframe:shot-001/keyframe-01",
                categoryLabel: "关键帧",
                objectId: "shot-001",
                purpose: "keyframe-01",
                displayName: "关键帧 01",
                version: 1,
                candidate: 1,
                fileName: "shot-001_keyframe-01_v001_c01.png",
                relativePath: "outputs/images/shot-001/keyframe-01/c01.png",
                fileFound: true,
                humanState: "waiting",
                humanStateLabel: "待审",
                reviewStatusLabel: "未审",
                selected: false,
                primary: true,
              },
            ],
          },
        ],
      },
      {
        shotId: "shot-002",
        shotNumberLabel: "02",
        sceneId: "scene-001",
        groupId: "group-001",
        displayName: "零关键帧镜头",
        activeKeyframeId: "keyframe-01",
        keyframeSkipped: true,
        isOverridden: false,
        recheckReasons: [],
        keyframes: [],
      },
    ],
    ...overrides,
  };
}

function makeStep5View(overrides: Partial<Step5WorkspaceView> = {}): Step5WorkspaceView {
  const lib1 = makeLibraryItem(1, { creatorView: { title: "林澈三视图", originLabel: "外部导入", intentLabel: "人物参考", strengthLabel: "均衡", usageSummary: "未使用" } });
  const lib2 = makeLibraryItem(2, { sha256: SHA_B, creatorView: { title: "雨夜巷口场景图", originLabel: "外部导入", intentLabel: "场景氛围", strengthLabel: "均衡", usageSummary: "未使用" } });
  return {
    projectRoot: SUMMARY_FIXTURE.projectRoot,
    projectName: SUMMARY_FIXTURE.projectName,
    aspectRatio: "16:9",
    styleMode: "text",
    styleModeNotice: "文字定风",
    projectDefaultStyleLimit: "冷峻写实胶片",
    projectDefaultSoundConstraints: { keepAmbient: true, noMusic: true, noSubtitle: true },
    projectDefaultIncludeSegmentDuration: false,
    defaultVideoModelKey: "star-video2.5",
    defaultVideoSettings: {},
    pricingUpdatedAt: "2026-12-16",
    workflowProfile: "agile",
    keyframeMode: "on_demand",
    maxShotSeconds: 30,
    videoModelDisplayName: "Seedance 2.5",
    transitionFrames: [],
    libraryItems: [lib1, lib2],
    shots: [
      {
        shotId: "shot-001",
        shotNumberLabel: "01",
        sceneId: "scene-001",
        groupId: "group-001",
        displayName: "雨夜推门",
        relPath: "05_视频提示词/场-001/镜头组-001/镜头-001.md",
        fileExists: true,
        keyframeSkipped: false,
        syncState: "auto",
        autoUpdatedFromUpstream: false,
        fileSha256: SHA_A,
        storedBaseSha256: SHA_A,
        upstreamBaseSha256: SHA_A,
        modelKey: "star-video2.5",
        modeType: "mixed2video",
        isFrames2Video: false,
        frames2VideoNotice: null,
        params: { ratio: "16:9", duration: 5 },
        validCounts: [1],
        ruleNotices: [],
        modelValidation: { valid: true },
        isOverridden: false,
        recheckReasons: [],
        targetDurationSeconds: 5,
        effectiveGenDurationSeconds: 5,
        durationDeltaSeconds: 0,
        proportionalDurations: [5],
        durationAllocationError: null,
        durationWarning: null,
        includeSegmentDuration: false,
        styleLimitMode: "inherit",
        styleLimit: "冷峻写实胶片",
        projectDefaultStyleLimit: "冷峻写实胶片",
        soundConstraints: { keepAmbient: true, noMusic: true, noSubtitle: true },
        soundConflicts: [],
        strippedImageFlags: [],
        referenceOrder: [
          { id: "ref-001", referenceId: "ref-001", path: lib1.relativePath, sha256: SHA_A, title: "林澈三视图", intent: "character", strength: "balanced" },
        ],
        unlinkedRefs: [
          { token: "@木门道具", name: "木门道具", kind: "prop", message: "未绑定", suggestedRoute: "#/library" },
        ],
        leadBinding: "参考主体按顺序对应{{Mixed 1}}（林澈三视图）。",
        overviewTask: "推门穿过雨夜巷口。",
        segments: [{ storyboardId: "sb-1", number: 1, durationSeconds: 5, rawText: "镜头1：推门进入巷口。", renderedText: "镜头1：推门进入巷口。" }],
        tailStyle: "冷峻写实胶片。 保留环境声、无配乐、无字幕。",
        assembledPrompt: "参考主体按顺序对应{{Mixed 1}}（林澈三视图）。\n\n推门穿过雨夜巷口。\n\n镜头1：推门进入巷口。\n\n冷峻写实胶片。 保留环境声、无配乐、无字幕。",
        upstreamText: "上游视频提示词",
        manualText: "手工视频提示词",
        wordCount: 55,
        warnings: [],
        keyframeGate: { passed: true, total: 0, accepted: 0, unreviewedKeyframeIds: [], message: "本镜头无关键帧门槛。" },
        canvasCardText: "- 执行模型：star-video2.5",
        negativeConstraints: ["无配乐、无字幕。"],
        negativeConstraintsText: "- 无配乐、无字幕。",
        transitionFrames: [],
        candidates: [
          {
            identityKey: "video:shot-001/视频",
            categoryLabel: "视频",
            objectId: "shot-001",
            purpose: "视频",
            displayName: "视频",
            version: 1,
            candidate: 1,
            fileName: "shot-001_v001_c01.mp4",
            relativePath: "outputs/video/shot-001/c01.mp4",
            fileFound: true,
            humanState: "waiting",
            humanStateLabel: "待审",
            reviewStatusLabel: "未审",
            selected: false,
            primary: true,
          },
        ],
      },
    ],
    ...overrides,
  };
}

function installClipboardSpy(): ReturnType<typeof vi.fn> {
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  return writeText;
}

function assertZeroBareTextButtons(root: ParentNode): void {
  const buttons = Array.from(root.querySelectorAll("button"));
  for (const btn of buttons) {
    if (btn.hasAttribute("data-nav-item")) continue;
    const hasSvg = btn.querySelector("svg") !== null;
    if (hasSvg) continue;
    const cls = btn.className || "";
    const isStyledBtn =
      cls.includes("btn")
      || cls.includes("icon-btn")
      || cls.includes("m4-img-kf-pill")
      || cls.includes("m4-lang-seg__btn")
      || cls.includes("cc-sec__toggle")
      || cls.includes("border-input")
      || cls.includes("bg-primary")
      || cls.includes("bg-secondary");
    expect(isStyledBtn, `发现裸纯文字按钮：${btn.textContent} (${cls})`).toBe(true);
    expect(cls.includes("border-transparent") && cls.includes("bg-transparent"), `按钮静默态边框与底色均透明：${btn.textContent}`).toBe(false);
  }
}

describe("V6 Full UI Sweep S4 (Step 4-5 & Reference Components)", () => {
  beforeEach(() => {
    resetUiState();
    setOpenSummary(SUMMARY_FIXTURE);
    Element.prototype.scrollIntoView = vi.fn();
    installZeroExternalProbe();
  });

  afterEach(() => {
    registerUiGenerationExtension(null);
    cleanup();
    resetUiState();
    vi.useRealTimers();
    expectNoExternalCalls();
    restoreZeroExternalProbe();
  });

  it("SW-P0-05 & SW-P0-12 & SW-P2-05 (Step 4)：固定遮罩弹窗与 mouseDown 关闭、零裸按钮、零关键帧选中态与无障碍属性", async () => {
    const view4 = makeStep4View();
    view4.shots[0]!.keyframes[0]!.syncState = "manual-upstream-changed";

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody(view4) },
      ]),
    });

    const { container } = render(<ImagesWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    expect(await screen.findByTestId("step4-open-conflict-btn")).toBeInTheDocument();

    // SW-P0-12：全区无裸纯文字按钮
    assertZeroBareTextButtons(container);

    // SW-P2-05：展开/收起按钮具备 aria-expanded
    const toggles = Array.from(container.querySelectorAll<HTMLButtonElement>(".cc-sec__toggle"));
    expect(toggles.length).toBeGreaterThan(0);
    for (const toggle of toggles) {
      expect(toggle).toHaveAttribute("aria-expanded", "true");
    }

    // SW-P0-05：冲突弹窗具有 fixed + pt-11 + .wb-dialog，遮罩 mouseDown 可关闭
    fireEvent.click(screen.getByTestId("step4-open-conflict-btn"));
    const conflictDlg = await screen.findByTestId("step4-conflict-dialog");
    expect(conflictDlg.className).toContain("fixed");
    expect(conflictDlg.className).toContain("pt-11");
    expect(conflictDlg.querySelector(".wb-dialog")).not.toBeNull();
    assertZeroBareTextButtons(conflictDlg);
    fireEvent.mouseDown(conflictDlg);
    await waitFor(() => expect(screen.queryByTestId("step4-conflict-dialog")).not.toBeInTheDocument());

    // SW-P0-05：离开守卫弹窗同样具有 fixed + pt-11 + .wb-dialog，点击内部不误关，点击遮罩关闭
    fireEvent.change(screen.getByTestId("step4-visual-body-input"), { target: { value: "未保存修改" } });
    fireEvent.click(screen.getByTestId("step4-shot-shot-002"));
    const guardDlg = await screen.findByTestId("prompt-nav-guard-dialog");
    expect(guardDlg.className).toContain("fixed");
    expect(guardDlg.className).toContain("pt-11");
    expect(guardDlg.querySelector(".wb-dialog")).not.toBeNull();
    assertZeroBareTextButtons(guardDlg);
    fireEvent.mouseDown(guardDlg.querySelector(".wb-dialog")!);
    expect(screen.getByTestId("prompt-nav-guard-dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("prompt-nav-discard-btn"));

    // SW-P2-05：零关键帧镜头在左栏具备 is-selected 与 aria-current="true"
    await waitFor(() => expect(screen.getByTestId("step4-keyframe-mode-notice")).toBeInTheDocument());
    const zeroKfBtn = screen.getByTestId("step4-shot-shot-002");
    expect(zeroKfBtn.className).toContain("is-selected");
    expect(zeroKfBtn).toHaveAttribute("aria-current", "true");
  });

  it("SW-P0-06 (Step 4 & Step 5)：结构编辑同步重算 assembledPrompt，保存、复制与生成扩展槽全部拿到最新提示词", async () => {
    const clipboardSpy = installClipboardSpy();
    let capturedSlotPrompt = "";
    registerUiGenerationExtension({
      id: "test-gen-ext",
      displayName: "测试生成",
      renderAction: (props) => {
        capturedSlotPrompt = props.prompt ?? "";
        return <button type="button" data-testid={`ext-btn-${props.slotId}`}>去生成</button>;
      },
    });

    const view4 = makeStep4View();
    const savedStep4Prompts: string[] = [];
    const view5 = makeStep5View();
    const savedStep5Prompts: string[] = [];

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody(view4) },
        {
          method: "POST",
          path: "/api/project/prompts/step4/save",
          respond: (_m, _p, body) => {
            const b = body as { visualBody?: string; leadText?: string; assembledPrompt?: string };
            savedStep4Prompts.push(b.assembledPrompt ?? "");
            const baseKf = view4.shots[0]!.keyframes[0]!;
            return okBody({
              keyframe: {
                ...baseKf,
                syncState: "manual-locked",
                leadText: b.leadText ?? baseKf.leadText,
                visualBody: b.visualBody ?? baseKf.visualBody,
                assembledPrompt: b.assembledPrompt ?? "",
              },
              snapshotRelPath: ".avw/snapshots/s4.json",
            });
          },
        },
        { method: "GET", path: "/api/project/prompts/step5", respond: () => okBody(view5) },
        {
          method: "POST",
          path: "/api/project/prompts/step5/save",
          respond: (_m, _p, body) => {
            const b = body as { leadBinding?: string; overviewTask?: string; segmentLines?: string[]; assembledPrompt?: string };
            savedStep5Prompts.push(b.assembledPrompt ?? "");
            const baseShot = view5.shots[0]!;
            return okBody({
              shot: {
                ...baseShot,
                syncState: "manual-locked",
                leadBinding: b.leadBinding ?? baseShot.leadBinding,
                overviewTask: b.overviewTask ?? baseShot.overviewTask,
                segments: baseShot.segments.map((s, idx) => ({ ...s, rawText: b.segmentLines?.[idx] ?? s.rawText })),
                assembledPrompt: b.assembledPrompt ?? "",
              },
              snapshotRelPath: ".avw/snapshots/s5.json",
            });
          },
        },
      ]),
    });

    // Step 4 验证
    const { unmount } = render(<ImagesWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    await screen.findByTestId("step4-visual-body-input");
    fireEvent.change(screen.getByTestId("step4-visual-body-input"), { target: { value: "全新实时编辑的木门特写" } });

    expect(screen.getByTestId("step4-assembled-prompt")).toHaveValue(
      "参考{{Image 1}}（林澈三视图）。\n\n全新实时编辑的木门特写\n\n避免：现代文字、水印。",
    );
    expect(capturedSlotPrompt).toContain("全新实时编辑的木门特写");

    await act(async () => {
      fireEvent.click(screen.getByTestId("step4-copy-prompt"));
    });
    expect(clipboardSpy.mock.calls.at(-1)?.[0]).toContain("全新实时编辑的木门特写");

    fireEvent.click(screen.getByTestId("step4-save-btn"));
    await waitFor(() => expect(savedStep4Prompts).toHaveLength(1));
    expect(savedStep4Prompts[0]).toContain("全新实时编辑的木门特写");
    expect(screen.getByTestId("step4-visual-body-input")).toHaveValue("全新实时编辑的木门特写");
    unmount();

    // Step 5 验证 + SW-P1-19 step5-reassemble-preview 锚点
    render(<VideosWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    await screen.findByTestId("step5-overview-input");
    expect(screen.getByTestId("step5-reassemble-preview")).toBeInTheDocument();

    const segTextarea = screen.getByLabelText("第 1 段动作链");
    fireEvent.change(segTextarea, { target: { value: "镜头1：全新实时动作链描述。" } });
    expect((screen.getByTestId("step5-assembled-prompt") as HTMLTextAreaElement).value).toContain("镜头1：全新实时动作链描述。");
    expect(capturedSlotPrompt).toContain("镜头1：全新实时动作链描述。");

    await act(async () => {
      fireEvent.click(screen.getByTestId("step5-copy-prompt"));
    });
    expect(clipboardSpy.mock.calls.at(-1)?.[0]).toContain("镜头1：全新实时动作链描述。");

    fireEvent.click(screen.getByTestId("step5-save-btn"));
    await waitFor(() => expect(savedStep5Prompts).toHaveLength(1));
    expect(savedStep5Prompts[0]).toContain("镜头1：全新实时动作链描述。");
    expect(screen.getByLabelText("第 1 段动作链")).toHaveValue("镜头1：全新实时动作链描述。");
  });

  it("SW-P1-08 (Step 4 & Step 5)：只读模式展示横幅、禁用写入控件与槽位、同时保留复制与预览", async () => {
    const clipboardSpy = installClipboardSpy();
    const view4 = makeStep4View();
    const view5 = makeStep5View();

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "readonly" }) },
        { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody(view4) },
        { method: "GET", path: "/api/project/prompts/step5", respond: () => okBody(view5) },
      ]),
    });

    const { unmount } = render(<ImagesWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    expect(await screen.findByTestId("step4-readonly-banner")).toBeInTheDocument();
    expect(screen.getByTestId("step4-save-btn")).toBeDisabled();
    expect(screen.getByTestId("add-keyframe-btn")).toBeDisabled();
    expect(screen.getByTestId("step4-select-candidate-1-1")).toBeDisabled();
    expect(screen.getByTestId("step4-crop-btn-ref-001")).toBeDisabled();
    expect(screen.getByTestId("step4-visual-body-input")).toHaveAttribute("readonly");
    expect(screen.getByTestId("step4-copy-prompt")).toBeEnabled();
    expect(screen.getByTestId("step4-compare-all-btn")).toBeEnabled();

    await act(async () => {
      fireEvent.click(screen.getByTestId("step4-copy-prompt"));
    });
    expect(clipboardSpy).toHaveBeenCalled();
    unmount();

    render(<VideosWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    expect(await screen.findByTestId("step5-readonly-banner")).toBeInTheDocument();
    expect(screen.getByTestId("step5-save-btn")).toBeDisabled();
    expect(screen.getByTestId("step5-reassemble-preview")).toBeDisabled();
    expect(screen.getByTestId("step5-select-candidate-1-1")).toBeDisabled();
    expect(screen.getByTestId("step5-crop-btn-ref-001")).toBeDisabled();
    expect(screen.getByTestId("step5-lead-input")).toHaveAttribute("readonly");
    expect(screen.getByTestId("step5-copy-prompt")).toBeEnabled();
  });

  it("SW-P1-21 & SW-P1-22 (Step 4 & Step 5)：晋升候选同步合入 libraryItems 供立即裁剪、「从库添加」支持>8条并过滤缺失/视频、防双击与热刷新保脏草稿", async () => {
    const items = Array.from({ length: 10 }, (_, idx) => makeLibraryItem(idx + 1));
    items.push(makeLibraryItem(11, { missingOnDisk: true, creatorView: { title: "磁盘缺失图", originLabel: "外部", intentLabel: "人物", strengthLabel: "均衡", usageSummary: "无" } }));
    items.push(makeLibraryItem(12, { mediaKind: "video", fileName: "clip.mp4", creatorView: { title: "视频片段资产", originLabel: "自生", intentLabel: "场景", strengthLabel: "均衡", usageSummary: "无" } }));

    let currentView4 = makeStep4View({ libraryItems: items });
    const promotedItem = makeLibraryItem(99, {
      id: "ref-promoted-99",
      creatorView: { title: "刚晋升垫图", originLabel: "自生", intentLabel: "场景", strengthLabel: "均衡", usageSummary: "已引用" },
    });

    let resolveSave: ((val: ReturnType<typeof okBody>) => void) | null = null;
    let saveCallCount = 0;

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody(currentView4) },
        { method: "POST", path: "/api/project/prompts/sync-reference-order", respond: () => okBody({ ok: true }) },
        {
          method: "POST",
          path: "/api/project/prompts/step4/preview",
          respond: () => okBody(currentView4.shots[0]!.keyframes[0]!),
        },
        {
          method: "POST",
          path: "/api/project/prompts/promote-candidate",
          respond: () =>
            okBody({
              deduplicated: false,
              item: promotedItem,
              slot: {
                id: promotedItem.id,
                referenceId: promotedItem.id,
                path: promotedItem.relativePath,
                sha256: SHA_C,
                title: "刚晋升垫图",
                intent: "scene_mood",
                strength: "balanced",
              },
            }),
        },
        {
          method: "POST",
          path: "/api/project/prompts/step4/save",
          respond: () => {
            saveCallCount += 1;
            return new Promise((resolve) => {
              resolveSave = resolve;
            });
          },
        },
      ]),
    });

    render(<ImagesWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    await screen.findByTestId("step4-promote-ref-1-1");

    // 1. 当作垫图后立即点击新槽位「裁剪」，应能打开 CropDialog
    fireEvent.click(screen.getByTestId("step4-promote-ref-1-1"));
    const cropBtn = await screen.findByTestId("step4-crop-btn-ref-promoted-99");
    fireEvent.click(cropBtn);
    expect(await screen.findByTestId("reference-crop-dialog")).toBeInTheDocument();
    fireEvent.click(within(screen.getByTestId("reference-crop-dialog")).getByRole("button", { name: "取消" }));

    // 2. 「从库添加」展示全部 10 条有效图片（含第 9、10 条），过滤缺失与视频项
    fireEvent.click(screen.getByRole("button", { name: "从库添加" }));
    const picker = await screen.findByTestId("step4-library-picker");
    expect(within(picker).getByText("角色参考 10")).toBeInTheDocument();
    expect(within(picker).queryByText("磁盘缺失图")).not.toBeInTheDocument();
    expect(within(picker).queryByText("视频片段资产")).not.toBeInTheDocument();

    // 3. 脏状态下触发 avw:project-config-updated，保留未保存的本地结构编辑
    fireEvent.change(screen.getByTestId("step4-visual-body-input"), { target: { value: "珍贵未保存草稿" } });
    currentView4 = makeStep4View({ workflowProfile: "standard", libraryItems: items });
    await act(async () => {
      window.dispatchEvent(new CustomEvent("avw:project-config-updated"));
    });
    await waitFor(() => expect(screen.getByTestId("step4-workflow-badge")).toHaveTextContent("标准"));
    expect(screen.getByTestId("step4-visual-body-input")).toHaveValue("珍贵未保存草稿");

    // 4. 连点保存只发出 1 次请求
    const saveBtn = screen.getByTestId("step4-save-btn");
    fireEvent.click(saveBtn);
    fireEvent.click(saveBtn);
    expect(saveCallCount).toBe(1);
    await act(async () => {
      resolveSave?.(okBody({ keyframe: currentView4.shots[0]!.keyframes[0]!, snapshotRelPath: ".avw/s.json" }));
    });
  });

  it("SW-P1-22 (补帧放弃清暂存 & CropDialog 非法输入与卸载竞态 & 删槽标点清理)", async () => {
    const stashKey = `step4:${SUMMARY_FIXTURE.projectRoot}:shot-001:keyframe-01`;
    clearHotExitStash(stashKey);

    // 1. ReferenceSlotBar 删槽清理残留括号与顿号
    expect(reindexPromptAfterRemoval("参考{{Image 1}}（林澈三视图）、{{Image 2}}（雨夜巷口场景图）。", 0)).toBe(
      "参考{{Image 1}}（雨夜巷口场景图）。",
    );
    expect(reindexPromptAfterRemoval("参考{{Mixed 1}}（A）、{{Mixed 2}}（B）。", 1)).toBe("参考{{Mixed 1}}（A）。");

    // 2. ReferenceSlotBar onDragEnd 重置且稳定 key
    const slots: AttachedReferenceSlot[] = [
      { id: "s1", path: "a.png", sha256: SHA_A, title: "图一", intent: "character", strength: "balanced" },
    ];
    const { unmount: unmountBar } = render(
      <ReferenceSlotBar slots={slots} projectRoot={SUMMARY_FIXTURE.projectRoot} onChangeSlots={vi.fn()} />,
    );
    const slotNode = screen.getByTestId("reference-slot-1");
    fireEvent.dragStart(slotNode);
    fireEvent.dragEnd(slotNode);
    unmountBar();

    // 3. CropDialog 非法空输入兜底为有限整数，且卸载后迟到 crop 返回不回调 onCropped/onClose
    let resolveCrop: ((val: ReturnType<typeof okBody>) => void) | null = null;
    const cropBodies: unknown[] = [];
    installDesktopStub({
      apiRequest: routingApiRequest([
        {
          method: "POST",
          path: "/api/project/references/ref-001/crop",
          respond: (_m, _p, body) => {
            cropBodies.push(body);
            return new Promise((resolve) => {
              resolveCrop = resolve;
            });
          },
        },
      ]),
    });
    const onCropped = vi.fn();
    const onClose = vi.fn();
    const { unmount: unmountCrop } = render(
      <CropDialog
        item={makeLibraryItem(1) as unknown as Parameters<typeof CropDialog>[0]["item"]}
        projectRoot={SUMMARY_FIXTURE.projectRoot}
        onClose={onClose}
        onCropped={onCropped}
      />,
    );
    fireEvent.change(screen.getByLabelText("X"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "裁切" }));
    expect(cropBodies[0]).toMatchObject({ rect: { x: 0, y: 0, width: 256, height: 256 } });
    unmountCrop();
    await act(async () => {
      resolveCrop?.(okBody({ crop: { id: "c1" }, item: makeLibraryItem(1) }));
    });
    expect(onCropped).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    // 4. 补帧放弃未保存改动时清理 hotExitStash
    const view4 = makeStep4View();
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody(view4) },
        {
          method: "POST",
          path: "/api/project/prompts/step4/keyframes/add",
          respond: () => okBody(view4.shots[0]!),
        },
      ]),
    });
    render(<ImagesWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    await screen.findByTestId("step4-visual-body-input");
    fireEvent.change(screen.getByTestId("step4-visual-body-input"), { target: { value: "待丢弃暂存内容" } });
    expect(readHotExitStash(stashKey)).not.toBeNull();
    fireEvent.click(screen.getByTestId("add-keyframe-btn"));
    fireEvent.click(await screen.findByTestId("prompt-nav-discard-btn"));
    await waitFor(() => expect(readHotExitStash(stashKey)).toBeNull());
  });

  it("SW-P2-05：externalRefsClient 契约、LightboxCompare initialIndex、Step 5 衔接帧空路径防护与无配乐冲突检测", async () => {
    const extPayloads: unknown[] = [];
    const view5 = makeStep5View({
      shots: [
        {
          ...makeStep5View().shots[0]!,
          transitionFrames: [
            {
              fileName: "empty.png",
              relPath: "",
              token: "@空路径衔接帧",
              matchedShotIds: ["shot-001"],
            },
          ],
        },
      ],
    });

    installDesktopStub({
      apiRequest: routingApiRequest([
        {
          method: "POST",
          path: "/api/project/external-refs",
          respond: (_m, _p, body) => {
            extPayloads.push(body);
            return okBody({ ref: { id: "ext-1" } });
          },
        },
        { method: "GET", path: "/api/project/prompts/step5", respond: () => okBody(view5) },
      ]),
    });

    await externalRefsClient.addExternalRef({
      path: "sample/ref.png",
      grant: "persistent",
      source: "selectFiles",
    });
    expect(extPayloads[0]).toEqual({
      path: "sample/ref.png",
      grant: "persistent",
      source: "selectFiles",
    });

    // LightboxCompare initialIndex 高亮第 2 项
    const { unmount: unmountLb } = render(
      <LightboxCompare
        title="对比测试"
        initialIndex={1}
        items={[
          { label: "图1", src: "data:image/png;base64,AA==" },
          { label: "图2", src: "data:image/png;base64,BB==" },
        ]}
        onClose={vi.fn()}
      />,
    );
    const figures = screen.getByTestId("reference-lightbox-compare").querySelectorAll("figure");
    expect(figures[1]).toHaveAttribute("data-active", "true");
    expect(figures[0]).not.toHaveAttribute("data-active");
    unmountLb();

    // Step 5 空路径衔接帧不输出 <img src="">，且末尾含「无配乐」仍检出「带配乐」冲突
    render(<VideosWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    const tfItem = await screen.findByTestId("step5-transition-frame-item");
    expect(tfItem.querySelector("img")).toBeNull();
    expect(tfItem).toHaveTextContent("暂无预览");

    fireEvent.change(screen.getByTestId("step5-assembled-prompt"), {
      target: { value: "镜头1：推门入室，带配乐。 无配乐、无字幕。" },
    });
    expect(await screen.findByTestId("step5-sound-conflict-alert")).toHaveTextContent("无配乐");
  });
});
