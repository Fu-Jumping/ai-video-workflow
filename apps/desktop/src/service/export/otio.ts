import type { AudioTrackKind } from "../project/sequence-store.js";
import type { ExportPlanAudioClip, ExportPlanClip, ExportSubtitleCue } from "./types.js";

const AUDIO_LANE_ORDER: readonly AudioTrackKind[] = ["dubbing", "bgm", "sfx"];

function rationalTimeFrames(frames: number, fps: number) {
  return {
    OTIO_SCHEMA: "RationalTime.1",
    rate: fps,
    value: frames,
  };
}

function timeRangeFrames(startFrames: number, durationFrames: number, fps: number) {
  return {
    OTIO_SCHEMA: "TimeRange.1",
    start_time: rationalTimeFrames(startFrames, fps),
    duration: rationalTimeFrames(durationFrames, fps),
  };
}

function safeNonNegativeSeconds(value: number | undefined | null, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

interface PlacedAudioClip {
  clip: ExportPlanAudioClip;
  startFrame: number;
  durFrame: number;
  endFrame: number;
}

function buildAudioSubTracks(
  audioClips: readonly ExportPlanAudioClip[],
  fps: number,
): Array<{ kind: AudioTrackKind; subIndex: number; clips: PlacedAudioClip[] }> {
  const result: Array<{ kind: AudioTrackKind; subIndex: number; clips: PlacedAudioClip[] }> = [];
  for (const kind of AUDIO_LANE_ORDER) {
    const laneClips: PlacedAudioClip[] = audioClips
      .filter((clip) => !clip.muted && clip.kind === kind && safeNonNegativeSeconds(clip.effectiveSeconds) > 0)
      .map((clip) => {
        const startFrame = Math.max(0, Math.round(safeNonNegativeSeconds(clip.startSeconds) * fps));
        const durFrame = Math.max(1, Math.round(safeNonNegativeSeconds(clip.effectiveSeconds) * fps));
        return { clip, startFrame, durFrame, endFrame: startFrame + durFrame };
      })
      .sort((a, b) => a.startFrame - b.startFrame || a.endFrame - b.endFrame || a.clip.id.localeCompare(b.clip.id));

    const subTracks: Array<{ endFrame: number; clips: PlacedAudioClip[] }> = [];
    for (const item of laneClips) {
      let target = subTracks.find((lane) => lane.endFrame <= item.startFrame);
      if (target === undefined) {
        target = { endFrame: 0, clips: [] };
        subTracks.push(target);
      }
      target.clips.push(item);
      target.endFrame = item.endFrame;
    }

    for (const [subIndex, subTrack] of subTracks.entries()) {
      result.push({ kind, subIndex, clips: subTrack.clips });
    }
  }
  return result;
}

/**
 * 生成零转场 OpenTimelineIO (.otio) 工程文件（V1 视频轨 + 可选多轨音频 Track.1）：
 * - 严禁插入 Transition；
 * - 每个片段名称保证唯一（#01_<shot>_<usageId>），防止达芬奇将同源闪回复用片段自动合并；
 * - 活跃音频按 dubbing / bgm / sfx 输出音频轨，同轨重叠自动拆分子轨确保 Gap.1 恒为非负。
 */
export function renderOtioTimeline(params: {
  name: string;
  fps: number;
  aspectRatio: string;
  clips: ExportPlanClip[];
  subtitles: ExportSubtitleCue[];
  audioClips?: ExportPlanAudioClip[];
}): string {
  const { name, aspectRatio, clips, subtitles, audioClips = [] } = params;
  const fps = Number.isFinite(params.fps) && params.fps > 0 ? params.fps : 25;

  const videoChildren = clips.map((clip) => {
    const trimStart = safeNonNegativeSeconds(clip.trimStartSeconds, 0);
    const effSec = safeNonNegativeSeconds(clip.effectiveSeconds, 0);
    const inFrame = Math.round(trimStart * fps);
    const durFrame = Math.max(1, Math.round(effSec * fps));
    const sourceTotal =
      typeof clip.sourceDurationSeconds === "number" && Number.isFinite(clip.sourceDurationSeconds) && clip.sourceDurationSeconds >= 0
        ? clip.sourceDurationSeconds
        : trimStart + effSec;
    const availableFrames = Math.max(Math.round(sourceTotal * fps), inFrame + durFrame);
    const mediaReference = clip.packageMediaRelativePath !== null
      ? {
          OTIO_SCHEMA: "ExternalReference.1",
          target_url: clip.packageMediaRelativePath,
          available_range: timeRangeFrames(0, availableFrames, fps),
          metadata: {
            avw_clip_type: clip.clipType,
            avw_fit_mode: clip.fitMode,
          },
        }
      : {
          OTIO_SCHEMA: "MissingReference.1",
          available_range: timeRangeFrames(0, inFrame + durFrame, fps),
          metadata: {
            avw_clip_type: clip.clipType,
            avw_missing_reason: clip.missingReason ?? "缺素材占位",
          },
        };

    return {
      OTIO_SCHEMA: "Clip.2",
      name: clip.timelineClipName,
      source_range: timeRangeFrames(inFrame, durFrame, fps),
      media_reference: mediaReference,
      metadata: {
        avw_usage_id: clip.usageId,
        avw_shot_id: clip.shotId,
        avw_audio_enabled: clip.audioEnabled,
        avw_audio_volume: clip.audioVolume,
      },
    };
  });

  const audioSubTracks = buildAudioSubTracks(audioClips, fps);
  const audioTracks = audioSubTracks.map((subTrack, trackIdx) => {
    const children: Array<Record<string, unknown>> = [];
    let cursorFrame = 0;
    for (const item of subTrack.clips) {
      const { clip, startFrame, durFrame } = item;
      const gapFrames = startFrame - cursorFrame;
      if (gapFrames > 0) {
        children.push({
          OTIO_SCHEMA: "Gap.1",
          name: "",
          source_range: timeRangeFrames(0, gapFrames, fps),
        });
      }
      let trimStart = safeNonNegativeSeconds(clip.trimStartSeconds, 0);
      if (
        clip.loop
        && typeof clip.sourceDurationSeconds === "number"
        && Number.isFinite(clip.sourceDurationSeconds)
        && clip.sourceDurationSeconds > 0
        && trimStart >= clip.sourceDurationSeconds
      ) {
        trimStart = trimStart % clip.sourceDurationSeconds;
      }
      const effSec = safeNonNegativeSeconds(clip.effectiveSeconds, 0);
      const inFrame = Math.round(trimStart * fps);
      const sourceTotal =
        typeof clip.sourceDurationSeconds === "number" && Number.isFinite(clip.sourceDurationSeconds) && clip.sourceDurationSeconds > 0
          ? clip.sourceDurationSeconds
          : trimStart + effSec;
      const availableFrames = Math.max(Math.round(sourceTotal * fps), inFrame + durFrame);
      const targetUrl = clip.packageMediaRelativePath ?? `./音频素材/${clip.fileName}`;
      const clipLabel = clip.label.trim().length > 0 ? clip.label.trim() : clip.fileName;

      children.push({
        OTIO_SCHEMA: "Clip.2",
        name: `${clipLabel}_${clip.id}`,
        source_range: timeRangeFrames(inFrame, durFrame, fps),
        media_reference: {
          OTIO_SCHEMA: "ExternalReference.1",
          target_url: targetUrl,
          available_range: timeRangeFrames(0, availableFrames, fps),
          metadata: {
            avw_audio_kind: clip.kind,
            avw_relative_path: clip.relativePath,
          },
        },
        metadata: {
          avw_audio_track_id: clip.id,
          kind: clip.kind,
          label: clipLabel,
          volume: Number.isFinite(clip.volume) ? clip.volume : 1,
          fadeInSeconds: safeNonNegativeSeconds(clip.fadeInSeconds, 0),
          fadeOutSeconds: safeNonNegativeSeconds(clip.fadeOutSeconds, 0),
          loop: Boolean(clip.loop),
        },
      });
      cursorFrame = startFrame + durFrame;
    }

    const laneName = subTrack.subIndex === 0
      ? `A${trackIdx + 1}_${subTrack.kind}`
      : `A${trackIdx + 1}_${subTrack.kind}_${subTrack.subIndex + 1}`;
    return {
      OTIO_SCHEMA: "Track.1",
      name: laneName,
      kind: "Audio",
      children,
      metadata: {
        avw_audio_kind: subTrack.kind,
        avw_audio_subtrack: subTrack.subIndex + 1,
      },
    };
  });

  const activeAudioCount = audioSubTracks.reduce((sum, t) => sum + t.clips.length, 0);
  const timeline = {
    OTIO_SCHEMA: "Timeline.1",
    name,
    global_start_time: rationalTimeFrames(0, fps),
    tracks: {
      OTIO_SCHEMA: "Stack.1",
      name: "tracks",
      children: [
        {
          OTIO_SCHEMA: "Track.1",
          name: "V1",
          kind: "Video",
          children: videoChildren,
        },
        ...audioTracks,
      ],
    },
    metadata: {
      avw_aspect_ratio: aspectRatio,
      avw_fps: fps,
      avw_zero_transitions: true,
      avw_subtitles_count: subtitles.length,
      ...(activeAudioCount > 0 ? { avw_audio_clips_count: activeAudioCount } : {}),
    },
  };

  return `${JSON.stringify(timeline, null, 2)}\n`;
}
