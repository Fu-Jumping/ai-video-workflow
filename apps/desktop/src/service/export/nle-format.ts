import type { AudioTrackKind } from "../project/sequence-store.js";
import type { ExportPlanAudioClip, ExportPlanClip } from "./types.js";

export const AUDIO_LANE_ORDER: readonly AudioTrackKind[] = ["dubbing", "bgm", "sfx"];
export const MAX_LOOP_AUDIO_TILES = 500;

export interface NleFrameRate {
  timebase: number;
  ntsc: "TRUE" | "FALSE";
  exactFps: number;
}

/**
 * 统一归一化 NLE 工程帧率（FCP7 XML 与 OTIO 共用）：
 * - 标准 NTSC 丢帧率（23.976 / 29.97 / 59.94）精确映射到 24000/1001、30000/1001、60000/1001；
 * - 其余有限正数统一取正整数帧率，确保 FCP7 `<timebase>` 与 OTIO `rate` 严格一致；
 * - 非法/非有限值回退到 25 fps。
 */
export function normalizeNleFrameRate(rawFps: number): NleFrameRate {
  const safe = Number.isFinite(rawFps) && rawFps > 0 ? rawFps : 25;
  if (Math.abs(safe - 23.976) < 0.01) return { timebase: 24, ntsc: "TRUE", exactFps: 24000 / 1001 };
  if (Math.abs(safe - 29.97) < 0.01) return { timebase: 30, ntsc: "TRUE", exactFps: 30000 / 1001 };
  if (Math.abs(safe - 59.94) < 0.01) return { timebase: 60, ntsc: "TRUE", exactFps: 60000 / 1001 };
  const rounded = Math.max(1, Math.round(safe));
  return { timebase: rounded, ntsc: "FALSE", exactFps: rounded };
}

