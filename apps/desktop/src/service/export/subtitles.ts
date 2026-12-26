import { MIN_CLIP_DURATION_SECONDS, type SequenceSubtitleView } from "../project/sequence-store.js";
import type { ExportPlanClip, ExportSubtitleCue } from "./types.js";

/** 计算显示单元宽度：CJK/全角字符按 2，ASCII 字符按 1。 */
function charWidthUnits(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  return code > 0x2e80 ? 2 : 1;
}

function stringWidthUnits(text: string): number {
  let total = 0;
  for (const ch of text) total += charWidthUnits(ch);
  return total;
}

function splitOversizedToken(token: string, maxUnits: number): string[] {
  if (stringWidthUnits(token) <= maxUnits) return [token];
  const chunks: string[] = [];
  let chunk = "";
  let chunkWidth = 0;
  for (const ch of token) {
    const chWidth = charWidthUnits(ch);
    if (chunk.length > 0 && chunkWidth + chWidth > maxUnits) {
      chunks.push(chunk);
      chunk = ch;
      chunkWidth = chWidth;
    } else {
      chunk += ch;
      chunkWidth += chWidth;
    }
  }
  if (chunk.length > 0) chunks.push(chunk);
  return chunks;
}

/**
 * 防英文断词安全折行：
 * 正常单词绝不在连续 ASCII 单词内部劈断（如 cinematic、doesn't），按词边界换行；
 * 仅当单个连续超长词元（如长 URL/标识符）本身超过行宽上限时，才按显示单元切分，防止屏幕裁切。
 */
export function wrapSubtitleLine(line: string, maxUnits = 34): string[] {
  const trimmed = line.trim();
  if (trimmed.length === 0) return [];
  if (stringWidthUnits(trimmed) <= maxUnits) return [trimmed];

  // 切分为词元：英文连续字母数字撇号连字符词组、空格、或单个多字节字符。
  const tokens = trimmed.match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*|\s+|./gu) ?? [trimmed];
  const lines: string[] = [];
  let current = "";
  let currentWidth = 0;

  for (const token of tokens) {
    const isSpace = /^\s+$/u.test(token);
    const tokenWidth = stringWidthUnits(token);
    if (isSpace) {
      if (current.length > 0 && currentWidth + tokenWidth <= maxUnits) {
        current += " ";
        currentWidth += 1;
      }
      continue;
    }
    if (tokenWidth > maxUnits) {
      if (current.length > 0) {
        lines.push(current.trimEnd());
        current = "";
        currentWidth = 0;
      }
      const parts = splitOversizedToken(token, maxUnits);
      for (let i = 0; i < parts.length - 1; i += 1) {
        lines.push(parts[i]!);
      }
      const tail = parts[parts.length - 1] ?? "";
      current = tail;
      currentWidth = stringWidthUnits(tail);
      continue;
    }
    if (current.length > 0 && currentWidth + tokenWidth > maxUnits) {
      lines.push(current.trimEnd());
      current = token;
      currentWidth = tokenWidth;
      continue;
    }
    current += token;
    currentWidth += tokenWidth;
  }
  if (current.trim().length > 0) lines.push(current.trimEnd());
  return lines;
}

export function wrapMultilineSubtitle(text: string, maxUnits: number): string[] {
  const result: string[] = [];
  const sanitized = text
    .replace(/\r\n?/gu, "\n")
    .replace(/\t/gu, " ")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "");
  for (const rawLine of sanitized.split("\n")) {
    result.push(...wrapSubtitleLine(rawLine, maxUnits));
  }
  return result;
}

/**
 * 从有效导出片段列表与顺序表字幕联合派生时间线字幕列表：
 * - 跳过已删镜或无有效锚定的字幕（绝不出 0 秒飘字）；
 * - 严密夹紧到片段区间 [startSeconds, endSeconds]（绝不添加 0.2s 尾部叠字）；
 * - 过滤掉不足 0.2s 的过短残留字幕。
 */
