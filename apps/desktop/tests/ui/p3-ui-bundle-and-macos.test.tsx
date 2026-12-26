// @vitest-environment jsdom
// Stage 4 Wave B1 (S4-6) jsdom 界面回归测试：U-212, U-213, U-214（Node 侧 U-215 / U-224 位于 tests/p3-electron-macos-bundle.test.ts）。
import "@testing-library/jest-dom/vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AVW_MARKDOWN_REF_CLICK_EVENT,
  AVW_REF_PULSE_MS,
  cancelAllRefPulses,
  pulseRefElement,
  useMarkdownRefPulse,
} from "../../src/ui/components/ui/ref-pulse.js";
import { clearReadingPositions, DocumentReader } from "../../src/ui/components/workspace/document-reader.js";
import { setOpenSummary } from "../../src/ui/lib/session-store.js";
import type { StructureNode } from "../../src/ui/lib/workbench-contracts.js";
import { createDefaultAudioLaneState } from "../../src/ui/pages/delivery/audio-mixer.js";
import {
  AudioTracksPanel,
  computeTimelineClipWidthPx,
  type LiveAudioTrackItem,
} from "../../src/ui/pages/delivery/audio-tracks-panel.js";
import { LibraryPage } from "../../src/ui/pages/library/library-page.js";
import { StructureComposer } from "../../src/ui/pages/workbench/structure-edit/structure-composer.js";
import {
  useStructureEditor,
  type StructureEditForm,
  type StructureEditorController,
} from "../../src/ui/pages/workbench/structure-edit/use-structure-editor.js";
import { SUMMARY_FIXTURE, installDesktopStub, okBody, resetUiState, routingApiRequest } from "./helpers.js";
import { expectNoExternalCalls, installZeroExternalProbe, restoreZeroExternalProbe } from "./zero-external.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(HERE, "../..");

function makeAudioTrack(id: string, start: number, end: number): LiveAudioTrackItem {
  return {
    track: {
      id,
      kind: "sfx",
      relativePath: `assets/library/audio/${id}.wav`,
      label: `音效-${id}`,
      startSeconds: start,
      endSeconds: end,
      trimStartSeconds: 0,
      volume: 1,
      fadeInSeconds: 0,
      fadeOutSeconds: 0,
      muted: false,
      loop: false,
      sourceDurationSeconds: Math.max(0.5, end - start),
    },
    label: `音效-${id}`,
    availability: "ready",
    sourceDurationSeconds: Math.max(0.5, end - start),
    resolvedStartSeconds: start,
    resolvedEndSeconds: end,
    effectiveDurationSeconds: end - start,
    issueMessage: null,
  };
}

function makeComposerController(
  formOverrides: Partial<StructureEditForm> = {},
  overrides: Partial<StructureEditorController> = {},
): StructureEditorController {
  const shotNode: StructureNode = {
    id: "shot:scene-001/group-001/shot-001",
    kind: "shot",
    parentId: "group:scene-001/group-001",
    ownerId: "group:scene-001/group-001",
    name: "开场推门",
    position: 1,
    relPath: "03_分镜与镜头/场-001/镜头组-001/镜头-001/00_镜头总览.md",
    settingRefs: [],
    inheritedSettings: [],
    context: null,
  };
  return {
    shotId: "shot-001",
    shotLabel: "镜头-001",
    open: true,
    readOnly: false,
    toggleOpen: () => undefined,
    stage: "ready",
    tone: "neutral",
    statusText: "就绪",
    statusDetail: "",
    snapshot: null,
    draft: null,
    draftAvailable: false,
    preview: null,
    receipt: null,
    form: {
      action: "add",
      targetId: shotNode.id,
      name: "分镜-03",
      settings: "",
      context: "",
      content: "【画面】推门",
      targetShotId: "",
      position: 2,
      ...formOverrides,
    },
    updateForm: vi.fn(),
    setAction: vi.fn(),
    setTargetId: vi.fn(),
    shotNode,
    targets: [shotNode],
    boards: [],
    moveTargets: [],
    nodesById: new Map([[shotNode.id, shotNode]]),
    canPreview: true,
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
    previewOperation: async () => undefined,
    applyPreview: async () => undefined,
    restoreReceipt: async () => undefined,
    recoverDraft: async () => undefined,
    retryLoad: () => undefined,
    ...overrides,
  };
}

beforeEach(() => {
  resetUiState();
  clearReadingPositions();
  cancelAllRefPulses();
  installZeroExternalProbe();
  setOpenSummary(SUMMARY_FIXTURE);
});

afterEach(() => {
  try {
    expectNoExternalCalls();
  } finally {
    vi.useRealTimers();
    restoreZeroExternalProbe();
    cleanup();
    clearReadingPositions();
    cancelAllRefPulses();
    resetUiState();
    vi.restoreAllMocks();
  }
});

