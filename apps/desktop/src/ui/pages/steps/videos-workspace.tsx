// Step 5 视频提示词工作台（单列流畅版）：
// - 左栏：可折展 3 级目录树（场 → 镜头组 → 镜头）+ 时长与状态徽章；
// - 中栏：镜头头 + 计划/生成时长差 + 4 个顺序面板（前段 / 动作链 / 收尾 / 生成）+ 衔接帧预览与四态候选视频；
// - 右栏：参数面板（视频模型 + 参考槽位与 frames2video 首尾帧锁 + 跳转）。
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  ClipboardList,
  Copy,
  ExternalLink,
  Eye,
  Film,
  Folder,
  FolderPlus,
  GitCompare,
  Image as ImageIcon,
  Layers,
  Lock,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  SkipForward,
  Wand2,
  X,
} from "lucide-react";

import { FocusTrapDialog } from "../../components/focus-trap-dialog.js";
import { GenerationExtensionSlot } from "../../components/extensions/generation-extension-slot.js";
import { UserText } from "../../components/user-text.js";
import {
  CropDialog,
  ReferenceSlotBar,
  type AttachedReferenceSlot,
} from "../../components/references/index.js";
import { Button } from "../../components/ui/button.js";
import { ApiError } from "../../lib/api-client.js";
import { consumePendingRefJump, isShotRefId, triggerRefPulseById } from "../../components/ui/ref-pulse.js";
import {
  clearHotExitStash,
  computeHotExitBaseHash,
  isPlainObject,
  readHotExitStash,
  registerUnsavedSource,
  saveHotExitStash,
} from "../../lib/hot-exit-stash.js";
import {
  eventMatchesWorkspacePaths,
  ExternalFilesChangedBanner,
  useExternalWorkspaceSync,
} from "../../components/workspace/external-files-changed-banner.js";
import { hasOpenModalDialog, isImeComposing } from "../../lib/keyboard-guards.js";
import { mediaFileUrl } from "../../lib/media-files.js";
import {
  copyTextToClipboard,
  formatCanvasCardAndNegativesCopyText,
  formatExternalAiRepairCopyText,
  promptClient,
  type MediaAssetView,
  type PromptOverrideMode,
  type PromptReferenceSlot,
  type SoundSubtitleConstraints,
  type Step5ShotWorkspaceView,
  type Step5WorkspaceView,
} from "../../lib/prompt-client.js";
import { type ReferenceViewItem } from "../../lib/references-client.js";
import { navigate, registerNavigationGuard } from "../../lib/router.js";
import { refreshShellStatus, useWriteMode } from "../../lib/shell-status.js";
import { useNarrowViewport } from "../../lib/use-narrow-viewport.js";
import { cn } from "../../lib/utils.js";

const STEP5_MASTER_SHEET_REL_PATH = "05_视频生成/00_视频发片提示词总单.md";

function withStep5MasterAnchor(relPath: string, shotId: string): string {
  const norm = relPath.replace(/\\/gu, "/");
  if (norm.includes("#") || norm !== STEP5_MASTER_SHEET_REL_PATH) return norm;
  return `${norm}#${shotId}`;
}

function isLegacyMissingEndpointError(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { status?: unknown }).status === 404;
}

function candidateStateBadge(
  humanState: string,
  fallbackLabel?: string,
  selected?: boolean,
  reviewStatusLabel?: string,
): { label: string; tone: string } {
  if (fallbackLabel === "已淘汰" || reviewStatusLabel === "不采用") {
    return { label: "已淘汰", tone: "m4-mini-tag--bad" };
  }
  if (humanState === "needs-recheck") {
    return { label: "待重看", tone: "m4-mini-tag--warn" };
  }
  if (selected === true) {
    return { label: "已选用", tone: "m4-mini-tag--ok" };
  }
  if (humanState === "accepted") {
    return { label: "已通过", tone: "m4-mini-tag--accent" };
  }
  if (humanState === "waiting" || humanState === "unreviewed") {
    return { label: "待审", tone: "" };
  }
  return { label: fallbackLabel || "待审", tone: "" };
}

interface Step5Draft {
  modelKey: string;
  modeType: string;
  params: Record<string, unknown>;
  includeSegmentDuration: boolean;
  styleLimitMode: PromptOverrideMode;
  styleLimit: string;
  soundConstraints: SoundSubtitleConstraints;
  leadBinding: string;
  overviewTask: string;
  segmentLines: string[];
  assembledPrompt: string;
  manualFullPromptEdited: boolean;
  referenceOrder: PromptReferenceSlot[];
}

function normalizePromptTextForCompare(text: string): string {
  return text.replace(/\r\n/gu, "\n").trim();
}

function step5StructuredCandidates(
  shot: Step5ShotWorkspaceView,
  draft: Pick<
    Step5Draft,
    "leadBinding" | "overviewTask" | "segmentLines" | "styleLimitMode" | "styleLimit" | "soundConstraints"
  >,
): string[] {
  const effectiveStyleLimit =
    draft.styleLimitMode === "inherit" ? shot.projectDefaultStyleLimit : draft.styleLimit;
  const computedTail = buildStep5LiveTail(effectiveStyleLimit, draft.soundConstraints).trim();
  const tails = new Set<string>([shot.tailStyle.trim(), computedTail]);
  const rawSegBlock = draft.segmentLines.map((line) => line.trim()).filter(Boolean).join("\n");
  const renderedSegBlock = shot.segments
    .map((seg) => (seg.renderedText ?? seg.rawText).trim())
    .filter(Boolean)
    .join("\n");
  const segBlocks = new Set<string>([rawSegBlock, renderedSegBlock]);

  const candidates = new Set<string>();
  for (const segBlock of segBlocks) {
    for (const tail of tails) {
      const joined = [draft.leadBinding.trim(), draft.overviewTask.trim(), segBlock, tail]
        .filter(Boolean)
        .join("\n\n");
      candidates.add(normalizePromptTextForCompare(joined));
    }
  }
  return [...candidates];
}

function isStep5AssembledMatchingStructured(
  shot: Step5ShotWorkspaceView,
  draft: Pick<
    Step5Draft,
    "leadBinding" | "overviewTask" | "segmentLines" | "styleLimitMode" | "styleLimit" | "soundConstraints"
  >,
  candidateText: string,
): boolean {
  const actual = normalizePromptTextForCompare(candidateText);
  if (!actual) return true;
  return step5StructuredCandidates(shot, draft).includes(actual);
}

function draftFromShot(shot: Step5ShotWorkspaceView): Step5Draft {
  const baseDraft: Step5Draft = {
    modelKey: shot.modelKey,
    modeType: shot.modeType,
    params: { ...(shot.params ?? {}) },
    includeSegmentDuration: shot.includeSegmentDuration,
    styleLimitMode: shot.styleLimitMode,
    styleLimit: shot.styleLimit,
    soundConstraints: { ...shot.soundConstraints },
    leadBinding: shot.leadBinding,
    overviewTask: shot.overviewTask,
    segmentLines: shot.segments.map((s) => s.rawText),
    assembledPrompt: shot.assembledPrompt,
    manualFullPromptEdited: false,
    referenceOrder: shot.referenceOrder.map((s) => ({ ...s })),
  };
  if (shot.syncState !== "auto") {
    const divergesFromStructured = !isStep5AssembledMatchingStructured(shot, baseDraft, shot.assembledPrompt);
    if (divergesFromStructured) {
      baseDraft.manualFullPromptEdited = true;
    }
  }
  return baseDraft;
}

function toAttachedSlots(slots: readonly PromptReferenceSlot[]): AttachedReferenceSlot[] {
  return slots.map((s) => ({
    id: s.id,
    ...(s.referenceId ? { referenceId: s.referenceId } : {}),
    ...(s.cropId ? { cropId: s.cropId } : {}),
    path: s.path,
    sha256: s.sha256,
    title: stripTechnicalEntityCodes(s.title),
    intent: s.intent,
    ...(s.characterSubtype ? { characterSubtype: s.characterSubtype } : {}),
    strength: s.strength,
    ...(s.realisticFaceNotice ? { realisticFaceNotice: s.realisticFaceNotice } : {}),
  }));
}

function toPromptSlots(slots: readonly AttachedReferenceSlot[]): PromptReferenceSlot[] {
  return slots.map((s) => ({
    id: s.id,
    ...(s.referenceId ? { referenceId: s.referenceId } : {}),
    ...(s.cropId ? { cropId: s.cropId } : {}),
    path: s.path,
    sha256: s.sha256,
    title: s.title,
    intent: s.intent,
    ...(s.characterSubtype ? { characterSubtype: s.characterSubtype } : {}),
    strength: s.strength,
    ...(s.realisticFaceNotice ? { realisticFaceNotice: s.realisticFaceNotice } : {}),
  }));
}

function detectLocalSoundConflicts(text: string, constraints: SoundSubtitleConstraints): string[] {
  const conflicts: string[] = [];
  const bodyWithoutNoMusic = text.replace(/无配乐/gu, "");
  if (constraints.noMusic && /(?:加配乐|背景音乐|配乐声|伴奏音乐|带配乐|背景配乐)/u.test(bodyWithoutNoMusic)) {
    conflicts.push("当前锁定「无配乐」，但提示词含配乐词汇");
  }
  if (constraints.noSubtitle && /(?:带字幕|加字幕|显示字幕|压入字幕|中文字幕|双语字幕)/u.test(text)) {
    conflicts.push("当前锁定「无字幕」，但提示词含字幕词汇");
  }
  if (!constraints.keepAmbient && /保留环境声/u.test(text)) {
    conflicts.push("已取消「保留环境声」，但提示词仍保留该指令");
  }
  return conflicts;
}

function friendlySceneLabel(sceneId: string): string {
  const num = sceneId.match(/(\d+)/u)?.[1];
  return num ? `第 ${Number.parseInt(num, 10)} 场` : "当前场次";
}

function friendlyGroupLabel(groupId: string): string {
  const num = groupId.match(/(\d+)/u)?.[1];
  return num ? `镜头组 ${num}` : "镜头组";
}

function stripTechnicalEntityCodes(text: string): string {
  return text.replace(/\b(?:chr|scn|sta|ang|prop|sty)-[0-9a-f]{24}\b/giu, "已绑定设定");
}

function formatUnlinkedRefLabel(token: string, name: string): string {
  const mdMatch = token.match(/^\[([^\]]+)\]\(ref:[^)]*\)$/u);
  if (mdMatch) {
    const inner = stripTechnicalEntityCodes(mdMatch[1]!).replace(/^@/u, "").trim();
    const cleanName = stripTechnicalEntityCodes(name).trim();
    return cleanName || inner || "设定";
  }
  if (/\b(?:chr|scn|sta|ang|prop|sty)-[0-9a-f]{24}\b/iu.test(token)) {
    const cleanName = stripTechnicalEntityCodes(name).trim();
    return cleanName || stripTechnicalEntityCodes(token).trim() || "设定";
  }
  return stripTechnicalEntityCodes(token).trim() || stripTechnicalEntityCodes(name).trim() || "设定";
}

function syncBadgeText(state: Step5ShotWorkspaceView["syncState"]): { text: string; tone: string } {
  if (state === "manual-upstream-changed") {
    return { text: "上游有新变动", tone: "m4-mini-tag m4-mini-tag--warn" };
  }
  if (state === "manual-locked") {
    return { text: "手改锁定", tone: "m4-mini-tag m4-mini-tag--accent" };
  }
  return { text: "自动同步", tone: "m4-toolbar-meta" };
}

function formatVideoModeLabel(modeType: string | undefined): string {
  if (modeType === "mixed2video") return "多图参考";
  if (modeType === "frames2video") return "首尾帧";
  if (modeType === "image2video") return "图生视频";
  if (modeType === "text2video") return "文生视频";
  return modeType || "默认";
}

function formatStep5GateText(gate: Step5ShotWorkspaceView["keyframeGate"]): string {
  if (gate.unreviewedKeyframeIds.length > 0) {
    return `第 4 步有 ${gate.unreviewedKeyframeIds.length} 张关键帧待审`;
  }
  return stripTechnicalEntityCodes(gate.message)
    .replace(/[（(]keyframe-\d+[）)]/giu, "")
    .replace(/，建议确认后再提交生成；勾选确认后仍可继续。?/u, "");
}

function promptSlotsEqual(a: readonly PromptReferenceSlot[], b: readonly PromptReferenceSlot[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((slot, idx) => {
    const other = b[idx];
    return other !== undefined && slot.id === other.id && slot.path === other.path && slot.sha256 === other.sha256;
  });
}

function readStep5Ratio(params: Record<string, unknown> | undefined, fallback: string): string {
  if (typeof params?.ratio === "string" && params.ratio !== "auto") return params.ratio;
  if (typeof params?.aspectRatio === "string" && params.aspectRatio !== "auto") return params.aspectRatio;
  if (typeof params?.ratio_auto === "string" && params.ratio_auto !== "auto") return params.ratio_auto;
  return fallback;
}

function buildStep5LiveTail(styleLimit: string, constraints: SoundSubtitleConstraints): string {
  const base = styleLimit.trim();
  const soundTokens: string[] = [];
  if (constraints.keepAmbient && !base.includes("保留环境声")) soundTokens.push("保留环境声");
  if (constraints.noMusic && !base.includes("无配乐")) soundTokens.push("无配乐");
  if (constraints.noSubtitle && !base.includes("无字幕")) soundTokens.push("无字幕");
  const soundLine = soundTokens.length > 0 ? `${soundTokens.join("、")}。` : "";
  if (base && soundLine) {
    const punctuated = /[。！？!?]$/u.test(base) ? base : `${base}。`;
    return `${punctuated} ${soundLine}`;
  }
  return base || soundLine;
}

function hasStep5StructuredChanges(activeShot: Step5ShotWorkspaceView, draft: Step5Draft): boolean {
  const soundChanged =
    draft.soundConstraints.keepAmbient !== activeShot.soundConstraints.keepAmbient ||
    draft.soundConstraints.noMusic !== activeShot.soundConstraints.noMusic ||
    draft.soundConstraints.noSubtitle !== activeShot.soundConstraints.noSubtitle;
  const styleChanged = draft.styleLimitMode !== activeShot.styleLimitMode || draft.styleLimit !== activeShot.styleLimit;
  const segmentsChanged =
    draft.segmentLines.length !== activeShot.segments.length ||
    draft.segmentLines.some((line, idx) => line !== (activeShot.segments[idx]?.rawText ?? ""));
  return (
    draft.includeSegmentDuration !== activeShot.includeSegmentDuration ||
    draft.leadBinding !== activeShot.leadBinding ||
    draft.overviewTask !== activeShot.overviewTask ||
    segmentsChanged ||
    styleChanged ||
    soundChanged
  );
}

function formatLiveStep5Segment(
  rawLine: string,
  seg: Step5ShotWorkspaceView["segments"][number] | undefined,
  allocatedDuration: number | undefined,
  activeShotIncludeDuration: boolean,
  includeDuration: boolean,
): string {
  const trimmed = rawLine.trim();
  if (!trimmed) return "";
  if (
    includeDuration === activeShotIncludeDuration
    && seg
    && seg.rawText.trim() === trimmed
    && typeof seg.renderedText === "string"
    && seg.renderedText.trim().length > 0
  ) {
    return seg.renderedText.trim();
  }
  const clean = trimmed.replace(/^(镜头\s*\d+)\s*[（(][^）)]*[）)]\s*([：:])/u, "$1$2");
  const dur = allocatedDuration ?? seg?.durationSeconds ?? null;
  if (!includeDuration || dur === null) return clean;
  const matched = clean.match(/^(镜头\s*\d+)\s*([：:])([\s\S]*)$/u);
  if (matched !== null) {
    return `${matched[1]}（${dur}秒）${matched[2]}${matched[3]}`;
  }
  return `${clean}（${dur}秒）`;
}

function computeLiveStep5PromptText(activeShot: Step5ShotWorkspaceView, draft: Step5Draft): string {
  if (draft.manualFullPromptEdited) {
    return draft.assembledPrompt;
  }
  const soundChanged =
    draft.soundConstraints.keepAmbient !== activeShot.soundConstraints.keepAmbient ||
    draft.soundConstraints.noMusic !== activeShot.soundConstraints.noMusic ||
    draft.soundConstraints.noSubtitle !== activeShot.soundConstraints.noSubtitle;
  const styleChanged = draft.styleLimitMode !== activeShot.styleLimitMode || draft.styleLimit !== activeShot.styleLimit;
  const effectiveStyleLimit =
    draft.styleLimitMode === "inherit" ? activeShot.projectDefaultStyleLimit : draft.styleLimit;
  const liveTail =
    styleChanged || soundChanged
      ? buildStep5LiveTail(effectiveStyleLimit, draft.soundConstraints)
      : activeShot.tailStyle.trim();
  const segmentBlock = draft.segmentLines
    .map((line, idx) =>
      formatLiveStep5Segment(
        line,
        activeShot.segments[idx],
        activeShot.proportionalDurations?.[idx],
        activeShot.includeSegmentDuration,
        draft.includeSegmentDuration,
      ),
    )
    .filter(Boolean)
    .join("\n");
  return (
    [draft.leadBinding.trim(), draft.overviewTask.trim(), segmentBlock, liveTail].filter(Boolean).join("\n\n") ||
    draft.assembledPrompt
  );
}

