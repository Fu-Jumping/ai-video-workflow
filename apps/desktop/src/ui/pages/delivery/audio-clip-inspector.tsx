// Step 6 紧凑暗房音频片段检查器：
// - 展示并编辑选中音频片段：名称、轨道切换（配音/配乐/音效）、素材库选用/导入、起止与入点秒数及时间码、
//   0%–200% 音量滑块与快捷档位、淡入淡出秒数、循环铺满、静音、对齐游标、铺满全片、复制与删除。
import {
  AlertTriangle,
  AlignStartVertical,
  Copy,
  Film,
  FolderPlus,
  Maximize2,
  Repeat,
  Trash2,
  Volume2,
  VolumeX,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Badge } from "../../components/ui/badge.js";
import type {
  AudioTrackExtensionItemStored,
  AudioTrackKind,
  ProjectAudioAssetItem,
} from "../../lib/delivery-client.js";
import { useT } from "../../lib/i18n.js";
import { isImeComposing } from "../../lib/keyboard-guards.js";
import { cn } from "../../lib/utils.js";
import { formatTimecode } from "./ab-video-player.js";
import type { LiveAudioTrackItem } from "./audio-tracks-panel.js";

const MIN_AUDIO_CLIP_SECONDS = 0.2;
const VOLUME_PRESETS = [30, 100, 150] as const;

export interface AudioClipInspectorProps {
  item: LiveAudioTrackItem;
  audioAssets: ProjectAudioAssetItem[];
  playheadSeconds: number;
  totalDurationSeconds: number;
  fps: number;
  disabled?: boolean;
  importBusy?: boolean;
  onPatch: (patch: Partial<AudioTrackExtensionItemStored>) => void;
  onReplaceWithAsset: (asset: ProjectAudioAssetItem) => void;
  onImportReplace: () => void;
  onAlignToPlayhead: () => void;
  onFitToTimeline: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
  onCloseSelection?: () => void;
}

function quantizeFrame(seconds: number, fps: number): number {
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 24;
  return Number((Math.round(seconds * safeFps) / safeFps).toFixed(4));
}

