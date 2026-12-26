// @vitest-environment jsdom
// Wave D1a P1 回归测试：U-019 (Step 7 FocusTrapDialog & hot-exit stash)、U-080 (stash 运行时校验)、
// U-081 (baseSha256 冲突门禁 & LRU 配额淘汰)、U-082 (Step 4/5 卸载保护 & StrictMode 原地切项目无残影)。
import "@testing-library/jest-dom/vitest";
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createEmptyPublishBundle, type PublishBundle } from "../../src/service/publish/types.js";
import { LocaleBridge } from "../../src/ui/components/locale-bridge.js";
import {
  HOT_EXIT_STASH_PREFIX,
  computeHotExitBaseHash,
  isPlainObject,
  readHotExitStash,
  saveHotExitStash,
} from "../../src/ui/lib/hot-exit-stash.js";
import { setLocaleMode } from "../../src/ui/lib/i18n.js";
import type { Step4WorkspaceView, Step5WorkspaceView } from "../../src/ui/lib/prompt-client.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import { ImagesWorkspace } from "../../src/ui/pages/steps/images-workspace.js";
import { PublishWorkspace } from "../../src/ui/pages/steps/publish-workspace.js";
import { VideosWorkspace } from "../../src/ui/pages/steps/videos-workspace.js";
import { SUMMARY_FIXTURE, installDesktopStub, okBody, resetUiState, routingApiRequest } from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

const ROOT_A = "/fixture/p1-ui-proj-a";
const ROOT_B = "/fixture/p1-ui-proj-b";
const SHA_A = "a".repeat(64);

function makePublishPayload(bundle: PublishBundle) {
  return {
    bundle,
    leaks: [],
    readOnly: false,
    files: {
      copyRelPath: "07_发布物料/文案.json",
      coverRelPath: "07_发布物料/封面.json",
    },
  };
}

function makeStep4Workspace(root: string, assembledPrompt = "中景，推门入巷。"): Step4WorkspaceView {
  return {
    projectRoot: root,
    projectName: root === ROOT_A ? "项目甲" : "项目乙",
    aspectRatio: "16:9",
    styleMode: "text",
    styleModeNotice: "文字定风",
    turnaroundKeepWhiteBg: true,
    projectDefaultAvoidTerms: ["水印"],
    defaultImageModelKey: "lib-image-2.6-s",
    defaultImagePlatform: "gpt-image-2",
    defaultImageSettings: {},
    pricingUpdatedAt: "2026-12-01",
    workflowProfile: "standard",
    keyframeMode: "all",
    maxShotSeconds: 30,
    libraryItems: [],
    shots: [
      {
        shotId: "shot-001",
        shotNumberLabel: "01",
        sceneId: "scene-001",
        groupId: "group-001",
        displayName: root === ROOT_A ? "甲镜推门" : "乙镜转身",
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
            relPath: "04_关键帧生成/00_图片发片提示词总单.md#shot-001-keyframe-01",
            mediaDirRelPath: "04_关键帧生成/场-001/镜头组-001/镜头-001",
            fileExists: true,
            isCustomAdded: false,
            syncState: "auto",
            autoUpdatedFromUpstream: false,
            fileSha256: SHA_A,
            storedBaseSha256: SHA_A,
            upstreamBaseSha256: SHA_A,
            modelKey: "lib-image-2.6-s",
            modeType: "text2image",
            platform: "gpt-image-2",
            params: { ratio: "16:9" },
            validCounts: [1],
            ruleNotices: [],
            modelValidation: { valid: true },
            isOverridden: false,
            recheckReasons: [],
            avoidMode: "inherit",
            avoidTerms: [],
            avoidTermsEn: [],
            projectDefaultAvoidTerms: ["水印"],
            turnaroundKeepWhiteBg: true,
            referenceOrder: [],
            unlinkedRefs: [],
            leadText: "中景",
            visualBody: assembledPrompt,
            avoidTail: "水印",
            assembledPrompt,
            upstreamText: assembledPrompt,
            manualText: assembledPrompt,
            wordCount: assembledPrompt.length,
            warnings: [],
            candidates: [],
          },
        ],
      },
    ],
  };
}

