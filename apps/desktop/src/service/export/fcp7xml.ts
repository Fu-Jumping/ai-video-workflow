import type { AudioTrackKind } from "../project/sequence-store.js";
import { resolveAspectRatioDimensions } from "./subtitles.js";
import type { ExportPlanAudioClip, ExportPlanClip } from "./types.js";

const AUDIO_LANE_ORDER: readonly AudioTrackKind[] = ["dubbing", "bgm", "sfx"];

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

function resolveFcp7Rate(rawFps: number): { timebase: number; ntsc: "TRUE" | "FALSE"; effectiveFps: number } {
  const safe = Number.isFinite(rawFps) && rawFps > 0 ? rawFps : 25;
  if (Math.abs(safe - 23.976) < 0.01) return { timebase: 24, ntsc: "TRUE", effectiveFps: 24000 / 1001 };
  if (Math.abs(safe - 29.97) < 0.01) return { timebase: 30, ntsc: "TRUE", effectiveFps: 30000 / 1001 };
  if (Math.abs(safe - 59.94) < 0.01) return { timebase: 60, ntsc: "TRUE", effectiveFps: 60000 / 1001 };
  const rounded = Math.max(1, Math.round(safe));
  return { timebase: rounded, ntsc: "FALSE", effectiveFps: safe };
}

function safeSeconds(value: number | undefined | null, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

interface PlacedFcpAudioClip {
  clip: ExportPlanAudioClip;
  startFrame: number;
  endFrame: number;
  durFrames: number;
}

function buildFcpAudioSubTracks(
  audioClips: readonly ExportPlanAudioClip[],
  effectiveFps: number,
): Array<{ kind: AudioTrackKind; clips: PlacedFcpAudioClip[] }> {
  const result: Array<{ kind: AudioTrackKind; clips: PlacedFcpAudioClip[] }> = [];
  for (const kind of AUDIO_LANE_ORDER) {
    const laneClips: PlacedFcpAudioClip[] = audioClips
      .filter((clip) => !clip.muted && clip.kind === kind && safeSeconds(clip.effectiveSeconds) > 0)
      .map((clip) => {
        const startFrame = Math.max(0, Math.round(safeSeconds(clip.startSeconds) * effectiveFps));
        const durFrames = Math.max(1, Math.round(safeSeconds(clip.effectiveSeconds) * effectiveFps));
        return { clip, startFrame, durFrames, endFrame: startFrame + durFrames };
      })
      .sort((a, b) => a.startFrame - b.startFrame || a.endFrame - b.endFrame || a.clip.id.localeCompare(b.clip.id));

    const subTracks: Array<{ endFrame: number; clips: PlacedFcpAudioClip[] }> = [];
    for (const item of laneClips) {
      let target = subTracks.find((lane) => lane.endFrame <= item.startFrame);
      if (target === undefined) {
        target = { endFrame: 0, clips: [] };
        subTracks.push(target);
      }
      target.clips.push(item);
      target.endFrame = item.endFrame;
    }

    for (const subTrack of subTracks) {
      result.push({ kind, clips: subTrack.clips });
    }
  }
  return result;
}

/**
 * 生成 Final Cut Pro 7 XML (.fcpxml) 交换文件（兼容 Premiere / 达芬奇导入）：
 * - 零画面转场（<transitionitem> 恒为 0）；
 * - 按项目画幅输出 1920x1080 或 1080x1920 与实际 fps（兼容 23.976/29.97/59.94 NTSC 标记）；
 * - 片段 id 与 name 均携带唯一 usageId 防止复用片段冲突；
 * - 存在活跃音轨时在 <media> 内输出 <audio><track><clipitem>（同轨重叠自动拆分子轨）。
 */
export function renderFcp7Xml(params: {
  name: string;
  fps: number;
  aspectRatio: string;
  clips: ExportPlanClip[];
  audioClips?: ExportPlanAudioClip[];
}): string {
  const { name, fps, aspectRatio, clips, audioClips = [] } = params;
  const { timebase, ntsc, effectiveFps } = resolveFcp7Rate(fps);
  const { width, height } = resolveAspectRatioDimensions(aspectRatio);
  let cursorFrame = 0;

  const clipItems = clips.map((clip) => {
    const startFrame = cursorFrame;
    const effSec = safeSeconds(clip.effectiveSeconds, 0);
    const trimStart = safeSeconds(clip.trimStartSeconds, 0);
    const srcSec = safeSeconds(clip.sourceDurationSeconds, effSec);
    const durFrames = Math.max(1, Math.round(effSec * effectiveFps));
    const endFrame = startFrame + durFrames;
    cursorFrame = endFrame;
    const inFrame = Math.round(trimStart * effectiveFps);
    const outFrame = inFrame + durFrames;
    const sourceFrames = Math.max(outFrame, Math.round(srcSec * effectiveFps));
    const fileId = `file-${clip.usageId}`;
    const pathUrl = clip.packageMediaRelativePath ?? "";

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
      `              <media><video><samplecharacteristics><width>${width}</width><height>${height}</height></samplecharacteristics></video></media>`,
      `            </file>`,
      `          </clipitem>`,
    ].join("\n");
  });

  const audioSubTracks = buildFcpAudioSubTracks(audioClips, effectiveFps);
  let maxAudioEndFrame = 0;
  const audioSectionLines: string[] = [];
  if (audioSubTracks.length > 0) {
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
    for (const subTrack of audioSubTracks) {
      audioSectionLines.push("        <track>");
      for (const item of subTrack.clips) {
        const { clip, startFrame, endFrame, durFrames } = item;
        if (endFrame > maxAudioEndFrame) maxAudioEndFrame = endFrame;
        const trimStart = safeSeconds(clip.trimStartSeconds, 0);
        const effSec = safeSeconds(clip.effectiveSeconds, 0);
        const srcSec = safeSeconds(clip.sourceDurationSeconds, trimStart + effSec);
        const inFrame = Math.round(trimStart * effectiveFps);
        const outFrame = inFrame + durFrames;
        const sourceFrames = Math.max(outFrame, Math.round(srcSec * effectiveFps));
        const pathUrl = clip.packageMediaRelativePath ?? `./音频素材/${clip.fileName}`;
        const clipLabel = clip.label.trim().length > 0 ? clip.label.trim() : clip.fileName;
        const fileId = `audio-file-${clip.id}`;

        audioSectionLines.push(
          `          <clipitem id="${escapeXml(`audio-clip-${clip.id}`)}">`,
          `            <name>${escapeXml(`${clipLabel}_${clip.id}`)}</name>`,
          `            <duration>${sourceFrames}</duration>`,
          `            <rate><timebase>${timebase}</timebase><ntsc>${ntsc}</ntsc></rate>`,
          `            <start>${startFrame}</start>`,
          `            <end>${endFrame}</end>`,
          `            <in>${inFrame}</in>`,
          `            <out>${outFrame}</out>`,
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
          "            <sourcetrack>",
          "              <mediatype>audio</mediatype>",
          "              <trackindex>1</trackindex>",
          "            </sourcetrack>",
          `          </clipitem>`,
        );
      }
      audioSectionLines.push("        </track>");
    }
    audioSectionLines.push("      </audio>");
  }

  const totalFrames = Math.max(cursorFrame, maxAudioEndFrame);

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<!DOCTYPE xmeml>",
    '<xmeml version="5">',
    `  <sequence id="avw-sequence">`,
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