export function safeNonNegativeSeconds(value: number | undefined | null, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function encodeRfc3986Segment(segment: string): string {
  return encodeURIComponent(segment).replace(
    /[!'()*]/gu,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodePathSegments(pathText: string): string {
  return pathText
    .split("/")
    .map((seg) => (seg === "" || seg === "." || seg === ".." ? seg : encodeRfc3986Segment(seg)))
    .join("/");
}

/**
 * 将交付包相对路径或本地绝对路径编码为符合 RFC 3986 的 NLE 媒体 URL（FCP7 `<pathurl>` 与 OTIO `target_url` 共用）：
 * - 剔除控制字符并统一反斜杠为 `/`；
 * - 绝对路径（Windows 盘符或 POSIX `/`）转为 `file://localhost/...`；
 * - 逐段对 `#`、`%`、`?`、空格、RFC 3986 子分隔符及非 ASCII UTF-8（含中文）执行百分号编码。
 */
export function encodeNleMediaUrl(rawPath: string): string {
  const cleaned = rawPath.replace(/[\u0000-\u001f\u007f]/gu, "").replace(/\\/gu, "/");
  if (cleaned.length === 0) return "";
  if (/^file:\/\//iu.test(cleaned)) {
    const withoutScheme = cleaned.replace(/^file:\/\//iu, "");
    const slashIdx = withoutScheme.indexOf("/");
    if (slashIdx < 0) return `file://${withoutScheme}`;
    const host = withoutScheme.slice(0, slashIdx);
    const rest = withoutScheme.slice(slashIdx + 1);
    const winDrive = rest.match(/^([A-Za-z]):\/(.*)$/u);
    if (winDrive) {
      return `file://${host}/${winDrive[1]}:/${encodePathSegments(winDrive[2]!)}`;
    }
    return `file://${host}/${encodePathSegments(rest)}`;
  }
  const winDriveMatch = cleaned.match(/^([A-Za-z]):\/(.*)$/u);
  if (winDriveMatch) {
    return `file://localhost/${winDriveMatch[1]}:/${encodePathSegments(winDriveMatch[2]!)}`;
  }
  if (cleaned.startsWith("/")) {
    return `file://localhost/${encodePathSegments(cleaned.slice(1))}`;
  }
  return encodePathSegments(cleaned);
}

export interface PlacedVideoFrameRange {
  clip: ExportPlanClip;
  startFrame: number;
  endFrame: number;
  durFrames: number;
  inFrame: number;
  outFrame: number;
  sourceFrames: number;
}

/**
 * 基于累计绝对时间派生无缝衔接的视频帧区间：
 * 避免每段独立 `Math.round(effSec * fps)` 导致的累计漂移，保证任意长度时间线与绝对秒数音轨误差 <= ±0.5 帧。
 */
export function computeContiguousVideoFrameRanges(
  clips: readonly ExportPlanClip[],
  exactFps: number,
): PlacedVideoFrameRange[] {
  const results: PlacedVideoFrameRange[] = [];
  let cursorFrame = 0;
  let cumEndSeconds = 0;

  for (const clip of clips) {
    const effSec = safeNonNegativeSeconds(clip.effectiveSeconds, 0);
    const trimStart = safeNonNegativeSeconds(clip.trimStartSeconds, 0);
    const sumEnd = cumEndSeconds + effSec;
    const targetEndSec =
      Number.isFinite(clip.endSeconds) && Math.abs(clip.endSeconds - sumEnd) < 1e-3
        ? clip.endSeconds
        : sumEnd;

    const startFrame = cursorFrame;
    const endFrame = Math.max(startFrame + 1, Math.round(targetEndSec * exactFps));
    const durFrames = endFrame - startFrame;
    cursorFrame = endFrame;
    cumEndSeconds = targetEndSec;

    const inFrame = Math.round(trimStart * exactFps);
    const outFrame = inFrame + durFrames;
    const srcSec =
      typeof clip.sourceDurationSeconds === "number"
      && Number.isFinite(clip.sourceDurationSeconds)
      && clip.sourceDurationSeconds >= 0
        ? clip.sourceDurationSeconds
        : trimStart + effSec;
    const sourceFrames = Math.max(Math.round(srcSec * exactFps), outFrame);

    results.push({
      clip,
      startFrame,
      endFrame,
      durFrames,
      inFrame,
      outFrame,
      sourceFrames,
    });
  }

  return results;
}

export interface ExpandedAudioSegment {
  clip: ExportPlanAudioClip;
  tileIndex: number;
  tileCount: number;
  startSeconds: number;
  endSeconds: number;
  effectiveSeconds: number;
  trimStartSeconds: number;
  sourceDurationSeconds: number;
  fadeInSeconds: number;
  fadeOutSeconds: number;
  /** 是否源自启用了 loop 且已知物理长度的循环铺满。 */
  tiledFromLoop: boolean;
}

/**
 * 将 `loop === true` 且已知物理源时长的音频按真实物理长度拆分为连续平铺片段，
 * 确保 NLE 工程内每段素材的 `available_range` / `<file><duration>` 永不超过物理音频长度；
 * 淡入只挂在第一片，淡出只挂在最后一片。
 */
export function expandLoopingAudioSegments(clip: ExportPlanAudioClip): ExpandedAudioSegment[] {
  const effSec = safeNonNegativeSeconds(clip.effectiveSeconds, 0);
  if (effSec <= 0) return [];

  const startSec = safeNonNegativeSeconds(clip.startSeconds, 0);
  const rawTrimStart = safeNonNegativeSeconds(clip.trimStartSeconds, 0);
  const srcSec =
    typeof clip.sourceDurationSeconds === "number"
    && Number.isFinite(clip.sourceDurationSeconds)
    && clip.sourceDurationSeconds > 0
      ? clip.sourceDurationSeconds
      : null;
  const fadeInTotal = safeNonNegativeSeconds(clip.fadeInSeconds, 0);
  const fadeOutTotal = safeNonNegativeSeconds(clip.fadeOutSeconds, 0);

  if (!clip.loop || srcSec === null) {
    return [
      {
        clip,
        tileIndex: 0,
        tileCount: 1,
        startSeconds: startSec,
        endSeconds: startSec + effSec,
        effectiveSeconds: effSec,
        trimStartSeconds: rawTrimStart,
        sourceDurationSeconds: srcSec ?? rawTrimStart + effSec,
        fadeInSeconds: Math.min(fadeInTotal, effSec),
        fadeOutSeconds: Math.min(fadeOutTotal, effSec),
        tiledFromLoop: false,
      },
    ];
  }

  const firstTrimStart = rawTrimStart >= srcSec ? rawTrimStart % srcSec : rawTrimStart;
  const tiles: ExpandedAudioSegment[] = [];
  let remaining = effSec;
  let curStart = startSec;

  while (remaining > 1e-6 && tiles.length < MAX_LOOP_AUDIO_TILES) {
    const tileTrim = tiles.length === 0 ? firstTrimStart : 0;
    const available = Math.max(1e-6, srcSec - tileTrim);
    const segDur = Math.min(remaining, available);
    tiles.push({
      clip,
      tileIndex: tiles.length,
      tileCount: 0,
      startSeconds: curStart,
      endSeconds: curStart + segDur,
      effectiveSeconds: segDur,
      trimStartSeconds: tileTrim,
      sourceDurationSeconds: srcSec,
      fadeInSeconds: 0,
      fadeOutSeconds: 0,
      tiledFromLoop: true,
    });
    curStart += segDur;
    remaining -= segDur;
  }

  const total = tiles.length;
  for (let i = 0; i < total; i += 1) {
    const tile = tiles[i]!;
    tile.tileCount = total;
    if (i === 0) tile.fadeInSeconds = Math.min(fadeInTotal, tile.effectiveSeconds);
    if (i === total - 1) tile.fadeOutSeconds = Math.min(fadeOutTotal, tile.effectiveSeconds);
  }
  return tiles;
}

export interface PlacedAudioFrameItem {
  segment: ExpandedAudioSegment;
  startFrame: number;
  endFrame: number;
  durFrames: number;
  inFrame: number;
  outFrame: number;
  sourceFrames: number;
}

export interface PlacedAudioSubTrack {
  kind: AudioTrackKind;
  subIndex: number;
  items: PlacedAudioFrameItem[];
}

/**
 * 将多轨音频展开循环铺满、按绝对秒数换算帧位并自动拆分子轨（同轨重叠绝不冲突、循环平铺零缝隙且不超物理帧数）。
 */
export function buildPlacedAudioSubTracks(
  audioClips: readonly ExportPlanAudioClip[],
  exactFps: number,
): PlacedAudioSubTrack[] {
  const result: PlacedAudioSubTrack[] = [];

  for (const kind of AUDIO_LANE_ORDER) {
    const activeLaneClips = audioClips
      .filter((clip) => !clip.muted && clip.kind === kind && safeNonNegativeSeconds(clip.effectiveSeconds) > 0)
      .map((clip) => {
        const segments = expandLoopingAudioSegments(clip);
        const placed: PlacedAudioFrameItem[] = [];
        if (segments.length === 0) return null;

        let curFrame = Math.max(0, Math.round(segments[0]!.startSeconds * exactFps));
        for (const seg of segments) {
          const physicalSourceFrames = Math.max(1, Math.round(seg.sourceDurationSeconds * exactFps));
          const inFrame = seg.tiledFromLoop
            ? Math.min(Math.max(0, physicalSourceFrames - 1), Math.round(seg.trimStartSeconds * exactFps))
            : Math.round(seg.trimStartSeconds * exactFps);
          const rawEndFrame = Math.max(curFrame + 1, Math.round(seg.endSeconds * exactFps));
          const rawDurFrames = rawEndFrame - curFrame;
          const durFrames = seg.tiledFromLoop
            ? Math.max(1, Math.min(rawDurFrames, Math.max(1, physicalSourceFrames - inFrame)))
            : rawDurFrames;
          const startFrame = curFrame;
          const endFrame = startFrame + durFrames;
          const outFrame = inFrame + durFrames;
          const sourceFrames = seg.tiledFromLoop
            ? Math.max(physicalSourceFrames, outFrame)
            : Math.max(physicalSourceFrames, outFrame);
          placed.push({
            segment: seg,
            startFrame,
            endFrame,
            durFrames,
            inFrame,
            outFrame,
            sourceFrames,
          });
          curFrame = endFrame;
        }

        return {
          clip,
          groupStartFrame: placed[0]!.startFrame,
          groupEndFrame: placed[placed.length - 1]!.endFrame,
          items: placed,
        };
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
      .sort(
        (a, b) =>
          a.groupStartFrame - b.groupStartFrame
          || a.groupEndFrame - b.groupEndFrame
          || a.clip.id.localeCompare(b.clip.id),
      );

    const subTracks: Array<{ endFrame: number; items: PlacedAudioFrameItem[] }> = [];
    for (const group of activeLaneClips) {
      let target = subTracks.find((lane) => lane.endFrame <= group.groupStartFrame);
      if (target === undefined) {
        target = { endFrame: 0, items: [] };
        subTracks.push(target);
      }
      target.items.push(...group.items);
      target.endFrame = group.groupEndFrame;
    }

    for (const [subIndex, subTrack] of subTracks.entries()) {
      result.push({ kind, subIndex, items: subTrack.items });
    }
  }

  return result;
}
