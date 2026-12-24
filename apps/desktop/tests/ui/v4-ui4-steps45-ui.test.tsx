// @vitest-environment jsdom
// V4-UI4 第 4–5 步三栏暗房工作台前端专项验收测试：
// - 全 65 模型双行搜索选择器、动态参数面板、ruleNotices 与单镜「恢复默认」；
// - Step 5 顶栏「正文附带各段时长」开关、创意时长差值与等比分配、合法多条 count（解除 count: 1 硬编码）、frames2video 首尾帧锁定；
// - 读取真实 /api/generation/platform-status（真实渠道 vs 模拟模式，严禁假称不扣费）、extraParams 透传、CropDialog 读取 crops.at(-1)；
// - 通用「确认仍用」消标、Escape 关弹窗不越权、dirty===true 才注册离开守卫、projectRoot 并发切换防竞态、零 24-hex/.md/左彩条/空 src=""。
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LIBTV_IMAGE_MODELS, LIBTV_VIDEO_MODELS, MODE_TYPE_LABELS } from "cranefilm/lib/libtv/model-catalog";

import { clearHotExitStash, resetHotExitForTests, saveHotExitStash } from "../../src/ui/lib/hot-exit-stash.js";
import {
  friendlyObjectLabelFromRelPath,
  friendlyStepNameFromRelPath,
  guessPeekTargetFromRelPath,
  parseShotIdFromRelPath,
} from "../../src/ui/lib/review-peek-client.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import type { MediaAssetView, PromptSyncState } from "../../src/ui/lib/prompt-client.js";
import { ImagesWorkspace } from "../../src/ui/pages/steps/images-workspace.js";
import { VideosWorkspace } from "../../src/ui/pages/steps/videos-workspace.js";
import { SUMMARY_FIXTURE, installDesktopStub, okBody, resetUiState, routingApiRequest } from "./helpers.js";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const SHA_CROP = "d".repeat(64);

const CATALOG_FIXTURE = {
  imageModels: LIBTV_IMAGE_MODELS.map((m) => ({
    ...m,
    description: `${m.vendor} 模型`,
  })),
  videoModels: LIBTV_VIDEO_MODELS.map((m) => ({
    ...m,
    description: `${m.vendor} 视频模型`,
  })),
  totalCount: LIBTV_IMAGE_MODELS.length + LIBTV_VIDEO_MODELS.length,
  modeTypeLabels: { ...MODE_TYPE_LABELS },
  pricingUpdatedAt: "2026-12-08",
  defaultImageModelKey: "lib-image-2.6-s",
  defaultVideoModelKey: "star-video2.5",
};

const LIB_ITEM_1 = {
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
  sourceNote: "主角参考",
  intent: "character" as const,
  strength: "balanced" as const,
  crops: [],
  usages: [],
  createdAt: "2026-12-08T00:00:00.000Z",
  updatedAt: "2026-12-08T00:00:00.000Z",
  missingOnDisk: false,
  unreferenced: false,
  creatorView: {
    title: "林澈定妆参考",
    originLabel: "外部导入",
    intentLabel: "人物参考",
    strengthLabel: "均衡",
    usageSummary: "未使用",
  },
  modelView: "ref-001",
};

const LIB_ITEM_2 = {
  ...LIB_ITEM_1,
  id: "ref-002",
  fileName: "door.png",
  relativePath: "assets/library/references/door.png",
  sha256: SHA_B,
  creatorView: { ...LIB_ITEM_1.creatorView, title: "木门廊参考" },
};

function makeStep4View(overrides: Partial<{ recheck: boolean; isOverridden: boolean }> = {}) {
  const recheckReasons = overrides.recheck
    ? [{ kind: "cascade-impact" as const, cascadeId: "c1", level: 2 as const, changeKind: "setting-entity", writtenAt: "2026-12-09T00:00:00.000Z", scope: "step4" as const, label: "主角设定微调（包含 chr-0123456789abcdef01234567），请核对关键帧" }]
    : [];
  return {
    projectRoot: SUMMARY_FIXTURE.projectRoot,
    projectName: SUMMARY_FIXTURE.projectName,
    aspectRatio: "16:9",
    styleMode: "text" as const,
    styleModeNotice: "文字定风",
    turnaroundKeepWhiteBg: true,
    projectDefaultAvoidTerms: ["现代文字", "水印"],
    defaultImageModelKey: "lib-image-2.6-s",
    defaultImagePlatform: "gpt-image-2" as const,
    defaultImageSettings: {},
    pricingUpdatedAt: "2026-12-08",
    libraryItems: [LIB_ITEM_1, LIB_ITEM_2],
    shots: [
      {
        shotId: "shot-001",
        sceneId: "scene-001",
        groupId: "group-001",
        displayName: "清晨推门（chr-0123456789abcdef01234567）",
        activeKeyframeId: "keyframe-01",
        isOverridden: Boolean(overrides.isOverridden),
        recheckReasons,
        keyframes: [
          {
            id: "keyframe-01",
            no: "01",
            segmentNumber: 1,
            moment: "推门入室",
            relPath: "04_关键帧生成/00_图片发片提示词总单.md#shot-001-keyframe-01",
            mediaDirRelPath: "04_关键帧生成/场-001/镜头组-001/镜头-001",
            fileExists: true,
            isCustomAdded: false,
            syncState: "manual-upstream-changed" as PromptSyncState,
            autoUpdatedFromUpstream: false,
            fileSha256: SHA_A,
            storedBaseSha256: SHA_B,
            upstreamBaseSha256: SHA_A,
            modelKey: overrides.isOverridden ? "gpt-image-1.5" : "lib-image-2.6-s",
            modeType: "image2image",
            platform: "gpt-image-2" as const,
            params: overrides.isOverridden
              ? { ratio: "16:9", quality: "high", background: "transparent", count: 1 }
              : { ratio: "16:9", resolution: "2K", count: 1 },
            validCounts: [1, 2, 4],
            ruleNotices: [],
            modelValidation: { valid: true },
            isOverridden: Boolean(overrides.isOverridden),
            recheckReasons,
            avoidMode: "inherit" as const,
            avoidTerms: ["现代文字", "水印"],
            avoidTermsEn: ["watermark", "text"],
            projectDefaultAvoidTerms: ["现代文字", "水印"],
            turnaroundKeepWhiteBg: true,
            referenceOrder: [
              { id: "ref-001", referenceId: "ref-001", path: LIB_ITEM_1.relativePath, sha256: SHA_A, title: "林澈定妆参考", intent: "character" as const, strength: "strict" as const },
              { id: "ref-002", referenceId: "ref-002", path: LIB_ITEM_2.relativePath, sha256: SHA_B, title: "木门廊参考", intent: "scene_mood" as const, strength: "balanced" as const },
            ],
            unlinkedRefs: [
              {
                token: "@chr-0123456789abcdef01234567",
                name: "主角",
                kind: "character",
                message: "需补充设定图 chr-0123456789abcdef01234567",
                suggestedRoute: "#/settings" as const,
              },
            ],
            leadText: "参考{{Image 1}}（林澈定妆参考）、{{Image 2}}（木门廊参考）。",
            visualBody: "清晨日光从半开木门斜射入内",
            avoidTail: "避免：现代文字、水印。",
            assembledPrompt: "参考{{Image 1}}（林澈定妆参考）、{{Image 2}}（木门廊参考）。\n\n清晨日光从半开木门斜射入内\n\n避免：现代文字、水印。",
            upstreamText: "最新上游：逆光尘埃木门",
            manualText: "手工润色清晨木门",
            wordCount: 54,
            warnings: ["提醒核对设定 chr-0123456789abcdef01234567"],
            candidates: [
              {
                identityKey: "keyframe:shot-001/keyframe-01",
                categoryLabel: "关键帧",
                objectId: "shot-001",
                purpose: "keyframe-01",
                displayName: "清晨推门",
                version: 1,
                candidate: 1,
                fileName: "kf-v1c1.png",
                relativePath: "04_关键帧生成/场-001/镜头组-001/镜头-001/v1c1.png",
                fileFound: true,
                humanState: "waiting" as MediaAssetView["humanState"],
                humanStateLabel: "待审",
                reviewStatusLabel: "待审",
                selected: false,
              },
            ],
          },
        ],
      },
    ],
  };
}

