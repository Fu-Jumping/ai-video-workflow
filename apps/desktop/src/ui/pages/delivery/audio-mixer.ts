// Step 6 多轨音频实时混音预览引擎（配音 / 配乐 / 音效）：
// - 优先使用 Web Audio AudioContext + GainNode 实现 0..2 增益与平滑淡入淡出（自动夹紧 <= clipDuration / 2）；
// - 当 AudioContext 不可用时无缝回退到 HTMLAudioElement 原生音量控制；
// - 严格随播放时间、播放态、全局静音、轨道 M/S 与单片段裁切/循环同步，暂停/切轨/卸载彻底释放全部节点与定时器。
import type { AudioTrackKind } from "../../lib/delivery-client.js";
import { mediaFileUrl } from "../../lib/media-files.js";

export interface AudioLaneControlState {
  muted: Record<AudioTrackKind, boolean>;
  solo: Record<AudioTrackKind, boolean>;
}

export function createDefaultAudioLaneState(): AudioLaneControlState {
  return {
    muted: { dubbing: false, bgm: false, sfx: false },
    solo: { dubbing: false, bgm: false, sfx: false },
  };
}

export function isAudioLaneAudible(kind: AudioTrackKind, state: AudioLaneControlState): boolean {
  const anySolo = state.solo.dubbing || state.solo.bgm || state.solo.sfx;
  if (anySolo) {
    return state.solo[kind] && !state.muted[kind];
  }
  return !state.muted[kind];
}

export interface AudioMixerTrackInput {
  id: string;
  kind: AudioTrackKind;
  /** 项目内相对路径或绝对路径（经 mediaFileUrl 映射为 avw-media://）。 */
  sourcePath: string | null;
  /** 可选已解析地址（测试或自定义源场景可直传）。 */
  resolvedUrl?: string | null;
  startSeconds: number;
  endSeconds: number | null;
  trimStartSeconds: number;
  sourceDurationSeconds: number | null;
  volume: number;
  muted: boolean;
  fadeInSeconds: number;
  fadeOutSeconds: number;
  loop: boolean;
  available: boolean;
}

export interface AudioMixerSyncState {
  projectRoot: string;
  tracks: AudioMixerTrackInput[];
  laneState: AudioLaneControlState;
  currentTime: number;
  totalDurationSeconds: number;
  isPlaying: boolean;
  globalMuted: boolean;
}

export interface ResolvedAudioWindow {
  startSeconds: number;
  endSeconds: number;
  durationSeconds: number;
}

const DEFAULT_FALLBACK_AUDIO_DURATION = 3;
const MIN_EFFECTIVE_AUDIO_DURATION = 0.2;

export function resolveAudioTrackWindow(
  track: Pick<AudioMixerTrackInput, "startSeconds" | "endSeconds" | "trimStartSeconds" | "sourceDurationSeconds">,
  totalDurationSeconds = 0,
): ResolvedAudioWindow {
  const start = Math.max(0, Number.isFinite(track.startSeconds) ? track.startSeconds : 0);
  const trimStart = Math.max(0, Number.isFinite(track.trimStartSeconds) ? track.trimStartSeconds : 0);

  let end: number;
  if (track.endSeconds !== null && Number.isFinite(track.endSeconds)) {
    end = Math.max(start, track.endSeconds);
  } else if (
    track.sourceDurationSeconds !== null &&
    Number.isFinite(track.sourceDurationSeconds) &&
    track.sourceDurationSeconds > 0
  ) {
    const remaining = Math.max(MIN_EFFECTIVE_AUDIO_DURATION, track.sourceDurationSeconds - trimStart);
    end = start + remaining;
  } else {
    const fallbackDur =
      totalDurationSeconds > start
        ? Math.min(DEFAULT_FALLBACK_AUDIO_DURATION, Math.max(MIN_EFFECTIVE_AUDIO_DURATION, totalDurationSeconds - start))
        : DEFAULT_FALLBACK_AUDIO_DURATION;
    end = start + fallbackDur;
  }

  return {
    startSeconds: start,
    endSeconds: end,
    durationSeconds: Math.max(0, end - start),
  };
}

