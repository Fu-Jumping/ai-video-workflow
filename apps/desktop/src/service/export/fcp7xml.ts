import { resolveAspectRatioDimensions } from "./subtitles.js";
import type { ExportPlanClip } from "./types.js";

function escapeXml(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&apos;");
}

/**
 * 生成 Final Cut Pro 7 XML (.fcpxml) 交换文件（兼容 Premiere / 达芬奇导入）：
 * - 零画面转场（<transitionitem> 恒为 0）；
 * - 按项目画幅输出 1920x1080 或 1080x1920 与实际 fps；
 * - 片段 id 与 name 均携带唯一 usageId 防止复用片段冲突。
 */
export function renderFcp7Xml(params: {
  name: string;
  fps: number;
  aspectRatio: string;
  clips: ExportPlanClip[];
}): string {
  const { name, fps, aspectRatio, clips } = params;
  const { width, height } = resolveAspectRatioDimensions(aspectRatio);
  const totalFrames = clips.reduce((acc, c) => acc + Math.max(1, Math.round(c.effectiveSeconds * fps)), 0);

  const clipItems = clips.map((clip) => {
    const startFrame = Math.round(clip.startSeconds * fps);
    const durFrames = Math.max(1, Math.round(clip.effectiveSeconds * fps));
    const endFrame = startFrame + durFrames;
    const inFrame = Math.round(clip.trimStartSeconds * fps);
    const outFrame = inFrame + durFrames;
    const sourceFrames = Math.max(outFrame, Math.round((clip.sourceDurationSeconds ?? clip.effectiveSeconds) * fps));
    const fileId = `file-${clip.usageId}`;
    const pathUrl = clip.packageMediaRelativePath ?? "";

    return [
      `          <clipitem id="${escapeXml(`clip-${clip.usageId}`)}">`,
      `            <name>${escapeXml(clip.timelineClipName)}</name>`,
      `            <duration>${sourceFrames}</duration>`,
      `            <rate><timebase>${fps}</timebase><ntsc>FALSE</ntsc></rate>`,
      `            <start>${startFrame}</start>`,
      `            <end>${endFrame}</end>`,
      `            <in>${inFrame}</in>`,
      `            <out>${outFrame}</out>`,
      `            <file id="${escapeXml(fileId)}">`,
      `              <name>${escapeXml(clip.fileName ?? clip.timelineClipName)}</name>`,
      `              <pathurl>${escapeXml(pathUrl)}</pathurl>`,
      `              <duration>${sourceFrames}</duration>`,
      `              <rate><timebase>${fps}</timebase><ntsc>FALSE</ntsc></rate>`,
      `              <media><video><samplecharacteristics><width>${width}</width><height>${height}</height></samplecharacteristics></video></media>`,
      `            </file>`,
      `          </clipitem>`,
    ].join("\n");
  });

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<!DOCTYPE xmeml>",
    '<xmeml version="5">',
    `  <sequence id="avw-sequence">`,
    `    <name>${escapeXml(name)}</name>`,
    `    <duration>${totalFrames}</duration>`,
    `    <rate><timebase>${fps}</timebase><ntsc>FALSE</ntsc></rate>`,
    "    <media>",
    "      <video>",
    "        <format>",
    "          <samplecharacteristics>",
    `            <width>${width}</width>`,
    `            <height>${height}</height>`,
    "            <pixelaspectratio>square</pixelaspectratio>",
    `            <rate><timebase>${fps}</timebase><ntsc>FALSE</ntsc></rate>`,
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
