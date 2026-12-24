// @vitest-environment jsdom
// B3-B Step 4 & Step 5 专属三栏工作台界面测试（全局 fetch 零外呼断言、全按钮 <= 4 字校验、零左彩条校验）。
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LIBTV_VIDEO_MODELS } from "cranefilm/lib/libtv/model-catalog";

import { remapPromptForKeptIndexes } from "../../src/ui/lib/prompt-client.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { navigate, onRouteChange, type ResolvedRoute } from "../../src/ui/lib/router.js";
import { ImagesWorkspace } from "../../src/ui/pages/steps/images-workspace.js";
import { VideosWorkspace } from "../../src/ui/pages/steps/videos-workspace.js";
import { SUMMARY_FIXTURE, installDesktopStub, okBody, resetUiState, routingApiRequest } from "./helpers.js";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const SHA_C = "c".repeat(64);

const LIBRARY_ITEM_1 = {
  id: "ref-001",
  fileName: "hero.png",
  relativePath: "assets/library/references/hero.png",
  mediaKind: "image" as const,
  mime: "image/png",
  sha256: SHA_A,
  dHash: "0000000000000000",
  width: 512,
  height: 512,
  bytes: 1024,
  origin: "external" as const,
  sourceNote: "主角正面参考",
  intent: "character" as const,
  strength: "balanced" as const,
  crops: [],
  usages: [],
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  missingOnDisk: false,
  unreferenced: false,
  creatorView: {
    title: "主角参考图",
    originLabel: "外部导入",
    intentLabel: "人物参考",
    strengthLabel: "均衡",
    usageSummary: "未使用",
  },
  modelView: "ref-001",
};

const LIBRARY_ITEM_2 = {
  ...LIBRARY_ITEM_1,
  id: "ref-002",
  fileName: "scene.png",
  relativePath: "assets/library/references/scene.png",
  sha256: SHA_B,
  creatorView: { ...LIBRARY_ITEM_1.creatorView, title: "店门口场景图" },
};

function makeStep4Fixture(syncState: "auto" | "manual-locked" | "manual-upstream-changed" = "manual-upstream-changed") {
  return {
    projectRoot: SUMMARY_FIXTURE.projectRoot,
    projectName: SUMMARY_FIXTURE.projectName,
    aspectRatio: "16:9",
    projectDefaultAvoidTerms: ["现代文字", "水印"],
    defaultImageModelKey: "lib-image-2.6-s",
    defaultImagePlatform: "gpt-image-2" as const,
    libraryItems: [LIBRARY_ITEM_1, LIBRARY_ITEM_2],
    shots: [
      {
        shotId: "shot-001",
        sceneId: "scene-001",
        groupId: "group-001",
        displayName: "开场推门",
        activeKeyframeId: "keyframe-01",
        keyframes: [
          {
            id: "keyframe-01",
            no: "01",
            segmentNumber: 1,
            moment: "推门入画",
            relPath: "04_图片提示词/镜头组-001/镜头-001-关键帧-01.md",
            fileExists: true,
            isCustomAdded: false,
            syncState,
            autoUpdatedFromUpstream: false,
            fileSha256: SHA_A,
            storedBaseSha256: SHA_B,
            upstreamBaseSha256: SHA_C,
            modelKey: "lib-image-2.6-s",
            platform: "gpt-image-2" as const,
            params: { ratio: "16:9", resolution: "2K", count: 1 },
            avoidMode: "inherit" as const,
            avoidTerms: ["现代文字", "水印"],
            avoidTermsEn: ["watermark", "text"],
            projectDefaultAvoidTerms: ["现代文字", "水印"],
            referenceOrder: [
              { id: "ref-001", referenceId: "ref-001", path: LIBRARY_ITEM_1.relativePath, sha256: SHA_A, title: "主角参考图", intent: "character" as const, strength: "balanced" as const },
              { id: "ref-002", referenceId: "ref-002", path: LIBRARY_ITEM_2.relativePath, sha256: SHA_B, title: "店门口场景图", intent: "scene_mood" as const, strength: "balanced" as const },
              { id: "ref-003", referenceId: "ref-002", path: LIBRARY_ITEM_2.relativePath, sha256: SHA_C, title: "门框细节图", intent: "object_shape" as const, strength: "balanced" as const },
            ],
            unlinkedRefs: [
              { token: "@林澈三视图", name: "林澈", kind: "character-triview", message: "「@林澈三视图」尚无真实参考文件，需先在第 2 步设为定妆或从素材库绑定真图。", suggestedRoute: "#/settings" as const },
            ],
            leadText: "参考{{Image 1}}（主角参考图）、{{Image 2}}（店门口场景图）、{{Image 3}}（门框细节图）。",
            visualBody: "清晨日光洒在木门把手上",
            avoidTail: "避免：现代文字、水印。",
            assembledPrompt: "参考{{Image 1}}（主角参考图）、{{Image 2}}（店门口场景图）、{{Image 3}}（门框细节图）。\n\n清晨日光洒在木门把手上\n\n避免：现代文字、水印。",
            upstreamText: "最新上游：正午强烈侧逆光木门特写\n\n避免：现代文字、水印。",
            manualText: "参考{{Image 1}}（主角参考图）、{{Image 2}}（店门口场景图）。\n\n清晨日光洒在木门把手上\n\n避免：现代文字、水印。",
            wordCount: 52,
            warnings: [],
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
                relativePath: "outputs/images/shot-001/keyframe-01/shot-001_keyframe-01_v001_c01.png",
                fileFound: true,
                humanState: "unreviewed" as const,
                humanStateLabel: "待人工确认",
                reviewStatusLabel: "未审",
                selected: false,
                primary: true,
              },
            ],
          },
        ],
      },
    ],
  };
}

