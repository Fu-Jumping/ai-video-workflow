// Step 6 三轨音频时间线（配音 / 配乐 / 音效）：
// - 与视频轨、字幕轨对齐统一像素标尺、总时长与播放游标；
// - 轨道头提供静音 (M)、独奏 (S) 与添加音频 (+) 按钮；
// - 支持点选片段、横向指针拖拽移动起止点、左右边缘拖拽裁切/拉长以及删除操作；
// - 缺失/不可读音频以清晰状态徽标提示，绝不阻断时间线编辑。
import { AlertTriangle, Mic, Music, Plus, Repeat, Sparkles, Trash2, VolumeX } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import type {
  AudioTrackExtensionItemStored,
  AudioTrackKind,
  SequenceAudioTrackAvailability,
} from "../../lib/delivery-client.js";
import { useT } from "../../lib/i18n.js";
import { isImeComposing } from "../../lib/keyboard-guards.js";
import { cn } from "../../lib/utils.js";
import {
  isAudioLaneAudible,
  resolveAudioTrackWindow,
  type AudioLaneControlState,
} from "./audio-mixer.js";

const MIN_AUDIO_CLIP_SECONDS = 0.2;
const MIN_AUDIO_VISUAL_PX = 20;

/**
 * U-213: 按真实时长像素为主计算时间线片段宽度；仅在右侧至下一片段留有空间时做最小视觉保底，
 * 避免短片段强行撑宽导致右边缘偏离时间标尺并盖住相邻片段的左裁切手柄。
 */
export function computeTimelineClipWidthPx(
  rawWidthPx: number,
  leftPx: number,
  nextLeftPx: number | null,
  minComfortablePx: number,
  absoluteMinPx = 8,
): number {
  const safeRaw = Math.max(1, Math.round(rawWidthPx));
  if (safeRaw >= minComfortablePx) return safeRaw;
  if (nextLeftPx === null) return minComfortablePx;
  const maxNonOverlapping = Math.max(0, nextLeftPx - leftPx - 2);
  if (maxNonOverlapping <= 0) {
    return Math.max(safeRaw, Math.min(absoluteMinPx, Math.max(1, nextLeftPx - leftPx)));
  }
  return Math.max(safeRaw, Math.min(minComfortablePx, Math.max(Math.min(absoluteMinPx, maxNonOverlapping), maxNonOverlapping)));
}

export interface LiveAudioTrackItem {
  track: AudioTrackExtensionItemStored;
  label: string;
  availability: SequenceAudioTrackAvailability;
  sourceDurationSeconds: number | null;
  resolvedStartSeconds: number;
  resolvedEndSeconds: number;
  effectiveDurationSeconds: number;
  issueMessage: string | null;
}

export interface AudioTracksPanelProps {
  tracks: LiveAudioTrackItem[];
  selectedTrackId: string | null;
  laneState: AudioLaneControlState;
  playheadSeconds: number;
  totalDurationSeconds: number;
  pixelsPerSecond: number;
  trackWidthPx?: number;
  fps: number;
  disabled?: boolean;
  importBusy?: boolean;
  onSelectTrack: (trackId: string) => void;
  onSeek: (seconds: number) => void;
  onTrackScroll?: (kind: AudioTrackKind, element: HTMLDivElement) => void;
  registerTrackWrapRef?: (kind: AudioTrackKind, element: HTMLDivElement | null) => void;
  onToggleLaneMute: (kind: AudioTrackKind) => void;
  onToggleLaneSolo: (kind: AudioTrackKind) => void;
  onAddAudioToLane: (kind: AudioTrackKind) => void;
  onCommitTrackTiming: (
    trackId: string,
    patch: { startSeconds: number; endSeconds: number; trimStartSeconds?: number },
  ) => void;
  onDeleteTrack: (trackId: string) => void;
}

type DragMode = "move" | "trim-left" | "trim-right";

interface ActiveDragState {
  mode: DragMode;
  trackId: string;
  pointerId: number;
  startClientX: number;
  origStart: number;
  origEnd: number;
  origTrimStart: number;
  sourceDuration: number | null;
  loop: boolean;
  previewStart: number;
  previewEnd: number;
  previewTrimStart: number;
  moved: boolean;
}

function quantizeAudioFrame(seconds: number, fps: number): number {
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 24;
  return Number((Math.round(seconds * safeFps) / safeFps).toFixed(4));
}

const LANE_ORDER: ReadonlyArray<AudioTrackKind> = ["dubbing", "bgm", "sfx"];