export function buildExportSubtitleCues(
  clips: ExportPlanClip[],
  subtitles: SequenceSubtitleView[],
): ExportSubtitleCue[] {
  const clipByUsageId = new Map<string, ExportPlanClip>(clips.map((clip) => [clip.usageId, clip]));
  const cues: ExportSubtitleCue[] = [];
  for (const sub of subtitles) {
    if (sub.anchorUsageId === null || sub.obsoleteReason !== undefined) continue;
    if (sub.primaryText.trim().length === 0 && sub.secondaryText.trim().length === 0) continue;
    const clip = clipByUsageId.get(sub.anchorUsageId);
    if (clip === undefined || clip.effectiveSeconds <= 0) continue;

    const clampedOffsetStart = Math.max(0, sub.offsetStart);
    const clampedOffsetEnd = Math.min(clip.effectiveSeconds, sub.offsetEnd);
    if (clampedOffsetEnd - clampedOffsetStart + 1e-6 < MIN_CLIP_DURATION_SECONDS) continue;

    const startSeconds = Number((clip.startSeconds + clampedOffsetStart).toFixed(6));
    const endSeconds = Number(Math.min(clip.endSeconds, clip.startSeconds + clampedOffsetEnd).toFixed(6));
    if (endSeconds - startSeconds + 1e-6 < MIN_CLIP_DURATION_SECONDS) continue;

    cues.push({
      id: sub.id,
      anchorUsageId: sub.anchorUsageId,
      speaker: sub.speaker,
      primaryText: sub.primaryText,
      secondaryText: sub.secondaryText,
      startSeconds,
      endSeconds,
    });
  }
  const sorted = cues.sort((a, b) => a.startSeconds - b.startSeconds || a.endSeconds - b.endSeconds);
  const SEAM_SNAP_TOLERANCE_SECONDS = 0.02;
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = sorted[i - 1]!;
    const curr = sorted[i]!;
    const overlap = prev.endSeconds - curr.startSeconds;
    if (overlap > 1e-9 && overlap <= SEAM_SNAP_TOLERANCE_SECONDS + 1e-9) {
      if (curr.startSeconds - prev.startSeconds + 1e-6 >= MIN_CLIP_DURATION_SECONDS) {
        prev.endSeconds = curr.startSeconds;
      } else if (curr.endSeconds - prev.endSeconds + 1e-6 >= MIN_CLIP_DURATION_SECONDS) {
        curr.startSeconds = prev.endSeconds;
      }
    }
  }
  return sorted;
}

function formatSrtTimestamp(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const totalMillis = Math.round(safe * 1000);
  const ms = totalMillis % 1000;
  const totalSecs = Math.floor(totalMillis / 1000);
  const secs = totalSecs % 60;
  const totalMins = Math.floor(totalSecs / 60);
  const mins = totalMins % 60;
  const hours = Math.floor(totalMins / 60);
  return `${String(hours).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")},${String(ms).padStart(3, "0")}`;
}

function formatAssTimestamp(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const totalCentis = Math.round(safe * 100);
  const cs = totalCentis % 100;
  const totalSecs = Math.floor(totalCentis / 100);
  const secs = totalSecs % 60;
  const totalMins = Math.floor(totalSecs / 60);
  const mins = totalMins % 60;
  const hours = Math.floor(totalMins / 60);
  return `${hours}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}.${String(cs).padStart(2, "0")}`;
}

/** 随包开源中文字体家族名（对应 resources/ffmpeg/win32-x64/fonts/NotoSansCJKsc-Regular.otf，SIL OFL 1.1）。 */
export const BUNDLED_SUBTITLE_FONT_FAMILY = "Noto Sans CJK SC";

function escapeAssText(text: string): string {
  return text.replace(/\\(?=[Nnh])/gu, "\\\u2060").replace(/\{/gu, "\uFF5B").replace(/\}/gu, "\uFF5D");
}

/**
 * 清洗 ASS `Dialogue:` 的 `Name`（speaker）列：
 * - 剥离或折叠 `\r`、`\n` 与控制字符，避免破坏单行 `Dialogue:` 结构；
 * - 将 ASCII 逗号 `,` 替换为全角逗号 `，`，保证 `Dialogue:` 精确维持 10 列（9 个前导逗号），绝不发生列位移截断正文；
 * - 转义反斜杠与样式花括号。
 */
export function sanitizeAssSpeaker(speaker: string): string {
  const cleaned = speaker
    .replace(/\r\n|\r|\n/gu, " ")
    .replace(/[\u0000-\u001f\u007f]/gu, "")
    .replace(/,/gu, "，")
    .replace(/\s+/gu, " ")
    .trim();
  return escapeAssText(cleaned);
}

/** 统一的多画幅基准分辨率表（偶数像素，兼容 H.264 / ASS / FCP7XML / 剪映草稿 / 前端播放器）。 */
export interface AspectRatioDimensions {
  aspectRatio: string;
  width: number;
  height: number;
  isPortrait: boolean;
}