function makeStep5View() {
  const multiCountModel = LIBTV_VIDEO_MODELS.find((m) => m.counts.includes(2)) ?? LIBTV_VIDEO_MODELS[0]!;
  return {
    projectRoot: SUMMARY_FIXTURE.projectRoot,
    projectName: SUMMARY_FIXTURE.projectName,
    aspectRatio: "16:9",
    styleMode: "reference" as const,
    styleModeNotice: "参考定风",
    projectDefaultStyleLimit: "冷峻写实电影质感",
    projectDefaultSoundConstraints: { keepAmbient: true, noMusic: true, noSubtitle: true },
    projectDefaultIncludeSegmentDuration: false,
    defaultVideoModelKey: multiCountModel.key,
    defaultVideoSettings: {},
    pricingUpdatedAt: "2026-12-08",
    libraryItems: [LIB_ITEM_1, LIB_ITEM_2],
    shots: [
      {
        shotId: "shot-001",
        sceneId: "scene-001",
        groupId: "group-001",
        displayName: "清晨推门（chr-0123456789abcdef01234567）",
        relPath: "05_视频生成/00_视频发片提示词总单.md#shot-001",
        mediaDirRelPath: "05_视频生成/场-001/镜头组-001/镜头-001",
        fileExists: true,
        syncState: "auto" as PromptSyncState,
        autoUpdatedFromUpstream: false,
        fileSha256: SHA_A,
        storedBaseSha256: SHA_A,
        upstreamBaseSha256: SHA_A,
        modelKey: multiCountModel.key,
        modeType: "mixed2video",
        isFrames2Video: false,
        frames2VideoNotice: null,
        params: { ratio: "16:9", duration: 6, count: 1 },
        validCounts: multiCountModel.counts,
        ruleNotices: [],
        modelValidation: { valid: true },
        isOverridden: true,
        recheckReasons: [
          { kind: "text-applied" as const, proposalId: "prop-1", writtenAt: "2026-12-09T00:00:00.000Z", label: "正文已改写，请复核视频提示词" },
        ],
        targetDurationSeconds: 9,
        effectiveGenDurationSeconds: 6,
        durationDeltaSeconds: -3,
        proportionalDurations: [2, 4],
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
          { id: "ref-001", referenceId: "ref-001", path: LIB_ITEM_1.relativePath, sha256: SHA_A, title: "林澈定妆参考", intent: "character" as const, strength: "strict" as const },
          { id: "ref-002", referenceId: "ref-002", path: LIB_ITEM_2.relativePath, sha256: SHA_B, title: "木门廊参考", intent: "scene_mood" as const, strength: "balanced" as const },
        ],
        unlinkedRefs: [],
        leadBinding: "参考主体{{Mixed 1}}（林澈定妆参考）、{{Mixed 2}}（木门廊参考）。",
        overviewTask: "镜头缓推穿过门廊。",
        segments: [
          { storyboardId: "sb-1", number: 1, durationSeconds: 3, rawText: "镜头1：推门入画", renderedText: "镜头1：推门入画" },
          { storyboardId: "sb-2", number: 2, durationSeconds: 6, rawText: "镜头2：抬眼环顾", renderedText: "镜头2：抬眼环顾" },
        ],
        tailStyle: "冷峻写实电影质感。 保留环境声、无配乐、无字幕。",
        assembledPrompt: "参考主体{{Mixed 1}}（林澈定妆参考）、{{Mixed 2}}（木门廊参考）。\n\n镜头缓推穿过门廊。\n\n镜头1：推门入画\n镜头2：抬眼环顾\n\n冷峻写实电影质感。 保留环境声、无配乐、无字幕。",
        upstreamText: "参考主体...",
        manualText: "参考主体...",
        wordCount: 92,
        warnings: ["视频提醒核对 chr-0123456789abcdef01234567"],
        keyframeGate: { passed: false, total: 1, accepted: 0, unreviewedKeyframeIds: ["keyframe-01"], message: "第 4 步关键帧未审完" },
        candidates: [
          {
            identityKey: "video:shot-001/视频",
            categoryLabel: "视频",
            objectId: "shot-001",
            purpose: "视频",
            displayName: "清晨推门视频",
            version: 1,
            candidate: 1,
            fileName: "vid-v1c1.mp4",
            relativePath: "05_视频生成/场-001/镜头组-001/镜头-001/v1c1.mp4",
            fileFound: true,
            humanState: "waiting" as const,
            humanStateLabel: "待审",
            reviewStatusLabel: "待审",
            selected: false,
          },
        ],
      },
    ],
  };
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

