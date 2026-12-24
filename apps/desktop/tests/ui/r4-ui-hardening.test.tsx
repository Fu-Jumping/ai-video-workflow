// @vitest-environment jsdom
// Round 4 UI / Shared Libs / CSS 回归测试：覆盖 R4-UI-P1-01..05 与 R4-UI-P2-01..06。
import "@testing-library/jest-dom/vitest";

import { readFileSync } from "node:fs";
import path from "node:path";

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ModelSwitchBlockerDialog } from "../../src/ui/components/references/ModelSwitchBlockerDialog.js";
import type { AttachedReferenceSlot } from "../../src/ui/components/references/ReferenceSlotBar.js";
import { OpenProjectShell, resetNavigationMemory } from "../../src/ui/components/project-navigation.js";
import {
  AVW_MARKDOWN_REF_CLICK_EVENT,
  useMarkdownRefPulse,
} from "../../src/ui/components/ui/ref-pulse.js";
import { SelectionProtection } from "../../src/ui/components/workspace/selection-protection.js";
import {
  replaceProposalSelection,
  resetProposalSelections,
} from "../../src/ui/components/workspace/proposal-selection-store.js";
import { humanizeObjectId } from "../../src/ui/lib/generation-display.js";
import { rememberRecentProject, clearRecentProjects } from "../../src/ui/lib/recent-projects.js";
import type { ModelSwitchCheckResult } from "../../src/ui/lib/references-client.js";
import { navigate, registerNavigationGuard } from "../../src/ui/lib/router.js";
import { resetOpenSummary, setOpenSummary } from "../../src/ui/lib/session-store.js";
import { canonicalShotIdOf, shotKeyOf } from "../../src/ui/lib/shot-label.js";
import { AbVideoPlayer } from "../../src/ui/pages/delivery/ab-video-player.js";
import { StructureEditPanel } from "../../src/ui/pages/workbench/structure-edit-panel.js";
import { useStructureEditor } from "../../src/ui/pages/workbench/structure-edit/use-structure-editor.js";
import {
  PREVIEW_ID,
  structurePreviewFixture,
  structureSnapshotFixture,
} from "./structure-edit-fixtures.js";
import {
  SUMMARY_FIXTURE,
  errorBody,
  installDesktopStub,
  okBody,
  resetUiState,
  routingApiRequest,
} from "./helpers.js";

const UI_ROOT = path.resolve(import.meta.dirname, "../../src/ui");
const SNAPSHOT_PATH = "/api/project/structure";
const DRAFT_PATH = "/api/project/structure/draft";
const PREVIEW_PATH = "/api/project/structure/preview";

function makeVideoSegment(
  usageId: string,
  shotId: string,
  durationSeconds: number,
  overrides: Record<string, unknown> = {},
) {
  return {
    usageId,
    shotId,
    shotKey: shotKeyOf(shotId),
    clipType: "video" as const,
    trimStartSeconds: 0,
    trimEndSeconds: null,
    audioEnabled: true,
    audioVolume: 1,
    fitModeOverride: null,
    note: null,
    stillImage: { status: "missing", fileName: null, absolutePath: null, selectionStatus: "missing" },
    selection: {
      status: "accepted",
      identity: { category: "video", objectId: shotKeyOf(shotId), purpose: "视频" },
      fileName: `${shotId}_v001_c01.mp4`,
      version: 1,
      candidate: 1,
      reviewStatus: "accepted",
      fileExists: true,
      durationSeconds,
      absolutePath: `E:/夹具/夹具项目/outputs/video/${shotId}/${shotId}_v001_c01.mp4`,
      effectiveSeconds: durationSeconds,
    },
    recalculation: null,
    recalculationBlocked: false,
    ...overrides,
  };
}

function makeProjectSummary(root: string, name: string) {
  return {
    ...SUMMARY_FIXTURE,
    projectRoot: root,
    projectName: name,
  };
}

beforeEach(() => {
  resetUiState();
  resetProposalSelections();
  clearRecentProjects();
  resetNavigationMemory();
  window.location.hash = "#/overview";
});

afterEach(() => {
  cleanup();
  resetProposalSelections();
  resetOpenSummary();
  clearRecentProjects();
  resetNavigationMemory();
  window.location.hash = "";
  vi.restoreAllMocks();
});