export function clampFadeDuration(fadeSeconds: number, clipDurationSeconds: number): number {
  if (!Number.isFinite(fadeSeconds) || fadeSeconds <= 0) return 0;
  if (!Number.isFinite(clipDurationSeconds) || clipDurationSeconds <= 0) return 0;
  return Math.min(fadeSeconds, clipDurationSeconds / 2);
}

export function computeEffectiveClipGain(params: {
  localTime: number;
  clipDuration: number;
  volume: number;
  fadeInSeconds: number;
  fadeOutSeconds: number;
}): number {
  const { localTime, clipDuration, volume, fadeInSeconds, fadeOutSeconds } = params;
  if (!Number.isFinite(localTime) || !Number.isFinite(clipDuration) || clipDuration <= 0) return 0;
  if (localTime < -1e-4 || localTime >= clipDuration - 1e-4) return 0;

  const safeVolume = Math.max(0, Math.min(2, Number.isFinite(volume) ? volume : 1));
  if (safeVolume <= 1e-5) return 0;

  const clampedLocal = Math.max(0, localTime);
  const fadeIn = clampFadeDuration(fadeInSeconds, clipDuration);
  const fadeOut = clampFadeDuration(fadeOutSeconds, clipDuration);

  const inFactor = fadeIn > 1e-4 && clampedLocal < fadeIn ? Math.max(0, Math.min(1, clampedLocal / fadeIn)) : 1;
  const remaining = clipDuration - clampedLocal;
  const outFactor = fadeOut > 1e-4 && remaining < fadeOut ? Math.max(0, Math.min(1, remaining / fadeOut)) : 1;

  return Math.max(0, Math.min(2, safeVolume * Math.min(inFactor, outFactor)));
}

export function computeTrackMediaOffset(params: {
  localTime: number;
  trimStartSeconds: number;
  sourceDurationSeconds: number | null;
  loop: boolean;
}): number | null {
  const { localTime, trimStartSeconds, sourceDurationSeconds, loop } = params;
  if (!Number.isFinite(localTime) || localTime < -1e-4) return null;

  const safeLocal = Math.max(0, localTime);
  const trimStart = Math.max(0, Number.isFinite(trimStartSeconds) ? trimStartSeconds : 0);
  const hasSourceDuration =
    sourceDurationSeconds !== null && Number.isFinite(sourceDurationSeconds) && sourceDurationSeconds > 0;

  if (loop) {
    if (hasSourceDuration) {
      const span = sourceDurationSeconds - trimStart;
      if (span > 1e-4) {
        return trimStart + (safeLocal % span);
      }
      return null;
    }
    return trimStart + safeLocal;
  }

  const offset = trimStart + safeLocal;
  if (hasSourceDuration && offset >= sourceDurationSeconds - 1e-4) {
    return null;
  }
  return offset;
}

export function resolveMixerTrackUrl(track: AudioMixerTrackInput, projectRoot: string): string {
  if (typeof track.resolvedUrl === "string" && track.resolvedUrl.trim().length > 0) {
    return track.resolvedUrl.trim();
  }
  if (typeof track.sourcePath === "string" && track.sourcePath.trim().length > 0) {
    return mediaFileUrl(track.sourcePath, projectRoot);
  }
  return "";
}

export interface AudioMixerOptions {
  createAudioElement?: (src: string) => HTMLAudioElement;
  createAudioContext?: () => AudioContext | null;
  fadeTickMs?: number;
  driftToleranceSeconds?: number;
}