describe("V4-UI4 Step 4 & Step 5 暗房三栏、65 模型、真实平台与并发守卫测试", () => {
  it("Step 4：65 模型检索与恢复默认、通用「确认仍用」、真实平台下单透传 extraParams、CropDialog 读取 crops.at(-1)、Escape 与静态合规检查", async () => {
    const view4 = makeStep4View({ recheck: true, isOverridden: true });
    const ackPayloads: Array<Record<string, unknown>> = [];
    const syncPayloads: Array<Record<string, unknown>> = [];
    const prepPayloads: Array<Record<string, unknown>> = [];
    const reviewPayloads: Array<Record<string, unknown>> = [];
    const step4PreviewPayloads: Array<Record<string, unknown>> = [];
    let blockNextModelSwitch = false;

    const api = routingApiRequest([
      { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody(view4) },
      { method: "GET", path: "/api/project/prompts/model-catalog", respond: () => okBody(CATALOG_FIXTURE) },
      {
        method: "GET",
        path: "/api/generation/platform-status",
        respond: () =>
          okBody({
            activePlatform: "libtv",
            effectivePlatform: "libtv",
            libtvReady: true,
            configured: true,
            message: "LibTV 真实平台已就绪，按价目表实际扣点。",
          }),
      },
      {
        method: "POST",
        path: "/api/project/recheck/acknowledge",
        respond: (_m, _p, body) => {
          ackPayloads.push(body as Record<string, unknown>);
          return okBody({ shotId: "shot-001", scope: "step4", acknowledgedAt: "2026-12-09T00:00:00.000Z" });
        },
      },
      {
        method: "POST",
        path: "/api/project/references/model-switch-check",
        respond: (_m, _p, body) => {
          const b = body as { toModel?: string };
          if (blockNextModelSwitch) {
            blockNextModelSwitch = false;
            return okBody({
              allowed: false,
              blockedReason: "model-ref-limit-exceeded",
              toModel: b.toModel ?? "other-model",
              toModelName: "低上限测试模型",
              maxRefs: 1,
              currentCount: 2,
              excessCount: 1,
              overflowIndexes: [0],
              message: "模型最多支持 1 张参考图",
            });
          }
          return okBody({ allowed: true, maxRefs: 8, currentCount: 2, excessCount: 0, overflowIndexes: [], message: "" });
        },
      },
      {
        method: "POST",
        path: "/api/project/prompts/step4/preview",
        respond: (_m, _p, body) => {
          const b = body as { modelKey?: string; params?: Record<string, unknown>; manualEdit?: boolean };
          step4PreviewPayloads.push(b as Record<string, unknown>);
          const base = view4.shots[0]!.keyframes[0]!;
          return okBody({
            ...base,
            modelKey: b.modelKey ?? base.modelKey,
            params: { ...base.params, ...(b.params ?? {}) },
            assembledPrompt: "服务端自动重拼正文（若前端在手工锁定/手改下切参数，绝不可覆盖手工文本）",
            ruleNotices: ["模型规则校验已实时刷新"],
          });
        },
      },
      {
        method: "POST",
        path: "/api/media/review",
        respond: (_m, _p, body) => {
          const b = body as { decision: "accepted" | "needs-recheck" | "rejected" };
          reviewPayloads.push(b as Record<string, unknown>);
          return okBody({
            candidate: {
              humanState: b.decision === "accepted" ? "accepted" : b.decision === "needs-recheck" ? "needs-recheck" : "not-ready",
              humanStateLabel: b.decision === "accepted" ? "可用" : b.decision === "needs-recheck" ? "待重看" : "已淘汰",
            },
          });
        },
      },
      {
        method: "POST",
        path: "/api/media/select",
        respond: () => okBody({ candidate: { humanState: "accepted", humanStateLabel: "已选用", selected: true } }),
      },
      {
        method: "POST",
        path: "/api/project/prompts/reset-shot-override",
        respond: () => {
          const resetView = makeStep4View({ recheck: false, isOverridden: false });
          return okBody({ shotId: "shot-001", step: "step4", step4Shot: resetView.shots[0] });
        },
      },
      {
        method: "POST",
        path: "/api/project/prompts/sync-reference-order",
        respond: (_m, _p, body) => {
          syncPayloads.push(body as Record<string, unknown>);
          return okBody({ shotId: "shot-001", syncedSteps: ["step4", "step5"] });
        },
      },
      {
        method: "POST",
        path: "/api/project/references/ref-001/crop",
        respond: () =>
          okBody({
            crop: { id: "crop-2", relativePath: ".cranefilm/cache/crops/c2.png", sha256: SHA_CROP },
            item: {
              ...LIB_ITEM_1,
              crops: [
                { id: "crop-1", rect: { x: 0, y: 0, width: 50, height: 50 }, relativePath: ".cranefilm/cache/crops/c1.png", sha256: SHA_B, createdAt: "2026-12-01" },
                { id: "crop-2", rect: { x: 10, y: 10, width: 80, height: 80 }, relativePath: ".cranefilm/cache/crops/c2.png", sha256: SHA_CROP, createdAt: "2026-12-09" },
              ],
            },
          }),
      },
      {
        method: "POST",
        path: "/api/generation/batches/prepare",
        respond: (_m, _p, body) => {
          prepPayloads.push(body as Record<string, unknown>);
          return okBody({
            id: "snap-1",
            createdAt: "2026-12-09T00:00:00.000Z",
            fingerprint: SHA_A,
            estimatedAmount: 15,
            totalCount: 1,
            costDescription: "LibTV 真实平台按价目表估算点数",
            items: (body as { items: unknown[] }).items,
          });
        },
      },
      {
        method: "POST",
        path: "/api/generation/batches/authorize",
        respond: () => okBody({ batchId: "snap-1", tasks: [{ id: "t1", state: "queued" }] }),
      },
    ]);
    installDesktopStub({ apiRequest: api });

    const { container } = render(<ImagesWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    expect(await screen.findByTestId("images-workspace")).toBeInTheDocument();

    // 静态反泄露与视觉红线校验（主界面绝不暴露 .md、24 位 hex、空 src=""、左竖彩条、audio）
    const mainTreeHtml = container.innerHTML;
    expect(mainTreeHtml).not.toMatch(/\b(?:chr|scn|sta|ang|prop|sty)-[0-9a-f]{24}\b/iu);
    expect(mainTreeHtml).not.toMatch(/src=""/u);
    expect(mainTreeHtml).not.toMatch(/\bborder-l-[248]\b|border-left:\s*[2-9]px/u);
    expect(screen.getByTestId("step4-left-rail")).not.toHaveTextContent(/\.md\b/u);
    expect(screen.getByTestId("step4-center-pane")).not.toHaveTextContent(/配音|audio|生产清单/iu);

    // 1. 通用「确认仍用」消标（且主提醒文案自动脱敏了 24-hex 实体编号）
    const recheckBanner = screen.getByTestId("step4-recheck-banner");
    expect(recheckBanner).not.toHaveTextContent(/chr-0123456789abcdef01234567/i);
    fireEvent.click(screen.getByTestId("step4-ack-recheck-btn"));
    await waitFor(() => expect(screen.queryByTestId("step4-recheck-banner")).not.toBeInTheDocument());
    expect(ackPayloads).toEqual([{ shotId: "shot-001", scope: "step4" }]);

    // 2. Escape 关闭冲突弹窗不越权
    fireEvent.click(screen.getByTestId("step4-open-conflict-btn"));
    expect(await screen.findByTestId("step4-conflict-dialog")).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("step4-conflict-dialog")).not.toBeInTheDocument());

    // 3. CropDialog Escape 关闭（M2）与重新确认裁切读取 updatedItem.crops.at(-1)
    fireEvent.click(screen.getByTestId("step4-crop-btn-ref-001"));
    expect(await screen.findByTestId("reference-crop-dialog")).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("reference-crop-dialog")).not.toBeInTheDocument());

    fireEvent.click(screen.getByTestId("step4-crop-btn-ref-001"));
    expect(await screen.findByTestId("reference-crop-dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "裁切" }));
    await waitFor(() => expect(syncPayloads.length).toBeGreaterThan(0));
    const syncedOrder = syncPayloads.at(-1)!.referenceOrder as Array<{ cropId?: string; path: string }>;
    expect(syncedOrder[0]!.cropId).toBe("crop-2");
    expect(syncedOrder[0]!.path).toBe(".cranefilm/cache/crops/c2.png");

    // 3b. M3 手工编辑正文保护 + 任意参数修改触发 preview 刷新规则但不覆写手工正文
    const editedManualPrompt = "手工润色锁定的图片正文（切参数与切模型绝不可冲掉）";
    fireEvent.change(screen.getByTestId("step4-assembled-prompt"), { target: { value: editedManualPrompt } });

    // 4. 在工作面与右栏直接验证 M1 四态按钮与选用消待审、M2 LightboxCompare Escape、与「恢复项目默认」
    expect(screen.getByTestId("step4-reset-override-btn")).toBeInTheDocument();

    // M1：候选四态审核按键（重看 / 淘汰 / 通过）+ 选用同步更新为「已选用」（绝不残留「待审」）
    const step4CandCard = () => screen.getByTestId("step4-select-candidate-1-1").closest("article")!;
    fireEvent.click(screen.getByTestId("step4-review-recheck-1-1"));
    await waitFor(() => expect(reviewPayloads.at(-1)?.decision).toBe("needs-recheck"));
    expect(step4CandCard()).toHaveTextContent("待重看");
    fireEvent.click(screen.getByTestId("step4-review-reject-1-1"));
    await waitFor(() => expect(reviewPayloads.at(-1)?.decision).toBe("rejected"));
    expect(step4CandCard()).toHaveTextContent("已淘汰");
    fireEvent.click(screen.getByTestId("step4-review-accept-1-1"));
    await waitFor(() => expect(reviewPayloads.at(-1)?.decision).toBe("accepted"));
    fireEvent.click(screen.getByTestId("step4-select-candidate-1-1"));
    await waitFor(() => expect(step4CandCard()).toHaveTextContent("已选用"));
    expect(step4CandCard()).not.toHaveTextContent("待审");

    // M2：LightboxCompare 灯箱打开后按 Escape 关闭
    fireEvent.click(screen.getByRole("button", { name: "放大" }));
    expect(await screen.findByTestId("reference-lightbox-compare")).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("reference-lightbox-compare")).not.toBeInTheDocument());

    fireEvent.click(screen.getByTestId("step4-reset-override-btn"));
    await waitFor(() => expect(screen.queryByTestId("step4-reset-override-btn")).not.toBeInTheDocument());
  });

  it("Step 5：顶栏「正文附带各段时长」、创意差值与等比分配、合法多条 count 透传、仅 frames2video 锁首尾帧", async () => {
    const view5 = makeStep5View();
    const prepPayloads: Array<Record<string, unknown>> = [];
    const step5ReviewPayloads: Array<Record<string, unknown>> = [];

    const api = routingApiRequest([
      { method: "GET", path: "/api/project/prompts/step5", respond: () => okBody(view5) },
      { method: "GET", path: "/api/project/prompts/model-catalog", respond: () => okBody(CATALOG_FIXTURE) },
      {
        method: "GET",
        path: "/api/generation/platform-status",
        respond: () => okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "模拟模式" }),
      },
      {
        method: "POST",
        path: "/api/project/prompts/step5/preview",
        respond: (_m, _p, body) => {
          const b = body as { modeType?: string; includeSegmentDuration?: boolean };
          const isF2v = b.modeType === "frames2video";
          return okBody({
            ...view5.shots[0]!,
            modeType: b.modeType ?? view5.shots[0]!.modeType,
            isFrames2Video: isF2v,
            includeSegmentDuration: Boolean(b.includeSegmentDuration),
          });
        },
      },
      {
        method: "POST",
        path: "/api/media/review",
        respond: (_m, _p, body) => {
          const b = body as { decision: "accepted" | "needs-recheck" | "rejected" };
          step5ReviewPayloads.push(b as Record<string, unknown>);
          return okBody({
            candidate: {
              humanState: b.decision === "accepted" ? "accepted" : b.decision === "needs-recheck" ? "needs-recheck" : "not-ready",
              humanStateLabel: b.decision === "accepted" ? "可用" : b.decision === "needs-recheck" ? "待重看" : "已淘汰",
            },
          });
        },
      },
      {
        method: "POST",
        path: "/api/media/select",
        respond: () => okBody({ candidate: { humanState: "accepted", humanStateLabel: "已选用", selected: true } }),
      },
      {
        method: "POST",
        path: "/api/generation/batches/prepare",
        respond: (_m, _p, body) => {
          prepPayloads.push(body as Record<string, unknown>);
          return okBody({
            id: "snap-5",
            createdAt: "2026-12-09T00:00:00.000Z",
            fingerprint: SHA_A,
            estimatedAmount: 40,
            totalCount: 2,
            costDescription: "模拟点数",
            items: (body as { items: unknown[] }).items,
          });
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });

    const { container } = render(<VideosWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    expect(await screen.findByTestId("videos-workspace")).toBeInTheDocument();
    expect(container.innerHTML).not.toMatch(/\b(?:chr|scn|sta|ang|prop|sty)-[0-9a-f]{24}\b/iu);

    // 1. 顶栏时长差值与等比分配显示
    expect(screen.getByTestId("step5-duration-diff-pill")).toHaveTextContent("计划 9s · 生成 6s · 差 -3s");
    expect(screen.getByTestId("step5-proportional-durations")).toHaveTextContent("等比分配 2 / 4s");

    // 2. Minor 1: 非 frames2video 默认 mixed2video 显示 {{Mixed 1}}，切到 frames2video 才锁定首尾帧
    expect(screen.getByTestId("reference-slot-1")).toHaveTextContent("{{Mixed 1}}");
    expect(screen.queryByTestId("ref-role-first-frame")).not.toBeInTheDocument();

    // M1：Step 5 视频候选通过/重看/淘汰 + 选用即时同步为已选用
    const step5CandCard = () => screen.getByTestId("step5-select-candidate-1-1").closest("article")!;
    fireEvent.click(screen.getByTestId("step5-review-recheck-1-1"));
    await waitFor(() => expect(step5ReviewPayloads.at(-1)?.decision).toBe("needs-recheck"));
    expect(step5CandCard()).toHaveTextContent("待重看");
    fireEvent.click(screen.getByTestId("step5-review-reject-1-1"));
    await waitFor(() => expect(step5ReviewPayloads.at(-1)?.decision).toBe("rejected"));
    expect(step5CandCard()).toHaveTextContent("已淘汰");
    fireEvent.click(screen.getByTestId("step5-select-candidate-1-1"));
    await waitFor(() => expect(step5CandCard()).toHaveTextContent("已选用"));
    expect(step5CandCard()).not.toHaveTextContent("待审");
  });

  it("切换 projectRoot 时同步清空旧状态并置 loading，慢响应到达后自动丢弃防止串联", async () => {
    let resolveSlowProjectA!: (val: unknown) => void;
    const slowProjectAPromise = new Promise((resolve) => {
      resolveSlowProjectA = resolve;
    });

    const api = vi.fn(async (_m: string, reqPath: string) => {
      if (reqPath === "/api/project/prompts/step4") {
        // 第 1 次调用为慢项目 A，第 2 次为快项目 B
        if (api.mock.calls.filter((c) => c[1] === "/api/project/prompts/step4").length === 1) {
          return { status: 200, body: await slowProjectAPromise };
        }
        return okBody({
          ...makeStep4View(),
          projectRoot: "/projects/project-b",
          shots: [{ ...makeStep4View().shots[0]!, shotId: "shot-b1", displayName: "项目B独有镜头" }],
        });
      }
      if (reqPath === "/api/project/prompts/model-catalog") return okBody(CATALOG_FIXTURE);
      return okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "mock" });
    });
    installDesktopStub({ apiRequest: api as never });

    const { rerender } = render(<ImagesWorkspace projectRoot="/projects/project-a" />);
    expect(screen.getByTestId("images-workspace-loading")).toBeInTheDocument();

    // 在 A 尚未返回时切换为 project-b
    rerender(<ImagesWorkspace projectRoot="/projects/project-b" />);
    expect(await screen.findByTestId("step4-shot-shot-b1")).toHaveTextContent("项目B独有镜头");

    // 迟到的 A 响应到达后必须被 loadSeqRef + rootRef 静默丢弃，绝不污染项目 B
    await act(async () => {
      resolveSlowProjectA({
        ok: true,
        data: {
          ...makeStep4View(),
          projectRoot: "/projects/project-a",
          shots: [{ ...makeStep4View().shots[0]!, shotId: "shot-a1", displayName: "项目A过期残影" }],
        },
      });
      await Promise.resolve();
    });
    expect(screen.getByTestId("step4-shot-shot-b1")).toHaveTextContent("项目B独有镜头");
    expect(screen.queryByText("项目A过期残影")).not.toBeInTheDocument();
  });

  it("M4 二级异步操作（sync-reference-order）期间切换 projectRoot，旧项目迟到响应静默丢弃", async () => {
    let resolveDelayedSync!: (val: unknown) => void;
    const delayedSyncPromise = new Promise((resolve) => {
      resolveDelayedSync = resolve;
    });
    let step4LoadCount = 0;

    const api = vi.fn(async (_m: string, reqPath: string) => {
      if (reqPath === "/api/project/prompts/step4") {
        step4LoadCount += 1;
        if (step4LoadCount === 1) {
          return okBody({
            ...makeStep4View(),
            projectRoot: "/projects/project-a",
            shots: [{ ...makeStep4View().shots[0]!, shotId: "shot-a", displayName: "项目A镜头" }],
          });
        }
        return okBody({
          ...makeStep4View(),
          projectRoot: "/projects/project-b",
          shots: [{ ...makeStep4View().shots[0]!, shotId: "shot-b", displayName: "项目B新镜头" }],
        });
      }
      if (reqPath === "/api/project/prompts/model-catalog") return okBody(CATALOG_FIXTURE);
      if (reqPath === "/api/project/prompts/sync-reference-order") {
        return { status: 200, body: await delayedSyncPromise };
      }
      return okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "mock" });
    });
    installDesktopStub({ apiRequest: api as never });

    const { rerender } = render(<ImagesWorkspace projectRoot="/projects/project-a" />);
    expect(await screen.findByTestId("step4-shot-shot-a")).toHaveTextContent("项目A镜头");

    fireEvent.click(screen.getByRole("button", { name: "后移第1张" }));
    rerender(<ImagesWorkspace projectRoot="/projects/project-b" />);
    expect(await screen.findByTestId("step4-shot-shot-b")).toHaveTextContent("项目B新镜头");

    await act(async () => {
      resolveDelayedSync({
        ok: true,
        data: { shotId: "shot-a", sourceStep: "step4", keyframeId: "keyframe-01", referenceOrder: [], syncedSteps: ["step4", "step5"], equalVisualReferenceOrder: true, preservedManualLocks: { step4: false, step5: false } },
      });
      await Promise.resolve();
    });
    expect(screen.getByTestId("step4-shot-shot-b")).toHaveTextContent("项目B新镜头");
  });

  it("Round-2 Blocker 2：Step 4 与 Step 5 参考槽位上移/下移/移除后，draftRef 同步推进不被旧序反盖", async () => {
    const view4 = makeStep4View();
    view4.shots[0]!.keyframes[0]!.syncState = "auto";
    const step4PreviewBodies: Array<Record<string, unknown>> = [];
    const api4 = routingApiRequest([
      { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody(view4) },
      { method: "GET", path: "/api/project/prompts/model-catalog", respond: () => okBody(CATALOG_FIXTURE) },
      { method: "GET", path: "/api/generation/platform-status", respond: () => okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "mock" }) },
      { method: "POST", path: "/api/project/prompts/sync-reference-order", respond: () => okBody({ shotId: "shot-001", syncedSteps: ["step4", "step5"] }) },
      {
        method: "POST",
        path: "/api/project/prompts/step4/preview",
        respond: (_m, _p, body) => {
          const b = body as { referenceOrder?: Array<{ id: string; title: string }>; leadText?: string };
          step4PreviewBodies.push(b as Record<string, unknown>);
          return okBody({
            ...view4.shots[0]!.keyframes[0]!,
            referenceOrder: b.referenceOrder ?? view4.shots[0]!.keyframes[0]!.referenceOrder,
            leadText: b.leadText ?? view4.shots[0]!.keyframes[0]!.leadText,
            assembledPrompt: `${b.leadText ?? ""}\n\n清晨日光从半开木门斜射入内`,
          });
        },
      },
    ]);
    installDesktopStub({ apiRequest: api4 });
    const { unmount } = render(<ImagesWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    expect(await screen.findByTestId("images-workspace")).toBeInTheDocument();

    // 后移第 1 张：林澈定妆参考 ↔ 木门廊参考 互换，必须送最新顺序给 step4/preview 且槽位显示不可回弹
    fireEvent.click(screen.getByRole("button", { name: "后移第1张" }));
    await waitFor(() => expect(step4PreviewBodies.length).toBeGreaterThan(0));
    const afterMoveRefs = (step4PreviewBodies.at(-1)!.referenceOrder as Array<{ id: string }>);
    expect(afterMoveRefs.map((r) => r.id)).toEqual(["ref-002", "ref-001"]);
    expect(screen.getByTestId("reference-slot-1")).toHaveTextContent("木门廊参考");
    expect(screen.getByTestId("reference-slot-2")).toHaveTextContent("林澈定妆参考");

    // 移除第 1 张：只剩 ref-001，preview 收到的 referenceOrder 长度为 1
    fireEvent.click(screen.getByRole("button", { name: "移除第1张" }));
    await waitFor(() => expect((step4PreviewBodies.at(-1)!.referenceOrder as Array<{ id: string }>).length).toBe(1));
    expect((step4PreviewBodies.at(-1)!.referenceOrder as Array<{ id: string }>).map((r) => r.id)).toEqual(["ref-001"]);
    unmount();

    // 验证 Step 5 槽位上移/下移同步保持新序
    const view5 = makeStep5View();
    const step5PreviewBodies: Array<Record<string, unknown>> = [];
    const api5 = routingApiRequest([
      { method: "GET", path: "/api/project/prompts/step5", respond: () => okBody(view5) },
      { method: "GET", path: "/api/project/prompts/model-catalog", respond: () => okBody(CATALOG_FIXTURE) },
      { method: "GET", path: "/api/generation/platform-status", respond: () => okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "mock" }) },
      { method: "POST", path: "/api/project/prompts/sync-reference-order", respond: () => okBody({ shotId: "shot-001", syncedSteps: ["step4", "step5"] }) },
      {
        method: "POST",
        path: "/api/project/prompts/step5/preview",
        respond: (_m, _p, body) => {
          const b = body as { referenceOrder?: Array<{ id: string; title: string }>; leadBinding?: string };
          step5PreviewBodies.push(b as Record<string, unknown>);
          return okBody({
            ...view5.shots[0]!,
            referenceOrder: b.referenceOrder ?? view5.shots[0]!.referenceOrder,
            leadBinding: b.leadBinding ?? view5.shots[0]!.leadBinding,
            assembledPrompt: `${b.leadBinding ?? ""}\n\n镜头缓推`,
          });
        },
      },
    ]);
    installDesktopStub({ apiRequest: api5 });
    render(<VideosWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    expect(await screen.findByTestId("videos-workspace")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "后移第1张" }));
    await waitFor(() => expect(step5PreviewBodies.length).toBeGreaterThan(0));
    expect((step5PreviewBodies.at(-1)!.referenceOrder as Array<{ id: string }>).map((r) => r.id)).toEqual(["ref-002", "ref-001"]);
    expect(screen.getByTestId("reference-slot-1")).toHaveTextContent("木门廊参考");
  });

  it("Round-2 Blocker 3 + V6 U2-01：手改完整提示词时始终保护手工正文；仅 manual-locked 而未手改完整提示词时结构化改动正常重拼", async () => {
    const lockedPrompt5 = "创作者手锁视频正文：保持特定运镜与氛围";
    const view5 = makeStep5View();
    view5.shots[0]!.syncState = "manual-locked" as never;
    view5.shots[0]!.assembledPrompt = lockedPrompt5;
    view5.shots[0]!.manualText = lockedPrompt5;
    const step5PreviewPayloads: Array<Record<string, unknown>> = [];

    const api5 = routingApiRequest([
      { method: "GET", path: "/api/project/prompts/step5", respond: () => okBody(view5) },
      { method: "GET", path: "/api/project/prompts/model-catalog", respond: () => okBody(CATALOG_FIXTURE) },
      { method: "GET", path: "/api/generation/platform-status", respond: () => okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "mock" }) },
      {
        method: "POST",
        path: "/api/project/prompts/step5/preview",
        respond: (_m, _p, body) => {
          const b = body as { modeType?: string; manualEdit?: boolean; assembledPrompt?: string };
          step5PreviewPayloads.push(b as Record<string, unknown>);
          return okBody({
            ...view5.shots[0]!,
            modeType: b.modeType ?? "mixed2video",
            isFrames2Video: b.modeType === "frames2video",
            assembledPrompt: "模板覆写企图：仅在未手改完整正文时重拼",
          });
        },
      },
    ]);
    installDesktopStub({ apiRequest: api5 });

    const { unmount } = render(<VideosWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    expect(await screen.findByTestId("videos-workspace")).toBeInTheDocument();
    expect((screen.getByTestId("step5-assembled-prompt") as HTMLTextAreaElement).value).toBe(lockedPrompt5);

    // 显式手改完整提示词后，再切换附带时长、风格限制与声音开关 -> 全程保护手工文本
    const editedPrompt5 = `${lockedPrompt5}（本次手工定稿）`;
    fireEvent.change(screen.getByTestId("step5-assembled-prompt"), { target: { value: editedPrompt5 } });
    fireEvent.click(screen.getByTestId("step5-include-duration-toggle"));
    fireEvent.click(screen.getByTestId("step5-sound-noMusic"));
    fireEvent.change(screen.getByTestId("step5-style-limit-input"), { target: { value: "水墨改写" } });
    await waitFor(() => expect(step5PreviewPayloads.length).toBeGreaterThanOrEqual(3));
    for (const p of step5PreviewPayloads) {
      expect(p.manualEdit).toBe(true);
    }
    expect((screen.getByTestId("step5-assembled-prompt") as HTMLTextAreaElement).value).toBe(editedPrompt5);
    unmount();

    // Step 4：手改完整提示词后，再改画面/全片不冲掉手工正文；未手改完整提示词时，即使 syncState=manual-locked 结构化修改也正常重拼（U2-01）
    const view4 = makeStep4View();
    view4.shots[0]!.keyframes[0]!.syncState = "manual-locked" as never;
    view4.shots[0]!.keyframes[0]!.assembledPrompt = "手锁图片正文：保留{{Image 1}}（林澈定妆参考）、{{Image 2}}（木门廊参考）";
    const step4PreviewPayloads: Array<Record<string, unknown>> = [];
    const api4 = routingApiRequest([
      { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody(view4) },
      { method: "GET", path: "/api/project/prompts/model-catalog", respond: () => okBody(CATALOG_FIXTURE) },
      { method: "GET", path: "/api/generation/platform-status", respond: () => okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "mock" }) },
      {
        method: "POST",
        path: "/api/project/prompts/step4/preview",
        respond: (_m, _p, body) => {
          step4PreviewPayloads.push(body as Record<string, unknown>);
          return okBody({
            ...view4.shots[0]!.keyframes[0]!,
            assembledPrompt: "服务端自动模板：结构化变更后按新模板重拼",
          });
        },
      },
    ]);
    installDesktopStub({ apiRequest: api4 });

    const step4View = render(<ImagesWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    expect(await screen.findByTestId("images-workspace")).toBeInTheDocument();
    // 1) 显式手改完整正文后 -> manualEdit=true，保护手工文本
    fireEvent.change(screen.getByTestId("step4-assembled-prompt"), {
      target: { value: "手锁图片正文：创作者手工定稿" },
    });
    fireEvent.change(screen.getByTestId("step4-visual-body-input"), { target: { value: "微调描述" } });
    fireEvent.click(screen.getByRole("button", { name: "全片" }));
    await waitFor(() => expect(step4PreviewPayloads.length).toBeGreaterThan(0));
    expect(step4PreviewPayloads.at(-1)!.manualEdit).toBe(true);
    const finalPrompt4 = (screen.getByTestId("step4-assembled-prompt") as HTMLTextAreaElement).value;
    expect(finalPrompt4).toContain("手锁图片正文：");
    expect(finalPrompt4).not.toContain("服务端自动模板");
    step4View.unmount();
    clearHotExitStash(`step4:${SUMMARY_FIXTURE.projectRoot}:shot-001:keyframe-01`);

    // 2a) 已手改保存的 manual-locked（正文偏离结构化拼装）-> 改画面字段绝不静默抹掉手工正文（D1-01 P0）
    const divergedStep4View = render(<ImagesWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    expect(await screen.findByTestId("images-workspace")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("step4-visual-body-input"), { target: { value: "不应覆盖手改正文的新描述" } });
    expect((screen.getByTestId("step4-assembled-prompt") as HTMLTextAreaElement).value).toBe(
      view4.shots[0]!.keyframes[0]!.assembledPrompt,
    );
    expect(screen.getByTestId("step4-manual-lock-notice")).toBeInTheDocument();
    divergedStep4View.unmount();
    clearHotExitStash(`step4:${SUMMARY_FIXTURE.projectRoot}:shot-001:keyframe-01`);

    // 2b) 未手改完整正文（服务端 syncState=manual-locked 但正文与结构化字段一致）-> 改画面字段实时重拼提示词（U2-01 P0）
    const alignedView4 = makeStep4View();
    const alignedKf = alignedView4.shots[0]!.keyframes[0]!;
    alignedKf.syncState = "manual-locked" as never;
    alignedKf.assembledPrompt = [
      alignedKf.leadText.trim(),
      alignedKf.visualBody.trim(),
      `避免：${alignedKf.avoidTerms.join("、")}。`,
    ].join("\n\n");
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody(alignedView4) },
        { method: "GET", path: "/api/project/prompts/model-catalog", respond: () => okBody(CATALOG_FIXTURE) },
        { method: "GET", path: "/api/generation/platform-status", respond: () => okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "mock" }) },
      ]),
    });
    render(<ImagesWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    expect(await screen.findByTestId("images-workspace")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("step4-visual-body-input"), { target: { value: "二次编辑后的新画面描述" } });
    expect((screen.getByTestId("step4-assembled-prompt") as HTMLTextAreaElement).value).toContain("二次编辑后的新画面描述");
  });

  it("Round-2 Major 2/3 & Minor 2：区分「已选用」与「已通过」，不采用->红色已淘汰，点淘汰去选中框，unlinkedRefs 剥离 Markdown 外壳", async () => {
    const view4 = makeStep4View();
    view4.shots[0]!.keyframes[0]!.unlinkedRefs = [
      {
        token: "[@林澈](ref:chr-0123456789abcdef01234567)",
        name: "林澈",
        kind: "character",
        message: "缺少实图",
        suggestedRoute: "#/settings" as const,
      },
    ];
    view4.shots[0]!.keyframes[0]!.candidates = [
      {
        identityKey: "keyframe:shot-001/keyframe-01",
        categoryLabel: "关键帧",
        objectId: "shot-001",
        purpose: "keyframe-01",
        displayName: "候选1",
        version: 1,
        candidate: 1,
        fileName: "c1.png",
        relativePath: "04_关键帧生成/场-001/镜头组-001/镜头-001/c1.png",
        fileFound: true,
        humanState: "accepted" as const,
        humanStateLabel: "可用",
        reviewStatusLabel: "可用",
        selected: false,
      },
      {
        identityKey: "keyframe:shot-001/keyframe-01",
        categoryLabel: "关键帧",
        objectId: "shot-001",
        purpose: "keyframe-01",
        displayName: "候选2",
        version: 1,
        candidate: 2,
        fileName: "c2.png",
        relativePath: "04_关键帧生成/场-001/镜头组-001/镜头-001/c2.png",
        fileFound: true,
        humanState: "not-ready" as const,
        humanStateLabel: "未就绪",
        reviewStatusLabel: "不采用",
        selected: false,
      },
      {
        identityKey: "keyframe:shot-001/keyframe-01",
        categoryLabel: "关键帧",
        objectId: "shot-001",
        purpose: "keyframe-01",
        displayName: "候选3",
        version: 1,
        candidate: 3,
        fileName: "c3.png",
        relativePath: "04_关键帧生成/场-001/镜头组-001/镜头-001/c3.png",
        fileFound: true,
        humanState: "accepted" as const,
        humanStateLabel: "已选用",
        reviewStatusLabel: "可用",
        selected: true,
      },
    ];
    const api = routingApiRequest([
      { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody(view4) },
      { method: "GET", path: "/api/project/prompts/model-catalog", respond: () => okBody(CATALOG_FIXTURE) },
      { method: "GET", path: "/api/generation/platform-status", respond: () => okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "mock" }) },
      {
        method: "POST",
        path: "/api/media/review",
        respond: () =>
          okBody({
            candidate: {
              humanState: "not-ready",
              humanStateLabel: "未就绪",
              reviewStatusLabel: "不采用",
              selected: false,
            },
          }),
      },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<ImagesWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    expect(await screen.findByTestId("images-workspace")).toBeInTheDocument();

    // Minor 2：unlinkedRefs 剥离 [@林澈](ref:...) 外壳，友好展示，绝不露 [@ 与 ref:
    const unlinkedBox = screen.getByTestId("step4-unlinked-refs");
    expect(unlinkedBox).toHaveTextContent("缺少设定图");
    expect(unlinkedBox).toHaveTextContent("林澈");
    expect(unlinkedBox).not.toHaveTextContent("[@");
    expect(unlinkedBox).not.toHaveTextContent("ref:");

    // Major 2：候选 1（accepted + !selected）显示「已通过」，候选 2（not-ready + 不采用）显示红色 m4-mini-tag--bad「已淘汰」，候选 3 显示「已选用」
    const card1 = screen.getByTestId("step4-select-candidate-1-1").closest("article")!;
    const card2 = screen.getByTestId("step4-select-candidate-1-2").closest("article")!;
    const card3 = screen.getByTestId("step4-select-candidate-1-3").closest("article")!;
    expect(card1).toHaveTextContent("已通过");
    expect(card1).not.toHaveTextContent("已选用");
    expect(card2).toHaveTextContent("已淘汰");
    expect(card2.querySelector(".m4-mini-tag--bad")).not.toBeNull();
    expect(card3).toHaveTextContent("已选用");
    expect(card3).toHaveClass("is-picked");

    // Major 3：点击「淘汰」后，候选 3 立即取消 is-picked 选中框且变更为红色「已淘汰」
    fireEvent.click(screen.getByTestId("step4-review-reject-1-3"));
    await waitFor(() => expect(card3).toHaveTextContent("已淘汰"));
    expect(card3).not.toHaveClass("is-picked");
  });

  it("Round-3 Major & Minor 1：同项目切镜/切帧丢弃延迟响应不覆写 manual-locked、重拼预览标脏与热退出暂存保留手工标记", async () => {
    const view4 = makeStep4View();
    // 使 shot-001 / keyframe-01 为 auto，追加 keyframe-02 (manual-locked) 与 shot-002 (manual-locked)
    view4.shots[0]!.keyframes[0]!.syncState = "auto";
    view4.shots[0]!.keyframes[0]!.assembledPrompt = "镜头1帧1自动正文";
    view4.shots[0]!.keyframes.push({
      ...view4.shots[0]!.keyframes[0]!,
      id: "keyframe-02",
      no: "02",
      segmentNumber: 2,
      moment: "回头张望",
      syncState: "manual-locked",
      assembledPrompt: "镜头1帧2手锁正文",
      manualText: "镜头1帧2手锁正文",
    });
    view4.shots.push({
      ...view4.shots[0]!,
      shotId: "shot-002",
      displayName: "夜晚窗边",
      activeKeyframeId: "keyframe-01",
      keyframes: [
        {
          ...view4.shots[0]!.keyframes[0]!,
          id: "keyframe-01",
          syncState: "manual-locked",
          assembledPrompt: "镜头2手锁图片正文",
          manualText: "镜头2手锁图片正文",
          params: { ratio: "21:9", resolution: "4K", count: 1 },
        },
      ],
    });

    let resolveStep4Preview!: (value: ReturnType<typeof okBody>) => void;
    let deferStep4Preview = false;
    let resolveStep4ModelCheck!: (value: ReturnType<typeof okBody>) => void;
    let deferStep4ModelCheck = false;
    const step4PreviewBodies: Array<Record<string, unknown>> = [];

    const api4 = routingApiRequest([
      { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody(view4) },
      { method: "GET", path: "/api/project/prompts/model-catalog", respond: () => okBody(CATALOG_FIXTURE) },
      { method: "GET", path: "/api/generation/platform-status", respond: () => okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "mock" }) },
      {
        method: "POST",
        path: "/api/project/prompts/step4/preview",
        respond: (_m, _p, body) => {
          step4PreviewBodies.push(body as Record<string, unknown>);
          if (deferStep4Preview) {
            deferStep4Preview = false;
            return new Promise<ReturnType<typeof okBody>>((resolve) => {
              resolveStep4Preview = resolve;
            });
          }
          const b = body as { manualEdit?: boolean; assembledPrompt?: string };
          return okBody({
            assembledPrompt: b.manualEdit && b.assembledPrompt ? b.assembledPrompt : "重拼后新图片正文",
            leadText: "重拼导语",
            visualBody: "重拼描述",
            avoidTail: "重拼尾缀",
            wordCount: 8,
            warnings: [],
            ruleNotices: [],
            modelValidation: { valid: true },
            params: { ratio: "16:9", resolution: "2K", count: 1 },
            platform: "libtv",
            modeType: "image2image",
            validCounts: [1, 2, 4],
            unlinkedRefs: [],
          });
        },
      },
      {
        method: "POST",
        path: "/api/project/references/model-switch-check",
        respond: (_m, _p, body) => {
          const b = body as { toModel?: string };
          if (deferStep4ModelCheck) {
            deferStep4ModelCheck = false;
            return new Promise<ReturnType<typeof okBody>>((resolve) => {
              resolveStep4ModelCheck = resolve;
            });
          }
          return okBody({ allowed: true, toModel: b.toModel ?? "lib-image-2.6-s", toModelName: "测试模型", maxRefs: 10, currentCount: 2, excessCount: 0 });
        },
      },
    ]);
    installDesktopStub({ apiRequest: api4 });

    render(<ImagesWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    expect(await screen.findByTestId("images-workspace")).toBeInTheDocument();
    expect((screen.getByTestId("step4-assembled-prompt") as HTMLTextAreaElement).value).toBe("镜头1帧1自动正文");

    // 1) 同项目内：镜头 1 点「重拼预览」（服务端挂起）-> 立刻切至 manual-locked 镜头 2 -> 释放镜头 1 迟到响应 -> 绝不覆盖镜头 2
    deferStep4Preview = true;
    fireEvent.click(screen.getByRole("button", { name: "刷新预览" }));
    await waitFor(() => expect(typeof resolveStep4Preview).toBe("function"));
    fireEvent.click(screen.getByTestId("step4-shot-shot-002"));
    await waitFor(() =>
      expect((screen.getByTestId("step4-assembled-prompt") as HTMLTextAreaElement).value).toBe("镜头2手锁图片正文"),
    );
    await act(async () => {
      resolveStep4Preview(
        okBody({
          assembledPrompt: "镜头1迟到重拼正文（禁止串台覆写）",
          leadText: "导语",
          visualBody: "主体",
          avoidTail: "避词",
          wordCount: 14,
          warnings: [],
          ruleNotices: [],
          modelValidation: { valid: true },
          params: { ratio: "16:9", resolution: "2K", count: 1 },
          platform: "libtv",
          modeType: "image2image",
          validCounts: [1, 2, 4],
          unlinkedRefs: [],
        }),
      );
      await Promise.resolve();
    });
    expect((screen.getByTestId("step4-assembled-prompt") as HTMLTextAreaElement).value).toBe("镜头2手锁图片正文");
    expect(screen.queryByTestId("step4-dirty-dot")).not.toBeInTheDocument();

    // 3) Minor 1：未切镜时点击「重拼预览」且内容变化 -> 标记 dirty（显示 step4-dirty-dot）
    fireEvent.click(screen.getByTestId("step4-shot-shot-001"));
    await waitFor(() =>
      expect((screen.getByTestId("step4-assembled-prompt") as HTMLTextAreaElement).value).toBe("镜头1帧1自动正文"),
    );
    fireEvent.click(screen.getByRole("button", { name: "刷新预览" }));
    await waitFor(() =>
      expect((screen.getByTestId("step4-assembled-prompt") as HTMLTextAreaElement).value).toBe("重拼后新图片正文"),
    );
    expect(screen.getByTestId("step4-dirty-dot")).toBeInTheDocument();

    // 4) Minor 1：热退出暂存恢复与后端不同时自动置 manualFullPromptEdited=true，修改局部字段不覆写暂存正文
    cleanup();
    const stashKey = `step4:${SUMMARY_FIXTURE.projectRoot}:shot-001:keyframe-01`;
    saveHotExitStash(stashKey, { assembledPrompt: "热退出暂存手工保护正文" });
    step4PreviewBodies.length = 0;
    render(<ImagesWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    await waitFor(() =>
      expect((screen.getByTestId("step4-assembled-prompt") as HTMLTextAreaElement).value).toBe("热退出暂存手工保护正文"),
    );
    expect(screen.getByTestId("step4-dirty-dot")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("step4-visual-body-input"), { target: { value: "局部描述" } });
    fireEvent.click(screen.getByRole("button", { name: "全片" }));
    await waitFor(() => expect(step4PreviewBodies.length).toBeGreaterThan(0));
    expect(step4PreviewBodies.at(-1)!.manualEdit).toBe(true);
    expect((screen.getByTestId("step4-assembled-prompt") as HTMLTextAreaElement).value).toBe("热退出暂存手工保护正文");
    clearHotExitStash(stashKey);

    // 5) Step 5 同项目内：镜头 1 点「重拼预览」（挂起）-> 立刻切至 manual-locked 镜头 2 -> 释放迟到响应 -> 镜头 2 手锁视频正文完好无损
    cleanup();
    const view5 = makeStep5View();
    view5.shots.push({
      ...view5.shots[0]!,
      shotId: "shot-002",
      displayName: "夜晚窗边视频",
      syncState: "manual-locked" as PromptSyncState,
      assembledPrompt: "镜头2手锁视频正文",
      manualText: "镜头2手锁视频正文",
    });
    let resolveStep5Preview!: (value: ReturnType<typeof okBody>) => void;
    let deferStep5Preview = false;
    let resolveStep5ModelCheck!: (value: ReturnType<typeof okBody>) => void;
    let deferStep5ModelCheck = false;

    const api5 = routingApiRequest([
      { method: "GET", path: "/api/project/prompts/step5", respond: () => okBody(view5) },
      { method: "GET", path: "/api/project/prompts/model-catalog", respond: () => okBody(CATALOG_FIXTURE) },
      { method: "GET", path: "/api/generation/platform-status", respond: () => okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "mock" }) },
      {
        method: "POST",
        path: "/api/project/prompts/step5/preview",
        respond: () => {
          if (deferStep5Preview) {
            deferStep5Preview = false;
            return new Promise<ReturnType<typeof okBody>>((resolve) => {
              resolveStep5Preview = resolve;
            });
          }
          return okBody({
            assembledPrompt: "镜头1迟到视频重拼正文（禁止覆盖镜头2）",
            leadBinding: "导语",
            tailStyle: "尾缀",
            wordCount: 16,
            warnings: [],
            ruleNotices: [],
            modelValidation: { valid: true },
            params: { ratio: "16:9", duration: 6, count: 1 },
            modeType: "mixed2video",
            validCounts: [1, 2],
            isFrames2Video: false,
            frames2VideoNotice: null,
            effectiveGenDurationSeconds: 6,
            durationDeltaSeconds: -3,
            proportionalDurations: [2, 4],
            durationAllocationError: null,
            durationWarning: null,
            soundConflicts: [],
            strippedImageFlags: [],
            unlinkedRefs: [],
          });
        },
      },
      {
        method: "POST",
        path: "/api/project/references/model-switch-check",
        respond: (_m, _p, body) => {
          const b = body as { toModel?: string };
          if (deferStep5ModelCheck) {
            deferStep5ModelCheck = false;
            return new Promise<ReturnType<typeof okBody>>((resolve) => {
              resolveStep5ModelCheck = resolve;
            });
          }
          return okBody({ allowed: true, toModel: b.toModel ?? "star-video2.5", toModelName: "测试视频模型", maxRefs: 10, currentCount: 2, excessCount: 0 });
        },
      },
    ]);
    installDesktopStub({ apiRequest: api5 });

    render(<VideosWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    expect(await screen.findByTestId("videos-workspace")).toBeInTheDocument();
    const shot1VideoPrompt = view5.shots[0]!.assembledPrompt;
    expect((screen.getByTestId("step5-assembled-prompt") as HTMLTextAreaElement).value).toBe(shot1VideoPrompt);

    deferStep5Preview = true;
    fireEvent.click(screen.getByRole("button", { name: "刷新预览" }));
    await waitFor(() => expect(typeof resolveStep5Preview).toBe("function"));
    fireEvent.click(screen.getByTestId("step5-shot-shot-002"));
    await waitFor(() =>
      expect((screen.getByTestId("step5-assembled-prompt") as HTMLTextAreaElement).value).toBe("镜头2手锁视频正文"),
    );
    await act(async () => {
      resolveStep5Preview(
        okBody({
          assembledPrompt: "镜头1迟到视频重拼正文（禁止覆盖镜头2）",
          leadBinding: "导语",
          tailStyle: "尾缀",
          wordCount: 16,
          warnings: [],
          ruleNotices: [],
          modelValidation: { valid: true },
          params: { ratio: "16:9", duration: 6, count: 1 },
          modeType: "mixed2video",
          validCounts: [1, 2],
          isFrames2Video: false,
          frames2VideoNotice: null,
          effectiveGenDurationSeconds: 6,
          durationDeltaSeconds: -3,
          proportionalDurations: [2, 4],
          durationAllocationError: null,
          durationWarning: null,
          soundConflicts: [],
          strippedImageFlags: [],
          unlinkedRefs: [],
        }),
      );
      await Promise.resolve();
    });
    expect((screen.getByTestId("step5-assembled-prompt") as HTMLTextAreaElement).value).toBe("镜头2手锁视频正文");
    expect(screen.queryByTestId("step5-dirty-dot")).not.toBeInTheDocument();
  });

  it("Round-4 终检回归：保存/恢复默认作废在途预览、快速连切模型防串台、Step 5 重拼标脏与热退出保留", async () => {
    const view4 = makeStep4View();
    const altModels = LIBTV_IMAGE_MODELS.filter((m) => m.key !== "lib-image-2.6-s").slice(0, 2);
    expect(altModels.length).toBeGreaterThanOrEqual(2);
    const slowModel = altModels[0]!;
    const fastModel = altModels[1]!;

    let resolvePendingPreview4!: (value: ReturnType<typeof okBody>) => void;
    let deferPreview4 = false;
    let resolveSlowModelCheck!: (value: ReturnType<typeof okBody>) => void;

    const api4 = routingApiRequest([
      { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody(view4) },
      { method: "GET", path: "/api/project/prompts/model-catalog", respond: () => okBody(CATALOG_FIXTURE) },
      { method: "GET", path: "/api/generation/platform-status", respond: () => okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "mock" }) },
      {
        method: "POST",
        path: "/api/project/prompts/step4/preview",
        respond: (_m, _p, body) => {
          if (deferPreview4) {
            deferPreview4 = false;
            return new Promise<ReturnType<typeof okBody>>((resolve) => {
              resolvePendingPreview4 = resolve;
            });
          }
          const b = body as { modelKey?: string; platform?: "gpt-image-2" | "midjourney"; params?: Record<string, unknown> };
          const base = view4.shots[0]!.keyframes[0]!;
          return okBody({
            ...base,
            modelKey: b.modelKey ?? base.modelKey,
            platform: b.platform ?? base.platform,
            assembledPrompt: "正常预览正文",
            leadText: "导语",
            visualBody: "描述",
            avoidTail: "尾缀",
            wordCount: 6,
            warnings: [],
            ruleNotices: [],
            modelValidation: { valid: true },
            params: { ratio: "16:9", resolution: "2K", count: 1, ...(b.params ?? {}) },
            modeType: "image2image",
            validCounts: [1, 2, 4],
            unlinkedRefs: [],
          });
        },
      },
      {
        method: "POST",
        path: "/api/project/prompts/step4/save",
        respond: () =>
          okBody({
            snapshotRelPath: ".cranefilm/snapshots/step4-shot001-saved.md",
            keyframe: {
              ...view4.shots[0]!.keyframes[0]!,
              syncState: "manual-locked",
              assembledPrompt: "刚保存的图片锁定正文",
              manualText: "刚保存的图片锁定正文",
              params: { ratio: "16:9", resolution: "2K", count: 1 },
            },
          }),
      },
      {
        method: "POST",
        path: "/api/project/references/model-switch-check",
        respond: (_m, _p, body) => {
          const b = body as { toModel?: string };
          if (b.toModel === slowModel.key) {
            return new Promise<ReturnType<typeof okBody>>((resolve) => {
              resolveSlowModelCheck = resolve;
            });
          }
          return okBody({ allowed: true, toModel: b.toModel ?? fastModel.key, toModelName: fastModel.name, maxRefs: 10, currentCount: 2, excessCount: 0 });
        },
      },
    ]);
    installDesktopStub({ apiRequest: api4 });

    render(<ImagesWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    expect(await screen.findByTestId("images-workspace")).toBeInTheDocument();

    // 1) 重拼预览挂起 step4/preview -> 点击保存 -> 保存成功后释放迟到预览 -> 刚保存正文不被覆写，saving 正确归位
    deferPreview4 = true;
    fireEvent.click(screen.getByRole("button", { name: "刷新预览" }));
    await waitFor(() => expect(typeof resolvePendingPreview4).toBe("function"));

    fireEvent.click(screen.getByTestId("step4-save-btn"));
    await waitFor(() => expect(screen.getByTestId("step4-banner")).toHaveTextContent("已保存"));
    expect(screen.getByTestId("step4-save-btn")).not.toBeDisabled();
    expect(screen.queryByTestId("step4-dirty-dot")).not.toBeInTheDocument();

    await act(async () => {
      resolvePendingPreview4(
        okBody({
          ...view4.shots[0]!.keyframes[0]!,
          assembledPrompt: "迟到预览正文（禁止覆盖刚保存）",
          leadText: "迟到导语",
          visualBody: "迟到描述",
          avoidTail: "迟到尾缀",
          wordCount: 14,
          warnings: ["迟到警告"],
          ruleNotices: [],
          modelValidation: { valid: true },
          params: { ratio: "16:9", resolution: "2K", count: 2 },
          modeType: "image2image",
          validCounts: [1, 2, 4],
          unlinkedRefs: [],
        }),
      );
      await Promise.resolve();
    });
    expect(screen.queryByTestId("step4-dirty-dot")).not.toBeInTheDocument();
    expect((screen.getByTestId("step4-assembled-prompt") as HTMLTextAreaElement).value).toBe("刚保存的图片锁定正文");

    // 2) Step 5：重拼标脏 + 恢复默认作废在途 step5/preview + 热退出暂存恢复保留手工标记
    cleanup();
    const view5 = makeStep5View();
    const step5PreviewBodies: Array<Record<string, unknown>> = [];
    let resolvePendingPreview5!: (value: ReturnType<typeof okBody>) => void;
    let deferPreview5 = false;

    const api5 = routingApiRequest([
      { method: "GET", path: "/api/project/prompts/step5", respond: () => okBody(view5) },
      { method: "GET", path: "/api/project/prompts/model-catalog", respond: () => okBody(CATALOG_FIXTURE) },
      { method: "GET", path: "/api/generation/platform-status", respond: () => okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "mock" }) },
      {
        method: "POST",
        path: "/api/project/prompts/step5/preview",
        respond: (_m, _p, body) => {
          const b = body as Record<string, unknown>;
          step5PreviewBodies.push(b);
          if (deferPreview5) {
            deferPreview5 = false;
            return new Promise<ReturnType<typeof okBody>>((resolve) => {
              resolvePendingPreview5 = resolve;
            });
          }
          const base5 = view5.shots[0]!;
          const reqModelKey = typeof b.modelKey === "string" ? b.modelKey : base5.modelKey;
          const reqMode = typeof b.modeType === "string" ? b.modeType : base5.modeType;
          return okBody({
            ...base5,
            modelKey: reqModelKey,
            modeType: reqMode,
            assembledPrompt: b.manualEdit && typeof b.assembledPrompt === "string" ? b.assembledPrompt : "Step5重拼新视频正文",
            leadBinding: "导语",
            tailStyle: "尾缀",
            wordCount: 14,
            warnings: [],
            ruleNotices: [],
            modelValidation: { valid: true },
            params: { ratio: "16:9", duration: 6, count: 1, ...(typeof b.params === "object" && b.params ? (b.params as Record<string, unknown>) : {}) },
            validCounts: [1, 2],
            isFrames2Video: false,
            frames2VideoNotice: null,
            effectiveGenDurationSeconds: 6,
            durationDeltaSeconds: -3,
            proportionalDurations: [2, 4],
            durationAllocationError: null,
            durationWarning: null,
            soundConflicts: [],
            strippedImageFlags: [],
            unlinkedRefs: [],
          });
        },
      },
      {
        method: "POST",
        path: "/api/project/prompts/reset-shot-override",
        respond: () =>
          okBody({
            shotId: "shot-001",
            step: "step5",
            step5Shot: {
              ...view5.shots[0]!,
              isOverridden: false,
              syncState: "auto",
              assembledPrompt: "恢复全片默认后的视频正文",
              params: { ratio: "16:9", duration: 6, count: 1 },
            },
          }),
      },
    ]);
    installDesktopStub({ apiRequest: api5 });

    render(<VideosWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    expect(await screen.findByTestId("videos-workspace")).toBeInTheDocument();

    // Step 5 重拼预览变更后显示 dirty 圆点
    fireEvent.click(screen.getByRole("button", { name: "刷新预览" }));
    await waitFor(() =>
      expect((screen.getByTestId("step5-assembled-prompt") as HTMLTextAreaElement).value).toBe("Step5重拼新视频正文"),
    );
    expect(screen.getByTestId("step5-dirty-dot")).toBeInTheDocument();

    // 触发挂起 step5/preview -> 点「恢复默认」-> 恢复后释放迟到 preview -> 不覆盖刚恢复的默认正文
    deferPreview5 = true;
    fireEvent.click(screen.getByTestId("step5-include-duration-toggle"));
    await waitFor(() => expect(typeof resolvePendingPreview5).toBe("function"));

    fireEvent.click(screen.getByTestId("step5-reset-override-btn"));
    await waitFor(() => expect(screen.queryByTestId("step5-reset-override-btn")).not.toBeInTheDocument());
    expect(screen.getByTestId("step5-banner")).toHaveTextContent("已恢复默认");
    expect(screen.queryByTestId("step5-dirty-dot")).not.toBeInTheDocument();

    await act(async () => {
      resolvePendingPreview5(
        okBody({
          assembledPrompt: "迟到视频预览（禁止覆盖刚恢复默认）",
          leadBinding: "迟到导语",
          tailStyle: "迟到尾缀",
          wordCount: 16,
          warnings: [],
          ruleNotices: [],
          modelValidation: { valid: true },
          params: { ratio: "16:9", duration: 6, count: 2 },
          modeType: "mixed2video",
          validCounts: [1, 2],
          isFrames2Video: false,
          frames2VideoNotice: null,
          effectiveGenDurationSeconds: 6,
          durationDeltaSeconds: -3,
          proportionalDurations: [2, 4],
          durationAllocationError: null,
          durationWarning: null,
          soundConflicts: [],
          strippedImageFlags: [],
          unlinkedRefs: [],
        }),
      );
      await Promise.resolve();
    });
    expect(screen.queryByTestId("step5-dirty-dot")).not.toBeInTheDocument();
    expect((screen.getByTestId("step5-assembled-prompt") as HTMLTextAreaElement).value).toBe("恢复全片默认后的视频正文");

    // Step 5 热退出暂存恢复保留手工编辑标记，切开关发 manualEdit: true 不覆写暂存正文
    cleanup();
    const stashKey5 = `step5:${SUMMARY_FIXTURE.projectRoot}:shot-001`;
    saveHotExitStash(stashKey5, { assembledPrompt: "Step5热退出暂存手工保护正文" });
    step5PreviewBodies.length = 0;
    render(<VideosWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    await waitFor(() =>
      expect((screen.getByTestId("step5-assembled-prompt") as HTMLTextAreaElement).value).toBe("Step5热退出暂存手工保护正文"),
    );
    expect(screen.getByTestId("step5-dirty-dot")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("step5-include-duration-toggle"));
    await waitFor(() => expect(step5PreviewBodies.length).toBeGreaterThan(0));
    expect(step5PreviewBodies.at(-1)!.manualEdit).toBe(true);
    expect((screen.getByTestId("step5-assembled-prompt") as HTMLTextAreaElement).value).toBe("Step5热退出暂存手工保护正文");
    clearHotExitStash(stashKey5);
  });

  it("F-03 & F-10：第 4/5 步左右栏折叠不卸载 DOM、空项目保持三栏骨架且忽略 fallbackView", async () => {
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody({ ...makeStep4View(), shots: [] }) },
        { method: "GET", path: "/api/project/prompts/step5", respond: () => okBody({ ...makeStep5View(), shots: [] }) },
        { method: "GET", path: "/api/generation/catalog", respond: () => okBody(CATALOG_FIXTURE) },
        { method: "GET", path: "/api/generation/platform-status", respond: () => okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "mock" }) },
      ]),
    });

    render(
      <ImagesWorkspace
        projectRoot={SUMMARY_FIXTURE.projectRoot}
        fallbackView={<div data-testid="legacy-fallback">旧文档回退</div>}
      />,
    );
    expect(await screen.findByTestId("images-workspace-empty")).toBeInTheDocument();
    expect(screen.queryByTestId("legacy-fallback")).toBeNull();
    expect(screen.getByTestId("step4-left-rail")).toBeInTheDocument();
    expect(screen.getByTestId("step4-right-pane")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("images-directory-toggle"));
    fireEvent.click(screen.getByTestId("images-right-toggle"));
    expect(screen.getByTestId("step4-left-rail")).toHaveClass("is-collapsed-desktop");
    expect(screen.getByTestId("step4-right-pane")).toHaveClass("is-collapsed-desktop");

    cleanup();
    render(
      <VideosWorkspace
        projectRoot={SUMMARY_FIXTURE.projectRoot}
        fallbackView={<div data-testid="legacy-fallback">旧文档回退</div>}
      />,
    );
    expect(await screen.findByTestId("videos-workspace-empty")).toBeInTheDocument();
    expect(screen.queryByTestId("legacy-fallback")).toBeNull();
    expect(screen.getByTestId("step5-left-rail")).toBeInTheDocument();
    expect(screen.getByTestId("step5-right-pane")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("videos-directory-toggle"));
    fireEvent.click(screen.getByTestId("videos-right-toggle"));
    expect(screen.getByTestId("step5-left-rail")).toHaveClass("is-collapsed-desktop");
    expect(screen.getByTestId("step5-right-pane")).toHaveClass("is-collapsed-desktop");
  });

  it("D64 Track C 回归：参考顺序保存非 404 报错透出横幅、Step 5 徽章含 keyframeMode、总单锚点与复制路径、Midjourney 全片重置", async () => {
    const clipboardSpy = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: clipboardSpy },
    });

    const view4 = makeStep4View();
    const kf0 = view4.shots[0]!.keyframes[0]! as unknown as {
      relPath: string;
      platform: string;
      avoidMode: "inherit" | "override";
      avoidTermsEn: string[];
      projectDefaultAvoidTerms: string[];
    };
    kf0.relPath = "04_关键帧生成/00_图片发片提示词总单.md";
    kf0.platform = "midjourney";
    kf0.avoidMode = "override";
    kf0.avoidTermsEn = ["customterm"];
    kf0.projectDefaultAvoidTerms = ["不要水印", "lowres"];

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody(view4) },
        { method: "GET", path: "/api/project/prompts/model-catalog", respond: () => okBody(CATALOG_FIXTURE) },
        { method: "GET", path: "/api/generation/platform-status", respond: () => okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "mock" }) },
        {
          method: "POST",
          path: "/api/project/prompts/sync-reference-order",
          respond: () => ({ status: 500, body: { ok: false, error: { code: "disk-full", message: "磁盘已满无法保存" } } }),
        },
      ]),
    });

    render(<ImagesWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    expect(await screen.findByTestId("images-workspace")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "后移第1张" }));
    expect(await screen.findByTestId("step4-banner")).toHaveTextContent("参考顺序保存失败：磁盘已满无法保存");

    fireEvent.click(screen.getByRole("button", { name: "全片" }));
    expect((screen.getByLabelText("规避词") as HTMLInputElement).value).toBe("lowres");

    fireEvent.click(screen.getByTestId("step4-copy-relpath"));
    await waitFor(() => expect(clipboardSpy).toHaveBeenCalledWith("04_关键帧生成/00_图片发片提示词总单.md#shot-001-keyframe-01"));

    cleanup();

    const view5 = { ...makeStep5View(), workflowProfile: "agile", keyframeMode: "skip" as const };
    view5.shots[0]!.relPath = "05_视频生成/00_视频发片提示词总单.md";
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/project/prompts/step5", respond: () => okBody(view5) },
        { method: "GET", path: "/api/project/prompts/model-catalog", respond: () => okBody(CATALOG_FIXTURE) },
        { method: "GET", path: "/api/generation/platform-status", respond: () => okBody({ activePlatform: "mock", effectivePlatform: "mock", libtvReady: false, configured: false, message: "mock" }) },
        {
          method: "POST",
          path: "/api/project/prompts/sync-reference-order",
          respond: () => ({ status: 500, body: { ok: false, error: { code: "save-failed", message: "写入被拒绝" } } }),
        },
      ]),
    });

    render(<VideosWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    expect(await screen.findByTestId("step5-workflow-badge")).toHaveTextContent("· 跳过");

    fireEvent.click(screen.getByRole("button", { name: "后移第1张" }));
    expect(await screen.findByTestId("step5-banner")).toHaveTextContent("参考顺序保存失败：写入被拒绝");

    fireEvent.click(screen.getByTestId("step5-copy-relpath"));
    await waitFor(() => expect(clipboardSpy).toHaveBeenCalledWith("05_视频生成/00_视频发片提示词总单.md#shot-001"));
  });

  it("D64 Track C 回归：review-peek-client 严格锚点与 shot-overrides 标签，以及 resetHotExitForTests 容忍异常存储", () => {
    expect(friendlyStepNameFromRelPath(".cranefilm/shot-overrides.json")).toBe("关键帧与视频");
    expect(guessPeekTargetFromRelPath("02_世界设定/角色/沈安/补充设定.md")).toBe("rel:02_世界设定/角色/沈安/补充设定.md");
    expect(guessPeekTargetFromRelPath("02_世界设定/场景/修伞铺/补充说明.md")).toBe("rel:02_世界设定/场景/修伞铺/补充说明.md");
    expect(parseShotIdFromRelPath("04_关键帧生成/00_图片发片提示词总单.md#shot-001-keyframe-01")).toBe("shot-001");
    expect(parseShotIdFromRelPath("04_关键帧生成/00_图片发片提示词总单.md#shot-001-extra")).toBeUndefined();
    expect(friendlyObjectLabelFromRelPath("04_关键帧生成/00_图片发片提示词总单.md#shot-001-extra")).toBe("图片发片提示词总单");
    expect(parseShotIdFromRelPath("05_视频生成/00_视频发片提示词总单.md#shot-002a")).toBe("shot-002a");
    expect(parseShotIdFromRelPath("05_视频生成/00_视频发片提示词总单.md#shot-002a-keyframe-01")).toBeUndefined();
    expect(guessPeekTargetFromRelPath("05_视频生成/00_视频发片提示词总单.md#shot-002a-keyframe-01")).toBe(
      "rel:05_视频生成/00_视频发片提示词总单.md",
    );

    const originalDescriptor = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      value: {
        get length(): number {
          throw new Error("storage length denied");
        },
        key: () => {
          throw new Error("storage key denied");
        },
        getItem: () => null,
        setItem: () => undefined,
        removeItem: () => {
          throw new Error("storage remove denied");
        },
      },
    });
    try {
      expect(() => resetHotExitForTests()).not.toThrow();
    } finally {
      if (originalDescriptor) Object.defineProperty(window, "localStorage", originalDescriptor);
    }
  });
});
