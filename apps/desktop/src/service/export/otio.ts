import type { ExportPlanClip, ExportSubtitleCue } from "./types.js";

function rationalTime(seconds: number, fps: number) {
  return {
    OTIO_SCHEMA: "RationalTime.1",
    rate: fps,
    value: Math.round(seconds * fps),
  };
}

function timeRange(startSeconds: number, durationSeconds: number, fps: number) {
  return {
    OTIO_SCHEMA: "TimeRange.1",
    start_time: rationalTime(startSeconds, fps),
    duration: rationalTime(durationSeconds, fps),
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
  const { name, fps, aspectRatio, clips, subtitles } = params;

  const videoChildren = clips.map((clip) => {
    const sourceTotal = clip.sourceDurationSeconds ?? (clip.trimStartSeconds + clip.effectiveSeconds);
    const mediaReference = clip.packageMediaRelativePath !== null
      ? {
          OTIO_SCHEMA: "ExternalReference.1",
          target_url: clip.packageMediaRelativePath,
          available_range: timeRange(0, sourceTotal, fps),
          metadata: {
            avw_clip_type: clip.clipType,
            avw_fit_mode: clip.fitMode,
          },
        }
      : {
          OTIO_SCHEMA: "MissingReference.1",
          available_range: timeRange(0, clip.effectiveSeconds, fps),
          metadata: {
            avw_clip_type: clip.clipType,
            avw_missing_reason: clip.missingReason ?? "缺素材占位",
          },
        };

    return {
      OTIO_SCHEMA: "Clip.2",
      name: clip.timelineClipName,
      source_range: timeRange(clip.trimStartSeconds, clip.effectiveSeconds, fps),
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
    global_start_time: rationalTime(0, fps),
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
