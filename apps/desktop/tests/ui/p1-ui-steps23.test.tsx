// @vitest-environment jsdom
// Wave D1a P1 回归测试：U-083 (Step 2 写回锁与定妆刷新保留草稿)、U-112 (Step 3 单文件多段隔离与零重复 key)、
// U-114 (Step 3 mediaFileUrl 传 projectRoot 且空 src 不渲染 <img>)。
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ProjectDocument } from "../../src/service/project/project-documents.js";
import {
  HOT_EXIT_STASH_PREFIX,
  readHotExitStash,
  saveHotExitStash,
} from "../../src/ui/lib/hot-exit-stash.js";
import type { StoryboardReviewView, StoryboardShotView } from "../../src/ui/lib/workbench-contracts.js";
import { SettingsWorkspace } from "../../src/ui/pages/steps/settings-workspace.js";
import { StoryboardWorkspace } from "../../src/ui/pages/steps/storyboard-workspace.js";
import { installDesktopStub, okBody, resetUiState, routingApiRequest } from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

const ROOT_A = "/fixture/p1-steps23-a";
const ROOT_B = "/fixture/p1-steps23-b";
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

const CHAR_DOC: ProjectDocument = {
  id: "02_世界设定/角色/林澈/00_林澈.md",
  title: "林澈",
  relPath: "02_世界设定/角色/林澈/00_林澈.md",
  content: [
    "# 林澈",
    "",
    "- ID：chr-aaaaaaaaaaaaaaaaaaaaaaaa",
    "- 核心身份：雨夜旅人。",
    "- 主角色：是",
    "- 三视图引用：@林澈三视图",
    "",
  ].join("\n"),
};