interface ManagedChannel {
  id: string;
  url: string;
  audio: HTMLAudioElement;
  sourceNode: MediaElementAudioSourceNode | null;
  gainNode: GainNode | null;
  usingWebAudio: boolean;
  playing: boolean;
  failed: boolean;
  endedListener: (() => void) | null;
  errorListener: (() => void) | null;
  loadedMetadataListener: (() => void) | null;
  track: AudioMixerTrackInput;
  window: ResolvedAudioWindow;
}

function defaultCreateAudioElement(src: string): HTMLAudioElement {
  const audio = typeof Audio !== "undefined" ? new Audio() : document.createElement("audio");
  audio.preload = "auto";
  audio.crossOrigin = "anonymous";
  audio.src = src;
  return audio;
}

function defaultCreateAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const Ctor =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (typeof Ctor !== "function") return null;
  try {
    return new Ctor();
  } catch {
    return null;
  }
}

export class MultiTrackAudioMixer {
  private readonly createAudioElement: (src: string) => HTMLAudioElement;
  private readonly createAudioContext: () => AudioContext | null;
  private readonly fadeTickMs: number;
  private readonly driftToleranceSeconds: number;

  private audioCtx: AudioContext | null = null;
  private audioCtxAttempted = false;
  private readonly channels = new Map<string, ManagedChannel>();
  private readonly failedUrls = new Set<string>();
  private fadeTimer: ReturnType<typeof setInterval> | null = null;
  private lastState: AudioMixerSyncState | null = null;
  private lastProjectRoot: string | null = null;
  private lastSyncPerfMs = 0;
  private disposed = false;

  constructor(options: AudioMixerOptions = {}) {
    this.createAudioElement = options.createAudioElement ?? defaultCreateAudioElement;
    this.createAudioContext = options.createAudioContext ?? defaultCreateAudioContext;
    this.fadeTickMs = Math.max(16, options.fadeTickMs ?? 33);
    this.driftToleranceSeconds = Math.max(0.05, options.driftToleranceSeconds ?? 0.18);
  }

  public isDisposed(): boolean {
    return this.disposed;
  }

  public getChannelCount(): number {
    return this.channels.size;
  }

  public getActiveChannelIds(): string[] {
    const active: string[] = [];
    for (const [id, ch] of this.channels.entries()) {
      if (ch.playing) active.push(id);
    }
    return active;
  }

  public isUsingWebAudio(): boolean {
    for (const ch of this.channels.values()) {
      if (ch.usingWebAudio) return true;
    }
    return this.audioCtx !== null;
  }

  private ensureAudioContext(): AudioContext | null {
    if (this.disposed) return null;
    if (this.audioCtx !== null) return this.audioCtx;
    if (this.audioCtxAttempted) return null;
    this.audioCtxAttempted = true;
    try {
      this.audioCtx = this.createAudioContext();
    } catch {
      this.audioCtx = null;
    }
    return this.audioCtx;
  }

