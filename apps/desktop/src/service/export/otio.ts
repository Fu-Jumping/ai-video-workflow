import {
  buildPlacedAudioSubTracks,
  computeContiguousVideoFrameRanges,
  encodeNleMediaUrl,
  normalizeNleFrameRate,
} from "./nle-format.js";
import type { ExportPlanAudioClip, ExportPlanClip, ExportSubtitleCue } from "./types.js";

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
 * 生成零转场 OpenTimelineIO (.otio) 工程文件（V1 视频轨 + 可选多轨音频 Track.1）：
 * - 严禁插入 Transition；
 * - 统一使用精确 NTSC / 整数帧率与累计绝对时间帧边界，彻底消除长序列音画累计漂移；
 * - 所有 `target_url` 按 RFC 3986 百分号编码，循环音频按物理源长度拆分为连续平铺片段；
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
  const { exactFps: fps } = normalizeNleFrameRate(params.fps);

  const placedVideos = computeContiguousVideoFrameRanges(clips, fps);
  const videoChildren = placedVideos.map((placed) => {
    const { clip, durFrames, inFrame, outFrame, sourceFrames } = placed;
    const mediaReference = clip.packageMediaRelativePath !== null
      ? {
          OTIO_SCHEMA: "ExternalReference.1",
          target_url: encodeNleMediaUrl(clip.packageMediaRelativePath),
          available_range: timeRangeFrames(0, sourceFrames, fps),
          metadata: {
            avw_clip_type: clip.clipType,
            avw_fit_mode: clip.fitMode,
          },
        }
      : {
          OTIO_SCHEMA: "MissingReference.1",
          available_range: timeRangeFrames(0, outFrame, fps),
          metadata: {
            avw_clip_type: clip.clipType,
            avw_missing_reason: clip.missingReason ?? "缺素材占位",
          },
        };

    return {
      OTIO_SCHEMA: "Clip.2",
      name: clip.timelineClipName,
      source_range: timeRangeFrames(inFrame, durFrames, fps),
      media_reference: mediaReference,
      metadata: {
        avw_usage_id: clip.usageId,
        avw_shot_id: clip.shotId,
        avw_audio_enabled: clip.audioEnabled,
        avw_audio_volume: clip.audioVolume,
      },
    };
  });

  const audioSubTracks = buildPlacedAudioSubTracks(audioClips, fps);
  const audioTracks = audioSubTracks.map((subTrack, trackIdx) => {
    const children: Array<Record<string, unknown>> = [];
    let cursorFrame = 0;
    for (const item of subTrack.items) {
      const { segment, startFrame, durFrames, inFrame, sourceFrames } = item;
      const { clip } = segment;
      const gapFrames = startFrame - cursorFrame;
      if (gapFrames > 0) {
        children.push({
          OTIO_SCHEMA: "Gap.1",
          name: "",
          source_range: timeRangeFrames(0, gapFrames, fps),
        });
      }
      const rawTargetUrl = clip.packageMediaRelativePath ?? `./音频素材/${clip.fileName}`;
      const targetUrl = encodeNleMediaUrl(rawTargetUrl);
      const clipLabel = clip.label.trim().length > 0 ? clip.label.trim() : clip.fileName;
      const clipName =
        segment.tileCount > 1
          ? `${clipLabel}_${clip.id}_tile${segment.tileIndex + 1}`
          : `${clipLabel}_${clip.id}`;

      children.push({
        OTIO_SCHEMA: "Clip.2",
        name: clipName,
        source_range: timeRangeFrames(inFrame, durFrames, fps),
        media_reference: {
          OTIO_SCHEMA: "ExternalReference.1",
          target_url: targetUrl,
          available_range: timeRangeFrames(0, sourceFrames, fps),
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
          fadeInSeconds: segment.fadeInSeconds,
          fadeOutSeconds: segment.fadeOutSeconds,
          loop: Boolean(clip.loop),
          ...(segment.tileCount > 1
            ? {
                avw_loop_tile_index: segment.tileIndex,
                avw_loop_tile_count: segment.tileCount,
              }
            : {}),
        },
      });
      cursorFrame = startFrame + durFrames;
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

  const activeAudioCount = audioSubTracks.reduce((sum, t) => sum + t.items.length, 0);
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