describe("Stage 4 Wave B1 (S4-6): U-212..U-214 UI regressions", () => {
  it("U-212: StructureComposer preserves empty position input and useStructureEditor disables boundary up/down and unchanged rename", async () => {
    const updateForm = vi.fn();
    const ctrl = makeComposerController({ action: "add", position: 2 }, { updateForm });
    render(<StructureComposer controller={ctrl} />);
    const posInput = screen.getByLabelText("目标位置");
    fireEvent.change(posInput, { target: { value: "" } });
    expect(updateForm).toHaveBeenCalledWith({ position: "" });

    // Full hook check: unchanged rename & boundary up/down disable canPreview
    const shotId = "shot:scene-001/group-001/shot-001";
    const board1Id = "storyboard:scene-001/group-001/shot-001/sb-1";
    const board2Id = "storyboard:scene-001/group-001/shot-001/sb-2";
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        {
          method: "GET",
          path: "/api/project/structure",
          respond: () =>
            okBody({
              projectRoot: SUMMARY_FIXTURE.projectRoot,
              mode: "content-tree",
              files: [],
              fingerprint: "a".repeat(64),
              nodes: [
                {
                  id: shotId,
                  kind: "shot",
                  parentId: "group:scene-001/group-001",
                  ownerId: "group:scene-001/group-001",
                  name: "开场推门",
                  position: 1,
                  relPath: "03/s.md",
                  settingRefs: [],
                  inheritedSettings: [],
                  context: null,
                },
                {
                  id: board1Id,
                  kind: "storyboard",
                  parentId: shotId,
                  ownerId: shotId,
                  name: "第一段",
                  position: 1,
                  relPath: "03/b1.md",
                  settingRefs: [],
                  inheritedSettings: [],
                  context: null,
                },
                {
                  id: board2Id,
                  kind: "storyboard",
                  parentId: shotId,
                  ownerId: shotId,
                  name: "第二段",
                  position: 2,
                  relPath: "03/b2.md",
                  settingRefs: [],
                  inheritedSettings: [],
                  context: null,
                },
              ],
            }),
        },
        { method: "GET", path: "/api/project/structure/draft", respond: () => okBody(null) },
      ]),
    });

    const { result } = renderHook(() =>
      useStructureEditor({ shotId: "shot-001", summary: SUMMARY_FIXTURE, defaultOpen: true }),
    );
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());

    // Default rename starts with unchanged target name -> disabled
    expect(result.current.form.action).toBe("rename");
    expect(result.current.canPreview).toBe(false);
    act(() => result.current.updateForm({ name: "新镜名" }));
    expect(result.current.canPreview).toBe(true);

    // First board cannot move "up", can move "down"
    act(() => result.current.setAction("up"));
    expect(result.current.form.targetId).toBe(board1Id);
    expect(result.current.canPreview).toBe(false);

    act(() => result.current.setTargetId(board2Id));
    expect(result.current.canPreview).toBe(true);

    // Last board cannot move "down"
    act(() => result.current.setAction("down"));
    expect(result.current.form.targetId).toBe(board2Id);
    expect(result.current.canPreview).toBe(false);

    // Clearing add position disables canPreview
    act(() => result.current.setAction("add"));
    act(() => result.current.updateForm({ name: "新分镜", position: "" }));
    expect(result.current.canPreview).toBe(false);
  });

  it("U-212: DocumentReader applies focusLine after async content arrival and clearReadingPositions resets scroll cache", () => {
    const scrollIntoViewMock = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewMock;

    const { rerender } = render(<DocumentReader documentKey="projA:doc1" content="" focusLine={3} />);
    expect(scrollIntoViewMock).not.toHaveBeenCalled();

    rerender(
      <DocumentReader
        documentKey="projA:doc1"
        content={"# 标题\n\n第三行正文"}
        focusLine={3}
      />,
    );
    expect(scrollIntoViewMock).toHaveBeenCalledTimes(1);
    const reader = screen.getByTestId("document-reader");
    expect(reader.querySelector(".avw-target-pulse")).not.toBeNull();

    // Unrelated content re-render with identical documentKey & focusLine must not re-scroll
    rerender(
      <DocumentReader
        documentKey="projA:doc1"
        content={"# 标题\n\n第三行正文（微调）"}
        focusLine={3}
      />,
    );
    expect(scrollIntoViewMock).toHaveBeenCalledTimes(1);

    // Scroll cache is cleared by clearReadingPositions()
    reader.scrollTop = 240;
    fireEvent.scroll(reader);
    clearReadingPositions();
    rerender(<DocumentReader documentKey="projA:doc2" content={"# B"} />);
    rerender(<DocumentReader documentKey="projA:doc1" content={"# 标题\n\n第三行正文"} />);
    expect(screen.getByTestId("document-reader").scrollTop).toBe(0);
  });

  it("U-212: ref-pulse invokes onDone when timer expires so useMarkdownRefPulse drops completed cleanups", () => {
    vi.useFakeTimers();
    const target = document.createElement("div");
    target.setAttribute("data-ref-target", "shot-001");
    document.body.appendChild(target);
    const onDone = vi.fn();
    pulseRefElement(target, AVW_REF_PULSE_MS, onDone);
    expect(target.classList.contains("avw-ref-pulse")).toBe(true);
    vi.advanceTimersByTime(AVW_REF_PULSE_MS);
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(target.classList.contains("avw-ref-pulse")).toBe(false);

    // Hook path also cleans up cleanly on timer expiry without lingering class/attr
    const { unmount } = renderHook(() => useMarkdownRefPulse({ stayInStep: true }));
    act(() => {
      window.dispatchEvent(new CustomEvent(AVW_MARKDOWN_REF_CLICK_EVENT, { detail: { refId: "shot-001", stayInStep: true } }));
    });
    expect(target.getAttribute("data-ref-pulsing")).toBe("true");
    vi.advanceTimersByTime(AVW_REF_PULSE_MS);
    expect(target.getAttribute("data-ref-pulsing")).toBeNull();
    unmount();
    target.remove();
  });

  it("U-213: computeTimelineClipWidthPx and AudioTracksPanel prevent short-clip neighbor overlap", () => {
    // Isolated short clip gets comfortable 20px floor (not 52px!)
    expect(computeTimelineClipWidthPx(9, 0, null, 20, 8)).toBe(20);
    // Tightly packed 0.3s clip at left=0 followed by clip at left=9 never overlaps left=9
    expect(computeTimelineClipWidthPx(9, 0, 9, 20, 8)).toBe(9);
    // Short clip with 16px neighbor gap leaves 2px breathing room (14px <= 16 - 2)
    expect(computeTimelineClipWidthPx(9, 0, 16, 20, 8)).toBe(14);
    // Long clip stays ruler-accurate
    expect(computeTimelineClipWidthPx(88, 0, 100, 20, 8)).toBe(88);

    render(
      <AudioTracksPanel
        disabled={false}
        fps={24}
        laneState={createDefaultAudioLaneState()}
        onAddAudioToLane={() => undefined}
        onCommitTrackTiming={() => undefined}
        onDeleteTrack={() => undefined}
        onSeek={() => undefined}
        onSelectTrack={() => undefined}
        onToggleLaneMute={() => undefined}
        onToggleLaneSolo={() => undefined}
        pixelsPerSecond={31}
        playheadSeconds={0}
        selectedTrackId={null}
        totalDurationSeconds={5}
        trackWidthPx={480}
        tracks={[makeAudioTrack("short-a", 0, 0.3), makeAudioTrack("short-b", 0.3, 0.6)]}
      />,
    );
    const clipA = screen.getByTestId("audio-clip-short-a");
    const clipB = screen.getByTestId("audio-clip-short-b");
    const widthA = Number.parseInt(clipA.style.inlineSize, 10);
    const leftB = Number.parseInt(clipB.style.insetInlineStart, 10);
    expect(widthA).toBeLessThanOrEqual(leftB);
    expect(widthA).toBeLessThan(52);
    expect(clipA).toHaveAttribute("data-compact", "true");
  });

  it("U-214: tokens.css scopes derived tokens to subtree themes and LibraryPage disables orphan cleanup when orphans is empty", async () => {
    const tokensCss = readFileSync(path.join(DESKTOP_ROOT, "src/ui/design/tokens.css"), "utf8");
    expect(tokensCss).toMatch(/:root,\s*\[data-theme="dark"\],\s*\[data-theme="light"\]\s*\{[\s\S]*?--wb-accent-wash:/u);

    let cleanupCalls = 0;
    installDesktopStub({
      apiRequest: routingApiRequest([
        { method: "GET", path: "/api/settings/write-mode", respond: () => okBody({ mode: "approval" }) },
        {
          method: "GET",
          path: /^\/api\/project\/references(?:\?|$)/u,
          respond: () =>
            okBody({
              items: [],
              documents: [],
              counts: { all: 0, external: 0, freeform_gen: 0, unreferenced: 0, missing: 0 },
              orphans: [],
            }),
        },
        { method: "GET", path: "/api/project/references/trash", respond: () => okBody({ entries: [] }) },
        {
          method: "POST",
          path: "/api/project/references/clean-orphans",
          respond: () => {
            cleanupCalls += 1;
            return okBody({ trashed: [] });
          },
        },
      ]),
    });

    render(<LibraryPage />);
    const openCleanBtn = await screen.findByRole("button", { name: "清理孤立文件" });
    fireEvent.click(openCleanBtn);

    const summary = await screen.findByTestId("library-clean-orphans-summary");
    expect(summary).toHaveTextContent("当前暂无未登记文件");
    const confirmBtn = screen.getByTestId("library-clean-orphans-confirm");
    expect(confirmBtn).toBeDisabled();
    fireEvent.click(confirmBtn);
    expect(cleanupCalls).toBe(0);
  });
});