  private createChannel(track: AudioMixerTrackInput, url: string, win: ResolvedAudioWindow): ManagedChannel {
    const audio = this.createAudioElement(url);
    let sourceNode: MediaElementAudioSourceNode | null = null;
    let gainNode: GainNode | null = null;
    let usingWebAudio = false;

    const ctx = this.ensureAudioContext();
    if (
      ctx !== null &&
      typeof ctx.createMediaElementSource === "function" &&
      typeof ctx.createGain === "function" &&
      ctx.destination !== undefined
    ) {
      try {
        sourceNode = ctx.createMediaElementSource(audio);
        gainNode = ctx.createGain();
        sourceNode.connect(gainNode);
        gainNode.connect(ctx.destination);
        audio.muted = false;
        audio.volume = 1;
        usingWebAudio = true;
      } catch {
        try {
          sourceNode?.disconnect();
        } catch {
          // ignore disconnect errors during fallback
        }
        try {
          gainNode?.disconnect();
        } catch {
          // ignore disconnect errors during fallback
        }
        sourceNode = null;
        gainNode = null;
        usingWebAudio = false;
      }
    }

    const channel: ManagedChannel = {
      id: track.id,
      url,
      audio,
      sourceNode,
      gainNode,
      usingWebAudio,
      playing: false,
      failed: false,
      endedListener: null,
      errorListener: null,
      loadedMetadataListener: null,
      track,
      window: win,
    };

    const onEnded = () => {
      if (this.disposed || !channel.playing || channel.failed) return;
      if (channel.track.loop && this.lastState?.isPlaying) {
        const restartOffset = Math.max(0, Number.isFinite(channel.track.trimStartSeconds) ? channel.track.trimStartSeconds : 0);
        const knownDuration =
          channel.track.sourceDurationSeconds !== null &&
          Number.isFinite(channel.track.sourceDurationSeconds) &&
          channel.track.sourceDurationSeconds > 0
            ? channel.track.sourceDurationSeconds
            : Number.isFinite(channel.audio.duration) && channel.audio.duration > 0
              ? channel.audio.duration
              : null;
        if (knownDuration !== null && restartOffset >= knownDuration - 1e-4) {
          this.safePause(channel.audio);
          channel.playing = false;
          return;
        }
        this.safeSeek(channel.audio, restartOffset);
        this.safePlay(channel.audio);
      } else {
        channel.playing = false;
      }
    };
    const onError = () => {
      if (this.disposed) return;
      channel.failed = true;
      channel.playing = false;
      this.failedUrls.add(channel.url);
      this.safePause(channel.audio);
    };
    const onLoadedMetadata = () => {
      if (this.disposed || channel.failed || this.lastState === null) return;
      const track = channel.track;
      if (!track.loop || track.sourceDurationSeconds !== null) return;
      const dur = Number.isFinite(channel.audio.duration) && channel.audio.duration > 0 ? channel.audio.duration : null;
      if (dur === null) return;
      const elapsedSec = this.lastState.isPlaying ? Math.max(0, (Date.now() - this.lastSyncPerfMs) / 1000) : 0;
      const timelineTime = this.lastState.currentTime + elapsedSec;
      const localTime = timelineTime - channel.window.startSeconds;
      if (localTime < -1e-4 || localTime >= channel.window.durationSeconds - 1e-4) return;
      const wrappedOffset = computeTrackMediaOffset({
        localTime,
        trimStartSeconds: track.trimStartSeconds,
        sourceDurationSeconds: dur,
        loop: true,
      });
      if (wrappedOffset === null) {
        if (channel.playing || !channel.audio.paused) {
          this.safePause(channel.audio);
        }
        channel.playing = false;
        this.applyChannelGain(channel, 0);
        return;
      }
      const curTime = Number.isFinite(channel.audio.currentTime) ? channel.audio.currentTime : 0;
      if (Math.abs(curTime - wrappedOffset) > (this.lastState.isPlaying ? this.driftToleranceSeconds : 0.05)) {
        this.safeSeek(channel.audio, wrappedOffset);
      }
    };
    channel.endedListener = onEnded;
    channel.errorListener = onError;
    channel.loadedMetadataListener = onLoadedMetadata;
    if (typeof audio.addEventListener === "function") {
      audio.addEventListener("ended", onEnded);
      audio.addEventListener("error", onError);
      audio.addEventListener("loadedmetadata", onLoadedMetadata);
    }

    return channel;
  }

