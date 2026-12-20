import { resolveAspectRatioDimensions } from "./subtitles.js";
import type { ExportPlanClip } from "./types.js";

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

/**
 * 生成 Final Cut Pro 7 XML (.fcpxml) 交换文件（兼容 Premiere / 达芬奇导入）：
 * - 零画面转场（<transitionitem> 恒为 0）；
 * - 按项目画幅输出 1920x1080 或 1080x1920 与实际 fps（兼容 23.976/29.97/59.94 NTSC 标记）；
 * - 片段 id 与 name 均携带唯一 usageId 防止复用片段冲突。
 */
export function renderFcp7Xml(params: {
  name: string;
  fps: number;
  aspectRatio: string;
  clips: ExportPlanClip[];
}): string {
  const { name, fps, aspectRatio, clips } = params;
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

  const totalFrames = cursorFrame;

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
    "    </media>",
    "  </sequence>",
    "</xmeml>",
    "",
  ].join("\n");
}
