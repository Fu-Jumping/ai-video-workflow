// Step 6 成片时间线双 <video> A/B 预卷引擎 + rVFC 24fps 时间码播放器（严格零转场硬切；支持静音/循环/灯箱全屏/空格键播控）。
import {
  ChevronLeft,
  ChevronRight,
  Expand,
  Maximize,
  Minimize2,
  Pause,
  Play,
  Repeat,
  RotateCcw,
  Scan,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { useT } from "../../lib/i18n.js";
import { USER_TEXT_ATTR, UserText } from "../../components/user-text.js";
import { isImeComposing } from "../../lib/keyboard-guards.js";
import { mediaFileUrl } from "../../lib/media-files.js";
import { cn } from "../../lib/utils.js";
import type { SequenceFitMode, SequenceSegmentView, SequenceSubtitleView } from "../../lib/delivery-client.js";
import {
  createDefaultAudioLaneState,
  MultiTrackAudioMixer,
  type AudioLaneControlState,
  type AudioMixerTrackInput,
} from "./audio-mixer.js";

export interface TimelineWindow {
  segment: SequenceSegmentView;
  index: number;
  startSeconds: number;
  endSeconds: number;
  durationSeconds: number;
}

export function formatTimecode(seconds: number, fps = 24): string {
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 24;
  const nominalFps = Math.max(1, Math.round(safeFps));
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const totalFrames = Math.round(safe * nominalFps);
  const ff = totalFrames % nominalFps;
  const totalSecs = Math.floor(totalFrames / nominalFps);
  const ss = totalSecs % 60;
  const mm = Math.floor(totalSecs / 60);
  return `${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}:${String(ff).padStart(2, "0")}`;
}

export function buildTimelineWindows(segments: SequenceSegmentView[]): {
  windows: TimelineWindow[];
  totalDurationSeconds: number;
} {
  const windows: TimelineWindow[] = [];
  let cursor = 0;
  for (const [index, segment] of segments.entries()) {
    const dur =
      segment.selection.effectiveSeconds ??
      (segment.trimEndSeconds !== null
        ? Math.max(0.2, segment.trimEndSeconds - segment.trimStartSeconds)
        : segment.clipType === "missing_placeholder"
          ? 2
          : 3);
    const durationSeconds = segment.recalculationBlocked ? 0.5 : Math.max(0.2, dur);
    windows.push({
      segment,
      index,
      startSeconds: cursor,
      endSeconds: cursor + durationSeconds,
      durationSeconds,
    });
    cursor += durationSeconds;
  }
  return { windows, totalDurationSeconds: cursor };
}

type RvfVideoElement = HTMLVideoElement & {
  requestVideoFrameCallback?: (cb: (now: number, metadata: { mediaTime: number }) => void) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
};

const DEFAULT_LANE_STATE = createDefaultAudioLaneState();

export function AbVideoPlayer({
  projectRoot,
  segments,
  subtitles,
  audioTracks,
  audioLaneState,
  fps = 24,
  aspectRatio = "16:9",
  playheadSeconds,
  onPlayheadChange,
  onActiveFitOverrideChange,
}: {
  projectRoot: string;
  segments: SequenceSegmentView[];
  subtitles: SequenceSubtitleView[];
  audioTracks?: AudioMixerTrackInput[];
  audioLaneState?: AudioLaneControlState;
  fps?: number;
  aspectRatio?: string;
  playheadSeconds?: number;
  onPlayheadChange?: (seconds: number) => void;
  onActiveFitOverrideChange?: (usageId: string, fitMode: SequenceFitMode) => void;
}) {
  const { t } = useT();
  const { windows, totalDurationSeconds } = useMemo(() => buildTimelineWindows(segments), [segments]);
  const [internalTime, setInternalTime] = useState(0);
  const rawCurrentTime = playheadSeconds !== undefined ? playheadSeconds : internalTime;
  const currentTime = Math.max(0, Math.min(totalDurationSeconds, Number.isFinite(rawCurrentTime) ? rawCurrentTime : 0));

  const currentTimeRef = useRef(currentTime);
  currentTimeRef.current = currentTime;
  const onPlayheadChangeRef = useRef(onPlayheadChange);
  onPlayheadChangeRef.current = onPlayheadChange;
  const totalDurationRef = useRef(totalDurationSeconds);
  totalDurationRef.current = totalDurationSeconds;
  const playheadControlledRef = useRef(playheadSeconds !== undefined);
  playheadControlledRef.current = playheadSeconds !== undefined;

  const setTime = useCallback((next: number | ((prev: number) => number)) => {
    const maxDur = totalDurationRef.current;
    const raw = typeof next === "function" ? next(currentTimeRef.current) : next;
    const clamped = Math.max(0, Math.min(maxDur, Number.isFinite(raw) ? raw : 0));
    currentTimeRef.current = clamped;
    if (!playheadControlledRef.current) setInternalTime(clamped);
    onPlayheadChangeRef.current?.(clamped);
  }, []);

  const [isPlaying, setIsPlaying] = useState(false);
  const isPlayingRef = useRef(isPlaying);
  isPlayingRef.current = isPlaying;
  const [globalFit, setGlobalFit] = useState<SequenceFitMode>("contain");
  const [globalMuted, setGlobalMuted] = useState(false);
  const [loopEnabled, setLoopEnabled] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [failedMediaUrls, setFailedMediaUrls] = useState<Set<string>>(() => new Set());
  const [mediaRetryCounts, setMediaRetryCounts] = useState<Record<string, number>>({});
  const lightboxTriggerRef = useRef<HTMLButtonElement | null>(null);
  const lightboxDialogRef = useRef<HTMLDivElement | null>(null);
  const windowsRef = useRef(windows);
  windowsRef.current = windows;
  const audioSyncParamsRef = useRef({
    projectRoot,
    tracks: audioTracks ?? [],
    laneState: audioLaneState ?? DEFAULT_LANE_STATE,
    totalDurationSeconds,
    globalMuted,
  });
  audioSyncParamsRef.current = {
    projectRoot,
    tracks: audioTracks ?? [],
    laneState: audioLaneState ?? DEFAULT_LANE_STATE,
    totalDurationSeconds,
    globalMuted,
  };

  const buildMediaUrl = useCallback(
    (absPath: string): string => {
      const retryCount = mediaRetryCounts[absPath] ?? 0;
      return retryCount > 0 ? mediaFileUrl(absPath, projectRoot, { cacheKey: `retry-${retryCount}` }) : mediaFileUrl(absPath, projectRoot);
    },
    [mediaRetryCounts, projectRoot],
  );

  const segmentsMediaKey = useMemo(
    () =>
      segments
        .map((seg) =>
          [
            seg.usageId,
            seg.clipType,
            seg.selection.absolutePath ?? "",
            seg.stillImage.status,
            seg.stillImage.absolutePath ?? "",
          ].join(":"),
        )
        .join("|"),
    [segments],
  );

  useEffect(() => {
    setFailedMediaUrls((prev) => (prev.size === 0 ? prev : new Set()));
    setMediaRetryCounts((prev) => (Object.keys(prev).length === 0 ? prev : {}));
    audioMixerRef.current?.clearFailedUrls();
  }, [projectRoot]);

  useEffect(() => {
    const referencedUrls = new Set<string>();
    for (const seg of segments) {
      if (seg.clipType === "video" && seg.selection.absolutePath !== null) {
        const u = buildMediaUrl(seg.selection.absolutePath);
        if (u) referencedUrls.add(u);
      } else if (
        (seg.clipType === "intentional_still" || seg.clipType === "placeholder_still") &&
        seg.stillImage.status === "available" &&
        seg.stillImage.absolutePath !== null
      ) {
        const u = buildMediaUrl(seg.stillImage.absolutePath);
        if (u) referencedUrls.add(u);
      }
    }
    setFailedMediaUrls((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const url of prev) {
        if (referencedUrls.has(url)) {
          next.add(url);
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [buildMediaUrl, segments, segmentsMediaKey]);

  const handleMediaError = useCallback((url: string | undefined, isActive: boolean) => {
    if (!url) return;
    setFailedMediaUrls((prev) => {
      if (prev.has(url)) return prev;
      const next = new Set(prev);
      next.add(url);
      return next;
    });
    if (isActive) {
      setIsPlaying(false);
    }
  }, []);

  const clearMediaError = useCallback((url: string | undefined) => {
    if (!url) return;
    setFailedMediaUrls((prev) => {
      if (!prev.has(url)) return prev;
      const next = new Set(prev);
      next.delete(url);
      return next;
    });
  }, []);

  // 灯箱全屏态下保持同一 DOM 树不卸载 <video>，以 effect 维护焦点闭环、Esc 关闭与焦点归还。
  useEffect(() => {
    if (!lightboxOpen) return;
    const dialog = lightboxDialogRef.current;
    if (!dialog) return;
    const priorFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusables = () =>
      Array.from(
        dialog.querySelectorAll<HTMLElement>("button, input, select, textarea, a[href], summary, [tabindex]"),
      ).filter((element) => {
        if (
          element.tabIndex < 0 ||
          element.matches(":disabled, input[type='hidden']") ||
          element.closest("[hidden], [inert], [aria-hidden='true']")
        ) {
          return false;
        }
        for (let parent: HTMLElement | null = element; parent && parent !== dialog; parent = parent.parentElement) {
          const style = getComputedStyle(parent);
          if (style.display === "none" || style.visibility === "hidden") return false;
          if (parent instanceof HTMLDetailsElement && !parent.open && !parent.querySelector("summary")?.contains(element)) {
            return false;
          }
        }
        return true;
      });
    const firstFocusable = (): HTMLElement => focusables()[0] ?? dialog;
    firstFocusable().focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (isImeComposing(event)) return;
        event.preventDefault();
        event.stopPropagation();
        setLightboxOpen(false);
        return;
      }
      if (event.key !== "Tab") return;
      const elements = focusables();
      if (elements.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const first = elements[0]!;
      const last = elements[elements.length - 1]!;
      if (!elements.includes(document.activeElement as HTMLElement)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    const onFocusIn = (event: FocusEvent): void => {
      const target = event.target;
      if (!(target instanceof Node) || dialog.contains(target)) return;
      firstFocusable().focus();
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("focusin", onFocusIn);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("focusin", onFocusIn);
      const isRestorable = (el: HTMLElement | null | undefined): el is HTMLElement =>
        Boolean(
          el &&
            el.isConnected &&
            !el.closest("[hidden], [inert], [aria-hidden='true']") &&
            !el.hasAttribute("disabled"),
        );
      const preferred = lightboxTriggerRef.current;
      const target = isRestorable(preferred) ? preferred : isRestorable(priorFocus) ? priorFocus : null;
      target?.focus();
    };
  }, [lightboxOpen]);

  const videoARef = useRef<RvfVideoElement | null>(null);
  const videoBRef = useRef<RvfVideoElement | null>(null);
  const audioMixerRef = useRef<MultiTrackAudioMixer | null>(null);
  const lastRvfcTimeRef = useRef<number | null>(null);
  const lastSeekKeyRef = useRef<string>("");
  const pendingSeekRef = useRef<{ fromMediaTime: number; targetMediaTime: number; setAtMs: number } | null>(null);
  const playingElementsRef = useRef(new WeakSet<RvfVideoElement>());

  const recordPendingSeek = useCallback((fromMediaTime: number, targetMediaTime: number) => {
    const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
    pendingSeekRef.current = { fromMediaTime, targetMediaTime, setAtMs: nowMs };
  }, []);

  const safePlay = useCallback((el: RvfVideoElement | null) => {
    if (!el || typeof el.play !== "function") return;
    const handlePlayRejection = (err: unknown) => {
      const errName =
        err instanceof Error
          ? err.name
          : typeof err === "object" && err !== null && "name" in err
            ? String((err as { name?: unknown }).name)
            : "";
      if (errName === "AbortError") return;
      playingElementsRef.current.delete(el);
      if (isPlayingRef.current) {
        setIsPlaying(false);
      }
    };
    try {
      const result = el.play();
      void Promise.resolve(result).catch(handlePlayRejection);
    } catch (err: unknown) {
      handlePlayRejection(err);
    }
  }, []);

  const togglePlay = useCallback(() => {
    if (totalDurationRef.current <= 0) return;
    if (!isPlayingRef.current && currentTimeRef.current >= totalDurationRef.current - 1e-4) {
      lastRvfcTimeRef.current = null;
      const firstWin = windowsRef.current[0] ?? null;
      if (firstWin) {
        recordPendingSeek(
          Math.max(0, totalDurationRef.current),
          Math.max(0, firstWin.segment.trimStartSeconds),
        );
      }
      setTime(0);
    }
    setIsPlaying((prev) => !prev);
  }, [recordPendingSeek, setTime]);

  const activeWindow = useMemo(() => {
    if (windows.length === 0) return null;
    return windows.find((w) => currentTime < w.endSeconds - 1e-4) ?? windows[windows.length - 1]!;
  }, [currentTime, windows]);

  const nextWindow = useMemo(() => {
    if (activeWindow === null) return null;
    return windows[activeWindow.index + 1] ?? null;
  }, [activeWindow, windows]);

  // 依据片段序号奇偶性在同一次渲染内确定 A/B 槽位，切段时不发生双槽两次换源。
  const activeSlot: "a" | "b" = activeWindow !== null && activeWindow.index % 2 === 1 ? "b" : "a";

  const slotVideoSrc = useCallback((win: TimelineWindow | null): string | undefined => {
    if (win === null) return undefined;
    if (win.segment.clipType !== "video" || win.segment.selection.absolutePath === null) return undefined;
    return buildMediaUrl(win.segment.selection.absolutePath);
  }, [buildMediaUrl]);

  const aWindow = activeSlot === "a" ? activeWindow : nextWindow;
  const bWindow = activeSlot === "b" ? activeWindow : nextWindow;
  const aSrc = slotVideoSrc(aWindow);
  const bSrc = slotVideoSrc(bWindow);
  const activeSeg = activeWindow?.segment ?? null;
  const stillAbsPath =
    activeSeg !== null &&
    (activeSeg.clipType === "intentional_still" || activeSeg.clipType === "placeholder_still") &&
    activeSeg.stillImage.status === "available" &&
    activeSeg.stillImage.absolutePath !== null
      ? activeSeg.stillImage.absolutePath
      : null;
  const stillSrc = stillAbsPath !== null ? buildMediaUrl(stillAbsPath) : undefined;
  const activeVideoSrc = activeSlot === "a" ? aSrc : bSrc;
  const activeMediaPath =
    activeSeg?.clipType === "video" ? activeSeg.selection.absolutePath : stillAbsPath;
  const activeMediaUrl = activeSeg?.clipType === "video" ? activeVideoSrc : stillSrc;
  const activeMediaFailed = activeMediaUrl !== undefined && failedMediaUrls.has(activeMediaUrl);

  const retryActiveMedia = useCallback(() => {
    if (activeMediaUrl) {
      clearMediaError(activeMediaUrl);
    }
    if (activeMediaPath) {
      setMediaRetryCounts((prev) => ({
        ...prev,
        [activeMediaPath]: (prev[activeMediaPath] ?? 0) + 1,
      }));
    }
    audioMixerRef.current?.clearFailedUrls();
  }, [activeMediaPath, activeMediaUrl, clearMediaError]);

  // 强制预卷槽 Standby 静音、暂停并预定位至下一段起点；同步激活槽音量与静音状态。
  useEffect(() => {
    const activeEl = activeSlot === "a" ? videoARef.current : videoBRef.current;
    const standbyEl = activeSlot === "a" ? videoBRef.current : videoARef.current;

    if (standbyEl) {
      standbyEl.muted = true;
      standbyEl.volume = 0;
      if (typeof standbyEl.pause === "function") {
        try {
          standbyEl.pause();
        } catch {
          // ignore jsdom unimplemented media pause error
        }
      }
      if (nextWindow && nextWindow.segment.clipType === "video" && nextWindow.segment.selection.absolutePath !== null) {
        const preCueTime = Math.max(0, nextWindow.segment.trimStartSeconds);
        if (Math.abs((standbyEl.currentTime ?? 0) - preCueTime) > 0.05) {
          try {
            standbyEl.currentTime = preCueTime;
          } catch {
            // ignore unseekable state
          }
        }
      }
    }

    if (activeEl && activeWindow) {
      const seg = activeWindow.segment;
      const shouldMute = globalMuted || !seg.audioEnabled || seg.clipType !== "video" || seg.selection.absolutePath === null;
      activeEl.muted = shouldMute;
      activeEl.volume = shouldMute ? 0 : Math.min(1, Math.max(0, seg.audioVolume));
    }
  }, [activeSlot, activeWindow, globalMuted, nextWindow]);

  // 定位与片段切换时真实同步激活 <video>.currentTime（trimStartSeconds + 局部偏移），rVFC 回写不反向覆盖。
  // 使用 useLayoutEffect 在 DOM 提交同帧完成寻道，避免入点裁剪前的首帧闪现与被动 effect 延迟空窗。
  useLayoutEffect(() => {
    const activeEl = activeSlot === "a" ? videoARef.current : videoBRef.current;
    if (!activeEl || !activeWindow) return;
    const isVideoSegment =
      activeWindow.segment.clipType === "video" &&
      activeWindow.segment.selection.absolutePath !== null &&
      !activeWindow.segment.recalculationBlocked &&
      !activeMediaFailed;
    if (!isVideoSegment) {
      lastRvfcTimeRef.current = null;
      pendingSeekRef.current = null;
      return;
    }

    const rvfcTime = lastRvfcTimeRef.current;
    lastRvfcTimeRef.current = null;
    if (rvfcTime !== null && Math.abs(currentTime - rvfcTime) <= 1e-4) {
      return;
    }

    const localOffset = Math.max(0, currentTime - activeWindow.startSeconds);
    const targetVideoTime = Math.min(
      activeWindow.segment.trimStartSeconds + activeWindow.durationSeconds,
      activeWindow.segment.trimStartSeconds + localOffset,
    );
    const seekKey = `${activeSlot}:${activeWindow.segment.usageId}`;
    const switched = lastSeekKeyRef.current !== seekKey;
    lastSeekKeyRef.current = seekKey;
    const currentVideoTime = Number.isFinite(activeEl.currentTime) ? activeEl.currentTime : 0;
    if (switched || Math.abs(currentVideoTime - targetVideoTime) > 1e-4) {
      recordPendingSeek(currentVideoTime, targetVideoTime);
      try {
        activeEl.currentTime = targetVideoTime;
      } catch {
        // ignore unseekable state
      }
    }
  }, [activeMediaFailed, activeSlot, activeWindow, currentTime, recordPendingSeek]);

  // 播放/暂停真实驱动激活 <video>.play() / .pause()，并优先使用 requestVideoFrameCallback 读 mediaTime。
  useEffect(() => {
    const activeEl = activeSlot === "a" ? videoARef.current : videoBRef.current;
    const standbyEl = activeSlot === "a" ? videoBRef.current : videoARef.current;

    const safePause = (el: RvfVideoElement | null) => {
      if (el && typeof el.pause === "function" && (!el.paused || playingElementsRef.current.has(el))) {
        playingElementsRef.current.delete(el);
        try {
          el.pause();
        } catch {
          // ignore jsdom pause error
        }
      }
    };

    if (!isPlaying || activeWindow === null || totalDurationSeconds <= 0 || activeMediaFailed) {
      safePause(activeEl);
      safePause(standbyEl);
      return;
    }

    const isVideoSegment =
      activeWindow.segment.clipType === "video" &&
      activeWindow.segment.selection.absolutePath !== null &&
      !activeWindow.segment.recalculationBlocked &&
      !activeMediaFailed;

    if (isVideoSegment && activeEl) {
      playingElementsRef.current.add(activeEl);
      safePlay(activeEl);
    } else {
      safePause(activeEl);
    }

    let disposed = false;
    let frameHandle: number | null = null;
    let intervalHandle: number | null = null;
    let endedListener: (() => void) | null = null;
    const stepSeconds = 1 / Math.max(1, fps);

    const cancelPendingFrame = () => {
      if (frameHandle !== null && activeEl && typeof activeEl.cancelVideoFrameCallback === "function") {
        activeEl.cancelVideoFrameCallback(frameHandle);
        frameHandle = null;
      }
    };

    const wrapToLoopStart = (requeueFrame?: () => void) => {
      lastRvfcTimeRef.current = null;
      const firstWin = windowsRef.current[0] ?? activeWindow;
      const firstTrimStart = Math.max(0, firstWin.segment.trimStartSeconds);
      const endOfActiveMedia = activeWindow.segment.trimStartSeconds + activeWindow.durationSeconds;
      const fromMediaTime =
        activeEl && Number.isFinite(activeEl.currentTime)
          ? Math.max(activeEl.currentTime, endOfActiveMedia)
          : endOfActiveMedia;
      recordPendingSeek(fromMediaTime, firstTrimStart);
      if (audioMixerRef.current !== null) {
        audioMixerRef.current.sync({
          ...audioSyncParamsRef.current,
          currentTime: 0,
          isPlaying: true,
        });
      }
      if (isVideoSegment && activeEl && activeWindow.index === 0) {
        try {
          activeEl.currentTime = firstTrimStart;
        } catch {
          // ignore unseekable state
        }
        safePlay(activeEl);
        setTime(0);
        requeueFrame?.();
        return;
      }
      setTime(0);
    };

    const handleSegmentEnd = (requeueFrame?: () => void) => {
      if (!activeEl) return;
      if (activeWindow.endSeconds >= totalDurationSeconds - 1e-4) {
        if (loopEnabled) {
          wrapToLoopStart(requeueFrame);
          return;
        }
        safePause(activeEl);
        setIsPlaying(false);
        setTime(totalDurationSeconds);
        return;
      }
      lastRvfcTimeRef.current = null;
      setTime(activeWindow.endSeconds);
    };

    const advanceByTick = () => {
      const next = currentTimeRef.current + stepSeconds;
      if (next >= totalDurationRef.current) {
        if (loopEnabled) {
          wrapToLoopStart();
          return;
        }
        setIsPlaying(false);
        setTime(totalDurationRef.current);
        return;
      }
      setTime(next);
    };

    if (isVideoSegment && activeEl && typeof activeEl.requestVideoFrameCallback === "function") {
      const onFrame = (_now: number, metadata: { mediaTime: number }) => {
        if (disposed) return;
        frameHandle = null;
        const requeue = () => {
          if (!disposed && typeof activeEl.requestVideoFrameCallback === "function") {
            frameHandle = activeEl.requestVideoFrameCallback(onFrame);
          }
        };
        const rawMediaTime = Number.isFinite(metadata?.mediaTime) ? metadata.mediaTime : activeEl.currentTime;
        if (activeEl.seeking) {
          requeue();
          return;
        }
        const pendingSeek = pendingSeekRef.current;
        if (pendingSeek !== null) {
          const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
          const expired = nowMs - pendingSeek.setAtMs >= 500;
          const isBackwardSeek = pendingSeek.fromMediaTime > pendingSeek.targetMediaTime + 1e-4;
          const isStaleFrame = isBackwardSeek
            ? rawMediaTime > pendingSeek.targetMediaTime + 0.25
            : rawMediaTime < pendingSeek.targetMediaTime - 0.05;
          if (!expired && isStaleFrame) {
            requeue();
            return;
          }
          pendingSeekRef.current = null;
        }
        const localOffset = Math.max(0, rawMediaTime - activeWindow.segment.trimStartSeconds);
        if (localOffset + stepSeconds * 0.25 >= activeWindow.durationSeconds) {
          handleSegmentEnd(requeue);
          return;
        }
        const nextTimelineTime = Math.min(totalDurationSeconds, activeWindow.startSeconds + localOffset);
        lastRvfcTimeRef.current = nextTimelineTime;
        setTime(nextTimelineTime);
        requeue();
      };
      endedListener = () => {
        if (disposed) return;
        cancelPendingFrame();
        handleSegmentEnd(() => {
          if (!disposed && typeof activeEl.requestVideoFrameCallback === "function") {
            frameHandle = activeEl.requestVideoFrameCallback(onFrame);
          }
        });
      };
      activeEl.addEventListener("ended", endedListener);
      frameHandle = activeEl.requestVideoFrameCallback(onFrame);
    } else {
      if (isVideoSegment && activeEl) {
        endedListener = () => {
          if (disposed) return;
          handleSegmentEnd();
        };
        activeEl.addEventListener("ended", endedListener);
      }
      const intervalMs = Math.max(16, Math.round(1000 / Math.max(1, fps)));
      intervalHandle = window.setInterval(advanceByTick, intervalMs);
    }

    return () => {
      disposed = true;
      cancelPendingFrame();
      if (endedListener && activeEl) {
        activeEl.removeEventListener("ended", endedListener);
      }
      if (intervalHandle !== null) window.clearInterval(intervalHandle);
    };
  }, [activeMediaFailed, activeSlot, activeWindow, fps, isPlaying, loopEnabled, recordPendingSeek, safePlay, setTime, totalDurationSeconds]);

  // 空格键快捷播控（焦点不在输入控件内且无其他模态弹窗打开时生效）。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (isImeComposing(event)) return;
      if (event.code !== "Space" && event.key !== " ") return;
      const openModalCount = document.querySelectorAll('[role="dialog"][aria-modal="true"], dialog[open]').length;
      if (openModalCount > (lightboxOpen ? 1 : 0)) return;
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (
        tag === "input" ||
        tag === "textarea" ||
        tag === "select" ||
        tag === "button" ||
        target?.isContentEditable ||
        target?.closest?.('[role="button"], [role="slider"], a[href], summary')
      ) {
        return;
      }
      if (totalDurationSeconds <= 0) return;
      event.preventDefault();
      togglePlay();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lightboxOpen, togglePlay, totalDurationSeconds]);

  // 多轨音频实时混音同步（随播放态、进度、全局静音、轨道 M/S 与灯箱模式联锁）。
  useEffect(() => {
    const tracks = audioTracks ?? [];
    if (tracks.length === 0 && audioMixerRef.current === null) return;
    if (audioMixerRef.current === null) {
      audioMixerRef.current = new MultiTrackAudioMixer();
    }
    audioMixerRef.current.sync({
      projectRoot,
      tracks,
      laneState: audioLaneState ?? DEFAULT_LANE_STATE,
      currentTime,
      totalDurationSeconds,
      isPlaying,
      globalMuted,
    });
  }, [audioLaneState, audioTracks, currentTime, globalMuted, isPlaying, projectRoot, totalDurationSeconds]);

  useEffect(() => {
    return () => {
      const aEl = videoARef.current;
      const bEl = videoBRef.current;
      try { if (aEl && (!aEl.paused || playingElementsRef.current.has(aEl))) aEl.pause?.(); } catch { /* ignore */ }
      try { if (bEl && (!bEl.paused || playingElementsRef.current.has(bEl))) bEl.pause?.(); } catch { /* ignore */ }
      audioMixerRef.current?.dispose();
      audioMixerRef.current = null;
    };
  }, []);

  const handleSlotLoadedMetadata = useCallback(
    (slot: "a" | "b", el: HTMLVideoElement) => {
      const win = slot === activeSlot ? activeWindow : nextWindow;
      if (
        !win ||
        win.segment.clipType !== "video" ||
        win.segment.selection.absolutePath === null ||
        win.segment.recalculationBlocked
      ) {
        return;
      }
      const targetVideoTime =
        slot === activeSlot
          ? Math.min(
              win.segment.trimStartSeconds + win.durationSeconds,
              win.segment.trimStartSeconds + Math.max(0, currentTimeRef.current - win.startSeconds),
            )
          : Math.max(0, win.segment.trimStartSeconds);
      const currentVideoTime = Number.isFinite(el.currentTime) ? el.currentTime : 0;
      if (Math.abs(currentVideoTime - targetVideoTime) > 1e-4) {
        try {
          el.currentTime = targetVideoTime;
        } catch {
          // ignore unseekable state
        }
      }
    },
    [activeSlot, activeWindow, nextWindow],
  );

  const activeFit: SequenceFitMode = activeSeg?.fitModeOverride ?? globalFit;
  const fitClass = activeFit === "cover" ? "object-cover" : "object-contain";
  const stageAspectStyle = useMemo(() => {
    const trimmed = aspectRatio.trim();
    const matched = trimmed.match(/^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/u);
    const w = matched ? Number(matched[1]) : 16;
    const h = matched ? Number(matched[2]) : 9;
    const valid = Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0;
    const safeW = valid ? w : 16;
    const safeH = valid ? h : 9;
    const isPortrait = safeH > safeW;
    const maxHeightClass = lightboxOpen ? "" : isPortrait ? "max-h-[26rem]" : "max-h-[22rem]";
    const knownClass =
      trimmed === "9:16"
        ? "aspect-[9/16]"
        : trimmed === "3:4"
          ? "aspect-[3/4]"
          : trimmed === "1:1"
            ? "aspect-square"
            : trimmed === "4:3"
              ? "aspect-[4/3]"
              : trimmed === "21:9"
                ? "aspect-[21/9]"
                : "aspect-video";
    return {
      ratioClass: maxHeightClass ? `${knownClass} ${maxHeightClass}` : knownClass,
      cssAspectRatio: `${safeW} / ${safeH}`,
    };
  }, [aspectRatio, lightboxOpen]);

  const activeSubtitles = useMemo(() => {
    return subtitles.filter(
      (sub) =>
        sub.resolvedAbsStart !== null &&
        sub.resolvedAbsEnd !== null &&
        currentTime >= sub.resolvedAbsStart - 1e-4 &&
        currentTime <= sub.resolvedAbsEnd + 1e-4,
    );
  }, [currentTime, subtitles]);

  const stepFrame = (deltaFrames: number) => {
    setIsPlaying(false);
    lastRvfcTimeRef.current = null;
    setTime(currentTime + deltaFrames / Math.max(1, fps));
  };

  const jumpSegment = (delta: -1 | 1) => {
    if (activeWindow === null) return;
    lastRvfcTimeRef.current = null;
    const targetIdx = Math.max(0, Math.min(windows.length - 1, activeWindow.index + delta));
    const target = windows[targetIdx];
    if (target) setTime(target.startSeconds);
  };

  const playerBody = (
    <>
      <div className="prod-player-head">
        <span className="text-[12px] font-semibold text-[var(--wb-ink)]">成片预览</span>
        <span className="text-[11px] font-mono text-[var(--wb-ink-2)]" data-testid="player-spec-badge">{aspectRatio} · {fps}fps</span>
        <code className="font-mono text-[12px] tabular-nums text-[var(--wb-ink-2)]" data-testid="player-timecode">
          {formatTimecode(currentTime, fps)} / {formatTimecode(totalDurationSeconds, fps)}
        </code>
        <div className="ml-auto flex items-center gap-0.5">
          <button
            aria-label={globalMuted ? t("静音") : t("有声")}
            aria-pressed={globalMuted}
            className={cn("prod-icon-btn", globalMuted && "is-warn-active")}
            data-testid="player-mute-toggle"
            onClick={() => setGlobalMuted((prev) => !prev)}
            title={globalMuted ? t("取消静音") : t("静音")}
            type="button"
          >
            {globalMuted ? <VolumeX aria-hidden size={15} /> : <Volume2 aria-hidden size={15} />}
          </button>
          <button
            aria-label={loopEnabled ? t("循环") : t("单遍")}
            aria-pressed={loopEnabled}
            className="prod-icon-btn"
            data-testid="player-loop-toggle"
            onClick={() => setLoopEnabled((prev) => !prev)}
            title={loopEnabled ? t("循环") : t("单遍")}
            type="button"
          >
            <Repeat aria-hidden size={15} />
          </button>
          <button
            aria-label={
              activeSeg?.fitModeOverride != null && !onActiveFitOverrideChange
                ? t("画面适配（当前片段已单独设置）")
                : activeFit === "cover"
                  ? t("画面适配：铺满（点击切换留边）")
                  : t("画面适配：留边（点击切换铺满）")
            }
            aria-pressed={activeFit === "cover"}
            className="prod-icon-btn"
            data-testid="player-fit-toggle"
            disabled={activeSeg?.fitModeOverride != null && !onActiveFitOverrideChange}
            onClick={() => {
              const nextFit: SequenceFitMode = activeFit === "cover" ? "contain" : "cover";
              if (activeSeg?.fitModeOverride != null) {
                if (onActiveFitOverrideChange) onActiveFitOverrideChange(activeSeg.usageId, nextFit);
                return;
              }
              setGlobalFit((prev) => (prev === "contain" ? "cover" : "contain"));
            }}
            title={
              activeSeg?.fitModeOverride != null
                ? onActiveFitOverrideChange
                  ? t("本段已单独设置画面适配，点击同步切换本段")
                  : t("本段已单独设置画面适配")
                : activeFit === "cover"
                  ? t("画面适配：铺满（点击切换留边）")
                  : t("画面适配：留边（点击切换铺满）")
            }
            type="button"
          >
            {activeFit === "cover" ? <Maximize aria-hidden size={15} /> : <Scan aria-hidden size={15} />}
          </button>
          <button
            aria-label={lightboxOpen ? t("收起") : t("放大")}
            aria-pressed={lightboxOpen}
            className="prod-icon-btn"
            data-testid="player-lightbox-toggle"
            onClick={() => setLightboxOpen((prev) => !prev)}
            ref={lightboxTriggerRef}
            title={lightboxOpen ? t("收起预览") : t("全屏预览")}
            type="button"
          >
            {lightboxOpen ? <Minimize2 aria-hidden size={15} /> : <Expand aria-hidden size={15} />}
          </button>
        </div>
      </div>

      {/* 动态比例预览画布（16:9 / 9:16 / 21:9 / 4:3 / 3:4 / 1:1 等） */}
      <div
        className={`prod-player-canvas ${stageAspectStyle.ratioClass}`}
        data-aspect-ratio={aspectRatio}
        data-testid="player-stage"
        style={{ aspectRatio: stageAspectStyle.cssAspectRatio }}
      >
        {/* 槽位 A */}
        <video
          aria-label="主备视频槽 A"
          className={`absolute inset-0 h-full w-full transition-none ${fitClass} ${
            activeSlot === "a" && activeSeg?.clipType === "video" && aSrc && !activeMediaFailed ? "opacity-100" : "pointer-events-none opacity-0"
          }`}
          data-role={activeSlot === "a" ? "active" : "standby"}
          data-testid="ab-video-a"
          muted={activeSlot !== "a" || globalMuted || !activeSeg?.audioEnabled}
          onError={() => handleMediaError(aSrc, activeSlot === "a")}
          onLoadedMetadata={(e) => {
            clearMediaError(aSrc);
            handleSlotLoadedMetadata("a", e.currentTarget);
          }}
          onSeeked={() => {
            if (activeSlot === "a") pendingSeekRef.current = null;
          }}
          playsInline
          preload="auto"
          ref={videoARef}
          src={aSrc || undefined}
        />

        {/* 槽位 B */}
        <video
          aria-label="主备视频槽 B"
          className={`absolute inset-0 h-full w-full transition-none ${fitClass} ${
            activeSlot === "b" && activeSeg?.clipType === "video" && bSrc && !activeMediaFailed ? "opacity-100" : "pointer-events-none opacity-0"
          }`}
          data-role={activeSlot === "b" ? "active" : "standby"}
          data-testid="ab-video-b"
          muted={activeSlot !== "b" || globalMuted || !activeSeg?.audioEnabled}
          onError={() => handleMediaError(bSrc, activeSlot === "b")}
          onLoadedMetadata={(e) => {
            clearMediaError(bSrc);
            handleSlotLoadedMetadata("b", e.currentTarget);
          }}
          onSeeked={() => {
            if (activeSlot === "b") pendingSeekRef.current = null;
          }}
          playsInline
          preload="auto"
          ref={videoBRef}
          src={bSrc || undefined}
        />

        {/* 静图分支（placeholder_still / intentional_still） */}
        {activeSeg !== null && stillSrc !== undefined && !activeMediaFailed && (
          <img
            alt={activeSeg.shotKey?.trim() || "当前镜头"}
            className={`relative z-10 h-full w-full ${fitClass}`}
            data-testid="player-still-image"
            onError={() => handleMediaError(stillSrc, true)}
            onLoad={() => clearMediaError(stillSrc)}
            src={stillSrc}
          />
        )}

        {/* 运行时媒体加载/解码失败占位卡 */}
        {activeSeg !== null && activeMediaFailed && (
          <div className="relative z-10 flex flex-col items-center justify-center p-4 text-center text-white/85" data-testid="player-media-error" role="alert">
            <p className="text-body-sm font-medium">{t("播放失败")}</p>
            <p className="text-label-xs text-white/60 mt-1">{activeSeg.shotKey?.trim() ? <UserText>{activeSeg.shotKey.trim()}</UserText> : "当前镜头"}</p>
            <button
              className="mt-2 inline-flex items-center gap-1 rounded border border-white/30 bg-white/10 px-2.5 py-1 text-label-xs text-white hover:bg-white/20"
              data-testid="player-media-retry"
              onClick={retryActiveMedia}
              type="button"
            >
              <RotateCcw aria-hidden size={12} />
              {t("重试")}
            </button>
          </div>
        )}

        {/* 缺素材 / 静图缺图占位卡 */}
        {activeSeg !== null &&
          ((activeSeg.clipType === "video" && activeSeg.selection.absolutePath === null) ||
            activeSeg.clipType === "missing_placeholder" ||
            ((activeSeg.clipType === "placeholder_still" || activeSeg.clipType === "intentional_still") &&
              activeSeg.stillImage.status !== "available")) && (
            <div className="relative z-10 flex flex-col items-center justify-center p-4 text-center text-white/80" data-testid="player-missing-stage">
              <p className="text-body-sm font-medium">
                {activeSeg.clipType === "placeholder_still"
                  ? "暂代静图"
                  : activeSeg.clipType === "intentional_still"
                    ? "静图缺失"
                    : "缺素材"}
              </p>
              <p className="text-label-xs text-white/60 mt-1">{activeSeg.shotKey?.trim() ? <UserText>{activeSeg.shotKey.trim()}</UserText> : "当前镜头"}</p>
            </div>
          )}

        {activeSeg === null && (
          <p className="text-label-xs text-white/60" data-testid="player-empty-stage">
            暂无片段
          </p>
        )}

        {/* 实时双语字幕叠加 */}
        {activeSubtitles.length > 0 && (
          <div className="pointer-events-none absolute inset-x-4 bottom-3 z-20 flex flex-col items-center gap-0.5 text-center" data-testid="player-subtitle-overlay" {...USER_TEXT_ATTR}>
            {activeSubtitles.map((sub) => (
              <div className="rounded bg-black/75 px-2.5 py-1 text-white" key={sub.id}>
                <p className="text-body-sm font-medium leading-snug">{sub.primaryText}</p>
                {sub.secondaryText.trim().length > 0 && (
                  <p className="text-label-xs text-white/85 leading-tight">{sub.secondaryText}</p>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 播放进度与帧步进控制条 */}
      <div className="prod-player-controls">
        <input
          aria-label="成片播放时间轴"
          className="w-full"
          data-testid="player-scrub"
          disabled={totalDurationSeconds <= 0}
          max={totalDurationSeconds || 1}
          min={0}
          onChange={(e) => {
            setIsPlaying(false);
            lastRvfcTimeRef.current = null;
            setTime(Number(e.target.value));
          }}
          step={1 / Math.max(1, fps)}
          type="range"
          value={currentTime}
        />
        <div className="prod-transport-row">
          <button
            aria-label={t("上一段")}
            className="prod-icon-btn prod-icon-btn--md"
            data-testid="player-prev-clip"
            disabled={windows.length === 0}
            onClick={() => jumpSegment(-1)}
            title={t("上一段")}
            type="button"
          >
            <SkipBack aria-hidden size={15} />
          </button>
          <button
            aria-label={t("退一帧")}
            className="prod-icon-btn prod-icon-btn--md"
            data-testid="player-step-back"
            disabled={totalDurationSeconds <= 0}
            onClick={() => stepFrame(-1)}
            title={t("退一帧")}
            type="button"
          >
            <ChevronLeft aria-hidden size={16} />
          </button>
          <button
            aria-label={isPlaying ? t("暂停") : t("播放")}
            aria-pressed={isPlaying}
            className="prod-play-pill"
            data-testid="player-play-toggle"
            disabled={totalDurationSeconds <= 0}
            onClick={togglePlay}
            title={isPlaying ? t("暂停") : t("播放")}
            type="button"
          >
            {isPlaying ? <Pause aria-hidden size={15} /> : <Play aria-hidden size={15} />}
          </button>
          <button
            aria-label={t("进一帧")}
            className="prod-icon-btn prod-icon-btn--md"
            data-testid="player-step-forward"
            disabled={totalDurationSeconds <= 0}
            onClick={() => stepFrame(1)}
            title={t("进一帧")}
            type="button"
          >
            <ChevronRight aria-hidden size={16} />
          </button>
          <button
            aria-label={t("下一段")}
            className="prod-icon-btn prod-icon-btn--md"
            data-testid="player-next-clip"
            disabled={windows.length === 0}
            onClick={() => jumpSegment(1)}
            title={t("下一段")}
            type="button"
          >
            <SkipForward aria-hidden size={15} />
          </button>
        </div>
      </div>
    </>
  );

  return (
    <section
      aria-label="实时双轨播放器"
      className={lightboxOpen ? "wb-modal-backdrop" : "prod-player-frame"}
      data-lightbox={lightboxOpen ? "open" : undefined}
      data-testid="ab-video-player"
      onMouseDown={
        lightboxOpen
          ? (e) => {
              if (e.target === e.currentTarget) setLightboxOpen(false);
            }
          : undefined
      }
    >
      <div
        aria-label={lightboxOpen ? "成片实时预演" : undefined}
        aria-modal={lightboxOpen ? "true" : undefined}
        className={lightboxOpen ? "wb-dialog prod-player-lightbox p-3 flex flex-col gap-2" : "contents"}
        data-testid={lightboxOpen ? "player-lightbox-dialog" : undefined}
        ref={lightboxDialogRef}
        role={lightboxOpen ? "dialog" : undefined}
        tabIndex={lightboxOpen ? -1 : undefined}
      >
        {playerBody}
      </div>
    </section>
  );
}