const KNOWN_ASPECT_DIMENSIONS: Readonly<Record<string, { width: number; height: number }>> = {
  "16:9": { width: 1920, height: 1080 },
  "9:16": { width: 1080, height: 1920 },
  "21:9": { width: 2520, height: 1080 },
  "4:3": { width: 1440, height: 1080 },
  "3:4": { width: 1080, height: 1440 },
  "1:1": { width: 1080, height: 1080 },
};

export function normalizeAspectRatio(raw: string | null | undefined, fallback = "16:9"): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  const matched = trimmed.match(/^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/u);
  if (!matched) return fallback;
  const w = Number(matched[1]);
  const h = Number(matched[2]);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return fallback;
  return `${matched[1]}:${matched[2]}`;
}

export function resolveAspectRatioDimensions(rawAspectRatio: string | null | undefined): AspectRatioDimensions {
  const aspectRatio = normalizeAspectRatio(rawAspectRatio, "16:9");
  const known = KNOWN_ASPECT_DIMENSIONS[aspectRatio];
  if (known !== undefined) {
    return {
      aspectRatio,
      width: known.width,
      height: known.height,
      isPortrait: known.height > known.width,
    };
  }
  const parts = aspectRatio.split(":");
  const wRatio = Number(parts[0]);
  const hRatio = Number(parts[1]);
  const even = (val: number) => Math.max(2, Math.round(val / 2) * 2);
  if (hRatio > wRatio) {
    const width = 1080;
    const height = Math.min(3840, even((1080 * hRatio) / wRatio));
    return { aspectRatio, width, height, isPortrait: true };
  }
  const height = 1080;
  const width = Math.min(3840, even((1080 * wRatio) / hRatio));
  return { aspectRatio, width, height, isPortrait: false };
}

/** 渲染 UTF-8 双语 .srt 字幕文件（结尾带换行符，LF 行尾，跳过空字幕时序号严格连续递增）。 */
export function renderSrt(cues: ExportSubtitleCue[], aspectRatio = "16:9"): string {
  const dims = resolveAspectRatioDimensions(aspectRatio);
  const ratio = dims.width / dims.height;
  const primaryMaxWidth = dims.isPortrait ? 24 : ratio < 1.15 ? 28 : ratio > 2.0 ? 44 : 38;
  const secondaryMaxWidth = dims.isPortrait ? 28 : ratio < 1.15 ? 34 : ratio > 2.0 ? 52 : 44;
  const blocks: string[] = [];
  let cueIndex = 0;
  for (const cue of cues) {
    const primaryLines = wrapMultilineSubtitle(cue.primaryText, primaryMaxWidth);
    const secondaryLines = cue.secondaryText.trim().length > 0
      ? wrapMultilineSubtitle(cue.secondaryText, secondaryMaxWidth)
      : [];
    const textLines = [...primaryLines, ...secondaryLines];
    if (textLines.length === 0) continue;
    cueIndex += 1;
    blocks.push(
      [
        String(cueIndex),
        `${formatSrtTimestamp(cue.startSeconds)} --> ${formatSrtTimestamp(cue.endSeconds)}`,
        ...textLines,
      ].join("\n"),
    );
  }
  return blocks.length === 0 ? "" : `${blocks.join("\n\n")}\n`;
}

/**
 * 渲染支持全画幅（16:9 / 9:16 / 21:9 / 4:3 / 3:4 / 1:1 等）的双轨防叠基线 .ass 字幕：
 * - 9:16 强制 PlayResX=1080 / PlayResY=1920，SecondaryLang MarginV=220、PrimaryLang MarginV=290，不叠基线；
 * - 其他画幅按真实分辨率设置 PlayResX/PlayResY 与安全边距。
 */