function makeStep5Workspace(root: string, assembledPrompt = "林澈缓步推门。"): Step5WorkspaceView {
  return {
    projectRoot: root,
    projectName: root === ROOT_A ? "项目甲" : "项目乙",
    aspectRatio: "16:9",
    styleMode: "text",
    styleModeNotice: "文字定风",
    defaultVideoModelKey: "star-video2.5",
    defaultVideoSettings: {},
    projectDefaultStyleLimit: "写实",
    projectDefaultSoundConstraints: { keepAmbient: true, noMusic: true, noSubtitle: true },
    projectDefaultIncludeSegmentDuration: false,
    pricingUpdatedAt: "2026-12-01",
    workflowProfile: "standard",
    keyframeMode: "all",
    maxShotSeconds: 30,
    libraryItems: [],
    shots: [
      {
        shotId: "shot-001",
        shotNumberLabel: "01",
        sceneId: "scene-001",
        groupId: "group-001",
        displayName: root === ROOT_A ? "甲视推门" : "乙视转身",
        relPath: "05_视频生成/00_视频发片提示词总单.md#shot-001",
        mediaDirRelPath: "05_视频生成/场-001/镜头组-001/镜头-001",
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
        styleLimit: "写实",
        projectDefaultStyleLimit: "写实",
        soundConstraints: { keepAmbient: true, noMusic: true, noSubtitle: true },
        soundConflicts: [],
        strippedImageFlags: [],
        referenceOrder: [],
        unlinkedRefs: [],
        leadBinding: "参考图",
        overviewTask: assembledPrompt,
        segments: [{ storyboardId: "sb-1", number: 1, durationSeconds: 5, rawText: assembledPrompt, renderedText: assembledPrompt }],
        tailStyle: "写实。",
        assembledPrompt,
        upstreamText: assembledPrompt,
        manualText: assembledPrompt,
        wordCount: assembledPrompt.length,
        warnings: [],
        keyframeGate: { passed: true, total: 1, accepted: 1, unreviewedKeyframeIds: [], message: "已审" },
        transitionFrames: [],
        candidates: [],
      },
    ],
  };
}

