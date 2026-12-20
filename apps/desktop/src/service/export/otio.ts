import type { ExportPlanClip, ExportSubtitleCue } from "./types.js";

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

/**
 * 生成单轨零转场 OpenTimelineIO (.otio) 工程文件：
 * - 严禁插入 Transition；
 * - 每个片段名称保证唯一（#01_<shot>_<usageId>），防止达芬奇将同源闪回复用片段自动合并。
 */
export function renderOtioTimeline(params: {
  name: string;
  fps: number;
  aspectRatio: string;
  clips: ExportPlanClip[];
  subtitles: ExportSubtitleCue[];
}): string {
  const { name, aspectRatio, clips, subtitles } = params;
  const fps = Number.isFinite(params.fps) && params.fps > 0 ? params.fps : 25;

  const videoChildren = clips.map((clip) => {
    const trimStart = Number.isFinite(clip.trimStartSeconds) && clip.trimStartSeconds >= 0 ? clip.trimStartSeconds : 0;
    const effSec = Number.isFinite(clip.effectiveSeconds) && clip.effectiveSeconds >= 0 ? clip.effectiveSeconds : 0;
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
      ],
    },
    metadata: {
      avw_aspect_ratio: aspectRatio,
      avw_fps: fps,
      avw_zero_transitions: true,
      avw_subtitles_count: subtitles.length,
    },
  };

  return `${JSON.stringify(timeline, null, 2)}\n`;
}
