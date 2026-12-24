// Step 6 成片时间线 v2（#/production / #/delivery）：
// - 1:1 对齐暗房四区工作台 + 底部全宽横向双轨时间线（08-第6步成片-dark.png）；
// - 双 <video> A/B 预卷 + rVFC 24fps 时间码播放器（Standby 强制静音，严格零转场）；
// - 默认导出跨平台交付包 + 直出成片 MP4（剪映草稿可选），缺视频绝不阻断导出；
// - 统一 60 步撤销重做（Ctrl+Z / Ctrl+Y）、防抖自动保存 + 状态圆点 + 导航防丢守卫。
import {
  Check,
  Clapperboard,
  ClipboardCheck,
  ExternalLink,
  Film,
  LayoutGrid,
  Lock,
  PanelLeft,
  PanelRight,
  Plus,
  Redo2,
  RotateCcw,
  Scissors,
  Send,
  Subtitles,
  Trash2,
  Undo2,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { IconArrowDown, IconArrowUp, IconBranch, IconExport, IconSequence } from "../components/icons.js";
import { FocusTrapDialog } from "../components/focus-trap-dialog.js";
import { ExternalHandoffButton } from "../components/workspace/external-handoff-button.js";
import { StagePips } from "../components/stage-pips.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Input } from "../components/ui/input.js";
import { ApiError, desktopClient, type RecheckView } from "../lib/api-client.js";
import {
  deliveryClient,
  type AudioTracksExtensionStored,
  type EdlChecklistItem,
  type EdlChecklistView,
  type ExportPreflightReport,
  type SequenceClipType,
  type SequenceFitMode,
  type SequenceSegmentView,
  type SequenceSubtitlePutPayload,
  type SequenceTableView,
  type SequenceUsagePutPayload,
} from "../lib/delivery-client.js";
import { projectConfigClient } from "../lib/project-config-client.js";
import "./project-config-roughcut.css";
import { errorGuidance } from "../lib/error-guidance.js";
import { useLocale } from "../lib/i18n.js";
import { clearHotExitStash, readHotExitStash, registerUnsavedSource, saveHotExitStash } from "../lib/hot-exit-stash.js";
import { hasOpenModalDialog, isImeComposing } from "../lib/keyboard-guards.js";
import { navigate, registerNavigationGuard, type RouteParams } from "../lib/router.js";
import { useWriteMode } from "../lib/shell-status.js";
import { useNarrowViewport } from "../lib/use-narrow-viewport.js";
import { cn } from "../lib/utils.js";
import { getOpenSummary, subscribeOpenSummary } from "../lib/session-store.js";
import { formatTimestamp, readExportSummary } from "../lib/task-format.js";
import { useTrackedTask } from "../lib/use-tracked-task.js";
import { type DocumentLoader } from "../components/workspace/document-source.js";
import {
  eventMatchesWorkspacePaths,
  ExternalFilesChangedBanner,
  useExternalWorkspaceSync,
} from "../components/workspace/external-files-changed-banner.js";
import { AbVideoPlayer, buildTimelineWindows, formatTimecode } from "./delivery/ab-video-player.js";
import { DeliveryExportReceipt, type ExportSummaryWithV2 } from "./delivery/delivery-export-receipt.js";
import { DeliveryNextSteps } from "./delivery/delivery-next-steps.js";
import { ExportPreflightPanel, type ExportRouteSelection } from "./delivery/export-preflight-panel.js";
import type { ReferenceViewItem } from "../lib/references-client.js";

const MAX_UNDO_HISTORY = 60;
const MIN_CLIP_SECONDS = 0.2;

interface ErrorView {
  code: string;
  title: string;
  message: string;
  advice: string;
}

function toErrorView(error: ApiError): ErrorView {
  const guidance = errorGuidance(error.code);
  return { code: error.code, title: guidance.title, message: error.message, advice: guidance.advice };
}

function ErrorAlert({ error, testId }: { error: ErrorView; testId: string }) {
  return (
    <div className="border-destructive/40 bg-destructive/10 rounded-md border px-3 py-2" data-testid={testId}>
      <p className="text-body-sm flex items-center gap-1.5 font-medium">{error.title}</p>
      <details className="text-body-sm">
        <summary>技术明细</summary>
        <p>{error.code}</p>
        <p>{error.message}</p>
      </details>
      <p className="text-body-sm mt-0.5">做法：{error.advice}</p>
    </div>
  );
}

interface DraftUsage {
  usageId: string;
  shotId: string;
  storyboardIds: string[];
  clipType: SequenceClipType;
  draftRelativePath: string | null;
  trimStart: string;
  trimEnd: string;
  availableDurationSnapshot: number | null;
  audioEnabled: boolean;
  audioVolume: number;
  fitModeOverride: SequenceFitMode | null;
  note: string;
}

interface EditorSnapshot {
  usages: DraftUsage[];
  subtitles: SequenceSubtitlePutPayload[];
}

function quantizeFrame(seconds: number, fps: number): number {
  const safeFps = fps > 0 ? fps : 24;
  return Number((Math.round(seconds * safeFps) / safeFps).toFixed(4));
}

function uniqueSubtitleId(baseId: string, usedIds: Set<string>): string {
  if (!usedIds.has(baseId)) {
    usedIds.add(baseId);
    return baseId;
  }
  let suffix = 2;
  while (usedIds.has(`${baseId}-${suffix}`)) {
    suffix += 1;
  }
  const nextId = `${baseId}-${suffix}`;
  usedIds.add(nextId);
  return nextId;
}

function draftUsageOf(view: SequenceSegmentView, index: number): DraftUsage {
  return {
    usageId: view.usageId || `usage-${String(index + 1).padStart(3, "0")}`,
    shotId: view.shotId,
    storyboardIds: [...view.storyboardIds],
    clipType: view.clipType ?? "video",
    draftRelativePath: view.draftRelativePath ?? null,
    trimStart: String(view.trimStartSeconds),
    trimEnd: view.trimEndSeconds === null ? "" : String(view.trimEndSeconds),
    availableDurationSnapshot: view.availableDurationSnapshot ?? view.selection.durationSeconds ?? null,
    audioEnabled: view.audioEnabled ?? true,
    audioVolume: view.audioVolume ?? 1,
    fitModeOverride: view.fitModeOverride ?? null,
    note: view.note ?? "",
  };
}

function subtitlePutOf(sub: SequenceTableView["subtitles"][number]): SequenceSubtitlePutPayload {
  return {
    id: sub.id,
    primaryText: sub.primaryText,
    secondaryText: sub.secondaryText,
    speaker: sub.speaker,
    anchorUsageId: sub.anchorUsageId,
    offsetStart: sub.offsetStart,
    offsetEnd: sub.offsetEnd,
    absStart: null,
    absEnd: null,
    ...(sub.staleScript === undefined ? {} : { staleScript: sub.staleScript }),
    ...(sub.obsoleteReason === undefined ? {} : { obsoleteReason: sub.obsoleteReason }),
  };
}

function toPutUsage(draft: DraftUsage, fps: number): SequenceUsagePutPayload | null {
  const startRaw = draft.trimStart.trim().length === 0 ? 0 : Number(draft.trimStart);
  const endRaw = draft.trimEnd.trim().length === 0 ? null : Number(draft.trimEnd);
  if (!Number.isFinite(startRaw) || startRaw < 0 || (endRaw !== null && (!Number.isFinite(endRaw) || endRaw < 0))) {
    return null;
  }
  const start = quantizeFrame(startRaw, fps);
  const end = endRaw === null ? null : quantizeFrame(endRaw, fps);
  if (end !== null && (start >= end || end - start + 1e-6 < MIN_CLIP_SECONDS)) {
    return null;
  }
  return {
    usageId: draft.usageId,
    shotId: draft.shotId,
    storyboardIds: [...draft.storyboardIds],
    clipType: draft.clipType,
    ...(draft.draftRelativePath !== null ? { draftRelativePath: draft.draftRelativePath } : {}),
    ...(start > 0 ? { trimStartSeconds: start } : {}),
    ...(end !== null ? { trimEndSeconds: end } : {}),
    audioEnabled: draft.audioEnabled,
    audioVolume: draft.audioVolume,
    ...(draft.fitModeOverride !== null ? { fitModeOverride: draft.fitModeOverride } : {}),
    ...(draft.note.trim().length > 0 ? { note: draft.note.trim() } : {}),
  };
}

function SelectionBadge({ status, clipType }: { status: "accepted" | "unreviewed" | "missing"; clipType: SequenceClipType }) {
  if (clipType === "intentional_still") {
    return <Badge variant="secondary" data-testid="segment-status" data-status="intentional_still">刻意静图</Badge>;
  }
  if (clipType === "placeholder_still") {
    return <Badge variant="outline" data-testid="segment-status" data-status="placeholder_still">暂代静图</Badge>;
  }
  if (status === "accepted") return <Badge variant="secondary" data-testid="segment-status" data-status="accepted">已审可用</Badge>;
  if (status === "unreviewed") return <Badge variant="default" data-testid="segment-status" data-status="unreviewed">未审试用</Badge>;
  return <Badge variant="destructive" data-testid="segment-status" data-status="missing">缺素材</Badge>;
}

function SequenceUnavailable() {
  return (
    <div className="bg-background text-on-surface flex h-dvh flex-col items-center justify-center gap-3" data-testid="sequence-unavailable">
      <p className="text-headline-sm">未打开项目</p>
      <p className="text-ink-secondary text-body-sm max-w-[28rem] text-center">请先打开一个项目</p>
      <Button onClick={() => navigate("open")} data-testid="sequence-go-open">
        打开项目
      </Button>
    </div>
  );
}

function SubtitleRowEditor({
  sub,
  fps,
  maxClipSeconds,
  disabled = false,
  onSelect,
  onPatch,
  onRemove,
}: {
  sub: SequenceTableView["subtitles"][number];
  fps: number;
  maxClipSeconds: number;
  disabled?: boolean;
  onSelect: () => void;
  onPatch: (patch: Partial<SequenceSubtitlePutPayload>) => void;
  onRemove: () => void;
}) {
  const [startDraft, setStartDraft] = useState(() => String(sub.offsetStart));
  const [endDraft, setEndDraft] = useState(() => String(sub.offsetEnd));
  const editingStartRef = useRef(false);
  const editingEndRef = useRef(false);

  useEffect(() => {
    if (!editingStartRef.current) setStartDraft(String(sub.offsetStart));
  }, [sub.offsetStart]);

  useEffect(() => {
    if (!editingEndRef.current) setEndDraft(String(sub.offsetEnd));
  }, [sub.offsetEnd]);

  const commitStart = (raw: string, forceClampEnd: boolean) => {
    if (disabled) return;
    const parsed = Number(raw);
    if (raw.trim() === "" || !Number.isFinite(parsed)) {
      if (forceClampEnd) setStartDraft(String(sub.offsetStart));
      return;
    }
    const clampedStart = Math.max(0, Math.min(Math.max(0, maxClipSeconds - MIN_CLIP_SECONDS), quantizeFrame(parsed, fps)));
    if (sub.offsetEnd - clampedStart + 1e-6 >= MIN_CLIP_SECONDS) {
      onPatch({ offsetStart: clampedStart });
      if (forceClampEnd) setStartDraft(String(clampedStart));
    } else if (forceClampEnd) {
      const shiftedEnd = Math.min(maxClipSeconds, quantizeFrame(clampedStart + MIN_CLIP_SECONDS, fps));
      const finalStart = Math.max(0, Math.min(clampedStart, shiftedEnd - MIN_CLIP_SECONDS));
      onPatch({ offsetStart: finalStart, offsetEnd: Math.max(finalStart + MIN_CLIP_SECONDS, shiftedEnd) });
      setStartDraft(String(finalStart));
      setEndDraft(String(Math.max(finalStart + MIN_CLIP_SECONDS, shiftedEnd)));
    }
  };

  const commitEnd = (raw: string, forceClamp: boolean) => {
    if (disabled) return;
    const parsed = Number(raw);
    if (raw.trim() === "" || !Number.isFinite(parsed)) {
      if (forceClamp) setEndDraft(String(sub.offsetEnd));
      return;
    }
    const minAllowed = quantizeFrame(sub.offsetStart + MIN_CLIP_SECONDS, fps);
    if (parsed + 1e-6 >= minAllowed) {
      const clampedEnd = Math.min(maxClipSeconds, quantizeFrame(parsed, fps));
      const finalEnd = Math.max(minAllowed, clampedEnd);
      onPatch({ offsetEnd: finalEnd });
      if (forceClamp) setEndDraft(String(finalEnd));
    } else if (forceClamp) {
      onPatch({ offsetEnd: minAllowed });
      setEndDraft(String(minAllowed));
    }
  };

  return (
    <li
      className="prod-tl-sub-pill"
      data-testid={`subtitle-row-${sub.id}`}
      onClick={onSelect}
    >
      <Input
        aria-label="主字幕文本"
        className="h-6 w-28 text-[11px]"
        data-testid="subtitle-primary-input"
        disabled={disabled}
        onChange={(e) => onPatch({ primaryText: e.target.value })}
        value={sub.primaryText}
      />
      <Input
        aria-label="副语言字幕"
        className="h-6 w-24 text-[11px]"
        disabled={disabled}
        onChange={(e) => onPatch({ secondaryText: e.target.value })}
        placeholder="副译文"
        value={sub.secondaryText}
      />
      <Input
        aria-label="片段内起点秒数"
        className="h-6 w-[4.5rem] px-1.5 text-[11px] tabular-nums"
        data-testid="subtitle-start-input"
        disabled={disabled}
        min={0}
        onBlur={(e) => {
          editingStartRef.current = false;
          commitStart(e.target.value, true);
        }}
        onChange={(e) => {
          editingStartRef.current = true;
          setStartDraft(e.target.value);
          commitStart(e.target.value, false);
        }}
        onFocus={() => {
          editingStartRef.current = true;
        }}
        onKeyDown={(e) => {
          if (isImeComposing(e)) return;
          if (e.key === "Enter") {
            editingStartRef.current = false;
            commitStart(startDraft, true);
          }
        }}
        step={0.1}
        type="number"
        value={startDraft}
      />
      <Input
        aria-label="片段内终点秒数"
        className="h-6 w-[4.5rem] px-1.5 text-[11px] tabular-nums"
        data-testid="subtitle-end-input"
        disabled={disabled}
        min={0.2}
        onBlur={(e) => {
          editingEndRef.current = false;
          commitEnd(e.target.value, true);
        }}
        onChange={(e) => {
          editingEndRef.current = true;
          setEndDraft(e.target.value);
          commitEnd(e.target.value, false);
        }}
        onFocus={() => {
          editingEndRef.current = true;
        }}
        onKeyDown={(e) => {
          if (isImeComposing(e)) return;
          if (e.key === "Enter") {
            editingEndRef.current = false;
            commitEnd(endDraft, true);
          }
        }}
        step={0.1}
        type="number"
        value={endDraft}
      />
      <Button disabled={disabled} onClick={onRemove} size="sm" variant="outline">
        <Trash2 size={11} />
        删除
      </Button>
    </li>
  );
}

export function SequencePage({
  loadDocuments: _loadDocuments,
  params = {},
  initialRoughCutEnabled,
}: {
  loadDocuments?: DocumentLoader;
  params?: RouteParams;
  initialRoughCutEnabled?: boolean;
} = {}) {
  const summary = useSyncExternalStore(subscribeOpenSummary, getOpenSummary);
  const effectiveLocale = useLocale();
  const writeMode = useWriteMode();
  const isReadOnly = writeMode === "readonly";
  const [summaryRefreshTick, setSummaryRefreshTick] = useState(0);
  const [view, setView] = useState<SequenceTableView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<ErrorView | null>(null);

  const [snapshot, setSnapshot] = useState<EditorSnapshot>({ usages: [], subtitles: [] });
  const [confirmedJson, setConfirmedJson] = useState<string>("");
  const [hydratedRoot, setHydratedRoot] = useState<string | null>(null);
  const [audioExtension, setAudioExtension] = useState<AudioTracksExtensionStored>({ tracks: [] });

  const undoStackRef = useRef<EditorSnapshot[]>([]);
  const redoStackRef = useRef<EditorSnapshot[]>([]);
  const [historyMeta, setHistoryMeta] = useState({ canUndo: false, canRedo: false });

  const [saveState, setSaveState] = useState<"idle" | "saving">("idle");
  const [saveError, setSaveError] = useState<ErrorView | null>(null);
  const [draftInvalid, setDraftInvalid] = useState(false);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [stashRestored, setStashRestored] = useState(false);
  const [leaveConfirm, setLeaveConfirm] = useState<{ proceed: () => void } | null>(null);
  const allowLeaveRef = useRef(false);

  const [freeDraftVideos, setFreeDraftVideos] = useState<ReferenceViewItem[]>([]);
  const [freeDraftLoadError, setFreeDraftLoadError] = useState<string | null>(null);
  const [playheadSeconds, setPlayheadSeconds] = useState(0);
  const [obsoleteOpen, setObsoleteOpen] = useState(false);

  const narrow = useNarrowViewport(920);
  const [binCollapsed, setBinCollapsed] = useState(false);
  const [inspectorCollapsed, setInspectorCollapsed] = useState(false);
  const [binDrawerOpen, setBinDrawerOpen] = useState(false);
  const [inspectorDrawerOpen, setInspectorDrawerOpen] = useState(false);
  const [binFilter, setBinFilter] = useState<"all" | "used" | "unused">("all");
  const [selectedUsageId, setSelectedUsageId] = useState<string | null>(null);
  const [timelineZoom, setTimelineZoom] = useState<number>(1);
  const [dragUsageIdx, setDragUsageIdx] = useState<number | null>(null);

  const exportTracked = useTrackedTask();
  const [exportStarting, setExportStarting] = useState(false);
  const exportStartingRef = useRef(false);
  const [cancellingExport, setCancellingExport] = useState(false);
  const [cancelExportError, setCancelExportError] = useState<string | null>(null);
  const [exportConflict, setExportConflict] = useState<string | null>(null);
  const [routeSelection, setRouteSelection] = useState<ExportRouteSelection>({
    routes: ["cross-platform", "ffmpeg-mp4"],
    missingStrategy: "still-placeholder",
    burnSubtitles: true,
    ffmpegPath: "",
  });
  const [preflight, setPreflight] = useState<ExportPreflightReport | null>(null);
  const [preflightLoading, setPreflightLoading] = useState(false);
  const [preflightError, setPreflightError] = useState<string | null>(null);
  const preflightSeqRef = useRef(0);

  const [recheck, setRecheck] = useState<RecheckView | null>(null);
  const [recheckState, setRecheckState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const recheckSeq = useRef(0);

  const [roughCutEnabled, setRoughCutEnabled] = useState<boolean>(initialRoughCutEnabled ?? false);
  const [roughCutToggleBusy, setRoughCutToggleBusy] = useState(false);
  const [roughCutToggleError, setRoughCutToggleError] = useState<string | null>(null);
  const [roughCutDisableConfirm, setRoughCutDisableConfirm] = useState(false);
  const [roughCutConfigExternallyDisabled, setRoughCutConfigExternallyDisabled] = useState(false);
  const [reloadConfirm, setReloadConfirm] = useState(false);
  const [quickExportBusy, setQuickExportBusy] = useState(false);
  const [edlChecklist, setEdlChecklist] = useState<EdlChecklistView | null>(null);
  const [edlLoadError, setEdlLoadError] = useState<string | null>(null);
  const [edlCategoryFilter, setEdlCategoryFilter] = useState<string>("all");
  const [edlToggleBusyId, setEdlToggleBusyId] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const savingRef = useRef(false);
  const roughCutToggleBusyRef = useRef(false);
  const edlToggleBusyRef = useRef(false);
  const projectRootRef = useRef(summary?.projectRoot ?? "");
  projectRootRef.current = summary?.projectRoot ?? "";

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const pageRef = useRef<HTMLDivElement | null>(null);
  const treeRef = useRef<HTMLElement | null>(null);
  const mainRef = useRef<HTMLElement | null>(null);
  const inspectorRef = useRef<HTMLElement | null>(null);
  const exportSectionRef = useRef<HTMLDivElement | null>(null);
  const [narrowShot, setNarrowShot] = useState("");

  const fps = view?.fps ?? 24;
  const aspectRatio = view?.aspectRatio ?? "16:9";

  useEffect(() => {
    if (params.view !== "delivery" || loading || loadError !== null) return;
    const section = exportSectionRef.current;
    if (section === null) return;
    section.scrollIntoView?.({ block: "center" });
    section.classList.add("focus-flash");
    const timer = window.setTimeout(() => section.classList.remove("focus-flash"), 2400);
    return () => window.clearTimeout(timer);
  }, [params.view, loading, loadError]);

  const syncHistoryFlags = useCallback(() => {
    setHistoryMeta({
      canUndo: undoStackRef.current.length > 0,
      canRedo: redoStackRef.current.length > 0,
    });
  }, []);

  // 载入顺序表 v2 与自由视频列表
  useEffect(() => {
    let cancelled = false;
    setHydratedRoot(null);
    setStashRestored(false);
    setLoading(true);
    setLoadError(null);
    setFreeDraftLoadError(null);
    setDraftInvalid(false);
    undoStackRef.current = [];
    redoStackRef.current = [];
    syncHistoryFlags();

    void (async () => {
      const [data, draftOutcome, configRes, edlOutcome] = await Promise.all([
        deliveryClient.getSequenceV2(),
        deliveryClient.listFreeDraftVideos().then(
          (res) => ({ ok: true as const, data: res }),
          (err: unknown) => ({ ok: false as const, message: err instanceof Error ? err.message : "读取自由视频失败" }),
        ),
        initialRoughCutEnabled === undefined ? projectConfigClient.getConfig().catch(() => null) : Promise.resolve(null),
        deliveryClient.getEdlChecklist().then(
          (res) => ({ ok: true as const, data: res }),
          (err: unknown) => ({ ok: false as const, message: err instanceof Error ? err.message : "读取剪映后期剪辑清单失败" }),
        ),
      ]);
      if (cancelled) return;
      const draftItems = draftOutcome.ok ? draftOutcome.data : [];
      setFreeDraftLoadError(draftOutcome.ok ? null : draftOutcome.message);
      const edlRes = edlOutcome.ok ? edlOutcome.data : null;
      if (initialRoughCutEnabled !== undefined) {
        setRoughCutEnabled(initialRoughCutEnabled);
      } else {
        setRoughCutEnabled(configRes?.roughCutEnabled ?? edlRes?.roughCutEnabled ?? false);
      }
      setEdlChecklist(edlRes);
      setEdlLoadError(edlOutcome.ok ? null : edlOutcome.message);
      const sourceUsages = (data.usages ?? data.segments).map(draftUsageOf);
      const sourceSubs = [...(data.subtitles ?? []), ...(data.obsoleteSubtitles ?? [])].map(subtitlePutOf);
      const confirmed: EditorSnapshot = { usages: sourceUsages, subtitles: sourceSubs };
      const confirmedStr = JSON.stringify(confirmed);

      const stashKey = `sequence:${summary?.projectRoot ?? "__none__"}`;
      const stashedRaw = summary?.projectRoot ? readHotExitStash<unknown>(stashKey) : null;
      let initial: EditorSnapshot = confirmed;
      if (stashedRaw !== null && typeof stashedRaw === "object") {
        if (Array.isArray(stashedRaw)) {
          // 兼容热退出草稿里可能留存的轻量数组写法
          initial = {
            usages: (stashedRaw as Array<{ shotId: string; storyboardIds?: string[]; trimStart?: string; trimEnd?: string }>).map((item, idx) => ({
              usageId: `stash-${String(idx + 1).padStart(3, "0")}`,
              shotId: item.shotId,
              storyboardIds: [...(item.storyboardIds ?? [])],
              clipType: "video",
              draftRelativePath: null,
              trimStart: item.trimStart ?? "",
              trimEnd: item.trimEnd ?? "",
              availableDurationSnapshot: null,
              audioEnabled: true,
              audioVolume: 1,
              fitModeOverride: null,
              note: "",
            })),
            subtitles: confirmed.subtitles,
          };
        } else if ("usages" in stashedRaw && Array.isArray((stashedRaw as EditorSnapshot).usages)) {
          initial = stashedRaw as EditorSnapshot;
        }
      }

      setView(data);
      setAudioExtension(data.audioTracksExtension ?? { tracks: [] });
      setConfirmedJson(confirmedStr);
      setSnapshot(initial);
      setHydratedRoot(summary?.projectRoot ?? null);
      setFreeDraftVideos(draftItems);
      setStashRestored(stashedRaw !== null && JSON.stringify(initial) !== confirmedStr);
    })()
      .catch((error: unknown) => {
        if (cancelled) return;
        setLoadError(
          error instanceof ApiError
            ? toErrorView(error)
            : {
                code: "sequence-read-failed",
                title: "顺序表读取失败",
                message: error instanceof Error ? error.message : "读取失败",
                advice: "请刷新重试（原文件未改动）",
              },
        );
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [reloadNonce, summary?.projectRoot, syncHistoryFlags, initialRoughCutEnabled]);

  // 项目切换隔离
  useEffect(() => {
    projectRootRef.current = summary?.projectRoot ?? "";
    recheckSeq.current += 1;
    preflightSeqRef.current += 1;
    exportTracked.clear();
    exportStartingRef.current = false;
    savingRef.current = false;
    roughCutToggleBusyRef.current = false;
    edlToggleBusyRef.current = false;
    setSaveState("idle");
    setPreflightLoading(false);
    setRoughCutToggleBusy(false);
    setEdlToggleBusyId(null);
    setRoughCutToggleError(null);
    setStashRestored(false);
    setHydratedRoot(null);
    setExportStarting(false);
    setCancellingExport(false);
    setCancelExportError(null);
    setQuickExportBusy(false);
    setView(null);
    setSnapshot({ usages: [], subtitles: [] });
    setConfirmedJson("");
    setSelectedUsageId(null);
    setPlayheadSeconds(0);
    setEdlCategoryFilter("all");
    setEdlChecklist(null);
    setEdlLoadError(null);
    setFreeDraftLoadError(null);
    setObsoleteOpen(false);
    setRoughCutDisableConfirm(false);
    setRoughCutConfigExternallyDisabled(false);
    setReloadConfirm(false);
    setLeaveConfirm(null);
    setDragUsageIdx(null);
    setExportConflict(null);
    setSavedNotice(null);
    setSaveError(null);
    failedSnapshotJsonRef.current = null;
    setRecheck(null);
    setRecheckState("idle");
    setPreflight(null);
    setPreflightError(null);
  }, [summary?.projectRoot, exportTracked.clear]);

  const reloadEdlChecklist = useCallback(async (): Promise<void> => {
    const root = projectRootRef.current;
    setEdlLoadError(null);
    try {
      const res = await deliveryClient.getEdlChecklist();
      if (root !== projectRootRef.current) return;
      setEdlChecklist(res);
      setEdlLoadError(null);
    } catch (error: unknown) {
      if (root !== projectRootRef.current) return;
      setEdlChecklist(null);
      setEdlLoadError(error instanceof Error ? error.message : "读取剪映后期剪辑清单失败");
    }
  }, []);

  const readRecheck = useCallback((): void => {
    const root = projectRootRef.current;
    const seq = ++recheckSeq.current;
    setRecheckState("loading");
    void desktopClient
      .recheck()
      .then((data) => {
        if (seq !== recheckSeq.current || root !== projectRootRef.current) return;
        setRecheck(data);
        setRecheckState("ready");
      })
      .catch(() => {
        if (seq !== recheckSeq.current || root !== projectRootRef.current) return;
        setRecheck(null);
        setRecheckState("error");
      });
  }, []);

  useEffect(() => {
    if (loading || loadError !== null) return;
    readRecheck();
  }, [loading, loadError, readRecheck]);

  const exportTrackedTask = exportTracked.task;
  const exportFinishedId = exportTrackedTask !== null && exportTrackedTask.state === "finished" ? exportTrackedTask.id : null;
  useEffect(() => {
    if (exportFinishedId === null) return;
    readRecheck();
  }, [exportFinishedId, readRecheck]);

  const currentSnapshotJson = useMemo(() => JSON.stringify(snapshot), [snapshot]);
  const failedSnapshotJsonRef = useRef<string | null>(null);
  const dirty = !loading && confirmedJson !== "" && currentSnapshotJson !== confirmedJson;
  const canEdit = !isReadOnly && !loading && view !== null && saveState === "idle";
  const shouldBlockLeave = dirty || saveState === "saving" || draftInvalid;
  const roughCutEnabledRef = useRef(roughCutEnabled);
  roughCutEnabledRef.current = roughCutEnabled;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const draftInvalidRef = useRef(draftInvalid);
  draftInvalidRef.current = draftInvalid;

  useEffect(() => {
    setBinDrawerOpen(false);
    setInspectorDrawerOpen(false);
  }, [narrow]);

  useEffect(() => {
    if (!narrow || (!binDrawerOpen && !inspectorDrawerOpen)) return;
    if (roughCutDisableConfirm || leaveConfirm !== null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event) || hasOpenModalDialog()) return;
      if (event.key === "Escape") {
        setBinDrawerOpen(false);
        setInspectorDrawerOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [narrow, binDrawerOpen, inspectorDrawerOpen, roughCutDisableConfirm, leaveConfirm]);

  const stashKey = `sequence:${summary?.projectRoot ?? "__none__"}`;
  useEffect(() => {
    if (!shouldBlockLeave) {
      allowLeaveRef.current = false;
      return;
    }
    const unregUnsaved = registerUnsavedSource(`delivery-sequence:${summary?.projectRoot ?? "__none__"}`);
    const unregGuard = registerNavigationGuard((proceed) => {
      if (allowLeaveRef.current || (!dirty && saveState !== "saving" && !draftInvalid)) {
        proceed();
        return;
      }
      setLeaveConfirm({ proceed });
    });
    return () => {
      unregUnsaved();
      unregGuard();
    };
  }, [shouldBlockLeave, dirty, saveState, draftInvalid, summary?.projectRoot]);

  useEffect(() => {
    if (!summary?.projectRoot || hydratedRoot !== summary.projectRoot) return;
    if (dirty) {
      saveHotExitStash(stashKey, snapshot);
    } else if (!loading && confirmedJson !== "" && saveState === "idle") {
      clearHotExitStash(stashKey);
      setStashRestored(false);
    }
  }, [dirty, snapshot, stashKey, summary?.projectRoot, hydratedRoot, loading, confirmedJson, saveState]);

  const buildPayload = useCallback(
    (target: EditorSnapshot): { usages: SequenceUsagePutPayload[]; subtitles: SequenceSubtitlePutPayload[] } | null => {
      const usages: SequenceUsagePutPayload[] = [];
      for (const item of target.usages) {
        const parsed = toPutUsage(item, fps);
        if (parsed === null) return null;
        usages.push(parsed);
      }
      return { usages, subtitles: target.subtitles };
    },
    [fps],
  );

  const commitSave = useCallback(
    async (target: EditorSnapshot): Promise<boolean> => {
      if (isReadOnly || view === null || savingRef.current || saveState === "saving") return false;
      const payload = buildPayload(target);
      if (payload === null) {
        setDraftInvalid(true);
        return false;
      }
      setDraftInvalid(false);
      const root = projectRootRef.current;
      const targetSnapshotJson = JSON.stringify(target);
      savingRef.current = true;
      setSaveState("saving");
      setSaveError(null);
      try {
        const data = await deliveryClient.putSequenceV2({
          usages: payload.usages,
          subtitles: payload.subtitles,
          audioTracksExtension: audioExtension,
          expectedSequenceFingerprint: view.sequenceFingerprint ?? null,
        });
        if (!mountedRef.current || root !== projectRootRef.current) return false;
        failedSnapshotJsonRef.current = null;
        clearHotExitStash(`sequence:${root}`);
        setStashRestored(false);
        const savedSnap: EditorSnapshot = {
          usages: (data.usages ?? data.segments).map(draftUsageOf),
          subtitles: [...(data.subtitles ?? []), ...(data.obsoleteSubtitles ?? [])].map(subtitlePutOf),
        };
        setView(data);
        setAudioExtension(data.audioTracksExtension ?? { tracks: [] });
        setConfirmedJson(JSON.stringify(savedSnap));
        setSnapshot(savedSnap);
        setSavedNotice(`已保存 · ${savedSnap.usages.length} 段 · ${formatTimestamp(data.updatedAt ?? new Date().toISOString())}`);
        return true;
      } catch (error: unknown) {
        if (!mountedRef.current || root !== projectRootRef.current) return false;
        failedSnapshotJsonRef.current = targetSnapshotJson;
        setSaveError(
          error instanceof ApiError
            ? toErrorView(error)
            : {
                code: "sequence-confirmation-failed",
                title: "保存失败",
                message: error instanceof Error ? error.message : "顺序表未写入",
                advice: "请检查冲突或片段时长后重试",
              },
        );
        return false;
      } finally {
        if (root === projectRootRef.current) {
          savingRef.current = false;
          if (mountedRef.current) setSaveState("idle");
        }
      }
    },
    [audioExtension, buildPayload, isReadOnly, saveState, view],
  );

  const externalSync = useExternalWorkspaceSync({
    projectRoot: summary?.projectRoot ?? "",
    isDirty: () => dirtyRef.current || draftInvalidRef.current,
    isBusy: () => loading || saveState !== "idle",
    matchesEvent: (event) =>
      eventMatchesWorkspacePaths(event, {
        categories: ["config", "media"],
        relPathPrefixes: ["06_执行计划/", "05_视频生成/", "03_分镜与镜头/"],
        exactRelPaths: [".cranefilm/sequence.json"],
      }),
    onSilentRefresh: () => {
      setReloadNonce((v) => v + 1);
    },
    onDiscardAndReload: () => {
      clearHotExitStash(`sequence:${projectRootRef.current || "__none__"}`);
      failedSnapshotJsonRef.current = null;
      setSaveError(null);
      setStashRestored(false);
      undoStackRef.current = [];
      redoStackRef.current = [];
      syncHistoryFlags();
      setReloadConfirm(false);
      setReloadNonce((v) => v + 1);
    },
  });
  const externalConflictActiveRef = useRef(false);
  externalConflictActiveRef.current = externalSync.notice?.mode === "unsaved-conflict";

  // 防抖自动保存（存在未解决的外部冲突横幅或保存失败后暂停自动重试；合法草稿改完 550ms 自动落盘）
  useEffect(() => {
    if (externalSync.notice?.mode === "unsaved-conflict") return;
    if (!dirty || draftInvalid || saveState !== "idle" || saveError !== null || view === null) return;
    if (failedSnapshotJsonRef.current !== null && failedSnapshotJsonRef.current === currentSnapshotJson) return;
    const timer = window.setTimeout(() => {
      if (externalConflictActiveRef.current) return;
      void commitSave(snapshot);
    }, 550);
    return () => window.clearTimeout(timer);
  }, [dirty, draftInvalid, externalSync.notice?.mode, saveState, saveError, view, snapshot, currentSnapshotJson, commitSave]);

  const applyEdit = useCallback(
    (updater: (prev: EditorSnapshot) => EditorSnapshot) => {
      if (!canEdit) return;
      failedSnapshotJsonRef.current = null;
      setSaveError(null);
      setSnapshot((prev) => {
        const next = updater(prev);
        undoStackRef.current = [...undoStackRef.current.slice(-(MAX_UNDO_HISTORY - 1)), prev];
        redoStackRef.current = [];
        syncHistoryFlags();
        setDraftInvalid(next.usages.some((u) => toPutUsage(u, fps) === null));
        setSavedNotice(null);
        return next;
      });
    },
    [canEdit, fps, syncHistoryFlags],
  );

  const undo = useCallback(() => {
    if (!canEdit || undoStackRef.current.length === 0) return;
    failedSnapshotJsonRef.current = null;
    setSaveError(null);
    const previous = undoStackRef.current[undoStackRef.current.length - 1]!;
    undoStackRef.current = undoStackRef.current.slice(0, -1);
    setSnapshot((curr) => {
      redoStackRef.current = [...redoStackRef.current.slice(-(MAX_UNDO_HISTORY - 1)), curr];
      syncHistoryFlags();
      setDraftInvalid(previous.usages.some((u) => toPutUsage(u, fps) === null));
      return previous;
    });
  }, [canEdit, fps, syncHistoryFlags]);

  const redo = useCallback(() => {
    if (!canEdit || redoStackRef.current.length === 0) return;
    failedSnapshotJsonRef.current = null;
    setSaveError(null);
    const next = redoStackRef.current[redoStackRef.current.length - 1]!;
    redoStackRef.current = redoStackRef.current.slice(0, -1);
    setSnapshot((curr) => {
      undoStackRef.current = [...undoStackRef.current.slice(-(MAX_UNDO_HISTORY - 1)), curr];
      syncHistoryFlags();
      setDraftInvalid(next.usages.some((u) => toPutUsage(u, fps) === null));
      return next;
    });
  }, [canEdit, fps, syncHistoryFlags]);

  // 键盘 Ctrl+Z / Ctrl+Y 撤销重做（仅内置粗剪模式、无模态框打开且焦点不在文本输入控件内时生效）
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (!roughCutEnabled || roughCutDisableConfirm || leaveConfirm !== null || reloadConfirm) return;
      if (hasOpenModalDialog()) return;
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (tag === "textarea" || tag === "select" || target?.isContentEditable) return;
      if (tag === "input") {
        const inputType = ((target as HTMLInputElement).type || "text").toLowerCase();
        if (inputType !== "checkbox" && inputType !== "radio" && inputType !== "button" && inputType !== "submit" && inputType !== "reset") {
          return;
        }
      }
      const mod = event.ctrlKey || event.metaKey;
      if (!mod || event.altKey) return;
      const lower = event.key.toLowerCase();
      if (lower === "z" && !event.shiftKey) {
        event.preventDefault();
        undo();
      } else if (lower === "y" || (lower === "z" && event.shiftKey)) {
        event.preventDefault();
        redo();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [roughCutEnabled, roughCutDisableConfirm, leaveConfirm, reloadConfirm, undo, redo]);

  // 订阅项目配置弹窗保存事件，实时同步 roughCutEnabled、aspectRatio 与 fps
  useEffect(() => {
    const onConfigUpdated = (event: Event) => {
      const detail = (event as CustomEvent<{ roughCutEnabled?: boolean; aspectRatio?: string; fps?: number } | null>).detail;
      if (!detail || typeof detail !== "object") return;
      if (typeof detail.roughCutEnabled === "boolean" && initialRoughCutEnabled === undefined) {
        const nextRc = detail.roughCutEnabled;
        if (!nextRc && roughCutEnabledRef.current && (dirtyRef.current || draftInvalidRef.current)) {
          setRoughCutConfigExternallyDisabled(true);
          setRoughCutDisableConfirm(true);
        } else {
          setRoughCutConfigExternallyDisabled(false);
          setRoughCutDisableConfirm(false);
          setRoughCutEnabled(nextRc);
          if (!nextRc) {
            void reloadEdlChecklist();
          }
        }
      }
      if (typeof detail.aspectRatio === "string" || typeof detail.fps === "number") {
        setView((prev) =>
          prev
            ? {
                ...prev,
                ...(typeof detail.aspectRatio === "string" ? { aspectRatio: detail.aspectRatio } : {}),
                ...(typeof detail.fps === "number" && Number.isFinite(detail.fps) && detail.fps > 0 ? { fps: detail.fps } : {}),
              }
            : prev,
        );
      }
      setSummaryRefreshTick((tick) => tick + 1);
    };
    window.addEventListener("avw:project-config-updated", onConfigUpdated);
    return () => window.removeEventListener("avw:project-config-updated", onConfigUpdated);
  }, [initialRoughCutEnabled, reloadEdlChecklist]);

  const availableShots = useMemo(() => {
    void summaryRefreshTick;
    const latestSummary = getOpenSummary() ?? summary;
    const list: Array<{ shotId: string; displayName?: string }> = [];
    for (const scene of latestSummary?.scenes ?? []) {
      for (const group of scene.groups) {
        for (const shot of group.shots) {
          list.push({ shotId: shot.shotId, ...(shot.displayName === undefined ? {} : { displayName: shot.displayName }) });
        }
      }
    }
    return list;
  }, [summary, summaryRefreshTick, reloadNonce]);

  // 实时合并视图与未保存草稿，用于播放器与片段行
  const viewByUsageId = useMemo(() => {
    const map = new Map<string, SequenceSegmentView>();
    for (const seg of view?.usages ?? view?.segments ?? []) {
      map.set(seg.usageId, seg);
    }
    return map;
  }, [view]);

  const viewByShotId = useMemo(() => {
    const map = new Map<string, SequenceSegmentView>();
    for (const seg of view?.usages ?? view?.segments ?? []) {
      if (!map.has(seg.shotId)) map.set(seg.shotId, seg);
    }
    return map;
  }, [view]);

  const liveSegmentsForPlayer: SequenceSegmentView[] = useMemo(() => {
    return snapshot.usages.map((u, idx) => {
      const base = viewByUsageId.get(u.usageId) ?? viewByShotId.get(u.shotId);
      const startNum = u.trimStart.trim() ? Number(u.trimStart) : 0;
      const endNum = u.trimEnd.trim() ? Number(u.trimEnd) : null;
      const dur = base?.selection.durationSeconds ?? null;
      const effectiveSeconds =
        u.clipType === "video"
          ? dur !== null
            ? Math.max(0, Math.min(endNum ?? dur, dur) - startNum)
            : endNum !== null
              ? Math.max(0, endNum - startNum)
              : null
          : endNum !== null
            ? Math.max(0.2, endNum - startNum)
            : u.clipType === "missing_placeholder"
              ? 2
              : 3;

      return {
        order: idx + 1,
        usageId: u.usageId,
        shotId: u.shotId,
        shotKey: base?.shotKey ?? (u.draftRelativePath ? `自由素材/${u.draftRelativePath.split("/").pop()}` : u.shotId),
        sceneId: base?.sceneId ?? null,
        groupId: base?.groupId ?? null,
        shotExists: base?.shotExists ?? true,
        storyboardIds: u.storyboardIds,
        storyboardNames: base?.storyboardNames ?? [],
        clipType: u.clipType,
        draftRelativePath: u.draftRelativePath,
        trimStartSeconds: Number.isFinite(startNum) ? startNum : 0,
        trimEndSeconds: endNum !== null && Number.isFinite(endNum) ? endNum : null,
        availableDurationSnapshot: u.availableDurationSnapshot,
        audioEnabled: u.audioEnabled,
        audioVolume: u.audioVolume,
        fitModeOverride: u.fitModeOverride,
        note: u.note || null,
        stillImage: base?.stillImage ?? { status: "missing", fileName: null, absolutePath: null, selectionStatus: "missing" },
        selection: base
          ? { ...base.selection, effectiveSeconds }
          : {
              status: "missing",
              identity: null,
              fileName: null,
              version: null,
              candidate: null,
              reviewStatus: null,
              fileExists: false,
              durationSeconds: null,
              absolutePath: null,
              effectiveSeconds,
            },
        recalculation: base?.recalculation ?? null,
        recalculationBlocked: base?.recalculationBlocked ?? false,
      };
    });
  }, [snapshot.usages, viewByShotId, viewByUsageId]);

  const liveResolvedSubtitles = useMemo(() => {
    const { windows } = buildTimelineWindows(liveSegmentsForPlayer);
    const byId = new Map(windows.map((w) => [w.segment.usageId, w]));
    const active = [];
    const obsolete = [];
    for (const sub of snapshot.subtitles) {
      if (sub.anchorUsageId === null || sub.obsoleteReason !== undefined) {
        obsolete.push({ ...sub, absStart: null, absEnd: null, resolvedAbsStart: null, resolvedAbsEnd: null });
        continue;
      }
      const win = byId.get(sub.anchorUsageId);
      if (!win) {
        obsolete.push({ ...sub, absStart: null, absEnd: null, resolvedAbsStart: null, resolvedAbsEnd: null });
        continue;
      }
      const s = Math.max(0, sub.offsetStart);
      const e = Math.min(win.durationSeconds, sub.offsetEnd);
      if (e - s + 1e-6 < MIN_CLIP_SECONDS) {
        obsolete.push({ ...sub, absStart: null, absEnd: null, resolvedAbsStart: null, resolvedAbsEnd: null });
        continue;
      }
      active.push({
        ...sub,
        absStart: null,
        absEnd: null,
        resolvedAbsStart: win.startSeconds + s,
        resolvedAbsEnd: Math.min(win.endSeconds, win.startSeconds + e),
      });
    }
    return { active, obsolete };
  }, [liveSegmentsForPlayer, snapshot.subtitles]);

  const prevObsoleteCountRef = useRef(0);
  useEffect(() => {
    const count = liveResolvedSubtitles.obsolete.length;
    if (count > prevObsoleteCountRef.current) {
      setObsoleteOpen(true);
    } else if (count === 0) {
      setObsoleteOpen(false);
    }
    prevObsoleteCountRef.current = count;
  }, [liveResolvedSubtitles.obsolete.length]);

  const runPreflightNow = useCallback(async () => {
    const root = projectRootRef.current;
    const seq = ++preflightSeqRef.current;
    setPreflightLoading(true);
    setPreflightError(null);
    try {
      const report = await deliveryClient.preflightExport({
        routes: routeSelection.routes,
        ffmpegPath: routeSelection.ffmpegPath.trim() ? routeSelection.ffmpegPath.trim() : null,
      });
      if (seq !== preflightSeqRef.current || root !== projectRootRef.current) return;
      if (report && typeof report === "object" && "summary" in report && report.summary) {
        setPreflight(report);
        setPreflightError(null);
      } else {
        setPreflight(null);
        setPreflightError("预检返回结构不完整");
      }
    } catch (error: unknown) {
      if (seq !== preflightSeqRef.current || root !== projectRootRef.current) return;
      setPreflight(null);
      setPreflightError(error instanceof Error ? error.message : "导出预检失败");
    } finally {
      if (seq === preflightSeqRef.current && root === projectRootRef.current) {
        setPreflightLoading(false);
      }
    }
  }, [routeSelection.ffmpegPath, routeSelection.routes]);

  useEffect(() => {
    if (loading || view === null || !view.sequenceFingerprint || dirty) return;
    const timer = window.setTimeout(() => {
      void runPreflightNow();
    }, 250);
    return () => window.clearTimeout(timer);
  }, [loading, view, dirty, runPreflightNow]);

  if (summary === null) return <SequenceUnavailable />;

  const nextUsageId = (prefix = "usage") => `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

  const addShot = (shotId: string): void => {
    applyEdit((prev) => ({
      ...prev,
      usages: [
        ...prev.usages,
        {
          usageId: nextUsageId("usage"),
          shotId,
          storyboardIds: [],
          clipType: "video",
          draftRelativePath: null,
          trimStart: "0",
          trimEnd: "",
          availableDurationSnapshot: null,
          audioEnabled: true,
          audioVolume: 1,
          fitModeOverride: null,
          note: "",
        },
      ],
    }));
  };

  const addDraftVideo = (draftRelPath: string): void => {
    const fileName = draftRelPath.split("/").pop() ?? "draft.mp4";
    applyEdit((prev) => ({
      ...prev,
      usages: [
        ...prev.usages,
        {
          usageId: nextUsageId("draft"),
          shotId: `draft:${fileName}`,
          storyboardIds: [],
          clipType: "video",
          draftRelativePath: draftRelPath,
          trimStart: "0",
          trimEnd: "",
          availableDurationSnapshot: null,
          audioEnabled: true,
          audioVolume: 1,
          fitModeOverride: null,
          note: "",
        },
      ],
    }));
  };

  const moveUsage = (index: number, delta: -1 | 1): void => {
    const target = index + delta;
    if (target < 0 || target >= snapshot.usages.length) return;
    applyEdit((prev) => {
      const next = [...prev.usages];
      const [row] = next.splice(index, 1);
      next.splice(target, 0, row!);
      return { ...prev, usages: next };
    });
  };

  /** 删段同时将绑定该片段的字幕安全转入待处置抽屉（彻底杜绝 0 秒飘字）。 */
  const removeUsage = (usageId: string): void => {
    applyEdit((prev) => ({
      usages: prev.usages.filter((u) => u.usageId !== usageId),
      subtitles: prev.subtitles.map((sub) =>
        sub.anchorUsageId === usageId
          ? { ...sub, anchorUsageId: null, absStart: null, absEnd: null, obsoleteReason: "deleted-clip" }
          : sub,
      ),
    }));
  };

  /** 中点拆分片段并同步重算锚定字幕，绝不产生 < 0.2s 碎片或留空出点白增静图时长。 */
  const splitUsage = (usageId: string): void => {
    const segView = liveSegmentsForPlayer.find((s) => s.usageId === usageId);
    const totalDur = segView?.selection.effectiveSeconds ?? (segView?.clipType === "missing_placeholder" ? 2 : 3);
    if (totalDur < MIN_CLIP_SECONDS * 2) return;

    applyEdit((prev) => {
      const idx = prev.usages.findIndex((u) => u.usageId === usageId);
      if (idx < 0) return prev;
      const orig = prev.usages[idx]!;
      const startSec = orig.trimStart.trim() ? Number(orig.trimStart) : 0;
      const endSec = orig.trimEnd.trim() ? Number(orig.trimEnd) : quantizeFrame(startSec + totalDur, fps);
      const splitOffset = quantizeFrame((endSec - startSec) / 2, fps);
      if (splitOffset < MIN_CLIP_SECONDS || endSec - startSec - splitOffset < MIN_CLIP_SECONDS) return prev;

      const splitPointAbs = quantizeFrame(startSec + splitOffset, fps);
      const rightUsageId = nextUsageId("split");
      const leftUsage: DraftUsage = { ...orig, trimEnd: String(splitPointAbs) };
      const rightUsage: DraftUsage = {
        ...orig,
        usageId: rightUsageId,
        trimStart: String(splitPointAbs),
        // I-5：出点留空的静图/占位段拆分后后半段必须继承显式结束时间，避免重算多出 3 秒。
        trimEnd: String(endSec),
      };
      const nextUsages = [...prev.usages];
      nextUsages.splice(idx, 1, leftUsage, rightUsage);

      const usedSubIds = new Set(prev.subtitles.map((s) => s.id));
      const nextSubs: SequenceSubtitlePutPayload[] = [];
      for (const sub of prev.subtitles) {
        if (sub.anchorUsageId !== usageId) {
          nextSubs.push(sub);
          continue;
        }
        if (sub.offsetEnd <= splitOffset) {
          nextSubs.push(sub);
        } else if (sub.offsetStart >= splitOffset) {
          nextSubs.push({
            ...sub,
            anchorUsageId: rightUsageId,
            offsetStart: quantizeFrame(sub.offsetStart - splitOffset, fps),
            offsetEnd: quantizeFrame(sub.offsetEnd - splitOffset, fps),
            absStart: null,
            absEnd: null,
          });
        } else {
          // 跨中点字幕：左右段各自严格夹紧 >= 0.2s，过短碎片转入待处置抽屉（split-orphaned）
          const leftDur = splitOffset - sub.offsetStart;
          const rightDur = sub.offsetEnd - splitOffset;
          const leftOk = leftDur + 1e-6 >= MIN_CLIP_SECONDS;
          const rightOk = rightDur + 1e-6 >= MIN_CLIP_SECONDS;
          if (!leftOk && !rightOk) {
            nextSubs.push({
              ...sub,
              anchorUsageId: null,
              absStart: null,
              absEnd: null,
              obsoleteReason: "split-orphaned",
            });
          } else {
            if (leftOk) {
              nextSubs.push({ ...sub, offsetEnd: splitOffset, absStart: null, absEnd: null });
            } else {
              nextSubs.push({
                ...sub,
                anchorUsageId: null,
                absStart: null,
                absEnd: null,
                obsoleteReason: "split-orphaned",
              });
            }
            const rightSubId = uniqueSubtitleId(`${sub.id}-r`, usedSubIds);
            if (rightOk) {
              nextSubs.push({
                ...sub,
                id: rightSubId,
                anchorUsageId: rightUsageId,
                offsetStart: 0,
                offsetEnd: quantizeFrame(rightDur, fps),
                absStart: null,
                absEnd: null,
              });
            } else {
              nextSubs.push({
                ...sub,
                id: rightSubId,
                anchorUsageId: null,
                absStart: null,
                absEnd: null,
                obsoleteReason: "split-orphaned",
              });
            }
          }
        }
      }
      return { usages: nextUsages, subtitles: nextSubs };
    });
  };

  const patchUsage = (usageId: string, patch: Partial<DraftUsage>): void => {
    applyEdit((prev) => ({
      ...prev,
      usages: prev.usages.map((u) => (u.usageId === usageId ? { ...u, ...patch } : u)),
    }));
  };

  const addSubtitle = (): void => {
    const anchorUsage = liveSegmentsForPlayer.find((s) => s.usageId === selectedUsageId) ?? liveSegmentsForPlayer[0];
    if (!anchorUsage) return;
    const maxDur = anchorUsage.selection.effectiveSeconds ?? 2;
    applyEdit((prev) => {
      const usedSubIds = new Set(prev.subtitles.map((s) => s.id));
      return {
        ...prev,
        subtitles: [
          ...prev.subtitles,
          {
            id: uniqueSubtitleId(`sub-${Date.now().toString(36)}`, usedSubIds),
            primaryText: "新对白字幕",
            secondaryText: "",
            speaker: "",
            anchorUsageId: anchorUsage.usageId,
            offsetStart: 0,
            offsetEnd: Math.max(MIN_CLIP_SECONDS, Math.min(2, maxDur)),
            absStart: null,
            absEnd: null,
          },
        ],
      };
    });
  };

  const patchSubtitle = (id: string, patch: Partial<SequenceSubtitlePutPayload>): void => {
    applyEdit((prev) => ({
      ...prev,
      subtitles: prev.subtitles.map((sub) => (sub.id === id ? { ...sub, ...patch, absStart: null, absEnd: null } : sub)),
    }));
  };

  const removeSubtitle = (id: string): void => {
    applyEdit((prev) => ({
      ...prev,
      subtitles: prev.subtitles.filter((sub) => sub.id !== id),
    }));
  };

  const exportTask = exportTrackedTask;
  const exportInFlight = exportStarting || (exportTask !== null && exportTask.state !== "finished");

  const startExport = (): void => {
    if (isReadOnly || dirty || !view?.sequenceFingerprint || saveState !== "idle" || loading || exportStartingRef.current || (exportTask !== null && exportTask.state !== "finished")) return;
    const root = projectRootRef.current;
    exportStartingRef.current = true;
    setExportStarting(true);
    setExportConflict(null);
    setCancelExportError(null);
    void deliveryClient
      .triggerExportV2({
        sequenceFingerprint: view.sequenceFingerprint,
        routes: routeSelection.routes,
        missingStrategy: routeSelection.missingStrategy,
        burnSubtitles: routeSelection.burnSubtitles,
        ...(routeSelection.ffmpegPath.trim() ? { ffmpegPath: routeSelection.ffmpegPath.trim() } : {}),
      })
      .then((taskView) => {
        if (root !== projectRootRef.current) return;
        exportTracked.start(taskView);
      })
      .catch((error: unknown) => {
        if (root !== projectRootRef.current) return;
        setExportConflict(error instanceof Error ? error.message : "导出检查失败");
      })
      .finally(() => {
        if (root === projectRootRef.current) {
          exportStartingRef.current = false;
          setExportStarting(false);
        }
      });
  };

  const handleCancelExport = async (taskId: string): Promise<void> => {
    if (cancellingExport) return;
    const root = projectRootRef.current;
    setCancellingExport(true);
    setCancelExportError(null);
    try {
      await desktopClient.cancelTask(taskId);
    } catch (error: unknown) {
      if (root === projectRootRef.current) {
        setCancelExportError(error instanceof Error ? error.message : "取消导出失败，请重试");
      }
    } finally {
      if (root === projectRootRef.current) {
        setCancellingExport(false);
      }
    }
  };

  const displayNameOf = (shotId: string, draftRelPath: string | null): string => {
    if (draftRelPath) return draftRelPath.split("/").pop() ?? shotId;
    for (const scene of summary.scenes) {
      for (const group of scene.groups) {
        for (const shot of group.shots) {
          if (shot.shotId === shotId) return shot.displayName ?? shotId;
        }
      }
    }
    return shotId;
  };

  const discardChanges = (): void => {
    if (view === null) return;
    failedSnapshotJsonRef.current = null;
    setSaveError(null);
    clearHotExitStash(stashKey);
    setStashRestored(false);
    const reset: EditorSnapshot = {
      usages: (view.usages ?? view.segments).map(draftUsageOf),
      subtitles: [...(view.subtitles ?? []), ...(view.obsoleteSubtitles ?? [])].map(subtitlePutOf),
    };
    setSnapshot(reset);
    setDraftInvalid(false);
    setSavedNotice(null);
  };

  const confirmedReady = !loading && saveState === "idle" && !dirty && view?.sequenceFingerprint != null;
  const exportBlocked = isReadOnly || loading || snapshot.usages.length === 0 || dirty || !view?.sequenceFingerprint || saveState !== "idle" || exportInFlight;
  const receipt = (exportTask !== null && exportTask.state === "finished" ? readExportSummary(exportTask) : null) as ExportSummaryWithV2 | null;
  const exportFailure = exportTask !== null && exportTask.state === "finished" && exportTask.result !== undefined && !exportTask.result.ok ? exportTask.result.error : null;

  const locateMissingSegment = (): void => {
    if (!roughCutEnabled) {
      const firstMissing = liveSegmentsForPlayer.find((s) => (s.selection.status === "missing" && s.clipType === "video") || s.clipType === "missing_placeholder");
      const edlMatch = firstMissing
        ? edlChecklist?.items.find((it) => it.shotId === firstMissing.shotId)
        : undefined;
      if (edlMatch) {
        setEdlCategoryFilter("all");
        window.requestAnimationFrame(() => {
          const el = pageRef.current?.querySelector<HTMLElement>(`[data-testid="edl-checklist-item"][data-item-id="${edlMatch.id}"]`);
          el?.scrollIntoView({ block: "center" });
          el?.focus();
        });
        return;
      }
      setRoughCutEnabled(true);
      window.requestAnimationFrame(() => {
        const row = mainRef.current?.querySelector<HTMLElement>('[data-testid="sequence-row"][data-missing="true"]');
        row?.scrollIntoView({ block: "center" });
        row?.focus();
      });
      return;
    }
    const row = mainRef.current?.querySelector<HTMLElement>('[data-testid="sequence-row"][data-missing="true"]');
    row?.scrollIntoView({ block: "center" });
    row?.focus();
  };

  const revealFailureDetails = (): void => {
    const details = inspectorRef.current?.querySelector<HTMLDetailsElement>('[data-testid="export-failure"] details')
      ?? mainRef.current?.querySelector<HTMLDetailsElement>('[data-testid="export-failure"] details')
      ?? pageRef.current?.querySelector<HTMLDetailsElement>('[data-testid="export-failure"] details');
    if (details) {
      details.open = true;
      details.scrollIntoView({ block: "center" });
    }
  };

  const recheckShots = Array.isArray(recheck?.shots) ? recheck.shots : [];
  const recheckFirst = recheckShots[0] ?? null;
  const recheckFirstLabel = recheckFirst === null ? "" : recheckFirst.displayName ?? displayNameOf(recheckFirst.shotId, null);

  const shotUsageCounts = new Map<string, number>();
  for (const u of snapshot.usages) {
    shotUsageCounts.set(u.shotId, (shotUsageCounts.get(u.shotId) ?? 0) + 1);
  }
  const missingShotSummaries = liveSegmentsForPlayer
    .filter((s) => (s.selection.status === "missing" && s.clipType === "video") || s.clipType === "missing_placeholder")
    .map((s) => ({ shotId: s.shotId, label: displayNameOf(s.shotId, s.draftRelativePath) }));
  const recheckShotSummaries = recheckShots.map((s) => ({
    shotId: s.shotId,
    label: s.displayName ?? displayNameOf(s.shotId, null),
  }));
  const readyCount = liveSegmentsForPlayer.filter((s) => s.selection.status === "accepted" || s.selection.status === "unreviewed").length;
  const { windows: timelineWindows, totalDurationSeconds } = buildTimelineWindows(liveSegmentsForPlayer);
  const selectedUsage = snapshot.usages.find((u) => u.usageId === selectedUsageId) ?? snapshot.usages[0] ?? null;
  const selectedLive = selectedUsage ? (liveSegmentsForPlayer.find((s) => s.usageId === selectedUsage.usageId) ?? null) : null;

  const reorderUsage = (fromIndex: number, toIndex: number): void => {
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || fromIndex >= snapshot.usages.length || toIndex >= snapshot.usages.length) {
      return;
    }
    applyEdit((prev) => {
      const next = [...prev.usages];
      const [moved] = next.splice(fromIndex, 1);
      next.splice(toIndex, 0, moved!);
      return { ...prev, usages: next };
    });
  };

  const cleanZeroDurationSubtitles = (): void => {
    applyEdit((prev) => ({
      ...prev,
      subtitles: prev.subtitles.filter((sub) => sub.offsetEnd - sub.offsetStart + 1e-6 >= MIN_CLIP_SECONDS),
    }));
  };

  const statusTone = saveError !== null ? "is-danger" : saveState === "saving" ? "is-accent" : dirty ? "is-warn" : "is-ok";
  const statusText = saveError !== null ? "保存出错" : saveState === "saving" ? "保存中…" : dirty ? "待保存" : "已保存";

  const startTreeExport = async (): Promise<void> => {
    if (isReadOnly || quickExportBusy || exportStartingRef.current || (exportTask !== null && exportTask.state !== "finished") || saveState !== "idle" || loading || availableShots.length === 0) return;
    const root = projectRootRef.current;
    exportStartingRef.current = true;
    setExportStarting(true);
    setQuickExportBusy(true);
    setExportConflict(null);
    setCancelExportError(null);
    setSaveError(null);
    try {
      const usages: SequenceUsagePutPayload[] = availableShots.map((shot, idx) => ({
        usageId: `usage-${String(idx + 1).padStart(3, "0")}`,
        shotId: shot.shotId,
        storyboardIds: [],
        clipType: "video",
        audioEnabled: true,
        audioVolume: 1,
      }));
      let savedView: SequenceTableView;
      try {
        savedView = await deliveryClient.putSequenceV2({
          usages,
          subtitles: snapshot.subtitles,
          audioTracksExtension: audioExtension,
          expectedSequenceFingerprint: view?.sequenceFingerprint ?? null,
        });
      } catch (error: unknown) {
        if (root !== projectRootRef.current) return;
        setExportConflict(error instanceof Error ? error.message : "按分镜与镜头生成顺序并导出失败");
        setSaveError(error instanceof ApiError ? toErrorView(error) : null);
        return;
      }
      if (root !== projectRootRef.current) return;
      const savedSnap: EditorSnapshot = {
        usages: (savedView.usages ?? savedView.segments).map(draftUsageOf),
        subtitles: [...(savedView.subtitles ?? []), ...(savedView.obsoleteSubtitles ?? [])].map(subtitlePutOf),
      };
      setView(savedView);
      setAudioExtension(savedView.audioTracksExtension ?? { tracks: [] });
      setConfirmedJson(JSON.stringify(savedSnap));
      setSnapshot(savedSnap);
      if (!savedView.sequenceFingerprint) {
        setExportConflict("顺序表尚未保存，请先保存后再导出");
        return;
      }
      try {
        const taskView = await deliveryClient.triggerExportV2({
          sequenceFingerprint: savedView.sequenceFingerprint,
          routes: routeSelection.routes,
          missingStrategy: routeSelection.missingStrategy,
          burnSubtitles: routeSelection.burnSubtitles,
          ...(routeSelection.ffmpegPath.trim() ? { ffmpegPath: routeSelection.ffmpegPath.trim() } : {}),
        });
        if (root !== projectRootRef.current) return;
        exportTracked.start(taskView);
      } catch (error: unknown) {
        if (root !== projectRootRef.current) return;
        setExportConflict(error instanceof Error ? error.message : "导出检查失败");
      }
    } finally {
      if (root === projectRootRef.current) {
        exportStartingRef.current = false;
        setExportStarting(false);
        setQuickExportBusy(false);
      }
    }
  };

  const commitRoughCutMode = async (nextEnabled: boolean): Promise<void> => {
    if (isReadOnly || roughCutToggleBusyRef.current || roughCutToggleBusy) return;
    const root = projectRootRef.current;
    roughCutToggleBusyRef.current = true;
    setRoughCutToggleBusy(true);
    setRoughCutToggleError(null);
    try {
      const updated = await projectConfigClient.saveConfig({ roughCutEnabled: nextEnabled });
      if (!mountedRef.current || root !== projectRootRef.current) return;
      setRoughCutEnabled(updated.roughCutEnabled ?? nextEnabled);
      if (!nextEnabled) {
        await reloadEdlChecklist();
      }
    } catch (error: unknown) {
      if (!mountedRef.current || root !== projectRootRef.current) return;
      setRoughCutToggleError(error instanceof Error ? error.message : "切换内置粗剪模式失败。");
    } finally {
      if (root === projectRootRef.current) {
        roughCutToggleBusyRef.current = false;
        if (mountedRef.current) setRoughCutToggleBusy(false);
      }
    }
  };

  const handleToggleRoughCut = async (nextEnabled: boolean): Promise<void> => {
    if (isReadOnly || roughCutToggleBusyRef.current || roughCutToggleBusy) return;
    if (!nextEnabled && (dirty || draftInvalid)) {
      setRoughCutConfigExternallyDisabled(false);
      setRoughCutDisableConfirm(true);
      return;
    }
    await commitRoughCutMode(nextEnabled);
  };

  const handleToggleEdlItem = async (item: EdlChecklistItem): Promise<void> => {
    if (isReadOnly || edlToggleBusyRef.current || edlToggleBusyId !== null) return;
    const root = projectRootRef.current;
    const nextChecked = !item.checked;
    edlToggleBusyRef.current = true;
    setEdlToggleBusyId(item.id);
    setRoughCutToggleError(null);
    setEdlChecklist((prev) => {
      if (!prev) return prev;
      const nextItems = prev.items.map((it) => (it.id === item.id ? { ...it, checked: nextChecked } : it));
      return {
        ...prev,
        items: nextItems,
        checkedCount: nextItems.filter((it) => it.checked).length,
      };
    });
    try {
      const res = await deliveryClient.toggleEdlChecklistItem({ itemId: item.id, checked: nextChecked });
      if (!mountedRef.current || root !== projectRootRef.current) return;
      setEdlChecklist((prev) => {
        if (!prev) return prev;
        const nextItems = prev.items.map((it) =>
          it.id === item.id ? { ...it, checked: res.checked, checkedAt: res.updatedAt } : it,
        );
        return {
          ...prev,
          updatedAt: res.updatedAt,
          items: nextItems,
          checkedCount: nextItems.filter((it) => it.checked).length,
        };
      });
    } catch (error: unknown) {
      if (!mountedRef.current || root !== projectRootRef.current) return;
      setRoughCutToggleError(error instanceof Error ? error.message : "保存剪辑清单勾选状态失败。");
      setEdlChecklist((prev) => {
        if (!prev) return prev;
        const reverted = prev.items.map((it) => (it.id === item.id ? { ...it, checked: item.checked } : it));
        return {
          ...prev,
          items: reverted,
          checkedCount: reverted.filter((it) => it.checked).length,
        };
      });
    } finally {
      if (root === projectRootRef.current) {
        edlToggleBusyRef.current = false;
        if (mountedRef.current) setEdlToggleBusyId(null);
      }
    }
  };

  const edlCategories = ["all", "转场/叠化", "黑场/渐亮/切黑", "日期/字幕/片名", "片段拼贴复用", "后期包装"] as const;
  const filteredEdlItems = (edlChecklist?.items ?? []).filter(
    (item) => edlCategoryFilter === "all" || item.category === edlCategoryFilter,
  );

  const confirmReloadFromDisk = (): void => {
    clearHotExitStash(stashKey);
    setStashRestored(false);
    undoStackRef.current = [];
    redoStackRef.current = [];
    syncHistoryFlags();
    setReloadConfirm(false);
    setReloadNonce((v) => v + 1);
  };

  const handleReloadSequence = (): void => {
    if (saveState !== "idle") return;
    if (dirty || draftInvalid) {
      setReloadConfirm(true);
      return;
    }
    confirmReloadFromDisk();
  };

  const renderExportSectionCard = () => (
    <div ref={exportSectionRef} className="prod-field-group" data-testid="export-section">
      <div className="flex items-center gap-1.5">
        <IconExport size={14} className="text-[var(--wb-accent)] shrink-0" />
        <span className="text-[12px] font-semibold">导出</span>
      </div>

      <ExportPreflightPanel
        exportDisabled={exportBlocked}
        onChangeSelection={setRouteSelection}
        onRunPreflight={() => void runPreflightNow()}
        onTriggerExport={startExport}
        preflight={preflight}
        preflightError={preflightError}
        preflightLoading={preflightLoading}
        selection={routeSelection}
        triggerTitle={isReadOnly ? "只读模式不可导出" : snapshot.usages.length === 0 ? "暂无片段" : undefined}
      />
      {saveError !== null && <ErrorAlert error={saveError} testId="sequence-save-error" />}
      {exportConflict !== null && (
        <p
          className="text-[11.5px] text-[var(--wb-danger)] rounded border border-[var(--wb-danger)]/40 bg-[var(--diff-del-bg)] px-2.5 py-1.5"
          data-testid="export-conflict-error"
          role="alert"
        >
          {exportConflict}
        </p>
      )}
      {dirty && (
        <p className="text-[11px] text-[var(--wb-warn)]" data-testid="export-dirty-hint">
          有未保存改动，请先保存
        </p>
      )}
      {snapshot.usages.length === 0 && (
        <div className="space-y-1.5" data-testid="export-empty-sequence-guide">
          {!roughCutEnabled && availableShots.length > 0 ? (
            <>
              <p className="text-[11px] text-[var(--wb-ink-2)]">
                可按 {availableShots.length} 个镜头直接导出
              </p>
              <Button
                data-testid="sequence-populate-export"
                disabled={isReadOnly || quickExportBusy || exportInFlight || loading || saveState !== "idle"}
                onClick={() => void startTreeExport()}
                size="sm"
                variant="default"
              >
                <IconExport size={13} />
                {quickExportBusy ? "准备中…" : "直接导出"}
              </Button>
            </>
          ) : (
            <p className="text-[11px] text-[var(--wb-ink-3)]">
              {availableShots.length === 0
                ? "暂无镜头，请先添加分镜"
                : "请先添加片段"}
            </p>
          )}
        </div>
      )}

      {exportTask !== null && exportTask.state !== "finished" && (
        <div className="space-y-1.5 rounded border border-dashed border-[var(--wb-hairline-strong)] p-2" data-testid="export-progress">
          <StagePips stages={exportTask.stages} />
          {exportTask.progressHint !== undefined && <p className="text-[11px] text-[var(--wb-ink-2)]" data-testid="export-progress-hint">{exportTask.progressHint}</p>}
          <Button
            variant="outline"
            size="sm"
            disabled={cancellingExport}
            onClick={() => void handleCancelExport(exportTask.id)}
            data-testid="export-cancel"
          >
            {cancellingExport ? "取消中…" : "取消导出"}
          </Button>
          {cancelExportError !== null && (
            <p className="text-[11.5px] text-[var(--wb-danger)]" role="alert" data-testid="export-cancel-error">
              {cancelExportError}
            </p>
          )}
        </div>
      )}

      {receipt !== null && exportTask !== null && (
        <DeliveryExportReceipt
          missingShots={missingShotSummaries}
          onHandleRecheck={() => { if (recheckFirst !== null) navigate("review", { shot: recheckFirst.shotId }); }}
          onLocateMissing={locateMissingSegment}
          onOpenVideosStep={() => navigate("videos")}
          onRetryExport={startExport}
          onReviewUnreviewed={() => navigate("review")}
          onViewMaterials={() => navigate("publish")}
          receipt={receipt}
          recheckCount={recheckState === "ready" ? recheckShots.length : null}
          recheckShots={recheckShotSummaries}
          taskId={exportTask.id}
        />
      )}

      {exportFailure !== null && (
        <div className="mt-2">
          <ErrorAlert error={{ code: exportFailure.code, message: exportFailure.message, ...errorGuidance(exportFailure.code) }} testId="export-failure" />
          <DeliveryNextSteps
            prefix="export-failure-next"
            steps={[
              { key: "retry", label: "重试导出", onSelect: startExport, disabled: exportBlocked },
              { key: "details", label: "技术明细", onSelect: revealFailureDetails },
              { key: "review", label: "去审核", onSelect: () => navigate("review") },
            ]}
            testId="export-failure-next-steps"
          />
        </div>
      )}
    </div>
  );

  return (
    <div className="pg-prod" ref={pageRef} data-testid="sequence-page">
      {/* 顶栏（右侧动作按钮全部 <= 4 汉字） */}
      <header className="ws-toolbar" data-testid="sequence-header">
        <div className="ws-toolbar-left">
          {roughCutEnabled && (
            <button
              aria-label="收起或展开分场素材栏"
              aria-pressed={narrow ? binDrawerOpen : !binCollapsed}
              className="icon-btn icon-btn--sm"
              data-testid="seq-bin-toggle"
              onClick={() => {
                if (narrow) {
                  setBinDrawerOpen((v) => {
                    const next = !v;
                    if (next) setInspectorDrawerOpen(false);
                    return next;
                  });
                  return;
                }
                setBinCollapsed((v) => !v);
              }}
              title="收起/展开素材栏"
              type="button"
            >
              <PanelLeft size={15} />
            </button>
          )}
          <span className="toolbar-section-title">成片</span>
          <span className="text-[12px] text-[var(--wb-ink-2)] truncate max-w-44">{summary.projectName}</span>
          <span className="inline-flex items-center gap-1 text-[11px] text-[var(--wb-ink-2)] whitespace-nowrap">
            <IconBranch size={10} />
            {summary.mode === "content-tree" ? `${aspectRatio} · ${fps}fps` : "旧格式"}
          </span>
          {roughCutEnabled ? (
            <>
              <span className="text-[11px] text-[var(--wb-ink-2)] whitespace-nowrap">就绪 {readyCount}</span>
              {missingShotSummaries.length > 0 && (
                <span className="text-[11px] text-[var(--wb-warn)] font-medium whitespace-nowrap">缺片 {missingShotSummaries.length}</span>
              )}
              <span
                className={cn(
                  "text-[11px] font-medium whitespace-nowrap",
                  statusTone === "is-danger"
                    ? "text-[var(--wb-danger)]"
                    : statusTone === "is-warn"
                      ? "text-[var(--wb-warn)]"
                      : statusTone === "is-accent"
                        ? "text-[var(--wb-accent)]"
                        : "text-[var(--wb-ink-2)]",
                )}
                data-testid="sequence-save-status"
              >
                {statusText}
              </span>
            </>
          ) : edlLoadError !== null ? (
            <span className="wb-status-pill is-danger" data-testid="step6-edl-progress">
              清单读取失败
            </span>
          ) : (
            <span className="text-[11px] text-[var(--wb-ink-2)] whitespace-nowrap" data-testid="step6-edl-progress">
              核对 {edlChecklist?.checkedCount ?? 0} / {edlChecklist?.totalCount ?? 0}
            </span>
          )}
        </div>
        <div className="ws-toolbar-right">
          <label
            className="step6-roughcut-switch"
            data-enabled={roughCutEnabled ? "true" : "false"}
            title={isReadOnly ? "只读模式不可切换" : "切换时间线粗剪"}
          >
            <input
              type="checkbox"
              role="switch"
              aria-checked={roughCutEnabled}
              checked={roughCutEnabled}
              disabled={isReadOnly || roughCutToggleBusy}
              data-testid="step6-rough-cut-toggle"
              onChange={(e) => void handleToggleRoughCut(e.target.checked)}
            />
            <span>内置粗剪</span>
          </label>
          {roughCutEnabled && (
            <>
              <Button data-testid="sequence-undo" disabled={!canEdit || !historyMeta.canUndo} onClick={undo} size="sm" title="撤销 (Ctrl+Z)" variant="outline">
                <Undo2 size={13} />
                撤销
              </Button>
              <Button data-testid="sequence-redo" disabled={!canEdit || !historyMeta.canRedo} onClick={redo} size="sm" title="重做 (Ctrl+Y)" variant="outline">
                <Redo2 size={13} />
                重做
              </Button>
              <Button data-testid="sequence-save" disabled={!dirty || !canEdit || draftInvalid} onClick={() => void commitSave(snapshot)} size="sm" variant="outline">
                <Check size={13} />
                保存
              </Button>
            </>
          )}
          <ExternalHandoffButton target="step6" testId="sequence-handoff-btn" />
          <Button
            onClick={() => {
              if (narrow) {
                setBinDrawerOpen(false);
                setInspectorDrawerOpen(true);
                window.requestAnimationFrame(() => {
                  window.setTimeout(() => {
                    exportSectionRef.current?.scrollIntoView({ block: "nearest" });
                  }, 200);
                });
              } else {
                setInspectorCollapsed(false);
                window.requestAnimationFrame(() => {
                  exportSectionRef.current?.scrollIntoView({ block: "nearest" });
                });
              }
            }}
            size="sm"
            variant="outline"
          >
            <IconExport size={13} />
            导出
          </Button>
          <Button data-testid="sequence-goto-publish" onClick={() => navigate("publish")} size="sm" title="发布物料" variant="default">
            <Send size={13} />
            发布
          </Button>
          <Button variant="outline" size="sm" onClick={() => navigate("storyboard")} data-testid="sequence-back-workbench" title="查看分镜">
            <Clapperboard size={13} />
            分镜
          </Button>
          <Button variant="outline" size="sm" onClick={() => navigate("overview")} data-testid="sequence-back-overview" title="返回总览">
            <LayoutGrid size={13} />
            总览
          </Button>
          {roughCutEnabled && (
            <button
              aria-label="收起或展开右侧属性导出栏"
              aria-pressed={narrow ? inspectorDrawerOpen : !inspectorCollapsed}
              className="icon-btn icon-btn--sm"
              data-testid="seq-inspector-toggle"
              onClick={() => {
                if (narrow) {
                  setInspectorDrawerOpen((v) => {
                    const next = !v;
                    if (next) setBinDrawerOpen(false);
                    return next;
                  });
                  return;
                }
                setInspectorCollapsed((v) => !v);
              }}
              title="收起/展开属性栏"
              type="button"
            >
              <PanelRight size={15} />
            </button>
          )}
        </div>
      </header>

      <ExternalFilesChangedBanner
        notice={externalSync.notice}
        onKeepLocal={externalSync.dismissNotice}
        onRefresh={externalSync.applyRefresh}
        onDiscardAndReload={externalSync.discardAndReload}
      />

      {isReadOnly && (
        <div
          className="mx-1 flex items-center gap-2 rounded-md border border-[var(--diff-warn-border)] bg-[var(--diff-warn-bg)] px-3 py-1.5 text-[12px] text-[var(--diff-warn-ink)]"
          data-testid="sequence-readonly-banner"
          role="status"
        >
          <Lock aria-hidden className="shrink-0" size={13} />
          <span>只读模式：仅可浏览，不可修改或导出</span>
        </div>
      )}

      {roughCutToggleError !== null && (
        <p className="text-[12px] text-[var(--wb-danger)] px-3 py-1.5 rounded border border-[var(--wb-danger)]/40 bg-[var(--wb-panel)]" role="alert">
          {roughCutToggleError}
        </p>
      )}

      {!roughCutEnabled ? (
        loading ? (
          <p className="text-[12px] text-[var(--wb-ink-2)] p-4" data-testid="sequence-loading">加载中…</p>
        ) : loadError !== null ? (
          <div className="p-4">
            <ErrorAlert error={loadError} testId="sequence-load-error" />
          </div>
        ) : (
          <div className="step6-edl-shell" data-testid="step6-edl-checklist">
            <section className="step6-edl-pane" aria-label="剪映后期剪辑清单">
              <div className="prod-pane-head" title={edlChecklist?.edlRelPath ?? "06_执行计划/03_剪映后期剪辑清单.md"}>
                <div className="flex items-center gap-2">
                  <ClipboardCheck size={14} className="text-[var(--wb-accent)] shrink-0" />
                  <span className="text-[12.5px] font-semibold">剪映后期剪辑清单</span>
                </div>
              </div>
              <div className="step6-edl-filters" role="tablist" aria-label="后期事项分类筛选">
                {edlCategories.map((cat) => (
                  <button
                    key={cat}
                    type="button"
                    role="tab"
                    aria-selected={edlCategoryFilter === cat}
                    className={`wb-btn-chip ${edlCategoryFilter === cat ? "is-active" : ""}`}
                    onClick={() => setEdlCategoryFilter(cat)}
                  >
                    {cat === "all" ? `全部 (${edlChecklist?.totalCount ?? 0})` : cat}
                  </button>
                ))}
              </div>
              <div className="step6-edl-body">
                {edlLoadError !== null ? (
                  <div
                    className="rounded-md border border-[var(--wb-danger)]/40 bg-[var(--diff-del-bg)] p-4 text-[12px] text-[var(--wb-danger)] space-y-2"
                    data-testid="step6-edl-error"
                    role="alert"
                  >
                    <p className="font-medium">清单读取失败：{edlLoadError}</p>
                    <Button data-testid="step6-edl-retry" onClick={() => void reloadEdlChecklist()} size="sm" variant="outline">
                      <RotateCcw size={12} />
                      重试
                    </Button>
                  </div>
                ) : filteredEdlItems.length === 0 ? (
                  <div className="p-6 text-center text-[12px] text-[var(--wb-ink-2)]" data-testid="step6-edl-empty">
                    <p className="text-[var(--wb-ink-2)]">暂无后期事项</p>
                  </div>
                ) : (
                  <ul className="step6-edl-list" data-testid="step6-edl-list">
                    {filteredEdlItems.map((item) => {
                      const shotDisplay = item.shotId === "—" ? item.sceneId.replace(/^scene-/u, "场-") : item.shotId.replace(/^shot-/u, "镜头-");
                      return (
                        <li key={item.id}>
                          <label
                            className={`step6-edl-item ${item.checked ? "is-checked" : ""}`}
                            data-testid="edl-checklist-item"
                            data-item-id={item.id}
                            tabIndex={-1}
                            title={item.sourcePath}
                          >
                            <input
                              type="checkbox"
                              checked={item.checked}
                              disabled={isReadOnly || edlToggleBusyId === item.id}
                              data-testid={`edl-check-${item.id}`}
                              onChange={() => void handleToggleEdlItem(item)}
                            />
                            <div className="min-w-0 flex-1">
                              <div className="step6-edl-meta">
                                <span className="wb-status-pill is-accent">{item.category}</span>
                                <span className="text-[11px] text-[var(--wb-ink-2)]">
                                  {shotDisplay}{item.watchOrder > 0 ? ` · #${item.watchOrder}` : ""}
                                </span>
                              </div>
                              <p className="step6-edl-desc">{item.description}</p>
                            </div>
                          </label>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            </section>

            <aside className="step6-edl-side" aria-label="成片导出与预检">
              <div className="prod-pane-head">
                <span className="text-[12px] font-semibold">导出</span>
              </div>
              <div className="step6-edl-side-body">
                {recheckState === "ready" && recheck !== null && recheckShots.length > 0 && (
                  <div className="prod-field-group" data-testid="delivery-recheck" data-count={String(recheckShots.length)}>
                    <div className="prod-shot-card-top">
                      <span className="text-[11.5px] text-[var(--wb-warn)]">
                        {`${recheckShots.length} 镜待重看 · ${recheckFirstLabel}`}
                      </span>
                      {recheckFirst !== null && (
                        <Button size="sm" variant="outline" onClick={() => navigate("review", { shot: recheckFirst.shotId })} data-testid="delivery-recheck-locate">
                          去重看
                        </Button>
                      )}
                    </div>
                  </div>
                )}
                {recheckState === "error" && (
                  <div className="prod-field-group" role="status" data-testid="delivery-recheck-error">
                    <p className="text-[11.5px]">重看清单读取失败（不影响导出）</p>
                    <Button size="sm" variant="outline" onClick={readRecheck} data-testid="delivery-recheck-retry">重试</Button>
                  </div>
                )}
                {renderExportSectionCard()}
              </div>
            </aside>
          </div>
        )
      ) : (
        <div className="step6-roughcut-shell" data-testid="step6-rough-cut-timeline">
          {/* 上部三区暗房工作台：左分场素材带 + 中 16:9 暗房播放器 + 右属性与导出栏 */}
          <div className="prod-upper">
        {narrow && (binDrawerOpen || inspectorDrawerOpen) && (
          <button
            type="button"
            className="m3-drawer-backdrop is-open"
            data-testid="sequence-backdrop"
            aria-label="关闭抽屉"
            onClick={() => {
              setBinDrawerOpen(false);
              setInspectorDrawerOpen(false);
            }}
          />
        )}
        {loadError === null && !loading && (
          <aside ref={treeRef} className={cn("prod-bin", !narrow && binCollapsed && "is-collapsed-desktop", narrow && binDrawerOpen && "is-drawer-open")} data-testid="sequence-tree">
            <div className="prod-pane-head">
              <span className="text-[12px] font-semibold">分场镜头</span>
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] text-[var(--wb-ink-2)]">{availableShots.length} 镜</span>
                {narrow && (
                  <button type="button" className="btn btn-icon-sm" aria-label="收起分场素材栏" onClick={() => setBinDrawerOpen(false)}>
                    <X size={13} />
                  </button>
                )}
              </div>
            </div>
            <div className="prod-bin-filter">
              <div aria-label="分场镜头筛选" className="wb-seg-pill" role="group">
                <button aria-pressed={binFilter === "all"} onClick={() => setBinFilter("all")} type="button">全部</button>
                <button aria-pressed={binFilter === "used"} onClick={() => setBinFilter("used")} type="button">已用</button>
                <button aria-pressed={binFilter === "unused"} onClick={() => setBinFilter("unused")} type="button">未用</button>
              </div>
            </div>
            <div className="prod-pane-body">
              {summary.scenes.map((scene) => (
                <div key={scene.sceneId} className="space-y-1.5">
                  <p className="text-[11.5px] font-semibold text-[var(--wb-ink-2)] px-1">{scene.overviewName ?? scene.sceneId}</p>
                  {scene.groups.map((group) => (
                    <div key={group.groupId} className="space-y-1">
                      {group.overviewName !== undefined && (
                        <p className="text-[11px] text-[var(--wb-ink-3)] px-1">{group.overviewName}</p>
                      )}
                      {group.shots
                        .filter((shot) => {
                          const used = shotUsageCounts.get(shot.shotId) ?? 0;
                          if (binFilter === "used") return used > 0;
                          if (binFilter === "unused") return used === 0;
                          return true;
                        })
                        .map((shot) => {
                          const used = shotUsageCounts.get(shot.shotId) ?? 0;
                          return (
                            <button
                              key={shot.shotId}
                              type="button"
                              disabled={!canEdit}
                              onClick={() => addShot(shot.shotId)}
                              data-testid={`tree-add-${shot.shotId}`}
                              title={`${shot.shotId} · 点击加入时间线`}
                              className="prod-shot-card w-full text-left disabled:opacity-40"
                            >
                              <div className="prod-shot-card-top">
                                <span className="prod-shot-title">{shot.displayName ?? shot.shotId}</span>
                                <span className={`text-[11px] shrink-0 ${used > 0 ? "text-[var(--wb-accent)] font-medium" : "text-[var(--wb-ink-3)]"}`}>
                                  {used > 0 ? `×${used}` : "未用"}
                                </span>
                              </div>
                            </button>
                          );
                        })}
                    </div>
                  ))}
                </div>
              ))}

              {/* 自由台视频资源引用区（assets/library/drafts/） */}
              <div className="mt-2 border-t border-[var(--wb-hairline)] pt-2" data-testid="draft-videos-sidebar">
                <p className="text-[11px] font-medium text-[var(--wb-ink-2)] pb-1.5 flex items-center gap-1">
                  <Film size={12} />
                  自由视频
                </p>
                {freeDraftLoadError !== null ? (
                  <p className="text-[11px] text-[var(--wb-danger)]" data-testid="draft-videos-error" role="alert">
                    读取失败：{freeDraftLoadError}
                  </p>
                ) : freeDraftVideos.length === 0 ? (
                  <p className="text-[11px] text-[var(--wb-ink-3)]">暂无自由视频</p>
                ) : (
                  <ul className="space-y-1">
                    {freeDraftVideos.map((item, idx) => (
                      <li key={item.id}>
                        <button
                          className="prod-shot-card w-full text-left"
                          data-testid={`tree-add-draft-${idx}`}
                          disabled={!canEdit}
                          draggable={canEdit}
                          onClick={() => addDraftVideo(item.relativePath)}
                          onDragStart={(e) => e.dataTransfer?.setData("application/x-avw-draft-video", item.relativePath)}
                          type="button"
                        >
                          <div className="prod-shot-card-top">
                            <span className="prod-shot-title flex items-center gap-1">
                              <Plus size={11} className="shrink-0" />
                              {item.creatorView?.title || item.fileName}
                            </span>
                            <span className="wb-status-pill">自由</span>
                          </div>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </aside>
        )}

        {/* 中央暗房实时播放器舞台 */}
        <section
          className="prod-stage"
          onDragOver={(e) => {
            if (e.dataTransfer?.types.includes("application/x-avw-draft-video")) e.preventDefault();
          }}
          onDrop={(e) => {
            const rel = e.dataTransfer?.getData("application/x-avw-draft-video");
            if (rel) {
              e.preventDefault();
              addDraftVideo(rel);
            }
          }}
        >
          {loading && <p className="text-[12px] text-[var(--wb-ink-2)]" data-testid="sequence-loading">加载中…</p>}
          {loadError !== null && <ErrorAlert error={loadError} testId="sequence-load-error" />}
          {loadError === null && !loading && (
            <>
              <AbVideoPlayer
                aspectRatio={aspectRatio}
                fps={fps}
                {...(canEdit
                  ? {
                      onActiveFitOverrideChange: (usageId: string, fitMode: SequenceFitMode) => {
                        patchUsage(usageId, { fitModeOverride: fitMode });
                      },
                    }
                  : {})}
                onPlayheadChange={setPlayheadSeconds}
                playheadSeconds={playheadSeconds}
                projectRoot={summary.projectRoot}
                segments={liveSegmentsForPlayer}
                subtitles={liveResolvedSubtitles.active}
              />
              {stashRestored && <p className="text-[11.5px] text-[var(--wb-warn)] mt-1" data-testid="sequence-stash-restored">已恢复未保存草稿</p>}
              {draftInvalid && (
                <p className="text-[11.5px] text-[var(--wb-danger)] mt-1" data-testid="sequence-invalid-trim">
                  片段入出点无效（时长需 ≥ 0.2 秒）
                </p>
              )}
            </>
          )}
        </section>

        {/* 右侧属性检查器 + 导出预检与回执 */}
        {loadError === null && !loading && (
          <aside className={cn("prod-inspector", !narrow && inspectorCollapsed && "is-collapsed-desktop", narrow && inspectorDrawerOpen && "is-drawer-open")} ref={inspectorRef as unknown as React.RefObject<HTMLElement>}>
            <div className="prod-pane-head">
              <span className="text-[12px] font-semibold">片段属性与导出</span>
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] font-mono text-[var(--wb-ink-2)]">{formatTimecode(totalDurationSeconds, fps)}</span>
                {narrow && (
                  <button type="button" className="btn btn-icon-sm" aria-label="收起右侧属性导出栏" onClick={() => setInspectorDrawerOpen(false)}>
                    <X size={13} />
                  </button>
                )}
              </div>
            </div>
            <div className="prod-pane-body">
              {/* 选中片段属性快速面板 */}
              {selectedUsage && selectedLive ? (
                <div className="prod-field-group" data-testid="clip-inspector">
                  <div className="prod-shot-card-top">
                    <span className="text-[12px] font-semibold truncate">{displayNameOf(selectedUsage.shotId, selectedUsage.draftRelativePath)}</span>
                    <SelectionBadge clipType={selectedUsage.clipType} status={selectedLive.selection.status} />
                  </div>
                  <div className="prod-field-grid text-[11px]">
                    <label className="flex flex-col gap-1">
                      <span className="text-[var(--wb-ink-2)]">入点(s)</span>
                      <input
                        className="wb-input"
                        disabled={!canEdit}
                        min={0}
                        onChange={(e) => patchUsage(selectedUsage.usageId, { trimStart: e.target.value })}
                        placeholder="0"
                        step={0.1}
                        type="number"
                        value={selectedUsage.trimStart}
                      />
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-[var(--wb-ink-2)]">出点(s)</span>
                      <input
                        className="wb-input"
                        disabled={!canEdit}
                        min={0}
                        onChange={(e) => patchUsage(selectedUsage.usageId, { trimEnd: e.target.value })}
                        step={0.1}
                        type="number"
                        value={selectedUsage.trimEnd}
                      />
                    </label>
                  </div>
                  <label className="flex flex-col gap-1 text-[11px]">
                    <span className="text-[var(--wb-ink-2)]">备注</span>
                    <input
                      className="wb-input"
                      disabled={!canEdit}
                      onChange={(e) => patchUsage(selectedUsage.usageId, { note: e.target.value })}
                      placeholder="备注…"
                      value={selectedUsage.note}
                    />
                  </label>
                </div>
              ) : (
                <p className="text-[11.5px] text-[var(--wb-ink-3)]">未选中片段</p>
              )}

              {/* 待重看提醒 */}
              {recheckState === "ready" && recheck !== null && recheckShots.length > 0 && (
                <div className="prod-field-group" data-testid="delivery-recheck" data-count={String(recheckShots.length)}>
                  <div className="prod-shot-card-top">
                    <span className="text-[11.5px] text-[var(--wb-warn)]">
                      {`${recheckShots.length} 镜待重看 · ${recheckFirstLabel}`}
                    </span>
                    {recheckFirst !== null && (
                      <Button size="sm" variant="outline" onClick={() => navigate("review", { shot: recheckFirst.shotId })} data-testid="delivery-recheck-locate">
                        去重看
                      </Button>
                    )}
                  </div>
                </div>
              )}
              {recheckState === "error" && (
                <div className="prod-field-group" role="status" data-testid="delivery-recheck-error">
                  <p className="text-[11.5px]">重看清单读取失败（不影响导出）</p>
                  <Button size="sm" variant="outline" onClick={readRecheck} data-testid="delivery-recheck-retry">重试</Button>
                </div>
              )}

              {/* 顺序表保存状态与技术指纹 */}
              <section aria-label="顺序表保存状态" className="prod-field-group">
                {dirty && <p className="text-[11.5px] text-[var(--wb-warn)]" data-testid="sequence-dirty">有未保存改动</p>}
                <p className="text-[11.5px] text-[var(--wb-ink-2)]" data-testid="sequence-confirmed-state">
                  {confirmedReady ? "已保存，可导出" : dirty ? "未保存，保存后可导出" : "暂无已保存顺序"}
                </p>
                {savedNotice !== null && <p className="text-[11.5px] text-[var(--wb-ok)]" data-testid="sequence-saved-notice">{savedNotice}</p>}
                <details className="border-t border-dashed border-[var(--wb-hairline)] pt-1" data-testid="sequence-tech-details">
                  <summary className="text-[11px] text-[var(--wb-ink-3)] cursor-pointer">技术明细</summary>
                  <p className="text-[11px] font-mono text-[var(--wb-ink-3)] break-all mt-1" data-testid="sequence-confirmed-version">
                    顺序版本：{view?.sequenceFingerprint ?? "未保存"}
                  </p>
                </details>
              </section>

              {/* 导出预检与非阻塞导出（默认勾选跨平台交付包 + 直出 MP4） */}
              {renderExportSectionCard()}
            </div>
          </aside>
        )}
      </div>

      {/* 底部全宽横向双轨时间线（时间标尺 + 字幕轨 + 视频轨） */}
      {loadError === null && !loading && (
      <section className="prod-timeline-dock" data-testid="sequence-editor" ref={mainRef}>
        <div className="prod-tl-toolbar">
          <div className="flex items-center gap-2 min-w-0">
            <IconSequence size={14} className="text-[var(--wb-accent)] shrink-0" />
            <span className="text-[12px] font-semibold">时间线片段（{snapshot.usages.length} 段）</span>
            {view?.fileExists && (
              <span className="text-[11px] text-[var(--wb-ink-3)] hidden xl:inline">
                已保存 · {formatTimestamp(view.updatedAt ?? "", effectiveLocale)}
              </span>
            )}
            <div className={cn("prod-add-narrow items-center gap-1", narrow && "is-narrow")} data-testid="sequence-add-narrow">
              <label className="sr-only" htmlFor="sequence-add-narrow-select">添加镜头</label>
              <select
                className="wb-select h-7 w-28"
                data-testid="sequence-add-narrow-select"
                disabled={!canEdit || availableShots.length === 0}
                id="sequence-add-narrow-select"
                onChange={(e) => setNarrowShot(e.target.value)}
                value={narrowShot || availableShots[0]?.shotId || ""}
              >
                {availableShots.length === 0 ? <option value="">无</option> : availableShots.map((s) => <option key={s.shotId} value={s.shotId}>{s.displayName ?? s.shotId}</option>)}
              </select>
              <Button
                data-testid="sequence-add-narrow-button"
                disabled={!canEdit || availableShots.length === 0}
                onClick={() => {
                  const target = narrowShot || availableShots[0]?.shotId;
                  if (target) addShot(target);
                }}
                size="sm"
                variant="outline"
              >
                加入
              </Button>
            </div>
          </div>

          <div className="flex items-center gap-1.5 flex-wrap">
            {dirty && (
              <Button size="sm" variant="outline" disabled={isReadOnly || saveState !== "idle"} onClick={discardChanges} data-testid="sequence-discard">
                还原
              </Button>
            )}
            <Button variant="outline" size="sm" disabled={saveState !== "idle"} onClick={handleReloadSequence} data-testid="sequence-reload" title="从磁盘刷新顺序表">
              <RotateCcw size={12} />
              刷新
            </Button>
            <Button data-testid="add-subtitle-btn" disabled={!canEdit || liveSegmentsForPlayer.length === 0} onClick={addSubtitle} size="sm" variant="outline">
              <Subtitles size={12} />
              加字幕
            </Button>
            {liveResolvedSubtitles.obsolete.length > 0 && (
              <Button data-testid="toggle-obsolete-subtitles" onClick={() => setObsoleteOpen((v) => !v)} size="sm" variant="outline">
                待处理({liveResolvedSubtitles.obsolete.length})
              </Button>
            )}
            <button
              className="wb-btn-chip"
              disabled={!canEdit}
              onClick={cleanZeroDurationSubtitles}
              title="清理低于 0.2 秒的碎字幕"
              type="button"
            >
              清短字幕
            </button>
            <button
              aria-label="缩小时间线"
              className="btn btn-icon-sm"
              onClick={() => setTimelineZoom((z) => Math.max(0.7, Number((z - 0.15).toFixed(2))))}
              type="button"
            >
              <ZoomOut size={12} />
            </button>
            <button
              aria-label="放大时间线"
              className="btn btn-icon-sm"
              onClick={() => setTimelineZoom((z) => Math.min(1.8, Number((z + 0.15).toFixed(2))))}
              type="button"
            >
              <ZoomIn size={12} />
            </button>
          </div>
        </div>

        <div className="prod-tl-scroll">
          {/* 可点击时间标尺 */}
          <div
            className="prod-tl-ruler"
            onClick={(e) => {
              if (totalDurationSeconds <= 0) return;
              const rect = e.currentTarget.getBoundingClientRect();
              const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
              setPlayheadSeconds(Number((ratio * totalDurationSeconds).toFixed(3)));
            }}
            onKeyDown={(e) => {
              if (isImeComposing(e) || totalDurationSeconds <= 0) return;
              const step = e.shiftKey ? 5 : 1;
              if (e.key === "ArrowLeft") {
                e.preventDefault();
                setPlayheadSeconds(Math.max(0, Number((playheadSeconds - step).toFixed(3))));
              } else if (e.key === "ArrowRight") {
                e.preventDefault();
                setPlayheadSeconds(Math.min(totalDurationSeconds, Number((playheadSeconds + step).toFixed(3))));
              } else if (e.key === "Home") {
                e.preventDefault();
                setPlayheadSeconds(0);
              } else if (e.key === "End") {
                e.preventDefault();
                setPlayheadSeconds(Number(totalDurationSeconds.toFixed(3)));
              }
            }}
            role="slider"
            aria-label="时间标尺定位"
            aria-valuemax={Math.round(totalDurationSeconds)}
            aria-valuemin={0}
            aria-valuenow={Math.round(playheadSeconds)}
            tabIndex={0}
          >
            {timelineWindows.length === 0 ? (
              <span>00:00:00</span>
            ) : (
              timelineWindows.map((w) => (
                <span key={w.segment.usageId}>{formatTimecode(w.startSeconds, fps)}</span>
              ))
            )}
            <span className="ml-auto text-[var(--wb-accent)]">当前 {formatTimecode(playheadSeconds, fps)}</span>
          </div>

          {/* 双语字幕轨 */}
          <div className="prod-tl-lane" data-testid="subtitle-editor">
            <span className="prod-tl-lane-label">双语字幕</span>
            <div className="prod-tl-track-items">
              {liveResolvedSubtitles.active.length === 0 ? (
                <span className="text-[11px] text-[var(--wb-ink-3)] self-center">暂无字幕</span>
              ) : (
                <ul className="flex items-center gap-1.5" data-testid="active-subtitles-list">
                  {liveResolvedSubtitles.active.map((sub) => {
                    const hostSeg = sub.anchorUsageId
                      ? liveSegmentsForPlayer.find((s) => s.usageId === sub.anchorUsageId) ?? viewByUsageId.get(sub.anchorUsageId)
                      : undefined;
                    const maxClipSeconds = Math.max(MIN_CLIP_SECONDS, hostSeg?.selection.effectiveSeconds ?? 30);
                    return (
                      <SubtitleRowEditor
                        disabled={!canEdit}
                        fps={fps}
                        key={sub.id}
                        maxClipSeconds={maxClipSeconds}
                        onPatch={(patch) => patchSubtitle(sub.id, patch)}
                        onRemove={() => removeSubtitle(sub.id)}
                        onSelect={() => {
                          if (sub.resolvedAbsStart !== null) setPlayheadSeconds(sub.resolvedAbsStart);
                        }}
                        sub={sub}
                      />
                    );
                  })}
                </ul>
              )}
            </div>
          </div>

          {obsoleteOpen && liveResolvedSubtitles.obsolete.length > 0 && (
            <div className="prod-field-group" data-testid="obsolete-subtitles-drawer">
              <p className="text-[11px] font-medium text-[var(--wb-warn)]">待处理字幕</p>
              {liveResolvedSubtitles.obsolete.map((sub) => (
                <div className="flex flex-wrap items-center gap-2 text-[11px]" key={sub.id}>
                  <span className="truncate">{sub.primaryText || "（空字幕）"}</span>
                  <div className="ml-auto flex gap-1">
                    {liveSegmentsForPlayer[0] && (
                      <Button
                        data-testid={`reanchor-sub-${sub.id}`}
                        disabled={!canEdit}
                        onClick={() =>
                          patchSubtitle(sub.id, {
                            anchorUsageId: liveSegmentsForPlayer[0]!.usageId,
                            obsoleteReason: undefined,
                            offsetStart: 0,
                            offsetEnd: Math.max(MIN_CLIP_SECONDS, Math.min(2, liveSegmentsForPlayer[0]!.selection.effectiveSeconds ?? 2)),
                          })
                        }
                        size="sm"
                        variant="outline"
                      >
                        挂回首段
                      </Button>
                    )}
                    <Button disabled={!canEdit} onClick={() => removeSubtitle(sub.id)} size="sm" variant="outline">
                      <Trash2 size={11} />
                      清理
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* 成片视频轨（横向拖拽排序 + 裁切/拆分） */}
          <div
            className="prod-tl-lane prod-tl-lane--video"
            data-testid="sequence-dropzone"
            onDragOver={(e) => {
              if (canEdit && e.dataTransfer?.types.includes("application/x-avw-draft-video")) e.preventDefault();
            }}
            onDrop={(e) => {
              const rel = e.dataTransfer?.getData("application/x-avw-draft-video");
              if (rel && canEdit) {
                e.preventDefault();
                e.stopPropagation();
                addDraftVideo(rel);
              }
            }}
          >
            <span className="prod-tl-lane-label">视频主轨</span>
            <div className="prod-tl-track-items">
              {snapshot.usages.length === 0 ? (
                <p className="text-[11.5px] text-[var(--wb-ink-3)] self-center px-2" data-testid="sequence-empty">
                  暂无片段
                </p>
              ) : (
                <ul className="flex items-stretch gap-1.5" data-testid="sequence-rows">
                  {snapshot.usages.map((usage, index) => {
                    const live = liveSegmentsForPlayer[index]!;
                    const win = timelineWindows[index];
                    const isSelected = selectedUsage?.usageId === usage.usageId;
                    const isMissingClip = live.selection.status === "missing" && usage.clipType === "video";
                    const cardMinWidth = Math.round(Math.max(158, Math.min(340, (win?.durationSeconds ?? 2) * 44 * timelineZoom)));
                    return (
                      <li
                        className={`prod-tl-clip ${isSelected ? "is-selected" : ""} ${isMissingClip ? "is-missing" : ""} ${live.recalculationBlocked ? "is-blocked" : ""}`}
                        data-missing={isMissingClip ? "true" : undefined}
                        data-shot-id={usage.shotId}
                        data-testid="sequence-row"
                        data-usage-id={usage.usageId}
                        draggable={canEdit}
                        key={usage.usageId}
                        onClick={() => {
                          setSelectedUsageId(usage.usageId);
                          if (win) setPlayheadSeconds(win.startSeconds);
                        }}
                        onDragEnd={() => setDragUsageIdx(null)}
                        onDragOver={(e) => {
                          if (dragUsageIdx !== null) e.preventDefault();
                        }}
                        onDragStart={() => setDragUsageIdx(index)}
                        onDrop={() => {
                          if (dragUsageIdx !== null) {
                            reorderUsage(dragUsageIdx, index);
                            setDragUsageIdx(null);
                          }
                        }}
                        style={{ minInlineSize: `${cardMinWidth}px` }}
                        tabIndex={-1}
                      >
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="text-[11px] font-mono text-[var(--wb-ink-3)]">{index + 1}.</span>
                          <span className="text-[12px] font-medium truncate">{displayNameOf(usage.shotId, usage.draftRelativePath)}</span>
                          <SelectionBadge clipType={usage.clipType} status={live.selection.status} />
                          {viewByUsageId.get(usage.usageId) === undefined && viewByShotId.get(usage.shotId) === undefined && (
                            <Badge variant="outline" data-testid="segment-new">新增</Badge>
                          )}
                          {live.recalculationBlocked && <Badge variant="destructive" data-testid="segment-recalc-blocked">长度阻断</Badge>}
                        </div>

                        {live.recalculation !== null && (
                          <p className="text-[11px] text-[var(--wb-warn)] truncate" data-testid="segment-recalc-alert">
                            {live.recalculation.message}
                          </p>
                        )}

                        <p className="text-[11px] text-[var(--wb-ink-2)] truncate" data-testid="segment-selection-info">
                          {usage.draftRelativePath
                            ? `${usage.draftRelativePath} · ${live.selection.effectiveSeconds?.toFixed(1) ?? "?"}s`
                            : isMissingClip
                              ? "缺素材"
                              : `${live.selection.fileName ?? live.stillImage.fileName ?? "—"} · ${live.selection.effectiveSeconds?.toFixed(1) ?? "?"}s`}
                        </p>

                        <div className="flex flex-wrap items-center gap-1 text-[11px]" onClick={(e) => e.stopPropagation()}>
                          <label className="flex items-center gap-0.5">
                            <span>入</span>
                            <Input
                              aria-label="入点秒数"
                              className="h-6 w-[4.5rem] px-1.5 text-[11px] tabular-nums"
                              data-testid="segment-trim-start"
                              disabled={!canEdit}
                              min={0}
                              onChange={(e) => patchUsage(usage.usageId, { trimStart: e.target.value })}
                              placeholder="0"
                              step={0.1}
                              type="number"
                              value={usage.trimStart}
                            />
                          </label>
                          <label className="flex items-center gap-0.5">
                            <span>出</span>
                            <Input
                              aria-label="出点秒数"
                              className="h-6 w-[4.5rem] px-1.5 text-[11px] tabular-nums"
                              data-testid="segment-trim-end"
                              disabled={!canEdit}
                              min={0}
                              onChange={(e) => patchUsage(usage.usageId, { trimEnd: e.target.value })}
                              step={0.1}
                              type="number"
                              value={usage.trimEnd}
                            />
                          </label>
                          <select
                            aria-label="片段类型"
                            className="wb-select h-6 w-20 text-[11px]"
                            data-testid="segment-clip-type"
                            disabled={!canEdit}
                            onChange={(e) => patchUsage(usage.usageId, { clipType: e.target.value as SequenceClipType })}
                            value={usage.clipType}
                          >
                            <option value="video">视频</option>
                            <option value="placeholder_still">暂代静图</option>
                            <option value="intentional_still">刻意静图</option>
                            <option value="missing_placeholder">缺位占位</option>
                          </select>
                          <label className="flex items-center gap-0.5">
                            <input
                              checked={usage.audioEnabled}
                              data-testid="segment-audio-enabled"
                              disabled={!canEdit}
                              onChange={(e) => patchUsage(usage.usageId, { audioEnabled: e.target.checked })}
                              type="checkbox"
                            />
                            <span>音</span>
                          </label>
                          <select
                            aria-label="画幅适配"
                            className="wb-select h-6 w-16 text-[11px]"
                            disabled={!canEdit}
                            onChange={(e) => patchUsage(usage.usageId, { fitModeOverride: (e.target.value || null) as SequenceFitMode | null })}
                            value={usage.fitModeOverride ?? ""}
                          >
                            <option value="">全局</option>
                            <option value="contain">留边</option>
                            <option value="cover">铺满</option>
                          </select>
                          {(live.selection.status === "missing" || live.selection.status === "unreviewed") && usage.clipType === "video" && !usage.draftRelativePath && (
                            <Button data-testid="segment-review" onClick={() => navigate("review", { shot: usage.shotId })} size="sm" variant="outline">
                              <ExternalLink aria-hidden size={11} />
                              {live.selection.status === "missing" ? "去选材" : "去审核"}
                            </Button>
                          )}
                          <Button aria-label="上移" data-testid="segment-up" disabled={!canEdit || index === 0} onClick={() => moveUsage(index, -1)} size="icon" variant="ghost">
                            <IconArrowUp size={11} />
                          </Button>
                          <Button aria-label="下移" data-testid="segment-down" disabled={!canEdit || index === snapshot.usages.length - 1} onClick={() => moveUsage(index, 1)} size="icon" variant="ghost">
                            <IconArrowDown size={11} />
                          </Button>
                          <Button data-testid="segment-split" disabled={!canEdit} onClick={() => splitUsage(usage.usageId)} size="sm" variant="outline">
                            <Scissors size={11} />
                            拆分
                          </Button>
                          <Button data-testid="segment-remove" disabled={!canEdit} onClick={() => removeUsage(usage.usageId)} size="sm" variant="ghost">
                            <Trash2 size={11} />
                            删除
                          </Button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
        </div>
      </section>
      )}
        </div>
      )}

      {roughCutDisableConfirm && (
        <div
          className="wb-modal-backdrop"
          onMouseDown={(e) => {
            if (!roughCutConfigExternallyDisabled && saveState !== "saving" && e.target === e.currentTarget) setRoughCutDisableConfirm(false);
          }}
        >
          <FocusTrapDialog
            className="wb-dialog w-full max-w-md p-5"
            label="关闭内置粗剪确认"
            onClose={() => {
              if (!roughCutConfigExternallyDisabled && saveState !== "saving") setRoughCutDisableConfirm(false);
            }}
            testId="roughcut-disable-dialog"
          >
          <div className="space-y-3">
            <h2 className="text-body-md font-medium">时间线有未保存改动</h2>
            <p className="text-body-sm text-ink-secondary">
              {roughCutConfigExternallyDisabled
                ? draftInvalid
                  ? "项目配置已关闭内置粗剪，且当前片段入出点有误，请放弃草稿以同步切换。"
                  : "项目配置已关闭内置粗剪，请选择保存草稿并切换或放弃草稿并切换。"
                : draftInvalid
                  ? "当前片段入出点有误，切换前需先修正或放弃改动"
                  : "切换前是否保存当前顺序？"}
            </p>
            {saveError !== null && (
              <p className="text-body-sm text-[var(--wb-danger)]" data-testid="roughcut-disable-save-error" role="alert">
                {saveError.message ? `${saveError.title}：${saveError.message}` : saveError.title}
              </p>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              {!roughCutConfigExternallyDisabled && (
                <Button data-testid="roughcut-disable-cancel" disabled={saveState === "saving"} onClick={() => setRoughCutDisableConfirm(false)} size="sm" variant="outline">
                  留在此页
                </Button>
              )}
              <Button
                data-testid="roughcut-disable-discard"
                disabled={saveState === "saving"}
                onClick={() => {
                  undoStackRef.current = [];
                  redoStackRef.current = [];
                  syncHistoryFlags();
                  discardChanges();
                  setRoughCutDisableConfirm(false);
                  if (roughCutConfigExternallyDisabled) {
                    setRoughCutConfigExternallyDisabled(false);
                    setRoughCutEnabled(false);
                    void reloadEdlChecklist();
                  } else {
                    void commitRoughCutMode(false);
                  }
                }}
                size="sm"
                variant="destructive"
              >
                {roughCutConfigExternallyDisabled ? "放弃草稿并切换" : "不保存"}
              </Button>
              <Button
                data-testid="roughcut-disable-save"
                disabled={isReadOnly || draftInvalid || saveState === "saving"}
                onClick={() => {
                  void commitSave(snapshot).then((ok) => {
                    if (!ok) return;
                    setRoughCutDisableConfirm(false);
                    if (roughCutConfigExternallyDisabled) {
                      setRoughCutConfigExternallyDisabled(false);
                      setRoughCutEnabled(false);
                      void reloadEdlChecklist();
                    } else {
                      void commitRoughCutMode(false);
                    }
                  });
                }}
                size="sm"
                variant="default"
              >
                {roughCutConfigExternallyDisabled ? "保存草稿并切换" : "保存离开"}
              </Button>
            </div>
          </div>
          </FocusTrapDialog>
        </div>
      )}

      {reloadConfirm && (
        <div
          className="wb-modal-backdrop"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setReloadConfirm(false);
          }}
        >
          <FocusTrapDialog
            className="wb-dialog w-full max-w-md p-5"
            label="确认刷新顺序表"
            onClose={() => setReloadConfirm(false)}
            testId="sequence-reload-dialog"
          >
            <div className="space-y-3">
              <h2 className="text-body-md font-medium">确认刷新？</h2>
              <p className="text-body-sm text-ink-secondary">
                将丢弃未保存的改动
              </p>
              <div className="flex flex-wrap justify-end gap-2">
                <Button data-testid="sequence-reload-cancel" onClick={() => setReloadConfirm(false)} size="sm" variant="outline">
                  取消
                </Button>
                <Button data-testid="sequence-reload-confirm" onClick={confirmReloadFromDisk} size="sm" variant="destructive">
                  刷新
                </Button>
              </div>
            </div>
          </FocusTrapDialog>
        </div>
      )}

      {leaveConfirm !== null && (
        <div
          className="wb-modal-backdrop"
          onMouseDown={(e) => {
            if (saveState !== "saving" && e.target === e.currentTarget) setLeaveConfirm(null);
          }}
        >
          <FocusTrapDialog
            className="wb-dialog w-full max-w-md p-5"
            label="未保存的改动"
            onClose={() => { if (saveState !== "saving") setLeaveConfirm(null); }}
            testId="sequence-leave-dialog"
          >
          <div className="space-y-3">
            <h2 className="text-body-md font-medium">有未保存改动</h2>
            <p className="text-body-sm text-ink-secondary">
              {draftInvalid
                ? "片段入出点有误（时长需 ≥ 0.2 秒），尚未保存"
                : "离开前是否保存当前改动？"}
            </p>
            {saveError !== null && (
              <p className="text-body-sm text-[var(--wb-danger)]" data-testid="sequence-leave-save-error" role="alert">
                {saveError.message ? `${saveError.title}：${saveError.message}` : saveError.title}
              </p>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <Button data-testid="sequence-leave-stay" disabled={saveState === "saving"} onClick={() => setLeaveConfirm(null)} size="sm" variant="outline">
                留在此页
              </Button>
              <Button
                data-testid="sequence-leave-discard"
                disabled={saveState === "saving"}
                onClick={() => {
                  allowLeaveRef.current = true;
                  undoStackRef.current = [];
                  redoStackRef.current = [];
                  syncHistoryFlags();
                  discardChanges();
                  const proceed = leaveConfirm.proceed;
                  setLeaveConfirm(null);
                  proceed();
                }}
                size="sm"
                variant="destructive"
              >
                不保存
              </Button>
              <Button
                data-testid="sequence-leave-save"
                disabled={isReadOnly || draftInvalid || saveState === "saving"}
                onClick={() => {
                  void commitSave(snapshot).then((ok) => {
                    if (!ok) return;
                    allowLeaveRef.current = true;
                    const proceed = leaveConfirm.proceed;
                    setLeaveConfirm(null);
                    proceed();
                  });
                }}
                size="sm"
                variant="default"
              >
                保存离开
              </Button>
            </div>
          </div>
          </FocusTrapDialog>
        </div>
      )}
    </div>
  );
}