function makeSingleFileStoryboardReview(root: string): {
  review: StoryboardReviewView;
  docs: Array<{ id: string; title: string; relPath: string; content: string }>;
} {
  const singleRel = "03_分镜与镜头/场-001/镜头组-001/镜头-001.md";
  const inRootCandidate = `${root}/04_关键帧生成/场-001/镜头组-001/镜头-001/kf-01.png`;
  const outOfRootCandidate = "/outside-other-root/leak.png";
  const shot: StoryboardShotView = {
    shotId: "shot-001",
    shotNumberLabel: "01",
    sceneId: "scene-001",
    groupId: "group-001",
    name: "单文件多段测试镜",
    title: "# 镜头 001：单文件多段测试镜",
    summaryRelPath: singleRel,
    summarySha256: SHA_A,
    sceneOverviewRelPath: "03_分镜与镜头/场-001/00_场总览.md",
    sceneOverviewSha256: SHA_A,
    groupOverviewRelPath: "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md",
    groupOverviewSha256: SHA_A,
    status: "complete",
    introduction: "镜头总介。",
    introductionSource: "block",
    targetDuration: "10 秒",
    duration: { seconds: 10, total: 10, complete: true, missingCount: 0, limit: 30, overBy: 0, targetSeconds: 10, source: "segments" },
    segments: [
      {
        number: 1,
        relPath: singleRel,
        sha256: SHA_B,
        title: "分镜-01",
        name: "第 1 段",
        fields: {
          shotSize: "中景",
          camera: "平视",
          action: "第一段初始动作",
          movementType: "推进",
          movement: "缓推",
          sound: "雨声",
          durationSeconds: 4,
        },
        durationSeconds: 4,
        videoPrompt: "第一段视频提示词",
        keyframes: [{ id: "keyframe-01", number: 1, moment: "第一段关键帧", mappedSegment: 1, prompt: "kf1", copyablePrompt: null }],
        candidateKeyframe: "keyframe-01",
        candidates: [
          {
            identityKey: "keyframe:shot-001/keyframe-01",
            categoryLabel: "关键帧",
            objectId: "shot-001",
            purpose: "keyframe-01",
            displayName: "keyframe-01",
            version: 1,
            candidate: 1,
            fileName: "kf-01.png",
            fileFound: true,
            absolutePath: inRootCandidate,
            humanState: "waiting",
            humanStateLabel: "未审",
            reviewStatusLabel: "未审",
            selected: true,
            matchedKeyframe: "keyframe-01",
          },
        ],
        notes: ["第一段说明"],
      },
      {
        number: 2,
        relPath: singleRel,
        sha256: SHA_B,
        title: "分镜-02",
        name: "第 2 段",
        fields: {
          shotSize: "近景",
          camera: "仰拍",
          action: "第二段初始动作",
          movementType: "固定",
          movement: "静止",
          sound: "风声",
          durationSeconds: 6,
        },
        durationSeconds: 6,
        videoPrompt: "第二段视频提示词",
        keyframes: [{ id: "keyframe-02", number: 2, moment: "第二段关键帧", mappedSegment: 2, prompt: "kf2", copyablePrompt: null }],
        candidateKeyframe: "keyframe-02",
        candidates: [
          {
            identityKey: "keyframe:shot-001/keyframe-02",
            categoryLabel: "关键帧",
            objectId: "shot-001",
            purpose: "keyframe-02",
            displayName: "keyframe-02",
            version: 1,
            candidate: 1,
            fileName: "leak.png",
            fileFound: true,
            absolutePath: outOfRootCandidate,
            humanState: "waiting",
            humanStateLabel: "未审",
            reviewStatusLabel: "未审",
            selected: true,
            matchedKeyframe: "keyframe-02",
          },
        ],
        notes: ["第二段专属说明"],
      },
    ],
    script: null,
    referenceTokens: ["@林澈三视图"],
    referenceCategories: [
      {
        category: "character",
        label: "人物",
        matchedCount: 1,
        items: [
          {
            identityKey: "char:linche",
            category: "character",
            categoryLabel: "人物",
            displayName: "林澈",
            objectId: "chr-aaaaaaaaaaaaaaaaaaaaaaaa",
            version: 1,
            candidate: 1,
            fileName: "out.png",
            selected: true,
            fileFound: true,
            absolutePath: outOfRootCandidate,
            humanState: "accepted",
            stateLabel: "可用",
            matched: true,
          },
        ],
      },
      { category: "scene", label: "场景", items: [], matchedCount: 0 },
      { category: "prop", label: "道具", items: [], matchedCount: 0 },
      { category: "style", label: "风格", items: [], matchedCount: 0 },
    ],
    settingReferences: [
      {
        identityKey: "char:linche",
        token: "@林澈三视图",
        category: "character",
        categoryLabel: "人物",
        name: "林澈",
        objectId: "chr-aaaaaaaaaaaaaaaaaaaaaaaa",
        version: 1,
        candidate: 1,
        fileName: "out.png",
        absolutePath: outOfRootCandidate,
        missingImage: false,
        stateLabel: "可用",
      },
    ],
    keyframeSkipped: false,
    boundSettingPreviews: [],
    imagePromptFiles: [],
    notes: [],
  };

  const review: StoryboardReviewView = {
    projectRoot: root,
    projectName: "单文件分镜测试片",
    mode: "content-tree",
    scenes: [
      {
        sceneId: "scene-001",
        name: "第一场",
        overviewRelPath: "03_分镜与镜头/场-001/00_场总览.md",
        groupCount: 1,
        pendingCount: 0,
        groups: [
          {
            groupId: "group-001",
            sceneId: "scene-001",
            name: "第一组",
            overviewRelPath: "03_分镜与镜头/场-001/镜头组-001/00_镜头组总览.md",
            shotCount: 1,
            pendingCount: 0,
            shots: [shot],
          },
        ],
      },
    ],
    shotCount: 1,
    segmentCount: 2,
    overallPending: 0,
    warnings: [],
    generatedAt: "2026-12-25T00:00:00.000Z",
  };

  const docs = [
    { id: shot.sceneOverviewRelPath, title: "场总览", relPath: shot.sceneOverviewRelPath, content: "# 场总览\n" },
    { id: shot.groupOverviewRelPath, title: "组总览", relPath: shot.groupOverviewRelPath, content: "# 组总览\n" },
    { id: singleRel, title: "镜头-001", relPath: singleRel, content: "# 镜头 001\n- 分镜时长：4 秒\n- 分镜时长：6 秒\n" },
  ];
  return { review, docs };
}

beforeEach(() => {
  resetUiState();
  installZeroExternalProbe();
});

afterEach(() => {
  try {
    expectNoExternalCalls();
  } finally {
    restoreZeroExternalProbe();
    cleanup();
    resetUiState();
    vi.restoreAllMocks();
  }
});