export function AudioTracksPanel({
  tracks,
  selectedTrackId,
  laneState,
  playheadSeconds,
  totalDurationSeconds,
  pixelsPerSecond,
  trackWidthPx: trackWidthPxProp,
  fps,
  disabled = false,
  importBusy = false,
  onSelectTrack,
  onSeek,
  onTrackScroll,
  registerTrackWrapRef,
  onToggleLaneMute,
  onToggleLaneSolo,
  onAddAudioToLane,
  onCommitTrackTiming,
  onDeleteTrack,
}: AudioTracksPanelProps) {
  const { t } = useT();
  const [dragState, setDragState] = useState<ActiveDragState | null>(null);
  const dragRef = useRef<ActiveDragState | null>(null);
  dragRef.current = dragState;
  const suppressClickTrackIdRef = useRef<string | null>(null);

  const commitRef = useRef(onCommitTrackTiming);
  commitRef.current = onCommitTrackTiming;

  const safePps = Math.max(16, Number.isFinite(pixelsPerSecond) ? pixelsPerSecond : 44);
  const seekMaxSeconds = Math.max(0, Number.isFinite(totalDurationSeconds) ? totalDurationSeconds : 0);

  const scaleDurationSeconds = useMemo(() => {
    let maxEnd = Math.max(1, Number.isFinite(totalDurationSeconds) ? totalDurationSeconds : 0);
    for (const item of tracks) {
      if (item.resolvedEndSeconds > maxEnd) maxEnd = item.resolvedEndSeconds;
    }
    if (dragState && dragState.previewEnd > maxEnd) {
      maxEnd = dragState.previewEnd;
    }
    return maxEnd;
  }, [dragState, totalDurationSeconds, tracks]);

  const trackWidthPx =
    trackWidthPxProp !== undefined
      ? Math.max(480, Math.round(trackWidthPxProp))
      : Math.max(480, Math.round(scaleDurationSeconds * safePps));
  const playheadLeftPx = Math.max(0, Math.min(trackWidthPx, Math.round(playheadSeconds * safePps)));

  useEffect(() => {
    if (dragState === null) return;

    const handleMove = (event: PointerEvent) => {
      const cur = dragRef.current;
      if (!cur || event.pointerId !== cur.pointerId) return;
      const deltaPx = event.clientX - cur.startClientX;
      const deltaSec = deltaPx / safePps;
      if (Math.abs(deltaPx) < 2 && !cur.moved) return;

      let nextStart = cur.origStart;
      let nextEnd = cur.origEnd;
      let nextTrimStart = cur.origTrimStart;

      if (cur.mode === "move") {
        const duration = Math.max(MIN_AUDIO_CLIP_SECONDS, cur.origEnd - cur.origStart);
        nextStart = Math.max(0, quantizeAudioFrame(cur.origStart + deltaSec, fps));
        nextEnd = quantizeAudioFrame(nextStart + duration, fps);
      } else if (cur.mode === "trim-left") {
        const maxStart = Math.max(0, cur.origEnd - MIN_AUDIO_CLIP_SECONDS);
        const minDeltaByTrim = -cur.origTrimStart;
        const minDeltaByZero = -cur.origStart;
        const clampedDelta = Math.max(Math.max(minDeltaByTrim, minDeltaByZero), Math.min(maxStart - cur.origStart, deltaSec));
        const quantizedStart = quantizeAudioFrame(cur.origStart + clampedDelta, fps);
        nextStart = Math.max(0, Math.min(maxStart, quantizedStart));
        const appliedDelta = nextStart - cur.origStart;
        nextTrimStart = Math.max(0, quantizeAudioFrame(cur.origTrimStart + appliedDelta, fps));
        nextEnd = cur.origEnd;
      } else if (cur.mode === "trim-right") {
        const minEnd = cur.origStart + MIN_AUDIO_CLIP_SECONDS;
        let maxEnd = Number.POSITIVE_INFINITY;
        if (!cur.loop && cur.sourceDuration !== null && cur.sourceDuration > 0) {
          maxEnd = cur.origStart + Math.max(MIN_AUDIO_CLIP_SECONDS, cur.sourceDuration - cur.origTrimStart);
        }
        nextEnd = Math.max(minEnd, Math.min(maxEnd, quantizeAudioFrame(cur.origEnd + deltaSec, fps)));
      }

      const updated: ActiveDragState = {
        ...cur,
        previewStart: nextStart,
        previewEnd: nextEnd,
        previewTrimStart: nextTrimStart,
        moved: true,
      };
      dragRef.current = updated;
      setDragState(updated);
    };

    const handleUp = (event: PointerEvent) => {
      const cur = dragRef.current;
      if (!cur || event.pointerId !== cur.pointerId) return;
      dragRef.current = null;
      setDragState(null);
      if (!cur.moved) return;
      suppressClickTrackIdRef.current = cur.trackId;
      const changed =
        Math.abs(cur.previewStart - cur.origStart) > 1e-4 ||
        Math.abs(cur.previewEnd - cur.origEnd) > 1e-4 ||
        Math.abs(cur.previewTrimStart - cur.origTrimStart) > 1e-4;
      if (!changed) return;
      commitRef.current(cur.trackId, {
        startSeconds: cur.previewStart,
        endSeconds: cur.previewEnd,
        ...(cur.mode === "trim-left" ? { trimStartSeconds: cur.previewTrimStart } : {}),
      });
    };

    const handleCancel = (event: PointerEvent) => {
      const cur = dragRef.current;
      if (!cur || event.pointerId !== cur.pointerId) return;
      dragRef.current = null;
      setDragState(null);
      if (cur.moved) {
        suppressClickTrackIdRef.current = cur.trackId;
      }
    };

    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", handleUp);
    window.addEventListener("pointercancel", handleCancel);
    return () => {
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", handleUp);
      window.removeEventListener("pointercancel", handleCancel);
    };
  }, [dragState !== null, fps, safePps]);

  const startDrag = (
    event: React.PointerEvent,
    mode: DragMode,
    item: LiveAudioTrackItem,
  ): void => {
    if (disabled || event.button !== 0) return;
    event.stopPropagation();
    suppressClickTrackIdRef.current = null;
    onSelectTrack(item.track.id);
    const win = resolveAudioTrackWindow(
      {
        startSeconds: item.resolvedStartSeconds,
        endSeconds: item.resolvedEndSeconds,
        trimStartSeconds: item.track.trimStartSeconds ?? 0,
        sourceDurationSeconds: item.sourceDurationSeconds,
      },
      totalDurationSeconds,
    );
    const next: ActiveDragState = {
      mode,
      trackId: item.track.id,
      pointerId: event.pointerId,
      startClientX: event.clientX,
      origStart: win.startSeconds,
      origEnd: Math.max(win.startSeconds + MIN_AUDIO_CLIP_SECONDS, win.endSeconds),
      origTrimStart: item.track.trimStartSeconds ?? 0,
      sourceDuration: item.sourceDurationSeconds,
      loop: item.track.loop === true,
      previewStart: win.startSeconds,
      previewEnd: Math.max(win.startSeconds + MIN_AUDIO_CLIP_SECONDS, win.endSeconds),
      previewTrimStart: item.track.trimStartSeconds ?? 0,
      moved: false,
    };
    dragRef.current = next;
    setDragState(next);
  };

  const laneMeta = (kind: AudioTrackKind): { label: string; icon: React.ReactNode } => {
    if (kind === "dubbing") return { label: t("配音"), icon: <Mic aria-hidden size={12} /> };
    if (kind === "bgm") return { label: t("配乐"), icon: <Music aria-hidden size={12} /> };
    return { label: t("音效"), icon: <Sparkles aria-hidden size={12} /> };
  };

  const tracksByKind = useMemo(() => {
    const grouped: Record<AudioTrackKind, LiveAudioTrackItem[]> = {
      dubbing: [],
      bgm: [],
      sfx: [],
    };
    for (const item of tracks) {
      grouped[item.track.kind].push(item);
    }
    return grouped;
  }, [tracks]);

  return (
    <div className="prod-audio-section" data-testid="audio-tracks-panel">
      {LANE_ORDER.map((kind) => {
        const meta = laneMeta(kind);
        const laneMuted = laneState.muted[kind];
        const laneSolo = laneState.solo[kind];
        const laneAudible = isAudioLaneAudible(kind, laneState);
        const laneItems = tracksByKind[kind];

        return (
          <div
            className={cn("prod-tl-lane prod-audio-lane", `is-${kind}`, !laneAudible && "is-lane-silenced")}
            data-lane-kind={kind}
            data-testid={`audio-lane-${kind}`}
            key={kind}
          >
            <div className="prod-audio-lane-head">
              <span className={cn("prod-audio-lane-title", `is-${kind}`)}>
                {meta.icon}
                <span title={meta.label}>{meta.label}</span>
              </span>
              <div className="prod-audio-lane-controls">
                <button
                  aria-label={t("轨道静音")}
                  aria-pressed={laneMuted}
                  className={cn("prod-icon-btn prod-audio-lane-btn", laneMuted && "is-muted")}
                  data-testid={`audio-lane-mute-${kind}`}
                  onClick={() => onToggleLaneMute(kind)}
                  title={laneMuted ? t("取消静音") : t("轨道静音")}
                  type="button"
                >
                  M
                </button>
                <button
                  aria-label={t("轨道独奏")}
                  aria-pressed={laneSolo}
                  className={cn("prod-icon-btn prod-audio-lane-btn", laneSolo && "is-solo")}
                  data-testid={`audio-lane-solo-${kind}`}
                  onClick={() => onToggleLaneSolo(kind)}
                  title={laneSolo ? t("取消独奏") : t("轨道独奏")}
                  type="button"
                >
                  S
                </button>
                <button
                  aria-label={t("添加音频")}
                  className="prod-icon-btn prod-audio-lane-btn is-add"
                  data-testid={`audio-lane-add-${kind}`}
                  disabled={disabled || importBusy}
                  onClick={() => onAddAudioToLane(kind)}
                  title={t("导入音频")}
                  type="button"
                >
                  <Plus aria-hidden size={12} />
                </button>
              </div>
            </div>

            <div
              className="prod-audio-lane-track-wrap"
              onClick={(event) => {
                if (event.target !== event.currentTarget) return;
                const rect = event.currentTarget.getBoundingClientRect();
                const offsetX = Math.max(0, event.clientX - rect.left + event.currentTarget.scrollLeft);
                const nextSec = Math.max(0, Math.min(seekMaxSeconds, offsetX / safePps));
                onSeek(Number(nextSec.toFixed(3)));
              }}
              onScroll={(event) => onTrackScroll?.(kind, event.currentTarget)}
              ref={(el) => registerTrackWrapRef?.(kind, el)}
            >
              <div
                className="prod-audio-lane-canvas"
                data-testid={`audio-lane-canvas-${kind}`}
                onClick={(event) => {
                  if (event.target !== event.currentTarget) return;
                  const rect = event.currentTarget.getBoundingClientRect();
                  const offsetX = Math.max(0, event.clientX - rect.left);
                  const nextSec = Math.max(0, Math.min(seekMaxSeconds, offsetX / safePps));
                  onSeek(Number(nextSec.toFixed(3)));
                }}
                style={{ inlineSize: `${trackWidthPx}px` }}
              >
                <div
                  aria-hidden
                  className="prod-audio-playhead"
                  data-testid={`audio-playhead-${kind}`}
                  style={{ insetInlineStart: `${playheadLeftPx}px` }}
                />

                {laneItems.length === 0 ? (
                  <span className="prod-audio-lane-empty" data-testid={`audio-lane-empty-${kind}`}>
                    {t("无音频")}
                  </span>
                ) : (() => {
                  const positioned = laneItems.map((item) => {
                    const isDragging = dragState?.trackId === item.track.id;
                    const displayStart = isDragging ? dragState.previewStart : item.resolvedStartSeconds;
                    const displayEnd = isDragging ? dragState.previewEnd : item.resolvedEndSeconds;
                    const displayDur = Math.max(MIN_AUDIO_CLIP_SECONDS, displayEnd - displayStart);
                    const leftPx = Math.round(displayStart * safePps);
                    const rawWidthPx = Math.max(1, Math.round(displayDur * safePps));
                    return { item, isDragging, displayStart, displayEnd, leftPx, rawWidthPx };
                  });
                  const sortedLefts = positioned.map((entry) => entry.leftPx).sort((a, b) => a - b);
                  return positioned.map(({ item, isDragging, displayStart, displayEnd, leftPx, rawWidthPx }) => {
                    const nextLeftPx = sortedLefts.find((otherLeft) => otherLeft > leftPx) ?? null;
                    const widthPx = computeTimelineClipWidthPx(rawWidthPx, leftPx, nextLeftPx, MIN_AUDIO_VISUAL_PX, 8);
                    const isCompact = widthPx < 44;
                    const isSelected = selectedTrackId === item.track.id;
                    const isClipMuted = item.track.muted === true || !laneAudible;
                    const isMissing = item.availability === "missing" || item.availability === "unreadable" || item.availability === "unbound";
                    const volumePct = Math.round((item.track.volume ?? 1) * 100);
                    const hasFade = (item.track.fadeInSeconds ?? 0) > 0 || (item.track.fadeOutSeconds ?? 0) > 0;
                    const isLoop = item.track.loop === true;

                    return (
                      <div
                        className={cn(
                          "prod-audio-clip",
                          `is-${kind}`,
                          isSelected && "is-selected",
                          isClipMuted && "is-muted",
                          isMissing && "is-missing",
                          isDragging && "is-dragging",
                          isCompact && "is-compact",
                        )}
                        data-availability={item.availability}
                        data-clip-end={displayEnd.toFixed(3)}
                        data-clip-start={displayStart.toFixed(3)}
                        data-compact={isCompact ? "true" : undefined}
                        data-lane-kind={kind}
                        data-testid={`audio-clip-${item.track.id}`}
                        key={item.track.id}
                        onClick={(event) => {
                          event.stopPropagation();
                          if (suppressClickTrackIdRef.current === item.track.id) {
                            suppressClickTrackIdRef.current = null;
                            return;
                          }
                          onSelectTrack(item.track.id);
                          onSeek(displayStart);
                        }}
                        onKeyDown={(event) => {
                          if (isImeComposing(event)) return;
                          if (event.key === "Enter" || event.key === " ") {
                            event.preventDefault();
                            onSelectTrack(item.track.id);
                            onSeek(displayStart);
                          } else if ((event.key === "Delete" || event.key === "Backspace") && !disabled) {
                            event.preventDefault();
                            onDeleteTrack(item.track.id);
                          }
                        }}
                        onPointerDown={(event) => startDrag(event, "move", item)}
                        role="button"
                        style={{
                          insetInlineStart: `${leftPx}px`,
                          inlineSize: `${widthPx}px`,
                        }}
                        tabIndex={0}
                        title={item.issueMessage ?? `${item.label} · ${displayStart.toFixed(1)}s–${displayEnd.toFixed(1)}s`}
                      >
                        <span
                          aria-label={t("左端裁切")}
                          className="prod-audio-clip-handle is-left"
                          data-testid={`audio-clip-trim-left-${item.track.id}`}
                          onClick={(event) => event.stopPropagation()}
                          onPointerDown={(event) => startDrag(event, "trim-left", item)}
                        />

                        <div className="prod-audio-clip-body">
                          <span className="prod-audio-clip-name">{item.label}</span>
                          <span className="prod-audio-clip-badges">
                            {isMissing && (
                              <span
                                className="prod-audio-clip-tag is-danger"
                                data-testid={`audio-clip-missing-${item.track.id}`}
                              >
                                <AlertTriangle aria-hidden size={10} />
                                {item.availability === "unreadable"
                                  ? t("不可读")
                                  : item.availability === "unbound"
                                    ? t("未绑定")
                                    : t("缺文件")}
                              </span>
                            )}
                            {item.track.muted === true && (
                              <span className="prod-audio-clip-tag" title={t("片段静音")}>
                                <VolumeX aria-hidden size={10} />
                              </span>
                            )}
                            {volumePct !== 100 && (
                              <span className="prod-audio-clip-tag is-meta tabular-nums">{volumePct}%</span>
                            )}
                            {hasFade && (
                              <span className="prod-audio-clip-tag is-meta" title={t("已设淡入淡出")}>
                                {t("淡")}
                              </span>
                            )}
                            {isLoop && (
                              <span className="prod-audio-clip-tag is-meta" title={t("循环铺满")}>
                                <Repeat aria-hidden size={10} />
                              </span>
                            )}
                          </span>
                        </div>

                        <button
                          aria-label={t("删除音频")}
                          className="prod-audio-clip-delete"
                          data-testid={`audio-clip-delete-${item.track.id}`}
                          disabled={disabled}
                          onClick={(event) => {
                            event.stopPropagation();
                            onDeleteTrack(item.track.id);
                          }}
                          onPointerDown={(event) => event.stopPropagation()}
                          title={t("删除音频")}
                          type="button"
                        >
                          <Trash2 aria-hidden size={10} />
                        </button>

                        <span
                          aria-label={t("右端裁切")}
                          className="prod-audio-clip-handle is-right"
                          data-testid={`audio-clip-trim-right-${item.track.id}`}
                          onClick={(event) => event.stopPropagation()}
                          onPointerDown={(event) => startDrag(event, "trim-right", item)}
                        />
                      </div>
                    );
                  });
                })()}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