export function AudioClipInspector({
  item,
  audioAssets,
  playheadSeconds,
  totalDurationSeconds,
  fps,
  disabled = false,
  importBusy = false,
  onPatch,
  onReplaceWithAsset,
  onImportReplace,
  onAlignToPlayhead,
  onFitToTimeline,
  onDuplicate,
  onDelete,
  onCloseSelection,
}: AudioClipInspectorProps) {
  const { t } = useT();
  const { track } = item;
  const volumePct = Math.round((track.volume ?? 1) * 100);
  const fadeIn = track.fadeInSeconds ?? 0;
  const fadeOut = track.fadeOutSeconds ?? 0;
  const trimStart = track.trimStartSeconds ?? 0;
  const isMuted = track.muted === true;
  const isLoop = track.loop === true;
  const isMissing = item.availability !== "ready";
  const sourceDuration =
    typeof track.sourceDurationSeconds === "number" &&
    Number.isFinite(track.sourceDurationSeconds) &&
    track.sourceDurationSeconds > 0
      ? track.sourceDurationSeconds
      : null;

  const startDisplayValue = Number(item.resolvedStartSeconds.toFixed(3));
  const endDisplayValue = Number(item.resolvedEndSeconds.toFixed(3));
  const trimStartDisplayValue = Number(trimStart.toFixed(3));

  const [startDraft, setStartDraft] = useState(() => String(startDisplayValue));
  const [endDraft, setEndDraft] = useState(() => String(endDisplayValue));
  const [trimStartDraft, setTrimStartDraft] = useState(() => String(trimStartDisplayValue));
  const [fadeInDraft, setFadeInDraft] = useState(() => String(fadeIn));
  const [fadeOutDraft, setFadeOutDraft] = useState(() => String(fadeOut));

  const editingStartRef = useRef(false);
  const editingEndRef = useRef(false);
  const editingTrimStartRef = useRef(false);
  const editingFadeInRef = useRef(false);
  const editingFadeOutRef = useRef(false);
  const dirtyStartRef = useRef(false);
  const dirtyEndRef = useRef(false);
  const dirtyTrimStartRef = useRef(false);
  const dirtyFadeInRef = useRef(false);
  const dirtyFadeOutRef = useRef(false);

  useEffect(() => {
    editingStartRef.current = false;
    editingEndRef.current = false;
    editingTrimStartRef.current = false;
    editingFadeInRef.current = false;
    editingFadeOutRef.current = false;
    dirtyStartRef.current = false;
    dirtyEndRef.current = false;
    dirtyTrimStartRef.current = false;
    dirtyFadeInRef.current = false;
    dirtyFadeOutRef.current = false;
    setStartDraft(String(startDisplayValue));
    setEndDraft(String(endDisplayValue));
    setTrimStartDraft(String(trimStartDisplayValue));
    setFadeInDraft(String(fadeIn));
    setFadeOutDraft(String(fadeOut));
  }, [track.id]);

  useEffect(() => {
    if (!editingStartRef.current) {
      dirtyStartRef.current = false;
      setStartDraft(String(startDisplayValue));
    }
  }, [startDisplayValue]);

  useEffect(() => {
    if (!editingEndRef.current) {
      dirtyEndRef.current = false;
      setEndDraft(String(endDisplayValue));
    }
  }, [endDisplayValue]);

  useEffect(() => {
    if (!editingTrimStartRef.current) {
      dirtyTrimStartRef.current = false;
      setTrimStartDraft(String(trimStartDisplayValue));
    }
  }, [trimStartDisplayValue]);

  useEffect(() => {
    if (!editingFadeInRef.current) {
      dirtyFadeInRef.current = false;
      setFadeInDraft(String(fadeIn));
    }
  }, [fadeIn]);

  useEffect(() => {
    if (!editingFadeOutRef.current) {
      dirtyFadeOutRef.current = false;
      setFadeOutDraft(String(fadeOut));
    }
  }, [fadeOut]);

  const commitStart = (raw: string) => {
    editingStartRef.current = false;
    if (disabled || !dirtyStartRef.current) {
      dirtyStartRef.current = false;
      setStartDraft(String(startDisplayValue));
      return;
    }
    dirtyStartRef.current = false;
    const parsed = Number(raw);
    if (raw.trim() === "" || !Number.isFinite(parsed) || parsed < 0) {
      setStartDraft(String(startDisplayValue));
      return;
    }
    const nextStart = quantizeFrame(parsed, fps);
    const curEnd = item.resolvedEndSeconds;
    const nextEnd = curEnd - nextStart < MIN_AUDIO_CLIP_SECONDS ? quantizeFrame(nextStart + MIN_AUDIO_CLIP_SECONDS, fps) : curEnd;
    setStartDraft(String(Number(nextStart.toFixed(3))));
    setEndDraft(String(Number(nextEnd.toFixed(3))));
    if (Math.abs(nextStart - item.resolvedStartSeconds) <= 1e-4 && Math.abs(nextEnd - curEnd) <= 1e-4) {
      return;
    }
    onPatch({ startSeconds: nextStart, endSeconds: nextEnd });
  };

  const commitEnd = (raw: string) => {
    editingEndRef.current = false;
    if (disabled || !dirtyEndRef.current) {
      dirtyEndRef.current = false;
      setEndDraft(String(endDisplayValue));
      return;
    }
    dirtyEndRef.current = false;
    const parsed = Number(raw);
    if (raw.trim() === "" || !Number.isFinite(parsed) || parsed < 0) {
      setEndDraft(String(endDisplayValue));
      return;
    }
    const minEnd = quantizeFrame(item.resolvedStartSeconds + MIN_AUDIO_CLIP_SECONDS, fps);
    const maxEnd =
      !isLoop && sourceDuration !== null
        ? item.resolvedStartSeconds + Math.max(MIN_AUDIO_CLIP_SECONDS, sourceDuration - trimStart)
        : Number.POSITIVE_INFINITY;
    const nextEnd = Math.max(minEnd, Math.min(maxEnd, quantizeFrame(parsed, fps)));
    setEndDraft(String(Number(nextEnd.toFixed(3))));
    if (Math.abs(nextEnd - item.resolvedEndSeconds) <= 1e-4) {
      return;
    }
    onPatch({ endSeconds: nextEnd });
  };

  const commitTrimStart = (raw: string) => {
    editingTrimStartRef.current = false;
    if (disabled || !dirtyTrimStartRef.current) {
      dirtyTrimStartRef.current = false;
      setTrimStartDraft(String(trimStartDisplayValue));
      return;
    }
    dirtyTrimStartRef.current = false;
    const parsed = Number(raw);
    if (raw.trim() === "" || !Number.isFinite(parsed) || parsed < 0) {
      setTrimStartDraft(String(trimStartDisplayValue));
      return;
    }
    const maxTrimStart =
      sourceDuration !== null ? Math.max(0, sourceDuration - MIN_AUDIO_CLIP_SECONDS) : Number.POSITIVE_INFINITY;
    const nextTrimStart = Math.max(0, Math.min(maxTrimStart, quantizeFrame(parsed, fps)));
    setTrimStartDraft(String(Number(nextTrimStart.toFixed(3))));
    let nextEnd = item.resolvedEndSeconds;
    if (!isLoop && sourceDuration !== null) {
      const maxEndForTrim = item.resolvedStartSeconds + Math.max(MIN_AUDIO_CLIP_SECONDS, sourceDuration - nextTrimStart);
      if (nextEnd > maxEndForTrim + 1e-4) {
        nextEnd = Math.max(item.resolvedStartSeconds + MIN_AUDIO_CLIP_SECONDS, maxEndForTrim);
        setEndDraft(String(Number(nextEnd.toFixed(3))));
      }
    }
    const trimChanged = Math.abs(nextTrimStart - trimStart) > 1e-4;
    const endChanged = Math.abs(nextEnd - item.resolvedEndSeconds) > 1e-4;
    if (!trimChanged && !endChanged) {
      return;
    }
    onPatch({
      trimStartSeconds: nextTrimStart,
      ...(endChanged ? { endSeconds: nextEnd } : {}),
    });
  };

  const commitFade = (field: "fadeInSeconds" | "fadeOutSeconds", raw: string) => {
    const isFadeIn = field === "fadeInSeconds";
    const editingRef = isFadeIn ? editingFadeInRef : editingFadeOutRef;
    const dirtyRef = isFadeIn ? dirtyFadeInRef : dirtyFadeOutRef;
    const setDraft = isFadeIn ? setFadeInDraft : setFadeOutDraft;
    const currentValue = isFadeIn ? fadeIn : fadeOut;
    editingRef.current = false;
    if (disabled || !dirtyRef.current) {
      dirtyRef.current = false;
      setDraft(String(currentValue));
      return;
    }
    dirtyRef.current = false;
    const parsed = Number(raw);
    if (raw.trim() === "" || !Number.isFinite(parsed)) {
      setDraft(String(currentValue));
      return;
    }
    const clamped = Math.max(0, Math.min(30, Number(parsed.toFixed(2))));
    setDraft(String(clamped));
    if (Math.abs(clamped - currentValue) <= 1e-4) {
      return;
    }
    onPatch({ [field]: clamped });
  };

  const handleVolumePct = (pct: number) => {
    const clampedPct = Math.max(0, Math.min(200, Math.round(pct)));
    onPatch({ volume: Number((clampedPct / 100).toFixed(2)) });
  };

  const kindOptions: ReadonlyArray<{ kind: AudioTrackKind; label: string }> = [
    { kind: "dubbing", label: t("配音") },
    { kind: "bgm", label: t("配乐") },
    { kind: "sfx", label: t("音效") },
  ];

  const currentRelPath = track.relativePath ?? "";
  const assetInLibrary = audioAssets.some((a) => a.relativePath === currentRelPath);

  return (
    <div className="prod-field-group prod-audio-inspector" data-testid="audio-clip-inspector">
      <div className="prod-shot-card-top">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className={cn("prod-audio-dot", `is-${track.kind}`)} aria-hidden />
          <span className="text-[12px] font-semibold truncate">{t("音频属性")}</span>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {isMissing ? (
            <Badge data-testid="audio-inspector-availability" variant="destructive">
              <AlertTriangle aria-hidden className="mr-0.5 inline" size={11} />
              {item.availability === "unreadable"
                ? t("不可读")
                : item.availability === "unbound"
                  ? t("未绑定")
                  : t("缺文件")}
            </Badge>
          ) : (
            <Badge data-testid="audio-inspector-availability" variant="secondary">
              {t("已就绪")}
            </Badge>
          )}
          {onCloseSelection && (
            <button
              aria-label={t("返回视频片段属性")}
              className="prod-icon-btn prod-icon-btn--sm"
              data-testid="audio-inspector-back-video"
              onClick={onCloseSelection}
              title={t("返回视频片段属性")}
              type="button"
            >
              <Film aria-hidden size={14} />
            </button>
          )}
        </div>
      </div>

      {item.issueMessage && (
        <p className="text-[11px] text-[var(--wb-warn)]" data-testid="audio-inspector-issue">
          {item.issueMessage}
        </p>
      )}

      {/* 名称 */}
      <label className="flex flex-col gap-1 text-[11px]">
        <span className="text-[var(--wb-ink-2)]">{t("名称")}</span>
        <input
          className="wb-input"
          data-testid="audio-inspector-label"
          disabled={disabled}
          maxLength={200}
          onChange={(e) => onPatch({ label: e.target.value })}
          placeholder={t("音频片段名称")}
          value={track.label ?? item.label}
        />
      </label>

      {/* 轨道切换 */}
      <div className="flex flex-col gap-1 text-[11px]">
        <span className="text-[var(--wb-ink-2)]">{t("轨道")}</span>
        <div aria-label={t("音频轨道")} className="wb-seg-pill prod-seg-tray w-full" data-testid="audio-inspector-kind" role="group">
          {kindOptions.map((opt) => (
            <button
              aria-pressed={track.kind === opt.kind}
              className="flex-1"
              data-testid={`audio-inspector-kind-${opt.kind}`}
              disabled={disabled}
              key={opt.kind}
              onClick={() => onPatch({ kind: opt.kind })}
              type="button"
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* 项目音频素材库选用 / 导入替换 */}
      <div className="flex flex-col gap-1 text-[11px]">
        <div className="flex items-center justify-between gap-1">
          <span className="text-[var(--wb-ink-2)]">{t("音频素材")}</span>
          <button
            aria-label={t("导入音频")}
            className="prod-icon-btn prod-icon-btn--sm"
            data-testid="audio-inspector-import-btn"
            disabled={disabled || importBusy}
            onClick={onImportReplace}
            title={t("导入音频")}
            type="button"
          >
            <FolderPlus aria-hidden size={14} />
          </button>
        </div>
        <select
          aria-label={t("音频素材")}
          className="wb-select"
          data-testid="audio-inspector-asset-select"
          disabled={disabled}
          onChange={(e) => {
            const chosen = audioAssets.find((a) => a.relativePath === e.target.value);
            if (chosen) onReplaceWithAsset(chosen);
          }}
          value={currentRelPath}
        >
          {!currentRelPath && <option value="">{t("未选择素材")}</option>}
          {currentRelPath && !assetInLibrary && (
            <option value={currentRelPath}>{currentRelPath.split("/").pop() ?? currentRelPath}</option>
          )}
          {audioAssets.map((asset) => (
            <option key={asset.relativePath} value={asset.relativePath}>
              {asset.durationSeconds !== null
                ? `${asset.fileName} (${asset.durationSeconds.toFixed(1)}s)`
                : asset.fileName}
            </option>
          ))}
        </select>
      </div>

      {/* 起止与入点控制（附时间码） */}
      <div className="prod-audio-timing-grid text-[11px]">
        <label className="prod-audio-timing-field">
          <span className="prod-audio-timing-head">
            <span className="prod-audio-timing-label">{t("起点(s)")}</span>
            <code className="prod-audio-timing-tc" data-testid="audio-inspector-start-tc">
              {formatTimecode(item.resolvedStartSeconds, fps)}
            </code>
          </span>
          <input
            className="wb-input tabular-nums"
            data-testid="audio-inspector-start"
            disabled={disabled}
            min={0}
            onBlur={(e) => commitStart(e.target.value)}
            onChange={(e) => {
              editingStartRef.current = true;
              dirtyStartRef.current = true;
              setStartDraft(e.target.value);
            }}
            onFocus={() => {
              editingStartRef.current = true;
            }}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if (e.key === "Enter") {
                commitStart(startDraft);
              } else if (e.key === "Escape") {
                editingStartRef.current = false;
                dirtyStartRef.current = false;
                setStartDraft(String(startDisplayValue));
              }
            }}
            step={0.1}
            type="number"
            value={startDraft}
          />
        </label>
        <label className="prod-audio-timing-field">
          <span className="prod-audio-timing-head">
            <span className="prod-audio-timing-label">{t("终点(s)")}</span>
            <code className="prod-audio-timing-tc" data-testid="audio-inspector-end-tc">
              {formatTimecode(item.resolvedEndSeconds, fps)}
            </code>
          </span>
          <input
            className="wb-input tabular-nums"
            data-testid="audio-inspector-end"
            disabled={disabled}
            min={MIN_AUDIO_CLIP_SECONDS}
            onBlur={(e) => commitEnd(e.target.value)}
            onChange={(e) => {
              editingEndRef.current = true;
              dirtyEndRef.current = true;
              setEndDraft(e.target.value);
            }}
            onFocus={() => {
              editingEndRef.current = true;
            }}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if (e.key === "Enter") {
                commitEnd(endDraft);
              } else if (e.key === "Escape") {
                editingEndRef.current = false;
                dirtyEndRef.current = false;
                setEndDraft(String(endDisplayValue));
              }
            }}
            step={0.1}
            type="number"
            value={endDraft}
          />
        </label>
        <label className="prod-audio-timing-field">
          <span className="prod-audio-timing-head">
            <span className="prod-audio-timing-label">{t("源入点(s)")}</span>
            <code className="prod-audio-timing-tc">
              {formatTimecode(trimStart, fps)}
            </code>
          </span>
          <input
            className="wb-input tabular-nums"
            data-testid="audio-inspector-trim-start"
            disabled={disabled}
            min={0}
            onBlur={(e) => commitTrimStart(e.target.value)}
            onChange={(e) => {
              editingTrimStartRef.current = true;
              dirtyTrimStartRef.current = true;
              setTrimStartDraft(e.target.value);
            }}
            onFocus={() => {
              editingTrimStartRef.current = true;
            }}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if (e.key === "Enter") {
                commitTrimStart(trimStartDraft);
              } else if (e.key === "Escape") {
                editingTrimStartRef.current = false;
                dirtyTrimStartRef.current = false;
                setTrimStartDraft(String(trimStartDisplayValue));
              }
            }}
            step={0.1}
            type="number"
            value={trimStartDraft}
          />
        </label>
      </div>

      {/* 音量 0%-200% + 快捷预设 */}
      <div className="flex flex-col gap-1.5 text-[11px]">
        <div className="flex items-center justify-between">
          <span className="text-[var(--wb-ink-2)]">{t("音量")}</span>
          <code className="font-mono tabular-nums text-[var(--wb-ink)]" data-testid="audio-inspector-volume-value">
            {volumePct}%
          </code>
        </div>
        <input
          aria-label={t("音频音量")}
          className="prod-audio-slider"
          data-testid="audio-inspector-volume-slider"
          disabled={disabled}
          max={200}
          min={0}
          onChange={(e) => handleVolumePct(Number(e.target.value))}
          step={5}
          type="range"
          value={volumePct}
        />
        <div aria-label={t("音量")} className="wb-seg-pill prod-seg-tray w-full" role="group">
          {VOLUME_PRESETS.map((preset) => (
            <button
              aria-pressed={volumePct === preset}
              className="flex-1 tabular-nums"
              data-testid={`audio-inspector-vol-${preset}`}
              disabled={disabled}
              key={preset}
              onClick={() => handleVolumePct(preset)}
              type="button"
            >
              {preset}%
            </button>
          ))}
        </div>
      </div>

      {/* 淡入 / 淡出 */}
      <div className="prod-field-grid text-[11px]">
        <label className="flex flex-col gap-1">
          <span className="text-[var(--wb-ink-2)]">{t("淡入(s)")}</span>
          <input
            className="wb-input tabular-nums"
            data-testid="audio-inspector-fade-in"
            disabled={disabled}
            max={30}
            min={0}
            onBlur={(e) => commitFade("fadeInSeconds", e.target.value)}
            onChange={(e) => {
              editingFadeInRef.current = true;
              dirtyFadeInRef.current = true;
              setFadeInDraft(e.target.value);
            }}
            onFocus={() => {
              editingFadeInRef.current = true;
            }}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if (e.key === "Enter") {
                commitFade("fadeInSeconds", fadeInDraft);
              } else if (e.key === "Escape") {
                editingFadeInRef.current = false;
                dirtyFadeInRef.current = false;
                setFadeInDraft(String(fadeIn));
              }
            }}
            step={0.1}
            type="number"
            value={fadeInDraft}
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-[var(--wb-ink-2)]">{t("淡出(s)")}</span>
          <input
            className="wb-input tabular-nums"
            data-testid="audio-inspector-fade-out"
            disabled={disabled}
            max={30}
            min={0}
            onBlur={(e) => commitFade("fadeOutSeconds", e.target.value)}
            onChange={(e) => {
              editingFadeOutRef.current = true;
              dirtyFadeOutRef.current = true;
              setFadeOutDraft(e.target.value);
            }}
            onFocus={() => {
              editingFadeOutRef.current = true;
            }}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if (e.key === "Enter") {
                commitFade("fadeOutSeconds", fadeOutDraft);
              } else if (e.key === "Escape") {
                editingFadeOutRef.current = false;
                dirtyFadeOutRef.current = false;
                setFadeOutDraft(String(fadeOut));
              }
            }}
            step={0.1}
            type="number"
            value={fadeOutDraft}
          />
        </label>
      </div>

      {/* 6 图标无框工具条：对齐游标 / 铺满全片 / 静音 / 循环 / 复制 / 删除 */}
      <div className="prod-inspector-actions">
        <button
          aria-label={t("对齐游标")}
          className="prod-icon-btn prod-icon-btn--md"
          data-testid="audio-inspector-align-playhead"
          disabled={disabled}
          onClick={onAlignToPlayhead}
          title={`${t("对齐游标")} (${formatTimecode(playheadSeconds, fps)})`}
          type="button"
        >
          <AlignStartVertical aria-hidden size={15} />
        </button>
        <button
          aria-label={t("铺满全片")}
          className="prod-icon-btn prod-icon-btn--md"
          data-testid="audio-inspector-fit-timeline"
          disabled={disabled || totalDurationSeconds <= 0}
          onClick={onFitToTimeline}
          title={`${t("铺满全片")} (${formatTimecode(totalDurationSeconds, fps)})`}
          type="button"
        >
          <Maximize2 aria-hidden size={15} />
        </button>
        <button
          aria-label={isMuted ? t("静音") : t("有声")}
          aria-pressed={isMuted}
          className={cn("prod-icon-btn prod-icon-btn--md", isMuted && "is-warn-active")}
          data-testid="audio-inspector-mute"
          disabled={disabled}
          onClick={() => onPatch({ muted: !isMuted })}
          title={isMuted ? t("取消静音") : t("静音")}
          type="button"
        >
          {isMuted ? <VolumeX aria-hidden size={15} /> : <Volume2 aria-hidden size={15} />}
        </button>
        <button
          aria-label={t("循环")}
          aria-pressed={isLoop}
          className="prod-icon-btn prod-icon-btn--md"
          data-testid="audio-inspector-loop"
          disabled={disabled}
          onClick={() => onPatch({ loop: !isLoop })}
          title={t("循环")}
          type="button"
        >
          <Repeat aria-hidden size={15} />
        </button>
        <button
          aria-label={t("复制")}
          className="prod-icon-btn prod-icon-btn--md"
          data-testid="audio-inspector-duplicate"
          disabled={disabled}
          onClick={onDuplicate}
          title={t("复制")}
          type="button"
        >
          <Copy aria-hidden size={15} />
        </button>
        <button
          aria-label={t("删除")}
          className="prod-icon-btn prod-icon-btn--md is-danger"
          data-testid="audio-inspector-delete"
          disabled={disabled}
          onClick={onDelete}
          title={t("删除")}
          type="button"
        >
          <Trash2 aria-hidden size={15} />
        </button>
      </div>
    </div>
  );
}