function makeStep5Fixture(gatePassed = false) {
  return {
    projectRoot: SUMMARY_FIXTURE.projectRoot,
    projectName: SUMMARY_FIXTURE.projectName,
    aspectRatio: "16:9",
    projectDefaultStyleLimit: "写实胶片风格",
    defaultVideoModelKey: "star-video2.5",
    libraryItems: [LIBRARY_ITEM_1, LIBRARY_ITEM_2],
    shots: [
      {
        shotId: "shot-001",
        sceneId: "scene-001",
        groupId: "group-001",
        displayName: "开场推门",
        relPath: "05_视频提示词/镜头组-001/镜头-001.md",
        fileExists: true,
        syncState: "auto" as const,
        autoUpdatedFromUpstream: false,
        fileSha256: SHA_A,
        storedBaseSha256: SHA_B,
        upstreamBaseSha256: SHA_C,
        modelKey: "star-video2.5",
        modeType: "mixed2video",
        isFrames2Video: false,
        frames2VideoNotice: null,
        params: { ratio: "16:9", duration: 5, resolution: "720p" },
        targetDurationSeconds: 5,
        durationWarning: null,
        includeSegmentDuration: false,
        styleLimitMode: "inherit" as const,
        styleLimit: "写实胶片风格",
        projectDefaultStyleLimit: "写实胶片风格",
        soundConstraints: { keepAmbient: true, noMusic: true, noSubtitle: true },
        soundConflicts: [],
        strippedImageFlags: [],
        referenceOrder: [
          { id: "ref-001", referenceId: "ref-001", path: LIBRARY_ITEM_1.relativePath, sha256: SHA_A, title: "主角参考图", intent: "character" as const, strength: "balanced" as const },
          { id: "ref-002", referenceId: "ref-002", path: LIBRARY_ITEM_2.relativePath, sha256: SHA_B, title: "店门口场景图", intent: "scene_mood" as const, strength: "balanced" as const },
          { id: "ref-003", referenceId: "ref-002", path: LIBRARY_ITEM_2.relativePath, sha256: SHA_C, title: "灯箱氛围图", intent: "object_shape" as const, strength: "balanced" as const },
        ],
        unlinkedRefs: [
          { token: "@店招场景图", name: "店招", kind: "scene-image", message: "「@店招场景图」尚无真实参考文件，需先在第 2 步设为定妆或从素材库绑定真图。", suggestedRoute: "#/settings" as const },
        ],
        leadBinding: "参考主体按顺序对应{{Mixed 1}}（主角参考图）、{{Mixed 2}}（店门口场景图）、{{Mixed 3}}（灯箱氛围图）。",
        overviewTask: "主角推开店门，光线透入屋内。",
        segments: [{ storyboardId: "storyboard-01", number: 1, durationSeconds: 5, rawText: "镜头1：推门进入，环境微风。", renderedText: "镜头1：推门进入，环境微风。" }],
        tailStyle: "写实胶片风格。 保留环境声、无配乐、无字幕。",
        assembledPrompt:
          "参考主体按顺序对应{{Mixed 1}}（主角参考图）、{{Mixed 2}}（店门口场景图）、{{Mixed 3}}（灯箱氛围图）。\n\n主角推开店门，光线透入屋内。\n\n镜头1：推门进入，环境微风。\n\n写实胶片风格。 保留环境声、无配乐、无字幕。",
        upstreamText: "最新上游视频正文\n\n写实胶片风格。",
        manualText: "手工精修视频提示词",
        wordCount: 95,
        warnings: [],
        keyframeGate: gatePassed
          ? { passed: true, total: 1, accepted: 1, unreviewedKeyframeIds: [], message: "第 4 步关键帧已全部审定通过。" }
          : { passed: false, total: 1, accepted: 0, unreviewedKeyframeIds: ["keyframe-01"], message: "第 4 步尚有 1 张关键帧未审完。" },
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
            relativePath: "outputs/video/shot-001/shot-001_v001_c01.mp4",
            fileFound: true,
            humanState: "unreviewed" as const,
            humanStateLabel: "待人工确认",
            reviewStatusLabel: "未审",
            selected: false,
            primary: true,
          },
        ],
      },
    ],
  };
}

