import type { StaticPreviewSegment, StaticPreviewView } from "./static-preview-contracts.js";

export const DEFAULT_PLAYBACK_SECONDS = 3;

export function playbackSegmentDuration(segment: StaticPreviewSegment): number {
  return segment.durationKnown && segment.plannedDurationSeconds !== null ? segment.plannedDurationSeconds : DEFAULT_PLAYBACK_SECONDS;
}

export function playbackDuration(view: StaticPreviewView): number {
  return view.segments.reduce((total, segment) => total + playbackSegmentDuration(segment), 0);
}

export type PlaybackStatus = "idle" | "ready" | "playing" | "paused" | "ended" | "missing-image" | "duration-unknown" | "error";
export interface PlaybackTransition {
  fromIndex: number;
  toIndex: number;
  reason: "auto" | "previous" | "next" | "jumpTo" | "seek" | "reset" | "loop" | "restart" | "end";
}
export interface PlaybackState {
  status: PlaybackStatus;
  index: number;
  offsetSeconds: number;
  isRunning: boolean;
  loop: boolean;
  lastTick: number | null;
  transitions: PlaybackTransition[];
  error: string | null;
}
export type PlaybackAction =
  | { type: "play"; now?: number; loop?: boolean }
  | { type: "pause" | "toggle" | "previous" | "next" | "tick" | "reset" | "end"; now?: number }
  | { type: "jumpTo"; index: number; now?: number }
  | { type: "seek"; seconds: number; now?: number };

export function createPlayback(view: StaticPreviewView | null): PlaybackState {
  return { status: view === null || view.segments.length === 0 ? "idle" : "ready", index: view === null || view.segments.length === 0 ? -1 : 0, offsetSeconds: 0, isRunning: false, loop: false, lastTick: null, transitions: [], error: null };
}

function selectedStatus(view: StaticPreviewView, state: PlaybackState): PlaybackState {
  const segment = view.segments[state.index];
  if (segment === undefined) return { ...state, status: "idle", isRunning: false };
  if (!segment.canPlay) return { ...state, status: "error", isRunning: false, error: segment.unavailableReason ?? "当前片段不可播放" };
  const duration = playbackSegmentDuration(segment);
  if (!Number.isFinite(duration) || duration <= 0) return { ...state, status: "error", isRunning: false, error: "片段时长无效" };
  return { ...state, status: !state.isRunning ? "paused" : segment.image.status === "missing" ? "missing-image" : "playing", error: null };
}

function moveTo(state: PlaybackState, index: number, reason: PlaybackTransition["reason"]): PlaybackState {
  return { ...state, index, transitions: index === state.index ? state.transitions : [...state.transitions, { fromIndex: state.index, toIndex: index, reason }] };
}

function finish(view: StaticPreviewView, state: PlaybackState, reason: PlaybackTransition["reason"] = "auto"): PlaybackState {
  const index = view.segments.length - 1;
  return { ...moveTo(state, index, reason), offsetSeconds: playbackSegmentDuration(view.segments[index]!), status: "ended", isRunning: false, lastTick: null };
}

function advance(view: StaticPreviewView, state: PlaybackState, now: number): PlaybackState {
  if (!state.isRunning || state.lastTick === null || now <= state.lastTick) return state;
  let remaining = (now - state.lastTick) / 1000;
  let next: PlaybackState = { ...state, lastTick: now };
  const total = playbackDuration(view);
  if (state.loop && total > 0 && remaining > total * 2) remaining = total + remaining % total;
  while (remaining > 0 && next.isRunning) {
    next = selectedStatus(view, next);
    if (!next.isRunning) break;
    const duration = playbackSegmentDuration(view.segments[next.index]!);
    const available = Math.max(0, duration - next.offsetSeconds);
    if (remaining < available && available - remaining > 1e-9) return { ...next, offsetSeconds: next.offsetSeconds + remaining };
    remaining = Math.max(0, remaining - available);
    if (remaining < 1e-9) remaining = 0;
    const fromIndex = next.index;
    if (fromIndex === view.segments.length - 1) {
      if (!next.loop) return finish(view, { ...next, offsetSeconds: duration });
      next = { ...next, index: 0, offsetSeconds: 0, transitions: [...next.transitions, { fromIndex, toIndex: 0, reason: "loop" }] };
    } else next = { ...next, index: fromIndex + 1, offsetSeconds: 0, transitions: [...next.transitions, { fromIndex, toIndex: fromIndex + 1, reason: "auto" }] };
    next = selectedStatus(view, next);
  }
  return next;
}

export function reducePlayback(view: StaticPreviewView, state: PlaybackState, action: PlaybackAction): PlaybackState {
  if (action.type === "reset") {
    const reset = createPlayback(view);
    return { ...reset, transitions: state.index === reset.index ? [] : [{ fromIndex: state.index, toIndex: reset.index, reason: "reset" }] };
  }
  if (view.segments.length === 0) return createPlayback(view);
  const now = action.now ?? state.lastTick ?? 0;
  if (!Number.isFinite(now)) return { ...state, status: "error", isRunning: false, error: "时钟值无效", transitions: [] };
  let next = advance(view, { ...state, transitions: [] }, now);
  if (action.type === "tick") return next;
  if (action.type === "end") return finish(view, next, "end");
  if (action.type === "play" || action.type === "toggle") {
    if (action.type === "toggle" && next.isRunning) return { ...next, status: "paused", isRunning: false, lastTick: null };
    if (next.status === "ended") next = { ...moveTo(next, 0, "restart"), offsetSeconds: 0 };
    return selectedStatus(view, { ...next, isRunning: true, lastTick: now, loop: action.type === "play" ? action.loop ?? next.loop : next.loop });
  }
  if (action.type === "pause") return next.status === "ended" || next.status === "error" ? next : { ...next, status: "paused", isRunning: false, lastTick: null };
  let target = next.index;
  let offsetSeconds = 0;
  if (action.type === "jumpTo") target = action.index;
  else if (action.type === "previous") target = Math.max(0, next.index - 1);
  else if (action.type === "next") {
    if (next.index === view.segments.length - 1) return finish(view, next);
    target += 1;
  } else if (action.type === "seek") {
    if (!Number.isFinite(action.seconds) || action.seconds < 0) return { ...next, status: "error", isRunning: false, error: "进度值无效" };
    let remaining = action.seconds;
    target = 0;
    for (const [index, segment] of view.segments.entries()) {
      target = index;
      const duration = playbackSegmentDuration(segment);
      if (!Number.isFinite(duration) || duration <= 0) return selectedStatus(view, { ...moveTo(next, index, "seek"), offsetSeconds: 0 });
      if (remaining < duration) { offsetSeconds = remaining; break; }
      remaining -= duration;
      if (index === view.segments.length - 1) return finish(view, next, "seek");
    }
  }
  if (!Number.isInteger(target) || target < 0 || target >= view.segments.length) return { ...next, status: "error", isRunning: false, error: "片段跳转超出范围" };
  const reason = action.type as PlaybackTransition["reason"];
  return selectedStatus(view, { ...moveTo(next, target, reason), offsetSeconds, lastTick: next.isRunning ? now : null });
}

export function playbackProgress(view: StaticPreviewView, state: PlaybackState): number {
  const prefix = view.segments.slice(0, Math.max(0, state.index));
  return prefix.reduce((sum, segment) => sum + playbackSegmentDuration(segment), 0) + state.offsetSeconds;
}