beforeEach(() => {
  resetUiState();
  installZeroExternalProbe();
  setOpenSummary({ ...SUMMARY_FIXTURE, projectRoot: ROOT_A });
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

describe("U-080 & U-081: hot-exit-stash 运行时校验、LRU 配额淘汰与失败回报", () => {
  it("readHotExitStash 对损坏 JSON 与校验不通过载荷返回 null 并自动清除污染键", () => {
    window.localStorage.setItem(`${HOT_EXIT_STASH_PREFIX}corrupt-json`, "{not-json");
    expect(readHotExitStash("corrupt-json")).toBeNull();
    expect(window.localStorage.getItem(`${HOT_EXIT_STASH_PREFIX}corrupt-json`)).toBeNull();

    window.localStorage.setItem(
      `${HOT_EXIT_STASH_PREFIX}bad-shape`,
      JSON.stringify({ savedAt: "2026-12-25T00:00:00.000Z", payload: { draft: null } }),
    );
    const result = readHotExitStash("bad-shape", (v): v is { draft: Record<string, unknown> } =>
      isPlainObject(v) && isPlainObject(v.draft),
    );
    expect(result).toBeNull();
    expect(window.localStorage.getItem(`${HOT_EXIT_STASH_PREFIX}bad-shape`)).toBeNull();
  });

  it("saveHotExitStash 遇到 QuotaExceededError 时优先按 LRU 淘汰非当前项目最旧键并重试成功，彻底写不下时返回 false", () => {
    const backing = new Map<string, string>();
    backing.set(
      `${HOT_EXIT_STASH_PREFIX}step4:${ROOT_B}:shot-1:kf-1`,
      JSON.stringify({ savedAt: "2026-12-20T00:00:00.000Z", payload: { old: "other-project" } }),
    );
    backing.set(
      `${HOT_EXIT_STASH_PREFIX}step4:${ROOT_A}:shot-old:kf-1`,
      JSON.stringify({ savedAt: "2026-12-19T00:00:00.000Z", payload: { old: "same-project" } }),
    );

    let failCount = 1;
    const mockStorage = {
      get length() {
        return backing.size;
      },
      key(index: number) {
        return [...backing.keys()][index] ?? null;
      },
      getItem(k: string) {
        return backing.get(k) ?? null;
      },
      setItem(k: string, v: string) {
        if (failCount > 0) {
          failCount -= 1;
          throw new DOMException("Quota exceeded", "QuotaExceededError");
        }
        backing.set(k, v);
      },
      removeItem(k: string) {
        backing.delete(k);
      },
      clear() {
        backing.clear();
      },
    } as Storage;

    const origDescriptor = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", { value: mockStorage, configurable: true });
    try {
      const ok = saveHotExitStash(`step4:${ROOT_A}:shot-new:kf-1`, { fresh: true }, { protectPrefix: `step4:${ROOT_A}:` });
      expect(ok).toBe(true);
      // 尽管同项目键更早，但优先淘汰了非当前项目（ROOT_B）的键
      expect(backing.has(`${HOT_EXIT_STASH_PREFIX}step4:${ROOT_B}:shot-1:kf-1`)).toBe(false);
      expect(backing.has(`${HOT_EXIT_STASH_PREFIX}step4:${ROOT_A}:shot-old:kf-1`)).toBe(true);
      expect(backing.has(`${HOT_EXIT_STASH_PREFIX}step4:${ROOT_A}:shot-new:kf-1`)).toBe(true);

      failCount = 100;
      const failed = saveHotExitStash(`step4:${ROOT_A}:shot-huge:kf-1`, { huge: true }, { protectPrefix: `step4:${ROOT_A}:` });
      expect(failed).toBe(false);
    } finally {
      if (origDescriptor) Object.defineProperty(window, "localStorage", origDescriptor);
    }
  });
});

describe("U-019: Step 7 发布物料受控确认框、<=4 字按钮纪律与崩溃暂存闭环", () => {
  it("快手启用「同抖音」弹出受控 FocusTrapDialog（不调 window.confirm），支持英文翻译与取消/确认，且所有按钮汉字<=4", async () => {
    const bundle = createEmptyPublishBundle();
    bundle.platforms.douyin.title = "抖音主标";
    bundle.platforms.kuaishou.title = "快手独有标题";

    const api = routingApiRequest([
      { method: "GET", path: "/api/publish", respond: () => okBody(makePublishPayload(bundle)) },
      { method: "PUT", path: "/api/publish", respond: (_m, _p, body) => okBody(makePublishPayload(body as PublishBundle)) },
    ]);
    installDesktopStub({ apiRequest: api });
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);

    setLocaleMode("en");
    render(
      <LocaleBridge>
        <PublishWorkspace projectRoot={ROOT_A} />
      </LocaleBridge>,
    );
    await waitFor(() => expect(screen.getByTestId("publish-workspace")).toBeInTheDocument());

    fireEvent.click(screen.getByTestId("publish-select-kuaishou"));
    fireEvent.click(screen.getByTestId("kuaishou-same-as-douyin"));
    expect(confirmSpy).not.toHaveBeenCalled();

    const dialog = screen.getByTestId("kuaishou-sync-confirm-dialog");
    expect(dialog).toBeInTheDocument();
    // 英文模式下经 LocaleBridge 翻译，无中文残留
    await waitFor(() => expect(dialog.textContent ?? "").not.toMatch(/[\u4e00-\u9fff]/u));

    // 取消保留独立文案
    fireEvent.click(screen.getByTestId("kuaishou-sync-cancel"));
    expect(screen.queryByTestId("kuaishou-sync-confirm-dialog")).not.toBeInTheDocument();
    expect((screen.getByTestId("kuaishou-same-as-douyin") as HTMLInputElement).checked).toBe(false);

    // 再次打开并确认
    fireEvent.click(screen.getByTestId("kuaishou-same-as-douyin"));
    fireEvent.click(screen.getByTestId("kuaishou-sync-confirm"));
    expect((screen.getByTestId("kuaishou-same-as-douyin") as HTMLInputElement).checked).toBe(true);
  });

  it("Step 7 写入 hot-exit stash、匹配基线自动恢复、磁盘变更时展示非阻塞冲突条（按钮汉字<=4）且保存后清理", async () => {
    const diskV1 = createEmptyPublishBundle();
    diskV1.platforms.douyin.title = "磁盘旧标题";
    const diskV2 = createEmptyPublishBundle();
    diskV2.platforms.douyin.title = "磁盘外部新版标题";

    let serverBundle = diskV1;
    const api = routingApiRequest([
      { method: "GET", path: "/api/publish", respond: () => okBody(makePublishPayload(serverBundle)) },
      {
        method: "PUT",
        path: "/api/publish",
        respond: (_m, _p, body) => {
          serverBundle = body as PublishBundle;
          return okBody(makePublishPayload(serverBundle));
        },
      },
    ]);
    installDesktopStub({ apiRequest: api });

    const { unmount } = render(<PublishWorkspace projectRoot={ROOT_A} />);
    await waitFor(() => expect(screen.getByTestId("publish-workspace")).toBeInTheDocument());

    fireEvent.change(screen.getByTestId("publish-title-input"), { target: { value: "未保存本地草稿" } });
    await waitFor(() => expect(readHotExitStash(`publish:${ROOT_A}`)).not.toBeNull());
    const stored = readHotExitStash<{ baseSha256?: string; bundle: PublishBundle }>(`publish:${ROOT_A}`);
    expect(stored?.baseSha256).toBe(computeHotExitBaseHash(JSON.stringify(diskV1)));
    unmount();

    // 外部文件已改为 diskV2：不得静默覆写磁盘新版，弹出非阻塞冲突条
    serverBundle = diskV2;
    render(<PublishWorkspace projectRoot={ROOT_A} />);
    await waitFor(() => expect(screen.getByTestId("publish-stash-conflict-banner")).toBeInTheDocument());
    expect((screen.getByTestId("publish-title-input") as HTMLInputElement).value).toBe("磁盘外部新版标题");

    // B-5 约束：所有冲突条按钮汉字数 <= 4
    for (const id of ["publish-stash-keep-disk", "publish-stash-restore-draft", "publish-stash-discard-draft"]) {
      const text = screen.getByTestId(id).textContent ?? "";
      const han = text.match(/[\u4e00-\u9fff]/gu) ?? [];
      expect(han.length).toBeLessThanOrEqual(4);
    }

    // 选择「恢复草稿」后恢复本地草稿，点击保存后清理暂存
    fireEvent.click(screen.getByTestId("publish-stash-restore-draft"));
    expect((screen.getByTestId("publish-title-input") as HTMLInputElement).value).toBe("未保存本地草稿");
    fireEvent.click(screen.getByTestId("publish-save-now"));
    await waitFor(() => expect(readHotExitStash(`publish:${ROOT_A}`)).toBeNull());
  });
});

describe("U-081 & U-082: Step 4/5 基线冲突门禁、卸载中在途保护与 StrictMode 原地切项目", () => {
  it("Step 4 磁盘基线变化时不静默覆写，显示冲突横幅并允许保留新版或恢复草稿", async () => {
    const diskV2 = makeStep4Workspace(ROOT_A, "磁盘新版提示词");
    saveHotExitStash(`step4:${ROOT_A}:shot-001:keyframe-01`, {
      baseSha256: "stale-base-sha",
      assembledPrompt: "旧未保存草稿提示词",
      visualBody: "旧未保存草稿提示词",
      manualFullPromptEdited: true,
    });
    const api = routingApiRequest([
      { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody(diskV2) },
    ]);
    installDesktopStub({ apiRequest: api });

    render(<ImagesWorkspace projectRoot={ROOT_A} />);
    await waitFor(() => expect(screen.getByTestId("step4-stash-conflict-banner")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("step4-stash-keep-disk"));
    expect(screen.queryByTestId("step4-stash-conflict-banner")).not.toBeInTheDocument();
    expect(readHotExitStash(`step4:${ROOT_A}:shot-001:keyframe-01`)).toBeNull();
  });

  it("Step 4 与 Step 5 在 StrictMode 下原地切换 projectRoot 无旧项目残影，且同项目卸载中保存返回不误清暂存", async () => {
    let activeData4 = makeStep4Workspace(ROOT_A);
    let resolveSave4!: (value: ReturnType<typeof okBody>) => void;
    const saveGate4 = new Promise<ReturnType<typeof okBody>>((resolve) => {
      resolveSave4 = resolve;
    });
    const api = routingApiRequest([
      { method: "GET", path: "/api/project/prompts/step4", respond: () => okBody(activeData4) },
      { method: "POST", path: "/api/project/prompts/step4/save", respond: () => saveGate4 },
      { method: "GET", path: "/api/project/prompts/step5", respond: () => okBody(makeStep5Workspace(ROOT_A)) },
    ]);
    installDesktopStub({ apiRequest: api });

    const { rerender, unmount } = render(
      <StrictMode>
        <ImagesWorkspace projectRoot={ROOT_A} />
      </StrictMode>,
    );
    await waitFor(() => expect(screen.getAllByText("甲镜推门").length).toBeGreaterThan(0));

    // 原地切到 ROOT_B：先进入 loading 态再稳定渲染项目乙
    activeData4 = makeStep4Workspace(ROOT_B);
    rerender(
      <StrictMode>
        <ImagesWorkspace projectRoot={ROOT_B} />
      </StrictMode>,
    );
    await waitFor(() => expect(screen.getAllByText("乙镜转身").length).toBeGreaterThan(0));

    // 在途保存期间卸载组件：resolve 后不得清除 stash
    const keyB = `step4:${ROOT_B}:shot-001:keyframe-01`;
    saveHotExitStash(keyB, { baseSha256: "keep-me", assembledPrompt: "保留草稿" });
    const saveBtn = screen.getByTestId("step4-save-btn");
    fireEvent.click(saveBtn);
    unmount();
    await act(async () => {
      resolveSave4(okBody({ keyframe: activeData4.shots[0]!.keyframes[0]!, snapshotRelPath: "snap.md" }));
      await Promise.resolve();
    });
    expect(readHotExitStash(keyB)).not.toBeNull();

    // Step 5 在 StrictMode 下原地切项目也无异常
    const ws5A = makeStep5Workspace(ROOT_A);
    const ws5B = makeStep5Workspace(ROOT_B);
    let cur5 = ws5A;
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/project/prompts/step5", respond: () => okBody(cur5) },
      ]),
    });
    const view5 = render(
      <StrictMode>
        <VideosWorkspace projectRoot={ROOT_A} />
      </StrictMode>,
    );
    await waitFor(() => expect(screen.getAllByText("甲视推门").length).toBeGreaterThan(0));
    cur5 = ws5B;
    view5.rerender(
      <StrictMode>
        <VideosWorkspace projectRoot={ROOT_B} />
      </StrictMode>,
    );
    await waitFor(() => expect(screen.getAllByText("乙视转身").length).toBeGreaterThan(0));
  });
});
