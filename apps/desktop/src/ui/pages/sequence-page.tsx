// Step 6 成片时间线 v2（#/production / #/delivery）：
// - 1:1 对齐暗房四区工作台 + 底部全宽横向双轨时间线（08-第6步成片-dark.png）；
// - 双 <video> A/B 预卷 + rVFC 24fps 时间码播放器（Standby 强制静音，严格零转场）；
// - 默认导出跨平台交付包 + 直出成片 MP4（剪映草稿可选），缺视频绝不阻断导出；
// - 统一 60 步撤销重做（Ctrl+Z / Ctrl+Y）、防抖自动保存 + 状态圆点 + 导航防丢守卫。
import {
  ArrowLeft,
  ArrowRight,
  Clapperboard,
  ClipboardCheck,
  Eraser,
  ExternalLink,
  Film,
  LayoutGrid,
  Lock,
  Music,
  PanelLeft,
  PanelRight,
  Plus,
  Redo2,
  RotateCcw,
  Save,
  Scissors,
  Send,
  Subtitles,
  Trash2,
  Undo2,
  Volume2,
  VolumeX,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { IconBranch, IconExport, IconSequence } from "../components/icons.js";
import { FocusTrapDialog } from "../components/focus-trap-dialog.js";
import { ExternalHandoffButton } from "../components/workspace/external-handoff-button.js";
import { StagePips } from "../components/stage-pips.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Input } from "../components/ui/input.js";
import { ApiError, desktopClient, type RecheckView } from "../lib/api-client.js";
import {
  deliveryClient,
  type AudioTrackExtensionItemStored,
  type AudioTrackKind,
  type AudioTracksExtensionStored,
  type EdlChecklistItem,
  type EdlChecklistView,
  type ExportPreflightReport,
  type ProjectAudioAssetItem,
  type SequenceAudioTrackAvailability,
  type SequenceAudioTrackView,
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
import { useLocale, useT } from "../lib/i18n.js";
import { UserText } from "../components/user-text.js";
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
import { AudioClipInspector } from "./delivery/audio-clip-inspector.js";
import {
  createDefaultAudioLaneState,
  resolveAudioTrackWindow,
  type AudioLaneControlState,
  type AudioMixerTrackInput,
} from "./delivery/audio-mixer.js";
import { AudioTracksPanel, computeTimelineClipWidthPx, type LiveAudioTrackItem } from "./delivery/audio-tracks-panel.js";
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
  audioTracks: AudioTrackExtensionItemStored[];
}

function normalizeAudioTrackItem(track: AudioTrackExtensionItemStored): AudioTrackExtensionItemStored {
  return {
    id: track.id,
    kind: track.kind,
    ...(track.relativePath !== undefined ? { relativePath: track.relativePath } : {}),
    startSeconds: track.startSeconds,
    ...(track.endSeconds !== undefined ? { endSeconds: track.endSeconds } : {}),
    ...(track.trimStartSeconds !== undefined ? { trimStartSeconds: track.trimStartSeconds } : {}),
    ...(track.sourceDurationSeconds !== undefined ? { sourceDurationSeconds: track.sourceDurationSeconds } : {}),
    ...(track.volume !== undefined ? { volume: track.volume } : {}),
    ...(track.muted !== undefined ? { muted: track.muted } : {}),
    ...(track.fadeInSeconds !== undefined ? { fadeInSeconds: track.fadeInSeconds } : {}),
    ...(track.fadeOutSeconds !== undefined ? { fadeOutSeconds: track.fadeOutSeconds } : {}),
    ...(track.loop !== undefined ? { loop: track.loop } : {}),
    ...(track.label !== undefined ? { label: track.label } : {}),
  };
}

function isAudioTrackValid(track: AudioTrackExtensionItemStored): boolean {
  if (!track.id || !/^[a-zA-Z0-9_-]{1,120}$/u.test(track.id)) return false;
  if (!Number.isFinite(track.startSeconds) || track.startSeconds < 0) return false;
  if (track.endSeconds !== undefined && (!Number.isFinite(track.endSeconds) || track.endSeconds < track.startSeconds)) {
    return false;
  }
  if (track.trimStartSeconds !== undefined && (!Number.isFinite(track.trimStartSeconds) || track.trimStartSeconds < 0)) {
    return false;
  }
  if (track.volume !== undefined && (!Number.isFinite(track.volume) || track.volume < 0 || track.volume > 2)) {
    return false;
  }
  if (
    track.fadeInSeconds !== undefined &&
    (!Number.isFinite(track.fadeInSeconds) || track.fadeInSeconds < 0 || track.fadeInSeconds > 30)
  ) {
    return false;
  }
  if (
    track.fadeOutSeconds !== undefined &&
    (!Number.isFinite(track.fadeOutSeconds) || track.fadeOutSeconds < 0 || track.fadeOutSeconds > 30)
  ) {
    return false;
  }
  return true;
}

function resolveVideoSourceDuration(
  draft: DraftUsage,
  activeView: SequenceTableView | null,
): number | null {
  if (draft.clipType !== "video") return null;
  const segments = activeView?.usages ?? activeView?.segments ?? [];
  const seg = segments.find((item) => item.usageId === draft.usageId) ?? segments.find((item) => item.shotId === draft.shotId);
  const dur = seg?.selection.durationSeconds ?? draft.availableDurationSnapshot ?? null;
  return dur !== null && Number.isFinite(dur) && dur > 0 ? dur : null;
}

function isSnapshotInvalid(
  snap: EditorSnapshot,
  fps: number,
  activeView: SequenceTableView | null = null,
): boolean {
  return (
    snap.usages.some((u) => toPutUsage(u, fps, resolveVideoSourceDuration(u, activeView)) === null) ||
    snap.audioTracks.some((a) => !isAudioTrackValid(a))
  );
}

async function readFileAsBase64(file: File): Promise<string> {
  if (typeof file.arrayBuffer === "function") {
    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    let binary = "";
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
      binary += String.fromCharCode(...slice);
    }
    return btoa(binary);
  }
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const text = typeof reader.result === "string" ? reader.result : "";
      const commaIdx = text.indexOf(",");
      resolve(commaIdx >= 0 ? text.slice(commaIdx + 1) : text);
    };
    reader.onerror = () => reject(reader.error ?? new Error("file-read-failed"));
    reader.readAsDataURL(file);
  });
}