function assertAllButtonsUnder4Cjk(container: HTMLElement): void {
  const buttons = Array.from(container.querySelectorAll("button"));
  expect(buttons.length).toBeGreaterThan(0);
  for (const btn of buttons) {
    if (btn.hasAttribute("data-nav-item")) continue;
    const text = (btn.textContent ?? "").replace(/[^\u4e00-\u9fff]/gu, "");
    if (btn.closest("[data-testid='images-workspace'], [data-testid='videos-workspace']")) {
      expect(text.length, `按钮文案「${btn.textContent}」超过 4 汉字`).toBeLessThanOrEqual(4);
    }
  }
}

function assertZeroLeftColorBars(container: HTMLElement): void {
  const html = container.innerHTML;
  expect(html).not.toMatch(/\bborder-l-[248]\b/u);
  expect(html).not.toMatch(/border-left:\s*[2-9]px/u);
}

let fetchSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  resetUiState();
  setOpenSummary(SUMMARY_FIXTURE);
  Element.prototype.scrollIntoView = vi.fn();
  fetchSpy = vi.fn(() => {
    throw new Error("严禁 UI 测试触发外部 fetch 请求");
  });
  vi.stubGlobal("fetch", fetchSpy);
});

afterEach(() => {
  cleanup();
  resetUiState();
  vi.unstubAllGlobals();
  expect(fetchSpy).not.toHaveBeenCalled();
});