describe("Round 4 UI hardening", () => {
  it("R4-UI-P1-01: AbVideoPlayer 在 rVFC 分支收到真实 ended 事件时正常结束、循环及切换下一段，并清理监听器", () => {
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
    const rvfcQueue = new Map<HTMLVideoElement, Array<{ id: number; cb: VideoFrameRequestCallback }>>();
    const cancelSpy = vi.fn();
    let nextHandle = 1;

    Object.defineProperty(HTMLVideoElement.prototype, "requestVideoFrameCallback", {
      configurable: true,
      writable: true,
      value(this: HTMLVideoElement, cb: VideoFrameRequestCallback) {
        const id = nextHandle++;
        const list = rvfcQueue.get(this) ?? [];
        list.push({ id, cb });
        rvfcQueue.set(this, list);
        return id;
      },
    });
    Object.defineProperty(HTMLVideoElement.prototype, "cancelVideoFrameCallback", {
      configurable: true,
      writable: true,
      value: cancelSpy,
    });

    try {
      // (a) 未裁剪 5s@24fps 单段：尾帧 PTS = 4.9583s < 5.0s，随后触发 ended 必须收尾并退出播放
      const single = makeVideoSegment("u1", "shot-001", 5);
      const { unmount } = render(
        <AbVideoPlayer
          aspectRatio="16:9"
          fps={24}
          projectRoot={SUMMARY_FIXTURE.projectRoot}
          segments={[single as never]}
          subtitles={[]}
        />,
      );

      const videoA = screen.getByTestId("ab-video-a") as HTMLVideoElement;
      const playButton = screen.getByTestId("player-play-toggle");
      fireEvent.click(playButton);
      expect(playButton).toHaveAttribute("aria-pressed", "true");
      expect(playButton).toHaveAttribute("aria-label", "暂停");

      const firstEntry = rvfcQueue.get(videoA)?.shift();
      expect(firstEntry).toBeDefined();
      act(() => {
        firstEntry!.cb(100, { mediaTime: 119 / 24 } as VideoFrameCallbackMetadata);
      });
      // 尾帧尚未达到 5.0s，仍处于等待下一次回调的挂起状态
      const pendingBeforeEnd = rvfcQueue.get(videoA)?.at(-1);
      expect(pendingBeforeEnd).toBeDefined();

      const pausesBeforeEnd = pauseSpy.mock.calls.length;
      act(() => {
        videoA.dispatchEvent(new Event("ended"));
      });
      expect(cancelSpy).toHaveBeenCalledWith(pendingBeforeEnd!.id);
      expect(pauseSpy.mock.calls.length).toBeGreaterThan(pausesBeforeEnd);
      expect(playButton).toHaveAttribute("aria-pressed", "false");
      expect(playButton).toHaveAttribute("aria-label", "播放");
      expect(screen.getByTestId("player-timecode")).toHaveTextContent("00:05:00 / 00:05:00");

      // (b) 开启循环后，ended 必须回到 0、调用 play() 并重新注册 rVFC
      fireEvent.click(screen.getByTestId("player-loop-toggle"));
      fireEvent.click(playButton);
      const playsBeforeLoop = playSpy.mock.calls.length;
      const pendingLoopCount = (rvfcQueue.get(videoA) ?? []).length;
      act(() => {
        videoA.dispatchEvent(new Event("ended"));
      });
      expect(videoA.currentTime).toBeCloseTo(0, 3);
      expect(playSpy.mock.calls.length).toBeGreaterThan(playsBeforeLoop);
      expect((rvfcQueue.get(videoA) ?? []).length).toBeGreaterThan(pendingLoopCount);
      unmount();

      // (c) 多段预览时，首段 ended 必须推进到第二段起点
      rvfcQueue.clear();
      const seg1 = makeVideoSegment("u1", "shot-001", 3);
      const seg2 = makeVideoSegment("u2", "shot-002", 4);
      const multi = render(
        <AbVideoPlayer
          aspectRatio="16:9"
          fps={24}
          projectRoot={SUMMARY_FIXTURE.projectRoot}
          segments={[seg1 as never, seg2 as never]}
          subtitles={[]}
        />,
      );
      const multiVideoA = screen.getByTestId("ab-video-a") as HTMLVideoElement;
      const removeSpy = vi.spyOn(multiVideoA, "removeEventListener");
      fireEvent.click(screen.getByTestId("player-play-toggle"));
      act(() => {
        multiVideoA.dispatchEvent(new Event("ended"));
      });
      expect(screen.getByTestId("player-timecode")).toHaveTextContent("00:03:00 / 00:07:00");
      multi.unmount();
      expect(removeSpy).toHaveBeenCalledWith("ended", expect.any(Function));
    } finally {
      delete (HTMLVideoElement.prototype as { requestVideoFrameCallback?: unknown }).requestVideoFrameCallback;
      delete (HTMLVideoElement.prototype as { cancelVideoFrameCallback?: unknown }).cancelVideoFrameCallback;
    }
  });

  it("R4-UI-P1-02: shot-label 与 generation-display 支持带字母后缀及未补零镜头编号，并保持暗房交接匹配口径", () => {
    expect(shotKeyOf("shot-007a")).toBe("镜头-007a");
    expect(shotKeyOf("shot-7A")).toBe("镜头-007a");
    expect(shotKeyOf("shot-7")).toBe("镜头-007");
    expect(shotKeyOf("shot-002")).toBe("镜头-002");
    expect(shotKeyOf("custom-id")).toBe("custom-id");

    expect(canonicalShotIdOf("镜头-007a")).toBe("shot-007a");
    expect(canonicalShotIdOf("镜头-7A")).toBe("shot-007a");
    expect(canonicalShotIdOf("镜头-7")).toBe("shot-007");
    expect(canonicalShotIdOf("shot-7")).toBe("shot-007");
    expect(canonicalShotIdOf("shot-7A")).toBe("shot-007a");
    expect(canonicalShotIdOf("角色-主角")).toBe("角色-主角");

    // 暗房交接匹配口径：两边归一结果严格一致，且与不带后缀的 shot-007 保持区分
    expect(canonicalShotIdOf("镜头-007a")).toBe(canonicalShotIdOf("shot-007a"));
    expect(canonicalShotIdOf("镜头-007")).not.toBe(canonicalShotIdOf("shot-007a"));

    expect(humanizeObjectId("shot-007a")).toBe("镜头-007a");
    expect(humanizeObjectId("shot-7A")).toBe("镜头-007a");
    expect(humanizeObjectId("shot-7")).toBe("镜头-007");
  });

  it("R4-UI-P1-03: useStructureEditor 在编辑表单、切换动作或对象后自动清除未写入预览，阻止静默写入过期预览", async () => {
    const api = routingApiRequest([
      { method: "GET", path: SNAPSHOT_PATH, respond: () => okBody(structureSnapshotFixture()) },
      { method: "GET", path: DRAFT_PATH, respond: () => okBody(null) },
      { method: "POST", path: PREVIEW_PATH, respond: () => okBody(structurePreviewFixture()) },
    ]);
    installDesktopStub({ apiRequest: api });
    setOpenSummary(SUMMARY_FIXTURE);
    const user = userEvent.setup();

    render(<StructureEditPanel shotId="shot-001" defaultOpen />);
    const nameInput = await screen.findByLabelText<HTMLInputElement>("名称");
    await waitFor(() => expect(nameInput).toBeEnabled());

    // 先生成针对名称 "A" 的预览并勾选确认范围
    await user.clear(nameInput);
    await user.type(nameInput, "A");
    await user.click(screen.getByRole("button", { name: "预览影响" }));
    await screen.findByTestId("structure-preview");
    const confirmCheckbox = await screen.findByRole("checkbox", { name: /确认|范围/ });
    await user.click(confirmCheckbox);
    expect(screen.getByRole("button", { name: "确认写入" })).toBeEnabled();

    // 修改名称为 "B" 后，旧预览必须立即消失，回到可重新预览状态，不允许静默写入 "A"
    await user.type(nameInput, "B");
    expect(screen.queryByTestId("structure-preview")).toBeNull();
    expect(screen.queryByRole("button", { name: "确认写入" })).toBeNull();

    // 再次预览后切换操作类型，旧预览同样必须清除
    await user.click(screen.getByRole("button", { name: "预览影响" }));
    await screen.findByTestId("structure-preview");
    const actionSelect = screen.getByLabelText("操作");
    await user.selectOptions(actionSelect, "delete");
    expect(screen.queryByTestId("structure-preview")).toBeNull();

    // 验证 setTargetId 也能清除未写入预览（通过 hook 直接覆盖）
    const hookApi = routingApiRequest([
      { method: "GET", path: SNAPSHOT_PATH, respond: () => okBody(structureSnapshotFixture()) },
      { method: "GET", path: DRAFT_PATH, respond: () => okBody(null) },
      { method: "POST", path: PREVIEW_PATH, respond: () => okBody(structurePreviewFixture({ id: PREVIEW_ID })) },
    ]);
    installDesktopStub({ apiRequest: hookApi });
    const { result } = renderHook(() =>
      useStructureEditor({ shotId: "shot-001", summary: SUMMARY_FIXTURE, defaultOpen: true }),
    );
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());
    await act(async () => {
      await result.current.previewOperation();
    });
    expect(result.current.preview).not.toBeNull();
    expect(result.current.stage).toBe("awaiting-confirmation");
    act(() => {
      result.current.setConfirmed(true);
    });
    const otherTarget = result.current.targets.find((node) => node.id !== result.current.form.targetId);
    expect(otherTarget).toBeDefined();
    act(() => {
      result.current.setTargetId(otherTarget!.id);
    });
    expect(result.current.preview).toBeNull();
    expect(result.current.confirmed).toBe(false);
    expect(result.current.stage).toBe("ready");
    expect(result.current.canWrite).toBe(false);
  });

  it("R4-UI-P1-04: snapshot 为 null 时切换项目重新触发加载，且 StructureEditPanel 响应外部项目摘要变化", async () => {
    let snapshotCalls = 0;
    const api = routingApiRequest([
      {
        method: "GET",
        path: SNAPSHOT_PATH,
        respond: () => {
          snapshotCalls += 1;
          if (snapshotCalls === 1) return errorBody("load-failed", "项目甲加载失败");
          return okBody(structureSnapshotFixture());
        },
      },
      { method: "GET", path: DRAFT_PATH, respond: () => okBody(null) },
    ]);
    installDesktopStub({ apiRequest: api });

    const projectA = makeProjectSummary("E:\\项目甲", "项目甲");
    const projectB = makeProjectSummary("E:\\项目乙", "项目乙");
    setOpenSummary(projectA);

    render(<StructureEditPanel shotId="shot-001" defaultOpen />);
    await screen.findByText(/项目甲加载失败/);
    expect(snapshotCalls).toBe(1);

    // 切到项目乙：此前 snapshot === null，必须重新拉取而不是卡死在「加载中…」
    act(() => {
      setOpenSummary(projectB);
    });
    const nameInput = await screen.findByLabelText<HTMLInputElement>("名称");
    await waitFor(() => expect(nameInput).toBeEnabled());
    expect(snapshotCalls).toBe(2);
    expect(screen.queryByText("加载中…")).toBeNull();
  });

  it("R4-UI-P1-05: SelectionProtection 层级提升到 z-[85]，高于设置与扩展弹窗遮罩", () => {
    const api = routingApiRequest([
      { method: "POST", path: "/api/proposals/p1/confirm", respond: () => errorBody("save-failed", "保存失败") },
    ]);
    installDesktopStub({ apiRequest: api });
    setOpenSummary(SUMMARY_FIXTURE);

    replaceProposalSelection(
      {
        record: { id: "p1", version: 1, status: "pending" },
        selection: { version: 1, changeIds: [] },
        changes: [{ changeId: "c1" }],
      } as never,
      ["c1"],
    );

    render(<SelectionProtection />);
    act(() => {
      navigate("planning");
    });

    const dialog = screen.getByRole("dialog", { name: "选择尚未保存" });
    expect(dialog.parentElement).toHaveClass("z-[85]");
    expect(dialog.parentElement).not.toHaveClass("z-50");
  });

  it("R4-UI-P2-01 / P2-03 / P2-04: CSS 层级、全局脉冲高亮与设置开关焦点环均到位", () => {
    const shellCss = readFileSync(path.join(UI_ROOT, "design/shell.css"), "utf8");
    const titlebarMatch = shellCss.match(/\.app-titlebar\s*\{[^}]*\}/u);
    expect(titlebarMatch?.[0]).toContain("z-index: 50;");

    const appCss = readFileSync(path.join(UI_ROOT, "app.css"), "utf8");
    expect(appCss).toMatch(/\.avw-ref-pulse,\s*\.avw-target-pulse\s*\{[^}]*border-color:\s*var\(--wb-accent\);[^}]*box-shadow:\s*0 0 0 2px color-mix\(in oklab, var\(--wb-accent\) 35%, transparent\);/u);

    const settingsCss = readFileSync(path.join(UI_ROOT, "design/v5/views-settings.css"), "utf8");
    expect(settingsCss).toMatch(/\.settings-enable__switch input:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--wb-accent\);[^}]*outline-offset:\s*2px;/u);
  });

  it("R4-UI-P2-02: ModelSwitchBlockerDialog 使用 z-[80] 与 pt-11，并在 check 变更时重置勾选集合", () => {
    const slots: AttachedReferenceSlot[] = [
      { id: "r1", path: "a.png", sha256: "1", title: "图一", intent: "character", strength: "balanced" },
      { id: "r2", path: "b.png", sha256: "2", title: "图二", intent: "character", strength: "balanced" },
      { id: "r3", path: "c.png", sha256: "3", title: "图三", intent: "character", strength: "balanced" },
    ];
    const check1: ModelSwitchCheckResult = {
      allowed: false,
      toModel: "model-b",
      maxRefs: 2,
      overflowIndexes: [2],
      message: "超出上限",
      warnings: [],
      blockers: [],
      droppedItems: [],
    };
    const check2: ModelSwitchCheckResult = {
      ...check1,
      toModel: "model-c",
      maxRefs: 1,
      overflowIndexes: [1, 2],
    };

    const { rerender } = render(
      <ModelSwitchBlockerDialog check={check1} slots={slots} onCancel={vi.fn()} onConfirmTrim={vi.fn()} />,
    );
    const dialog = screen.getByTestId("model-switch-blocker-dialog");
    expect(dialog).toHaveClass("z-[80]", "pt-11");

    const checkboxes = screen.getAllByRole<HTMLInputElement>("checkbox");
    expect(checkboxes.map((box) => box.checked)).toEqual([false, false, true]);
    fireEvent.click(checkboxes[0]!);
    expect(checkboxes.map((box) => box.checked)).toEqual([true, false, true]);

    rerender(
      <ModelSwitchBlockerDialog check={check2} slots={slots} onCancel={vi.fn()} onConfirmTrim={vi.fn()} />,
    );
    const resetBoxes = screen.getAllByRole<HTMLInputElement>("checkbox");
    expect(resetBoxes.map((box) => box.checked)).toEqual([false, true, true]);
  });

  it("R4-UI-P2-05: 双重 useMarkdownRefPulse 监听器对同一事件仅执行一次跨步导航，但仍回调子工作区 onRefTarget", () => {
    const guardSpy = vi.fn();
    const removeGuard = registerNavigationGuard(guardSpy);
    const childOnRefTarget = vi.fn();
    const targetEl = document.createElement("div");
    targetEl.dataset.shotId = "shot-002";
    const addClassSpy = vi.spyOn(targetEl.classList, "add");
    document.body.appendChild(targetEl);

    function DualPulseHost() {
      useMarkdownRefPulse({ currentStep: "planning" });
      useMarkdownRefPulse({ currentStep: "planning", onRefTarget: childOnRefTarget });
      return null;
    }

    try {
      render(<DualPulseHost />);
      act(() => {
        window.dispatchEvent(new CustomEvent(AVW_MARKDOWN_REF_CLICK_EVENT, { detail: { refId: "shot-002" } }));
      });
      expect(guardSpy).toHaveBeenCalledTimes(1);
      expect(childOnRefTarget).toHaveBeenCalledWith("shot-002");
      expect(childOnRefTarget).toHaveBeenCalledTimes(1);
      expect(addClassSpy).toHaveBeenCalledTimes(1);
      expect(targetEl).toHaveClass("avw-ref-pulse", "avw-target-pulse");
    } finally {
      removeGuard();
      targetEl.remove();
    }
  });

  it("R4-UI-P2-06: AppTitlebar.quickOpen 连续快速双击同一菜单项只发送一次 openProject 请求", async () => {
    const openDeferred: { resolve?: () => void } = {};
    let openCalls = 0;
    const projectA = makeProjectSummary("E:\\项目甲", "项目甲");
    const projectB = makeProjectSummary("E:\\项目乙", "项目乙");

    const api = vi.fn(async (_method: string, route: string) => {
      if (route === "/api/project/open") {
        openCalls += 1;
        await new Promise<void>((resolve) => {
          openDeferred.resolve = resolve;
        });
        return { ok: true, status: 200, body: okBody(projectB) };
      }
      return { ok: true, status: 200, body: okBody(null) };
    });
    installDesktopStub({ apiRequest: api as never });
    setOpenSummary(projectA);
    rememberRecentProject(projectB);

    render(
      <OpenProjectShell current="overview">
        <div />
      </OpenProjectShell>,
    );

    fireEvent.click(screen.getByTestId("titlebar-project-menu-trigger"));
    const menuItem = screen.getByRole("menuitem", { name: /项目乙/ });
    // 在 React 尚未提交 openingPath 状态前同步连点两次
    fireEvent.click(menuItem);
    fireEvent.click(menuItem);

    expect(openCalls).toBe(1);
    await act(async () => {
      openDeferred.resolve?.();
      await Promise.resolve();
    });
  });
});