function buildLiveStep5CopyPayload(
  workspace: Step5WorkspaceView,
  activeShot: Step5ShotWorkspaceView,
  draft: Step5Draft,
  activeDurationSec: number | null,
  allConflicts: readonly string[],
): {
  promptText: string;
  canvasCardText: string;
  negativeConstraints: string[];
  negativeConstraintsText: string;
  warnings: string[];
} {
  const ratioStr = readStep5Ratio(draft.params, workspace.aspectRatio ?? "16:9");
  const serverRatioStr = readStep5Ratio(activeShot.params, workspace.aspectRatio ?? "16:9");
  const refsChanged = !promptSlotsEqual(draft.referenceOrder, activeShot.referenceOrder);
  const modelOrModeChanged =
    draft.modelKey !== activeShot.modelKey || draft.modeType !== activeShot.modeType || ratioStr !== serverRatioStr;
  const soundChanged =
    draft.soundConstraints.keepAmbient !== activeShot.soundConstraints.keepAmbient ||
    draft.soundConstraints.noMusic !== activeShot.soundConstraints.noMusic ||
    draft.soundConstraints.noSubtitle !== activeShot.soundConstraints.noSubtitle;
  const styleChanged = draft.styleLimitMode !== activeShot.styleLimitMode || draft.styleLimit !== activeShot.styleLimit;
  const segmentsChanged =
    draft.segmentLines.length !== activeShot.segments.length ||
    draft.segmentLines.some((line, idx) => line !== (activeShot.segments[idx]?.rawText ?? ""));
  const textPartsChanged =
    draft.includeSegmentDuration !== activeShot.includeSegmentDuration ||
    draft.leadBinding !== activeShot.leadBinding ||
    draft.overviewTask !== activeShot.overviewTask ||
    segmentsChanged ||
    styleChanged ||
    soundChanged;

  const promptText = draft.manualFullPromptEdited
    ? draft.assembledPrompt
    : textPartsChanged
      ? computeLiveStep5PromptText(activeShot, draft)
      : draft.assembledPrompt || activeShot.copyablePromptSection || "";

  let canvasCardText = activeShot.canvasCardText ?? "";
  if (refsChanged || modelOrModeChanged || !canvasCardText) {
    const placeholderKind = draft.modeType === "mixed2video" ? "Mixed" : "Image";
    const slotLines =
      draft.referenceOrder.length > 0
        ? draft.referenceOrder.map(
            (slot, idx) =>
              `- 上传顺序 ${idx + 1}（{{${placeholderKind} ${idx + 1}}}）：@${stripTechnicalEntityCodes(slot.title)}（${slot.path}）`,
          )
        : ["- 本镜无需上传额外参考图，可直接按文字提示词生视频。"];
    canvasCardText = [
      `- 执行模型 / 规格：${draft.modelKey}（${draft.modeType}） · ${ratioStr}${activeDurationSec !== null ? ` · 目标 ${activeDurationSec} 秒` : ""}`,
      ...slotLines,
    ].join("\n");
  }

  let negativeConstraints = activeShot.negativeConstraints ? [...activeShot.negativeConstraints] : [];
  let negativeConstraintsText = activeShot.negativeConstraintsText ?? "";
  if (soundChanged || negativeConstraints.length === 0) {
    const nonSoundExisting = negativeConstraints.filter(
      (line) => !/^(?:无配乐|无字幕)(?:、(?:无配乐|无字幕))*[。.]?$/u.test(line.trim()),
    );
    const liveNegs: string[] = [];
    const pushNeg = (value: string) => {
      const cleaned = value.trim();
      if (cleaned && !liveNegs.includes(cleaned)) liveNegs.push(cleaned);
    };
    const soundParts = [
      draft.soundConstraints.noMusic ? "无配乐" : "",
      draft.soundConstraints.noSubtitle ? "无字幕" : "",
    ].filter(Boolean);
    if (soundParts.length > 0) pushNeg(`${soundParts.join("、")}。`);
    for (const item of nonSoundExisting) pushNeg(item);
    negativeConstraints = liveNegs;
    negativeConstraintsText = liveNegs.map((item) => `- ${item}`).join("\n");
  }

  const warnings = [...new Set([...(activeShot.warnings ?? []), ...allConflicts])];
  return {
    promptText,
    canvasCardText,
    negativeConstraints,
    negativeConstraintsText,
    warnings,
  };
}

function computeStep5BaseHash(shot: Step5ShotWorkspaceView): string {
  return computeHotExitBaseHash({
    syncState: shot.syncState,
    draft: draftFromShot(shot),
  });
}