function inferAudioLaneFromFileName(fileName: string): AudioTrackKind {
  const lower = fileName.toLowerCase();
  if (lower.includes("bgm") || lower.includes("music") || lower.includes("配乐")) return "bgm";
  if (lower.includes("sfx") || lower.includes("fx") || lower.includes("音效")) return "sfx";
  return "dubbing";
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

function toPutUsage(
  draft: DraftUsage,
  fps: number,
  sourceDurationSeconds?: number | null,
): SequenceUsagePutPayload | null {
  const startRaw = draft.trimStart.trim().length === 0 ? 0 : Number(draft.trimStart);
  const endRaw = draft.trimEnd.trim().length === 0 ? null : Number(draft.trimEnd);
  if (!Number.isFinite(startRaw) || startRaw < 0 || (endRaw !== null && (!Number.isFinite(endRaw) || endRaw < 0))) {
    return null;
  }
  const safeFps = fps > 0 ? fps : 24;
  const start = quantizeFrame(startRaw, safeFps);
  let end = endRaw === null ? null : quantizeFrame(endRaw, safeFps);
  if (
    draft.clipType === "video" &&
    sourceDurationSeconds !== undefined &&
    sourceDurationSeconds !== null &&
    Number.isFinite(sourceDurationSeconds) &&
    sourceDurationSeconds > 0
  ) {
    if (start + MIN_CLIP_SECONDS - 1e-6 > sourceDurationSeconds) {
      return null;
    }
    if (endRaw !== null && endRaw > sourceDurationSeconds + 1e-4) {
      return null;
    }
    if (end !== null && end > sourceDurationSeconds) {
      end = Number((Math.floor(sourceDurationSeconds * safeFps) / safeFps).toFixed(4));
    }
    if (end === null && sourceDurationSeconds - start + 1e-6 < MIN_CLIP_SECONDS) {
      return null;
    }
  }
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

function isValidSubtitleAnchor(seg: SequenceSegmentView): boolean {
  if (seg.recalculationBlocked) return false;
  if (seg.clipType === "video") {
    if (seg.selection.status === "missing" || seg.selection.durationSeconds === null) return false;
    return seg.selection.effectiveSeconds !== null && seg.selection.effectiveSeconds > 0;
  }
  const validDuration =
    seg.selection.effectiveSeconds ??
    (seg.trimEndSeconds !== null
      ? Math.max(0, seg.trimEndSeconds - seg.trimStartSeconds)
      : seg.clipType === "missing_placeholder"
        ? 2
        : 3);
  return validDuration > 0;
}

export function SubtitleClipInspector({
  sub,
  fps,
  maxClipSeconds,
  anchorBadgeText,
  disabled = false,
  onPatch,
  onRemove,
  onCloseSelection,
}: {
  sub: SequenceTableView["subtitles"][number];
  fps: number;
  maxClipSeconds: number;
  anchorBadgeText: string | null;
  disabled?: boolean;
  onPatch: (patch: Partial<SequenceSubtitlePutPayload>) => void;
  onRemove: () => void;
  onCloseSelection: () => void;
}) {
  const { t } = useT();
  const [startDraft, setStartDraft] = useState(() => String(sub.offsetStart));
  const [endDraft, setEndDraft] = useState(() => String(sub.offsetEnd));
  const editingStartRef = useRef(false);
  const editingEndRef = useRef(false);
  const dirtyStartRef = useRef(false);
  const dirtyEndRef = useRef(false);

  useEffect(() => {
    editingStartRef.current = false;
    editingEndRef.current = false;
    dirtyStartRef.current = false;
    dirtyEndRef.current = false;
    setStartDraft(String(sub.offsetStart));
    setEndDraft(String(sub.offsetEnd));
  }, [sub.id]);

  useEffect(() => {
    if (!editingStartRef.current) {
      dirtyStartRef.current = false;
      setStartDraft(String(sub.offsetStart));
    }
  }, [sub.offsetStart]);

  useEffect(() => {
    if (!editingEndRef.current) {
      dirtyEndRef.current = false;
      setEndDraft(String(sub.offsetEnd));
    }
  }, [sub.offsetEnd]);

  const commitStart = (raw: string, forceClampEnd: boolean) => {
    if (disabled) return;
    if (forceClampEnd && !dirtyStartRef.current) {
      setStartDraft(String(sub.offsetStart));
      return;
    }
    if (forceClampEnd) dirtyStartRef.current = false;
    const parsed = Number(raw);
    if (raw.trim() === "" || !Number.isFinite(parsed)) {
      if (forceClampEnd) setStartDraft(String(sub.offsetStart));
      return;
    }
    const clampedStart = Math.max(0, Math.min(Math.max(0, maxClipSeconds - MIN_CLIP_SECONDS), quantizeFrame(parsed, fps)));
    if (sub.offsetEnd - clampedStart + 1e-6 >= MIN_CLIP_SECONDS) {
      if (Math.abs(clampedStart - sub.offsetStart) > 1e-4) {
        onPatch({ offsetStart: clampedStart });
      }
      if (forceClampEnd) setStartDraft(String(clampedStart));
    } else if (forceClampEnd) {
      const shiftedEnd = Math.min(maxClipSeconds, quantizeFrame(clampedStart + MIN_CLIP_SECONDS, fps));
      const finalStart = Math.max(0, Math.min(clampedStart, shiftedEnd - MIN_CLIP_SECONDS));
      const finalEnd = Math.max(finalStart + MIN_CLIP_SECONDS, shiftedEnd);
      if (Math.abs(finalStart - sub.offsetStart) > 1e-4 || Math.abs(finalEnd - sub.offsetEnd) > 1e-4) {
        onPatch({ offsetStart: finalStart, offsetEnd: finalEnd });
      }
      setStartDraft(String(finalStart));
      setEndDraft(String(finalEnd));
    }
  };

  const commitEnd = (raw: string, forceClamp: boolean) => {
    if (disabled) return;
    if (forceClamp && !dirtyEndRef.current) {
      setEndDraft(String(sub.offsetEnd));
      return;
    }
    if (forceClamp) dirtyEndRef.current = false;
    const parsed = Number(raw);
    if (raw.trim() === "" || !Number.isFinite(parsed)) {
      if (forceClamp) setEndDraft(String(sub.offsetEnd));
      return;
    }
    const maxAllowedEnd = Math.max(MIN_CLIP_SECONDS, quantizeFrame(maxClipSeconds, fps));
    const minAllowed = quantizeFrame(sub.offsetStart + MIN_CLIP_SECONDS, fps);
    if (minAllowed <= maxAllowedEnd + 1e-6) {
      if (parsed + 1e-6 >= minAllowed) {
        const clampedEnd = Math.min(maxAllowedEnd, quantizeFrame(parsed, fps));
        const finalEnd = Math.max(minAllowed, clampedEnd);
        if (Math.abs(finalEnd - sub.offsetEnd) > 1e-4) {
          onPatch({ offsetEnd: finalEnd });
        }
        if (forceClamp) setEndDraft(String(finalEnd));
      } else if (forceClamp) {
        if (Math.abs(minAllowed - sub.offsetEnd) > 1e-4) {
          onPatch({ offsetEnd: minAllowed });
        }
        setEndDraft(String(minAllowed));
      }
      return;
    }
    // 宿主片段被缩短导致原起点 + 0.2s 已超出 maxClipSeconds：联动把起止点一起夹紧在 [0, maxAllowedEnd]
    const finalEnd = Math.min(maxAllowedEnd, Math.max(MIN_CLIP_SECONDS, quantizeFrame(parsed, fps)));
    const finalStart = Math.max(0, quantizeFrame(finalEnd - MIN_CLIP_SECONDS, fps));
    if (forceClamp || parsed + 1e-6 >= MIN_CLIP_SECONDS) {
      if (Math.abs(finalStart - sub.offsetStart) > 1e-4 || Math.abs(finalEnd - sub.offsetEnd) > 1e-4) {
        onPatch({ offsetStart: finalStart, offsetEnd: finalEnd });
      }
      if (forceClamp) {
        setStartDraft(String(finalStart));
        setEndDraft(String(finalEnd));
      }
    }
  };

  return (
    <div className="prod-field-group prod-subtitle-inspector" data-testid="subtitle-inspector">
      <div className="prod-shot-card-top">
        <div className="flex items-center gap-1.5 min-w-0">
          <span aria-hidden className="prod-sub-dot" />
          <span className="text-[12px] font-semibold truncate">{t("字幕属性")}</span>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {anchorBadgeText && (
            <Badge className="max-w-32 truncate" data-testid="subtitle-inspector-anchor" title={anchorBadgeText} variant="secondary">
              {anchorBadgeText}
            </Badge>
          )}
          <button
            aria-label={t("返回视频片段属性")}
            className="prod-icon-btn prod-icon-btn--sm"
            data-testid="subtitle-inspector-back-video"
            onClick={onCloseSelection}
            title={t("返回视频片段属性")}
            type="button"
          >
            <Film aria-hidden size={14} />
          </button>
        </div>
      </div>

      {/* 主字幕 */}
      <label className="flex flex-col gap-1 text-[11px]">
        <span className="text-[var(--wb-ink-2)]">{t("主字幕")}</span>
        <Input
          aria-label={t("主字幕文本")}
          className="wb-input h-7 px-2 text-[12px]"
          data-testid="subtitle-primary-input"
          disabled={disabled}
          onChange={(e) => onPatch({ primaryText: e.target.value })}
          value={sub.primaryText}
        />
      </label>

      {/* 副语言字幕 */}
      <label className="flex flex-col gap-1 text-[11px]">
        <span className="text-[var(--wb-ink-2)]">{t("副语言字幕")}</span>
        <Input
          aria-label={t("副语言字幕")}
          className="wb-input h-7 px-2 text-[12px]"
          data-testid="subtitle-secondary-input"
          disabled={disabled}
          onChange={(e) => onPatch({ secondaryText: e.target.value })}
          placeholder={t("副译文")}
          value={sub.secondaryText}
        />
      </label>

      {/* 说话人 */}
      <label className="flex flex-col gap-1 text-[11px]">
        <span className="text-[var(--wb-ink-2)]">{t("说话人")}</span>
        <Input
          aria-label={t("说话人")}
          className="wb-input h-7 px-2 text-[12px]"
          data-testid="subtitle-speaker-input"
          disabled={disabled}
          onChange={(e) => onPatch({ speaker: e.target.value })}
          placeholder={t("说话人")}
          value={sub.speaker}
        />
      </label>

      {/* 片段内起止时间（双列对齐基线 + 等宽时间码） */}
      <div className="prod-video-timing-grid text-[11px]">
        <div className="prod-audio-timing-field">
          <div className="prod-audio-timing-head">
            <label className="prod-audio-timing-label" htmlFor="subtitle-inspector-start">
              {t("片段内起点(s)")}
            </label>
            <code className="prod-audio-timing-tc" data-testid="subtitle-inspector-start-tc">
              {formatTimecode(sub.resolvedAbsStart ?? sub.offsetStart, fps)}
            </code>
          </div>
          <Input
            aria-label={t("片段内起点秒数")}
            className="wb-input h-7 px-2 text-[12px] tabular-nums"
            data-testid="subtitle-start-input"
            disabled={disabled}
            id="subtitle-inspector-start"
            min={0}
            onBlur={(e) => {
              editingStartRef.current = false;
              commitStart(e.target.value, true);
            }}
            onChange={(e) => {
              editingStartRef.current = true;
              dirtyStartRef.current = true;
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
        </div>
        <div className="prod-audio-timing-field">
          <div className="prod-audio-timing-head">
            <label className="prod-audio-timing-label" htmlFor="subtitle-inspector-end">
              {t("片段内终点(s)")}
            </label>
            <code className="prod-audio-timing-tc" data-testid="subtitle-inspector-end-tc">
              {formatTimecode(sub.resolvedAbsEnd ?? sub.offsetEnd, fps)}
            </code>
          </div>
          <Input
            aria-label={t("片段内终点秒数")}
            className="wb-input h-7 px-2 text-[12px] tabular-nums"
            data-testid="subtitle-end-input"
            disabled={disabled}
            id="subtitle-inspector-end"
            min={0.2}
            onBlur={(e) => {
              editingEndRef.current = false;
              commitEnd(e.target.value, true);
            }}
            onChange={(e) => {
              editingEndRef.current = true;
              dirtyEndRef.current = true;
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
        </div>
      </div>

      {/* 字幕动作区（无框图标条） */}
      <div className="prod-inspector-actions justify-end">
        <button
          aria-label={t("删除字幕")}
          className="prod-icon-btn prod-icon-btn--md is-danger"
          data-testid="subtitle-inspector-delete"
          disabled={disabled}
          onClick={onRemove}
          title={t("删除字幕")}
          type="button"
        >
          <Trash2 aria-hidden size={15} />
        </button>
      </div>
    </div>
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
  const { t } = useT();
  const writeMode = useWriteMode();
  const isReadOnly = writeMode === "readonly";
  const [summaryRefreshTick, setSummaryRefreshTick] = useState(0);
  const [view, setView] = useState<SequenceTableView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<ErrorView | null>(null);

  const [snapshot, setSnapshot] = useState<EditorSnapshot>({ usages: [], subtitles: [], audioTracks: [] });
  const [confirmedJson, setConfirmedJson] = useState<string>("");
  const [hydratedRoot, setHydratedRoot] = useState<string | null>(null);
  const [audioAssets, setAudioAssets] = useState<ProjectAudioAssetItem[]>([]);
  const [audioAssetsLoaded, setAudioAssetsLoaded] = useState(false);
  const [selectedAudioId, setSelectedAudioId] = useState<string | null>(null);
  const [selectedSubtitleId, setSelectedSubtitleId] = useState<string | null>(null);
  const [audioLaneState, setAudioLaneState] = useState<AudioLaneControlState>(() => createDefaultAudioLaneState());
  const [audioImportBusy, setAudioImportBusy] = useState(false);
  const [audioImportError, setAudioImportError] = useState<string | null>(null);
  const audioImportBusyRef = useRef(false);
  const audioFileInputRef = useRef<HTMLInputElement | null>(null);
  const pendingAudioImportRef = useRef<{ kind: AudioTrackKind; replaceTrackId?: string } | null>(null);

  const undoStackRef = useRef<EditorSnapshot[]>([]);
  const redoStackRef = useRef<EditorSnapshot[]>([]);
  const [historyMeta, setHistoryMeta] = useState({ canUndo: false, canRedo: false });

  const [saveState, setSaveState] = useState<"idle" | "saving">("idle");
  const [saveError, setSaveError] = useState<ErrorView | null>(null);
  const [draftInvalid, setDraftInvalid] = useState(false);
  const [savedNotice, setSavedNotice] = useState<{ count: number; updatedAt: string } | null>(null);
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
  const rulerWrapRef = useRef<HTMLDivElement | null>(null);
  const subTrackWrapRef = useRef<HTMLDivElement | null>(null);
  const videoTrackWrapRef = useRef<HTMLDivElement | null>(null);
  const audioTrackWrapRefs = useRef<Partial<Record<AudioTrackKind, HTMLDivElement | null>>>({});
  const syncingScrollRef = useRef(false);
  const inspectorRef = useRef<HTMLElement | null>(null);
  const exportSectionRef = useRef<HTMLDivElement | null>(null);
  const [narrowShot, setNarrowShot] = useState("");
  const pendingAsyncAudioRef = useRef<Array<{ asset: ProjectAudioAssetItem; kind: AudioTrackKind; replaceTrackId?: string }>>([]);
  const [pendingAudioTick, setPendingAudioTick] = useState(0);
  const isReadOnlyRef = useRef(isReadOnly);
  isReadOnlyRef.current = isReadOnly;
  const loadingRef = useRef(loading);
  loadingRef.current = loading;
  const hasViewRef = useRef(view !== null);
  hasViewRef.current = view !== null;
  const latestViewRef = useRef<SequenceTableView | null>(view);
  latestViewRef.current = view;
  const localEditRevRef = useRef(0);
  const pendingFollowUpSaveRef = useRef(false);
  const commitSaveRef = useRef<(target: EditorSnapshot) => Promise<boolean>>(async () => false);
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const playheadSecondsRef = useRef(playheadSeconds);
  playheadSecondsRef.current = playheadSeconds;
  const totalDurationSecondsRef = useRef(0);

  const registerAudioTrackWrapRef = useCallback((kind: AudioTrackKind, el: HTMLDivElement | null) => {
    audioTrackWrapRefs.current[kind] = el;
  }, []);

  const syncTimelineScroll = useCallback((source: HTMLElement) => {
    if (syncingScrollRef.current) return;
    const nextLeft = source.scrollLeft;
    syncingScrollRef.current = true;
    try {
      const targets: Array<HTMLDivElement | null | undefined> = [
        rulerWrapRef.current,
        subTrackWrapRef.current,
        videoTrackWrapRef.current,
        audioTrackWrapRefs.current.dubbing,
        audioTrackWrapRefs.current.bgm,
        audioTrackWrapRefs.current.sfx,
      ];
      for (const el of targets) {
        if (!el || el === source) continue;
        if (Math.abs(el.scrollLeft - nextLeft) > 0.5) {
          el.scrollLeft = nextLeft;
        }
      }
    } finally {
      syncingScrollRef.current = false;
    }
  }, []);

  const fps = view?.fps ?? 24;
  const fpsRef = useRef(fps);
  fpsRef.current = fps;
  const aspectRatio = view?.aspectRatio ?? "16:9";

  useEffect(() => {
    if (loading || loadError !== null) return;
    if (params.view === "delivery") {
      if (roughCutEnabled) {
        if (narrow) {
          setBinDrawerOpen(false);
          setInspectorDrawerOpen(true);
        } else {
          setInspectorCollapsed(false);
        }
      }
      let flashTimer: number | null = null;
      const rafId = window.requestAnimationFrame(() => {
        const section = exportSectionRef.current;
        if (section === null) return;
        section.scrollIntoView?.({ block: "center" });
        section.classList.add("focus-flash");
        flashTimer = window.setTimeout(() => section.classList.remove("focus-flash"), 2400);
      });
      return () => {
        window.cancelAnimationFrame(rafId);
        if (flashTimer !== null) window.clearTimeout(flashTimer);
      };
    }
    if (params.view === "preview" && roughCutEnabled) {
      const rafId = window.requestAnimationFrame(() => {
        const player = pageRef.current?.querySelector<HTMLElement>('[data-testid="ab-video-player"]');
        if (!player) return;
        player.scrollIntoView?.({ block: "center" });
        const focusTarget = player.querySelector<HTMLElement>('[data-testid="player-play-toggle"]') ?? player;
        focusTarget.focus?.();
      });
      return () => window.cancelAnimationFrame(rafId);
    }
  }, [params.view, loading, loadError, roughCutEnabled, narrow]);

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
      const hasAudioTracks = (data.audioTracksExtension?.tracks?.length ?? 0) > 0;
      const audioAssetItems = hasAudioTracks
        ? await deliveryClient.listAudioAssets().then(
            (res) => res,
            () => [] as ProjectAudioAssetItem[],
          )
        : [];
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
      const sourceAudioTracks = (data.audioTracksExtension?.tracks ?? []).map(normalizeAudioTrackItem);
      const confirmed: EditorSnapshot = {
        usages: sourceUsages,
        subtitles: sourceSubs,
        audioTracks: sourceAudioTracks,
      };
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
            audioTracks: confirmed.audioTracks,
          };
        } else if ("usages" in stashedRaw && Array.isArray((stashedRaw as EditorSnapshot).usages)) {
          const parsedStash = stashedRaw as Partial<EditorSnapshot>;
          initial = {
            usages: parsedStash.usages ?? confirmed.usages,
            subtitles: Array.isArray(parsedStash.subtitles) ? parsedStash.subtitles : confirmed.subtitles,
            audioTracks: Array.isArray(parsedStash.audioTracks)
              ? parsedStash.audioTracks.map(normalizeAudioTrackItem)
              : confirmed.audioTracks,
          };
        }
      }

      latestViewRef.current = data;
      snapshotRef.current = initial;
      localEditRevRef.current = 0;
      pendingFollowUpSaveRef.current = false;
      setView(data);
      setAudioAssets(audioAssetItems);
      setAudioAssetsLoaded(hasAudioTracks);
      setConfirmedJson(confirmedStr);
      setSnapshot(initial);
      setDraftInvalid(isSnapshotInvalid(initial, data.fps ?? 24, data));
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
    localEditRevRef.current = 0;
    pendingFollowUpSaveRef.current = false;
    latestViewRef.current = null;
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
    setSnapshot({ usages: [], subtitles: [], audioTracks: [] });
    setConfirmedJson("");
    setSelectedUsageId(null);
    setSelectedAudioId(null);
    setSelectedSubtitleId(null);
    setAudioAssets([]);
    setAudioAssetsLoaded(false);
    setAudioLaneState(createDefaultAudioLaneState());
    audioImportBusyRef.current = false;
    pendingAudioImportRef.current = null;
    pendingAsyncAudioRef.current = [];
    setAudioImportBusy(false);
    setAudioImportError(null);
    setNarrowShot("");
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
  const canEdit = !isReadOnly && !loading && view !== null;
  const canSaveNow = canEdit && dirty && !draftInvalid && saveState === "idle";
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
    (
      target: EditorSnapshot,
    ): {
      usages: SequenceUsagePutPayload[];
      subtitles: SequenceSubtitlePutPayload[];
      audioTracksExtension: AudioTracksExtensionStored;
    } | null => {
      const activeView = latestViewRef.current;
      const usages: SequenceUsagePutPayload[] = [];
      for (const item of target.usages) {
        const parsed = toPutUsage(item, fps, resolveVideoSourceDuration(item, activeView));
        if (parsed === null) return null;
        usages.push(parsed);
      }
      for (const track of target.audioTracks) {
        if (!isAudioTrackValid(track)) return null;
      }
      return {
        usages,
        subtitles: target.subtitles,
        audioTracksExtension: { tracks: target.audioTracks.map(normalizeAudioTrackItem) },
      };
    },
    [fps],
  );

  const commitSave = useCallback(
    async (target: EditorSnapshot): Promise<boolean> => {
      const activeView = latestViewRef.current;
      if (isReadOnlyRef.current || activeView === null || savingRef.current) {
        if (savingRef.current && !isReadOnlyRef.current && activeView !== null) {
          pendingFollowUpSaveRef.current = true;
        }
        return false;
      }
      const payload = buildPayload(target);
      if (payload === null) {
        setDraftInvalid(true);
        return false;
      }
      setDraftInvalid(false);
      const root = projectRootRef.current;
      const targetSnapshotJson = JSON.stringify(target);
      const sentRev = localEditRevRef.current;
      savingRef.current = true;
      pendingFollowUpSaveRef.current = false;
      setSaveState("saving");
      setSaveError(null);
      let shouldFollowUp = false;
      try {
        const data = await deliveryClient.putSequenceV2({
          usages: payload.usages,
          subtitles: payload.subtitles,
          audioTracksExtension: payload.audioTracksExtension,
          expectedSequenceFingerprint: activeView.sequenceFingerprint ?? null,
        });
        if (!mountedRef.current || root !== projectRootRef.current) return false;
        failedSnapshotJsonRef.current = null;
        const savedSnap: EditorSnapshot = {
          usages: (data.usages ?? data.segments).map(draftUsageOf),
          subtitles: [...(data.subtitles ?? []), ...(data.obsoleteSubtitles ?? [])].map(subtitlePutOf),
          audioTracks: (data.audioTracksExtension?.tracks ?? []).map(normalizeAudioTrackItem),
        };
        const savedSnapJson = JSON.stringify(savedSnap);
        latestViewRef.current = data;
        setView(data);
        setConfirmedJson(savedSnapJson);
        if (localEditRevRef.current === sentRev) {
          clearHotExitStash(`sequence:${root}`);
          setStashRestored(false);
          snapshotRef.current = savedSnap;
          setSnapshot(savedSnap);
          setSavedNotice({ count: savedSnap.usages.length, updatedAt: data.updatedAt ?? new Date().toISOString() });
        } else {
          // 保存请求在途期间收到新的本地编辑：保留较新草稿，并用最新 sequenceFingerprint 自动排队续存。
          shouldFollowUp = true;
        }
        return true;
      } catch (error: unknown) {
        if (!mountedRef.current || root !== projectRootRef.current) return false;
        failedSnapshotJsonRef.current = targetSnapshotJson;
        pendingFollowUpSaveRef.current = false;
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
          if (mountedRef.current) {
            setSaveState("idle");
            if (
              (shouldFollowUp || pendingFollowUpSaveRef.current) &&
              !externalConflictActiveRef.current &&
              !isReadOnlyRef.current &&
              latestViewRef.current !== null
            ) {
              pendingFollowUpSaveRef.current = false;
              const latestSnap = snapshotRef.current;
              const latestSnapJson = JSON.stringify(latestSnap);
              if (failedSnapshotJsonRef.current !== latestSnapJson && buildPayload(latestSnap) !== null) {
                void Promise.resolve().then(() => {
                  if (
                    !mountedRef.current ||
                    root !== projectRootRef.current ||
                    savingRef.current ||
                    externalConflictActiveRef.current
                  ) {
                    return;
                  }
                  void commitSaveRef.current(snapshotRef.current);
                });
              }
            }
          }
        }
      }
    },
    [buildPayload],
  );
  commitSaveRef.current = commitSave;

  const externalSync = useExternalWorkspaceSync({
    projectRoot: summary?.projectRoot ?? "",
    isDirty: () => dirtyRef.current || draftInvalidRef.current,
    isBusy: () => loading || saveState !== "idle",
    matchesEvent: (event) =>
      eventMatchesWorkspacePaths(event, {
        categories: ["config", "media"],
        relPathPrefixes: ["06_执行计划/", "05_视频生成/", "03_分镜与镜头/", "assets/library/audio/"],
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
      localEditRevRef.current += 1;
      setSnapshot((prev) => {
        const next = updater(prev);
        snapshotRef.current = next;
        undoStackRef.current = [...undoStackRef.current.slice(-(MAX_UNDO_HISTORY - 1)), prev];
        redoStackRef.current = [];
        syncHistoryFlags();
        setDraftInvalid(isSnapshotInvalid(next, fps, latestViewRef.current));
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
    localEditRevRef.current += 1;
    const previous = undoStackRef.current[undoStackRef.current.length - 1]!;
    undoStackRef.current = undoStackRef.current.slice(0, -1);
    setSnapshot((curr) => {
      snapshotRef.current = previous;
      redoStackRef.current = [...redoStackRef.current.slice(-(MAX_UNDO_HISTORY - 1)), curr];
      syncHistoryFlags();
      setDraftInvalid(isSnapshotInvalid(previous, fps, latestViewRef.current));
      return previous;
    });
  }, [canEdit, fps, syncHistoryFlags]);

  const redo = useCallback(() => {
    if (!canEdit || redoStackRef.current.length === 0) return;
    failedSnapshotJsonRef.current = null;
    setSaveError(null);
    localEditRevRef.current += 1;
    const next = redoStackRef.current[redoStackRef.current.length - 1]!;
    redoStackRef.current = redoStackRef.current.slice(0, -1);
    setSnapshot((curr) => {
      snapshotRef.current = next;
      undoStackRef.current = [...undoStackRef.current.slice(-(MAX_UNDO_HISTORY - 1)), curr];
      syncHistoryFlags();
      setDraftInvalid(isSnapshotInvalid(next, fps, latestViewRef.current));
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
    const windowById = new Map<string, (typeof windows)[number]>();
    for (const w of windows) {
      if (!w.segment.recalculationBlocked && w.durationSeconds > 0) {
        windowById.set(w.segment.usageId, w);
      }
    }
    const active = [];
    const obsolete = [];
    for (const sub of snapshot.subtitles) {
      if (sub.anchorUsageId === null || sub.obsoleteReason !== undefined) {
        obsolete.push({ ...sub, absStart: null, absEnd: null, resolvedAbsStart: null, resolvedAbsEnd: null });
        continue;
      }
      const win = windowById.get(sub.anchorUsageId);
      if (!win) {
        obsolete.push({
          ...sub,
          absStart: null,
          absEnd: null,
          resolvedAbsStart: null,
          resolvedAbsEnd: null,
          obsoleteReason: "deleted-clip" as const,
        });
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

  useEffect(() => {
    if (selectedSubtitleId !== null && !liveResolvedSubtitles.active.some((sub) => sub.id === selectedSubtitleId)) {
      setSelectedSubtitleId(null);
    }
  }, [liveResolvedSubtitles.active, selectedSubtitleId]);

  const runPreflightNow = useCallback(async () => {
    const root = projectRootRef.current;
    const seq = ++preflightSeqRef.current;
    setPreflightLoading(true);
    setPreflightError(null);
    try {
      const report = await deliveryClient.preflightExport({
        routes: routeSelection.routes,
        missingStrategy: routeSelection.missingStrategy,
        burnSubtitles: routeSelection.burnSubtitles,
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
  }, [routeSelection.burnSubtitles, routeSelection.ffmpegPath, routeSelection.missingStrategy, routeSelection.routes]);

  useEffect(() => {
    if (loading || view === null || !view.sequenceFingerprint || dirty) return;
    const timer = window.setTimeout(() => {
      void runPreflightNow();
    }, 250);
    return () => window.clearTimeout(timer);
  }, [loading, view, dirty, runPreflightNow]);

  useEffect(() => {
    if (selectedAudioId === null || audioAssetsLoaded || loading || view === null) return;
    const root = projectRootRef.current;
    let cancelled = false;
    void deliveryClient
      .listAudioAssets()
      .then((items) => {
        if (cancelled || root !== projectRootRef.current) return;
        setAudioAssets(items);
        setAudioAssetsLoaded(true);
      })
      .catch(() => {
        if (cancelled || root !== projectRootRef.current) return;
        setAudioAssetsLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [audioAssetsLoaded, loading, selectedAudioId, view]);

  const applyAudioAssetEditLive = useCallback(
    (items: Array<{ asset: ProjectAudioAssetItem; kind: AudioTrackKind; replaceTrackId?: string }>) => {
      if (items.length === 0) return;
      if (isReadOnlyRef.current || loadingRef.current || !hasViewRef.current) return;
      const activeFps = fpsRef.current;
      const activePlayhead = playheadSecondsRef.current;
      const activeTotalDur = totalDurationSecondsRef.current;
      let lastSelectId: string | null = null;
      const createdByIndex: string[] = items.map((entry, idx) =>
        entry.replaceTrackId !== undefined
          ? entry.replaceTrackId
          : `audio_${entry.kind}_${Date.now().toString(36)}_${idx.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      );
      const existingIds = new Set(snapshotRef.current.audioTracks.map((t) => t.id));

      for (let i = 0; i < items.length; i += 1) {
        const entry = items[i]!;
        if (entry.replaceTrackId === undefined || existingIds.has(entry.replaceTrackId)) {
          lastSelectId = createdByIndex[i]!;
        }
      }

      setAudioAssets((prev) => {
        let next = prev;
        for (const entry of items) {
          next = [entry.asset, ...next.filter((it) => it.relativePath !== entry.asset.relativePath)];
        }
        return next;
      });
      failedSnapshotJsonRef.current = null;
      setSaveError(null);
      if (lastSelectId !== null) {
        localEditRevRef.current += 1;
      }
      setSnapshot((prev) => {
        let nextAudioTracks = [...prev.audioTracks];
        let mutated = false;
        for (let i = 0; i < items.length; i += 1) {
          const { asset, kind, replaceTrackId } = items[i]!;
          if (replaceTrackId !== undefined) {
            const exists = nextAudioTracks.some((item) => item.id === replaceTrackId);
            if (!exists) continue;
            mutated = true;
            nextAudioTracks = nextAudioTracks.map((item) => {
              if (item.id !== replaceTrackId) return item;
              const baseStart = item.startSeconds;
              const hasValidDur = asset.durationSeconds !== null && asset.durationSeconds > 0;
              const nextDur = hasValidDur
                ? asset.durationSeconds!
                : Math.max(MIN_CLIP_SECONDS, (item.endSeconds ?? baseStart + 3) - baseStart);
              const nextEnd = item.loop
                ? (item.endSeconds ?? quantizeFrame(baseStart + nextDur, activeFps))
                : quantizeFrame(baseStart + nextDur, activeFps);
              const updated: AudioTrackExtensionItemStored = {
                ...item,
                relativePath: asset.relativePath,
                endSeconds: Math.max(quantizeFrame(baseStart + MIN_CLIP_SECONDS, activeFps), nextEnd),
                trimStartSeconds: 0,
                label: item.label?.trim() ? item.label : asset.fileName.replace(/\.[^.]+$/u, ""),
              };
              if (hasValidDur) {
                updated.sourceDurationSeconds = asset.durationSeconds!;
              } else {
                delete updated.sourceDurationSeconds;
              }
              return updated;
            });
            continue;
          }

          mutated = true;
          const newId = createdByIndex[i]!;
          const startSeconds = kind === "bgm" ? 0 : quantizeFrame(Math.max(0, activePlayhead), activeFps);
          const sourceDur = asset.durationSeconds !== null && asset.durationSeconds > 0 ? asset.durationSeconds : null;
          const defaultDuration =
            kind === "bgm" && activeTotalDur > 0
              ? Math.max(MIN_CLIP_SECONDS, activeTotalDur)
              : Math.max(MIN_CLIP_SECONDS, sourceDur ?? 3);
          const endSeconds = quantizeFrame(startSeconds + defaultDuration, activeFps);
          const shouldLoop = kind === "bgm" && sourceDur !== null && sourceDur + 0.05 < defaultDuration;
          nextAudioTracks.push({
            id: newId,
            kind,
            relativePath: asset.relativePath,
            startSeconds,
            endSeconds,
            trimStartSeconds: 0,
            ...(sourceDur !== null ? { sourceDurationSeconds: sourceDur } : {}),
            volume: kind === "bgm" ? 0.35 : 1,
            muted: false,
            fadeInSeconds: kind === "bgm" ? 0.5 : 0,
            fadeOutSeconds: kind === "bgm" ? 0.8 : 0,
            loop: shouldLoop,
            label: asset.fileName.replace(/\.[^.]+$/u, ""),
          });
        }
        if (!mutated) return prev;
        const nextSnap: EditorSnapshot = { ...prev, audioTracks: nextAudioTracks };
        snapshotRef.current = nextSnap;
        undoStackRef.current = [...undoStackRef.current.slice(-(MAX_UNDO_HISTORY - 1)), prev];
        redoStackRef.current = [];
        syncHistoryFlags();
        setDraftInvalid(isSnapshotInvalid(nextSnap, activeFps, latestViewRef.current));
        setSavedNotice(null);
        return nextSnap;
      });
      if (lastSelectId !== null) {
        setSelectedAudioId(lastSelectId);
        setSelectedSubtitleId(null);
      }
    },
    [syncHistoryFlags],
  );

  useEffect(() => {
    if (isReadOnly || loading || view === null) return;
    if (pendingAsyncAudioRef.current.length === 0) return;
    const queued = pendingAsyncAudioRef.current.splice(0);
    applyAudioAssetEditLive(queued);
  }, [applyAudioAssetEditLive, isReadOnly, loading, pendingAudioTick, view]);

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
    const movingId = snapshot.usages[index]?.usageId ?? null;
    applyEdit((prev) => {
      const next = [...prev.usages];
      const [row] = next.splice(index, 1);
      next.splice(target, 0, row!);
      return { ...prev, usages: next };
    });
    if (movingId) {
      setSelectedUsageId(movingId);
      setSelectedAudioId(null);
      setSelectedSubtitleId(null);
    }
  };

  /** 删段同时将绑定该片段的字幕安全转入待处置抽屉（彻底杜绝 0 秒飘字）。 */
  const removeUsage = (usageId: string): void => {
    if (
      selectedSubtitleId !== null &&
      snapshot.subtitles.some((sub) => sub.id === selectedSubtitleId && sub.anchorUsageId === usageId)
    ) {
      setSelectedSubtitleId(null);
    }
    applyEdit((prev) => ({
      ...prev,
      usages: prev.usages.filter((u) => u.usageId !== usageId),
      subtitles: prev.subtitles.map((sub) =>
        sub.anchorUsageId === usageId
          ? { ...sub, anchorUsageId: null, absStart: null, absEnd: null, obsoleteReason: "deleted-clip" }
          : sub,
      ),
    }));
    if (selectedUsageId === usageId) {
      setSelectedUsageId(null);
    }
  };

  /** 中点拆分片段并同步重算锚定字幕，绝不产生 < 0.2s 碎片、越界区间或留空出点白增静图时长。 */
  const splitUsage = (usageId: string): void => {
    const targetUsage = snapshot.usages.find((u) => u.usageId === usageId);
    const targetMaxEnd = targetUsage ? resolveVideoSourceDuration(targetUsage, latestViewRef.current) : null;
    if (!targetUsage || toPutUsage(targetUsage, fps, targetMaxEnd) === null) return;
    const segView = liveSegmentsForPlayer.find((s) => s.usageId === usageId);
    const totalDur = segView?.selection.effectiveSeconds ?? (segView?.clipType === "missing_placeholder" ? 2 : 3);
    if (!Number.isFinite(totalDur) || totalDur + 1e-6 < MIN_CLIP_SECONDS * 2) return;

    applyEdit((prev) => {
      const idx = prev.usages.findIndex((u) => u.usageId === usageId);
      if (idx < 0) return prev;
      const orig = prev.usages[idx]!;
      const origMaxEnd = resolveVideoSourceDuration(orig, latestViewRef.current);
      if (toPutUsage(orig, fps, origMaxEnd) === null) return prev;
      const startSec = orig.trimStart.trim() ? Number(orig.trimStart) : 0;
      const endSec = orig.trimEnd.trim()
        ? Number(orig.trimEnd)
        : origMaxEnd !== null
          ? origMaxEnd
          : quantizeFrame(startSec + totalDur, fps);
      if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || endSec <= startSec) return prev;
      if (origMaxEnd !== null && endSec > origMaxEnd + 1e-4) return prev;
      if (endSec - startSec + 1e-6 < MIN_CLIP_SECONDS * 2) return prev;
      const splitOffset = quantizeFrame((endSec - startSec) / 2, fps);
      if (splitOffset + 1e-6 < MIN_CLIP_SECONDS || endSec - startSec - splitOffset + 1e-6 < MIN_CLIP_SECONDS) return prev;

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
      return { ...prev, usages: nextUsages, subtitles: nextSubs };
    });
  };

  const patchUsage = (usageId: string, patch: Partial<DraftUsage>): void => {
    applyEdit((prev) => ({
      ...prev,
      usages: prev.usages.map((u) => (u.usageId === usageId ? { ...u, ...patch } : u)),
    }));
  };

  const addSubtitle = (): void => {
    if (!canEdit) return;
    const selectedCandidate = liveSegmentsForPlayer.find((s) => s.usageId === selectedUsageId);
    const anchorUsage =
      selectedCandidate !== undefined && isValidSubtitleAnchor(selectedCandidate)
        ? selectedCandidate
        : liveSegmentsForPlayer.find(isValidSubtitleAnchor);
    if (!anchorUsage) return;
    const anchorWindow = timelineWindows.find((w) => w.segment.usageId === anchorUsage.usageId) ?? null;
    const maxDur = anchorWindow?.durationSeconds ?? anchorUsage.selection.effectiveSeconds ?? 2;
    const defaultDur = Math.max(MIN_CLIP_SECONDS, Math.min(2, maxDur));
    const existingOnAnchor = snapshot.subtitles.filter(
      (s) => s.anchorUsageId === anchorUsage.usageId && s.obsoleteReason === undefined,
    );
    let nextOffsetStart = 0;
    const playheadInAnchor =
      anchorWindow !== null &&
      playheadSeconds >= anchorWindow.startSeconds - 1e-4 &&
      playheadSeconds <= anchorWindow.endSeconds - MIN_CLIP_SECONDS + 1e-4;
    if (playheadInAnchor) {
      const candidateStart = quantizeFrame(Math.max(0, playheadSeconds - anchorWindow.startSeconds), fps);
      const overlapsExisting = existingOnAnchor.some(
        (s) => candidateStart >= s.offsetStart - 1e-4 && candidateStart < s.offsetEnd - 1e-4,
      );
      if (!overlapsExisting) {
        nextOffsetStart = candidateStart;
      } else {
        const lastEnd = existingOnAnchor.reduce((max, s) => Math.max(max, s.offsetEnd), 0);
        nextOffsetStart = lastEnd + MIN_CLIP_SECONDS <= maxDur + 1e-6 ? quantizeFrame(lastEnd, fps) : 0;
      }
    } else if (existingOnAnchor.length > 0) {
      const lastEnd = existingOnAnchor.reduce((max, s) => Math.max(max, s.offsetEnd), 0);
      nextOffsetStart = lastEnd + MIN_CLIP_SECONDS <= maxDur + 1e-6 ? quantizeFrame(lastEnd, fps) : 0;
    }
    const nextOffsetEnd = quantizeFrame(Math.min(maxDur, nextOffsetStart + defaultDur), fps);
    const resolvedEnd = Math.max(nextOffsetStart + Math.min(MIN_CLIP_SECONDS, maxDur), nextOffsetEnd);
    const usedCurrentIds = new Set(snapshot.subtitles.map((s) => s.id));
    const newSubId = uniqueSubtitleId(`sub-${Date.now().toString(36)}`, usedCurrentIds);
    applyEdit((prev) => {
      const usedSubIds = new Set(prev.subtitles.map((s) => s.id));
      const resolvedId = usedSubIds.has(newSubId) ? uniqueSubtitleId(newSubId, usedSubIds) : newSubId;
      return {
        ...prev,
        subtitles: [
          ...prev.subtitles,
          {
            id: resolvedId,
            primaryText: "新对白字幕",
            secondaryText: "",
            speaker: "",
            anchorUsageId: anchorUsage.usageId,
            offsetStart: nextOffsetStart,
            offsetEnd: resolvedEnd,
            absStart: null,
            absEnd: null,
          },
        ],
      };
    });
    setSelectedSubtitleId(newSubId);
    setSelectedAudioId(null);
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
    if (selectedSubtitleId === id) {
      setSelectedSubtitleId(null);
    }
  };

  const exportTask = exportTrackedTask;
  const exportInFlight = exportStarting || (exportTask !== null && exportTask.state !== "finished");
  const preflightBlocked = preflightLoading || preflightError !== null || (preflight !== null && !preflight.canProceed);

  const startExport = (): void => {
    if (
      isReadOnly ||
      dirty ||
      !view?.sequenceFingerprint ||
      saveState !== "idle" ||
      loading ||
      preflightBlocked ||
      exportStartingRef.current ||
      (exportTask !== null && exportTask.state !== "finished")
    ) {
      return;
    }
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
      audioTracks: (view.audioTracksExtension?.tracks ?? []).map(normalizeAudioTrackItem),
    };
    localEditRevRef.current += 1;
    snapshotRef.current = reset;
    setSnapshot(reset);
    setSelectedAudioId(null);
    setSelectedSubtitleId(null);
    setDraftInvalid(false);
    setSavedNotice(null);
  };

  const confirmedReady = !loading && saveState === "idle" && !dirty && view?.sequenceFingerprint != null;
  const exportBlocked =
    isReadOnly ||
    loading ||
    snapshot.usages.length === 0 ||
    dirty ||
    !view?.sequenceFingerprint ||
    saveState !== "idle" ||
    exportInFlight ||
    preflightBlocked;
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
  totalDurationSecondsRef.current = totalDurationSeconds;
  const firstValidSubtitleAnchor = liveSegmentsForPlayer.find(isValidSubtitleAnchor) ?? null;
  const hasValidSubtitleAnchor = firstValidSubtitleAnchor !== null;
  const timelinePixelsPerSecond = Math.round(44 * timelineZoom);

  const viewAudioById = new Map<string, SequenceAudioTrackView>();
  const viewAudioByRelPath = new Map<string, SequenceAudioTrackView>();
  for (const audioView of view?.audioTracks ?? []) {
    viewAudioById.set(audioView.id, audioView);
    if (audioView.relativePath !== null && !viewAudioByRelPath.has(audioView.relativePath)) {
      viewAudioByRelPath.set(audioView.relativePath, audioView);
    }
  }
  const audioAssetByRelPath = new Map<string, ProjectAudioAssetItem>();
  for (const asset of audioAssets) {
    audioAssetByRelPath.set(asset.relativePath, asset);
  }

  const liveAudioTracks: LiveAudioTrackItem[] = snapshot.audioTracks.map((track) => {
    const baseView = viewAudioById.get(track.id);
    const sameRel = baseView !== undefined && baseView.relativePath === (track.relativePath ?? null);
    const matchedRelView = !sameRel && track.relativePath ? viewAudioByRelPath.get(track.relativePath) : undefined;
    const effectiveView = sameRel ? baseView : matchedRelView;
    const libAsset = track.relativePath ? audioAssetByRelPath.get(track.relativePath) : undefined;
    const sourceDurationSeconds =
      track.sourceDurationSeconds ??
      libAsset?.durationSeconds ??
      effectiveView?.sourceDurationSeconds ??
      null;
    const availability: SequenceAudioTrackAvailability = !track.relativePath
      ? "unbound"
      : effectiveView !== undefined
        ? effectiveView.availability
        : "ready";
    const resolvedWin = resolveAudioTrackWindow(
      {
        startSeconds: track.startSeconds,
        endSeconds: track.endSeconds ?? (sameRel ? baseView.endSeconds : null),
        trimStartSeconds: track.trimStartSeconds ?? 0,
        sourceDurationSeconds,
      },
      totalDurationSeconds,
    );
    const fallbackLabel =
      track.label?.trim() ||
      (sameRel && baseView.label ? baseView.label : "") ||
      (track.relativePath ? (track.relativePath.split("/").pop()?.replace(/\.[^.]+$/u, "") ?? track.id) : track.id);
    return {
      track,
      label: fallbackLabel,
      availability,
      sourceDurationSeconds,
      resolvedStartSeconds: resolvedWin.startSeconds,
      resolvedEndSeconds: Math.max(resolvedWin.startSeconds + MIN_CLIP_SECONDS, resolvedWin.endSeconds),
      effectiveDurationSeconds: Math.max(MIN_CLIP_SECONDS, resolvedWin.durationSeconds),
      issueMessage: effectiveView?.issueMessage ?? (availability === "unbound" ? t("尚未绑定音频文件") : null),
    };
  });

  const mixerAudioTracks: AudioMixerTrackInput[] = liveAudioTracks.map((item) => ({
    id: item.track.id,
    kind: item.track.kind,
    sourcePath: item.track.relativePath ?? null,
    startSeconds: item.resolvedStartSeconds,
    endSeconds: item.resolvedEndSeconds,
    trimStartSeconds: item.track.trimStartSeconds ?? 0,
    sourceDurationSeconds: item.sourceDurationSeconds,
    volume: item.track.volume ?? 1,
    muted: item.track.muted === true,
    fadeInSeconds: item.track.fadeInSeconds ?? 0,
    fadeOutSeconds: item.track.fadeOutSeconds ?? 0,
    loop: item.track.loop === true,
    available: item.availability === "ready",
  }));

  const selectedAudioItem = selectedAudioId !== null
    ? (liveAudioTracks.find((item) => item.track.id === selectedAudioId) ?? null)
    : null;
  const selectedSubtitleItem = selectedSubtitleId !== null
    ? (liveResolvedSubtitles.active.find((item) => item.id === selectedSubtitleId) ?? null)
    : null;
  const selectedSubtitleHostIndex = selectedSubtitleItem?.anchorUsageId
    ? liveSegmentsForPlayer.findIndex((s) => s.usageId === selectedSubtitleItem.anchorUsageId)
    : -1;
  const selectedSubtitleHostSeg =
    selectedSubtitleHostIndex >= 0
      ? liveSegmentsForPlayer[selectedSubtitleHostIndex]
      : selectedSubtitleItem?.anchorUsageId
        ? viewByUsageId.get(selectedSubtitleItem.anchorUsageId)
        : undefined;
  const selectedSubtitleHostWindow = selectedSubtitleHostSeg
    ? (timelineWindows.find((w) => w.segment.usageId === selectedSubtitleHostSeg.usageId) ?? null)
    : null;
  const selectedSubtitleMaxClipSeconds = Math.max(
    MIN_CLIP_SECONDS,
    selectedSubtitleHostWindow?.durationSeconds ??
      selectedSubtitleHostSeg?.selection.effectiveSeconds ??
      (selectedSubtitleHostSeg?.clipType === "missing_placeholder" ? 2 : 3),
  );
  const selectedSubtitleAnchorBadge =
    selectedSubtitleHostSeg !== undefined
      ? `${selectedSubtitleHostIndex >= 0 ? `#${selectedSubtitleHostIndex + 1} ` : ""}${displayNameOf(selectedSubtitleHostSeg.shotId, selectedSubtitleHostSeg.draftRelativePath)}`
      : null;
  const selectedUsage = snapshot.usages.find((u) => u.usageId === selectedUsageId) ?? snapshot.usages[0] ?? null;
  const selectedUsageIndex = selectedUsage
    ? snapshot.usages.findIndex((u) => u.usageId === selectedUsage.usageId)
    : -1;
  const selectedLive = selectedUsageIndex >= 0 ? (liveSegmentsForPlayer[selectedUsageIndex] ?? null) : null;

  const safeTimelinePps = Math.max(16, timelinePixelsPerSecond);
  const timelineScaleDurationSeconds = (() => {
    let maxEnd = Math.max(1, Number.isFinite(totalDurationSeconds) ? totalDurationSeconds : 0);
    for (const item of liveAudioTracks) {
      if (item.resolvedEndSeconds > maxEnd) maxEnd = item.resolvedEndSeconds;
    }
    return maxEnd;
  })();
  const timelineTrackWidthPx = Math.max(
    480,
    Math.round(timelineScaleDurationSeconds * safeTimelinePps),
  );
  const packedActiveSubtitles = (() => {
    const items = liveResolvedSubtitles.active.map((sub) => {
      const absStart = sub.resolvedAbsStart ?? 0;
      const absEnd = sub.resolvedAbsEnd ?? absStart + MIN_CLIP_SECONDS;
      const leftPx = Math.round(absStart * safeTimelinePps);
      const widthPx = Math.max(
        24,
        Math.round(Math.max(MIN_CLIP_SECONDS, absEnd - absStart) * safeTimelinePps),
      );
      return { sub, absStart, absEnd, leftPx, widthPx, row: 0 };
    });
    items.sort((a, b) => a.leftPx - b.leftPx || a.absEnd - b.absEnd);
    const rowRightEdges: number[] = [];
    for (const item of items) {
      let placedRow = -1;
      for (let r = 0; r < rowRightEdges.length; r += 1) {
        if (rowRightEdges[r]! <= item.leftPx) {
          placedRow = r;
          break;
        }
      }
      if (placedRow < 0) {
        placedRow = rowRightEdges.length;
        rowRightEdges.push(item.leftPx + item.widthPx + 2);
      } else {
        rowRightEdges[placedRow] = item.leftPx + item.widthPx + 2;
      }
      item.row = placedRow;
    }
    return {
      items,
      rowCount: Math.max(1, rowRightEdges.length),
    };
  })();
  const timelinePlayheadLeftPx = Math.max(
    0,
    Math.min(timelineTrackWidthPx, Math.round(playheadSeconds * safeTimelinePps)),
  );
  const rulerMajorStep = safeTimelinePps >= 56 ? 1 : safeTimelinePps >= 30 ? 2 : 5;
  const rulerMinorStep = timelineScaleDurationSeconds > 240 ? rulerMajorStep : Math.max(1, Math.floor(rulerMajorStep / 2));
  const rulerTicks: Array<{ sec: number; major: boolean }> = [];
  const rulerMaxSec = Math.ceil(timelineScaleDurationSeconds);
  for (let s = 0; s <= rulerMaxSec; s += rulerMinorStep) {
    rulerTicks.push({ sec: s, major: s % rulerMajorStep === 0 });
  }

  const selectedTrimStartNum = selectedUsage && selectedUsage.trimStart.trim() !== "" ? Number(selectedUsage.trimStart) : 0;
  const selectedTrimStartSafe = Number.isFinite(selectedTrimStartNum) && selectedTrimStartNum >= 0 ? selectedTrimStartNum : 0;
  const selectedTrimEndParsed = selectedUsage && selectedUsage.trimEnd.trim() !== "" ? Number(selectedUsage.trimEnd) : null;
  const selectedTrimEndSafe =
    selectedTrimEndParsed !== null && Number.isFinite(selectedTrimEndParsed) && selectedTrimEndParsed >= 0
      ? selectedTrimEndParsed
      : selectedLive !== null && (selectedLive.selection.effectiveSeconds !== null || selectedLive.selection.durationSeconds !== null)
        ? selectedTrimStartSafe + (selectedLive.selection.effectiveSeconds ?? selectedLive.selection.durationSeconds ?? 0)
        : null;

  const nextAudioTrackId = (kind: AudioTrackKind) =>
    `audio_${kind}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

  const addAudioFromAsset = (
    asset: ProjectAudioAssetItem,
    kind: AudioTrackKind,
    replaceTrackId?: string,
  ): void => {
    if (isReadOnlyRef.current) {
      setAudioImportError(t("导入音频失败"));
      return;
    }
    if (loadingRef.current || !hasViewRef.current) {
      setAudioAssets((prev) => [asset, ...prev.filter((item) => item.relativePath !== asset.relativePath)]);
      pendingAsyncAudioRef.current.push({
        asset,
        kind,
        ...(replaceTrackId !== undefined ? { replaceTrackId } : {}),
      });
      setPendingAudioTick((n) => n + 1);
      return;
    }
    applyAudioAssetEditLive([{ asset, kind, ...(replaceTrackId !== undefined ? { replaceTrackId } : {}) }]);
  };

  const handleImportAudio = async (target: { kind: AudioTrackKind; replaceTrackId?: string }): Promise<void> => {
    if (isReadOnlyRef.current || loadingRef.current || !hasViewRef.current || audioImportBusyRef.current) return;
    setAudioImportError(null);
    const desktopBridge = typeof window !== "undefined" ? window.desktop : undefined;
    if (desktopBridge !== undefined && typeof desktopBridge.selectFiles === "function") {
      const root = projectRootRef.current;
      audioImportBusyRef.current = true;
      setAudioImportBusy(true);
      try {
        const picked = await desktopBridge.selectFiles({
          title: t("选择音频文件"),
          multiple: false,
          filters: [{ name: t("音频文件"), extensions: ["mp3", "wav", "m4a", "aac", "ogg", "flac"] }],
        });
        if (!mountedRef.current || root !== projectRootRef.current) return;
        if (!Array.isArray(picked) || picked.length === 0 || !picked[0]) return;
        const imported = await deliveryClient.importAudioAsset({ sourcePath: picked[0] });
        if (!mountedRef.current || root !== projectRootRef.current) return;
        addAudioFromAsset(imported.asset, target.kind, target.replaceTrackId);
      } catch (error: unknown) {
        if (!mountedRef.current || root !== projectRootRef.current) return;
        setAudioImportError(error instanceof Error ? error.message : t("导入音频失败"));
      } finally {
        if (root === projectRootRef.current) {
          audioImportBusyRef.current = false;
          if (mountedRef.current) setAudioImportBusy(false);
        }
      }
      return;
    }

    // 浏览器 / 演示模式回退：使用原生 <input type="file"> 读取 base64 并调用 importAudioAsset
    pendingAudioImportRef.current = target;
    if (audioFileInputRef.current) {
      audioFileInputRef.current.value = "";
      audioFileInputRef.current.click();
    }
  };

  const handleFallbackAudioFileChange = async (event: React.ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0];
    event.target.value = "";
    const target = pendingAudioImportRef.current ?? { kind: "dubbing" as AudioTrackKind };
    pendingAudioImportRef.current = null;
    if (!file || isReadOnlyRef.current || loadingRef.current || !hasViewRef.current || audioImportBusyRef.current) return;
    const root = projectRootRef.current;
    audioImportBusyRef.current = true;
    setAudioImportBusy(true);
    setAudioImportError(null);
    try {
      const contentBase64 = await readFileAsBase64(file);
      if (!mountedRef.current || root !== projectRootRef.current) return;
      const imported = await deliveryClient.importAudioAsset({
        fileName: file.name,
        contentBase64,
      });
      if (!mountedRef.current || root !== projectRootRef.current) return;
      addAudioFromAsset(imported.asset, target.kind, target.replaceTrackId);
    } catch (error: unknown) {
      if (!mountedRef.current || root !== projectRootRef.current) return;
      setAudioImportError(error instanceof Error ? error.message : t("导入音频失败"));
    } finally {
      if (root === projectRootRef.current) {
        audioImportBusyRef.current = false;
        if (mountedRef.current) setAudioImportBusy(false);
      }
    }
  };

  const patchAudioTrack = (trackId: string, patch: Partial<AudioTrackExtensionItemStored>): void => {
    applyEdit((prev) => ({
      ...prev,
      audioTracks: prev.audioTracks.map((item) => (item.id === trackId ? { ...item, ...patch } : item)),
    }));
  };

  const removeAudioTrack = (trackId: string): void => {
    applyEdit((prev) => ({
      ...prev,
      audioTracks: prev.audioTracks.filter((item) => item.id !== trackId),
    }));
    if (selectedAudioId === trackId) {
      setSelectedAudioId(null);
    }
  };

  const duplicateAudioTrack = (trackId: string): void => {
    const source = liveAudioTracks.find((item) => item.track.id === trackId);
    if (!source) return;
    const newId = nextAudioTrackId(source.track.kind);
    const dur = Math.max(MIN_CLIP_SECONDS, source.resolvedEndSeconds - source.resolvedStartSeconds);
    const nextStart = quantizeFrame(source.resolvedEndSeconds, fps);
    const copy: AudioTrackExtensionItemStored = {
      ...normalizeAudioTrackItem(source.track),
      id: newId,
      startSeconds: nextStart,
      endSeconds: quantizeFrame(nextStart + dur, fps),
    };
    applyEdit((prev) => ({
      ...prev,
      audioTracks: [...prev.audioTracks, copy],
    }));
    setSelectedAudioId(newId);
    setSelectedSubtitleId(null);
  };

  const alignAudioTrackToPlayhead = (trackId: string): void => {
    const source = liveAudioTracks.find((item) => item.track.id === trackId);
    if (!source) return;
    const dur = Math.max(MIN_CLIP_SECONDS, source.resolvedEndSeconds - source.resolvedStartSeconds);
    const nextStart = quantizeFrame(Math.max(0, playheadSeconds), fps);
    patchAudioTrack(trackId, {
      startSeconds: nextStart,
      endSeconds: quantizeFrame(nextStart + dur, fps),
    });
  };

  const fitAudioTrackToTimeline = (trackId: string): void => {
    const source = liveAudioTracks.find((item) => item.track.id === trackId);
    if (!source || totalDurationSeconds <= 0) return;
    const targetEnd = quantizeFrame(Math.max(MIN_CLIP_SECONDS, totalDurationSeconds), fps);
    const shouldEnableLoop =
      source.track.kind === "bgm" &&
      source.sourceDurationSeconds !== null &&
      source.sourceDurationSeconds + 0.05 < targetEnd;
    patchAudioTrack(trackId, {
      startSeconds: 0,
      endSeconds: targetEnd,
      ...(shouldEnableLoop ? { loop: true } : {}),
    });
  };

  const handleToggleAudioLaneMute = (kind: AudioTrackKind): void => {
    setAudioLaneState((prev) => ({
      ...prev,
      muted: { ...prev.muted, [kind]: !prev.muted[kind] },
    }));
  };

  const handleToggleAudioLaneSolo = (kind: AudioTrackKind): void => {
    setAudioLaneState((prev) => {
      const nextSolo = !prev.solo[kind];
      return {
        muted: nextSolo ? { ...prev.muted, [kind]: false } : prev.muted,
        solo: { ...prev.solo, [kind]: nextSolo },
      };
    });
  };

  const reorderUsage = (fromIndex: number, toIndex: number): void => {
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || fromIndex >= snapshot.usages.length || toIndex >= snapshot.usages.length) {
      return;
    }
    const movingId = snapshot.usages[fromIndex]?.usageId ?? null;
    applyEdit((prev) => {
      const next = [...prev.usages];
      const [moved] = next.splice(fromIndex, 1);
      next.splice(toIndex, 0, moved!);
      return { ...prev, usages: next };
    });
    if (movingId) {
      setSelectedUsageId(movingId);
      setSelectedAudioId(null);
      setSelectedSubtitleId(null);
    }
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
          audioTracksExtension: { tracks: snapshot.audioTracks.map(normalizeAudioTrackItem) },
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
        audioTracks: (savedView.audioTracksExtension?.tracks ?? []).map(normalizeAudioTrackItem),
      };
      latestViewRef.current = savedView;
      snapshotRef.current = savedSnap;
      setView(savedView);
      setConfirmedJson(JSON.stringify(savedSnap));
      setSnapshot(savedSnap);
      if (!savedView.sequenceFingerprint) {
        setExportConflict("顺序表尚未保存，请先保存后再导出");
        return;
      }
      const treePreflightSeq = ++preflightSeqRef.current;
      setPreflightLoading(true);
      setPreflightError(null);
      let preflightReport: ExportPreflightReport;
      try {
        preflightReport = await deliveryClient.preflightExport({
          routes: routeSelection.routes,
          missingStrategy: routeSelection.missingStrategy,
          burnSubtitles: routeSelection.burnSubtitles,
          ffmpegPath: routeSelection.ffmpegPath.trim() ? routeSelection.ffmpegPath.trim() : null,
        });
      } catch (error: unknown) {
        if (root !== projectRootRef.current) return;
        const message = error instanceof Error ? error.message : "导出预检失败";
        if (treePreflightSeq === preflightSeqRef.current) {
          setPreflight(null);
          setPreflightError(message);
          setPreflightLoading(false);
        }
        setExportConflict(message);
        return;
      }
      if (root !== projectRootRef.current) return;
      if (treePreflightSeq === preflightSeqRef.current) {
        setPreflightLoading(false);
      }
      if (!preflightReport || typeof preflightReport !== "object" || !("summary" in preflightReport) || !preflightReport.summary) {
        if (treePreflightSeq === preflightSeqRef.current) {
          setPreflight(null);
          setPreflightError("预检返回结构不完整");
        }
        setExportConflict("预检返回结构不完整");
        return;
      }
      if (treePreflightSeq === preflightSeqRef.current) {
        setPreflight(preflightReport);
        setPreflightError(null);
      }
      if (!preflightReport.canProceed) {
        setExportConflict(preflightReport.blockers[0]?.message ?? "导出检查失败");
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
          <button
            className="prod-ghost-btn prod-ghost-btn--sm is-danger"
            disabled={cancellingExport}
            onClick={() => void handleCancelExport(exportTask.id)}
            data-testid="export-cancel"
            type="button"
          >
            <X aria-hidden size={12} />
            <span>{cancellingExport ? "取消中…" : "取消导出"}</span>
          </button>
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
              className="prod-icon-btn"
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
              <PanelLeft aria-hidden size={15} />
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
              <span aria-hidden className="prod-toolbar-sep" />
              <button
                aria-label={t("撤销")}
                className="prod-icon-btn"
                data-testid="sequence-undo"
                disabled={!canEdit || !historyMeta.canUndo}
                onClick={undo}
                title={t("撤销 (Ctrl+Z)")}
                type="button"
              >
                <Undo2 aria-hidden size={15} />
              </button>
              <button
                aria-label={t("重做")}
                className="prod-icon-btn"
                data-testid="sequence-redo"
                disabled={!canEdit || !historyMeta.canRedo}
                onClick={redo}
                title={t("重做 (Ctrl+Y)")}
                type="button"
              >
                <Redo2 aria-hidden size={15} />
              </button>
              <button
                aria-label={t("保存")}
                className={cn("prod-icon-btn", canSaveNow && "is-dirty")}
                data-testid="sequence-save"
                disabled={!canSaveNow}
                onClick={() => void commitSave(snapshot)}
                title={t("保存")}
                type="button"
              >
                <Save aria-hidden size={15} />
              </button>
              <span aria-hidden className="prod-toolbar-sep" />
            </>
          )}
          <ExternalHandoffButton target="step6" testId="sequence-handoff-btn" />
          <button
            className="prod-ghost-btn"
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
            title={t("导出")}
            type="button"
          >
            <IconExport size={14} />
            <span>{t("导出")}</span>
          </button>
          <button
            aria-label={t("分镜")}
            className="prod-icon-btn"
            data-testid="sequence-back-workbench"
            onClick={() => navigate("storyboard")}
            title={t("分镜")}
            type="button"
          >
            <Clapperboard aria-hidden size={15} />
          </button>
          <button
            aria-label={t("总览")}
            className="prod-icon-btn"
            data-testid="sequence-back-overview"
            onClick={() => navigate("overview")}
            title={t("总览")}
            type="button"
          >
            <LayoutGrid aria-hidden size={15} />
          </button>
          <button
            className="prod-cta-primary"
            data-testid="sequence-goto-publish"
            onClick={() => navigate("publish")}
            title={t("发布物料")}
            type="button"
          >
            <Send aria-hidden size={13} />
            <span>{t("发布")}</span>
          </button>
          {roughCutEnabled && (
            <button
              aria-label="收起或展开右侧属性导出栏"
              aria-pressed={narrow ? inspectorDrawerOpen : !inspectorCollapsed}
              className="prod-icon-btn"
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
              <PanelRight aria-hidden size={15} />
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
                    <button className="prod-ghost-btn prod-ghost-btn--sm" data-testid="step6-edl-retry" onClick={() => void reloadEdlChecklist()} type="button">
                      <RotateCcw aria-hidden size={12} />
                      <span>重试</span>
                    </button>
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
                        <button className="prod-ghost-btn prod-ghost-btn--sm" onClick={() => navigate("review", { shot: recheckFirst.shotId })} data-testid="delivery-recheck-locate" type="button">
                          <ExternalLink aria-hidden size={11} />
                          <span>去重看</span>
                        </button>
                      )}
                    </div>
                  </div>
                )}
                {recheckState === "error" && (
                  <div className="prod-field-group" role="status" data-testid="delivery-recheck-error">
                    <p className="text-[11.5px]">重看清单读取失败（不影响导出）</p>
                    <button className="prod-ghost-btn prod-ghost-btn--sm self-start" onClick={readRecheck} data-testid="delivery-recheck-retry" type="button">
                      <RotateCcw aria-hidden size={11} />
                      <span>重试</span>
                    </button>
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
                  <button type="button" className="prod-icon-btn prod-icon-btn--sm" aria-label="收起分场素材栏" onClick={() => setBinDrawerOpen(false)}>
                    <X aria-hidden size={13} />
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
                                <UserText as="span" className="prod-shot-title">{shot.displayName ?? shot.shotId}</UserText>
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
                              <UserText>{item.creatorView?.title || item.fileName}</UserText>
                            </span>
                            <span className="wb-status-pill">自由</span>
                          </div>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              {/* 项目音频素材库（assets/library/audio/） */}
              <div className="mt-2 border-t border-[var(--wb-hairline)] pt-2" data-testid="audio-library-sidebar">
                <div className="flex items-center justify-between gap-1 pb-1.5">
                  <p className="text-[11px] font-medium text-[var(--wb-ink-2)] flex items-center gap-1">
                    <Music size={12} />
                    {t("音频素材")}
                  </p>
                  <div className="flex items-center gap-0.5">
                    {!audioAssetsLoaded && (
                      <button
                        aria-label={t("读取音频素材")}
                        className="prod-icon-btn prod-icon-btn--sm"
                        data-testid="audio-library-load-btn"
                        disabled={loading}
                        onClick={() => {
                          const root = projectRootRef.current;
                          void deliveryClient
                            .listAudioAssets()
                            .then((items) => {
                              if (root !== projectRootRef.current) return;
                              setAudioAssets(items);
                              setAudioAssetsLoaded(true);
                            })
                            .catch(() => {
                              if (root === projectRootRef.current) setAudioAssetsLoaded(true);
                            });
                        }}
                        title={t("读取音频素材")}
                        type="button"
                      >
                        <RotateCcw aria-hidden size={13} />
                      </button>
                    )}
                    <button
                      aria-label={t("导入音频")}
                      className="prod-icon-btn prod-icon-btn--sm"
                      data-testid="audio-library-import-btn"
                      disabled={!canEdit || audioImportBusy}
                      onClick={() => void handleImportAudio({ kind: "bgm" })}
                      title={t("导入音频")}
                      type="button"
                    >
                      <Plus aria-hidden size={14} />
                    </button>
                  </div>
                </div>
                {audioAssets.length === 0 ? (
                  <p className="text-[11px] text-[var(--wb-ink-3)]">{t("暂无音频素材")}</p>
                ) : (
                  <ul className="space-y-1">
                    {audioAssets.map((asset, idx) => (
                      <li key={asset.relativePath}>
                        <button
                          className="prod-shot-card w-full text-left"
                          data-testid={`audio-library-add-${idx}`}
                          disabled={!canEdit}
                          onClick={() => addAudioFromAsset(asset, inferAudioLaneFromFileName(asset.fileName))}
                          title={asset.relativePath}
                          type="button"
                        >
                          <div className="prod-shot-card-top">
                            <span className="prod-shot-title flex items-center gap-1">
                              <Plus size={11} className="shrink-0" />
                              <UserText>{asset.fileName}</UserText>
                            </span>
                            <span className="wb-status-pill tabular-nums">
                              {asset.durationSeconds !== null ? `${asset.durationSeconds.toFixed(1)}s` : asset.format}
                            </span>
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

        <input
          accept=".mp3,.wav,.m4a,.aac,.ogg,.flac"
          className="hidden"
          data-testid="audio-file-input-fallback"
          onChange={(e) => void handleFallbackAudioFileChange(e)}
          ref={audioFileInputRef}
          type="file"
        />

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
                audioLaneState={audioLaneState}
                audioTracks={mixerAudioTracks}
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
                  <button type="button" className="prod-icon-btn prod-icon-btn--sm" aria-label="收起右侧属性导出栏" onClick={() => setInspectorDrawerOpen(false)}>
                    <X aria-hidden size={13} />
                  </button>
                )}
              </div>
            </div>
            <div className="prod-pane-body">
              {/* 选中音频 / 字幕 / 视频片段属性面板（三选一互斥切换） */}
              {selectedAudioItem !== null ? (
                <AudioClipInspector
                  audioAssets={audioAssets}
                  disabled={!canEdit}
                  fps={fps}
                  importBusy={audioImportBusy}
                  item={selectedAudioItem}
                  onAlignToPlayhead={() => alignAudioTrackToPlayhead(selectedAudioItem.track.id)}
                  onCloseSelection={() => {
                    setSelectedAudioId(null);
                    setSelectedSubtitleId(null);
                  }}
                  onDelete={() => removeAudioTrack(selectedAudioItem.track.id)}
                  onDuplicate={() => duplicateAudioTrack(selectedAudioItem.track.id)}
                  onFitToTimeline={() => fitAudioTrackToTimeline(selectedAudioItem.track.id)}
                  onImportReplace={() =>
                    void handleImportAudio({
                      kind: selectedAudioItem.track.kind,
                      replaceTrackId: selectedAudioItem.track.id,
                    })
                  }
                  onPatch={(patch) => patchAudioTrack(selectedAudioItem.track.id, patch)}
                  onReplaceWithAsset={(asset) => addAudioFromAsset(asset, selectedAudioItem.track.kind, selectedAudioItem.track.id)}
                  playheadSeconds={playheadSeconds}
                  totalDurationSeconds={totalDurationSeconds}
                />
              ) : selectedSubtitleItem !== null ? (
                <SubtitleClipInspector
                  anchorBadgeText={selectedSubtitleAnchorBadge}
                  disabled={!canEdit}
                  fps={fps}
                  key={selectedSubtitleItem.id}
                  maxClipSeconds={selectedSubtitleMaxClipSeconds}
                  onCloseSelection={() => setSelectedSubtitleId(null)}
                  onPatch={(patch) => patchSubtitle(selectedSubtitleItem.id, patch)}
                  onRemove={() => removeSubtitle(selectedSubtitleItem.id)}
                  sub={selectedSubtitleItem}
                />
              ) : selectedUsage && selectedLive ? (
                <div className="prod-field-group prod-video-inspector" data-testid="clip-inspector">
                  <div className="prod-shot-card-top">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="prod-video-index font-mono tabular-nums">#{selectedUsageIndex + 1}</span>
                      <span className="text-[12px] font-semibold truncate">
                        {displayNameOf(selectedUsage.shotId, selectedUsage.draftRelativePath)}
                      </span>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <SelectionBadge clipType={selectedUsage.clipType} status={selectedLive.selection.status} />
                      {(selectedLive.selection.status === "missing" || selectedLive.selection.status === "unreviewed") &&
                        selectedUsage.clipType === "video" &&
                        !selectedUsage.draftRelativePath && (
                          <button
                            className="prod-ghost-btn prod-ghost-btn--sm"
                            data-testid="segment-review"
                            onClick={() => navigate("review", { shot: selectedUsage.shotId })}
                            type="button"
                          >
                            <ExternalLink aria-hidden size={11} />
                            <span>{selectedLive.selection.status === "missing" ? t("去选材") : t("去审核")}</span>
                          </button>
                        )}
                    </div>
                  </div>

                  {selectedLive.recalculation !== null && (
                    <p
                      className="text-[11px] text-[var(--wb-warn)] rounded border border-[var(--diff-warn-border)] bg-[var(--diff-warn-bg)] px-2 py-1"
                      data-testid="inspector-recalc-alert"
                    >
                      {selectedLive.recalculation.message}
                    </p>
                  )}

                  {/* 入点 / 出点（双列对齐基线 + 等宽时间码） */}
                  {(() => {
                    const selectedVideoMaxSeconds = resolveVideoSourceDuration(selectedUsage, view);
                    const selectedUsageInvalid = toPutUsage(selectedUsage, fps, selectedVideoMaxSeconds) === null;
                    return (
                      <>
                        <div className="prod-video-timing-grid text-[11px]">
                          <div className="prod-audio-timing-field">
                            <div className="prod-audio-timing-head">
                              <label className="prod-audio-timing-label" htmlFor="video-inspector-trim-start">
                                {t("入点(s)")}
                              </label>
                              <code className="prod-audio-timing-tc" data-testid="video-inspector-trim-start-tc">
                                {formatTimecode(selectedTrimStartSafe, fps)}
                              </code>
                            </div>
                            <Input
                              className="wb-input h-7 px-2 text-[12px] tabular-nums"
                              data-testid="segment-trim-start"
                              disabled={!canEdit}
                              id="video-inspector-trim-start"
                              max={selectedVideoMaxSeconds ?? undefined}
                              min={0}
                              onChange={(e) => patchUsage(selectedUsage.usageId, { trimStart: e.target.value })}
                              placeholder="0"
                              step={0.1}
                              type="number"
                              value={selectedUsage.trimStart}
                            />
                          </div>
                          <div className="prod-audio-timing-field">
                            <div className="prod-audio-timing-head">
                              <label className="prod-audio-timing-label" htmlFor="video-inspector-trim-end">
                                {t("出点(s)")}
                              </label>
                              <code className="prod-audio-timing-tc" data-testid="video-inspector-trim-end-tc">
                                {selectedTrimEndSafe !== null ? formatTimecode(selectedTrimEndSafe, fps) : "--:--:--"}
                              </code>
                            </div>
                            <Input
                              className="wb-input h-7 px-2 text-[12px] tabular-nums"
                              data-testid="segment-trim-end"
                              disabled={!canEdit}
                              id="video-inspector-trim-end"
                              max={selectedVideoMaxSeconds ?? undefined}
                              min={0}
                              onChange={(e) => patchUsage(selectedUsage.usageId, { trimEnd: e.target.value })}
                              step={0.1}
                              type="number"
                              value={selectedUsage.trimEnd}
                            />
                          </div>
                        </div>
                        {selectedUsageInvalid && (
                          <p className="text-[11px] text-[var(--wb-danger)]" data-testid="segment-trim-error" role="alert">
                            {selectedVideoMaxSeconds !== null
                              ? t("入出点无效（须在 0–{max} 秒内且有效时长 ≥ 0.2 秒）", { max: selectedVideoMaxSeconds })
                              : t("片段入出点无效（时长需 ≥ 0.2 秒）")}
                          </p>
                        )}
                      </>
                    );
                  })()}

                  {/* 片段类型 / 画幅适配 */}
                  <div className="prod-field-grid text-[11px]">
                    <label className="flex flex-col gap-1 min-w-0">
                      <span className="text-[var(--wb-ink-2)]">{t("片段类型")}</span>
                      <select
                        aria-label={t("片段类型")}
                        className="wb-select"
                        data-testid="segment-clip-type"
                        disabled={!canEdit}
                        onChange={(e) => patchUsage(selectedUsage.usageId, { clipType: e.target.value as SequenceClipType })}
                        value={selectedUsage.clipType}
                      >
                        <option value="video">{t("视频")}</option>
                        <option value="placeholder_still">{t("暂代静图")}</option>
                        <option value="intentional_still">{t("刻意静图")}</option>
                        <option value="missing_placeholder">{t("缺位占位")}</option>
                      </select>
                    </label>
                    <label className="flex flex-col gap-1 min-w-0">
                      <span className="text-[var(--wb-ink-2)]">{t("画幅适配")}</span>
                      <select
                        aria-label={t("画幅适配")}
                        className="wb-select"
                        data-testid="segment-fit-mode"
                        disabled={!canEdit}
                        onChange={(e) =>
                          patchUsage(selectedUsage.usageId, {
                            fitModeOverride: (e.target.value || null) as SequenceFitMode | null,
                          })
                        }
                        value={selectedUsage.fitModeOverride ?? ""}
                      >
                        <option value="">{t("全局")}</option>
                        <option value="contain">{t("留边")}</option>
                        <option value="cover">{t("铺满")}</option>
                      </select>
                    </label>
                  </div>

                  {/* 视频原声开关 */}
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="text-[var(--wb-ink-2)]">{t("视频原声")}</span>
                    <label
                      className={cn(
                        "prod-video-audio-pill",
                        selectedUsage.audioEnabled ? "is-active" : "is-muted",
                        !canEdit && "is-disabled",
                      )}
                    >
                      <input
                        aria-label={t("视频原声")}
                        checked={selectedUsage.audioEnabled}
                        className="sr-only"
                        data-testid="segment-audio-enabled"
                        disabled={!canEdit}
                        onChange={(e) => patchUsage(selectedUsage.usageId, { audioEnabled: e.target.checked })}
                        type="checkbox"
                      />
                      {selectedUsage.audioEnabled ? <Volume2 aria-hidden size={12} /> : <VolumeX aria-hidden size={12} />}
                      <span>{selectedUsage.audioEnabled ? t("有声") : t("静音")}</span>
                    </label>
                  </div>

                  {/* 片段动作区（单行 4 图标无框工具条） */}
                  <div className="prod-inspector-actions">
                    <button
                      aria-label={t("前移")}
                      className="prod-icon-btn prod-icon-btn--md"
                      data-testid="segment-up"
                      disabled={!canEdit || selectedUsageIndex <= 0}
                      onClick={() => moveUsage(selectedUsageIndex, -1)}
                      title={t("前移")}
                      type="button"
                    >
                      <ArrowLeft aria-hidden size={15} />
                    </button>
                    <button
                      aria-label={t("后移")}
                      className="prod-icon-btn prod-icon-btn--md"
                      data-testid="segment-down"
                      disabled={!canEdit || selectedUsageIndex < 0 || selectedUsageIndex >= snapshot.usages.length - 1}
                      onClick={() => moveUsage(selectedUsageIndex, 1)}
                      title={t("后移")}
                      type="button"
                    >
                      <ArrowRight aria-hidden size={15} />
                    </button>
                    <button
                      aria-label={t("拆分")}
                      className="prod-icon-btn prod-icon-btn--md"
                      data-testid="segment-split"
                      disabled={(() => {
                        if (!canEdit) return true;
                        const maxEnd = resolveVideoSourceDuration(selectedUsage, view);
                        if (toPutUsage(selectedUsage, fps, maxEnd) === null) return true;
                        const startNum = selectedUsage.trimStart.trim() ? Number(selectedUsage.trimStart) : 0;
                        const endNum = selectedUsage.trimEnd.trim() ? Number(selectedUsage.trimEnd) : null;
                        const effectiveDur =
                          endNum !== null
                            ? endNum - startNum
                            : maxEnd !== null
                              ? maxEnd - startNum
                              : (selectedLive.selection.effectiveSeconds ??
                                (selectedUsage.clipType === "missing_placeholder" ? 2 : 3));
                        return !Number.isFinite(effectiveDur) || effectiveDur + 1e-6 < MIN_CLIP_SECONDS * 2;
                      })()}
                      onClick={() => splitUsage(selectedUsage.usageId)}
                      title={t("拆分")}
                      type="button"
                    >
                      <Scissors aria-hidden size={15} />
                    </button>
                    <button
                      aria-label={t("删除")}
                      className="prod-icon-btn prod-icon-btn--md is-danger"
                      data-testid="segment-remove"
                      disabled={!canEdit}
                      onClick={() => removeUsage(selectedUsage.usageId)}
                      title={t("删除")}
                      type="button"
                    >
                      <Trash2 aria-hidden size={15} />
                    </button>
                  </div>

                  {/* 备注 */}
                  <label className="flex flex-col gap-1 text-[11px]">
                    <span className="text-[var(--wb-ink-2)]">{t("备注")}</span>
                    <input
                      className="wb-input"
                      data-testid="segment-note"
                      disabled={!canEdit}
                      onChange={(e) => patchUsage(selectedUsage.usageId, { note: e.target.value })}
                      placeholder={t("备注…")}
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
                      <button className="prod-ghost-btn prod-ghost-btn--sm" onClick={() => navigate("review", { shot: recheckFirst.shotId })} data-testid="delivery-recheck-locate" type="button">
                        <ExternalLink aria-hidden size={11} />
                        <span>去重看</span>
                      </button>
                    )}
                  </div>
                </div>
              )}
              {recheckState === "error" && (
                <div className="prod-field-group" role="status" data-testid="delivery-recheck-error">
                  <p className="text-[11.5px]">重看清单读取失败（不影响导出）</p>
                  <button className="prod-ghost-btn prod-ghost-btn--sm self-start" onClick={readRecheck} data-testid="delivery-recheck-retry" type="button">
                    <RotateCcw aria-hidden size={11} />
                    <span>重试</span>
                  </button>
                </div>
              )}

              {/* 顺序表保存状态与技术指纹 */}
              <section aria-label="顺序表保存状态" className="prod-field-group">
                {dirty && <p className="text-[11.5px] text-[var(--wb-warn)]" data-testid="sequence-dirty">有未保存改动</p>}
                <p className="text-[11.5px] text-[var(--wb-ink-2)]" data-testid="sequence-confirmed-state">
                  {confirmedReady ? "已保存，可导出" : dirty ? "未保存，保存后可导出" : "暂无已保存顺序"}
                </p>
                {savedNotice !== null && (
                  <p className="text-[11.5px] text-[var(--wb-ok)]" data-testid="sequence-saved-notice">
                    {`已保存 · ${savedNotice.count} 段 · ${formatTimestamp(savedNotice.updatedAt, effectiveLocale)}`}
                  </p>
                )}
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
                value={availableShots.some((s) => s.shotId === narrowShot) ? narrowShot : (availableShots[0]?.shotId ?? "")}
              >
                {availableShots.length === 0 ? <option value="">无</option> : availableShots.map((s) => <option key={s.shotId} value={s.shotId}>{s.displayName ?? s.shotId}</option>)}
              </select>
              <button
                className="prod-ghost-btn prod-ghost-btn--sm"
                data-testid="sequence-add-narrow-button"
                disabled={!canEdit || availableShots.length === 0}
                onClick={() => {
                  const target = availableShots.some((s) => s.shotId === narrowShot)
                    ? narrowShot
                    : availableShots[0]?.shotId;
                  if (target) addShot(target);
                }}
                type="button"
              >
                <Plus aria-hidden size={12} />
                <span>加入</span>
              </button>
            </div>
          </div>

          <div className="flex items-center gap-0.5 flex-wrap">
            {dirty && (
              <button
                className="prod-ghost-btn prod-ghost-btn--sm"
                data-testid="sequence-discard"
                disabled={isReadOnly || saveState !== "idle"}
                onClick={discardChanges}
                title={t("还原")}
                type="button"
              >
                <Undo2 aria-hidden size={12} />
                <span>{t("还原")}</span>
              </button>
            )}
            <button
              className="prod-ghost-btn prod-ghost-btn--sm"
              data-testid="add-subtitle-btn"
              disabled={!canEdit || !hasValidSubtitleAnchor}
              onClick={addSubtitle}
              type="button"
            >
              <Subtitles aria-hidden size={13} />
              <span>{t("加字幕")}</span>
            </button>
            {liveResolvedSubtitles.obsolete.length > 0 && (
              <button
                className="prod-ghost-btn prod-ghost-btn--sm is-warn"
                data-testid="toggle-obsolete-subtitles"
                onClick={() => setObsoleteOpen((v) => !v)}
                type="button"
              >
                <Subtitles aria-hidden size={12} />
                <span>待处理({liveResolvedSubtitles.obsolete.length})</span>
              </button>
            )}
            <span aria-hidden className="prod-toolbar-sep" />
            <button
              aria-label={t("清理低于 0.2 秒的碎字幕")}
              className="prod-icon-btn"
              disabled={!canEdit}
              onClick={cleanZeroDurationSubtitles}
              title={t("清理低于 0.2 秒的碎字幕")}
              type="button"
            >
              <Eraser aria-hidden size={14} />
            </button>
            <button
              aria-label={t("从磁盘刷新顺序表")}
              className="prod-icon-btn"
              data-testid="sequence-reload"
              disabled={saveState !== "idle"}
              onClick={handleReloadSequence}
              title={t("从磁盘刷新顺序表")}
              type="button"
            >
              <RotateCcw aria-hidden size={14} />
            </button>
            <span aria-hidden className="prod-toolbar-sep" />
            <button
              aria-label={t("缩小时间线")}
              className="prod-icon-btn"
              onClick={() => setTimelineZoom((z) => Math.max(0.7, Number((z - 0.15).toFixed(2))))}
              title={t("缩小时间线")}
              type="button"
            >
              <ZoomOut aria-hidden size={14} />
            </button>
            <button
              aria-label={t("放大时间线")}
              className="prod-icon-btn"
              onClick={() => setTimelineZoom((z) => Math.min(1.8, Number((z + 0.15).toFixed(2))))}
              title={t("放大时间线")}
              type="button"
            >
              <ZoomIn aria-hidden size={14} />
            </button>
          </div>
        </div>

        <div className="prod-tl-scroll">
          {/* 可点击时间标尺（按 timelinePixelsPerSecond 与视频轨及三轨音频严格对齐） */}
          <div className="prod-tl-lane prod-tl-ruler-lane items-center">
            <span className="prod-tl-lane-label font-mono tabular-nums text-[var(--wb-accent)]">
              {formatTimecode(playheadSeconds, fps)}
            </span>
            <div
              className="prod-tl-ruler-wrap"
              onScroll={(e) => syncTimelineScroll(e.currentTarget)}
              ref={rulerWrapRef}
            >
              <div
                aria-label={t("时间标尺定位")}
                aria-valuemax={Math.round(totalDurationSeconds)}
                aria-valuemin={0}
                aria-valuenow={Math.round(playheadSeconds)}
                className="prod-tl-ruler"
                data-testid="timeline-ruler"
                onClick={(e) => {
                  if (totalDurationSeconds <= 0) return;
                  const rect = e.currentTarget.getBoundingClientRect();
                  const offsetX = Math.max(0, e.clientX - rect.left);
                  const nextSec = Math.max(0, Math.min(totalDurationSeconds, offsetX / safeTimelinePps));
                  setPlayheadSeconds(Number(nextSec.toFixed(3)));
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
                style={{ inlineSize: `${timelineTrackWidthPx}px` }}
                tabIndex={0}
              >
                {rulerTicks.map((tick) => (
                  <span
                    className={cn("prod-tl-ruler-tick", tick.major && "is-major")}
                    key={tick.sec}
                    style={{ insetInlineStart: `${Math.round(tick.sec * safeTimelinePps)}px` }}
                  >
                    {tick.major && (
                      <span className="prod-tl-ruler-label">{formatTimecode(tick.sec, fps)}</span>
                    )}
                  </span>
                ))}
                <span
                  aria-hidden
                  className="prod-tl-ruler-playhead"
                  data-testid="ruler-playhead"
                  style={{ insetInlineStart: `${timelinePlayheadLeftPx}px` }}
                />
              </div>
            </div>
          </div>

          {/* 双语字幕轨（NLE 紧凑时间块：对齐标尺、视频主轨与三轨音频，零行内表单控件） */}
          <div className="prod-tl-lane prod-tl-lane--subtitle" data-testid="subtitle-editor">
            <div className="prod-sub-lane-head">
              <span className="prod-sub-lane-title">
                <Subtitles aria-hidden size={13} />
                <span title={t("双语字幕")}>{t("双语字幕")}</span>
              </span>
              <span className="prod-video-lane-tag font-mono">T1</span>
            </div>
            <div
              className="prod-sub-lane-track-wrap"
              onScroll={(e) => syncTimelineScroll(e.currentTarget)}
              ref={subTrackWrapRef}
            >
              <div
                className="prod-tl-sub-canvas"
                data-testid="subtitle-lane-canvas"
                onClick={(e) => {
                  const isCanvasBg =
                    e.target === e.currentTarget ||
                    (e.target instanceof HTMLElement && e.target.classList.contains("prod-tl-sub-list"));
                  if (!isCanvasBg || totalDurationSeconds <= 0) return;
                  const rect = e.currentTarget.getBoundingClientRect();
                  const offsetX = Math.max(0, e.clientX - rect.left);
                  const nextSec = Math.max(0, Math.min(totalDurationSeconds, offsetX / safeTimelinePps));
                  setPlayheadSeconds(Number(nextSec.toFixed(3)));
                }}
                style={{
                  inlineSize: `${timelineTrackWidthPx}px`,
                  ...(packedActiveSubtitles.rowCount > 1
                    ? { blockSize: `${packedActiveSubtitles.rowCount * 28 + 4}px` }
                    : {}),
                }}
              >
                <div
                  aria-hidden
                  className="prod-sub-playhead"
                  data-testid="subtitle-playhead"
                  style={{ insetInlineStart: `${timelinePlayheadLeftPx}px` }}
                />
                {packedActiveSubtitles.items.length === 0 ? (
                  <span className="prod-sub-lane-empty" data-testid="subtitle-lane-empty">
                    {t("暂无字幕")}
                  </span>
                ) : (
                  <ul className="prod-tl-sub-list" data-testid="active-subtitles-list">
                    {packedActiveSubtitles.items.map(({ sub, absStart, absEnd, leftPx, widthPx, row }) => {
                      const isSelected = selectedAudioItem === null && selectedSubtitleId === sub.id;
                      const primaryLabel = sub.primaryText.trim() || t("（空字幕）");
                      const secondaryLabel = sub.secondaryText.trim();

                      return (
                        <li
                          className={cn("prod-tl-sub-clip", isSelected && "is-selected")}
                          data-clip-end={absEnd.toFixed(3)}
                          data-clip-start={absStart.toFixed(3)}
                          data-sub-row={row}
                          data-subtitle-id={sub.id}
                          data-testid={`subtitle-row-${sub.id}`}
                          key={sub.id}
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedSubtitleId(sub.id);
                            setSelectedAudioId(null);
                            setPlayheadSeconds(absStart);
                          }}
                          onKeyDown={(e) => {
                            if (isImeComposing(e)) return;
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              setSelectedSubtitleId(sub.id);
                              setSelectedAudioId(null);
                              setPlayheadSeconds(absStart);
                            } else if ((e.key === "Delete" || e.key === "Backspace") && canEdit) {
                              e.preventDefault();
                              removeSubtitle(sub.id);
                            }
                          }}
                          style={{
                            insetInlineStart: `${leftPx}px`,
                            inlineSize: `${widthPx}px`,
                            ...(packedActiveSubtitles.rowCount > 1
                              ? { insetBlockStart: `${2 + row * 28}px`, blockSize: "26px" }
                              : {}),
                          }}
                          tabIndex={0}
                          title={
                            secondaryLabel
                              ? `${primaryLabel} / ${secondaryLabel} · ${absStart.toFixed(1)}s–${absEnd.toFixed(1)}s`
                              : `${primaryLabel} · ${absStart.toFixed(1)}s–${absEnd.toFixed(1)}s`
                          }
                        >
                          <UserText as="span" className="prod-tl-sub-clip-primary">{primaryLabel}</UserText>
                          {secondaryLabel && (
                            <UserText as="span" className="prod-tl-sub-clip-secondary">{secondaryLabel}</UserText>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            </div>
          </div>

          {obsoleteOpen && liveResolvedSubtitles.obsolete.length > 0 && (
            <div className="prod-field-group" data-testid="obsolete-subtitles-drawer">
              <p className="text-[11px] font-medium text-[var(--wb-warn)]">待处理字幕</p>
              {liveResolvedSubtitles.obsolete.map((sub) => (
                <div className="flex flex-wrap items-center gap-2 text-[11px]" key={sub.id}>
                  <span className="truncate">{sub.primaryText ? <UserText>{sub.primaryText}</UserText> : "（空字幕）"}</span>
                  <div className="ml-auto flex gap-1">
                    {firstValidSubtitleAnchor !== null && (
                      <button
                        className="prod-ghost-btn prod-ghost-btn--sm"
                        data-testid={`reanchor-sub-${sub.id}`}
                        disabled={!canEdit}
                        onClick={() =>
                          patchSubtitle(sub.id, {
                            anchorUsageId: firstValidSubtitleAnchor.usageId,
                            obsoleteReason: undefined,
                            offsetStart: 0,
                            offsetEnd: Math.max(MIN_CLIP_SECONDS, Math.min(2, firstValidSubtitleAnchor.selection.effectiveSeconds ?? 2)),
                          })
                        }
                        type="button"
                      >
                        <RotateCcw aria-hidden size={11} />
                        <span>挂回首段</span>
                      </button>
                    )}
                    <button
                      className="prod-ghost-btn prod-ghost-btn--sm is-danger"
                      disabled={!canEdit}
                      onClick={() => removeSubtitle(sub.id)}
                      type="button"
                    >
                      <Trash2 aria-hidden size={11} />
                      <span>清理</span>
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* 成片视频主轨（NLE 紧凑时间块：对齐三轨音频标尺与游标，零行内表单控件，支持点击选中与拖拽排序） */}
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
            <div className="prod-video-lane-head">
              <span className="prod-video-lane-title">
                <Film aria-hidden size={12} />
                <span title={t("视频主轨")}>{t("视频主轨")}</span>
              </span>
              <span className="prod-video-lane-tag font-mono">V1</span>
            </div>
            <div
              className="prod-video-lane-track-wrap"
              onScroll={(e) => syncTimelineScroll(e.currentTarget)}
              ref={videoTrackWrapRef}
            >
              <div
                className="prod-video-lane-canvas"
                data-testid="video-lane-canvas"
                onClick={(e) => {
                  if (e.target !== e.currentTarget || totalDurationSeconds <= 0) return;
                  const rect = e.currentTarget.getBoundingClientRect();
                  const offsetX = Math.max(0, e.clientX - rect.left);
                  const nextSec = Math.max(0, Math.min(totalDurationSeconds, offsetX / safeTimelinePps));
                  setPlayheadSeconds(Number(nextSec.toFixed(3)));
                }}
                style={{ inlineSize: `${timelineTrackWidthPx}px` }}
              >
                <div
                  aria-hidden
                  className="prod-video-playhead"
                  data-testid="video-playhead"
                  style={{ insetInlineStart: `${timelinePlayheadLeftPx}px` }}
                />
                {snapshot.usages.length === 0 ? (
                  <p className="prod-video-lane-empty" data-testid="sequence-empty">
                    暂无片段
                  </p>
                ) : (
                  <ul className="prod-video-clips-list" data-testid="sequence-rows">
                    {snapshot.usages.map((usage, index) => {
                      const live = liveSegmentsForPlayer[index]!;
                      const win = timelineWindows[index];
                      const isSelected = selectedAudioItem === null && selectedSubtitleItem === null && selectedUsage?.usageId === usage.usageId;
                      const isMissingClip = live.selection.status === "missing" && usage.clipType === "video";
                      const clipStartPx = win ? Math.round(win.startSeconds * safeTimelinePps) : 0;
                      const clipEndPx = win ? Math.round(win.endSeconds * safeTimelinePps) : clipStartPx + Math.round(2 * safeTimelinePps);
                      const nextWin = timelineWindows[index + 1];
                      const nextClipStartPx = nextWin ? Math.round(nextWin.startSeconds * safeTimelinePps) : null;
                      const rawClipWidthPx = Math.max(1, clipEndPx - clipStartPx);
                      const clipWidthPx = computeTimelineClipWidthPx(rawClipWidthPx, clipStartPx, nextClipStartPx, 18, 12);
                      const isCompactVideoClip = clipWidthPx < 36;
                      const isNewClip =
                        viewByUsageId.get(usage.usageId) === undefined &&
                        viewByShotId.get(usage.shotId) === undefined;
                      const clipMetaText = usage.draftRelativePath
                        ? `${usage.draftRelativePath} · ${live.selection.effectiveSeconds?.toFixed(1) ?? "?"}s`
                        : isMissingClip
                          ? t("缺素材")
                          : `${live.selection.fileName ?? live.stillImage.fileName ?? "—"} · ${live.selection.effectiveSeconds?.toFixed(1) ?? "?"}s`;

                      return (
                        <li
                          className={cn(
                            "prod-tl-clip",
                            isSelected && "is-selected",
                            isMissingClip && "is-missing",
                            live.recalculationBlocked && "is-blocked",
                            isCompactVideoClip && "is-compact",
                          )}
                          data-clip-end={win?.endSeconds.toFixed(3)}
                          data-clip-start={win?.startSeconds.toFixed(3)}
                          data-compact={isCompactVideoClip ? "true" : undefined}
                          data-missing={isMissingClip ? "true" : undefined}
                          data-shot-id={usage.shotId}
                          data-testid="sequence-row"
                          data-usage-id={usage.usageId}
                          draggable={canEdit}
                          key={usage.usageId}
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedUsageId(usage.usageId);
                            setSelectedAudioId(null);
                            setSelectedSubtitleId(null);
                            if (win) setPlayheadSeconds(win.startSeconds);
                          }}
                          onDragEnd={() => setDragUsageIdx(null)}
                          onDragOver={(e) => {
                            if (dragUsageIdx !== null) e.preventDefault();
                          }}
                          onDragStart={() => setDragUsageIdx(index)}
                          onDrop={(e) => {
                            if (dragUsageIdx !== null) {
                              e.preventDefault();
                              e.stopPropagation();
                              reorderUsage(dragUsageIdx, index);
                              setDragUsageIdx(null);
                            }
                          }}
                          onKeyDown={(e) => {
                            if (isImeComposing(e)) return;
                            if (e.key === "Enter") {
                              e.preventDefault();
                              setSelectedUsageId(usage.usageId);
                              setSelectedAudioId(null);
                              setSelectedSubtitleId(null);
                              if (win) setPlayheadSeconds(win.startSeconds);
                            }
                          }}
                          style={{ insetInlineStart: `${clipStartPx}px`, inlineSize: `${clipWidthPx}px` }}
                          tabIndex={0}
                          title={`${index + 1}. ${displayNameOf(usage.shotId, usage.draftRelativePath)} · ${clipMetaText}`}
                        >
                          <div className="prod-tl-clip-head">
                            <span className="prod-tl-clip-idx font-mono tabular-nums">{index + 1}.</span>
                            <UserText as="span" className="prod-tl-clip-title">
                              {displayNameOf(usage.shotId, usage.draftRelativePath)}
                            </UserText>
                            <SelectionBadge clipType={usage.clipType} status={live.selection.status} />
                            {isNewClip && (
                              <Badge className="prod-tl-clip-pill" data-testid="segment-new" variant="outline">
                                {t("新增")}
                              </Badge>
                            )}
                            {live.recalculationBlocked && (
                              <Badge className="prod-tl-clip-pill" data-testid="segment-recalc-blocked" variant="destructive">
                                {t("长度阻断")}
                              </Badge>
                            )}
                          </div>

                          <div className="prod-tl-clip-meta" data-testid="segment-selection-info">
                            <UserText as="span" className="prod-tl-clip-file">{clipMetaText}</UserText>
                            <span className="prod-tl-clip-indicators">
                              {!usage.audioEnabled && (
                                <span
                                  className="prod-tl-clip-tag"
                                  data-testid="segment-muted-indicator"
                                  title={t("片段静音")}
                                >
                                  <VolumeX aria-hidden size={10} />
                                </span>
                              )}
                              {usage.fitModeOverride !== null && (
                                <span className="prod-tl-clip-tag is-meta">
                                  {usage.fitModeOverride === "contain" ? t("留边") : t("铺满")}
                                </span>
                              )}
                              {live.recalculation !== null && (
                                <span
                                  className="prod-tl-clip-tag is-warn"
                                  data-testid="segment-recalc-alert"
                                  title={live.recalculation.message}
                                >
                                  {live.recalculation.message}
                                </span>
                              )}
                            </span>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            </div>
          </div>

          {audioImportError !== null && (
            <p
              className="text-[11px] text-[var(--wb-danger)] px-1"
              data-testid="audio-import-error"
              role="alert"
            >
              {audioImportError}
            </p>
          )}

          {/* 三轨音频时间线（配音 / 配乐 / 音效） */}
          <AudioTracksPanel
            disabled={!canEdit}
            fps={fps}
            importBusy={audioImportBusy}
            laneState={audioLaneState}
            onAddAudioToLane={(kind) => void handleImportAudio({ kind })}
            onCommitTrackTiming={(trackId, patch) => patchAudioTrack(trackId, patch)}
            onDeleteTrack={removeAudioTrack}
            onSeek={setPlayheadSeconds}
            onSelectTrack={(trackId) => {
              setSelectedAudioId(trackId);
              setSelectedSubtitleId(null);
            }}
            onToggleLaneMute={handleToggleAudioLaneMute}
            onToggleLaneSolo={handleToggleAudioLaneSolo}
            onTrackScroll={(_kind, el) => syncTimelineScroll(el)}
            pixelsPerSecond={timelinePixelsPerSecond}
            playheadSeconds={playheadSeconds}
            registerTrackWrapRef={registerAudioTrackWrapRef}
            selectedTrackId={selectedAudioId}
            totalDurationSeconds={totalDurationSeconds}
            tracks={liveAudioTracks}
            trackWidthPx={timelineTrackWidthPx}
          />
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