  private destroyChannel(channel: ManagedChannel): void {
    channel.playing = false;
    this.safePause(channel.audio);
    this.applyChannelGain(channel, 0);

    if (channel.endedListener && typeof channel.audio.removeEventListener === "function") {
      channel.audio.removeEventListener("ended", channel.endedListener);
      channel.endedListener = null;
    }
    if (channel.errorListener && typeof channel.audio.removeEventListener === "function") {
      channel.audio.removeEventListener("error", channel.errorListener);
      channel.errorListener = null;
    }
    if (channel.loadedMetadataListener && typeof channel.audio.removeEventListener === "function") {
      channel.audio.removeEventListener("loadedmetadata", channel.loadedMetadataListener);
      channel.loadedMetadataListener = null;
    }
    try {
      channel.sourceNode?.disconnect();
    } catch {
      // ignore disconnect errors
    }
    try {
      channel.gainNode?.disconnect();
    } catch {
      // ignore disconnect errors
    }
    try {
      channel.audio.removeAttribute?.("src");
      channel.audio.load?.();
    } catch {
      // ignore jsdom unimplemented load errors
    }
  }

  private safeSeek(audio: HTMLAudioElement, targetTime: number): void {
    const safeTime = Math.max(0, Number.isFinite(targetTime) ? targetTime : 0);
    try {
      audio.currentTime = safeTime;
    } catch {
      // ignore unseekable state
    }
  }

  private safePlay(audio: HTMLAudioElement): void {
    if (typeof audio.play !== "function") return;
    try {
      void Promise.resolve(audio.play()).catch(() => undefined);
    } catch {
      // ignore autoplay rejections in headless/jsdom environments
    }
  }

  private safePause(audio: HTMLAudioElement): void {
    if (typeof audio.pause !== "function") return;
    try {
      audio.pause();
    } catch {
      // ignore jsdom unimplemented pause errors
    }
  }

  private applyChannelGain(channel: ManagedChannel, gain: number): void {
    const clamped = Math.max(0, Math.min(2, Number.isFinite(gain) ? gain : 0));
    if (channel.usingWebAudio && channel.gainNode !== null) {
      channel.audio.muted = false;
      channel.audio.volume = 1;
      const param = channel.gainNode.gain;
      const now = this.audioCtx?.currentTime ?? 0;
      if (typeof param.setTargetAtTime === "function" && Number.isFinite(now)) {
        try {
          param.setTargetAtTime(clamped, now, 0.012);
          return;
        } catch {
          // fallback to direct assignment below
        }
      }
      param.value = clamped;
      return;
    }
    // HTMLAudioElement fallback clamps native volume to [0, 1]
    channel.audio.muted = clamped <= 1e-4;
    channel.audio.volume = Math.max(0, Math.min(1, clamped));
  }

  private stopFadeTimer(): void {
    if (this.fadeTimer !== null) {
      clearInterval(this.fadeTimer);
      this.fadeTimer = null;
    }
  }

  private ensureFadeTimer(): void {
    if (this.fadeTimer !== null || this.disposed) return;
    this.fadeTimer = setInterval(() => {
      this.tickEnvelopes();
    }, this.fadeTickMs);
  }

  private tickEnvelopes(): void {
    if (this.disposed || this.lastState === null || !this.lastState.isPlaying) {
      this.stopFadeTimer();
      return;
    }
    const elapsedSec = Math.max(0, (Date.now() - this.lastSyncPerfMs) / 1000);
    const estimatedTime = this.lastState.currentTime + elapsedSec;
    let anyActive = false;

    for (const channel of this.channels.values()) {
      if (!channel.playing) continue;
      const localTime = estimatedTime - channel.window.startSeconds;
      if (localTime < -1e-4 || localTime >= channel.window.durationSeconds - 1e-4) {
        this.applyChannelGain(channel, 0);
        this.safePause(channel.audio);
        channel.playing = false;
        continue;
      }
      const gain = computeEffectiveClipGain({
        localTime,
        clipDuration: channel.window.durationSeconds,
        volume: channel.track.volume,
        fadeInSeconds: channel.track.fadeInSeconds,
        fadeOutSeconds: channel.track.fadeOutSeconds,
      });
      this.applyChannelGain(channel, gain);
      anyActive = true;
    }

    if (!anyActive) {
      this.stopFadeTimer();
    }
  }