export function renderAss(cues: ExportSubtitleCue[], aspectRatio = "16:9"): string {
  const dims = resolveAspectRatioDimensions(aspectRatio);
  const playResX = dims.width;
  const playResY = dims.height;
  const isVertical = dims.isPortrait;
  const ratio = playResX / playResY;
  const secondaryMarginV = dims.aspectRatio === "9:16" ? 220 : isVertical ? 140 : ratio < 1.15 ? 72 : 36;
  const primaryMarginV = dims.aspectRatio === "9:16" ? 290 : isVertical ? 200 : ratio < 1.15 ? 124 : 84;
  const primaryFontSize = isVertical ? 54 : ratio < 1.15 ? 52 : 58;
  const secondaryFontSize = isVertical ? 36 : ratio < 1.15 ? 36 : 40;
  const primaryMaxWidth = isVertical ? 22 : ratio < 1.15 ? 26 : ratio > 2.0 ? 44 : 38;
  const secondaryMaxWidth = isVertical ? 28 : ratio < 1.15 ? 32 : ratio > 2.0 ? 52 : 44;

  const lines: string[] = [
    "[Script Info]",
    "ScriptType: v4.00+",
    "WrapStyle: 0",
    "ScaledBorderAndShadow: yes",
    `PlayResX: ${playResX}`,
    `PlayResY: ${playResY}`,
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: PrimaryLang,${BUNDLED_SUBTITLE_FONT_FAMILY},${primaryFontSize},&H00FFFFFF,&H000000FF,&H00121212,&H80000000,-1,0,0,0,100,100,0,0,1,2.5,0.5,2,48,48,${primaryMarginV},1`,
    `Style: SecondaryLang,${BUNDLED_SUBTITLE_FONT_FAMILY},${secondaryFontSize},&H00E6E6E6,&H000000FF,&H00121212,&H80000000,0,0,0,0,100,100,0,0,1,2,0.5,2,48,48,${secondaryMarginV},1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ];

  for (const cue of cues) {
    const start = formatAssTimestamp(cue.startSeconds);
    const end = formatAssTimestamp(cue.endSeconds);
    const speaker = sanitizeAssSpeaker(cue.speaker);
    const primaryWrapped = wrapMultilineSubtitle(cue.primaryText, primaryMaxWidth)
      .map(escapeAssText)
      .join("\\N");
    const secondaryWrappedLines = cue.secondaryText.trim().length > 0
      ? wrapMultilineSubtitle(cue.secondaryText, secondaryMaxWidth).map(escapeAssText)
      : [];
    const secondaryWrapped = secondaryWrappedLines.join("\\N");

    // 统一在 Layer 0 输出原子双语块（Primary\N{\rSecondaryLang}Secondary），
    // 让 libass 对重叠双语字幕整块避让，彻底消除跨 Layer 主副语叠字碰撞。
    if (primaryWrapped.length > 0 && secondaryWrapped.length > 0) {
      lines.push(
        `Dialogue: 0,${start},${end},PrimaryLang,${speaker},0,0,${secondaryMarginV},,${primaryWrapped}\\N{\\rSecondaryLang}${secondaryWrapped}`,
      );
    } else if (primaryWrapped.length > 0) {
      lines.push(`Dialogue: 0,${start},${end},PrimaryLang,${speaker},0,0,${secondaryMarginV},,${primaryWrapped}`);
    } else if (secondaryWrapped.length > 0) {
      lines.push(`Dialogue: 0,${start},${end},SecondaryLang,${speaker},0,0,0,,${secondaryWrapped}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

/**
 * FFmpeg libass 滤镜参数路径双层转义（面向无外层单引号的滤镜参数，如 `ass=<escaped>:fontsdir=<escaped>`）：
 * 1. 将 Windows 反斜杠 `\` 统一转换为正斜杠 `/`；
 * 2. 按 FFmpeg 两层 `av_get_token` 解析顺序逐层转义：
 *    - 内层（`av_opt_set_from_string`，分隔符 `:`、`=`）：转义 `\`、`:`、`'`、`=`；
 *    - 外层（`avfilter` 滤镜图 `graphparser`，分隔符 `,`、`;`、`[`、`]`）：转义 `\`、`'`、`,`、`;`、`[`、`]`。
 * 重要约定：调用方不得对返回值再加外层单引号 `'...'`，因为 FFmpeg `av_get_token` 在单引号内部不识别 `\'` 转义，
 * 外层单引号包着 `\'` 会导致路径含 `'` 时提前闭合引号并崩溃。
 */
export function escapeFfmpegFilterPath(filePath: string): string {
  const normalized = filePath.replace(/\\/gu, "/");
  // Level 2: av_opt_set_from_string (\, :, ', =)
  const level2 = normalized
    .replace(/\\/gu, "\\\\")
    .replace(/:/gu, "\\:")
    .replace(/'/gu, "\\'")
    .replace(/=/gu, "\\=");
  // Level 1: avfilter graphparser (\, ', ,, ;, [, ])
  return level2
    .replace(/\\/gu, "\\\\")
    .replace(/'/gu, "\\'")
    .replace(/,/gu, "\\,")
    .replace(/;/gu, "\\;")
    .replace(/\[/gu, "\\[")
    .replace(/\]/gu, "\\]");
}
