// @vitest-environment jsdom
// V6 Goal Audit R1-C 回归测试（Part B：第 1-5 步创作工作台、结构编辑、参考槽与生成弹窗 U2-01..U2-23）。
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GenerationDispatchModal } from "../../src/ui/components/extensions/generation-dispatch-modal.js";
import {
  registerUiGenerationExtension,
  type GenerationSlotActionProps,
} from "../../src/ui/components/extensions/generation-extension-slot.js";
import { saveHotExitStash } from "../../src/ui/lib/hot-exit-stash.js";
import { parseScriptDocument } from "../../src/ui/lib/script-document.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { sha256HexSync } from "../../src/ui/lib/steps13-client.js";
import { ImagesWorkspace } from "../../src/ui/pages/steps/images-workspace.js";
import { ScriptWorkspace } from "../../src/ui/pages/steps/script-workspace.js";
import { rememberScriptView } from "../../src/ui/pages/steps/script-memory.js";
import { SettingsWorkspace } from "../../src/ui/pages/steps/settings-workspace.js";
import { StoryboardWorkspace } from "../../src/ui/pages/steps/storyboard-workspace.js";
import { VideosWorkspace } from "../../src/ui/pages/steps/videos-workspace.js";
import { StructureComposer } from "../../src/ui/pages/workbench/structure-edit/structure-composer.js";
import { StructurePreview } from "../../src/ui/pages/workbench/structure-edit/structure-preview.js";
import type { StructureEditorController } from "../../src/ui/pages/workbench/structure-edit/use-structure-editor.js";
import {
  SUMMARY_FIXTURE,
  errorBody,
  installDesktopStub,
  okBody,
  resetUiState,
  routingApiRequest,
} from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