  public clearFailedUrl(url: string): void {
    this.failedUrls.delete(url);
    for (const channel of this.channels.values()) {
      if (channel.url === url) {
        channel.failed = false;
      }
    }
  }

  public clearFailedUrls(): void {
    this.failedUrls.clear();
    for (const channel of this.channels.values()) {
      channel.failed = false;
    }
  }

  public sync(state: AudioMixerSyncState): void {
    if (this.disposed) return;
    if (this.lastProjectRoot !== null && this.lastProjectRoot !== state.projectRoot) {
      this.clearFailedUrls();
    }
    this.lastProjectRoot = state.projectRoot;
    this.lastState = state;
    this.lastSyncPerfMs = Date.now();

    const validIds = new Set<string>();
    const validUrls = new Set<string>();
    const prepared: Array<{
      track: AudioMixerTrackInput;
      url: string;
      win: ResolvedAudioWindow;
    }> = [];

    for (const track of state.tracks) {
      const url = track.available ? resolveMixerTrackUrl(track, state.projectRoot) : "";
      if (!url) continue;
      validIds.add(track.id);
      validUrls.add(url);
      prepared.push({
        track,
        url,
        win: resolveAudioTrackWindow(track, state.totalDurationSeconds),
      });
    }

    for (const failedUrl of Array.from(this.failedUrls)) {
      if (!validUrls.has(failedUrl)) {
        this.failedUrls.delete(failedUrl);
      }
    }

    // Tear down removed or invalidated channels
    for (const [id, existing] of this.channels.entries()) {
      if (!validIds.has(id)) {
        this.destroyChannel(existing);
        this.channels.delete(id);
      }
    }

    let anyPlaying = false;

    for (const { track, url, win } of prepared) {
      let channel = this.channels.get(track.id);
      if (channel && channel.url !== url) {
        this.destroyChannel(channel);
        this.channels.delete(track.id);
        channel = undefined;
      }

      const laneAudible = isAudioLaneAudible(track.kind, state.laneState);
      const audible = !state.globalMuted && !track.muted && laneAudible && win.durationSeconds > 0;
      const localTime = state.currentTime - win.startSeconds;
      const inWindow = localTime >= -1e-4 && localTime < win.durationSeconds - 1e-4;
      const mediaOffset = inWindow
        ? computeTrackMediaOffset({
            localTime,
            trimStartSeconds: track.trimStartSeconds,
            sourceDurationSeconds: track.sourceDurationSeconds,
            loop: track.loop,
          })
        : null;

      if (this.failedUrls.has(url) || channel?.failed) {
        if (channel) {
          channel.track = track;
          channel.window = win;
          if (channel.playing || !channel.audio.paused) {
            this.safePause(channel.audio);
          }
          channel.playing = false;
          this.applyChannelGain(channel, 0);
        }
        continue;
      }

      if (state.isPlaying && audible && inWindow && mediaOffset !== null) {
        if (!channel) {
          channel = this.createChannel(track, url, win);
          this.channels.set(track.id, channel);
        } else {
          channel.track = track;
          channel.window = win;
        }

        const elementDuration =
          Number.isFinite(channel.audio.duration) && channel.audio.duration > 0
            ? channel.audio.duration
            : null;
        const resolvedSyncOffset =
          track.loop && track.sourceDurationSeconds === null
            ? elementDuration !== null
              ? computeTrackMediaOffset({
                  localTime,
                  trimStartSeconds: track.trimStartSeconds,
                  sourceDurationSeconds: elementDuration,
                  loop: true,
                })
              : null
            : mediaOffset;
        if (track.loop && track.sourceDurationSeconds === null && elementDuration !== null && resolvedSyncOffset === null) {
          if (channel.playing || !channel.audio.paused) {
            this.safePause(channel.audio);
          }
          channel.playing = false;
          this.applyChannelGain(channel, 0);
          continue;
        }

        if (this.audioCtx !== null && this.audioCtx.state === "suspended" && typeof this.audioCtx.resume === "function") {
          try {
            void Promise.resolve(this.audioCtx.resume()).catch(() => undefined);
          } catch {
            // ignore resume errors
          }
        }

        // Use native audio.loop only when starting from 0 so trimStartSeconds > 0 wraps cleanly via ended listener
        channel.audio.loop = track.loop && track.trimStartSeconds <= 1e-4;

        const curAudioTime = Number.isFinite(channel.audio.currentTime) ? channel.audio.currentTime : 0;
        const shouldSkipUnknownLoopDrift =
          track.loop && track.sourceDurationSeconds === null && elementDuration === null;
        if (!channel.playing) {
          if (resolvedSyncOffset !== null) {
            this.safeSeek(channel.audio, resolvedSyncOffset);
          } else if (shouldSkipUnknownLoopDrift) {
            const initialTrimStart = Math.max(
              0,
              Number.isFinite(track.trimStartSeconds) ? track.trimStartSeconds : 0,
            );
            if (Math.abs(curAudioTime - initialTrimStart) > 1e-4) {
              this.safeSeek(channel.audio, initialTrimStart);
            }
          }
        } else if (
          resolvedSyncOffset !== null &&
          Math.abs(curAudioTime - resolvedSyncOffset) > this.driftToleranceSeconds
        ) {
          this.safeSeek(channel.audio, resolvedSyncOffset);
        }

        const gain = computeEffectiveClipGain({
          localTime,
          clipDuration: win.durationSeconds,
          volume: track.volume,
          fadeInSeconds: track.fadeInSeconds,
          fadeOutSeconds: track.fadeOutSeconds,
        });
        this.applyChannelGain(channel, gain);

        if (!channel.playing || channel.audio.paused) {
          channel.playing = true;
          this.safePlay(channel.audio);
        }
        anyPlaying = true;
      } else if (channel) {
        channel.track = track;
        channel.window = win;
        if (channel.playing || !channel.audio.paused) {
          this.safePause(channel.audio);
        }
        channel.playing = false;
        this.applyChannelGain(channel, 0);
        if (!state.isPlaying && inWindow) {
          const pausedElementDuration =
            Number.isFinite(channel.audio.duration) && channel.audio.duration > 0 ? channel.audio.duration : null;
          const pausedSyncOffset =
            track.loop && track.sourceDurationSeconds === null
              ? pausedElementDuration !== null
                ? computeTrackMediaOffset({
                    localTime,
                    trimStartSeconds: track.trimStartSeconds,
                    sourceDurationSeconds: pausedElementDuration,
                    loop: true,
                  })
                : Math.max(0, Number.isFinite(track.trimStartSeconds) ? track.trimStartSeconds : 0)
              : mediaOffset;
          if (pausedSyncOffset !== null) {
            const curAudioTime = Number.isFinite(channel.audio.currentTime) ? channel.audio.currentTime : 0;
            if (Math.abs(curAudioTime - pausedSyncOffset) > 0.05) {
              this.safeSeek(channel.audio, pausedSyncOffset);
            }
          }
        }
      }
    }

    if (anyPlaying) {
      this.ensureFadeTimer();
    } else {
      this.stopFadeTimer();
    }
  }

  public pauseAll(): void {
    this.stopFadeTimer();
    for (const channel of this.channels.values()) {
      channel.playing = false;
      this.safePause(channel.audio);
      this.applyChannelGain(channel, 0);
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopFadeTimer();
    for (const channel of this.channels.values()) {
      this.destroyChannel(channel);
    }
    this.channels.clear();
    if (this.audioCtx !== null && this.audioCtx.state !== "closed" && typeof this.audioCtx.close === "function") {
      try {
        void Promise.resolve(this.audioCtx.close()).catch(() => undefined);
      } catch {
        // ignore close errors
      }
    }
    this.audioCtx = null;
    this.lastState = null;
    this.lastProjectRoot = null;
  }
}
