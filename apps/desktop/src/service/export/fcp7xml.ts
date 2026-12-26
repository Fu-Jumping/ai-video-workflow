import {
  buildPlacedAudioSubTracks,
  computeContiguousVideoFrameRanges,
  encodeNleMediaUrl,
  normalizeNleFrameRate,
} from "./nle-format.js";
import { resolveAspectRatioDimensions } from "./subtitles.js";
import type { ExportPlanAudioClip, ExportPlanClip } from "./types.js";

function escapeXml(value: string): string {
  return value
    // XML 1.0 非法控制字符剔除（保留 TAB / LF / CR）。
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "")
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&apos;");
}

function formatFcpLevel(volume: number): string {
  const clamped = Number.isFinite(volume) ? Math.min(2, Math.max(0, volume)) : 1;
  return String(Number(clamped.toFixed(4)));
}

function renderAudioLevelsFilterLines(params: {
  volume: number;
  fadeInSeconds: number;
  fadeOutSeconds: number;
  exactFps: number;
  inFrame: number;
  outFrame: number;
}): string[] {
  const vol = Number.isFinite(params.volume) ? Math.min(2, Math.max(0, params.volume)) : 1;
  const durFrames = Math.max(1, params.outFrame - params.inFrame);
  const fadeInFrames = Math.min(durFrames, Math.max(0, Math.round(params.fadeInSeconds * params.exactFps)));
  const fadeOutFrames = Math.min(
    Math.max(0, durFrames - fadeInFrames),
    Math.max(0, Math.round(params.fadeOutSeconds * params.exactFps)),
  );
  const hasNonUnityGain = Math.abs(vol - 1) > 1e-4;
  if (!hasNonUnityGain && fadeInFrames <= 0 && fadeOutFrames <= 0) {
    return [];
  }

  const volStr = formatFcpLevel(vol);
  const keyframeLines: string[] = [];
  if (fadeInFrames > 0 || fadeOutFrames > 0) {
    const points: Array<{ when: number; value: string }> = [];
    if (fadeInFrames > 0) {
      points.push({ when: params.inFrame, value: "0" });
      points.push({ when: params.inFrame + fadeInFrames, value: volStr });
    } else {
      points.push({ when: params.inFrame, value: volStr });
    }
    if (fadeOutFrames > 0) {
      const fadeOutStart = params.outFrame - fadeOutFrames;
      const last = points[points.length - 1];
      if (last === undefined || last.when !== fadeOutStart) {
        points.push({ when: fadeOutStart, value: volStr });
      }
      points.push({ when: params.outFrame, value: "0" });
    } else {
      const last = points[points.length - 1];
      if (last === undefined || last.when !== params.outFrame) {
        points.push({ when: params.outFrame, value: volStr });
      }
    }
    for (const point of points) {
      keyframeLines.push(
        `                  <keyframe><when>${point.when}</when><value>${point.value}</value></keyframe>`,
      );
    }
  }

  return [
    "            <filter>",
    "              <effect>",
    "                <name>Audio Levels</name>",
    "                <effectid>audiolevels</effectid>",
    "                <effectcategory>audiolevels</effectcategory>",
    "                <effecttype>audiolevels</effecttype>",
    "                <mediatype>audio</mediatype>",
    "                <parameter>",
    "                  <name>Level</name>",
    "                  <parameterid>level</parameterid>",
    "                  <valuemin>0</valuemin>",
    "                  <valuemax>3.98109</valuemax>",
    `                  <value>${volStr}</value>`,
    ...keyframeLines,
    "                </parameter>",
    "              </effect>",
    "            </filter>",
  ];
}

/**
 * 生成 Final Cut Pro 7 XML (.fcpxml) 交换文件（兼容 Premiere / 达芬奇导入）：
 * - 零画面转场（<transitionitem> 恒为 0）；
 * - 按项目画幅输出对应分辨率与对齐后的 NTSC/整数帧率，累计时间帧换算消除音画漂移；
 * - 所有 `<pathurl>` 按 RFC 3986 编码，缺素材片段输出标准 `<generatoritem>` Slug（零空 `<pathurl>`）；
 * - 含音轨视频片段（`clipType === "video" && audioEnabled && hasAudioStream === true`）输出关联音轨与双向 `<link>`；
 * - 循环 BGM 按真实物理长度平铺并保留音量/淡入淡出 `audiolevels` 关键帧。
 */