const SHA_1 = "a".repeat(64);
const SHA_2 = "b".repeat(64);
const CHR_ID = "chr-111111111111111111111111";
const STA_ID = "sta-222222222222222222222222";
const NEW_CHR_ID = "chr-333333333333333333333333";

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
      {
        id: "ref-002",
        fileName: "porch.png",
        relativePath: "assets/library/porch.png",
        sha256: SHA_2,
        intent: "scene_mood",
        strength: "balanced",
        crops: [],
        creatorView: { title: "木门廊", originLabel: "外部", intentLabel: "场景", strengthLabel: "均衡", usageSummary: "已用" },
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
            relPath: "04_关键帧生成/00_图片发片提示词总单.md#shot-001-keyframe-01",
            mediaDirRelPath: "04_关键帧生成/场-001/镜头组-001/镜头-001",
            modelKey: "lib-image-2.6-s",
            platform: "libtv",
            modeType: "image2image",
            params: { ratio: "auto", resolution: "2K", count: 1 },
            avoidMode: "override",
            avoidTerms: ["现代文字", "水印"],
            avoidTermsEn: ["text", "watermark"],
            projectDefaultAvoidTerms: ["水印"],
            leadText: "参考 {{Image 1}} 与 {{Image 2}}。",
            visualBody: "主体 {{Image 1}} 推开 {{Image 2}} 木门。",
            assembledPrompt: "参考 {{Image 1}} 与 {{Image 2}}。\n\n主体 {{Image 1}} 推开 {{Image 2}} 木门。\n\n避免：现代文字、水印。",
            syncState: "auto",
            isOverridden: false,
            shotSize: "中景",
            camera: "平视",
            referenceOrder: [
              { id: "ref-001", referenceId: "ref-001", path: "assets/library/linche.png", sha256: SHA_1, title: "林澈三视图", intent: "character", strength: "balanced" },
              { id: "ref-002", referenceId: "ref-002", path: "assets/library/porch.png", sha256: SHA_2, title: "木门廊", intent: "scene_mood", strength: "balanced" },
            ],
            unlinkedRefs: [],
            warnings: [],
            recheckReasons: [],
            candidates: [
              {
                identityKey: "keyframe:shot-001/keyframe-01",
                version: 1,
                candidate: 1,
                fileName: "kf_v1_c1.png",
                relativePath: "assets/library/linche.png",
                selected: true,
                humanState: "accepted",
                humanStateLabel: "已通过",
                reviewStatusLabel: "可用",
              },
            ],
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
      {
        id: "ref-002",
        fileName: "porch.png",
        relativePath: "assets/library/porch.png",
        sha256: SHA_2,
        intent: "scene_mood",
        strength: "balanced",
        crops: [],
        creatorView: { title: "木门廊", originLabel: "外部", intentLabel: "场景", strengthLabel: "均衡", usageSummary: "已用" },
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
        relPath: "05_视频生成/00_视频发片提示词总单.md#shot-001",
        mediaDirRelPath: "05_视频生成/场-001/镜头组-001/镜头-001",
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
        leadBinding: "人物参考 {{Mixed 1}}，场景参考 {{Mixed 2}}。",
        overviewTask: "基于 {{Mixed 1}} 与 {{Mixed 2}} 推门进入。",
        segments: [
          { storyboardId: "sb-1", number: 1, shotSize: "中景", movementType: "推", camera: "平视", movement: "缓推", sound: "风声", durationSeconds: 5, rawText: "{{Mixed 1}} 缓步走向 {{Mixed 2}}。" },
        ],
        assembledPrompt: "人物参考 {{Mixed 1}}，场景参考 {{Mixed 2}}。\n\n基于 {{Mixed 1}} 与 {{Mixed 2}} 推门进入。\n\n{{Mixed 1}} 缓步走向 {{Mixed 2}}。\n\n电影自然光。 保留环境声、无配乐、无字幕。",
        syncState: "auto",
        isOverridden: false,
        targetDurationSeconds: 5,
        effectiveGenDurationSeconds: 5,
        durationDeltaSeconds: 0,
        proportionalDurations: [5],
        keyframeGate: { passed: true, total: 1, unreviewedKeyframeIds: [], message: "" },
        referenceOrder: [
          { id: "ref-001", referenceId: "ref-001", path: "assets/library/linche.png", sha256: SHA_1, title: "林澈三视图", intent: "character", strength: "balanced" },
          { id: "ref-002", referenceId: "ref-002", path: "assets/library/porch.png", sha256: SHA_2, title: "木门廊", intent: "scene_mood", strength: "balanced" },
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

function makeStep2WorkspaceView(extraEntities: Array<Record<string, unknown>> = []) {
  return {
    projectRoot: SUMMARY_FIXTURE.projectRoot,
    overviewRelPath: "02_世界设定/00_设定总表.md",
    documents: [
      { relPath: "02_世界设定/00_设定总表.md", title: "世界设定总表", content: "# 世界设定总表\n", sha256: SHA_1, defaultCategory: "character" },
      { relPath: "02_世界设定/角色/沈安/00_沈安.md", title: "沈安", content: "# 沈安\n", sha256: SHA_1, defaultCategory: "character" },
    ],
    entityCount: 1 + extraEntities.length,
    variantCount: 1,
    warnings: [],
    groups: [
      {
        category: "character",
        label: "人物",
        relPath: "02_世界设定/角色/沈安/00_沈安.md",
        entities: [
          {
            entityId: CHR_ID,
            category: "character",
            name: "沈安",
            relPath: "02_世界设定/角色/沈安/00_沈安.md",
            startLine: 5,
            endLine: 14,
            fileSha256: SHA_1,
            sectionSha256: SHA_1,
            overview: "修伞匠",
            basePrompt: "沈安三视图",
            referenceToken: "@沈安三视图",
            isMain: true,
            fields: [{ label: "核心身份", value: "修伞匠", line: 7 }],
            media: {
              identityKey: `character:${CHR_ID}/foundation`,
              kind: "foundation",
              selected: null,
              candidateCount: 1,
              acceptedCount: 0,
              recheckCount: 0,
              unreviewedCount: 1,
              candidates: [
                { version: 1, candidate: 1, fileName: "基底精修版.png", relativePath: "assets/chr/base_v1_c1.png", fileFound: true, selected: false, reviewStatus: "pending", humanState: "waiting" },
              ],
              base: null,
              blocker: null,
              history: [],
            },
            variants: [
              {
                entityId: STA_ID,
                category: "state",
                kind: "state",
                name: "雨夜斗笠",
                parentId: CHR_ID,
                parentName: "沈安",
                relPath: "02_世界设定/角色/沈安/00_沈安.md",
                startLine: 15,
                endLine: 20,
                fileSha256: SHA_1,
                sectionSha256: SHA_2,
                overview: "戴竹斗笠",
                basePrompt: "沈安雨夜斗笠状态",
                fields: [{ label: "外观特征", value: "戴竹斗笠", line: 17 }],
                media: {
                  identityKey: `character:${STA_ID}/state`,
                  kind: "state",
                  selected: null,
                  candidateCount: 1,
                  acceptedCount: 0,
                  recheckCount: 0,
                  unreviewedCount: 1,
                  candidates: [
                    { version: 1, candidate: 1, fileName: "斗笠状态图.png", relativePath: "assets/sta/state_v1_c1.png", fileFound: true, selected: false, reviewStatus: "pending", humanState: "waiting" },
                  ],
                  base: null,
                  blocker: null,
                  history: [],
                },
                linkedShots: [],
              },
            ],
            linkedShots: [],
          },
          ...extraEntities,
        ],
      },
      { category: "scene", label: "场景", relPath: "02_世界设定/场景", entities: [] },
      { category: "prop", label: "道具", relPath: "02_世界设定/道具", entities: [] },
      { category: "style", label: "风格", relPath: "02_世界设定/风格", entities: [] },
    ],
  };
}

function makeStoryboardReviewView() {
  return {
    workflowProfile: "standard",
    keyframeMode: "full",
    shotCount: 2,
    videoModelLimit: {
      model: "seedance-10s",
      resolvedModel: "seedance-10s",
      displayName: "测试10s模型",
      maxSeconds: 10,
      maxShotSeconds: 10,
    },
    declaredSettings: [
      { entityId: CHR_ID, category: "character", categoryLabel: "角色", name: "沈安（少年）", parentId: null, parentName: null, relPath: "02_世界设定/角色/沈安/00_沈安.md", hasImage: true },
    ],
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
                summaryRelPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头概述.md",
                summarySha256: SHA_1,
                sceneOverviewRelPath: "03_分镜与镜头/场-001/00_场总览.md",
                sceneOverviewSha256: SHA_1,
                groupOverviewRelPath: "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md",
                groupOverviewSha256: SHA_1,
                introduction: "初始介绍",
                script: null,
                duration: { total: 16, limit: 30, overBy: 0 },
                referenceCategories: [],
                referenceTokens: ["@沈安三视图"],
                settingReferences: [
                  {
                    identityKey: "declared:@沈安三视图",
                    category: "character",
                    categoryLabel: "角色",
                    name: "沈安",
                    token: "@沈安三视图",
                    objectId: CHR_ID,
                    entityId: CHR_ID,
                    version: null,
                    candidate: null,
                    fileName: null,
                    stateLabel: "需查阅素材",
                    statusKind: "ambiguous",
                    ambiguous: true,
                    dangling: false,
                    missingImage: true,
                  },
                ],
                videoStatus: { label: "待同步", tone: "muted" },
                segments: [
                  {
                    relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-01.md",
                    sha256: SHA_1,
                    number: 1,
                    durationSeconds: 6,
                    fields: { shotSize: "中景", camera: "平视", action: "推门", movementType: "固定", movement: "", sound: "风声" },
                    notes: [],
                    keyframes: [{ id: "keyframe-01", number: 1, prompt: "p", copyablePrompt: "p" }],
                    candidateKeyframe: "keyframe-01",
                    candidates: [
                      { identityKey: "kf:1", version: 1, candidate: 1, fileName: "c1.png", absolutePath: `${SUMMARY_FIXTURE.projectRoot}/outputs/c1.png`, fileFound: true, selected: true, humanState: "accepted", humanStateLabel: "已选用", reviewStatusLabel: "可用", matchedKeyframe: "keyframe-01" },
                      { identityKey: "kf:1", version: 1, candidate: 2, fileName: "c2.png", absolutePath: `${SUMMARY_FIXTURE.projectRoot}/outputs/c2.png`, fileFound: true, selected: false, humanState: "waiting", humanStateLabel: "待看", reviewStatusLabel: "待定", matchedKeyframe: "keyframe-01" },
                    ],
                    videoPrompt: null,
                  },
                  {
                    relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/分镜-02.md",
                    sha256: SHA_2,
                    number: 2,
                    durationSeconds: 10,
                    fields: { shotSize: "近景", camera: "平视", action: "抬头", movementType: "推", movement: "", sound: "" },
                    notes: [],
                    keyframes: [],
                    candidateKeyframe: null,
                    candidates: [],
                    videoPrompt: null,
                  },
                ],
              },
              {
                shotId: "shot-002",
                sceneId: "scene-001",
                groupId: "group-001",
                name: "次镜回眸",
                title: "镜头 002：次镜回眸",
                shotNumberLabel: "02",
                status: "complete",
                summaryRelPath: "03_分镜与镜头/场-001/镜头组-001/镜头-002/00_镜头概述.md",
                summarySha256: SHA_2,
                sceneOverviewRelPath: "03_分镜与镜头/场-001/00_场总览.md",
                sceneOverviewSha256: SHA_1,
                groupOverviewRelPath: "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md",
                groupOverviewSha256: SHA_1,
                introduction: "第二镜",
                script: null,
                duration: { total: 8, limit: 30, overBy: 0 },
                referenceCategories: [],
                referenceTokens: [],
                settingReferences: [],
                videoStatus: { label: "待同步", tone: "muted" },
                segments: [
                  {
                    relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-002/分镜-01.md",
                    sha256: SHA_2,
                    number: 1,
                    durationSeconds: 8,
                    fields: { shotSize: "特写", camera: "仰拍", action: "回眸", movementType: "固定", movement: "", sound: "" },
                    notes: [],
                    keyframes: [],
                    candidateKeyframe: null,
                    candidates: [],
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

describe("V6 Goal R1-C Part B 回归（U2-01..U2-23）", () => {
  beforeEach(() => {
    installZeroExternalProbe();
    resetUiState();
    setOpenSummary(SUMMARY_FIXTURE);
  });

  afterEach(() => {
    cleanup();
    resetUiState();
    expectNoExternalCalls();
    restoreZeroExternalProbe();
  });

  it("U2-01 (P0): Step 4 与 Step 5 保存一次进入 manual-locked 后，再改结构化字段仍重拼并持久化，绝不静默吞改动", async () => {
    const view4 = makeStep4View();
    const savedStep4: Array<Record<string, unknown>> = [];
    const view5 = makeStep5View();
    const savedStep5: Array<Record<string, unknown>> = [];

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody(view4) },
        {
          method: "POST",
          path: "/api/project/prompts/step4/save",
          respond: (_m, _p, body) => {
            const b = body as Record<string, unknown>;
            savedStep4.push(b);
            const kf = view4.shots[0]!.keyframes[0]!;
            return okBody({
              keyframe: {
                ...kf,
                syncState: "manual-locked",
                leadText: String(b.leadText ?? kf.leadText),
                visualBody: String(b.visualBody ?? kf.visualBody),
                assembledPrompt: String(b.assembledPrompt ?? kf.assembledPrompt),
              },
              snapshotRelPath: ".cranefilm/snapshots/s4.json",
            });
          },
        },
        { method: "GET", path: "/api/project/prompts/step5", respond: () => okBody(view5) },
        {
          method: "POST",
          path: "/api/project/prompts/step5/preview",
          respond: (_m, _p, body) => {
            const b = body as { manualEdit?: boolean; styleLimit?: string; assembledPrompt?: string };
            return okBody({
              ...view5.shots[0]!,
              syncState: "manual-locked",
              styleLimit: b.styleLimit ?? view5.shots[0]!.styleLimit,
              assembledPrompt: b.manualEdit && b.assembledPrompt ? b.assembledPrompt : `重拼视频正文：${b.styleLimit ?? ""}`,
            });
          },
        },
        {
          method: "POST",
          path: "/api/project/prompts/step5/save",
          respond: (_m, _p, body) => {
            const b = body as Record<string, unknown>;
            savedStep5.push(b);
            const shot = view5.shots[0]!;
            return okBody({
              shot: {
                ...shot,
                syncState: "manual-locked",
                leadBinding: String(b.leadBinding ?? shot.leadBinding),
                overviewTask: String(b.overviewTask ?? shot.overviewTask),
                styleLimit: String(b.styleLimit ?? shot.styleLimit),
                segments: shot.segments.map((s, idx) => ({
                  ...s,
                  rawText: Array.isArray(b.segmentLines) ? String(b.segmentLines[idx] ?? s.rawText) : s.rawText,
                })),
                assembledPrompt: String(b.assembledPrompt ?? shot.assembledPrompt),
              },
              snapshotRelPath: ".cranefilm/snapshots/s5.json",
            });
          },
        },
      ]),
    });

    // 1) Step 4：第一次保存后 syncState 变为 manual-locked，第二次改 visualBody + leadText 仍实时重拼并落盘
    const v4 = render(<ImagesWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    await screen.findByTestId("step4-visual-body-input");
    fireEvent.change(screen.getByTestId("step4-visual-body-input"), { target: { value: "第一版木门画面" } });
    fireEvent.click(screen.getByTestId("step4-save-btn"));
    await waitFor(() => expect(savedStep4).toHaveLength(1));
    expect(screen.getByTestId("step4-sync-badge")).toHaveTextContent("手改锁定");

    fireEvent.change(screen.getByTestId("step4-visual-body-input"), { target: { value: "第二版雨夜木门特写" } });
    expect((screen.getByTestId("step4-assembled-prompt") as HTMLTextAreaElement).value).toContain("第二版雨夜木门特写");
    fireEvent.click(screen.getByTestId("step4-save-btn"));
    await waitFor(() => expect(savedStep4).toHaveLength(2));
    expect(String(savedStep4[1]!.assembledPrompt)).toContain("第二版雨夜木门特写");
    v4.unmount();

    // 2) Step 5：第一次保存后 syncState 变为 manual-locked，第二次改动作链与介绍仍实时重拼并落盘
    render(<VideosWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    await screen.findByTestId("step5-overview-input");
    fireEvent.change(screen.getByTestId("step5-overview-input"), { target: { value: "第一版镜头摘要" } });
    fireEvent.click(screen.getByTestId("step5-save-btn"));
    await waitFor(() => expect(savedStep5).toHaveLength(1));
    expect(screen.getByTestId("step5-sync-badge")).toHaveTextContent("手改锁定");

    fireEvent.change(screen.getByLabelText("第 1 段动作链"), { target: { value: "第二版慢镜头推近雨滴。" } });
    expect((screen.getByTestId("step5-assembled-prompt") as HTMLTextAreaElement).value).toContain("第二版慢镜头推近雨滴。");
    fireEvent.click(screen.getByTestId("step5-save-btn"));
    await waitFor(() => expect(savedStep5).toHaveLength(2));
    expect(String(savedStep5[1]!.assembledPrompt)).toContain("第二版慢镜头推近雨滴。");
  });

  it("U2-03 + U2-04 + U2-21: GenerationDispatchModal 映射 mixed2video->m2v、显示 {{Mixed N}}、过滤 auto 比例，且只读模式跳过报价并禁用控件", async () => {
    let quoteCalls = 0;
    let writeMode: "approval" | "readonly" = "approval";

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: writeMode }) },
        {
          method: "GET",
          path: "/api/extensions/generation/models",
          respond: () => okBody({
            items: [
              { key: "seedance-2.5", name: "Seedance 2.5", ratios: ["auto", "16:9", "9:16"], resolutions: ["720P"], durations: [5, 10], modes: ["m2v", "first_last_frame"] },
            ],
          }),
        },
        {
          method: "POST",
          path: "/api/extensions/generation/quote",
          respond: () => {
            quoteCalls += 1;
            return okBody({ supported: true, estimatedCredits: 0, creditUnit: "积分", message: "mock" });
          },
        },
      ]),
    });

    const request: GenerationSlotActionProps = {
      slotId: "step5-video",
      modality: "video",
      category: "video",
      targetId: "shot-001",
      modeType: "mixed2video",
      aspect: "auto",
      prompt: "参考 {{Mixed 1}} 生成视频",
      references: [{ path: "assets/library/linche.png", label: "林澈" }],
    };

    const status = {
      mounted: true,
      available: true,
      providerId: "dreamina" as const,
      displayName: "即梦",
      statusMessage: "需登录",
      authRequired: true,
      dreaminaInstalled: true,
      dreaminaVersion: "1.0.0",
      dreaminaLoggedIn: false,
      dreaminaAccountLabel: null,
      canvas: null,
    };

    // 1) 正常模式：mixed2video -> m2v、{{Mixed 1}}、过滤 "auto" 回退到 "16:9"
    const v1 = render(<GenerationDispatchModal request={request} status={status} onClose={() => undefined} />);
    await waitFor(() => expect(screen.getByTestId("gen-ext-mode-select")).toHaveValue("m2v"));
    expect(screen.getByTestId("gen-ext-aspect-select")).toHaveValue("16:9");
    expect(within(screen.getByTestId("gen-ext-aspect-select")).queryByRole("option", { name: "auto" })).toBeNull();
    expect(screen.getByTestId("gen-ext-ref-item")).toHaveTextContent("{{Mixed 1}}");
    v1.unmount();

    // 2) 只读模式（U2-04）：绝不发 quote 请求，禁用所有参数下拉、刷新报价和即梦授权按钮
    writeMode = "readonly";
    quoteCalls = 0;
    render(<GenerationDispatchModal request={request} status={status} onClose={() => undefined} />);
    expect(await screen.findByTestId("gen-ext-readonly-banner")).toHaveTextContent("只读模式：不可报价与生成");
    expect(screen.getByTestId("gen-ext-model-select")).toBeDisabled();
    expect(screen.getByTestId("gen-ext-mode-select")).toBeDisabled();
    expect(screen.getByTestId("gen-ext-aspect-select")).toBeDisabled();
    expect(screen.getByTestId("gen-ext-resolution-select")).toBeDisabled();
    expect(screen.getByTestId("gen-ext-duration-select")).toBeDisabled();
    expect(screen.getByTestId("gen-ext-requote-btn")).toBeDisabled();
    expect(screen.getByTestId("gen-ext-modal-dreamina-auth")).toBeDisabled();
    expect(screen.getByTestId("gen-ext-quote-credits")).toHaveTextContent("只读模式不可报价");
    expect(quoteCalls).toBe(0);
  });

  it("U2-05 + U2-06 + U2-07: Step 2 切换基底图查看/采纳候选且隔离参考槽、脏态守卫拦截安全改名/新建、冲突覆盖+改名不误报错误", async () => {
    const adoptBodies: Array<Record<string, unknown>> = [];
    const savedEntityBodies: Array<Record<string, unknown>> = [];
    let forceConflictOnce = true;
    const capturedSlotProps: GenerationSlotActionProps[] = [];
    registerUiGenerationExtension({
      id: "mock-r1c",
      displayName: "测试生成扩展",
      renderAction: (props) => {
        capturedSlotProps.push(props);
        return <button type="button" data-testid={`mock-gen-${props.purpose}`}>生成</button>;
      },
    });

    let workspaceData = makeStep2WorkspaceView();

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        { method: "GET", path: "/api/project/settings-entities", respond: () => okBody(workspaceData) },
        { method: "GET", path: /^\/api\/project\/documents/u, respond: () => okBody({ documents: [], warnings: [] }) },
        { method: "GET", path: /^\/api\/project\/references/u, respond: () => okBody({ items: [], counts: { all: 0, character: 0, scene: 0, prop: 0, style: 0 }, orphans: [] }) },
        { method: "GET", path: /^\/api\/project\/setting-media/u, respond: () => okBody({ own: { selected: null, candidates: [] }, base: null, history: [], blocker: null }) },
        {
          method: "POST",
          path: "/api/project/references/promote",
          respond: () => okBody({
            deduplicated: false,
            item: { id: "ref-sta-1", fileName: "斗笠状态图.png", relativePath: "assets/sta/state_v1_c1.png", sha256: SHA_2, intent: "character", strength: "balanced", crops: [] },
          }),
        },
        {
          method: "POST",
          path: "/api/project/setting-media/adopt",
          respond: (_m, _p, body) => {
            adoptBodies.push(body as Record<string, unknown>);
            return okBody({ brief: {}, adoptedRelativePath: "assets/chr/base_v1_c1.png", sha256: SHA_1, creditsUsed: 0 });
          },
        },
        {
          method: "POST",
          path: "/api/project/settings-entities/save",
          respond: (_m, _p, body) => {
            const b = body as Record<string, unknown>;
            savedEntityBodies.push(b);
            if (b.resolution === "check" && forceConflictOnce) {
              forceConflictOnce = false;
              return {
                status: 409,
                body: {
                  ok: false,
                  error: {
                    code: "setting-conflict",
                    message: "磁盘冲突",
                    details: {
                      entityId: CHR_ID,
                      relPath: "02_世界设定/角色/沈安/00_沈安.md",
                      diskSectionText: "外部修改版本",
                      proposedSectionText: "本地修改版本",
                    },
                  },
                },
              };
            }
            return okBody({
              entityId: String(b.entityId ?? CHR_ID),
              relPath: "02_世界设定/角色/沈安/00_沈安.md",
              fileSha256: SHA_2,
              sectionSha256: SHA_2,
              snapshotRelPath: ".cranefilm/snapshots/s2.json",
              sectionText: "ok",
            });
          },
        },
        {
          method: "POST",
          path: "/api/project/settings/rename-preview",
          respond: (_m, _p, body) => {
            const b = body as { entityId: string; newName: string };
            return okBody({
              previewId: "rp-1",
              entityId: b.entityId,
              oldName: "沈安",
              newName: b.newName,
              totalReplacements: 1,
              skippedAutoMatches: 0,
              files: [{ relPath: "02_世界设定/角色/沈安/00_沈安.md", beforeSha256: SHA_1, occurrenceCount: 1 }],
            });
          },
        },
        {
          method: "POST",
          path: "/api/project/settings-entities/create",
          respond: () => {
            workspaceData = makeStep2WorkspaceView([
              {
                entityId: NEW_CHR_ID,
                category: "character",
                name: "新角色阿青",
                relPath: "02_世界设定/角色/新角色阿青/00_新角色阿青.md",
                startLine: 22,
                endLine: 30,
                fileSha256: SHA_2,
                sectionSha256: SHA_2,
                overview: "初设",
                basePrompt: "",
                referenceToken: "",
                isMain: false,
                fields: [],
                media: {
                  identityKey: `character:${NEW_CHR_ID}/foundation`,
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
            ]);
            return okBody({ entityId: NEW_CHR_ID, category: "character", name: "新角色阿青", relPath: "02_世界设定/角色/新角色阿青/00_新角色阿青.md", sha256: SHA_2, snapshotRelPath: ".cranefilm/snapshots/create.json" });
          },
        },
      ]),
    });

    try {
      const user = userEvent.setup();
      render(<SettingsWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
      await screen.findByTestId("settings-workspace");

      // 1) U2-05: 默认聚焦状态图；把状态图候选设为参考后，切换至「基底图」应看到基底候选并用 foundation 采纳，且基底图生成槽不混入状态参考槽
      expect(await screen.findByTestId("settings-candidates-panel")).toHaveTextContent("斗笠状态图");
      await user.click(screen.getByTestId("settings-candidate-pad"));
      await screen.findByTestId("reference-slot-bar");

      const foundationProps = capturedSlotProps.filter((p) => p.purpose === "foundation").at(-1);
      const stateProps = capturedSlotProps.filter((p) => p.purpose === "state").at(-1);
      expect(foundationProps).toBeDefined();
      expect(foundationProps?.references ?? []).toHaveLength(0);
      expect(stateProps?.references ?? []).toHaveLength(1);

      await user.click(screen.getByTestId("settings-media-focus-base"));
      expect(await screen.findByTestId("settings-candidates-panel")).toHaveTextContent("基底精修版");
      await user.click(screen.getByTestId("settings-candidate-adopt"));
      await waitFor(() => expect(adoptBodies).toHaveLength(1));
      expect(adoptBodies[0]).toMatchObject({ kind: "foundation", stableId: CHR_ID });

      // 2) U2-06: 脏态下点「安全改名」必须先弹离开守卫，不能静默吞改动
      fireEvent.change(screen.getByLabelText("概述"), { target: { value: "未保存的新概述" } });
      await user.click(screen.getByTestId("settings-more-toggle"));
      await user.click(screen.getByTestId("settings-rename-open"));
      expect(await screen.findByTestId("settings-leave-dialog")).toBeInTheDocument();
      await user.click(screen.getByTestId("settings-leave-continue"));

      // 3) U2-07: 同时改字段和名称遇 409 冲突 -> 点击「覆盖保存」保存非名称字段后正确关闭冲突弹窗并浮现安全改名弹窗（不报“覆盖保存失败”）
      fireEvent.change(screen.getByLabelText("设定名称"), { target: { value: "沈安新版" } });
      await user.click(screen.getByTestId("settings-write-formal"));
      await screen.findByTestId("settings-conflict-dialog");
      await user.click(screen.getByTestId("settings-conflict-overwrite"));
      await waitFor(() => expect(screen.queryByTestId("settings-conflict-dialog")).toBeNull());
      expect(await screen.findByTestId("settings-rename-dialog")).toBeInTheDocument();
      await user.click(within(screen.getByTestId("settings-rename-dialog")).getByRole("button", { name: "取消" }));

      // 4) U2-06: 存在旧暂存时新建实体，新实体正确合入 draft 并能顺利保存
      saveHotExitStash(`settings:${SUMMARY_FIXTURE.projectRoot}`, { draft: { [CHR_ID]: { overview: "旧暂存" } } });
      await user.click(screen.getByTestId("settings-create-character"));
      fireEvent.change(await screen.findByTestId("settings-create-name"), { target: { value: "新角色阿青" } });
      await user.click(screen.getByTestId("settings-create-submit"));
      await screen.findByDisplayValue("新角色阿青");
      fireEvent.change(screen.getByLabelText("概述"), { target: { value: "新建后马上可保存的概述" } });
      const prevSaveCount = savedEntityBodies.length;
      await user.click(screen.getByTestId("settings-write-formal"));
      await waitFor(() => expect(savedEntityBodies.length).toBeGreaterThan(prevSaveCount));
      expect(savedEntityBodies.at(-1)?.entityId).toBe(NEW_CHR_ID);
    } finally {
      registerUiGenerationExtension(null);
    }
  });

  it("U2-08 + U2-09 + U2-10: Step 1 热退出恢复自动切回 review、冲突报错呈现在弹窗内、script-document 仅认 H2-H4", async () => {
    // 1) U2-10: parseScriptDocument 认 H2/H3/H4（含加粗），拒绝 H1/H5/H6
    const parsed = parseScriptDocument([
      "# 片名",
      "# 第 1 场 一级标题不应识别",
      "## **第 2 场 加粗二级场**",
      "正文二",
      "#### 第 3 场 四级场",
      "正文三",
      "##### 第 4 场 五级标题不应识别",
      "正文四",
    ].join("\n"));
    expect(parsed.scenes.map((s) => s.number)).toEqual(["02", "03"]);

    // 2) U2-08 + U2-09: 记忆模式为 document 且有 storyCore 热退出暂存 -> 自动切回 review 展示故事内核卡片；冲突处理失败在弹窗内显示错误
    const kernelContent = "# 故事内核\n\n## 一、项目基础\n\n- 项目名称：云上早市\n- 一句话梗概：旧梗概\n";
    const kernelSha = sha256HexSync(kernelContent);
    rememberScriptView(SUMMARY_FIXTURE.projectRoot, "document");
    saveHotExitStash(`planning:${SUMMARY_FIXTURE.projectRoot}:01_概念策划/故事内核.md`, {
      kind: "storyCore",
      baseSha256: kernelSha,
      draft: {
        projectName: "云上早市",
        projectType: "",
        targetDuration: "",
        outputSpec: "",
        logline: "热退出恢复的新梗概",
        coreTheme: "",
        protagonistGoal: "",
        mainObstacle: "",
        endingIntent: "",
        coreConflict: "",
        stateCurve: "",
        artDirection: "",
        visualConstraints: "",
        cameraLanguage: "",
        colorConstraints: "",
        avoidProblems: "",
        anchorBegin: "",
        anchorDevelop: "",
        anchorClimax: "",
        anchorEnding: "",
      },
    });

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        { method: "GET", path: "/api/project/storyboard", respond: () => okBody({ scenes: [] }) },
        { method: "GET", path: "/api/project/references", respond: () => okBody({ items: [] }) },
        {
          method: "POST",
          path: "/api/project/planning/save",
          respond: () => okBody({
            status: "conflict",
            relPath: "01_概念策划/故事内核.md",
            baseContent: kernelContent,
            diskContent: "# 故事内核\n外部改动",
            diskSha256: SHA_2,
            incomingContent: "# 故事内核\n本地改动",
          }),
        },
        {
          method: "POST",
          path: "/api/project/planning/resolve-conflict",
          respond: () => errorBody("conflict-stale", "磁盘文件已再次变化"),
        },
      ]),
    });

    render(
      <ScriptWorkspace
        projectRoot={SUMMARY_FIXTURE.projectRoot}
        initialDocumentId="doc-kernel"
        documents={[{ id: "doc-kernel", title: "故事内核", relPath: "01_概念策划/故事内核.md", content: kernelContent }]}
      />,
    );

    // U2-08: 自动切回 review 模式展示故事内核卡片并保住恢复草稿
    expect(await screen.findByTestId("story-core-cards")).toBeInTheDocument();
    expect(screen.getByTestId("story-core-logline")).toHaveValue("热退出恢复的新梗概");

    // U2-09: 保存遇冲突 -> 在冲突弹窗中点覆盖失败 -> 报错可见于弹窗内部
    fireEvent.click(screen.getByTestId("story-core-save"));
    const conflictDlg = await screen.findByTestId("planning-conflict-dialog");
    fireEvent.click(within(conflictDlg).getByTestId("planning-conflict-overwrite"));
    expect(await within(conflictDlg).findByTestId("planning-conflict-error")).toHaveTextContent("磁盘文件已再次变化");
  });

  it("U2-11 + U2-12 + U2-13 + U2-14 + U2-20: Step 3 滑块按 30s 硬限、脏态选候选即时刷新不锁脏、歧义旧引用传 token 与防丢、新增不跳首镜并聚焦新段、药丸实时时长与合法 ARIA", async () => {
    let reviewData = makeStoryboardReviewView();
    const resolveBodies: Array<Record<string, unknown>> = [];
    let addScenario: "scene" | "storyboard" = "scene";

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        { method: "GET", path: "/api/project/storyboard", respond: () => okBody(reviewData) },
        { method: "GET", path: /^\/api\/project\/documents/u, respond: () => okBody({ documents: [], warnings: [] }) },
        { method: "GET", path: "/api/drafts", respond: () => okBody({ schemaVersion: 1, revision: 0, updatedAt: "", drafts: [] }) },
        { method: "POST", path: "/api/project/refresh", respond: () => okBody(SUMMARY_FIXTURE) },
        {
          method: "POST",
          path: "/api/media/select",
          respond: () => {
            const seg1 = reviewData.scenes[0]!.groups[0]!.shots[0]!.segments[0]!;
            seg1.candidates = seg1.candidates.map((c) => ({ ...c, selected: c.candidate === 2, humanState: c.candidate === 2 ? "accepted" : "waiting" }));
            return okBody({ selected: true });
          },
        },
        {
          method: "POST",
          path: "/api/project/storyboard/resolve-dangling",
          respond: (_m, _p, body) => {
            resolveBodies.push(body as Record<string, unknown>);
            return okBody({ view: reviewData, resolvedEntityId: CHR_ID, resolvedName: "沈安（少年）" });
          },
        },
        {
          method: "POST",
          path: "/api/project/structure/preview",
          respond: () => okBody({
            id: "sp-1",
            fingerprint: "fp-1",
            operations: [],
            changes: [],
            confirmationScope: ["03_分镜与镜头/00_总表.md"],
            backupPaths: ["03_分镜与镜头/00_总表.md"],
            expiresAt: "2026-12-18T12:00:00.000Z",
            impact: { changedNodes: [], affectedFiles: [], needsRecheck: [], deletion: null },
          }),
        },
        {
          method: "POST",
          path: /^\/api\/project\/structure\/preview\/.+\/apply$/u,
          respond: () => {
            if (addScenario === "scene") {
              return okBody({
                id: "ed-1",
                status: "success",
                files: [
                  { relPath: "03_分镜与镜头/00_总表.md", action: "update", status: "written" },
                  { relPath: "03_分镜与镜头/场-002/00_场总览.md", action: "create", status: "written" },
                ],
              });
            }
            const shot2 = reviewData.scenes[0]!.groups[0]!.shots[1]!;
            shot2.segments = [
              ...shot2.segments,
              {
                relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-002/分镜-02.md",
                sha256: SHA_1,
                number: 2,
                durationSeconds: 5,
                fields: { shotSize: "远景", camera: "平视", action: "新增第二段", movementType: "固定", movement: "", sound: "" },
                notes: [],
                keyframes: [],
                candidateKeyframe: null,
                candidates: [],
                videoPrompt: null,
              },
            ];
            return okBody({
              id: "ed-2",
              status: "success",
              files: [
                { relPath: "03_分镜与镜头/00_总表.md", action: "update", status: "written" },
                { relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-002/分镜-02.md", action: "create", status: "written" },
              ],
            });
          },
        },
      ]),
    });

    const user = userEvent.setup();
    render(<StoryboardWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    await screen.findByTestId("storyboard-workspace");

    // 1) U2-11: 模型软限 10s、第 2 段 10s 时，第 1 段滑块 max 应为 30 - 10 = 20（而非 1）
    const slider = screen.getByLabelText("分镜时长");
    expect(slider).toHaveAttribute("max", "20");

    // 2) U2-20: 分镜药丸使用合法 aria-pressed（无 aria-selected），且改时长实时反映在药丸上
    const pill1 = screen.getByRole("button", { name: "第 1 段" });
    expect(pill1).toHaveAttribute("aria-pressed", "true");
    expect(pill1).not.toHaveAttribute("aria-selected");
    fireEvent.change(screen.getByTestId("segment-duration-input"), { target: { value: "9" } });
    expect(pill1).toHaveTextContent("9s");
    expect(screen.getByTestId("storyboard-save")).toBeEnabled();

    // 3) U2-12 + D4-04: 脏态下选用候选 v1c2 -> UI 立即同步 v1c2（主视觉不裸露原始文件名），把改动还原回 6s 后 dirty 干净清除（保存按钮重新禁用）
    await user.click(screen.getByTestId("storyboard-preview-candidates"));
    const candDlg = await screen.findByTestId("storyboard-candidates");
    await user.click(within(candDlg).getByRole("button", { name: "预览候选 v1c2" }));
    await user.click(within(candDlg).getByTestId("storyboard-select-candidate"));
    await waitFor(() =>
      expect(within(screen.getByTestId("storyboard-preview-panel")).getByAltText("关键帧候选图 v1c2")).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByTestId("segment-duration-input"), { target: { value: "6" } });
    expect(screen.getByTestId("storyboard-save")).toBeDisabled();

    // 4) U2-13: 脏态下点歧义引用先弹未保存守卫；放弃后弹窗文案区分歧义，并提交 token "@沈安三视图"（非 chr-...）
    fireEvent.change(screen.getByLabelText("画面与动作"), { target: { value: "未保存修改" } });
    await user.click(screen.getByTestId("setting-summary-ambiguous"));
    expect(await screen.findByTestId("storyboard-leave-dialog")).toBeInTheDocument();
    await user.click(screen.getByTestId("storyboard-leave-discard"));
    const danglingDlg = await screen.findByTestId("storyboard-dangling-dialog");
    expect(within(danglingDlg).getByTestId("dangling-dialog-desc")).toHaveTextContent("同名歧义");
    await user.click(within(danglingDlg).getByTestId("dangling-apply-btn"));
    await waitFor(() => expect(resolveBodies).toHaveLength(1));
    expect(resolveBodies[0]?.danglingRef).toBe("@沈安三视图");

    // 5) U2-14: 切到 shot-002 后新增场 -> 保持停留在 shot-002 不跳回首镜；新增分镜段 -> 聚焦新建的第 2 段
    await user.click(screen.getByText("次镜回眸"));
    await waitFor(() => expect(screen.getByTestId("storyboard-shot-title")).toHaveTextContent("次镜回眸"));
    addScenario = "scene";
    await user.click(screen.getByTestId("storyboard-bar-add-scene"));
    fireEvent.change(await screen.findByLabelText("新增名称"), { target: { value: "夜雨新场" } });
    await user.click(within(screen.getByTestId("storyboard-add-dialog")).getByRole("button", { name: "预览" }));
    await user.click(within(await screen.findByTestId("storyboard-structure-confirm")).getByRole("button", { name: "确认" }));
    await waitFor(() => expect(screen.getByTestId("storyboard-banner")).toHaveTextContent("已新增"));
    expect(screen.getByTestId("storyboard-shot-title")).toHaveTextContent("次镜回眸");

    addScenario = "storyboard";
    await user.click(screen.getByRole("button", { name: "新增分镜" }));
    await user.click(within(await screen.findByTestId("storyboard-add-dialog")).getByRole("button", { name: "预览" }));
    await user.click(within(await screen.findByTestId("storyboard-structure-confirm")).getByRole("button", { name: "确认" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "第 2 段" })).toHaveAttribute("aria-pressed", "true"));
  });

  it("U2-15 + U2-16 + U2-22: Step 4/5 槽位重排同步改写正文/摘要/动作链占位符、晋升去重、窄屏加参考开右抽屉", async () => {
    const view4 = makeStep4View();
    const view5 = makeStep5View();
    const step4Previews: Array<Record<string, unknown>> = [];
    const step5Previews: Array<Record<string, unknown>> = [];

    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody(view4) },
        { method: "GET", path: "/api/project/prompts/step5", respond: () => okBody(view5) },
        { method: "POST", path: "/api/project/prompts/sync-reference-order", respond: () => okBody({ ok: true }) },
        {
          method: "POST",
          path: "/api/project/prompts/step4/preview",
          respond: (_m, _p, body) => {
            const b = body as Record<string, unknown>;
            step4Previews.push(b);
            return okBody({ ...view4.shots[0]!.keyframes[0]!, leadText: b.leadText, visualBody: b.visualBody, assembledPrompt: b.assembledPrompt ?? `${b.leadText}\n\n${b.visualBody}` });
          },
        },
        {
          method: "POST",
          path: "/api/project/prompts/step5/preview",
          respond: (_m, _p, body) => {
            const b = body as Record<string, unknown>;
            step5Previews.push(b);
            return okBody({ ...view5.shots[0]!, leadBinding: b.leadBinding, overviewTask: b.overviewTask, assembledPrompt: b.assembledPrompt ?? `${b.leadBinding}\n\n${b.overviewTask}` });
          },
        },
        {
          method: "POST",
          path: "/api/project/prompts/promote-candidate",
          respond: () => okBody({
            item: view4.libraryItems[0],
            slot: view4.shots[0]!.keyframes[0]!.referenceOrder[0],
          }),
        },
      ]),
    });

    // 1) Step 4: 右移第 1 张参考槽 -> visualBody 中 {{Image 1}} / {{Image 2}} 同步互换；重复晋升同一参考图去重不叠加
    const v4 = render(<ImagesWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
    await screen.findByTestId("step4-visual-body-input");
    fireEvent.click(screen.getByRole("button", { name: "后移第1张" }));
    expect(screen.getByTestId("step4-visual-body-input")).toHaveValue("主体 {{Image 2}} 推开 {{Image 1}} 木门。");
    await waitFor(() => expect(step4Previews.length).toBeGreaterThan(0));
    expect(step4Previews.at(-1)?.visualBody).toBe("主体 {{Image 2}} 推开 {{Image 1}} 木门。");

    fireEvent.click(screen.getByTestId("step4-promote-ref-1-1"));
    await waitFor(() => expect(screen.getByTestId("step4-banner")).toHaveTextContent("已在参考列表中"));
    expect(screen.getAllByTestId(/^step4-crop-btn-/u)).toHaveLength(2);
    v4.unmount();

    // 2) Step 5: 窄屏（800px / matchMedia 920px）点「加参考」打开右侧抽屉，且右移槽位同步改写 overviewTask 与 segmentLines
    const origWidth = window.innerWidth;
    const origMatchMedia = window.matchMedia;
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 800 });
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: query.includes("920px"),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    try {
      render(<VideosWorkspace projectRoot={SUMMARY_FIXTURE.projectRoot} />);
      await screen.findByTestId("step5-overview-input");

      fireEvent.click(screen.getByRole("button", { name: "加参考" }));
      expect(screen.getByTestId("step5-right-pane")).toHaveClass("is-drawer-open");
      expect(screen.getByTestId("step5-library-picker")).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "后移第1张" }));
      expect(screen.getByTestId("step5-overview-input")).toHaveValue("基于 {{Mixed 2}} 与 {{Mixed 1}} 推门进入。");
      expect(screen.getByLabelText("第 1 段动作链")).toHaveValue("{{Mixed 2}} 缓步走向 {{Mixed 1}}。");
      await waitFor(() => expect(step5Previews.length).toBeGreaterThan(0));
      expect(step5Previews.at(-1)?.overviewTask).toBe("基于 {{Mixed 2}} 与 {{Mixed 1}} 推门进入。");
      expect(step5Previews.at(-1)?.segmentLines).toEqual(["{{Mixed 2}} 缓步走向 {{Mixed 1}}。"]);
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: origWidth });
      Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: origMatchMedia });
    }
  });

  it("U2-17: StructureEdit 只读禁用表单/确认框，且失败恢复不谎报「已按备份恢复」", () => {
    const mockController = {
      shotId: "shot-001",
      shotLabel: "镜头 01",
      open: true,
      readOnly: true,
      toggleOpen: vi.fn(),
      stage: "failed",
      tone: "danger",
      statusText: "失败",
      statusDetail: "",
      snapshot: { nodes: [] },
      draft: null,
      draftAvailable: false,
      preview: {
        id: "p-1",
        fingerprint: "fp-1",
        operations: [],
        changes: [],
        deletion: null,
        impact: { directNodes: [], indirectNodes: [], needsRecheck: [], drafts: [] },
        confirmationScope: ["00_总表.md"],
        backupPaths: ["00_总表.md"],
        expiresAt: "2026-12-18T12:00:00.000Z",
      },
      receipt: {
        status: "failed",
        files: [{ relPath: "00_总表.md", action: "update", status: "written" }],
        restore: { status: "failed", files: [] },
      },
      form: {
        targetId: "shot-001",
        action: "rename",
        name: "新镜名",
        settings: "",
        context: "",
        content: "",
        targetShotId: "",
        position: 0,
      },
      updateForm: vi.fn(),
      setAction: vi.fn(),
      setTargetId: vi.fn(),
      shotNode: null,
      targets: [{ id: "shot-001", kind: "shot", name: "开场推门", parentId: "group-001", order: 1, relPath: "a.md" }],
      boards: [],
      moveTargets: [],
      nodesById: new Map([["shot-001", { id: "shot-001", kind: "shot", name: "开场推门", parentId: "group-001", order: 1, relPath: "a.md" }]]),
      canPreview: false,
      canWrite: false,
      canRestore: false,
      restorable: false,
      busy: false,
      error: null,
      loadError: null,
      confirmed: false,
      setConfirmed: vi.fn(),
      restoreConfirmed: false,
      setRestoreConfirmed: vi.fn(),
      previewOperation: vi.fn(),
      applyPreview: vi.fn(),
      restoreReceipt: vi.fn(),
      recoverDraft: vi.fn(),
      retryLoad: vi.fn(),
    } as unknown as StructureEditorController;

    render(
      <>
        <StructureComposer controller={mockController} />
        <StructurePreview controller={mockController} />
      </>,
    );

    expect(screen.getByLabelText("名称")).toBeDisabled();
    expect(screen.getByTestId("structure-preview-status")).toHaveTextContent("恢复未完成");
    expect(screen.getByTestId("structure-preview-status")).not.toHaveTextContent("已按备份恢复");
  });
});