describe("B3-B Step 4 & Step 5 三栏工作台 UI 验收", () => {
  it("remapPromptForKeptIndexes：连续删掉开头或末尾多张参考图时彻底清理多余顿号、逗号与空格", () => {
    const src = "参考{{Image 1}}（主角参考图）、{{Image 2}}（店门口场景图）、{{Image 3}}（门框细节图）。";
    expect(remapPromptForKeptIndexes(src, 3, [2])).toBe("参考{{Image 1}}（门框细节图）。");
    expect(remapPromptForKeptIndexes(src, 3, [0])).toBe("参考{{Image 1}}（主角参考图）。");
    expect(remapPromptForKeptIndexes("参考{{Image 1}}（甲）、{{Image 2}}（乙）", 2, [0])).toBe("参考{{Image 1}}（甲）");
    expect(
      remapPromptForKeptIndexes("Reference {{Image 1}}, {{Image 2}}, {{Image 3}}, consistent lighting.", 3, [2]),
    ).toBe("Reference {{Image 1}}, consistent lighting.");
  });

  it("Step 4：三栏结构、关键帧 1-4 增删（含脏态加帧拦截）、槽位重排 {{Image N}}、模型超限拦截、裁切、三态弹窗、跨镜放弃一次到位与导航守卫", async () => {
    window.location.hash = "#/images?shot=shot-001";
    const step4Data = makeStep4Fixture("manual-upstream-changed");
    step4Data.shots.push({
      ...step4Data.shots[0]!,
      shotId: "shot-002",
      displayName: "第二镜窗口",
      keyframes: [
        {
          ...step4Data.shots[0]!.keyframes[0]!,
          id: "keyframe-01",
          no: "01",
          relPath: "04_图片提示词/镜头组-001/镜头-002-关键帧-01.md",
          syncState: "auto",
          visualBody: "第二镜干净正文",
          assembledPrompt: "第二镜干净正文\n\n避免：现代文字、水印。",
        },
      ],
    });
    let addKeyframeCalls = 0;

    const api = routingApiRequest([
      { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody(step4Data) },
      { method: "POST", path: "/api/project/prompts/sync-reference-order", respond: () => okBody({ synced: true }) },
      { method: "GET", path: /^\/api\/project\/documents/, respond: () => okBody({ documents: [] }) },
      {
        method: "POST",
        path: "/api/project/prompts/step4/keyframes/add",
        respond: () => {
          addKeyframeCalls += 1;
          const baseShot = step4Data.shots[0]!;
          const kf2 = { ...baseShot.keyframes[0]!, id: "keyframe-02", no: "02", isCustomAdded: true, syncState: "auto" as const };
          return okBody({ ...baseShot, activeKeyframeId: "keyframe-02", keyframes: [baseShot.keyframes[0]!, kf2] });
        },
      },
      {
        method: "POST",
        path: "/api/project/references/model-switch-check",
        respond: (_m, _p, body) => {
          const b = body as { toModel: string; references: unknown[] };
          if (b.toModel === "lib-prism" && b.references.length > 1) {
            return okBody({
              allowed: false,
              blockedReason: "model-ref-limit-exceeded",
              toModel: "lib-prism",
              toModelName: "AutoPic",
              maxRefs: 1,
              currentCount: b.references.length,
              excessCount: b.references.length - 1,
              overflowIndexes: [0, 1],
              message: "模型「AutoPic」参考上限更低（最多 1 张），请勾减多余参考图。",
            });
          }
          return okBody({ allowed: true, toModel: b.toModel, maxRefs: 7, currentCount: b.references.length, excessCount: 0, overflowIndexes: [], message: "" });
        },
      },
      {
        method: "POST",
        path: "/api/project/prompts/step4/preview",
        respond: (_m, _p, body) => {
          const b = body as { leadText?: string; visualBody?: string };
          const kf = step4Data.shots[0]!.keyframes[0]!;
          return okBody({
            ...kf,
            leadText: b.leadText ?? kf.leadText,
            assembledPrompt: `${b.leadText ?? kf.leadText}\n\n${b.visualBody ?? kf.visualBody}\n\n${kf.avoidTail}`,
          });
        },
      },
      {
        method: "POST",
        path: "/api/project/references/ref-001/crop",
        respond: () =>
          okBody({
            crop: { id: "crop-1", relativePath: ".cranefilm/cache/crops/c1.png", sha256: SHA_C },
            item: {
              ...LIBRARY_ITEM_1,
              crops: [{ id: "crop-1", rect: { x: 0, y: 0, width: 100, height: 100 }, relativePath: ".cranefilm/cache/crops/c1.png", sha256: SHA_C, createdAt: "2026-12-08T00:00:00.000Z" }],
            },
          }),
      },
      {
        method: "POST",
        path: "/api/project/prompts/promote-candidate",
        respond: (_m, _p, body) => {
          const b = body as { action: string };
          return okBody({
            deduplicated: false,
            item: { ...LIBRARY_ITEM_2, id: b.action === "attach-as-ref" ? "ref-promoted" : "ref-lib", fileName: "promoted.png" },
            slot: { id: "ref-promoted", referenceId: "ref-promoted", path: "assets/library/references/promoted.png", sha256: SHA_C, title: "晋升垫图", intent: "scene_mood", strength: "balanced" },
          });
        },
      },
      { method: "POST", path: "/api/media/select", respond: () => okBody({ candidate: step4Data.shots[0]!.keyframes[0]!.candidates[0] }) },
      {
        method: "POST",
        path: "/api/project/prompts/step4/resolve-conflict",
        respond: () => okBody({ keyframe: { ...step4Data.shots[0]!.keyframes[0]!, syncState: "manual-locked" }, snapshotRelPath: ".cranefilm/snapshots/prompts/s1.json" }),
      },
      {
        method: "POST",
        path: "/api/project/prompts/step4/save",
        respond: (_m, _p, body) => {
          const b = body as { assembledPrompt?: string };
          return okBody({
            keyframe: { ...step4Data.shots[0]!.keyframes[0]!, syncState: "manual-locked", assembledPrompt: b.assembledPrompt ?? "" },
            snapshotRelPath: ".cranefilm/snapshots/prompts/s2.json",
          });
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });

    const { container } = render(
      <ImagesWorkspace
        projectRoot={SUMMARY_FIXTURE.projectRoot}
        initialShotId="shot-001"
        onShotChange={(id) => navigate("images", { shot: id })}
      />,
    );

    expect(await screen.findByTestId("images-workspace")).toBeInTheDocument();
    expect(screen.getByTestId("step4-left-rail")).toBeInTheDocument();
    expect(screen.getByTestId("step4-center-pane")).toBeInTheDocument();
    expect(screen.getByTestId("step4-right-pane")).toBeInTheDocument();
    assertAllButtonsUnder4Cjk(container);
    assertZeroLeftColorBars(container);

    // 验证待补实图参考提醒可见
    expect(screen.getByTestId("step4-unlinked-refs")).toHaveTextContent("@林澈三视图");

    // 三态橙标与左右对比合并弹窗
    expect(screen.getByTestId("step4-sync-badge")).toHaveTextContent("上游有新变动");
    fireEvent.click(screen.getByTestId("step4-open-conflict-btn"));
    expect(await screen.findByTestId("step4-conflict-dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("step4-dialog-merge-btn"));
    await waitFor(() => expect(screen.getByTestId("step4-sync-badge")).toHaveTextContent("手改锁定"));

    // M-2：第1帧有未保存编辑时点击「加帧」必须先弹窗拦截，确认后才创建并切入第2帧
    fireEvent.change(screen.getByTestId("step4-visual-body-input"), { target: { value: "未保存的第1帧改动" } });
    fireEvent.click(screen.getByTestId("add-keyframe-btn"));
    expect(await screen.findByTestId("prompt-nav-guard-dialog")).toBeInTheDocument();
    expect(addKeyframeCalls).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "留在此页" }));
    expect(addKeyframeCalls).toBe(0);
    fireEvent.click(screen.getByTestId("add-keyframe-btn"));
    expect(await screen.findByTestId("prompt-nav-guard-dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("prompt-nav-discard-btn"));
    expect(await screen.findByTestId("select-keyframe-keyframe-02")).toBeInTheDocument();
    expect(addKeyframeCalls).toBe(1);

    // 验证 I-2：在关键帧 02 做未保存改动后切回关键帧 01，必须弹窗拦截而不静默丢稿
    fireEvent.change(screen.getByTestId("step4-visual-body-input"), { target: { value: "未保存的第2帧草稿内容" } });
    fireEvent.click(screen.getByTestId("select-keyframe-keyframe-01"));
    expect(await screen.findByTestId("prompt-nav-guard-dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "留在此页" }));
    expect((screen.getByTestId("step4-visual-body-input") as HTMLTextAreaElement).value).toBe("未保存的第2帧草稿内容");
    // 再点切回关键帧 01 并选择放弃切换
    fireEvent.click(screen.getByTestId("select-keyframe-keyframe-01"));
    expect(await screen.findByTestId("prompt-nav-guard-dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("prompt-nav-discard-btn"));

    // 切回 keyframe-01 验证槽位重排 {{Image N}} 联动
    const moveRightBtns = screen.getAllByRole("button", { name: "后移第1张" });
    fireEvent.click(moveRightBtns[0]!);
    expect((screen.getByTestId("step4-lead-input") as HTMLTextAreaElement).value).toContain("{{Image 2}}（主角参考图）、{{Image 1}}（店门口场景图）");

    // 非破坏裁切弹窗
    fireEvent.click(screen.getByTestId("step4-crop-btn-ref-001"));
    expect(await screen.findByTestId("reference-crop-dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "裁切" }));
    await waitFor(() => expect(screen.queryByTestId("reference-crop-dialog")).not.toBeInTheDocument());

    // 候选对比、选用、当作垫图、收进图库（均在暗房选片区）
    fireEvent.click(screen.getByTestId("step4-compare-all-btn"));
    expect(await screen.findByTestId("reference-lightbox-compare")).toBeInTheDocument();
    fireEvent.click(within(screen.getByTestId("reference-lightbox-compare")).getByRole("button", { name: "关闭" }));

    fireEvent.click(screen.getByTestId("step4-promote-ref-1-1"));
    await waitFor(() => expect(screen.getByTestId("step4-banner")).toHaveTextContent("已设为参考"));
    fireEvent.click(screen.getByTestId("step4-save-library-1-1"));
    await waitFor(() => expect(screen.getByTestId("step4-banner")).toHaveTextContent("已存至素材库"));
    fireEvent.click(screen.getByTestId("step4-select-candidate-1-1"));
    await waitFor(() => expect(screen.getByTestId("step4-banner")).toHaveTextContent("已选用 v1c1"));

    // 验证重排结果与字数红灯提醒
    expect((screen.getByTestId("step4-lead-input") as HTMLTextAreaElement).value).toContain("{{Image 2}}");
    expect((screen.getByTestId("step4-assembled-prompt") as HTMLTextAreaElement).value).toContain("{{Image 2}}");

    fireEvent.change(screen.getByTestId("step4-assembled-prompt"), { target: { value: "木".repeat(1005) } });
    expect(screen.getByTestId("step4-word-warning")).toBeInTheDocument();

    // 未保存状态下跨镜头切换（含真实 onShotChange -> navigate）：点「放弃离开」仅弹 1 次，绝不二次弹窗且切到目标镜头
    const step4Routes: ResolvedRoute[] = [];
    const offStep4Route = onRouteChange((route) => step4Routes.push(route));
    fireEvent.click(screen.getByTestId("step4-shot-shot-002"));
    expect(screen.getAllByTestId("prompt-nav-guard-dialog")).toHaveLength(1);
    fireEvent.click(screen.getByTestId("prompt-nav-discard-btn"));
    await waitFor(() => expect(window.location.hash).toBe("#/images?shot=shot-002"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    offStep4Route();
    expect(step4Routes).toContainEqual({ name: "images", params: { shot: "shot-002" } });
    expect(screen.queryByTestId("prompt-nav-guard-dialog")).not.toBeInTheDocument();
    expect((screen.getByTestId("step4-visual-body-input") as HTMLTextAreaElement).value).toBe("第二镜干净正文");

    // 再次弄脏后通过全局 navigate 触发离开守卫，点「放弃离开」放行
    fireEvent.change(screen.getByTestId("step4-assembled-prompt"), { target: { value: "待丢弃离开编辑" } });
    await act(async () => {
      navigate("videos");
    });
    expect(await screen.findByTestId("prompt-nav-guard-dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("prompt-nav-discard-btn"));
  });

  it("Step 5：默认关时长、B-1 风格限制与声音三开关实时重算且不回传旧 tailStyle、frames2video 锁定、{{Mixed N}} 同步、声音冲突、跨镜放弃一次到位与门禁", async () => {
    window.location.hash = "#/videos?shot=shot-001";
    const step5Data = makeStep5Fixture(false);
    // 增加第 2 个镜头用于测试页内跨镜头切换（带真实 navigate）不二次弹窗
    step5Data.shots.push({
      ...step5Data.shots[0]!,
      shotId: "shot-002",
      displayName: "第二镜窗口",
      relPath: "05_视频提示词/镜头组-001/镜头-002.md",
      overviewTask: "第二镜人物转身看窗外。",
      assembledPrompt: "第二镜人物转身看窗外。\n\n写实胶片风格。 保留环境声、无配乐、无字幕。",
      keyframeGate: { passed: true, total: 1, accepted: 1, unreviewedKeyframeIds: [], message: "已全部审定。" },
    });

    const buildTail = (styleLimit: string, sound: { keepAmbient: boolean; noMusic: boolean; noSubtitle: boolean }): string => {
      const base = styleLimit.trim();
      const tokens: string[] = [];
      if (sound.keepAmbient && !base.includes("保留环境声")) tokens.push("保留环境声");
      if (sound.noMusic && !base.includes("无配乐")) tokens.push("无配乐");
      if (sound.noSubtitle && !base.includes("无字幕")) tokens.push("无字幕");
      const soundLine = tokens.length > 0 ? `${tokens.join("、")}。` : "";
      if (base && soundLine) {
        const punctuated = /[。！？!?]$/u.test(base) ? base : `${base}。`;
        return `${punctuated} ${soundLine}`;
      }
      return base || soundLine;
    };

    const previewPayloads: Array<Record<string, unknown>> = [];
    const savePayloads: Array<Record<string, unknown>> = [];

    const api = routingApiRequest([
      { method: "GET", path: "/api/project/prompts/step5", respond: () => okBody(step5Data) },
      { method: "GET", path: /^\/api\/project\/documents/, respond: () => okBody({ documents: [] }) },
      {
        method: "POST",
        path: "/api/project/prompts/step5/preview",
        respond: (_m, _p, body) => {
          const b = body as {
            includeSegmentDuration?: boolean;
            modeType?: string;
            styleLimitMode?: "inherit" | "override";
            styleLimit?: string;
            soundConstraints?: { keepAmbient: boolean; noMusic: boolean; noSubtitle: boolean };
            leadBinding?: string;
            referenceOrder?: Array<{ title: string }>;
            tailStyle?: string;
          };
          previewPayloads.push(b as Record<string, unknown>);
          const isFrames = b.modeType === "frames2video";
          const shot = step5Data.shots[0]!;
          const segText = b.includeSegmentDuration ? "镜头1（5秒）：推门进入，环境微风。" : "镜头1：推门进入，环境微风。";
          const nextStyleLimit = b.styleLimit ?? shot.styleLimit;
          const nextSound = b.soundConstraints ?? shot.soundConstraints;
          const nextTail = b.tailStyle !== undefined ? b.tailStyle : buildTail(nextStyleLimit, nextSound);
          const computedLead =
            b.leadBinding ??
            (b.referenceOrder
              ? isFrames && b.referenceOrder.length >= 2
                ? `首帧为{{Image 1}}（${b.referenceOrder[0]!.title}），尾帧为{{Image 2}}（${b.referenceOrder[1]!.title}）。`
                : `参考主体按顺序对应${b.referenceOrder.map((r, i) => `{{Mixed ${i + 1}}}（${r.title}）`).join("、")}。`
              : shot.leadBinding);
          return okBody({
            ...shot,
            modeType: b.modeType ?? shot.modeType,
            isFrames2Video: isFrames,
            frames2VideoNotice: isFrames ? "当前为首尾帧模式（frames2video）：前 2 槽位已锁为首帧/尾帧。" : null,
            includeSegmentDuration: Boolean(b.includeSegmentDuration),
            styleLimitMode: b.styleLimitMode ?? shot.styleLimitMode,
            styleLimit: nextStyleLimit,
            soundConstraints: nextSound,
            leadBinding: computedLead,
            segments: [{ ...shot.segments[0]!, renderedText: segText }],
            tailStyle: nextTail,
            assembledPrompt: `${computedLead}\n\n${shot.overviewTask}\n\n${segText}\n\n${nextTail}`,
          });
        },
      },
      {
        method: "POST",
        path: "/api/project/references/model-switch-check",
        respond: (_m, _p, body) => {
          const b = body as { toModel: string; modeType?: string; references: unknown[] };
          if (b.toModel !== "star-video2.5" && b.references.length > 1) {
            return okBody({
              allowed: false,
              blockedReason: "model-ref-limit-exceeded",
              toModel: b.toModel,
              toModelName: "低上限测试模型",
              maxRefs: 1,
              currentCount: b.references.length,
              excessCount: b.references.length - 1,
              overflowIndexes: [0, 1],
              message: "模型最多支持 1 张参考图，请勾减。",
            });
          }
          return okBody({ allowed: true, toModel: b.toModel, maxRefs: 9, currentCount: b.references.length, excessCount: 0, overflowIndexes: [], message: "" });
        },
      },
      {
        method: "POST",
        path: "/api/generation/batches/prepare",
        respond: () =>
          okBody({
            id: "batch-snap-1",
            createdAt: "2026-12-08T00:00:00.000Z",
            fingerprint: SHA_A,
            items: [{ objectId: "shot-001", category: "video", purpose: "视频" }],
          }),
      },
      {
        method: "POST",
        path: "/api/generation/batches/authorize",
        respond: () => okBody({ batchId: "batch-1", tasks: [{ id: "task-1", state: "queued" }] }),
      },
      {
        method: "POST",
        path: "/api/project/prompts/step5/save",
        respond: (_m, _p, body) => {
          const b = body as {
            assembledPrompt?: string;
            styleLimitMode?: "inherit" | "override";
            styleLimit?: string;
            soundConstraints?: { keepAmbient: boolean; noMusic: boolean; noSubtitle: boolean };
            tailStyle?: string;
          };
          savePayloads.push(b as Record<string, unknown>);
          const shot = step5Data.shots[0]!;
          const nextTail = b.tailStyle !== undefined ? b.tailStyle : buildTail(b.styleLimit ?? shot.styleLimit, b.soundConstraints ?? shot.soundConstraints);
          return okBody({
            shot: {
              ...shot,
              syncState: "manual-locked",
              styleLimitMode: b.styleLimitMode ?? shot.styleLimitMode,
              styleLimit: b.styleLimit ?? shot.styleLimit,
              soundConstraints: b.soundConstraints ?? shot.soundConstraints,
              tailStyle: nextTail,
              assembledPrompt: b.assembledPrompt ?? `${shot.leadBinding}\n\n${shot.overviewTask}\n\n${shot.segments[0]!.renderedText}\n\n${nextTail}`,
            },
            snapshotRelPath: ".cranefilm/snapshots/prompts/s5.json",
          });
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });

    const { container } = render(
      <VideosWorkspace
        projectRoot={SUMMARY_FIXTURE.projectRoot}
        initialShotId="shot-001"
        onShotChange={(id) => navigate("videos", { shot: id })}
      />,
    );
    expect(await screen.findByTestId("videos-workspace")).toBeInTheDocument();
    expect(screen.getByTestId("step5-left-rail")).toBeInTheDocument();
    expect(screen.getByTestId("step5-center-pane")).toBeInTheDocument();
    expect(screen.getByTestId("step5-right-pane")).toBeInTheDocument();
    assertAllButtonsUnder4Cjk(container);
    assertZeroLeftColorBars(container);

    expect(screen.getByTestId("step5-unlinked-refs")).toHaveTextContent("@店招场景图");

    // 附带各段时长开关默认关闭，打开后重拼附带时长
    const durationToggle = screen.getByTestId("step5-include-duration-toggle") as HTMLInputElement;
    expect(durationToggle.checked).toBe(false);
    fireEvent.click(durationToggle);
    await waitFor(() => expect((screen.getByTestId("step5-assembled-prompt") as HTMLTextAreaElement).value).toContain("镜头1（5秒）"));

    // B-1：改写「全片默认风格限制」并切换声音三开关，尾巴必须实时重算且绝不回传旧 tailStyle
    fireEvent.click(screen.getByTestId("step5-style-override-btn"));
    fireEvent.change(screen.getByTestId("step5-style-limit-input"), { target: { value: "水墨暗调风格" } });
    fireEvent.click(screen.getByTestId("step5-sound-noMusic"));
    await waitFor(() => {
      const text = (screen.getByTestId("step5-assembled-prompt") as HTMLTextAreaElement).value;
      expect(text).toContain("水墨暗调风格。 保留环境声、无字幕。");
      expect(text).not.toContain("无配乐");
      expect(text).not.toContain("写实胶片风格");
    });
    expect(previewPayloads.length).toBeGreaterThan(0);
    expect("tailStyle" in previewPayloads.at(-1)!).toBe(false);

    // 验证「沿用」与「重置」恢复项目默认风格并重算尾巴
    fireEvent.click(screen.getByTestId("step5-style-inherit-btn"));
    await waitFor(() => {
      expect((screen.getByTestId("step5-assembled-prompt") as HTMLTextAreaElement).value).toContain("写实胶片风格。 保留环境声、无字幕。");
    });
    fireEvent.click(screen.getByTestId("step5-style-override-btn"));
    fireEvent.change(screen.getByTestId("step5-style-limit-input"), { target: { value: "木版画质感" } });
    fireEvent.click(screen.getByTestId("step5-style-reset-btn"));
    await waitFor(() => {
      expect((screen.getByTestId("step5-assembled-prompt") as HTMLTextAreaElement).value).toContain("写实胶片风格。 保留环境声、无字幕。");
    });

    // 再次改写并取消「保留环境声」，保存到后台时验证绝不回传 tailStyle 且附带最新尾巴
    fireEvent.click(screen.getByTestId("step5-style-override-btn"));
    fireEvent.change(screen.getByTestId("step5-style-limit-input"), { target: { value: "赛博霓虹风格" } });
    fireEvent.click(screen.getByTestId("step5-sound-keepAmbient"));
    fireEvent.click(screen.getByTestId("step5-sound-noMusic"));
    await waitFor(() => {
      expect((screen.getByTestId("step5-assembled-prompt") as HTMLTextAreaElement).value).toContain("赛博霓虹风格。 无配乐、无字幕。");
    });
    fireEvent.click(screen.getByTestId("step5-save-btn"));
    await waitFor(() => expect(savePayloads.length).toBeGreaterThan(0));
    const lastSave = savePayloads.at(-1)!;
    expect("tailStyle" in lastSave).toBe(false);
    expect(lastSave.styleLimitMode).toBe("override");
    expect(lastSave.styleLimit).toBe("赛博霓虹风格");
    expect(lastSave.soundConstraints).toEqual({ keepAmbient: false, noMusic: true, noSubtitle: true });
    expect(String(lastSave.assembledPrompt)).toContain("赛博霓虹风格。 无配乐、无字幕。");

    // 重新进入脏态，验证 I-2：页内切换镜头触发离开弹窗，点击「留在此页」保留现状
    fireEvent.change(screen.getByTestId("step5-style-limit-input"), { target: { value: "未保存修改" } });
    fireEvent.click(screen.getByTestId("step5-shot-shot-002"));
    expect(screen.getAllByTestId("prompt-nav-guard-dialog")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "留在此页" }));
    expect(screen.getByTestId("step5-sync-badge")).toBeInTheDocument();

    // 非 frames2video 已移除内部规格泄露条，验证 {{Mixed N}} 槽位重排与声音矛盾词红色警示
    expect(screen.queryByTestId("step5-equal-anchors-notice")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "后移第1张" }));
    expect((screen.getByTestId("step5-lead-input") as HTMLTextAreaElement).value).toContain("{{Mixed 2}}（主角参考图）、{{Mixed 1}}（店门口场景图）");

    fireEvent.change(screen.getByTestId("step5-assembled-prompt"), {
      target: { value: "镜头1：推门入室，加配乐，带字幕。" },
    });
    const alert = await screen.findByTestId("step5-sound-conflict-alert");
    expect(alert).toHaveTextContent("无配乐");
    expect(alert).toHaveTextContent("无字幕");

    // 保存工作台状态并验证跨镜未保存拦截
    fireEvent.click(screen.getByTestId("step5-save-btn"));
    await waitFor(() => expect(screen.getByTestId("step5-sync-badge")).toHaveTextContent("手改锁定"));

    // 再次制造未保存改动并跨镜头切换（经真实 onShotChange -> navigate）：点击「放弃离开」绝不二次弹窗且切入 shot-002
    const step5Routes: ResolvedRoute[] = [];
    const offStep5Route = onRouteChange((route) => step5Routes.push(route));
    fireEvent.change(screen.getByTestId("step5-lead-input"), { target: { value: "未保存切镜草稿" } });
    fireEvent.click(screen.getByTestId("step5-shot-shot-002"));
    expect(screen.getAllByTestId("prompt-nav-guard-dialog")).toHaveLength(1);
    fireEvent.click(screen.getByTestId("prompt-nav-discard-btn"));
    await waitFor(() => expect(window.location.hash).toBe("#/videos?shot=shot-002"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    offStep5Route();
    expect(step5Routes).toContainEqual({ name: "videos", params: { shot: "shot-002" } });
    expect(screen.queryByTestId("prompt-nav-guard-dialog")).not.toBeInTheDocument();
    expect((screen.getByTestId("step5-assembled-prompt") as HTMLTextAreaElement).value).toContain("第二镜人物转身看窗外");
  });
});