describe("U-080 & U-083: Step 2 损坏暂存自愈、写回防重入与定妆刷新保留草稿", () => {
  it("损坏 settings stash 自动丢弃并恢复加载；正式写回防双击重入且切项目不误删新项目暂存", async () => {
    window.localStorage.setItem(
      `${HOT_EXIT_STASH_PREFIX}settings:${ROOT_A}`,
      JSON.stringify({ savedAt: "2026-12-25T00:00:00.000Z", payload: { draft: { "chr-aaaaaaaaaaaaaaaaaaaaaaaa": { states: "corrupt" } } } }),
    );
    saveHotExitStash(`settings:${ROOT_B}`, { draft: { "chr-aaaaaaaaaaaaaaaaaaaaaaaa": { overview: "乙项目草稿" } } });

    let proposeCount = 0;
    let resolvePropose!: (value: ReturnType<typeof okBody>) => void;
    const proposeGate = new Promise<ReturnType<typeof okBody>>((resolve) => {
      resolvePropose = resolve;
    });

    const api = routingApiRequest([
      { method: "GET", path: "/api/project/settings-entities", respond: () => ({ status: 404, body: { ok: false, error: { code: "not-found", message: "legacy" } } }) },
      { method: "GET", path: /^\/api\/project\/references(?:\?|$)/u, respond: () => okBody({ items: [], counts: {}, orphans: [] }) },
      { method: "GET", path: /^\/api\/project\/documents(?:\?|$)/u, respond: () => okBody({ documents: [CHAR_DOC], warnings: [] }) },
      { method: "GET", path: "/api/project/storyboard", respond: () => okBody({ projectRoot: ROOT_A, projectName: "测试", mode: "content-tree", scenes: [], shotCount: 0, segmentCount: 0, overallPending: 0, warnings: [], generatedAt: "2026-12-25T00:00:00.000Z" }) },
      { method: "GET", path: /^\/api\/project\/setting-media(?:\?|$)/u, respond: () => okBody({ chains: [] }) },
      {
        method: "POST",
        path: "/api/project/settings/propose",
        respond: () => {
          proposeCount += 1;
          return proposeGate;
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });

    const { rerender } = render(<SettingsWorkspace projectRoot={ROOT_A} />);
    await waitFor(() => expect(screen.getByTestId("settings-workspace")).toBeInTheDocument());
    expect(window.localStorage.getItem(`${HOT_EXIT_STASH_PREFIX}settings:${ROOT_A}`)).toBeNull();

    // 编辑概述，打开写回确认弹窗并连点两次确认保存
    const overviewInput = screen.getByDisplayValue("雨夜旅人。");
    fireEvent.change(overviewInput, { target: { value: "雨夜修伞人。" } });
    fireEvent.click(screen.getByTestId("settings-write-formal"));
    await waitFor(() => expect(screen.getByTestId("settings-write-preview")).toBeInTheDocument());

    const confirmBtn = screen.getByTestId("settings-write-confirm");
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(proposeCount).toBe(1));
    expect(confirmBtn).toBeDisabled();

    // 在途切到 ROOT_B，再放行旧提案：不得清除 ROOT_B 暂存
    rerender(<SettingsWorkspace projectRoot={ROOT_B} />);
    await act(async () => {
      resolvePropose(okBody({ id: "prop-1", version: 1, targets: [{ relPath: CHAR_DOC.relPath }] }));
      await Promise.resolve();
    });
    expect(readHotExitStash(`settings:${ROOT_B}`)).not.toBeNull();
  });

  it("自带参考图设为定妆刷新媒体时不丢失本地未保存草稿、不弹外部冲突条", async () => {
    const api = routingApiRequest([
      { method: "GET", path: "/api/project/settings-entities", respond: () => ({ status: 404, body: { ok: false, error: { code: "not-found", message: "legacy" } } }) },
      { method: "GET", path: /^\/api\/project\/references(?:\?|$)/u, respond: () => okBody({ items: [], counts: {}, orphans: [] }) },
      { method: "GET", path: /^\/api\/project\/documents(?:\?|$)/u, respond: () => okBody({ documents: [CHAR_DOC], warnings: [] }) },
      { method: "GET", path: "/api/project/storyboard", respond: () => okBody({ projectRoot: ROOT_A, projectName: "测试", mode: "content-tree", scenes: [], shotCount: 0, segmentCount: 0, overallPending: 0, warnings: [], generatedAt: "2026-12-25T00:00:00.000Z" }) },
      { method: "GET", path: /^\/api\/project\/setting-media(?:\?|$)/u, respond: () => okBody({ chains: [] }) },
      {
        method: "POST",
        path: "/api/project/references/import",
        respond: () => okBody({ item: { id: "ref-1", relativePath: "assets/library/references/a.png" } }),
      },
      { method: "POST", path: "/api/project/setting-media/adopt", respond: () => okBody({ ok: true }) },
    ]);
    installDesktopStub({
      apiRequest: api,
      selectFiles: vi.fn(async () => ["/fixture/picked.png"]),
    });

    render(<SettingsWorkspace projectRoot={ROOT_A} />);
    await waitFor(() => expect(screen.getByTestId("settings-workspace")).toBeInTheDocument());

    const overviewInput = screen.getByDisplayValue("雨夜旅人。");
    fireEvent.change(overviewInput, { target: { value: "尚未保存的本地人物概述" } });

    const adoptBtn = screen.getByTestId("settings-adopt-人物基底图");
    fireEvent.click(adoptBtn);

    await waitFor(() => expect(screen.getByTestId("settings-write-status")).toHaveTextContent("已设为人物基底图定妆图"));
    // 草稿完整保留且无「已恢复未保存草稿」与外部文件变动横幅
    expect(screen.getByDisplayValue("尚未保存的本地人物概述")).toBeInTheDocument();
    expect(screen.queryByText(/检测到外部文件变动/)).not.toBeInTheDocument();
    expect(screen.queryByText("已恢复未保存草稿")).not.toBeInTheDocument();
  });
});

describe("U-080, U-112 & U-114: Step 3 单文件多段隔离、零重复 key 与 mediaFileUrl 安全渲染", () => {
  it("单文件多段零重复 key，改第 2 段不覆盖第 1 段且仅提交第 2 段 diff，in-root 无需 setOpenSummary 正常出图、out-of-root 零空 src", async () => {
    // 损坏的 storyboard stash 自动清理而不崩溃
    window.localStorage.setItem(
      `${HOT_EXIT_STASH_PREFIX}storyboard:${ROOT_A}:shot-001`,
      JSON.stringify({ savedAt: "2026-12-25T00:00:00.000Z", payload: { draft: { name: "bad" } } }),
    );

    const { review, docs } = makeSingleFileStoryboardReview(ROOT_A);
    const savedBodies: unknown[] = [];
    const api = routingApiRequest([
      { method: "GET", path: "/api/project/storyboard", respond: () => okBody(review) },
      { method: "GET", path: /^\/api\/project\/documents(?:\?|$)/u, respond: () => okBody({ documents: docs, warnings: [] }) },
      { method: "GET", path: "/api/drafts", respond: () => okBody({ schemaVersion: 1, revision: 0, updatedAt: "", drafts: [] }) },
      {
        method: "POST",
        path: "/api/project/storyboard/save",
        respond: (_m, _p, body) => {
          savedBodies.push(body);
          return okBody({
            receipt: { status: "success" },
            shot: review.scenes[0]!.groups[0]!.shots[0]!,
            baseline: { summarySha256: SHA_A, segments: [] },
            notes: [],
          });
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    // 刻意不调用 setOpenSummary：验证 U-114 直接依赖 projectRoot prop 解析有效媒体 URL
    render(<StoryboardWorkspace projectRoot={ROOT_A} />);
    await waitFor(() => expect(screen.getByTestId("storyboard-review-text")).toBeInTheDocument());

    // 损坏暂存已被自动清理
    expect(window.localStorage.getItem(`${HOT_EXIT_STASH_PREFIX}storyboard:${ROOT_A}:shot-001`)).toBeNull();

    // U-114: 第 1 段 in-root 候选图成功渲染 avw-media://；越界设定缩略图不渲染 <img src="">
    const mainKfImg = screen.getByAltText("关键帧候选图 v1c1") as HTMLImageElement;
    expect(mainKfImg.getAttribute("src")).toMatch(/^avw-media:\/\/project\//u);
    const allImgs = Array.from(document.querySelectorAll("img"));
    expect(allImgs.some((img) => img.getAttribute("src") === "")).toBe(false);

    // 切到第 2 段：out-of-root 候选图回退占位，绝无空 src；修改第 2 段动作并保存
    fireEvent.click(screen.getByRole("button", { name: "第 2 段" }));
    await waitFor(() => expect(screen.getByDisplayValue("第二段初始动作")).toBeInTheDocument());
    expect(Array.from(document.querySelectorAll("img")).some((img) => img.getAttribute("src") === "")).toBe(false);

    fireEvent.change(screen.getByDisplayValue("第二段初始动作"), { target: { value: "第二段修改后动作" } });
    fireEvent.click(screen.getByRole("button", { name: /^保存$/u }));
    await waitFor(() => expect(savedBodies.length).toBe(1));

    const payload = savedBodies[0] as { segments: Array<{ storyboardNumber: number; fields: Record<string, unknown> }> };
    // U-112: 只提交了第 2 段的真实 diff，第 1 段完全不受影响
    expect(payload.segments).toHaveLength(1);
    expect(payload.segments[0]?.storyboardNumber).toBe(2);
    expect(payload.segments[0]?.fields).toEqual({ action: "第二段修改后动作" });

    // 切到文档视图：单文件共享 relPath 已去重，无重复 React key 警告
    fireEvent.click(screen.getByRole("tab", { name: /文档视图/u }));
    await waitFor(() => expect(screen.getByTestId("storyboard-document-view")).toBeInTheDocument());

    const errorCalls = errorSpy.mock.calls.map((args) => args.map(String).join(" "));
    expect(errorCalls.some((msg) => msg.includes("Encountered two children with the same key"))).toBe(false);
    expect(errorCalls.some((msg) => msg.includes("empty string") && msg.includes("src"))).toBe(false);
  });
});