export function VideosWorkspace({
  projectRoot,
  initialShotId,
  onShotChange,
}: {
  projectRoot: string;
  initialShotId?: string | undefined;
  onShotChange?: ((shotId: string) => void) | undefined;
  // 测试桩兼容保留
  fallbackView?: ReactNode;
}) {
  const writeMode = useWriteMode();
  const isReadOnly = writeMode === "readonly";
  const mountedRef = useRef(true);
  const prevRootRef = useRef(projectRoot);
  const rootRef = useRef(projectRoot);
  const workspaceRootRef = useRef<HTMLDivElement | null>(null);
  const loadSeqRef = useRef(0);
  const previewSeqRef = useRef(0);
  const selectionSeqRef = useRef(0);
  const saveBusyRef = useRef(false);
  const conflictBusyRef = useRef(false);
  const ackBusyRef = useRef(false);
  const resetBusyRef = useRef(false);
  const candBusyRef = useRef(false);
  const kfToggleBusyRef = useRef(false);
  const navSaveLockRef = useRef(false);
  const quotaWarnedRef = useRef(false);
  const syncedInitialShotRef = useRef<string | undefined>(initialShotId);
  const initialShotRef = useRef<string | undefined>(initialShotId);
  initialShotRef.current = initialShotId;

  const [workspace, setWorkspace] = useState<Step5WorkspaceView | null>(null);
  const [loadedRoot, setLoadedRoot] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [activeShotId, setActiveShotId] = useState<string>(initialShotId ?? "");
  const activeShotIdRef = useRef(activeShotId);
  activeShotIdRef.current = activeShotId;
  const [leftOpen, setLeftOpen] = useState(true);
  const [rightOpen, setRightOpen] = useState(true);
  const narrow = useNarrowViewport(920);
  const [leftDrawer, setLeftDrawer] = useState(false);
  const [rightDrawer, setRightDrawer] = useState(false);
  const [collapsedScenes, setCollapsedScenes] = useState<Record<string, boolean>>({});
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({});
  const [draft, setDraft] = useState<Step5Draft | null>(null);
  const draftRef = useRef<Step5Draft | null>(null);
  draftRef.current = draft;
  const activeShotSyncRef = useRef<Step5ShotWorkspaceView["syncState"]>("auto");
  const commitDraft = useCallback((next: Step5Draft | null) => {
    draftRef.current = next;
    setDraft(next);
  }, []);
  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(false);
  const [saving, setSaving] = useState(false);
  const [kfToggleBusy, setKfToggleBusy] = useState(false);
  const [confirmSkipOpen, setConfirmSkipOpen] = useState(false);
  const [conflictBusy, setConflictBusy] = useState(false);
  const [candBusy, setCandBusy] = useState(false);
  const [resetBusy, setResetBusy] = useState(false);
  const [ackBusy, setAckBusy] = useState(false);
  const [banner, setBanner] = useState<{ tone: "ok" | "warn" | "error"; text: string } | null>(null);
  const [stashedConflict, setStashedConflict] = useState<{ key: string; draft: Step5Draft } | null>(null);
  const [lastSnapshotRelPath, setLastSnapshotRelPath] = useState<string | null>(null);
  const [libraryPickerOpen, setLibraryPickerOpen] = useState(false);
  const [libraryQuery, setLibraryQuery] = useState("");
  const shouldScrollPickerRef = useRef(false);

  useEffect(() => {
    if (!libraryPickerOpen || collapsedSections.refs || !shouldScrollPickerRef.current) return;
    shouldScrollPickerRef.current = false;
    if (typeof window === "undefined") return;
    window.requestAnimationFrame?.(() => {
      const picker =
        workspaceRootRef.current?.querySelector<HTMLElement>('[data-testid="step5-library-picker"]')
        ?? document.querySelector<HTMLElement>('[data-testid="step5-library-picker"]');
      picker?.scrollIntoView?.({ block: "nearest" });
    });
  }, [libraryPickerOpen, collapsedSections.refs]);

  const [conflictOpen, setConflictOpen] = useState(false);
  const [mergedText, setMergedText] = useState("");
  const [cropTarget, setCropTarget] = useState<{ item: ReferenceViewItem; slotIndex: number } | null>(null);
  const [navConfirmProceed, setNavConfirmProceed] = useState<(() => void) | null>(null);
  const [navSaveError, setNavSaveError] = useState<string | null>(null);
  const lastSaveErrorRef = useRef<string | null>(null);
  const [copiedAction, setCopiedAction] = useState<"prompt" | "canvas" | "external" | "relpath" | null>(null);

  const markDirty = useCallback((next: boolean) => {
    dirtyRef.current = next;
    setDirty(next);
  }, []);

  useEffect(() => {
    setLeftDrawer(false);
    setRightDrawer(false);
  }, [narrow]);

  useEffect(() => {
    if (!narrow || (!leftDrawer && !rightDrawer)) return;
    if (conflictOpen || cropTarget !== null || navConfirmProceed !== null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || isImeComposing(event) || hasOpenModalDialog()) return;
      setLibraryPickerOpen(false);
      setLeftDrawer(false);
      setRightDrawer(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [narrow, leftDrawer, rightDrawer, conflictOpen, cropTarget, navConfirmProceed]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
      previewSeqRef.current += 1;
      selectionSeqRef.current += 1;
    };
  }, []);

  const stashKey = `step5:${projectRoot}:${activeShotId}`;

  const applyShotWithStash = useCallback(
    (shot: Step5ShotWorkspaceView) => {
      activeShotSyncRef.current = shot.syncState;
      setActiveShotId(shot.shotId);
      setCopiedAction(null);
      quotaWarnedRef.current = false;
      const key = `step5:${projectRoot}:${shot.shotId}`;
      const stashed = readHotExitStash<Record<string, unknown>>(key, isPlainObject);
      const baseDraft = draftFromShot(shot);
      const diskBaseSha = computeStep5BaseHash(shot);
      if (stashed) {
        const hasFullDraft =
          Array.isArray(stashed.segmentLines)
          || typeof stashed.leadBinding === "string"
          || typeof stashed.overviewTask === "string"
          || typeof stashed.manualFullPromptEdited === "boolean"
          || Array.isArray(stashed.referenceOrder)
          || isPlainObject(stashed.soundConstraints);
        let restored: Step5Draft | null = null;
        if (hasFullDraft) {
          const soundObj = isPlainObject(stashed.soundConstraints) ? stashed.soundConstraints : null;
          const restoredSound = soundObj
            ? {
                keepAmbient:
                  typeof soundObj.keepAmbient === "boolean"
                    ? soundObj.keepAmbient
                    : baseDraft.soundConstraints.keepAmbient,
                noMusic:
                  typeof soundObj.noMusic === "boolean"
                    ? soundObj.noMusic
                    : baseDraft.soundConstraints.noMusic,
                noSubtitle:
                  typeof soundObj.noSubtitle === "boolean"
                    ? soundObj.noSubtitle
                    : baseDraft.soundConstraints.noSubtitle,
              }
            : baseDraft.soundConstraints;
          restored = {
            modelKey: typeof stashed.modelKey === "string" ? stashed.modelKey : baseDraft.modelKey,
            modeType: typeof stashed.modeType === "string" ? stashed.modeType : baseDraft.modeType,
            params: isPlainObject(stashed.params) ? { ...(stashed.params as Step5Draft["params"]) } : baseDraft.params,
            includeSegmentDuration:
              typeof stashed.includeSegmentDuration === "boolean"
                ? stashed.includeSegmentDuration
                : baseDraft.includeSegmentDuration,
            styleLimitMode:
              stashed.styleLimitMode === "inherit" || stashed.styleLimitMode === "override"
                ? stashed.styleLimitMode
                : baseDraft.styleLimitMode,
            styleLimit: typeof stashed.styleLimit === "string" ? stashed.styleLimit : baseDraft.styleLimit,
            soundConstraints: restoredSound,
            leadBinding: typeof stashed.leadBinding === "string" ? stashed.leadBinding : baseDraft.leadBinding,
            overviewTask: typeof stashed.overviewTask === "string" ? stashed.overviewTask : baseDraft.overviewTask,
            segmentLines: Array.isArray(stashed.segmentLines)
              ? stashed.segmentLines.map((line) => String(line))
              : baseDraft.segmentLines,
            assembledPrompt:
              typeof stashed.assembledPrompt === "string" ? stashed.assembledPrompt : baseDraft.assembledPrompt,
            manualFullPromptEdited:
              typeof stashed.manualFullPromptEdited === "boolean"
                ? stashed.manualFullPromptEdited
                : baseDraft.manualFullPromptEdited,
            referenceOrder: Array.isArray(stashed.referenceOrder)
              ? (stashed.referenceOrder.filter(isPlainObject) as unknown as PromptReferenceSlot[]).map((s) => ({ ...s }))
              : baseDraft.referenceOrder,
          };
        } else if (typeof stashed.assembledPrompt === "string") {
          const matchesStructured = isStep5AssembledMatchingStructured(shot, baseDraft, stashed.assembledPrompt);
          restored = {
            ...baseDraft,
            assembledPrompt: stashed.assembledPrompt,
            manualFullPromptEdited:
              stashed.assembledPrompt !== baseDraft.assembledPrompt
                ? !matchesStructured
                : baseDraft.manualFullPromptEdited,
          };
        }
        if (restored) {
          if (typeof stashed.baseSha256 === "string" && stashed.baseSha256 !== diskBaseSha) {
            commitDraft(baseDraft);
            markDirty(false);
            setStashedConflict({ key, draft: restored });
          } else {
            setStashedConflict(null);
            commitDraft(restored);
            markDirty(true);
            setBanner({ tone: "warn", text: "已恢复未保存内容" });
          }
        } else {
          clearHotExitStash(key);
          setStashedConflict(null);
          commitDraft(baseDraft);
          markDirty(false);
        }
      } else {
        setStashedConflict(null);
        commitDraft(baseDraft);
        markDirty(false);
      }
    },
    [commitDraft, markDirty, projectRoot],
  );

  const hydrateShot = useCallback(
    (data: Step5WorkspaceView, preferShotId?: string) => {
      selectionSeqRef.current += 1;
      previewSeqRef.current += 1;
      const pendingRef = consumePendingRefJump();
      const pendingShot = pendingRef && isShotRefId(pendingRef) ? pendingRef : undefined;
      const requestedShotId = preferShotId || initialShotRef.current || pendingShot;
      const targetShot =
        data.shots.find((s) => s.shotId === requestedShotId)
        ?? data.shots[0]
        ?? null;
      if (!targetShot) {
        activeShotSyncRef.current = "auto";
        setActiveShotId("");
        commitDraft(null);
        markDirty(false);
        return;
      }
      applyShotWithStash(targetShot);
      if (requestedShotId && targetShot.shotId === requestedShotId && typeof window !== "undefined") {
        window.requestAnimationFrame?.(() => {
          triggerRefPulseById(targetShot.shotId, workspaceRootRef.current);
        });
      }
    },
    [applyShotWithStash, commitDraft, markDirty],
  );

    const loadWorkspace = useCallback(
    async (preferShotId?: string, options?: { preserveDirtyDraft?: boolean; suppressDirtyConfigBanner?: boolean; syncKeyframeRefs?: boolean }) => {
      const seq = ++loadSeqRef.current;
      const selSeq = selectionSeqRef.current;
      const startedRoot = projectRoot;
      const keepDirty = Boolean(options?.preserveDirtyDraft && dirtyRef.current && draftRef.current);
      if (!keepDirty) {
        setLoading(true);
      }
      setLoadError(null);
      try {
        const data = await promptClient.getStep5();
        if (!mountedRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
        if (!data || !Array.isArray(data.shots)) {
          throw new Error("第 5 步工作台接口返回结构无效。");
        }
        setWorkspace(data);
        setLoadedRoot(startedRoot);
        if (options?.preserveDirtyDraft && dirtyRef.current && draftRef.current) {
          if (
            options.syncKeyframeRefs
            && preferShotId
            && activeShotIdRef.current === preferShotId
            && selSeq === selectionSeqRef.current
          ) {
            const refreshedShot = data.shots.find((s) => s.shotId === preferShotId);
            if (refreshedShot) {
              const nextDraft: Step5Draft = {
                ...draftRef.current,
                referenceOrder: refreshedShot.referenceOrder.map((s) => ({ ...s })),
                leadBinding: refreshedShot.leadBinding,
              };
              if (!nextDraft.manualFullPromptEdited) {
                nextDraft.assembledPrompt = computeLiveStep5PromptText(refreshedShot, nextDraft);
              }
              commitDraft(nextDraft);
            }
          }
          if (!options.suppressDirtyConfigBanner) {
            setBanner({ tone: "warn", text: "配置已更新，已保留未保存修改" });
          }
        } else if (selSeq === selectionSeqRef.current) {
          hydrateShot(data, preferShotId);
        }
      } catch (error: unknown) {
        if (!mountedRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
        setLoadedRoot(startedRoot);
        if (keepDirty) {
          setBanner({ tone: "error", text: error instanceof Error ? error.message : String(error) });
        } else {
          setLoadError(error instanceof Error ? error.message : String(error));
        }
      } finally {
        if (mountedRef.current && seq === loadSeqRef.current && rootRef.current === startedRoot) {
          setLoading(false);
        }
      }
    },
    [commitDraft, hydrateShot, projectRoot],
  );

  // U-082: projectRoot 切换重置与首次加载合并在同一 effect，避免 render 期改 ref/state，同时兼容原地 rerender。
  useEffect(() => {
    rootRef.current = projectRoot;
    if (prevRootRef.current !== projectRoot) {
      prevRootRef.current = projectRoot;
      loadSeqRef.current += 1;
      previewSeqRef.current += 1;
      selectionSeqRef.current += 1;
      saveBusyRef.current = false;
      conflictBusyRef.current = false;
      ackBusyRef.current = false;
      resetBusyRef.current = false;
      candBusyRef.current = false;
      kfToggleBusyRef.current = false;
      navSaveLockRef.current = false;
      quotaWarnedRef.current = false;
      syncedInitialShotRef.current = undefined;
      dirtyRef.current = false;
      draftRef.current = null;
      activeShotSyncRef.current = "auto";
      setWorkspace(null);
      setLoading(true);
      setLoadError(null);
      setActiveShotId(initialShotRef.current ?? "");
      setCollapsedScenes({});
      setCollapsedGroups({});
      setCollapsedSections({});
      setCopiedAction(null);
      setMergedText("");
      setLibraryQuery("");
      setDraft(null);
      setDirty(false);
      setSaving(false);
      setKfToggleBusy(false);
      setConfirmSkipOpen(false);
      setConflictBusy(false);
      setCandBusy(false);
      setResetBusy(false);
      setAckBusy(false);
      setLastSnapshotRelPath(null);
      setLibraryPickerOpen(false);
      setBanner(null);
      setStashedConflict(null);
      setConflictOpen(false);
      setCropTarget(null);
      setNavConfirmProceed(null);
      setNavSaveError(null);
      lastSaveErrorRef.current = null;
      setLeftDrawer(false);
      setRightDrawer(false);
    }
    void loadWorkspace(initialShotRef.current);
  }, [loadWorkspace, projectRoot]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onConfigUpdated = () => {
      void loadWorkspace(activeShotIdRef.current || initialShotRef.current, { preserveDirtyDraft: true });
    };
    window.addEventListener("avw:project-config-updated", onConfigUpdated);
    return () => window.removeEventListener("avw:project-config-updated", onConfigUpdated);
  }, [loadWorkspace]);

  const externalSync = useExternalWorkspaceSync({
    projectRoot,
    isDirty: () => dirtyRef.current,
    isBusy: () =>
      saving
      || loading
      || kfToggleBusy
      || conflictBusy
      || resetBusy
      || candBusy
      || ackBusy
      || saveBusyRef.current
      || kfToggleBusyRef.current
      || conflictBusyRef.current
      || resetBusyRef.current
      || candBusyRef.current
      || ackBusyRef.current,
    matchesEvent: (event) =>
      eventMatchesWorkspacePaths(event, {
        categories: ["config", "media"],
        relPathPrefixes: ["05_视频生成/", "04_关键帧生成/", "03_分镜与镜头/", "02_世界设定/"],
        exactRelPaths: [".cranefilm/shot-overrides.json"],
      }),
    onSilentRefresh: () => {
      void loadWorkspace(activeShotIdRef.current || initialShotRef.current, {
        preserveDirtyDraft: true,
        suppressDirtyConfigBanner: true,
      });
    },
    onDiscardAndReload: () => {
      clearHotExitStash(stashKey);
      markDirty(false);
      void loadWorkspace(activeShotIdRef.current || initialShotRef.current);
    },
  });

  const requestDiscardOrRun = useCallback((action: () => void) => {
    if (!dirtyRef.current) {
      action();
      return;
    }
    setNavConfirmProceed(() => action);
  }, []);

  useEffect(() => {
    if (!workspace || !Array.isArray(workspace.shots) || !initialShotId) return;
    if (syncedInitialShotRef.current === initialShotId) return;
    syncedInitialShotRef.current = initialShotId;
    if (initialShotId === activeShotId) return;
    const shot = workspace.shots.find((s) => s.shotId === initialShotId);
    if (!shot) return;
    requestDiscardOrRun(() => {
      selectionSeqRef.current += 1;
      previewSeqRef.current += 1;
      setConflictOpen(false);
      setCropTarget(null);
      setLibraryPickerOpen(false);
      setConfirmSkipOpen(false);
      setBanner(null);
      applyShotWithStash(shot);
      window.requestAnimationFrame?.(() => {
        triggerRefPulseById(shot.shotId, workspaceRootRef.current);
      });
    });
  }, [activeShotId, applyShotWithStash, initialShotId, requestDiscardOrRun, workspace]);

  const activeShot: Step5ShotWorkspaceView | null = useMemo(
    () =>
      Array.isArray(workspace?.shots)
        ? workspace.shots.find((s) => s.shotId === activeShotId) ?? workspace.shots[0] ?? null
        : null,
    [workspace, activeShotId],
  );
  activeShotSyncRef.current = activeShot?.syncState ?? "auto";

  useEffect(() => {
    if (!dirty) return;
    return registerNavigationGuard((proceed) => {
      if (!dirtyRef.current) {
        proceed();
        return;
      }
      setNavConfirmProceed(() => proceed);
    });
  }, [dirty]);

  useEffect(() => {
    if (!dirty || !draft) return;
    const baseSha256 = activeShot ? computeStep5BaseHash(activeShot) : undefined;
    const ok = saveHotExitStash(
      stashKey,
      {
        ...(baseSha256 ? { baseSha256 } : {}),
        modelKey: draft.modelKey,
        modeType: draft.modeType,
        params: draft.params,
        includeSegmentDuration: draft.includeSegmentDuration,
        styleLimitMode: draft.styleLimitMode,
        styleLimit: draft.styleLimit,
        soundConstraints: draft.soundConstraints,
        leadBinding: draft.leadBinding,
        overviewTask: draft.overviewTask,
        segmentLines: draft.segmentLines,
        assembledPrompt: draft.assembledPrompt,
        manualFullPromptEdited: draft.manualFullPromptEdited,
        referenceOrder: draft.referenceOrder,
      },
      { protectPrefix: `step5:${projectRoot}:` },
    );
    if (ok) {
      quotaWarnedRef.current = false;
    } else if (!quotaWarnedRef.current) {
      quotaWarnedRef.current = true;
      setBanner({ tone: "warn", text: "本地暂存空间已满，请尽快保存" });
    }
    return registerUnsavedSource(stashKey, `第 5 步视频生成（${activeShotId}）`);
  }, [dirty, draft, stashKey, activeShotId, activeShot, projectRoot]);

  const sceneTree = useMemo(() => {
    const scenes = new Map<string, { sceneName?: string; groups: Map<string, { groupName?: string; shots: Step5ShotWorkspaceView[] }> }>();
    const shots = Array.isArray(workspace?.shots) ? workspace.shots : [];
    for (const shot of shots) {
      const sceneEntry = scenes.get(shot.sceneId) ?? { sceneName: shot.sceneName, groups: new Map() };
      if (!sceneEntry.sceneName && shot.sceneName) sceneEntry.sceneName = shot.sceneName;
      const groupEntry = sceneEntry.groups.get(shot.groupId) ?? { groupName: shot.groupName, shots: [] };
      if (!groupEntry.groupName && shot.groupName) groupEntry.groupName = shot.groupName;
      groupEntry.shots.push(shot);
      sceneEntry.groups.set(shot.groupId, groupEntry);
      scenes.set(shot.sceneId, sceneEntry);
    }
    return [...scenes.entries()].map(([sceneId, sceneEntry]) => ({
      sceneId,
      label: sceneEntry.sceneName
        ? `${friendlySceneLabel(sceneId)} ${sceneEntry.sceneName}`
        : friendlySceneLabel(sceneId),
      shotCount: [...sceneEntry.groups.values()].reduce((acc, g) => acc + g.shots.length, 0),
      groups: [...sceneEntry.groups.entries()].map(([groupId, groupEntry]) => ({
        groupId,
        label: groupEntry.groupName || friendlyGroupLabel(groupId),
        shots: groupEntry.shots,
      })),
    }));
  }, [workspace]);

  const replaceShotInWorkspace = useCallback((updated: Step5ShotWorkspaceView) => {
    setWorkspace((prev) =>
      prev ? { ...prev, shots: prev.shots.map((s) => (s.shotId === updated.shotId ? updated : s)) } : prev,
    );
  }, []);

  const refreshPreview = useCallback(
    async (
      nextDraft: Step5Draft,
      shotId: string,
      options?: { preserveManualPrompt?: boolean; markDirtyOnContentChange?: boolean },
    ) => {
      const startedRoot = projectRoot;
      const seq = loadSeqRef.current;
      const selSeq = selectionSeqRef.current;
      const previewSeq = ++previewSeqRef.current;
      const preservePrompt = options?.preserveManualPrompt ?? nextDraft.manualFullPromptEdited;
      try {
        // 严禁回传旧 tailStyle，始终交给服务端按最新风格限制 + 声音三开关重算尾巴
        const previewed = await promptClient.previewStep5({
          shotId,
          modelKey: nextDraft.modelKey,
          modeType: nextDraft.modeType,
          params: nextDraft.params,
          includeSegmentDuration: nextDraft.includeSegmentDuration,
          styleLimitMode: nextDraft.styleLimitMode,
          styleLimit: nextDraft.styleLimit,
          soundConstraints: nextDraft.soundConstraints,
          referenceOrder: nextDraft.referenceOrder,
          leadBinding: nextDraft.leadBinding,
          overviewTask: nextDraft.overviewTask,
          segmentLines: nextDraft.segmentLines,
          ...(preservePrompt ? { assembledPrompt: nextDraft.assembledPrompt } : {}),
          manualEdit: preservePrompt,
        });
        if (
          !mountedRef.current
          || previewSeq !== previewSeqRef.current
          || selSeq !== selectionSeqRef.current
          || seq !== loadSeqRef.current
          || rootRef.current !== startedRoot
        ) {
          return;
        }
        const curr = draftRef.current;
        if (curr) {
          const nextAssembled =
            preservePrompt || curr.manualFullPromptEdited
              ? curr.assembledPrompt
              : previewed.assembledPrompt;
          if (options?.markDirtyOnContentChange && nextAssembled !== curr.assembledPrompt) {
            markDirty(true);
          }
          commitDraft({
            ...curr,
            modelKey: previewed.modelKey,
            modeType: previewed.modeType,
            params: previewed.params,
            includeSegmentDuration: previewed.includeSegmentDuration,
            styleLimitMode: previewed.styleLimitMode,
            styleLimit: previewed.styleLimit,
            soundConstraints: previewed.soundConstraints,
            leadBinding: previewed.leadBinding,
            overviewTask: previewed.overviewTask,
            assembledPrompt: nextAssembled,
          });
        }
        replaceShotInWorkspace(previewed);
      } catch (error: unknown) {
        if (
          !mountedRef.current
          || previewSeq !== previewSeqRef.current
          || selSeq !== selectionSeqRef.current
          || seq !== loadSeqRef.current
          || rootRef.current !== startedRoot
        ) {
          return;
        }
        setBanner({ tone: "error", text: error instanceof Error ? error.message : String(error) });
      }
    },
    [commitDraft, markDirty, projectRoot, replaceShotInWorkspace],
  );

  const handleSave = useCallback(async (): Promise<boolean> => {
    const baseDraft = draftRef.current;
    if (isReadOnly || saveBusyRef.current || !activeShot || !baseDraft) return false;
    saveBusyRef.current = true;
    lastSaveErrorRef.current = null;
    const startedRoot = projectRoot;
    const seq = loadSeqRef.current;
    const selSeq = selectionSeqRef.current;
    setSaving(true);
    try {
      const liveAssembled =
        !baseDraft.manualFullPromptEdited && (activeShot.syncState === "auto" || hasStep5StructuredChanges(activeShot, baseDraft))
          ? computeLiveStep5PromptText(activeShot, baseDraft)
          : baseDraft.assembledPrompt;
      const res = await promptClient.saveStep5({
        shotId: activeShot.shotId,
        modelKey: baseDraft.modelKey,
        modeType: baseDraft.modeType,
        params: baseDraft.params,
        includeSegmentDuration: baseDraft.includeSegmentDuration,
        styleLimitMode: baseDraft.styleLimitMode,
        styleLimit: baseDraft.styleLimit,
        soundConstraints: baseDraft.soundConstraints,
        referenceOrder: baseDraft.referenceOrder,
        leadBinding: baseDraft.leadBinding,
        overviewTask: baseDraft.overviewTask,
        segmentLines: baseDraft.segmentLines,
        assembledPrompt: liveAssembled,
        manualEdit: baseDraft.manualFullPromptEdited,
      });
      if (!mountedRef.current || selSeq !== selectionSeqRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return false;
      selectionSeqRef.current += 1;
      previewSeqRef.current += 1;
      setConflictOpen(false);
      setLibraryPickerOpen(false);
      setStashedConflict(null);
      activeShotSyncRef.current = res.shot.syncState;
      replaceShotInWorkspace(res.shot);
      commitDraft(draftFromShot(res.shot));
      setLastSnapshotRelPath(res.snapshotRelPath);
      clearHotExitStash(stashKey);
      markDirty(false);
      if (res.summaryWarnings && res.summaryWarnings.length > 0) {
        setBanner({ tone: "warn", text: `已保存，但汇总刷新有提醒：${res.summaryWarnings.join("；")}` });
      } else {
        setBanner({ tone: "ok", text: "已保存" });
      }
      return true;
    } catch (error: unknown) {
      if (!mountedRef.current || selSeq !== selectionSeqRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return false;
      const errMsg = error instanceof ApiError ? error.message : error instanceof Error ? error.message : String(error);
      lastSaveErrorRef.current = errMsg;
      setBanner({
        tone: "error",
        text: errMsg,
      });
      return false;
    } finally {
      if (rootRef.current === startedRoot) {
        saveBusyRef.current = false;
        if (mountedRef.current) setSaving(false);
      }
    }
  }, [activeShot, commitDraft, isReadOnly, markDirty, projectRoot, replaceShotInWorkspace, stashKey]);

  const handleSelectShot = (shot: Step5ShotWorkspaceView) => {
    if (shot.shotId === activeShot?.shotId) return;
    requestDiscardOrRun(() => {
      selectionSeqRef.current += 1;
      previewSeqRef.current += 1;
      setConflictOpen(false);
      setCropTarget(null);
      setLibraryPickerOpen(false);
      setConfirmSkipOpen(false);
      setBanner(null);
      applyShotWithStash(shot);
      onShotChange?.(shot.shotId);
    });
  };

  const handleAcknowledgeRecheck = async () => {
    if (isReadOnly || ackBusyRef.current || !activeShot) return;
    ackBusyRef.current = true;
    const startedRoot = projectRoot;
    const seq = loadSeqRef.current;
    const selSeq = selectionSeqRef.current;
    setAckBusy(true);
    try {
      await promptClient.acknowledgeRecheck({ shotId: activeShot.shotId, scope: "step5" });
      if (!mountedRef.current || selSeq !== selectionSeqRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
      setWorkspace((prev) =>
        prev
          ? {
              ...prev,
              shots: prev.shots.map((s) => (s.shotId === activeShot.shotId ? { ...s, recheckReasons: [] } : s)),
            }
          : prev,
      );
      setBanner({ tone: "ok", text: "已确认" });
    } catch (error: unknown) {
      if (!mountedRef.current || selSeq !== selectionSeqRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
      setBanner({ tone: "error", text: error instanceof Error ? error.message : String(error) });
    } finally {
      if (rootRef.current === startedRoot) {
        ackBusyRef.current = false;
        if (mountedRef.current) setAckBusy(false);
      }
    }
  };

  const handleResetShotOverride = async () => {
    if (isReadOnly || resetBusyRef.current || !activeShot) return;
    resetBusyRef.current = true;
    const startedRoot = projectRoot;
    const seq = loadSeqRef.current;
    const selSeq = selectionSeqRef.current;
    setResetBusy(true);
    try {
      const res = await promptClient.resetShotOverride({ shotId: activeShot.shotId, step: "step5" });
      if (!mountedRef.current || selSeq !== selectionSeqRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
      selectionSeqRef.current += 1;
      previewSeqRef.current += 1;
      setConflictOpen(false);
      setCropTarget(null);
      setLibraryPickerOpen(false);
      setStashedConflict(null);
      if (res.step5Shot) {
        activeShotSyncRef.current = res.step5Shot.syncState;
        replaceShotInWorkspace(res.step5Shot);
        commitDraft(draftFromShot(res.step5Shot));
        clearHotExitStash(stashKey);
        markDirty(false);
      }
      if (res.summaryWarnings && res.summaryWarnings.length > 0) {
        setBanner({ tone: "warn", text: `已恢复默认，但汇总刷新有提醒：${res.summaryWarnings.join("；")}` });
      } else {
        setBanner({ tone: "ok", text: "已恢复默认" });
      }
    } catch (error: unknown) {
      if (!mountedRef.current || selSeq !== selectionSeqRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
      setBanner({ tone: "error", text: error instanceof Error ? error.message : String(error) });
    } finally {
      if (rootRef.current === startedRoot) {
        resetBusyRef.current = false;
        if (mountedRef.current) setResetBusy(false);
      }
    }
  };

  const handleToggleShotKeyframes = async (action: "skip" | "enable") => {
    if (isReadOnly || kfToggleBusyRef.current || kfToggleBusy || !activeShot) return;
    const executeToggle = async () => {
      if (isReadOnly || kfToggleBusyRef.current) return;
      const startedRoot = rootRef.current;
      const startedSelSeq = selectionSeqRef.current;
      const startedLoadSeq = loadSeqRef.current;
      const shotId = activeShot.shotId;
      kfToggleBusyRef.current = true;
      setKfToggleBusy(true);
      setBanner(null);
      try {
        const res = await promptClient.toggleShotKeyframes({
          shotId,
          action,
        });
        if (
          !mountedRef.current
          || rootRef.current !== startedRoot
          || selectionSeqRef.current !== startedSelSeq
          || loadSeqRef.current !== startedLoadSeq
        ) {
          return;
        }
        const expectedSelSeq = dirtyRef.current && draftRef.current ? startedSelSeq : startedSelSeq + 1;
        const refreshPromise = loadWorkspace(shotId, {
          preserveDirtyDraft: true,
          suppressDirtyConfigBanner: true,
          syncKeyframeRefs: true,
        });
        const refreshLoadSeq = loadSeqRef.current;
        await refreshPromise;
        if (
          !mountedRef.current
          || rootRef.current !== startedRoot
          || selectionSeqRef.current !== expectedSelSeq
          || loadSeqRef.current !== refreshLoadSeq
        ) {
          return;
        }
        setConfirmSkipOpen(false);
        refreshShellStatus();
        const baseMsg = action === "skip" ? "已改为设定图直驱" : "已补回关键帧";
        if (res.summaryWarnings && res.summaryWarnings.length > 0) {
          setBanner({ tone: "warn", text: `${baseMsg}，但汇总刷新有提醒：${res.summaryWarnings.join("；")}` });
        } else {
          setBanner({ tone: "ok", text: baseMsg });
        }
      } catch (error: unknown) {
        if (
          !mountedRef.current
          || rootRef.current !== startedRoot
          || selectionSeqRef.current !== startedSelSeq
          || loadSeqRef.current !== startedLoadSeq
        ) {
          return;
        }
        setBanner({ tone: "error", text: error instanceof Error ? error.message : String(error) });
      } finally {
        if (rootRef.current === startedRoot) {
          kfToggleBusyRef.current = false;
          if (mountedRef.current) setKfToggleBusy(false);
        }
      }
    };
    await executeToggle();
  };

  const persistSyncedReferenceOrder = useCallback(async (promptSlots: PromptReferenceSlot[], shotId: string) => {
    const startedRoot = projectRoot;
    const seq = loadSeqRef.current;
    const selSeq = selectionSeqRef.current;
    try {
      await promptClient.syncReferenceOrder({
        shotId,
        sourceStep: "step5",
        referenceOrder: promptSlots,
      });
      if (!mountedRef.current || selSeq !== selectionSeqRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
    } catch (error: unknown) {
      if (isLegacyMissingEndpointError(error)) return;
      if (!mountedRef.current || selSeq !== selectionSeqRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
      setBanner({
        tone: "error",
        text: `参考顺序保存失败：${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }, [projectRoot]);

  const syncReferenceSlots = async (nextSlots: AttachedReferenceSlot[], refresh = true) => {
    const baseDraft = draftRef.current;
    if (isReadOnly || !activeShot || !baseDraft) return;
    const startedRoot = projectRoot;
    const seq = loadSeqRef.current;
    const selSeq = selectionSeqRef.current;
    const shotId = activeShot.shotId;
    const promptSlots = toPromptSlots(nextSlots);
    const nextDraft: Step5Draft = { ...baseDraft, referenceOrder: promptSlots };
    commitDraft(nextDraft);
    markDirty(true);
    const opPreviewSeq = previewSeqRef.current;
    await persistSyncedReferenceOrder(promptSlots, shotId);
    if (
      !mountedRef.current ||
      selSeq !== selectionSeqRef.current ||
      seq !== loadSeqRef.current ||
      rootRef.current !== startedRoot ||
      opPreviewSeq !== previewSeqRef.current
    ) {
      return;
    }
    if (refresh) {
      void refreshPreview(draftRef.current ?? nextDraft, shotId);
    }
  };

  const handleAttachLibraryItem = (item: ReferenceViewItem) => {
    if (isReadOnly || !draft) return;
    if (draft.referenceOrder.some((s) => (s.referenceId ?? s.id) === item.id)) {
      setLibraryPickerOpen(false);
      return;
    }
    const slot: AttachedReferenceSlot = {
      id: item.id,
      referenceId: item.id,
      path: item.relativePath,
      sha256: item.sha256,
      title: stripTechnicalEntityCodes(item.creatorView.title || item.fileName),
      intent: item.intent ?? "scene_mood",
      ...(item.characterSubtype ? { characterSubtype: item.characterSubtype } : {}),
      strength: item.strength ?? "balanced",
      ...(item.realisticFaceNotice ? { realisticFaceNotice: true } : {}),
    };
    const next = [...toAttachedSlots(draft.referenceOrder), slot];
    setLibraryPickerOpen(false);
    setLibraryQuery("");
    void syncReferenceSlots(next);
  };

  const handleCropCompleted = (
    updatedItem: ReferenceViewItem,
    crop?: { id: string; relativePath: string; sha256: string },
  ) => {
    if (isReadOnly || !draft || !cropTarget) return;
    const appliedCrop = crop ?? updatedItem.crops.at(-1);
    const nextSlots = draft.referenceOrder.map((s, idx) => {
      if (idx !== cropTarget.slotIndex) return s;
      return {
        ...s,
        referenceId: updatedItem.id,
        ...(appliedCrop ? { cropId: appliedCrop.id, path: appliedCrop.relativePath, sha256: appliedCrop.sha256 } : {}),
      };
    });
    setWorkspace((prev) => {
      if (!prev) return prev;
      const exists = prev.libraryItems.some((it) => it.id === updatedItem.id);
      return {
        ...prev,
        libraryItems: exists
          ? prev.libraryItems.map((it) => (it.id === updatedItem.id ? updatedItem : it))
          : [updatedItem, ...prev.libraryItems],
      };
    });
    setCropTarget(null);
    void syncReferenceSlots(toAttachedSlots(nextSlots));
    setBanner({ tone: "ok", text: "已裁切" });
  };

  const handleConflictAction = async (action: "merge" | "reset-to-upstream" | "acknowledge-upstream") => {
    if (isReadOnly || conflictBusyRef.current || !activeShot) return;
    conflictBusyRef.current = true;
    setConflictBusy(true);
    const startedRoot = projectRoot;
    const seq = loadSeqRef.current;
    const selSeq = selectionSeqRef.current;
    try {
      const res = await promptClient.resolveStep5Conflict({
        shotId: activeShot.shotId,
        action,
        ...(action === "merge" ? { mergedPrompt: mergedText } : {}),
      });
      if (!mountedRef.current || selSeq !== selectionSeqRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
      selectionSeqRef.current += 1;
      previewSeqRef.current += 1;
      setConflictOpen(false);
      setLibraryPickerOpen(false);
      setStashedConflict(null);
      activeShotSyncRef.current = res.shot.syncState;
      replaceShotInWorkspace(res.shot);
      commitDraft(draftFromShot(res.shot));
      setLastSnapshotRelPath(res.snapshotRelPath);
      clearHotExitStash(stashKey);
      markDirty(false);
      const baseMsg =
        action === "reset-to-upstream"
          ? "已按分镜更新"
          : action === "merge"
            ? "已保存合并"
            : "已保留当前版";
      if (res.summaryWarnings && res.summaryWarnings.length > 0) {
        setBanner({ tone: "warn", text: `${baseMsg}，但汇总刷新有提醒：${res.summaryWarnings.join("；")}` });
      } else {
        setBanner({ tone: "ok", text: baseMsg });
      }
    } catch (error: unknown) {
      if (!mountedRef.current || selSeq !== selectionSeqRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
      setBanner({ tone: "error", text: error instanceof Error ? error.message : String(error) });
    } finally {
      if (rootRef.current === startedRoot) {
        conflictBusyRef.current = false;
        if (mountedRef.current) setConflictBusy(false);
      }
    }
  };

  const handleCandidateSelect = async (cand: MediaAssetView) => {
    if (isReadOnly || candBusyRef.current || !activeShot) return;
    candBusyRef.current = true;
    setCandBusy(true);
    const startedRoot = projectRoot;
    const seq = loadSeqRef.current;
    const selSeq = selectionSeqRef.current;
    const shotId = activeShot.shotId;
    try {
      await promptClient.selectCandidate({
        shotId,
        identityKey: cand.identityKey,
        version: cand.version,
        candidate: cand.candidate,
      });
      if (!mountedRef.current || selSeq !== selectionSeqRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
      setWorkspace((prev) =>
        prev
          ? {
              ...prev,
              shots: prev.shots.map((shot) =>
                shot.shotId !== shotId
                  ? shot
                  : {
                      ...shot,
                      candidates: shot.candidates.map((item) => {
                        const isTarget =
                          item.identityKey === cand.identityKey
                          && item.version === cand.version
                          && item.candidate === cand.candidate;
                        return {
                          ...item,
                          selected: isTarget,
                          ...(isTarget
                            ? { humanState: "accepted", humanStateLabel: "已选用", reviewStatusLabel: "可用" }
                            : {}),
                        };
                      }),
                    },
              ),
            }
          : prev,
      );
      setBanner({ tone: "ok", text: `已选用 v${cand.version}c${cand.candidate}` });
    } catch (error: unknown) {
      if (!mountedRef.current || selSeq !== selectionSeqRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
      setBanner({ tone: "error", text: error instanceof Error ? error.message : String(error) });
    } finally {
      if (rootRef.current === startedRoot) {
        candBusyRef.current = false;
        if (mountedRef.current) setCandBusy(false);
      }
    }
  };

  const handleReviewCandidate = async (
    cand: MediaAssetView,
    decision: "accepted" | "needs-recheck" | "rejected",
  ) => {
    if (isReadOnly || candBusyRef.current || !activeShot) return;
    candBusyRef.current = true;
    setCandBusy(true);
    const startedRoot = projectRoot;
    const seq = loadSeqRef.current;
    const selSeq = selectionSeqRef.current;
    const shotId = activeShot.shotId;
    try {
      const res = await promptClient.reviewCandidate({
        shotId,
        identityKey: cand.identityKey,
        version: cand.version,
        candidate: cand.candidate,
        decision,
      });
      if (!mountedRef.current || selSeq !== selectionSeqRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
      const nextHumanState: MediaAssetView["humanState"] =
        res?.candidate?.humanState === "accepted"
        || res?.candidate?.humanState === "needs-recheck"
        || res?.candidate?.humanState === "waiting"
        || res?.candidate?.humanState === "not-ready"
          ? res.candidate.humanState
          : decision === "accepted"
            ? "accepted"
            : decision === "needs-recheck"
              ? "needs-recheck"
              : "not-ready";
      const nextHumanLabel =
        res?.candidate?.humanStateLabel
        ?? (decision === "accepted" ? "已通过" : decision === "needs-recheck" ? "待重看" : "已淘汰");
      const nextReviewStatusLabel =
        res?.candidate?.reviewStatusLabel
        ?? (decision === "accepted" ? "可用" : decision === "needs-recheck" ? "待重看" : "不采用");
      setWorkspace((prev) =>
        prev
          ? {
              ...prev,
              shots: prev.shots.map((shot) =>
                shot.shotId !== shotId
                  ? shot
                  : {
                      ...shot,
                      candidates: shot.candidates.map((item) =>
                        item.identityKey === cand.identityKey
                        && item.version === cand.version
                        && item.candidate === cand.candidate
                          ? {
                              ...item,
                              selected:
                                res?.candidate?.selected !== undefined
                                  ? res.candidate.selected
                                  : decision === "rejected"
                                    ? false
                                    : item.selected,
                              humanState: nextHumanState,
                              humanStateLabel: nextHumanLabel,
                              reviewStatusLabel: nextReviewStatusLabel,
                            }
                          : item,
                      ),
                    },
              ),
            }
          : prev,
      );
      setBanner({ tone: "ok", text: `已标记 v${cand.version}c${cand.candidate} 为「${nextHumanLabel}」` });
    } catch (error: unknown) {
      if (!mountedRef.current || selSeq !== selectionSeqRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
      setBanner({ tone: "error", text: error instanceof Error ? error.message : String(error) });
    } finally {
      if (rootRef.current === startedRoot) {
        candBusyRef.current = false;
        if (mountedRef.current) setCandBusy(false);
      }
    }
  };

  const handlePromoteCandidate = async (cand: MediaAssetView, action: "attach-as-ref" | "save-to-library") => {
    const baseDraft = draftRef.current;
    if (isReadOnly || candBusyRef.current || !activeShot || !baseDraft) return;
    candBusyRef.current = true;
    setCandBusy(true);
    const startedRoot = projectRoot;
    const seq = loadSeqRef.current;
    const selSeq = selectionSeqRef.current;
    try {
      const res = await promptClient.promoteCandidate({
        shotId: activeShot.shotId,
        identityKey: cand.identityKey,
        version: cand.version,
        candidate: cand.candidate,
        action,
      });
      if (!mountedRef.current || selSeq !== selectionSeqRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
      if (res.item) {
        setWorkspace((prev) => {
          if (!prev) return prev;
          const exists = prev.libraryItems.some((it) => it.id === res.item.id);
          return {
            ...prev,
            libraryItems: exists
              ? prev.libraryItems.map((it) => (it.id === res.item.id ? res.item : it))
              : [res.item, ...prev.libraryItems],
          };
        });
      }
      if (action === "attach-as-ref") {
        const latestDraft = draftRef.current ?? baseDraft;
        const alreadyAttached = latestDraft.referenceOrder.some(
          (slot) =>
            (slot.referenceId ?? slot.id) === (res.slot.referenceId ?? res.slot.id)
            || (Boolean(slot.path) && slot.path === res.slot.path),
        );
        if (!alreadyAttached) {
          void syncReferenceSlots(toAttachedSlots([...latestDraft.referenceOrder, res.slot]));
        }
        setBanner({ tone: "ok", text: alreadyAttached ? "该图已在参考列表中" : "已设为参考" });
      } else {
        setBanner({ tone: "ok", text: "已存至素材库" });
      }
    } catch (error: unknown) {
      if (!mountedRef.current || selSeq !== selectionSeqRef.current || seq !== loadSeqRef.current || rootRef.current !== startedRoot) return;
      setBanner({ tone: "error", text: error instanceof Error ? error.message : String(error) });
    } finally {
      if (rootRef.current === startedRoot) {
        candBusyRef.current = false;
        if (mountedRef.current) setCandBusy(false);
      }
    }
  };

  const activeDurationSec = useMemo(() => {
    if (!draft) return activeShot?.effectiveGenDurationSeconds ?? null;
    const raw = draft.params.duration ?? draft.params.duration_10 ?? draft.params.duration_auto;
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return Math.round(raw);
    return activeShot?.effectiveGenDurationSeconds ?? null;
  }, [activeShot?.effectiveGenDurationSeconds, draft]);

  const pickedCandidate = useMemo(() => {
    const list = activeShot?.candidates ?? [];
    return list.find((c) => c.selected) ?? list[0] ?? null;
  }, [activeShot]);

  const pickedVideoUrl = useMemo(() => {
    if (!pickedCandidate?.relativePath) return null;
    return mediaFileUrl(pickedCandidate.relativePath, projectRoot) || null;
  }, [pickedCandidate, projectRoot]);

  const toggleLeftRail = () => {
    if (narrow) {
      setRightDrawer(false);
      setLeftDrawer((v) => !v);
    } else {
      setLeftOpen((v) => !v);
    }
  };

  const toggleRightRail = () => {
    if (narrow) {
      setLeftDrawer(false);
      setRightDrawer((v) => !v);
    } else {
      setRightOpen((v) => !v);
    }
  };

  const isLeftVisible = narrow ? leftDrawer : leftOpen;
  const isRightVisible = narrow ? rightDrawer : rightOpen;
  const rootSwitching = loadedRoot !== null && loadedRoot !== projectRoot;

  if ((loading && !workspace) || rootSwitching) {
    return (
      <div className="pg-videos p-4 text-xs text-[var(--wb-ink-2)]" data-testid="videos-workspace-loading">
        加载中…
      </div>
    );
  }

  if ((loadError && !workspace) || !workspace || !activeShot || !draft) {
    const isErrorState = Boolean(loadError && !workspace);
    return (
      <div className="pg-videos" data-testid="videos-workspace">
        <header className="ws-toolbar">
          <div className="ws-toolbar-left">
            <button
              type="button"
              className="icon-btn icon-btn--sm"
              data-testid="videos-directory-toggle"
              aria-pressed={isLeftVisible}
              aria-label={isLeftVisible ? "收起目录" : "展开目录"}
              title={isLeftVisible ? "收起目录" : "展开目录"}
              onClick={toggleLeftRail}
            >
              {isLeftVisible ? <PanelLeftClose size={14} aria-hidden /> : <PanelLeftOpen size={14} aria-hidden />}
            </button>
            <h2 className="toolbar-section-title">第 5 步 视频生成</h2>
            <span className="m4-toolbar-meta">0 / 0 镜</span>
          </div>
          <div className="ws-toolbar-right">
            <button
              type="button"
              className="icon-btn icon-btn--sm"
              data-testid="videos-right-toggle"
              aria-pressed={isRightVisible}
              aria-label={isRightVisible ? "收起参数" : "展开参数"}
              title={isRightVisible ? "收起参数" : "展开参数"}
              onClick={toggleRightRail}
            >
              {isRightVisible ? <PanelRightClose size={14} aria-hidden /> : <PanelRightOpen size={14} aria-hidden />}
            </button>
            <Button
              size="sm"
              variant="default"
              className="btn-primary"
              data-testid="step5-next-step"
              onClick={() => navigate("production")}
            >
              <span>下一步</span>
              <ArrowRight className="h-3.5 w-3.5" aria-hidden />
            </Button>
          </div>
        </header>

        <div className="ws-body">
          {narrow && (leftDrawer || rightDrawer) ? (
            <button
              type="button"
              className="m3-drawer-backdrop is-open"
              aria-label="关闭抽屉"
              onClick={() => {
                setLeftDrawer(false);
                setRightDrawer(false);
              }}
            />
          ) : null}

          <aside
            className={cn(
              "ws-left-rail",
              !leftOpen && "is-collapsed-desktop",
              narrow && leftDrawer && "is-drawer-open",
            )}
            data-testid="step5-left-rail"
            aria-label="镜头目录"
          >
            <div className="panel-head">
              <h3 className="panel-head__title">目录</h3>
              <span className="m4-toolbar-meta">0 镜</span>
            </div>
            <div className="panel-body">
              <p className="p-2 text-xs text-[var(--wb-ink-3)]">暂无镜头</p>
            </div>
          </aside>

          <main className="ws-center" data-testid="step5-center-pane">
            <div className="ws-center-scroll">
              <div className="m4-center-stack">
                {isErrorState ? (
                  <div className="m4-empty-card" data-testid="videos-workspace-error">
                    <p className="text-xs text-[var(--wb-danger)]">{loadError}</p>
                    <div className="mt-3 flex justify-center gap-2">
                      <Button size="sm" onClick={() => void loadWorkspace()}>
                        重试
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="m4-empty-card" data-testid="videos-workspace-empty">
                    <p className="text-xs text-[var(--wb-ink-2)]">
                      暂无分镜镜头
                    </p>
                    <div className="mt-3 flex justify-center gap-2">
                      <Button size="sm" variant="outline" onClick={() => navigate("storyboard")}>
                        去分镜
                      </Button>
                      <Button size="sm" variant="outline" onClick={() => void loadWorkspace()}>
                        <RefreshCw size={13} className="size-3.5" aria-hidden />
                        刷新
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </main>

          <aside
            className={cn(
              "ws-right-rail",
              !rightOpen && "is-collapsed-desktop",
              narrow && rightDrawer && "is-drawer-open",
            )}
            data-testid="step5-right-pane"
            aria-label="视频模型与参考排序"
          >
            <div className="panel-head">
              <h3 className="panel-head__title">参数</h3>
              {narrow ? (
                <button
                  type="button"
                  className="icon-btn icon-btn--sm"
                  aria-label="收起参数"
                  title="收起参数"
                  data-testid="step5-right-drawer-close"
                  onClick={() => setRightDrawer(false)}
                >
                  <X size={14} aria-hidden />
                </button>
              ) : null}
            </div>
            <div className="panel-body">
              <p className="text-xs text-[var(--wb-ink-3)]">未选中镜头</p>
            </div>
          </aside>
        </div>
      </div>
    );
  }

  const recheckList = activeShot.recheckReasons ?? [];
  const syncBadge = syncBadgeText(activeShot.syncState);
  const isFrames2Video = draft.modeType === "frames2video";
  const liveAssembledPrompt =
    !draft.manualFullPromptEdited && (activeShot.syncState === "auto" || hasStep5StructuredChanges(activeShot, draft))
      ? computeLiveStep5PromptText(activeShot, draft)
      : draft.assembledPrompt;
  const localConflicts = detectLocalSoundConflicts(liveAssembledPrompt, draft.soundConstraints);
  const allConflicts = [...new Set([...(activeShot.soundConflicts ?? []), ...localConflicts])];
  const filteredLibraryItems = workspace.libraryItems.filter((item) => {
    if (item.missingOnDisk) return false;
    if (item.mediaKind && item.mediaKind !== "image") return false;
    const q = libraryQuery.trim().toLowerCase();
    if (!q) return true;
    const label = stripTechnicalEntityCodes(item.creatorView?.title || item.fileName).toLowerCase();
    return label.includes(q);
  });

  const toggleSection = (key: string) => {
    setCollapsedSections((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const targetSec = activeShot.targetDurationSeconds;
  const deltaSec =
    targetSec !== null && activeDurationSec !== null ? activeDurationSec - targetSec : activeShot.durationDeltaSeconds ?? null;
  const propDurations = activeShot.proportionalDurations ?? [];
  const readyShotCount = workspace.shots.filter((shot) =>
    shot.candidates.some((c) => c.selected && c.humanState === "accepted"),
  ).length;
  const activeShotIndex = workspace.shots.findIndex((s) => s.shotId === activeShot.shotId);
  const activeShotNo = activeShot.shotNumberLabel ?? String(Math.max(1, activeShotIndex + 1)).padStart(2, "0");

  return (
    <div ref={workspaceRootRef} className="pg-videos" data-testid="videos-workspace">
      {/* 顶栏（对齐 V5 原型：目录切换 + 标题 + 进度胶囊 | 参数切换 + 动作 + 下一步） */}
      <header className="ws-toolbar">
        <div className="ws-toolbar-left">
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            data-testid="videos-directory-toggle"
            aria-pressed={isLeftVisible}
            aria-label={isLeftVisible ? "收起目录" : "展开目录"}
            title={isLeftVisible ? "收起目录" : "展开目录"}
            onClick={toggleLeftRail}
          >
            {isLeftVisible ? <PanelLeftClose size={14} aria-hidden /> : <PanelLeftOpen size={14} aria-hidden />}
          </button>
          <h2 className="toolbar-section-title">第 5 步 视频生成</h2>
          <span className="m4-toolbar-meta">{`${readyShotCount} / ${workspace.shots.length} 镜`}</span>
          <span className={syncBadge.tone} data-testid="step5-sync-badge">
            {syncBadge.text}
          </span>
          {(workspace.workflowProfile || workspace.keyframeMode || workspace.videoModelDisplayName || workspace.maxShotSeconds) ? (
            <span className="m4-toolbar-meta" data-testid="step5-workflow-badge">
              {workspace.videoModelDisplayName || (workspace.workflowProfile === "agile" ? "敏捷" : "标准")}
              {workspace.maxShotSeconds ? `（上限 ${workspace.maxShotSeconds}s）` : ""}
              {workspace.keyframeMode === "skip"
                ? " · 跳过"
                : workspace.keyframeMode === "on_demand"
                  ? " · 按需"
                  : workspace.keyframeMode === "all"
                    ? " · 全关键帧"
                    : ""}
            </span>
          ) : null}
          {dirty ? (
            <span className="m4-mini-tag m4-mini-tag--warn" data-testid="step5-dirty-dot">
              未保存
            </span>
          ) : null}
        </div>

        <div className="ws-toolbar-right">
          {activeShot.syncState === "manual-upstream-changed" ? (
            <Button
              size="sm"
              variant="outline"
              disabled={isReadOnly}
              data-testid="step5-open-conflict-btn"
              onClick={() => {
                setMergedText(activeShot.manualText || draft.assembledPrompt);
                setConflictOpen(true);
              }}
            >
              <GitCompare className="h-3.5 w-3.5" aria-hidden />
              <span>对比合并</span>
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="outline"
            disabled={isReadOnly}
            data-testid="step5-reassemble-preview"
            onClick={() => {
              const cleared: Step5Draft = { ...(draftRef.current ?? draft), manualFullPromptEdited: false };
              commitDraft(cleared);
              void refreshPreview(cleared, activeShot.shotId, {
                preserveManualPrompt: false,
                markDirtyOnContentChange: true,
              });
            }}
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden />
            <span>刷新预览</span>
          </Button>
          <Button
            size="sm"
            variant="default"
            data-testid="step5-save-btn"
            disabled={isReadOnly || saving}
            onClick={() => void handleSave()}
          >
            <Save className="h-3.5 w-3.5" aria-hidden />
            <span>{saving ? "保存中…" : "保存"}</span>
          </Button>
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            data-testid="videos-right-toggle"
            aria-pressed={isRightVisible}
            aria-label={isRightVisible ? "收起参数" : "展开参数"}
            title={isRightVisible ? "收起参数" : "展开参数"}
            onClick={toggleRightRail}
          >
            {isRightVisible ? <PanelRightClose size={14} aria-hidden /> : <PanelRightOpen size={14} aria-hidden />}
          </button>
          <Button
            size="sm"
            variant="default"
            className="btn-primary"
            data-testid="step5-next-step"
            onClick={() => navigate("production")}
          >
            <span>下一步</span>
            <ArrowRight className="h-3.5 w-3.5" aria-hidden />
          </Button>
        </div>
      </header>

      <ExternalFilesChangedBanner
        notice={externalSync.notice}
        onKeepLocal={externalSync.dismissNotice}
        onRefresh={externalSync.applyRefresh}
        onDiscardAndReload={externalSync.discardAndReload}
      />

      {isReadOnly ? (
        <div className="m4-notice-bar m4-notice-bar--warn" data-testid="step5-readonly-banner">
          <span className="flex items-center gap-1.5">
            <Lock className="h-3.5 w-3.5 shrink-0" aria-hidden />
            <span>只读模式：仅可查看与复制</span>
          </span>
        </div>
      ) : null}

      {/* 待重看消标提示与时长/反馈条 */}
      {recheckList.length > 0 ? (
        <div className="m4-notice-bar m4-notice-bar--warn" data-testid="step5-recheck-banner">
          <span className="flex items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden />
            <span>{stripTechnicalEntityCodes(recheckList.map((r) => r.label).join("；"))}</span>
          </span>
          <Button
            size="sm"
            variant="outline"
            data-testid="step5-ack-recheck-btn"
            aria-label="确认仍用"
            disabled={isReadOnly || ackBusy}
            onClick={() => void handleAcknowledgeRecheck()}
          >
            <Check className="h-3.5 w-3.5" aria-hidden />
            <span>确认</span>
          </Button>
        </div>
      ) : null}

      {activeShot.durationAllocationError || activeShot.durationWarning ? (
        <div className="m4-notice-bar m4-notice-bar--warn" data-testid="step5-duration-warning">
          {[activeShot.durationAllocationError, activeShot.durationWarning].filter(Boolean).join("；")}
        </div>
      ) : null}

      {stashedConflict ? (
        <div className="m4-notice-bar m4-notice-bar--warn" data-testid="step5-stash-conflict-banner">
          <span>磁盘文件已更新，检测到旧未保存草稿</span>
          <div className="flex items-center gap-1.5">
            <Button
              size="sm"
              variant="outline"
              data-testid="step5-stash-keep-disk"
              onClick={() => {
                clearHotExitStash(stashedConflict.key);
                setStashedConflict(null);
              }}
            >
              保留新版
            </Button>
            <Button
              size="sm"
              variant="default"
              data-testid="step5-stash-restore-draft"
              onClick={() => {
                commitDraft(stashedConflict.draft);
                markDirty(true);
                setStashedConflict(null);
                setBanner({ tone: "warn", text: "已恢复未保存内容" });
              }}
            >
              恢复草稿
            </Button>
            <Button
              size="sm"
              variant="outline"
              data-testid="step5-stash-discard-draft"
              onClick={() => {
                clearHotExitStash(stashedConflict.key);
                setStashedConflict(null);
              }}
            >
              丢弃草稿
            </Button>
          </div>
        </div>
      ) : null}

      {banner ? (
        <div
          className={`m4-notice-bar ${banner.tone === "error" || banner.tone === "warn" ? "m4-notice-bar--warn" : "m4-notice-bar--accent"}`}
          data-testid="step5-banner"
        >
          <span>{stripTechnicalEntityCodes(banner.text)}</span>
          <Button size="sm" variant="outline" onClick={() => setBanner(null)}>
            <X className="h-3.5 w-3.5" aria-hidden />
            <span>关闭</span>
          </Button>
        </div>
      ) : null}

      {/* 三栏暗房工作台主体 */}
      <div className="ws-body">
        {narrow && (leftDrawer || rightDrawer) ? (
          <button
            type="button"
            className="m3-drawer-backdrop is-open"
            aria-label="关闭抽屉"
            onClick={() => {
              setLeftDrawer(false);
              setRightDrawer(false);
            }}
          />
        ) : null}

        {/* 左栏：场 → 镜头组 → 镜头 可折展目录树 */}
        <aside
          className={cn(
            "ws-left-rail",
            !leftOpen && "is-collapsed-desktop",
            narrow && leftDrawer && "is-drawer-open",
          )}
          data-testid="step5-left-rail"
          aria-label="镜头目录"
        >
            <div className="panel-head">
              <h3 className="panel-head__title">目录</h3>
              <span className="m4-toolbar-meta">{`${workspace.shots.length} 镜`}</span>
            </div>
            <div className="panel-body">
              {sceneTree.map((scene) => {
                const sceneCollapsed = collapsedScenes[scene.sceneId] === true;
                return (
                  <div key={scene.sceneId} className="wb-tree-scene" data-scene-id={scene.sceneId}>
                    <div className="wb-tree-scene-row">
                      <button
                        type="button"
                        data-nav-item="scene"
                        className="wb-tree-scene-head"
                        aria-expanded={!sceneCollapsed}
                        onClick={() => setCollapsedScenes((prev) => ({ ...prev, [scene.sceneId]: !sceneCollapsed }))}
                      >
                        <span className="wb-tree-scene-label">
                          <ChevronDown size={13} aria-hidden className={sceneCollapsed ? "-rotate-90 transition-transform" : "transition-transform"} />
                          <UserText as="span" className="wb-tree-scene-title">{scene.label}</UserText>
                        </span>
                        <span className="wb-tree-scene-count">{scene.shotCount}</span>
                      </button>
                    </div>
                    {!sceneCollapsed ? (
                      <div className="flex flex-col gap-0.5">
                        {scene.groups.map((group) => {
                          const groupKey = `${scene.sceneId}/${group.groupId}`;
                          const groupCollapsed = collapsedGroups[groupKey] === true;
                          return (
                            <div key={groupKey} className="wb-tree-group">
                              <button
                                type="button"
                                data-nav-item="group"
                                className="wb-tree-group-head"
                                aria-expanded={!groupCollapsed}
                                onClick={() => setCollapsedGroups((prev) => ({ ...prev, [groupKey]: !groupCollapsed }))}
                              >
                                <span className="wb-tree-group-label">
                                  <Folder size={12} aria-hidden />
                                  <UserText as="span" className="wb-tree-group-title">{group.label}</UserText>
                                </span>
                                <span className="wb-tree-group-count">{group.shots.length}</span>
                              </button>
                              {!groupCollapsed ? (
                                <div className="wb-tree-group-children">
                                  {group.shots.map((shot, sIdx) => {
                                    const active = shot.shotId === activeShot.shotId;
                                    const hasRecheck = (shot.recheckReasons?.length ?? 0) > 0;
                                    const hasConflict = shot.syncState === "manual-upstream-changed";
                                    const accepted = shot.candidates.some((c) => c.selected && c.humanState === "accepted");
                                    const hasSelected = shot.candidates.some((c) => c.selected);
                                    const authoritativeMaxSeconds =
                                      typeof workspace.maxShotSeconds === "number" &&
                                      Number.isFinite(workspace.maxShotSeconds) &&
                                      workspace.maxShotSeconds > 0
                                        ? workspace.maxShotSeconds
                                        : null;
                                    const overLimit =
                                      Boolean(shot.durationWarning) ||
                                      (authoritativeMaxSeconds !== null &&
                                        shot.targetDurationSeconds !== null &&
                                        shot.targetDurationSeconds > authoritativeMaxSeconds);
                                    const metaLabel = overLimit
                                      ? "超限"
                                      : hasRecheck
                                        ? "待重看"
                                        : hasConflict
                                          ? "有冲突"
                                          : accepted
                                            ? "已就绪"
                                            : hasSelected
                                              ? "已选"
                                              : !shot.keyframeGate.passed
                                                ? "帧未审"
                                                : shot.candidates.length > 0
                                                  ? "待选片"
                                                  : "待生成";
                                    const metaTone = overLimit
                                      ? "wb-tree-meta--danger"
                                      : hasRecheck || hasConflict
                                        ? "wb-tree-meta--warn"
                                        : accepted
                                          ? "wb-tree-meta--ok"
                                          : hasSelected || shot.candidates.length > 0
                                            ? "wb-tree-meta--accent"
                                            : "";
                                    const shotNo = shot.shotNumberLabel ?? String(sIdx + 1).padStart(2, "0");
                                    const shotDur = shot.targetDurationSeconds ?? shot.effectiveGenDurationSeconds;
                                    return (
                                      <div key={shot.shotId} className="wb-tree-shot-item" data-shot-id={shot.shotId}>
                                        <button
                                          type="button"
                                          data-nav-item="shot"
                                          data-testid={`step5-shot-${shot.shotId}`}
                                          aria-current={active ? "true" : undefined}
                                          className={`tree-row ${active ? "is-selected" : ""}`}
                                          onClick={() => handleSelectShot(shot)}
                                        >
                                          <span className="wb-tree-no">{shotNo}</span>
                                          <UserText as="span" className="wb-tree-title">{stripTechnicalEntityCodes(shot.displayName)}</UserText>
                                          <span className="wb-tree-meta-group">
                                            {shotDur !== null ? (
                                              <span className="wb-tree-meta font-mono">{`${shotDur}s`}</span>
                                            ) : null}
                                            {shot.isOverridden ? <span className="wb-tree-meta wb-tree-meta--accent">单镜</span> : null}
                                            <span className={`wb-tree-meta ${metaTone}`}>{metaLabel}</span>
                                          </span>
                                        </button>
                                      </div>
                                    );
                                  })}
                                </div>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </aside>

        {/* 中栏：1:1 单列顺排工作台（头部 + 前段 / 动作链 / 收尾 / 生成） */}
        <main className="ws-center" data-testid="step5-center-pane">
          <div className="ws-center-scroll">
            <div className="m4-center-stack">
              {/* 顶部镜头头 + 时长对比胶囊 + 状态胶囊 */}
              <div className="m4-head-row">
                <div className="m4-head-main">
                  <h1 className="m4-head-title">
                    <span>{`镜头-${activeShotNo}`}</span>{" "}
                    <UserText>{stripTechnicalEntityCodes(activeShot.displayName)}</UserText>
                  </h1>
                </div>
                <div className="m4-head-actions">
                  {targetSec !== null || activeDurationSec !== null ? (
                    <span className="m4-vid-diff-pill" data-testid="step5-duration-diff-pill">
                      {`计划 ${targetSec ?? "--"}s · 生成 ${activeDurationSec ?? "--"}s${
                        deltaSec !== null ? ` · 差 ${deltaSec >= 0 ? `+${deltaSec}` : deltaSec}s` : ""
                      }`}
                    </span>
                  ) : null}
                  {propDurations.length > 1 ? (
                    <span className="m4-toolbar-meta" data-testid="step5-proportional-durations">
                      {`等比分配 ${propDurations.join(" / ")}s`}
                    </span>
                  ) : null}
                </div>
              </div>

              {/* 模式说明条（仅首尾帧模式显示） */}
              {isFrames2Video ? (
                <div className="m4-notice-bar m4-notice-bar--accent" data-testid="step5-frames2video-notice">
                  {activeShot.frames2VideoNotice ?? "首尾帧模式：#1 首帧、#2 尾帧，请保持画幅一致"}
                </div>
              ) : null}

              {/* 区块 1：前段（绑定 + 介绍 + 回第 3 步分镜按钮） */}
              <section className={`cc-sec ${collapsedSections.lead ? "is-collapsed" : ""}`} aria-label="前段">
                <div className="cc-sec__head">
                  <button
                    type="button"
                    className="cc-sec__toggle"
                    aria-expanded={!collapsedSections.lead}
                    onClick={() => toggleSection("lead")}
                  >
                    <ChevronDown size={14} className="cc-sec__chevron" aria-hidden />
                    <span className="cc-sec__title">前段</span>
                  </button>
                  <div className="cc-sec__actions">
                    <button
                      type="button"
                      className="icon-btn icon-btn--sm"
                      aria-label="回第 3 步分镜"
                      title="跳转到第 3 步分镜"
                      onClick={() => navigate("storyboard", { shot: activeShot.shotId })}
                    >
                      <ArrowLeft size={13} aria-hidden />
                    </button>
                  </div>
                </div>
                <div className="cc-sec__body">
                  <div className="m4-field-row">
                    <label htmlFor="step5-lead-input" className="m4-field-label">绑定</label>
                    <textarea
                      id="step5-lead-input"
                      data-testid="step5-lead-input"
                      rows={3}
                      readOnly={isReadOnly}
                      value={draft.leadBinding}
                      onChange={(e) => {
                        if (isReadOnly) return;
                        previewSeqRef.current += 1;
                        const base = draftRef.current ?? draft;
                        const next: Step5Draft = { ...base, leadBinding: e.target.value };
                        if (!next.manualFullPromptEdited) {
                          next.assembledPrompt = computeLiveStep5PromptText(activeShot, next);
                        }
                        commitDraft(next);
                        markDirty(true);
                      }}
                      className="m4-composer-textarea"
                      style={{ minBlockSize: "72px" }}
                    />
                  </div>
                  <div className="m4-field-row">
                    <label htmlFor="step5-overview-input" className="m4-field-label">介绍</label>
                    <textarea
                      id="step5-overview-input"
                      data-testid="step5-overview-input"
                      rows={1}
                      readOnly={isReadOnly}
                      placeholder="镜头摘要（可选）"
                      value={draft.overviewTask}
                      onChange={(e) => {
                        if (isReadOnly) return;
                        previewSeqRef.current += 1;
                        const base = draftRef.current ?? draft;
                        const next: Step5Draft = { ...base, overviewTask: e.target.value };
                        if (!next.manualFullPromptEdited) {
                          next.assembledPrompt = computeLiveStep5PromptText(activeShot, next);
                        }
                        commitDraft(next);
                        markDirty(true);
                      }}
                      className="m4-composer-textarea"
                      style={{ minBlockSize: "34px" }}
                    />
                  </div>
                </div>
              </section>

              {/* 区块 2：动作链（正文附带各段时长开关 + 分镜动作暗房列表 + 元信息） */}
              <section className={`cc-sec ${collapsedSections.chain ? "is-collapsed" : ""}`} aria-label="动作链">
                <div className="cc-sec__head">
                  <button
                    type="button"
                    className="cc-sec__toggle"
                    aria-expanded={!collapsedSections.chain}
                    onClick={() => toggleSection("chain")}
                  >
                    <ChevronDown size={14} className="cc-sec__chevron" aria-hidden />
                    <span className="cc-sec__title">动作链</span>
                    <span className="cc-sec__count">{`${activeShot.segments.length} 段 / ${targetSec ?? activeDurationSec ?? "--"}s`}</span>
                  </button>
                  <div className="cc-sec__actions">
                    <label className="inline-flex cursor-pointer items-center gap-1.5 rounded border border-[var(--wb-hairline)] bg-[var(--wb-input-bg)] px-2 py-0.5 text-[11px] text-[var(--wb-ink-2)]">
                      <input
                        type="checkbox"
                        disabled={isReadOnly}
                        data-testid="step5-include-duration-toggle"
                        checked={draft.includeSegmentDuration}
                        onChange={(e) => {
                          if (isReadOnly) return;
                          const next: Step5Draft = { ...(draftRef.current ?? draft), includeSegmentDuration: e.target.checked };
                          if (!next.manualFullPromptEdited) {
                            next.assembledPrompt = computeLiveStep5PromptText(activeShot, next);
                          }
                          commitDraft(next);
                          markDirty(true);
                          void refreshPreview(next, activeShot.shotId, {
                            preserveManualPrompt: next.manualFullPromptEdited,
                          });
                        }}
                      />
                      <span>附带分段时长</span>
                    </label>
                  </div>
                </div>
                <div className="cc-sec__body">
                  <div className="m4-vid-seg-list">
                    {activeShot.segments.map((seg, idx) => {
                      const titleParts = [
                        String(seg.number).padStart(2, "0"),
                        seg.shotSize,
                        seg.movementType,
                      ].filter(Boolean);
                      const metaParts = [seg.camera, seg.movement, seg.sound].filter(Boolean);
                      return (
                        <div key={seg.storyboardId} className="m4-vid-seg-row">
                          <div className="m4-vid-seg-head">
                            <span className="m4-vid-seg-title">
                              <span className="m4-vid-seg-no">{titleParts[0]}</span>
                              {titleParts.slice(1).length > 0 ? <span>{`/ ${titleParts.slice(1).join(" / ")}`}</span> : null}
                            </span>
                            <span className="m4-vid-seg-dur">
                              {propDurations[idx] !== undefined && propDurations[idx] !== seg.durationSeconds
                                ? `原 ${seg.durationSeconds ?? "--"}s → ${propDurations[idx]}s`
                                : `${seg.durationSeconds ?? propDurations[idx] ?? "--"}s`}
                            </span>
                          </div>
                          <textarea
                            aria-label={`第 ${seg.number} 段动作链`}
                            rows={2}
                            readOnly={isReadOnly}
                            value={draft.segmentLines[idx] ?? seg.rawText}
                            onChange={(e) => {
                              if (isReadOnly) return;
                              previewSeqRef.current += 1;
                              const baseDraft = draftRef.current ?? draft;
                              const nextLines = [...baseDraft.segmentLines];
                              nextLines[idx] = e.target.value;
                              const next: Step5Draft = { ...baseDraft, segmentLines: nextLines };
                              if (!next.manualFullPromptEdited) {
                                next.assembledPrompt = computeLiveStep5PromptText(activeShot, next);
                              }
                              commitDraft(next);
                              markDirty(true);
                            }}
                            className="m4-composer-textarea"
                            style={{ minBlockSize: "48px" }}
                          />
                          {metaParts.length > 0 ? (
                            <div className="m4-vid-seg-meta">{metaParts.join(" / ")}</div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                </div>
              </section>

              {/* 区块 3：收尾（无配乐/无字幕徽章 + 风格控制 + 声音三开关 + 折叠完整提示词预览） */}
              <section className={`cc-sec ${collapsedSections.tail ? "is-collapsed" : ""}`} aria-label="收尾">
                <div className="cc-sec__head">
                  <button
                    type="button"
                    className="cc-sec__toggle"
                    aria-expanded={!collapsedSections.tail}
                    onClick={() => toggleSection("tail")}
                  >
                    <ChevronDown size={14} className="cc-sec__chevron" aria-hidden />
                    <span className="cc-sec__title">收尾</span>
                  </button>
                  <div className="cc-sec__actions">
                    <Button
                      size="sm"
                      variant="outline"
                      data-testid="step5-tail-copy-prompt"
                      onClick={() => {
                        void copyTextToClipboard(liveAssembledPrompt).then((copied) => {
                          if (copied) {
                            setCopiedAction("prompt");
                            setBanner({ tone: "ok", text: "已复制" });
                          } else {
                            setBanner({ tone: "warn", text: "无法写入剪贴板，请手动复制" });
                          }
                        });
                      }}
                    >
                      <Copy className="h-3.5 w-3.5" aria-hidden />
                      <span>复制</span>
                    </Button>
                  </div>
                </div>
                <div className="cc-sec__body">
                  <div className="m4-field-row">
                    <label htmlFor="step5-style-limit-input" className="m4-field-label">后段风格</label>
                    <div className="flex flex-col gap-1.5">
                      <input
                        id="step5-style-limit-input"
                        type="text"
                        readOnly={isReadOnly}
                        data-testid="step5-style-limit-input"
                        value={draft.styleLimit}
                        onChange={(e) => {
                          if (isReadOnly) return;
                          const baseDraft = draftRef.current ?? draft;
                          const next: Step5Draft = {
                            ...baseDraft,
                            styleLimitMode: "override",
                            styleLimit: e.target.value,
                          };
                          if (!next.manualFullPromptEdited) {
                            next.assembledPrompt = computeLiveStep5PromptText(activeShot, next);
                          }
                          commitDraft(next);
                          markDirty(true);
                          void refreshPreview(next, activeShot.shotId, {
                            preserveManualPrompt: next.manualFullPromptEdited,
                          });
                        }}
                        className="m4-composer-input"
                      />
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-3 text-xs text-[var(--wb-ink-2)]">
                          <label className="inline-flex cursor-pointer items-center gap-1.5">
                            <input
                              type="checkbox"
                              disabled={isReadOnly}
                              data-testid="step5-sound-keepAmbient"
                              checked={draft.soundConstraints.keepAmbient}
                              onChange={(e) => {
                                if (isReadOnly) return;
                                const baseDraft = draftRef.current ?? draft;
                                const next: Step5Draft = {
                                  ...baseDraft,
                                  soundConstraints: { ...baseDraft.soundConstraints, keepAmbient: e.target.checked },
                                };
                                if (!next.manualFullPromptEdited) {
                                  next.assembledPrompt = computeLiveStep5PromptText(activeShot, next);
                                }
                                commitDraft(next);
                                markDirty(true);
                                void refreshPreview(next, activeShot.shotId, {
                                  preserveManualPrompt: next.manualFullPromptEdited,
                                });
                              }}
                            />
                            <span>保留环境声</span>
                          </label>
                          <label className="inline-flex cursor-pointer items-center gap-1.5">
                            <input
                              type="checkbox"
                              disabled={isReadOnly}
                              data-testid="step5-sound-noMusic"
                              checked={draft.soundConstraints.noMusic}
                              onChange={(e) => {
                                if (isReadOnly) return;
                                const baseDraft = draftRef.current ?? draft;
                                const next: Step5Draft = {
                                  ...baseDraft,
                                  soundConstraints: { ...baseDraft.soundConstraints, noMusic: e.target.checked },
                                };
                                if (!next.manualFullPromptEdited) {
                                  next.assembledPrompt = computeLiveStep5PromptText(activeShot, next);
                                }
                                commitDraft(next);
                                markDirty(true);
                                void refreshPreview(next, activeShot.shotId, {
                                  preserveManualPrompt: next.manualFullPromptEdited,
                                });
                              }}
                            />
                            <span>无配乐</span>
                          </label>
                          <label className="inline-flex cursor-pointer items-center gap-1.5">
                            <input
                              type="checkbox"
                              disabled={isReadOnly}
                              data-testid="step5-sound-noSubtitle"
                              checked={draft.soundConstraints.noSubtitle}
                              onChange={(e) => {
                                if (isReadOnly) return;
                                const baseDraft = draftRef.current ?? draft;
                                const next: Step5Draft = {
                                  ...baseDraft,
                                  soundConstraints: { ...baseDraft.soundConstraints, noSubtitle: e.target.checked },
                                };
                                if (!next.manualFullPromptEdited) {
                                  next.assembledPrompt = computeLiveStep5PromptText(activeShot, next);
                                }
                                commitDraft(next);
                                markDirty(true);
                                void refreshPreview(next, activeShot.shotId, {
                                  preserveManualPrompt: next.manualFullPromptEdited,
                                });
                              }}
                            />
                            <span>无字幕</span>
                          </label>
                        </div>

                        <div className="flex items-center gap-1">
                          <Button
                            size="sm"
                            disabled={isReadOnly}
                            title="沿用全片默认风格"
                            variant={draft.styleLimitMode === "inherit" ? "default" : "outline"}
                            data-testid="step5-style-inherit-btn"
                            onClick={() => {
                              if (isReadOnly) return;
                              const baseDraft = draftRef.current ?? draft;
                              const next: Step5Draft = {
                                ...baseDraft,
                                styleLimitMode: "inherit",
                                styleLimit: activeShot.projectDefaultStyleLimit,
                              };
                              if (!next.manualFullPromptEdited) {
                                next.assembledPrompt = computeLiveStep5PromptText(activeShot, next);
                              }
                              commitDraft(next);
                              markDirty(true);
                              void refreshPreview(next, activeShot.shotId, {
                                preserveManualPrompt: next.manualFullPromptEdited,
                              });
                            }}
                          >
                            全片
                          </Button>
                          <Button
                            size="sm"
                            disabled={isReadOnly}
                            title="单镜改写风格"
                            variant={draft.styleLimitMode === "override" ? "default" : "outline"}
                            data-testid="step5-style-override-btn"
                            onClick={() => {
                              if (isReadOnly) return;
                              const next: Step5Draft = { ...(draftRef.current ?? draft), styleLimitMode: "override" };
                              if (!next.manualFullPromptEdited) {
                                next.assembledPrompt = computeLiveStep5PromptText(activeShot, next);
                              }
                              previewSeqRef.current += 1;
                              commitDraft(next);
                              markDirty(true);
                            }}
                          >
                            单镜
                          </Button>
                          <Button
                            size="sm"
                            disabled={isReadOnly}
                            variant="outline"
                            data-testid="step5-style-reset-btn"
                            onClick={() => {
                              if (isReadOnly) return;
                              const baseDraft = draftRef.current ?? draft;
                              const next: Step5Draft = {
                                ...baseDraft,
                                styleLimitMode: "inherit",
                                styleLimit: activeShot.projectDefaultStyleLimit,
                              };
                              if (!next.manualFullPromptEdited) {
                                next.assembledPrompt = computeLiveStep5PromptText(activeShot, next);
                              }
                              commitDraft(next);
                              markDirty(true);
                              void refreshPreview(next, activeShot.shotId, {
                                preserveManualPrompt: next.manualFullPromptEdited,
                              });
                            }}
                          >
                            <RotateCcw className="h-3 w-3" aria-hidden />
                            <span>重置</span>
                          </Button>
                        </div>
                      </div>
                    </div>
                  </div>

                  {allConflicts.length > 0 ? (
                    <div className="m4-notice-bar m4-notice-bar--warn" data-testid="step5-sound-conflict-alert">
                      {allConflicts.join("；")}
                    </div>
                  ) : null}
                </div>
              </section>

              {/* 区块 4：生成（参考标签条 + 最终视频提示词框 + 关键帧门禁 + 触发 + 4 态视频候选） */}
              <section className={`cc-sec ${collapsedSections.gen ? "is-collapsed" : ""}`} aria-label="生成">
                <div className="cc-sec__head">
                  <button
                    type="button"
                    className="cc-sec__toggle"
                    aria-expanded={!collapsedSections.gen}
                    onClick={() => toggleSection("gen")}
                  >
                    <ChevronDown size={14} className="cc-sec__chevron" aria-hidden />
                    <span className="cc-sec__title">生成</span>
                    <span className="cc-sec__count">{`${activeShot.candidates.length} 条`}</span>
                  </button>
                  <div className="cc-sec__actions" />
                </div>
                <div className="cc-sec__body">
                  {!activeShot.keyframeGate.passed ? (
                    <>
                      <div className="m4-notice-bar m4-notice-bar--warn" data-testid="step5-gate-warning">
                        <span>{formatStep5GateText(activeShot.keyframeGate)}</span>
                        <div className="flex items-center gap-1.5">
                          <Button
                            size="sm"
                            variant="outline"
                            data-testid="step5-gate-review-btn"
                            onClick={() => navigate("images", { shot: activeShot.shotId })}
                          >
                            <ImageIcon className="h-3.5 w-3.5" aria-hidden />
                            <span>去审图</span>
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={isReadOnly || kfToggleBusy}
                            data-testid="step5-gate-skip-btn"
                            onClick={() => {
                              if (activeShot.keyframeGate.total > 0) {
                                setConfirmSkipOpen(true);
                              } else {
                                void handleToggleShotKeyframes("skip");
                              }
                            }}
                          >
                            <SkipForward className="h-3.5 w-3.5" aria-hidden />
                            <span>本镜跳过</span>
                          </Button>
                        </div>
                      </div>
                      {confirmSkipOpen && activeShot.keyframeGate.total > 0 ? (
                        <div className="m4-notice-bar m4-notice-bar--warn" role="alert" data-testid="step5-skip-confirm-box">
                          <span>仅移除关键帧任务，历史图片保留在素材库</span>
                          <div className="flex items-center gap-1.5">
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={kfToggleBusy}
                              data-testid="step5-skip-cancel"
                              onClick={() => setConfirmSkipOpen(false)}
                            >
                              <X className="h-3.5 w-3.5" aria-hidden />
                              <span>取消</span>
                            </Button>
                            <Button
                              size="sm"
                              variant="default"
                              disabled={isReadOnly || kfToggleBusy}
                              data-testid="step5-skip-confirm"
                              onClick={() => void handleToggleShotKeyframes("skip")}
                            >
                              <Check className="h-3.5 w-3.5" aria-hidden />
                              <span>确认跳过</span>
                            </Button>
                          </div>
                        </div>
                      ) : null}
                    </>
                  ) : activeShot.keyframeGate.total === 0 ? (
                    <div className="m4-notice-bar m4-notice-bar--accent" data-testid="step5-keyframe-mode-notice">
                      <span>
                        {workspace.keyframeMode === "skip"
                          ? "已跳过关键帧，可直接生成"
                          : workspace.keyframeMode === "all"
                            ? "本镜已跳过关键帧，可直接生成"
                            : "无需关键帧，可直接生成"}
                      </span>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={isReadOnly || kfToggleBusy}
                        data-testid="step5-enable-keyframe-btn"
                        onClick={() => void handleToggleShotKeyframes("enable")}
                      >
                        <Plus className="h-3.5 w-3.5" aria-hidden />
                        <span>补关键帧</span>
                      </Button>
                    </div>
                  ) : null}

                  {(activeShot.transitionFrames?.length ?? 0) > 0 ? (
                    <div className="m4-transition-frames" data-testid="step5-transition-frames">
                      <div className="m4-transition-frames__head">
                        <ImageIcon className="h-3.5 w-3.5" aria-hidden />
                        <span>衔接帧参考</span>
                      </div>
                      <div className="m4-transition-frames__grid">
                        {(activeShot.transitionFrames ?? []).map((tf) => {
                          const tfSrc = tf.relPath ? mediaFileUrl(tf.relPath, projectRoot) : "";
                          return (
                            <div key={tf.relPath} className="m4-transition-frame-card" data-testid="step5-transition-frame-item">
                              {tfSrc ? (
                                <img
                                  src={tfSrc}
                                  alt={tf.token}
                                  className="m4-transition-frame-card__img"
                                />
                              ) : (
                                <div className="m4-transition-frame-card__img flex items-center justify-center text-[11px] text-[var(--wb-ink-3)]">
                                  暂无预览
                                </div>
                              )}
                              <div className="m4-transition-frame-card__meta">
                                <strong>{tf.token}</strong>
                                <span>{tf.fileName}</span>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ) : null}

                  {/* 复合视频提示词生成台 */}
                  <div className="m4-compose-wrap">
                    <div className="m4-ref-chips">
                      {activeShot.keyframeGate.total > 0 && activeShot.keyframeGate.passed ? (
                        <span className="m4-ref-chip is-keyframe">关键帧就绪</span>
                      ) : activeShot.keyframeGate.total === 0 ? (
                        <span className="m4-ref-chip" data-testid="step5-direct-drive-chip">设定图直驱</span>
                      ) : null}
                      {draft.referenceOrder.map((slot, idx) => (
                        <span key={`${slot.id}-${idx}`} className="m4-ref-chip">
                          {`@${stripTechnicalEntityCodes(slot.title)}`}
                        </span>
                      ))}
                      {workspace.libraryItems.length > 0 ? (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={isReadOnly}
                          onClick={() => {
                            if (narrow) {
                              setLeftDrawer(false);
                              setRightDrawer(true);
                              setCollapsedSections((prev) => (prev.refs ? { ...prev, refs: false } : prev));
                              shouldScrollPickerRef.current = true;
                              setLibraryPickerOpen(true);
                            } else {
                              const alreadyVisible = rightOpen && !collapsedSections.refs && libraryPickerOpen;
                              if (alreadyVisible) {
                                setLibraryPickerOpen(false);
                              } else {
                                setRightOpen(true);
                                setCollapsedSections((prev) => (prev.refs ? { ...prev, refs: false } : prev));
                                shouldScrollPickerRef.current = true;
                                setLibraryPickerOpen(true);
                              }
                            }
                          }}
                        >
                          <Layers className="h-3 w-3" aria-hidden />
                          <span>加参考</span>
                        </Button>
                      ) : null}
                    </div>

                    <textarea
                      aria-label="完整视频提示词"
                      data-testid="step5-assembled-prompt"
                      rows={5}
                      readOnly={isReadOnly}
                      value={draft.assembledPrompt}
                      onChange={(e) => {
                        if (isReadOnly) return;
                        previewSeqRef.current += 1;
                        const base = draftRef.current ?? draft;
                        const nextValue = e.target.value;
                        const matchesStructured = isStep5AssembledMatchingStructured(activeShot, base, nextValue);
                        commitDraft({
                          ...base,
                          assembledPrompt: nextValue,
                          manualFullPromptEdited: !matchesStructured,
                        });
                        markDirty(true);
                      }}
                      className="m4-composer-textarea"
                    />
                    {draft.manualFullPromptEdited ? (
                      <div className="m4-notice-bar m4-notice-bar--accent" data-testid="step5-manual-lock-notice">
                        <span>已手动锁定，上方改动需点「刷新预览」合并</span>
                      </div>
                    ) : null}

                    <div className="m4-compose-tools">
                      <span className="font-mono text-[11px] text-[var(--wb-ink-3)]" data-testid="step5-word-count">
                        {`${liveAssembledPrompt.length} 字`}
                      </span>
                      <div className="m4-compose-submit flex flex-wrap items-center gap-1.5">
                        <Button
                          size="sm"
                          variant="outline"
                          title="复制提示词"
                          aria-label="复制提示词"
                          data-testid="step5-copy-prompt"
                          onClick={() => {
                            void copyTextToClipboard(liveAssembledPrompt).then((copied) => {
                              if (copied) {
                                setCopiedAction("prompt");
                                setBanner({ tone: "ok", text: "已复制" });
                              } else {
                                setBanner({ tone: "warn", text: "无法写入剪贴板，请手动复制" });
                              }
                            });
                          }}
                        >
                          <Copy className="h-3.5 w-3.5" aria-hidden />
                          <span>{copiedAction === "prompt" ? "已复制" : "复制"}</span>
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          title="复制执行卡与负面限制"
                          aria-label="复制执行卡与负面限制"
                          data-testid="step5-copy-canvas-card"
                          onClick={() => {
                            const live = buildLiveStep5CopyPayload(
                              workspace,
                              activeShot,
                              draft,
                              activeDurationSec,
                              allConflicts,
                            );
                            const textToCopy = formatCanvasCardAndNegativesCopyText({
                              title: `镜头-${activeShotNo} 视频提示词`,
                              promptText: live.promptText,
                              canvasCardText: live.canvasCardText,
                              negativeConstraints: live.negativeConstraints,
                              negativeConstraintsText: live.negativeConstraintsText,
                            });
                            void copyTextToClipboard(textToCopy).then((copied) => {
                              if (copied) {
                                setCopiedAction("canvas");
                                setBanner({ tone: "ok", text: "已复制执行卡" });
                              } else {
                                setBanner({ tone: "warn", text: "无法写入剪贴板，请手动复制" });
                              }
                            });
                          }}
                        >
                          <ClipboardList className="h-3.5 w-3.5" aria-hidden />
                          <span>{copiedAction === "canvas" ? "已复制" : "执行卡"}</span>
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          title="复制返修指令"
                          aria-label="复制返修指令"
                          data-testid="step5-copy-external-ai"
                          onClick={() => {
                            const live = buildLiveStep5CopyPayload(
                              workspace,
                              activeShot,
                              draft,
                              activeDurationSec,
                              allConflicts,
                            );
                            const textToCopy = formatExternalAiRepairCopyText({
                              stepLabel: "第 5 步视频生成",
                              shotLabel: `镜头-${activeShotNo} ${stripTechnicalEntityCodes(activeShot.displayName)}`,
                              relPath: withStep5MasterAnchor(activeShot.relPath, activeShot.shotId),
                              currentPrompt: live.promptText,
                              canvasCardText: live.canvasCardText,
                              negativeConstraints: live.negativeConstraints,
                              negativeConstraintsText: live.negativeConstraintsText,
                              warnings: live.warnings,
                            });
                            void copyTextToClipboard(textToCopy).then((copied) => {
                              if (copied) {
                                setCopiedAction("external");
                                setBanner({ tone: "ok", text: "已复制指令" });
                              } else {
                                setBanner({ tone: "warn", text: "无法写入剪贴板，请手动复制" });
                              }
                            });
                          }}
                        >
                          <Wand2 className="h-3.5 w-3.5" aria-hidden />
                          <span>{copiedAction === "external" ? "已复制" : "外部返修"}</span>
                        </Button>
                        {isReadOnly ? null : (
                          <GenerationExtensionSlot
                            slotId="step5-video"
                            modality="video"
                            category="video"
                            targetId={activeShot.shotId}
                            purpose="视频"
                            modeType={draft.modeType}
                            title={`镜头-${activeShotNo} ${stripTechnicalEntityCodes(activeShot.displayName)}`}
                            prompt={liveAssembledPrompt}
                            modelKey={draft.modelKey}
                            aspect={readStep5Ratio(draft.params, workspace.aspectRatio ?? "16:9")}
                            duration={activeDurationSec ?? targetSec ?? 5}
                            keyframeGate={activeShot.keyframeGate}
                            references={draft.referenceOrder.map((slot) => ({
                              path: slot.path,
                              ...(slot.sha256 ? { sha256: slot.sha256 } : {}),
                              label: stripTechnicalEntityCodes(slot.title),
                              ...(slot.intent ? { intent: slot.intent } : {}),
                              ...(slot.strength ? { strength: slot.strength } : {}),
                              ...(slot.referenceId ? { referenceId: slot.referenceId } : {}),
                              ...(slot.cropId ? { cropId: slot.cropId } : {}),
                            }))}
                            onDispatched={() => {
                              void loadWorkspace(activeShot.shotId, {
                                preserveDirtyDraft: true,
                                suppressDirtyConfigBanner: true,
                              });
                            }}
                          />
                        )}
                      </div>
                    </div>
                  </div>

                  {liveAssembledPrompt.length > 1500 ? (
                    <div className="m4-notice-bar m4-notice-bar--warn" data-testid="step5-word-warning">
                      {`已超 1500 字（当前 ${liveAssembledPrompt.length} 字），建议精简`}
                    </div>
                  ) : null}
                  {activeShot.warnings.length > 0 ? (
                    <div className="m4-notice-bar m4-notice-bar--warn" data-testid="step5-warnings">
                      {stripTechnicalEntityCodes(activeShot.warnings.join("；"))}
                    </div>
                  ) : null}

                  {/* 四态候选视频网格 */}
                  {activeShot.candidates.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-[var(--wb-hairline-strong)] bg-[var(--wb-stage)] p-5 text-center text-xs text-[var(--wb-ink-3)]">
                      暂无候选视频
                    </div>
                  ) : (
                    <div className="m4-cand-grid-v2">
                      {activeShot.candidates.map((cand) => {
                        const stateInfo = candidateStateBadge(
                          cand.humanState,
                          cand.humanStateLabel,
                          cand.selected,
                          cand.reviewStatusLabel,
                        );
                        const src = cand.relativePath ? mediaFileUrl(cand.relativePath, projectRoot) : "";
                        return (
                          <article
                            key={`${cand.identityKey}-${cand.version}-${cand.candidate}`}
                            className={`m4-cand-tile ${cand.selected ? "is-picked" : ""}`}
                          >
                            <div className="m4-cand-tile__media">
                              {src ? (
                                <video
                                  src={src}
                                  controls
                                  preload="metadata"
                                />
                              ) : (
                                <span className="text-xs text-[var(--wb-ink-3)]">暂无预览</span>
                              )}
                            </div>
                            <div className="m4-cand-tile__bar">
                              <span className="m4-cand-tile__name font-mono">{`v${cand.version}c${cand.candidate}`}</span>
                              <span className={`m4-mini-tag ${stateInfo.tone}`}>{stateInfo.label}</span>
                            </div>
                            <div className="m4-cand-tile__ops">
                              <Button
                                size="sm"
                                disabled={isReadOnly || candBusy}
                                variant={cand.selected ? "default" : "outline"}
                                data-testid={`step5-select-candidate-${cand.version}-${cand.candidate}`}
                                onClick={() => void handleCandidateSelect(cand)}
                              >
                                <Check className="h-3.5 w-3.5" aria-hidden />
                                <span>选用</span>
                              </Button>
                              <Button
                                size="sm"
                                disabled={isReadOnly || candBusy}
                                variant={cand.humanState === "accepted" ? "default" : "outline"}
                                data-testid={`step5-review-accept-${cand.version}-${cand.candidate}`}
                                onClick={() => void handleReviewCandidate(cand, "accepted")}
                              >
                                <Check className="h-3.5 w-3.5" aria-hidden />
                                <span>通过</span>
                              </Button>
                              <Button
                                size="sm"
                                disabled={isReadOnly || candBusy}
                                variant="outline"
                                data-testid={`step5-review-recheck-${cand.version}-${cand.candidate}`}
                                onClick={() => void handleReviewCandidate(cand, "needs-recheck")}
                              >
                                <Eye className="h-3.5 w-3.5" aria-hidden />
                                <span>重看</span>
                              </Button>
                              <Button
                                size="sm"
                                disabled={isReadOnly || candBusy}
                                variant="outline"
                                data-testid={`step5-review-reject-${cand.version}-${cand.candidate}`}
                                onClick={() => void handleReviewCandidate(cand, "rejected")}
                              >
                                <X className="h-3.5 w-3.5" aria-hidden />
                                <span>淘汰</span>
                              </Button>
                              <Button
                                size="sm"
                                disabled={isReadOnly || candBusy}
                                variant="outline"
                                onClick={() => void handlePromoteCandidate(cand, "save-to-library")}
                              >
                                <FolderPlus className="h-3.5 w-3.5" aria-hidden />
                                <span>存素材</span>
                              </Button>
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  )}
                </div>
              </section>
            </div>
          </div>
        </main>

        {/* 右栏：参数检查器（模型 ModelParamPanel / 参考 N / 跳转） */}
        <aside
          className={cn(
            "ws-right-rail",
            !rightOpen && "is-collapsed-desktop",
            narrow && rightDrawer && "is-drawer-open",
          )}
          data-testid="step5-right-pane"
          aria-label="视频模型与参考排序"
        >
            <div className="panel-head">
              <h3 className="panel-head__title">参数</h3>
              <div className="m3-inline-actions">
                {pickedCandidate ? <span className="m4-mini-tag m4-mini-tag--ok">已选片</span> : null}
                {narrow ? (
                  <button
                    type="button"
                    className="icon-btn icon-btn--sm"
                    aria-label="收起参数"
                    title="收起参数"
                    data-testid="step5-right-drawer-close"
                    onClick={() => setRightDrawer(false)}
                  >
                    <X size={14} aria-hidden />
                  </button>
                ) : null}
              </div>
            </div>

            <div className="panel-body">
              {/* 区块 1：模型（当前视频模型与参数 + 主选视频预览） */}
              <section className={`cc-sec ${collapsedSections.model ? "is-collapsed" : ""}`} aria-label="模型">
                <div className="cc-sec__head">
                  <button
                    type="button"
                    className="cc-sec__toggle"
                    aria-expanded={!collapsedSections.model}
                    onClick={() => toggleSection("model")}
                  >
                    <ChevronDown size={14} className="cc-sec__chevron" aria-hidden />
                    <span className="cc-sec__title">模型</span>
                  </button>
                </div>
                <div className="cc-sec__body">
                  <div className="cc-kv-list">
                    <div className="cc-kv-row">
                      <span className="cc-kv-label">模型</span>
                      <span className="text-xs text-[var(--wb-ink)]">{draft.modelKey || "默认"}</span>
                    </div>
                    <div className="cc-kv-row">
                      <span className="cc-kv-label">模式</span>
                      <span className="text-xs text-[var(--wb-ink)]">{formatVideoModeLabel(draft.modeType)}</span>
                    </div>
                    {activeDurationSec !== null ? (
                      <div className="cc-kv-row">
                        <span className="cc-kv-label">时长</span>
                        <span className="text-xs text-[var(--wb-ink)]">{`${activeDurationSec}s`}</span>
                      </div>
                    ) : null}
                  </div>
                  {activeShot.isOverridden ? (
                    <div className="mt-2 flex justify-end">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={isReadOnly || resetBusy}
                        onClick={() => void handleResetShotOverride()}
                        data-testid="step5-reset-override-btn"
                      >
                        恢复默认
                      </Button>
                    </div>
                  ) : null}

                  <div className="m4-picked-frame">
                    {pickedVideoUrl ? (
                      <video
                        src={pickedVideoUrl}
                        controls
                        preload="metadata"
                        className="aspect-video h-full w-full object-cover"
                      />
                    ) : (
                      <div className="flex aspect-video w-full flex-col items-center justify-center gap-1 p-3 text-center text-xs text-[var(--wb-ink-3)]">
                        <Film className="h-5 w-5" aria-hidden />
                        <span>暂无成品</span>
                      </div>
                    )}
                  </div>

                  <details className="m4-tech-details">
                    <summary className="cursor-pointer text-xs text-[var(--wb-ink-2)]">文件信息</summary>
                    {(() => {
                      const activeShotDisplayRelPath = withStep5MasterAnchor(activeShot.relPath, activeShot.shotId);
                      const isMasterSheet = activeShotDisplayRelPath.split("#", 1)[0] === STEP5_MASTER_SHEET_REL_PATH;
                      return (
                        <div className="mt-1.5 flex flex-col gap-1 break-all font-mono text-[11px] text-[var(--wb-ink-3)]">
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <span>
                              {isMasterSheet
                                ? `总单：${activeShotDisplayRelPath}（只读汇总）`
                                : `文件：${activeShotDisplayRelPath}`}
                            </span>
                            <button
                              type="button"
                              data-testid="step5-copy-relpath"
                              title="复制路径"
                              aria-label="复制文件路径"
                              className="inline-flex shrink-0 items-center gap-1 rounded border border-[var(--wb-border)] bg-[var(--wb-panel-2)] px-1.5 py-0.5 font-sans text-[11px] text-[var(--wb-ink-2)] transition-colors hover:border-[var(--wb-accent)] hover:text-[var(--wb-ink)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--wb-accent)]"
                              onClick={() => {
                                void copyTextToClipboard(activeShotDisplayRelPath).then((copied) => {
                                  if (copied) {
                                    setCopiedAction("relpath");
                                    setBanner({ tone: "ok", text: "已复制路径" });
                                  } else {
                                    setBanner({ tone: "warn", text: "无法写入剪贴板，请手动复制" });
                                  }
                                });
                              }}
                            >
                              {copiedAction === "relpath" ? <Check className="h-3 w-3" aria-hidden /> : <Copy className="h-3 w-3" aria-hidden />}
                              <span>{copiedAction === "relpath" ? "已复制" : "复制路径"}</span>
                            </button>
                          </div>
                          {activeShot.mediaDirRelPath ? <div>{`素材目录：${activeShot.mediaDirRelPath}`}</div> : null}
                          {isMasterSheet ? (
                            <div>来源：请编辑 03_分镜与镜头/ 或在本工作台调整</div>
                          ) : null}
                          <div>{`模型：${draft.modelKey || "默认"}（${formatVideoModeLabel(draft.modeType)}）`}</div>
                          {lastSnapshotRelPath ? <div>{`备份：${lastSnapshotRelPath}`}</div> : null}
                        </div>
                      );
                    })()}
                  </details>
                </div>
              </section>

              {/* 区块 2：参考 N（frames2video 锁 + ReferenceSlotBar） */}
              <section className={`cc-sec ${collapsedSections.refs ? "is-collapsed" : ""}`} aria-label="参考排序">
                <div className="cc-sec__head">
                  <button
                    type="button"
                    className="cc-sec__toggle"
                    aria-expanded={!collapsedSections.refs}
                    onClick={() => toggleSection("refs")}
                  >
                    <ChevronDown size={14} className="cc-sec__chevron" aria-hidden />
                    <span className="cc-sec__title">参考</span>
                    <span className="cc-sec__count">{draft.referenceOrder.length}</span>
                  </button>
                  <div className="cc-sec__actions">
                    {workspace.libraryItems.length > 0 ? (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={isReadOnly}
                        onClick={() => {
                          const shouldOpen = collapsedSections.refs || !libraryPickerOpen;
                          if (shouldOpen) {
                            setCollapsedSections((prev) => (prev.refs ? { ...prev, refs: false } : prev));
                            shouldScrollPickerRef.current = true;
                            setLibraryPickerOpen(true);
                          } else {
                            setLibraryPickerOpen(false);
                          }
                        }}
                      >
                        <Layers className="h-3.5 w-3.5" aria-hidden />
                        <span>从库添加</span>
                      </Button>
                    ) : null}
                  </div>
                </div>
                <div className="cc-sec__body">
                  {libraryPickerOpen && !isReadOnly ? (
                    <div
                      className="flex flex-col gap-1.5 rounded-md border border-[var(--wb-hairline-strong)] bg-[var(--wb-panel-2)] p-2"
                      data-testid="step5-library-picker"
                    >
                      <input
                        type="search"
                        value={libraryQuery}
                        onChange={(e) => setLibraryQuery(e.target.value)}
                        placeholder="搜索…"
                        aria-label="筛选参考图"
                        className="field-input text-xs"
                      />
                      <div className="flex max-h-56 flex-col gap-1 overflow-y-auto">
                        {filteredLibraryItems.length === 0 ? (
                          <p className="px-1 py-2 text-[11px] text-[var(--wb-ink-3)]">暂无可用参考图</p>
                        ) : (
                          filteredLibraryItems.map((item) => (
                            <Button
                              key={item.id}
                              size="sm"
                              variant="outline"
                              data-nav-item="library-pick"
                              className="justify-start"
                              onClick={() => handleAttachLibraryItem(item)}
                            >
                              <ImageIcon className="h-3.5 w-3.5 shrink-0" aria-hidden />
                              <UserText as="span" className="truncate">{stripTechnicalEntityCodes(item.creatorView?.title || item.fileName)}</UserText>
                            </Button>
                          ))
                        )}
                      </div>
                    </div>
                  ) : null}

                  <ReferenceSlotBar
                    slots={toAttachedSlots(draft.referenceOrder)}
                    projectRoot={projectRoot}
                    frames2VideoLock={isFrames2Video}
                    readOnly={isReadOnly}
                    disabled={isReadOnly}
                    placeholderKind={draft.modeType === "mixed2video" ? "Mixed" : "Image"}
                    aspectRatio={workspace.aspectRatio}
                    cropBtnTestIdPrefix="step5-crop-btn-"
                    onCropSlot={(slot, idx) => {
                      if (isReadOnly) return;
                      const refId = slot.referenceId ?? slot.id;
                      const found = workspace.libraryItems.find((item) => item.id === refId);
                      if (found) {
                        setCropTarget({ item: found, slotIndex: idx });
                      } else {
                        setBanner({ tone: "warn", text: "未找到原图，请刷新重试" });
                      }
                    }}
                    onChangeSlots={(next) => {
                      const isMetadataOnlyChange = promptSlotsEqual(toPromptSlots(next), draft.referenceOrder);
                      void syncReferenceSlots(next, isMetadataOnlyChange);
                    }}
                    onPromptRemap={(transform) => {
                      const curr = draftRef.current;
                      if (!curr || isReadOnly) return;
                      const nextDraft: Step5Draft = {
                        ...curr,
                        leadBinding: transform(curr.leadBinding),
                        overviewTask: transform(curr.overviewTask),
                        segmentLines: curr.segmentLines.map((line) => transform(line)),
                        assembledPrompt: transform(curr.assembledPrompt),
                      };
                      commitDraft(nextDraft);
                      markDirty(true);
                      void refreshPreview(nextDraft, activeShot.shotId, {
                        preserveManualPrompt: nextDraft.manualFullPromptEdited,
                      });
                    }}
                  />

                  {activeShot.unlinkedRefs.length > 0 ? (
                    <div className="m4-notice-bar--flat" data-testid="step5-unlinked-refs">
                      <span className="text-[11px] font-medium text-[var(--wb-warn)]">缺少设定图</span>
                      <div className="flex flex-col gap-1">
                        {activeShot.unlinkedRefs.map((item) => (
                          <Button
                            key={item.token}
                            size="sm"
                            variant="outline"
                            data-nav-item="unlinked"
                            className="justify-between text-left"
                            onClick={() => navigate(item.suggestedRoute === "#/settings" ? "settings" : "library")}
                          >
                            <span>{formatUnlinkedRefLabel(item.token, item.name)}</span>
                            <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden />
                          </Button>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </div>
              </section>

              {/* 区块 3：跳转（上下游快捷切换） */}
              <section className={`cc-sec ${collapsedSections.links ? "is-collapsed" : ""}`} aria-label="跳转">
                <div className="cc-sec__head">
                  <button
                    type="button"
                    className="cc-sec__toggle"
                    aria-expanded={!collapsedSections.links}
                    onClick={() => toggleSection("links")}
                  >
                    <ChevronDown size={14} className="cc-sec__chevron" aria-hidden />
                    <span className="cc-sec__title">跳转</span>
                  </button>
                </div>
                <div className="cc-sec__body">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => navigate("storyboard", { shot: activeShot.shotId })}
                    >
                      <ArrowLeft className="h-3.5 w-3.5" aria-hidden />
                      <span>去分镜</span>
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => navigate("images", { shot: activeShot.shotId })}
                    >
                      <ImageIcon className="h-3.5 w-3.5" aria-hidden />
                      <span>去图片</span>
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => navigate("production")}
                    >
                      <Film className="h-3.5 w-3.5" aria-hidden />
                      <span>去成片</span>
                    </Button>
                  </div>
                </div>
              </section>
            </div>
          </aside>
      </div>

      {/* 三态冲突对比合并弹窗 */}
      {conflictOpen ? (
        <FocusTrapDialog
          label="对比合并"
          testId="step5-conflict-dialog"
          onClose={() => {
            if (!conflictBusy) setConflictOpen(false);
          }}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !conflictBusy) setConflictOpen(false);
          }}
          className="fixed inset-0 z-[80] flex items-center justify-center bg-black/60 p-4 pt-11"
        >
          <div className="wb-dialog max-h-[85dvh] w-full max-w-2xl overflow-y-auto p-4 text-[var(--wb-ink)]">
            <div className="flex flex-col gap-3 text-xs">
              <h3 className="text-sm font-semibold">对比合并</h3>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div className="flex flex-col gap-1">
                  <span className="font-medium text-[var(--wb-ink-2)]">分镜新版</span>
                  <pre className="m4-prompt-pre max-h-48 overflow-auto whitespace-pre-wrap p-2 text-[11px]">
                    {activeShot.upstreamText}
                  </pre>
                </div>
                <div className="flex flex-col gap-1">
                  <span className="font-medium text-[var(--wb-ink-2)]">当前版</span>
                  <textarea
                    aria-label="手工合并视频提示词"
                    rows={8}
                    readOnly={isReadOnly}
                    value={mergedText}
                    onChange={(e) => setMergedText(e.target.value)}
                    className="field-textarea text-[11px]"
                  />
                </div>
              </div>
              <div className="flex flex-wrap justify-end gap-2">
                <Button size="sm" variant="outline" disabled={conflictBusy} onClick={() => setConflictOpen(false)}>
                  取消
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={isReadOnly || conflictBusy}
                  onClick={() => void handleConflictAction("acknowledge-upstream")}
                >
                  保留当前
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={isReadOnly || conflictBusy}
                  onClick={() => void handleConflictAction("reset-to-upstream")}
                >
                  用分镜版
                </Button>
                <Button
                  size="sm"
                  variant="default"
                  disabled={isReadOnly || conflictBusy}
                  data-testid="step5-dialog-merge-btn"
                  onClick={() => void handleConflictAction("merge")}
                >
                  合并
                </Button>
              </div>
            </div>
          </div>
        </FocusTrapDialog>
      ) : null}

      {/* 非破坏参考裁切弹窗（严格读取 updatedItem.crops.at(-1)） */}
      {cropTarget ? (
        <CropDialog
          item={cropTarget.item}
          projectRoot={projectRoot}
          onClose={() => setCropTarget(null)}
          onCropped={handleCropCompleted}
        />
      ) : null}

      {/* 未保存离开守卫弹窗 */}
      {navConfirmProceed ? (
        <FocusTrapDialog
          label="未保存修改"
          testId="prompt-nav-guard-dialog"
          onClose={() => {
            if (!saving) {
              setNavSaveError(null);
              setNavConfirmProceed(null);
            }
          }}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !saving) {
              setNavSaveError(null);
              setNavConfirmProceed(null);
            }
          }}
          className="fixed inset-0 z-[80] flex items-center justify-center bg-black/60 p-4 pt-11"
        >
          <div className="wb-dialog max-h-[85dvh] w-full max-w-md overflow-y-auto p-4 text-[var(--wb-ink)]">
            <div className="flex flex-col gap-3 text-xs">
              <h3 className="text-sm font-semibold">未保存修改</h3>
              <p>有未保存修改，是否先保存？</p>
              {navSaveError ? (
                <p
                  role="alert"
                  data-testid="prompt-nav-save-error"
                  className="rounded-[var(--radius-control)] border border-[var(--wb-danger)] bg-[var(--wb-danger-wash)] px-2.5 py-1.5 text-[12px] text-[var(--wb-danger)]"
                >
                  {navSaveError}
                </p>
              ) : null}
              <div className="flex justify-end gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={saving}
                  onClick={() => {
                    setNavSaveError(null);
                    setNavConfirmProceed(null);
                  }}
                >
                  留在此页
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={saving}
                  data-testid="prompt-nav-discard-btn"
                  onClick={() => {
                    const proceed = navConfirmProceed;
                    clearHotExitStash(stashKey);
                    markDirty(false);
                    setNavSaveError(null);
                    setNavConfirmProceed(null);
                    proceed();
                  }}
                >
                  不保存
                </Button>
                <Button
                  size="sm"
                  variant="default"
                  disabled={isReadOnly || saving}
                  data-testid="prompt-nav-save-btn"
                  onClick={async () => {
                    if (navSaveLockRef.current || isReadOnly) return;
                    navSaveLockRef.current = true;
                    setNavSaveError(null);
                    try {
                      const proceed = navConfirmProceed;
                      const ok = await handleSave();
                      if (!mountedRef.current) return;
                      if (ok) {
                        markDirty(false);
                        setNavSaveError(null);
                        setNavConfirmProceed(null);
                        proceed();
                      } else {
                        setNavSaveError(lastSaveErrorRef.current ?? "保存失败");
                      }
                    } finally {
                      navSaveLockRef.current = false;
                    }
                  }}
                >
                  {saving ? "保存中…" : "保存离开"}
                </Button>
              </div>
            </div>
          </div>
        </FocusTrapDialog>
      ) : null}
    </div>
  );
}