export function renderFcp7Xml(params: {
  name: string;
  fps: number;
  aspectRatio: string;
  clips: ExportPlanClip[];
  audioClips?: ExportPlanAudioClip[];
}): string {
  const { name, fps, aspectRatio, clips, audioClips = [] } = params;
  const { timebase, ntsc, exactFps } = normalizeNleFrameRate(fps);
  const { width, height } = resolveAspectRatioDimensions(aspectRatio);

  const placedVideos = computeContiguousVideoFrameRanges(clips, exactFps);
  const videoEndFrame = placedVideos.length > 0 ? placedVideos[placedVideos.length - 1]!.endFrame : 0;

  interface VoicedVideoEntry {
    placed: (typeof placedVideos)[number];
    videoClipIndex: number;
    audioClipIndex: number;
    videoClipId: string;
    audioClipId: string;
    fileId: string;
  }

  const voicedVideos: VoicedVideoEntry[] = [];
  const voicedByVideoIndex = new Map<number, VoicedVideoEntry>();

  for (const [idx, placed] of placedVideos.entries()) {
    const { clip } = placed;
    const isVoicedVideo =
      clip.clipType === "video"
      && clip.audioEnabled
      && clip.hasAudioStream === true
      && clip.packageMediaRelativePath !== null;
    if (!isVoicedVideo) continue;
    const entry: VoicedVideoEntry = {
      placed,
      videoClipIndex: idx + 1,
      audioClipIndex: voicedVideos.length + 1,
      videoClipId: `clip-${clip.usageId}`,
      audioClipId: `video-audio-${clip.usageId}`,
      fileId: `file-${clip.usageId}`,
    };
    voicedVideos.push(entry);
    voicedByVideoIndex.set(idx, entry);
  }

  const clipItems = placedVideos.map((placed, idx) => {
    const { clip, startFrame, endFrame, durFrames, inFrame, outFrame, sourceFrames } = placed;
    if (clip.packageMediaRelativePath === null) {
      return [
        `          <generatoritem id="${escapeXml(`slug-${clip.usageId}`)}">`,
        `            <name>${escapeXml(clip.timelineClipName)}</name>`,
        `            <duration>${durFrames}</duration>`,
        `            <rate><timebase>${timebase}</timebase><ntsc>${ntsc}</ntsc></rate>`,
        `            <start>${startFrame}</start>`,
        `            <end>${endFrame}</end>`,
        "            <in>0</in>",
        `            <out>${durFrames}</out>`,
        "            <effect>",
        "              <name>Slug</name>",
        "              <effectid>Slug</effectid>",
        "              <effectcategory>Video</effectcategory>",
        "              <effecttype>generator</effecttype>",
        "              <mediatype>video</mediatype>",
        "            </effect>",
        "          </generatoritem>",
      ].join("\n");
    }

    const fileId = `file-${clip.usageId}`;
    const pathUrl = encodeNleMediaUrl(clip.packageMediaRelativePath);
    const voiced = voicedByVideoIndex.get(idx);
    const mediaAudioLines = voiced !== undefined
      ? [
          "                <audio>",
          "                  <samplecharacteristics>",
          "                    <depth>16</depth>",
          "                    <samplerate>48000</samplerate>",
          "                  </samplecharacteristics>",
          "                  <channelcount>2</channelcount>",
          "                </audio>",
        ]
      : [];
    const linkLines = voiced !== undefined
      ? [
          "            <link>",
          `              <linkclipref>${escapeXml(voiced.videoClipId)}</linkclipref>`,
          "              <mediatype>video</mediatype>",
          "              <trackindex>1</trackindex>",
          `              <clipindex>${voiced.videoClipIndex}</clipindex>`,
          "            </link>",
          "            <link>",
          `              <linkclipref>${escapeXml(voiced.audioClipId)}</linkclipref>`,
          "              <mediatype>audio</mediatype>",
          "              <trackindex>1</trackindex>",
          `              <clipindex>${voiced.audioClipIndex}</clipindex>`,
          "            </link>",
        ]
      : [];

    return [
      `          <clipitem id="${escapeXml(`clip-${clip.usageId}`)}">`,
      `            <name>${escapeXml(clip.timelineClipName)}</name>`,
      `            <duration>${sourceFrames}</duration>`,
      `            <rate><timebase>${timebase}</timebase><ntsc>${ntsc}</ntsc></rate>`,
      `            <start>${startFrame}</start>`,
      `            <end>${endFrame}</end>`,
      `            <in>${inFrame}</in>`,
      `            <out>${outFrame}</out>`,
      `            <file id="${escapeXml(fileId)}">`,
      `              <name>${escapeXml(clip.fileName ?? clip.timelineClipName)}</name>`,
      `              <pathurl>${escapeXml(pathUrl)}</pathurl>`,
      `              <duration>${sourceFrames}</duration>`,
      `              <rate><timebase>${timebase}</timebase><ntsc>${ntsc}</ntsc></rate>`,
      "              <media>",
      `                <video><samplecharacteristics><width>${width}</width><height>${height}</height></samplecharacteristics></video>`,
      ...mediaAudioLines,
      "              </media>",
      "            </file>",
      ...linkLines,
      "          </clipitem>",
    ].join("\n");
  });

  const audioSubTracks = buildPlacedAudioSubTracks(audioClips, exactFps);
  let maxAudioEndFrame = 0;
  const audioSectionLines: string[] = [];

  if (voicedVideos.length > 0 || audioSubTracks.length > 0) {
    audioSectionLines.push(
      "      <audio>",
      "        <numOutputChannels>2</numOutputChannels>",
      "        <format>",
      "          <samplecharacteristics>",
      "            <depth>16</depth>",
      "            <samplerate>48000</samplerate>",
      "          </samplecharacteristics>",
      "        </format>",
    );

    if (voicedVideos.length > 0) {
      audioSectionLines.push("        <track>");
      for (const voiced of voicedVideos) {
        const { clip, startFrame, endFrame, inFrame, outFrame, sourceFrames } = voiced.placed;
        if (endFrame > maxAudioEndFrame) maxAudioEndFrame = endFrame;
        const filterLines = renderAudioLevelsFilterLines({
          volume: clip.audioVolume,
          fadeInSeconds: 0,
          fadeOutSeconds: 0,
          exactFps,
          inFrame,
          outFrame,
        });
        audioSectionLines.push(
          `          <clipitem id="${escapeXml(voiced.audioClipId)}">`,
          `            <name>${escapeXml(clip.timelineClipName)}</name>`,
          `            <duration>${sourceFrames}</duration>`,
          `            <rate><timebase>${timebase}</timebase><ntsc>${ntsc}</ntsc></rate>`,
          `            <start>${startFrame}</start>`,
          `            <end>${endFrame}</end>`,
          `            <in>${inFrame}</in>`,
          `            <out>${outFrame}</out>`,
          `            <file id="${escapeXml(voiced.fileId)}"/>`,
          "            <sourcetrack>",
          "              <mediatype>audio</mediatype>",
          "              <trackindex>1</trackindex>",
          "            </sourcetrack>",
          ...filterLines,
          "            <link>",
          `              <linkclipref>${escapeXml(voiced.videoClipId)}</linkclipref>`,
          "              <mediatype>video</mediatype>",
          "              <trackindex>1</trackindex>",
          `              <clipindex>${voiced.videoClipIndex}</clipindex>`,
          "            </link>",
          "            <link>",
          `              <linkclipref>${escapeXml(voiced.audioClipId)}</linkclipref>`,
          "              <mediatype>audio</mediatype>",
          "              <trackindex>1</trackindex>",
          `              <clipindex>${voiced.audioClipIndex}</clipindex>`,
          "            </link>",
          "          </clipitem>",
        );
      }
      audioSectionLines.push("        </track>");
    }

    const declaredAudioFileIds = new Set<string>();
    for (const subTrack of audioSubTracks) {
      audioSectionLines.push("        <track>");
      for (const item of subTrack.items) {
        const { segment, startFrame, endFrame, inFrame, outFrame, sourceFrames } = item;
        const { clip } = segment;
        if (endFrame > maxAudioEndFrame) maxAudioEndFrame = endFrame;
        const rawPathUrl = clip.packageMediaRelativePath ?? `./音频素材/${clip.fileName}`;
        const pathUrl = encodeNleMediaUrl(rawPathUrl);
        const clipLabel = clip.label.trim().length > 0 ? clip.label.trim() : clip.fileName;
        const fileId = `audio-file-${clip.id}`;
        const clipItemId =
          segment.tileCount > 1
            ? `audio-clip-${clip.id}-tile-${segment.tileIndex + 1}`
            : `audio-clip-${clip.id}`;
        const clipDisplayName =
          segment.tileCount > 1
            ? `${clipLabel}_${clip.id}_tile${segment.tileIndex + 1}`
            : `${clipLabel}_${clip.id}`;
        const filterLines = renderAudioLevelsFilterLines({
          volume: clip.volume,
          fadeInSeconds: segment.fadeInSeconds,
          fadeOutSeconds: segment.fadeOutSeconds,
          exactFps,
          inFrame,
          outFrame,
        });

        const fileLines = declaredAudioFileIds.has(fileId)
          ? [`            <file id="${escapeXml(fileId)}"/>`]
          : [
              `            <file id="${escapeXml(fileId)}">`,
              `              <name>${escapeXml(clip.fileName)}</name>`,
              `              <pathurl>${escapeXml(pathUrl)}</pathurl>`,
              `              <duration>${sourceFrames}</duration>`,
              `              <rate><timebase>${timebase}</timebase><ntsc>${ntsc}</ntsc></rate>`,
              "              <media>",
              "                <audio>",
              "                  <samplecharacteristics>",
              "                    <depth>16</depth>",
              "                    <samplerate>48000</samplerate>",
              "                  </samplecharacteristics>",
              "                  <channelcount>2</channelcount>",
              "                </audio>",
              "              </media>",
              "            </file>",
            ];
        declaredAudioFileIds.add(fileId);

        audioSectionLines.push(
          `          <clipitem id="${escapeXml(clipItemId)}">`,
          `            <name>${escapeXml(clipDisplayName)}</name>`,
          `            <duration>${sourceFrames}</duration>`,
          `            <rate><timebase>${timebase}</timebase><ntsc>${ntsc}</ntsc></rate>`,
          `            <start>${startFrame}</start>`,
          `            <end>${endFrame}</end>`,
          `            <in>${inFrame}</in>`,
          `            <out>${outFrame}</out>`,
          ...fileLines,
          "            <sourcetrack>",
          "              <mediatype>audio</mediatype>",
          "              <trackindex>1</trackindex>",
          "            </sourcetrack>",
          ...filterLines,
          "          </clipitem>",
        );
      }
      audioSectionLines.push("        </track>");
    }
    audioSectionLines.push("      </audio>");
  }

  const totalFrames = Math.max(videoEndFrame, maxAudioEndFrame);

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<!DOCTYPE xmeml>",
    '<xmeml version="5">',
    '  <sequence id="avw-sequence">',
    `    <name>${escapeXml(name)}</name>`,
    `    <duration>${totalFrames}</duration>`,
    `    <rate><timebase>${timebase}</timebase><ntsc>${ntsc}</ntsc></rate>`,
    "    <media>",
    "      <video>",
    "        <format>",
    "          <samplecharacteristics>",
    `            <width>${width}</width>`,
    `            <height>${height}</height>`,
    "            <pixelaspectratio>square</pixelaspectratio>",
    `            <rate><timebase>${timebase}</timebase><ntsc>${ntsc}</ntsc></rate>`,
    "          </samplecharacteristics>",
    "        </format>",
    "        <track>",
    ...clipItems,
    "        </track>",
    "      </video>",
    ...audioSectionLines,
    "    </media>",
    "  </sequence>",
    "</xmeml>",
    "",
  ].join("\n");
}
