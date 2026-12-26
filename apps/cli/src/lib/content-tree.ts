import { createHash } from "node:crypto";
import fs from "fs-extra";
import path from "node:path";

import {
  CONTENT_BLOCK_NAMES,
  CONTENT_ROOT_DIRECTORY,
  CONTENT_SHOT_OVERVIEW_FILE,
  CONTENT_STORYBOARD_OVERVIEW_FILE,
  MAX_KEYFRAMES_PER_SHOT,
  MAX_STORYBOARD_SEGMENTS,
  MIGRATED_SNAPSHOT_DIRECTORY,
  SCENE_DIRECTORY_PREFIX,
  SCENE_OVERVIEW_FILE,
  SHOT_DIRECTORY_PREFIX,
  SHOT_GROUP_DIRECTORY_PREFIX,
  SHOT_GROUP_OVERVIEW_FILE,
  STORYBOARD_FILE_PREFIX,
  effectiveMaxShotSeconds,
  effectiveSingleFileShot
} from "./constants.js";
import { contentFormatVersion, isSupportedContentFormatVersion, readProjectConfig } from "./project-config.js";
import { stripEntityRefSyntax } from "./reference-assets.js";
import type { ContentMode, VerificationIssue } from "./types.js";

/* ------------------------------------------------------------------ *
 * 内容树：稳定身份、区块标记、单分镜与镜头文件解析、整镜正文拼装
 * ------------------------------------------------------------------ */

/** 内容树读取模式判定结果。所有读取方只走这一个入口，不自行判断格式。 */
export interface ContentModeResolution {
  mode: ContentMode;
  /** 项目配置与内容树格式版本是否受支持（未受支持或受损时禁止写盘）。 */
  supported: boolean;
  version: number | null;
  contentRoot: string;
  contentRootExists: boolean;
  issues: VerificationIssue[];
}

function padNumber(value: number, width: number): string {
  return String(value).padStart(width, "0");
}

function toPosix(value: string): string {
  return value.split(path.sep).join("/");
}

/* ------------------------------ 稳定身份 ------------------------------ */

// 目录名允许带人读短标题（场-001_云上早市 / 镜头组-001_清晨邀约 / 镜头-001_早市开摊）。
// 身份只取编号前缀，改短标题不改变身份；旧项目裸编号目录同样通过，无需搬迁文件。
const SCENE_DIRECTORY_PATTERN = /^场[-_ ]?(\d{1,4})(?:[_-][^\r\n]+)?$/u;
const SHOT_GROUP_DIRECTORY_PATTERN = /^镜头组[-_ ]?(\d{1,4})(?:[_-][^\r\n]+)?$/u;
const SHOT_DIRECTORY_PATTERN = /^镜头[-_ ]?(\d{1,4}[a-z]?)(?:[_-][^\r\n]+)?$/iu;
const SINGLE_FILE_SHOT_PATTERN = /^镜头[-_ ]?(\d{1,4})([a-z])?(?:[_-][^\r\n]+)?\.md$/iu;
const STORYBOARD_FILE_PATTERN = /^分镜[-_ ]?(\d{1,3})\.md$/iu;
const KEYFRAME_HEADING_PATTERN = /^#{2,5}\s*关键帧\s*0*(\d{1,3})\s*$/u;

/** 场-001 → scene-001；不匹配返回 null。 */
export function sceneIdFromDirectory(name: string): string | null {
  const matched = name.trim().match(SCENE_DIRECTORY_PATTERN);
  if (!matched) return null;
  return `scene-${padNumber(Number(matched[1]), 3)}`;
}

/** 镜头组-001 → group-001；不匹配返回 null。 */
export function shotGroupIdFromDirectory(name: string): string | null {
  const matched = name.trim().match(SHOT_GROUP_DIRECTORY_PATTERN);
  if (!matched) return null;
  return `group-${padNumber(Number(matched[1]), 3)}`;
}

/** 镜头-001 → shot-001；镜头-007a → shot-007a；不匹配返回 null。 */
export function shotIdFromDirectory(name: string): string | null {
  const matched = name.trim().match(/^镜头[-_ ]?(\d{1,4})([a-z])?(?:[_-][^\r\n]+)?$/iu);
  if (!matched) return null;
  const suffix = (matched[2] ?? "").toLowerCase();
  return `shot-${padNumber(Number(matched[1]), 3)}${suffix}`;
}

/** 分镜-01.md → storyboard-01；不匹配返回 null。 */
export function storyboardIdFromFileName(fileName: string): string | null {
  const matched = fileName.trim().match(STORYBOARD_FILE_PATTERN);
  if (!matched) return null;
  return `storyboard-${padNumber(Number(matched[1]), 2)}`;
}

/** 短标题写进目录名前的净化：去掉文件系统不安全字符并限长。 */
export function safeShortTitle(value: string): string {
  return value
    .replace(/[\\/:*?"<>|\r\n]/gu, "_")
    .trim()
    .slice(0, 40)
    .trim()
    .replace(/[. ]+$/u, "");
}

/** 从 H1 标题的冒号后取人读短标题；没有冒号返回 null（不拿「总览」当短标题）。 */
export function shortTitleFromTitle(titleLine: string | null): string | null {
  if (!titleLine) return null;
  const text = titleLine.replace(/^#\s*/u, "").trim();
  const index = text.search(/[：:]/u);
  if (index < 0) return null;
  const name = safeShortTitle(text.slice(index + 1));
  return name.length > 0 ? name : null;
}

export function sceneDirectoryName(sceneId: string, shortTitle?: string | null): string {
  const base = SCENE_DIRECTORY_PREFIX + sceneId.replace(/^scene-/u, "");
  const title = shortTitle ? safeShortTitle(shortTitle) : "";
  return title ? base + "_" + title : base;
}

export function shotGroupDirectoryName(groupId: string, shortTitle?: string | null): string {
  const base = SHOT_GROUP_DIRECTORY_PREFIX + groupId.replace(/^group-/u, "");
  const title = shortTitle ? safeShortTitle(shortTitle) : "";
  return title ? base + "_" + title : base;
}

export function shotDirectoryName(shotId: string, shortTitle?: string | null): string {
  const base = SHOT_DIRECTORY_PREFIX + shotId.replace(/^shot-/u, "");
  const title = shortTitle ? safeShortTitle(shortTitle) : "";
  return title ? base + "_" + title : base;
}

/**
 * 解析镜头目录内的镜头汇总文件名，同时兼容两种官方口径：
 * 1) `00_<目录名>.md`（例如 `00_镜头-001_黄昏石阶回头.md`）
 * 2) `00_镜头-NNN[a]?.md`（例如 `00_镜头-001.md`、`00_镜头-002a.md`）
 */
export function resolveShotSummaryFileName(
  shotDirectory: string,
  shotId: string,
  existingMarkdownFiles: readonly string[]
): { fileName: string; exists: boolean; bareFileName: string; titledFileName: string } {
  const titledFileName = "00_" + shotDirectory + ".md";
  const bareFileName = "00_" + shotDirectoryName(shotId) + ".md";
  const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
  const findMatch = (target: string): string | undefined =>
    caseInsensitive
      ? existingMarkdownFiles.find((file) => file.toLowerCase() === target.toLowerCase())
      : existingMarkdownFiles.find((file) => file === target);
  const titledMatch = findMatch(titledFileName);
  if (titledMatch !== undefined) {
    return { fileName: titledMatch, exists: true, bareFileName, titledFileName };
  }
  const bareMatch = findMatch(bareFileName);
  if (bareMatch !== undefined) {
    return { fileName: bareMatch, exists: true, bareFileName, titledFileName };
  }
  return { fileName: titledFileName, exists: false, bareFileName, titledFileName };
}

export function storyboardFileName(storyboardId: string): string {
  return STORYBOARD_FILE_PREFIX + storyboardId.replace(/^storyboard-/u, "") + ".md";
}

/** 编号部分转数字：shot-001 → 1；shot-007a → 7；无法解析返回 null。 */
export function idNumber(id: string): number | null {
  const matched = id.match(/(\d+)[a-z]?$/iu);
  return matched ? Number(matched[1]) : null;
}

/** 镜头排序键：shot-007 → 700，shot-007a → 701，shot-008 → 800。 */
export function shotSortKey(shotId: string): number {
  const matched = shotId.match(/(\d+)([a-z])?$/iu);
  if (!matched) return 0;
  const num = Number(matched[1]);
  const suffix = matched[2] ? matched[2].toLowerCase().charCodeAt(0) - 96 : 0;
  return num * 100 + suffix;
}

/** 取 H1 标题冒号后的展示名；没有冒号时取标题全文。展示名可改，不影响身份。 */
export function displayNameFromTitle(titleLine: string | null): string | null {
  if (!titleLine) return null;
  const text = titleLine.replace(/^#\s*/u, "").trim();
  if (text.length === 0) return null;
  const separatorIndex = text.search(/[：:]/u);
  const name = separatorIndex >= 0 ? text.slice(separatorIndex + 1) : text;
  const trimmed = name.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function stripBom(value: string): string {
  return value.charCodeAt(0) === 0xfeff ? value.slice(1) : value;
}

function normalizeLf(value: string): string {
  return stripBom(value).replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
}

export function firstHeading(content: string): string | null {
  // 兼容 UTF-8 BOM 与整文件 CRLF（J9）；跳过 Markdown 代码围栏内行，标题内容本身不含行终止符。
  let fence: FenceState | null = null;
  for (const line of normalizeLf(content).split("\n")) {
    const updated = updateFenceState(line, fence);
    const wasInFence = fence !== null;
    fence = updated.next;
    if (updated.isFenceLine || wasInFence) {
      continue;
    }
    if (/^#\s+[^\r\n]+$/u.test(line)) {
      return line;
    }
  }
  return null;
}

/* ------------------------------ 区块标记 ------------------------------ */

export type ContentBlockKind = "auto" | "manual";

export interface ContentBlock {
  kind: ContentBlockKind;
  name: string;
  /** 开始标记行在原文中的起始下标。 */
  start: number;
  /** 结束标记行的结束下标。 */
  end: number;
  /** 区块内部正文（不含标记行）。 */
  body: string;
}

const BLOCK_START_PATTERN = /^<!--\s*avw:(auto|manual):start\s+name=([^>\r\n]+?)\s*-->\s*$/u;
const BLOCK_END_PATTERN = /^<!--\s*avw:(auto|manual):end\s+name=([^>\r\n]+?)\s*-->\s*$/u;
const SINGLE_LINE_EMPTY_BLOCK_PATTERN = /^<!--\s*avw:(auto|manual):start\s+name=([^>\r\n]+?)\s*-->\s*<!--\s*avw:(auto|manual):end\s+name=([^>\r\n]+?)\s*-->\s*$/u;
const BLOCK_HASH_PATTERN = /^\uFEFF?<!--\s*avw:auto:hash=([0-9a-f]{64})\s*-->\r?\n?/u;

export function sha256Text(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** 自动区块内部第一行的哈希；没有返回 null。 */
export function readBlockHash(body: string): string | null {
  const matched = body.match(BLOCK_HASH_PATTERN);
  return matched ? matched[1] : null;
}

/** 去掉自动区块内部的哈希行，得到真正的内容。 */
export function stripBlockHash(body: string): string {
  return body.replace(BLOCK_HASH_PATTERN, "");
}

/** 自动区块的「内层正文」：第一行是内容哈希，后面是真正的内容（幂等不重复包壳）。 */
export function hashedBlockBody(body: string): string {
  const stripped = normalizeLf(stripBlockHash(body)).replace(/\n+$/u, "");
  return "<!-- avw:auto:hash=" + sha256Text(stripped) + " -->\n" + stripped;
}

export interface ContentBlockParseResult {
  blocks: ContentBlock[];
  issues: VerificationIssue[];
}

/**
 * 解析自动／人工区块标记。
 *
 * 标记必须成对、同名、按出现顺序闭合；自动区块内部不得再嵌标记。
 * 标记缺失或不成对时报 content-block-marker-invalid，刷新时拒绝写入。
 */
export function parseContentBlocks(content: string, relPath: string): ContentBlockParseResult {
  const blocks: ContentBlock[] = [];
  const issues: VerificationIssue[] = [];
  const openStack: Array<{ kind: ContentBlockKind; name: string; startIndex: number; bodyStart: number }> = [];

  let cursor = 0;
  let fence: FenceState | null = null;
  const rawLines = content.split("\n");
  for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx += 1) {
    const rawLine = rawLines[lineIdx]!;
    const rawLineStart = cursor;
    const rawLineEnd = cursor + rawLine.length;
    cursor = rawLineEnd + 1;
    const hasCr = rawLine.endsWith("\r");
    const withoutCr = hasCr ? rawLine.slice(0, -1) : rawLine;
    const hasBom = lineIdx === 0 && withoutCr.charCodeAt(0) === 0xfeff;
    const lineStart = hasBom ? rawLineStart + 1 : rawLineStart;
    const lineEnd = hasCr ? rawLineEnd - 1 : rawLineEnd;
    const line = hasBom ? withoutCr.slice(1) : withoutCr;

    const fenceUpdated = updateFenceState(line, fence);
    const wasInFence = fence !== null;
    fence = fenceUpdated.next;
    if (fenceUpdated.isFenceLine || wasInFence) {
      continue;
    }

    const singleLineMatched = line.match(SINGLE_LINE_EMPTY_BLOCK_PATTERN);
    if (singleLineMatched) {
      const startKind = singleLineMatched[1] as ContentBlockKind;
      const startName = singleLineMatched[2].trim();
      const endKind = singleLineMatched[3] as ContentBlockKind;
      const endName = singleLineMatched[4].trim();
      if (startKind !== endKind || startName !== endName) {
        issues.push({
          code: "content-block-marker-invalid",
          message: `区块结束标记「${endName}」没有匹配的开始标记，或与最近一个开始标记不同名。`,
          path: relPath
        });
        continue;
      }
      if (startKind === "auto" && openStack.some((entry) => entry.kind === "auto")) {
        issues.push({
          code: "content-block-marker-invalid",
          message: `自动区块「${startName}」嵌在另一个自动区块内；自动区块不得嵌套。`,
          path: relPath
        });
      }
      blocks.push({ kind: startKind, name: startName, start: lineStart, end: lineEnd, body: "" });
      continue;
    }

    const startMatched = line.match(BLOCK_START_PATTERN);
    if (startMatched) {
      const kind = startMatched[1] as ContentBlockKind;
      const name = startMatched[2];
      if (kind === "auto" && openStack.some((entry) => entry.kind === "auto")) {
        issues.push({
          code: "content-block-marker-invalid",
          message: `自动区块「${name}」嵌在另一个自动区块内；自动区块不得嵌套。`,
          path: relPath
        });
      }
      openStack.push({ kind, name, startIndex: lineStart, bodyStart: rawLineEnd + 1 });
      continue;
    }

    const endMatched = line.match(BLOCK_END_PATTERN);
    if (endMatched) {
      const kind = endMatched[1] as ContentBlockKind;
      const name = endMatched[2];
      const top = openStack.pop();
      if (!top || top.kind !== kind || top.name !== name) {
        issues.push({
          code: "content-block-marker-invalid",
          message: `区块结束标记「${name}」没有匹配的开始标记，或与最近一个开始标记不同名。`,
          path: relPath
        });
        continue;
      }
      blocks.push({
        kind,
        name,
        start: top.startIndex,
        end: lineEnd,
        body: normalizeLf(content.slice(top.bodyStart, rawLineStart)).replace(/\n$/u, "")
      });
    }
  }

  for (const leftover of openStack) {
    issues.push({
      code: "content-block-marker-invalid",
      message: `区块「${leftover.name}」只有开始标记，没有结束标记。`,
      path: relPath
    });
  }

  const seen = new Map<string, number>();
  for (const block of blocks) {
    seen.set(block.name, (seen.get(block.name) ?? 0) + 1);
  }
  for (const [name, count] of seen) {
    if (count > 1) {
      issues.push({
        code: "content-block-marker-invalid",
        message: `区块「${name}」在同一个文件里出现了 ${count} 次；同一文件内区块名必须唯一。`,
        path: relPath
      });
    }
  }

  blocks.sort((left, right) => left.start - right.start);
  return { blocks, issues };
}

export function findContentBlock(content: string, name: string, kind?: ContentBlockKind): ContentBlock | null {
  const { blocks } = parseContentBlocks(content, "");
  return blocks.find((block) => block.name === name && (kind === undefined || block.kind === kind)) ?? null;
}

/** 取区块正文；不存在返回 null。 */
export function getContentBlockBody(content: string, name: string, kind?: ContentBlockKind): string | null {
  return findContentBlock(content, name, kind)?.body ?? null;
}

function detectDominantEol(content: string): "\r\n" | "\n" {
  const crlfCount = content.match(/\r\n/gu)?.length ?? 0;
  const bareLfCount = content.replace(/\r\n/gu, "").match(/\n/gu)?.length ?? 0;
  return crlfCount > 0 && crlfCount >= bareLfCount ? "\r\n" : "\n";
}

/**
 * 用新正文替换已有区块（保留两行标记）；区块不存在时返回 null（调用方据此判断「需要新建」）。
 *
 * 只换区块内部正文，标记行原样按标准写法重写，保证重复刷新结果稳定。
 */
export function replaceContentBlockBody(
  content: string,
  name: string,
  body: string,
  kind?: ContentBlockKind
): string | null {
  const block = findContentBlock(content, name, kind);
  if (!block) return null;
  const eol = detectDominantEol(content);
  const head = content.slice(0, block.start);
  const tail = content.slice(block.end);
  const startLine =
    "<!-- avw:" + block.kind + ":start name=" + block.name + " -->";
  const endLine = "<!-- avw:" + block.kind + ":end name=" + block.name + " -->";
  const normalizedBody = normalizeLf(body).replace(/\n+$/u, "");
  const inner = block.kind === "auto" ? hashedBlockBody(normalizedBody) : normalizedBody;
  const innerWithEol = eol === "\n" ? inner : inner.replace(/\n/gu, eol);
  return head + startLine + eol + innerWithEol + eol + endLine + tail;
}

export function renderAutoBlock(name: string, body: string): string {
  return [
    "<!-- avw:auto:start name=" + name + " -->",
    hashedBlockBody(body),
    "<!-- avw:auto:end name=" + name + " -->"
  ].join("\n");
}

export function renderManualBlock(name: string, body: string): string {
  return [
    "<!-- avw:manual:start name=" + name + " -->",
    body.replace(/\n+$/u, ""),
    "<!-- avw:manual:end name=" + name + " -->"
  ].join("\n");
}

/* ------------------------------ 单分镜解析 ------------------------------ */

export interface StoryboardKeyframe {
  /** keyframe-01 */
  id: string;
  number: number;
  /** 「对应分镜」声明的分镜序号；缺失为 null。 */
  mappedSegment: number | null;
  /** 「关键时刻」说明。 */
  moment: string | null;
  /** 关键帧图片提示词正文（代码块内容），没有代码块时为 null。 */
  prompt: string | null;
  /**
   * 可复制提示词（关键帧小节里的第二个代码块）。
   *
   * 中文完整版本与可复制提示词分开存：gpt-image-2 项目两者同为中文，第二段可省略；
   * midjourney 项目可复制提示词必须是英文，写在第二段。
   */
  copyablePrompt: string | null;
  /** 整个关键帧小节原文。 */
  raw: string;
}

/** 单分镜第一节的命名项（可读 Markdown 字段；缺失为 null）。 */
export interface StoryboardSegmentFields {
  /** 景别（兼容旧写法「景别与视角」「景别与拍法」）。 */
  shotSize: string | null;
  /** 机位与角度。 */
  camera: string | null;
  /** 画面与动作（兼容旧写法「人物与位置」「动作起止」）。 */
  action: string | null;
  /** 运镜类型（兼容旧写法「拍法」）。 */
  movementType: string | null;
  /** 运镜描述。 */
  movement: string | null;
  /** 声音（兼容旧写法「声音提示」）。 */
  sound: string | null;
  /** 分镜时长原文（如「12 秒」）。 */
  durationText: string | null;
  /** 分镜时长（整数秒）；缺省或非整数为 null。 */
  durationSeconds: number | null;
}

/** 第一节里一个可定位的命名项（写入时按它换值）。 */
export interface StoryboardLabeledItem {
  /** 规范字段名（读取时可能是兼容写法）。 */
  label: string;
  value: string;
  /** 该命名项起始行在整份文件里的字符偏移。 */
  start: number;
  /** 该命名项结束（下一个命名项或小节标题）的字符偏移。 */
  end: number;
  /** 原始行前缀（如「- **」），用于保持列表样式。 */
  prefix: string;
}

export interface StoryboardDocument {
  relPath: string;
  fileName: string;
  storyboardId: string;
  storyboardNumber: number;
  title: string | null;
  displayName: string | null;
  /** 分镜文件完整原文。 */
  raw: string;
  /** 第一部分：本段正文。 */
  bodySection: string;
  /** 本段景别与拍法（一句话），用于分镜总表；缺失为 null。 */
  shotSize: string | null;
  /** 第一节的规范字段读取结果。 */
  segmentFields: StoryboardSegmentFields;
  /** 第一节里可定位的命名项（保持文件顺序，含未知项）。 */
  segmentItems: StoryboardLabeledItem[];
  /** 第一节正文在整份文件里的字符范围；找不到为 null。 */
  segmentBodyRange: { start: number; end: number } | null;
  /** 同一字段出现多次时记录标签，读取使用 null，写入拒绝含糊覆盖。 */
  ambiguousFields: string[];
  /** 第二部分：关键帧区块。 */
  keyframeSection: string;
  /** 第三部分：视频提示词。 */
  promptSection: string;
  keyframes: StoryboardKeyframe[];
  /** 视频提示词正文片段（代码块内容），缺失为 null。 */
  videoPromptSegment: string | null;
  issues: VerificationIssue[];
}

const SECTION_HEADING_PATTERN = /^(#{2,3})\s+(.+)$/u;

interface RawSection {
  heading: string;
  level: number;
  body: string;
}

interface FenceState {
  char: "`" | "~";
  len: number;
}

function updateFenceState(line: string, current: FenceState | null): { next: FenceState | null; isFenceLine: boolean } {
  const matched = line.match(/^[ ]{0,3}(`{3,}|~{3,})(.*)$/u);
  if (!matched) {
    return { next: current, isFenceLine: false };
  }
  const marker = matched[1]!;
  const char = marker[0] as "`" | "~";
  const len = marker.length;
  const rest = matched[2] ?? "";
  if (!current) {
    if (char === "`" && rest.includes("`")) {
      return { next: null, isFenceLine: false };
    }
    return { next: { char, len }, isFenceLine: true };
  }
  if (char === current.char && len >= current.len && rest.trim().length === 0) {
    return { next: null, isFenceLine: true };
  }
  return { next: current, isFenceLine: false };
}

function splitSections(content: string): RawSection[] {
  const sections: RawSection[] = [];
  let current: { heading: string; level: number; bodyLines: string[] } | null = null;
  let fence: FenceState | null = null;
  // 兼容 UTF-8 BOM 与整文件 CRLF（J9）；切行时统一归一。
  for (const line of normalizeLf(content).split("\n")) {
    const updated = updateFenceState(line, fence);
    const wasInFence = fence !== null;
    fence = updated.next;
    if (updated.isFenceLine || wasInFence) {
      if (current) current.bodyLines.push(line);
      continue;
    }
    const matched = line.match(SECTION_HEADING_PATTERN);
    if (matched) {
      const level = matched[1].length;
      if (
        current &&
        current.level === 2 &&
        level === 3 &&
        current.heading.includes("关键帧") &&
        KEYFRAME_HEADING_WITH_LEVEL_PATTERN.test(line)
      ) {
        current.bodyLines.push(line);
        continue;
      }
      if (current) sections.push({ heading: current.heading, level: current.level, body: current.bodyLines.join("\n") });
      current = { heading: matched[2].trim(), level, bodyLines: [] };
      continue;
    }
    if (current) current.bodyLines.push(line);
  }
  if (current) sections.push({ heading: current.heading, level: current.level, body: current.bodyLines.join("\n") });
  return sections;
}

/**
 * 人工区块正文常常整段包在一个代码块围栏里；拼装整镜正文前先脱掉这层外壳。
 *
 * 只有「整段恰好就是一个代码块」时才脱壳，正文里夹带代码块的保持原样。
 */
export function unwrapFencedBlock(body: string | null | undefined): string {
  if (body === null || body === undefined) return "";
  const trimmed = normalizeLf(body).trim();
  if (trimmed.length === 0) return "";
  const lines = trimmed.split("\n");
  if (lines.length < 2) return trimmed;
  const opening = updateFenceState(lines[0]!, null);
  if (!opening.isFenceLine || opening.next === null) return trimmed;
  let fence: FenceState | null = opening.next;
  for (let i = 1; i < lines.length; i += 1) {
    const updated = updateFenceState(lines[i]!, fence);
    fence = updated.next;
    if (updated.isFenceLine && fence === null) {
      if (i === lines.length - 1) {
        return lines.slice(1, -1).join("\n").replace(/\n+$/u, "");
      }
      return trimmed.replace(/\n+$/u, "");
    }
  }
  return trimmed.replace(/\n+$/u, "");
}

function fencedTextBlock(section: string): string | null {
  return fencedTextBlocks(section)[0] ?? null;
}

/** 取小节里全部代码块，按出现顺序；用于「中文完整版本 + 可复制提示词」两段写法。 */
function fencedTextBlocks(section: string): string[] {
  const blocks: string[] = [];
  let fence: FenceState | null = null;
  let buffer: string[] = [];
  for (const line of normalizeLf(section).split("\n")) {
    const updated = updateFenceState(line, fence);
    if (updated.isFenceLine) {
      if (fence === null) {
        buffer = [];
      } else {
        blocks.push(buffer.join("\n").replace(/\n+$/u, ""));
        buffer = [];
      }
      fence = updated.next;
      continue;
    }
    if (fence !== null) {
      buffer.push(line);
    }
  }
  return blocks;
}

function stripFencedCodeBlocks(section: string): string {
  const kept: string[] = [];
  let fence: FenceState | null = null;
  for (const line of normalizeLf(section).split("\n")) {
    const updated = updateFenceState(line, fence);
    if (updated.isFenceLine) {
      fence = updated.next;
      continue;
    }
    if (fence === null) {
      kept.push(line);
    }
  }
  return kept.join("\n");
}

/** 从正文里取「**标签**：值」形式的单行事实；取不到返回 null。 */
export function labeledLine(body: string, labels: readonly string[]): string | null {
  for (const label of labels) {
    const matched = body.match(new RegExp("^[\\s>*\\-]*\\**" + label + "\\**\\s*[：:]\\s*(.+)$", "mu"));
    if (matched) {
      const value = matched[1].trim();
      if (value.length > 0) return value;
    }
  }
  return null;
}

function findSectionByKeywords(sections: RawSection[], keywords: string[]): RawSection | null {
  for (const section of sections) {
    if (keywords.every((keyword) => section.heading.includes(keyword))) return section;
  }
  return null;
}

function findSectionByAnyKeyword(sections: RawSection[], keywords: string[]): RawSection | null {
  for (const section of sections) {
    if (keywords.some((keyword) => section.heading.includes(keyword))) return section;
  }
  return null;
}

function buildKeyframe(source: { id: string; number: number; lines: string[] }): StoryboardKeyframe {
  const raw = source.lines.join("\n");
  const outsideFence = stripFencedCodeBlocks(raw);
  const mapped = outsideFence.match(/对应分镜\s*[：:]\s*(?:分镜\s*)?(\d+)/u);
  const momentMatched = outsideFence.match(/关键时刻\s*[：:]\s*(.+)$/mu);
  const blocks = fencedTextBlocks(raw);
  return {
    id: source.id,
    number: source.number,
    mappedSegment: mapped ? Number(mapped[1]) : null,
    moment: momentMatched ? momentMatched[1].trim() : null,
    prompt: blocks[0] ?? null,
    copyablePrompt: blocks[1] ?? null,
    raw: raw.trim()
  };
}

const KEYFRAME_HEADING_WITH_LEVEL_PATTERN = /^(#{2,5})\s*关键帧\s*0*(\d{1,3})\s*$/u;
const KEYFRAME_PROMPT_LABEL_PATTERN = /^\s*(?:[-*]\s+)?\*{0,2}(?:可复制提示词|中文完整版本)\*{0,2}\s*[：:]?\s*$/u;
const VIDEO_PROMPT_LEAD_LINE_PATTERN = /^\s*(?:[-*]\s+)?\*{0,2}(?:视频提示词(?:片段)?|本段视频提示词)\*{0,2}\s*[：:]?\s*$/u;
const VIDEO_PROMPT_HEADING_PATTERN = /^#{1,6}\s+.*视频提示词/u;
const AVW_BLOCK_START_PATTERN = /^\s*<!--\s*avw:(?:auto|manual):start\b/u;
const MAX_CONFIGURABLE_SHOT_SECONDS = 120;

function parseKeyframes(keyframeSection: string): StoryboardKeyframe[] {
  const keyframes: StoryboardKeyframe[] = [];
  let current: { id: string; number: number; level: number; lines: string[] } | null = null;
  let fence: FenceState | null = null;
  for (const line of normalizeLf(keyframeSection).split("\n")) {
    const updated = updateFenceState(line, fence);
    const wasInFence = fence !== null;
    fence = updated.next;
    if (updated.isFenceLine || wasInFence) {
      if (current) current.lines.push(line);
      continue;
    }
    const matched = line.match(KEYFRAME_HEADING_WITH_LEVEL_PATTERN);
    if (matched) {
      if (current) keyframes.push(buildKeyframe(current));
      const number = Number(matched[2]);
      current = { id: "keyframe-" + padNumber(number, 2), number, level: matched[1].length, lines: [] };
      continue;
    }
    if (current) {
      const headingMatch = line.match(/^(#{1,6})\s+/u);
      if (
        (headingMatch && headingMatch[1].length <= current.level) ||
        VIDEO_PROMPT_LEAD_LINE_PATTERN.test(line) ||
        AVW_BLOCK_START_PATTERN.test(line)
      ) {
        keyframes.push(buildKeyframe(current));
        current = null;
        continue;
      }
    }
    if (current) current.lines.push(line);
  }
  if (current) keyframes.push(buildKeyframe(current));
  return keyframes;
}

/* -------------------- 第一节命名项（可读 Markdown 字段） -------------------- */

interface SectionRange {
  heading: string;
  level: number;
  start: number;
  bodyStart: number;
  end: number;
}

/** 带绝对偏移的小节切分；行内偏移保持原文件字节位置，供写入按原样替换，同时兼容 UTF-8 BOM 与 CRLF。 */
function sectionRanges(content: string): SectionRange[] {
  const ranges: SectionRange[] = [];
  let offset = 0;
  let current: SectionRange | null = null;
  let fence: FenceState | null = null;
  const rawLines = content.split("\n");
  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const rawLine = rawLines[idx]!;
    const lineEnd = offset + rawLine.length;
    const withoutCr = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const cleanLine = idx === 0 && withoutCr.charCodeAt(0) === 0xfeff ? withoutCr.slice(1) : withoutCr;
    const updated = updateFenceState(cleanLine, fence);
    const wasInFence = fence !== null;
    fence = updated.next;
    if (!updated.isFenceLine && !wasInFence) {
      const heading = cleanLine.match(SECTION_HEADING_PATTERN);
      if (heading) {
        const level = heading[1]!.length;
        const keepInsideKeyframeSection =
          current !== null &&
          current.level === 2 &&
          level === 3 &&
          current.heading.includes("关键帧") &&
          KEYFRAME_HEADING_WITH_LEVEL_PATTERN.test(cleanLine);
        if (!keepInsideKeyframeSection) {
          if (current) { current.end = offset; ranges.push(current); }
          current = { heading: (heading[2] ?? "").trim(), level, start: offset, bodyStart: Math.min(lineEnd + 1, content.length), end: content.length };
        }
      }
    }
    offset = lineEnd + 1;
  }
  if (current) { current.end = content.length; ranges.push(current); }
  return ranges;
}

const SEGMENT_LABEL_LINE_PATTERN = /^(\s*[-*]\s+(?:\*\*)?)([^：:\r\n*]{1,24}?)((?:\*\*)?[：:]\s*)(.*)$/u;

/** 把第一节切成「- 标签：值」命名项；值可续行，未知项保留原文（兼容 CRLF 与 BOM）。 */
function parseSegmentItems(content: string, range: SectionRange | null): StoryboardLabeledItem[] {
  if (range === null) return [];
  const body = content.slice(range.bodyStart, range.end);
  const lines: Array<{ text: string; start: number; rawLength: number }> = [];
  let offset = range.bodyStart;
  const rawBodyLines = body.split("\n");
  for (let idx = 0; idx < rawBodyLines.length; idx += 1) {
    const rawLine = rawBodyLines[idx]!;
    const withoutCr = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const cleanLine = idx === 0 && range.bodyStart === 0 && withoutCr.charCodeAt(0) === 0xfeff ? withoutCr.slice(1) : withoutCr;
    lines.push({ text: cleanLine, start: offset, rawLength: rawLine.length });
    offset += rawLine.length + 1;
  }
  const items: StoryboardLabeledItem[] = [];
  let current: { item: StoryboardLabeledItem; lines: string[] } | null = null;
  const flush = (end: number): void => {
    if (current === null) return;
    current.item.value = current.lines.join("\n").replace(/\n+$/u, "").trim();
    current.item.end = end;
    items.push(current.item);
    current = null;
  };
  for (const line of lines) {
    const matched = line.text.match(SEGMENT_LABEL_LINE_PATTERN);
    if (matched) {
      flush(line.start);
      current = {
        item: { label: matched[2]!.trim(), value: matched[4]!.trim(), start: line.start, end: line.start + line.rawLength, prefix: matched[1]! },
        lines: [matched[4]!],
      };
      continue;
    }
    if (current !== null) current.lines.push(line.text);
  }
  flush(range.end);
  return items;
}

const SEGMENT_FIELD_LABELS: Record<keyof Omit<StoryboardSegmentFields, "durationSeconds">, readonly string[]> = {
  shotSize: ["景别", "景别与视角", "景别与拍法"],
  camera: ["机位与角度", "机位", "视角"],
  action: ["画面与动作", "本段画面与动作", "人物与位置", "动作起止"],
  movementType: ["运镜类型", "拍法"],
  movement: ["运镜描述", "运镜"],
  sound: ["声音", "声音提示"],
  durationText: ["分镜时长", "本段时长", "时长"],
};

function itemFor(items: StoryboardLabeledItem[], labels: readonly string[]): { item: StoryboardLabeledItem; ambiguous: boolean } | null {
  const matched = items.filter((item) => labels.includes(item.label));
  if (matched.length === 0) return null;
  return { item: matched[0]!, ambiguous: matched.length > 1 };
}

function durationSecondsOf(text: string | null): number | null {
  if (text === null) return null;
  const matched = text.trim().match(/^(\d{1,3})\s*(?:秒|s)?$/u);
  if (!matched) return null;
  const value = Number(matched[1]);
  return Number.isInteger(value) && value >= 1 && value <= MAX_CONFIGURABLE_SHOT_SECONDS ? value : null;
}

export function readSegmentFields(items: StoryboardLabeledItem[]): { fields: StoryboardSegmentFields; ambiguous: string[] } {
  const ambiguous: string[] = [];
  const read = (key: keyof typeof SEGMENT_FIELD_LABELS): string | null => {
    const found = itemFor(items, SEGMENT_FIELD_LABELS[key]);
    if (found === null) return null;
    if (found.ambiguous) { ambiguous.push(SEGMENT_FIELD_LABELS[key][0]!); return null; }
    return found.item.value.length > 0 ? found.item.value : null;
  };
  const durationText = read("durationText");
  return {
    fields: {
      shotSize: read("shotSize"),
      camera: read("camera"),
      action: read("action"),
      movementType: read("movementType"),
      movement: read("movement"),
      sound: read("sound"),
      durationText,
      durationSeconds: durationSecondsOf(durationText),
    },
    ambiguous,
  };
}

/**
 * 解析单分镜文件。固定三部分：本段正文、关键帧区块、视频提示词。
 *
 * 三部分按小节标题关键词识别（兼容「本段正文／本段画面与动作」这类写法），
 * 缺失任何一部分都会记一条 content-identity-invalid，避免半文件被当成完整文件读。
 */
export function parseStoryboardDocument(relPath: string, content: string): StoryboardDocument {
  const fileName = path.basename(relPath);
  const storyboardId = storyboardIdFromFileName(fileName) ?? fileName.replace(/\.md$/u, "");
  const storyboardNumber = idNumber(storyboardId) ?? 0;
  const issues: VerificationIssue[] = [];
  const sections = splitSections(content);

  const bodySection =
    findSectionByKeywords(sections, ["本段", "正文"]) ?? findSectionByKeywords(sections, ["本段", "画面"]);
  const keyframeSection = findSectionByAnyKeyword(sections, ["关键帧"]);
  const promptSection = findSectionByAnyKeyword(sections, ["视频提示词"]);

  if (!bodySection) {
    issues.push({
      code: "content-identity-invalid",
      message: "缺少「本段正文」区块；单分镜必须固定三部分（本段正文、关键帧、视频提示词）。",
      path: relPath
    });
  }
  if (!keyframeSection) {
    issues.push({
      code: "content-identity-invalid",
      message: "缺少「关键帧」区块；单分镜必须固定三部分（本段正文、关键帧、视频提示词）。",
      path: relPath
    });
  }
  if (!promptSection) {
    issues.push({
      code: "content-identity-invalid",
      message: "缺少「视频提示词」区块；单分镜必须固定三部分（本段正文、关键帧、视频提示词）。",
      path: relPath
    });
  }

  const keyframes = keyframeSection ? parseKeyframes(keyframeSection.body) : [];
  const videoPromptSegment = promptSection ? fencedTextBlock(promptSection.body) : null;
  if (promptSection && videoPromptSegment === null) {
    issues.push({
      code: "content-identity-invalid",
      message: "「视频提示词」区块里没有代码块；本段视频提示词正文必须写在代码块里，便于整镜拼装。",
      path: relPath
    });
  }

  const ranges = sectionRanges(content);
  const bodyRange = ranges.find((range) => range.heading.includes("本段") && (range.heading.includes("正文") || range.heading.includes("画面"))) ?? null;
  const segmentItems = parseSegmentItems(content, bodyRange);
  const { fields: segmentFields, ambiguous: ambiguousFields } = readSegmentFields(segmentItems);
  const title = firstHeading(content);
  return {
    relPath,
    fileName,
    storyboardId,
    storyboardNumber,
    title,
    displayName: displayNameFromTitle(title),
    raw: content,
    bodySection: bodyRange === null ? "" : normalizeLf(content.slice(bodyRange.bodyStart, bodyRange.end)).trim(),
    shotSize: segmentFields.shotSize ?? (bodySection ? labeledLine(bodySection.body, ["景别与视角", "景别与拍法", "景别"]) : null),
    segmentFields,
    segmentItems,
    segmentBodyRange: bodyRange === null ? null : { start: bodyRange.bodyStart, end: bodyRange.end },
    ambiguousFields,
    keyframeSection: keyframeSection?.body.trim() ?? "",
    promptSection: promptSection?.body.trim() ?? "",
    keyframes,
    videoPromptSegment,
    issues
  };
}

/* ------------------------------ 镜头文件解析 ------------------------------ */

export interface ShotDocument {
  relPath: string;
  fileName: string;
  /** 文件原文（刷新与一致性检查需要）。 */
  raw: string;
  shotId: string;
  shotNumber: number;
  title: string | null;
  displayName: string | null;
  /** 观看顺序（- 观看顺序：N）；缺失为 null，由调用方回退到镜头编号。 */
  watchOrder: number | null;
  targetDuration: string | null;
  /** 分镜速览（自动区块）。 */
  segmentDigest: string | null;
  /** 图片提示词（自动区块）。 */
  imagePrompt: string | null;
  /** 镜头段拼装（自动区块）。 */
  segmentsBody: string | null;
  /** 视频提示词前段（人工区块）。 */
  promptBefore: string | null;
  /** 视频提示词后段（人工区块）。 */
  promptAfter: string | null;
  /** 整镜介绍（人工区块「整镜介绍」正文）；没有区块时为 null。 */
  introduction: string | null;
  /** 整镜介绍来源：独立区块 / 无。 */
  introductionSource: "block" | null;
  /** 自定义负面约束（人工区块）。 */
  customNegatives: string | null;
  /** 完整视频提示词预览（自动区块）。 */
  videoPromptPreview?: string;
  /** 是否为单镜一体化精简文件（workflow.single_file_shot）。 */
  isSingleFile?: boolean;
  issues: VerificationIssue[];
}

const WATCH_ORDER_PATTERN = /^\s*[-*]\s*观看顺序\s*[：:]\s*(\d+)\s*$/mu;
const DURATION_PATTERN = /(?:目标时长|计划时长)\s*[：:]\s*([0-9]+\s*秒|[0-9]+\s*s)/u;

/** 解析镜头目标时长（如「15秒」）为整数秒；读不出为 null。 */
export function durationSecondsOfTarget(target: string | null | undefined): number | null {
  if (target === null || target === undefined) return null;
  const matched = target.trim().match(/^(\d+)\s*(?:秒|s)?$/u);
  return matched ? Number(matched[1]) : null;
}

function parseTargetDurationSeconds(targetDuration: string | null): number | null {
  if (!targetDuration) return null;
  const matched = targetDuration.trim().match(/^(\d+)\s*(?:秒|s)$/iu);
  return matched ? Number(matched[1]) : null;
}

export function validateShotDuration(shot: ShotDocument, maxShotSeconds: number): VerificationIssue[] {
  const seconds = parseTargetDurationSeconds(shot.targetDuration);
  if (seconds === null || seconds <= maxShotSeconds) return [];
  return [
    {
      code: "shot-duration-exceeded",
      message:
        `镜头 ${shot.shotId} 的目标时长（${shot.targetDuration}）超过项目配置的上限 ${String(maxShotSeconds)} 秒（platforms.video.max_shot_seconds）。`,
      path: shot.relPath
    }
  ];
}
/** 解析镜头汇总文件（00_镜头-NNN.md）。 */
export function parseShotDocument(relPath: string, content: string): ShotDocument {
  const fileName = path.basename(relPath);
  const directoryName = path.basename(path.dirname(relPath));
  const shotId = shotIdFromDirectory(directoryName) ?? fileName.replace(/\.md$/u, "");
  const shotNumber = idNumber(shotId) ?? 0;
  const issues: VerificationIssue[] = [];

  const blockResult = parseContentBlocks(content, relPath);
  issues.push(...blockResult.issues);

  const normalized = normalizeLf(content);
  const watchOrderMatched = normalized.match(WATCH_ORDER_PATTERN);
  const durationMatched = normalized.match(DURATION_PATTERN);
  const title = firstHeading(content);
  const introductionBlock = getContentBlockBody(content, "整镜介绍");
  const promptBefore = getContentBlockBody(content, "视频提示词前段");
  const videoPromptPreview = getContentBlockBody(content, CONTENT_BLOCK_NAMES.shotVideoPromptPreview);
  const introduction = introductionBlock === null ? null : unwrapFencedBlock(introductionBlock) || null;

  return {
    relPath,
    fileName,
    raw: content,
    shotId,
    shotNumber,
    title,
    displayName: displayNameFromTitle(title),
    watchOrder: watchOrderMatched ? Number(watchOrderMatched[1]) : null,
    targetDuration: durationMatched ? durationMatched[1].replace(/\s+/gu, "") : null,
    segmentDigest: getContentBlockBody(content, "分镜速览"),
    imagePrompt: getContentBlockBody(content, "图片提示词"),
    segmentsBody: getContentBlockBody(content, "镜头段拼装"),
    promptBefore,
    promptAfter: getContentBlockBody(content, "视频提示词后段"),
    introduction,
    introductionSource: introductionBlock !== null ? "block" : null,
    customNegatives: getContentBlockBody(content, CONTENT_BLOCK_NAMES.customNegatives),
    ...(videoPromptPreview !== null ? { videoPromptPreview } : {}),
    issues
  };
}

/**
 * 解析单镜一体化文件（workflow.single_file_shot=true）：
 * 内部包含 `### 分镜 N`（各含可选关键帧与视频提示词片段代码块）与 `视频提示词前段/后段` 人工区块。
 */
export function parseSingleFileShot(
  relPath: string,
  content: string,
  explicitShotId?: string
): { document: ShotDocument; storyboards: ContentTreeStoryboard[] } {
  const fileName = path.basename(relPath);
  const fileMatched = fileName.match(SINGLE_FILE_SHOT_PATTERN);
  const derivedId = fileMatched
    ? `shot-${padNumber(Number(fileMatched[1]), 3)}${(fileMatched[2] ?? "").toLowerCase()}`
    : shotIdFromDirectory(path.basename(path.dirname(relPath))) ?? fileName.replace(/\.md$/iu, "");
  const shotId = explicitShotId ?? derivedId;
  const shotNumber = idNumber(shotId) ?? 0;
  const issues: VerificationIssue[] = [];
  const blockResult = parseContentBlocks(content, relPath);
  issues.push(...blockResult.issues);

  const normalized = normalizeLf(content);
  const watchOrderMatched = normalized.match(WATCH_ORDER_PATTERN);
  const durationMatched = normalized.match(DURATION_PATTERN);
  const title = firstHeading(content);

  const videoPromptPreview = getContentBlockBody(content, CONTENT_BLOCK_NAMES.shotVideoPromptPreview);

  const document: ShotDocument = {
    relPath,
    fileName,
    raw: content,
    shotId,
    shotNumber,
    title,
    displayName: displayNameFromTitle(title),
    watchOrder: watchOrderMatched ? Number(watchOrderMatched[1]) : null,
    targetDuration: durationMatched ? durationMatched[1].replace(/\s+/gu, "") : null,
    segmentDigest: getContentBlockBody(content, CONTENT_BLOCK_NAMES.shotSegmentDigest),
    imagePrompt: getContentBlockBody(content, CONTENT_BLOCK_NAMES.shotImagePrompts),
    segmentsBody: getContentBlockBody(content, CONTENT_BLOCK_NAMES.shotSegments),
    promptBefore: getContentBlockBody(content, CONTENT_BLOCK_NAMES.shotPromptBefore),
    promptAfter: getContentBlockBody(content, CONTENT_BLOCK_NAMES.shotPromptAfter),
    introduction: null,
    introductionSource: null,
    customNegatives: getContentBlockBody(content, CONTENT_BLOCK_NAMES.customNegatives),
    ...(videoPromptPreview !== null ? { videoPromptPreview } : {}),
    isSingleFile: true,
    issues
  };

  // 提取 `### 分镜 N`（或 `## 分镜 N`）段落；遇到下一个同级/更高级非关键帧标题或 `<!-- avw:(auto|manual):start` 结束。
  const storyboards: ContentTreeStoryboard[] = [];
  const lines = normalizeLf(content).split("\n");
  const segmentHeadingPattern = /^(#{2,3})\s+分镜[-_\s]*0*(\d+)(?:[：:_\s-].*)?$/u;
  const segments: Array<{ number: number; level: number; heading: string; lines: string[] }> = [];
  let current: { number: number; level: number; heading: string; lines: string[] } | null = null;
  let outerFence: FenceState | null = null;
  for (const line of lines) {
    const updated = updateFenceState(line, outerFence);
    const wasInOuterFence = outerFence !== null;
    outerFence = updated.next;
    if (updated.isFenceLine || wasInOuterFence) {
      if (current) current.lines.push(line);
      continue;
    }
    const segMatch = line.match(segmentHeadingPattern);
    if (segMatch) {
      if (current) segments.push(current);
      current = {
        number: Number(segMatch[2]),
        level: segMatch[1].length,
        heading: line.replace(/^#+\s*/u, "").trim(),
        lines: []
      };
      continue;
    }
    if (current) {
      if (AVW_BLOCK_START_PATTERN.test(line)) {
        segments.push(current);
        current = null;
        continue;
      }
      const anyHeading = line.match(/^(#{1,6})\s+/u);
      if (anyHeading && anyHeading[1].length <= current.level && !KEYFRAME_HEADING_PATTERN.test(line)) {
        segments.push(current);
        current = null;
        continue;
      }
    }
    if (current) current.lines.push(line);
  }
  if (current) segments.push(current);

  for (const segment of segments) {
    const segBody = segment.lines.join("\n");
    // 单趟切出 keyframeLines 与 nonKeyframeLines：遇到非关键帧标题、视频提示词引导行或 avw 区块起始即闭合关键帧，
    // 防止单文件镜头中的视频提示词代码块被 parseKeyframes 误吞成 Step 4 可复制提示词。
    const keyframeLines: string[] = [];
    const nonKeyframeLines: string[] = [];
    let inKeyframe = false;
    let keyframeLevel = 0;
    let keyframeFenceCount = 0;
    let segmentFence: FenceState | null = null;
    for (let lineIdx = 0; lineIdx < segment.lines.length; lineIdx += 1) {
      const line = segment.lines[lineIdx]!;
      const updated = updateFenceState(line, segmentFence);
      const wasInSegmentFence = segmentFence !== null;
      if (updated.isFenceLine && !wasInSegmentFence && inKeyframe && keyframeFenceCount >= 1) {
        let prevIdx = lineIdx - 1;
        while (prevIdx >= 0 && segment.lines[prevIdx]!.trim().length === 0) {
          prevIdx -= 1;
        }
        const followsKeyframePromptLabel =
          prevIdx >= 0 && KEYFRAME_PROMPT_LABEL_PATTERN.test(segment.lines[prevIdx]!);
        let hasVideoPromptCueAhead = false;
        if (!followsKeyframePromptLabel) {
          let scanFence: FenceState | null = updated.next;
          for (let scanIdx = lineIdx + 1; scanIdx < segment.lines.length; scanIdx += 1) {
            const scanLine = segment.lines[scanIdx]!;
            const scanUpdate = updateFenceState(scanLine, scanFence);
            const wasInScanFence = scanFence !== null;
            scanFence = scanUpdate.next;
            if (scanUpdate.isFenceLine || wasInScanFence) continue;
            if (VIDEO_PROMPT_LEAD_LINE_PATTERN.test(scanLine) || VIDEO_PROMPT_HEADING_PATTERN.test(scanLine)) {
              hasVideoPromptCueAhead = true;
              break;
            }
            const scanHeading = scanLine.match(/^(#{1,6})\s+/u);
            if (
              KEYFRAME_HEADING_WITH_LEVEL_PATTERN.test(scanLine) ||
              AVW_BLOCK_START_PATTERN.test(scanLine) ||
              (scanHeading !== null && scanHeading[1]!.length <= keyframeLevel)
            ) {
              break;
            }
          }
        }
        let peekIdx = lineIdx + 1;
        while (peekIdx < segment.lines.length && segment.lines[peekIdx]!.trim().length === 0) {
          peekIdx += 1;
        }
        if (
          !followsKeyframePromptLabel &&
          !hasVideoPromptCueAhead &&
          peekIdx < segment.lines.length &&
          SEGMENT_PREFIX_PATTERN.test(segment.lines[peekIdx]!.trim())
        ) {
          inKeyframe = false;
        }
      }
      segmentFence = updated.next;
      if (updated.isFenceLine || wasInSegmentFence) {
        if (inKeyframe) {
          keyframeLines.push(line);
          if (updated.isFenceLine && wasInSegmentFence && segmentFence === null) {
            keyframeFenceCount += 1;
          }
        } else {
          nonKeyframeLines.push(line);
        }
        continue;
      }
      const kfMatch = line.match(KEYFRAME_HEADING_WITH_LEVEL_PATTERN);
      if (kfMatch) {
        inKeyframe = true;
        keyframeLevel = kfMatch[1].length;
        keyframeFenceCount = 0;
        keyframeLines.push(line);
        continue;
      }
      if (inKeyframe) {
        const headingMatch = line.match(/^(#{1,6})\s+/u);
        if (
          (headingMatch && headingMatch[1].length <= keyframeLevel) ||
          VIDEO_PROMPT_LEAD_LINE_PATTERN.test(line) ||
          AVW_BLOCK_START_PATTERN.test(line)
        ) {
          inKeyframe = false;
        }
      }
      if (inKeyframe) {
        keyframeLines.push(line);
      } else {
        nonKeyframeLines.push(line);
      }
    }
    const keyframeText = keyframeLines.join("\n");
    const keyframes = parseKeyframes(keyframeText);
    const nonKeyframeText = nonKeyframeLines.join("\n");
    const videoPromptSegment = fencedTextBlock(nonKeyframeText);
    const proseWithoutCode = stripFencedCodeBlocks(nonKeyframeText).trim();
    const storyboardId = `storyboard-${padNumber(segment.number, 2)}`;
    const sbIssues: VerificationIssue[] = [];
    if (videoPromptSegment === null) {
      sbIssues.push({
        code: "content-identity-invalid",
        message: `单文件镜头「${fileName}」的「${segment.heading}」缺少视频提示词代码块。`,
        path: relPath
      });
    }
    const proseRanges = sectionRanges(proseWithoutCode);
    const explicitBodyRange = proseRanges.find(
      (range) => range.heading.includes("本段") && (range.heading.includes("正文") || range.heading.includes("画面"))
    );
    const beforeFirstHeading = {
      heading: segment.heading,
      level: 3,
      start: 0,
      bodyStart: 0,
      end: proseRanges[0]?.start ?? proseWithoutCode.length
    };
    let segmentItems = parseSegmentItems(proseWithoutCode, explicitBodyRange ?? beforeFirstHeading);
    let { fields: segmentFields, ambiguous: ambiguousFields } = readSegmentFields(segmentItems);
    const hasParsedField = Object.values(segmentFields).some((value) =>
      Array.isArray(value) ? value.length > 0 : value !== null && value !== undefined && value !== ""
    );
    if (!explicitBodyRange && !hasParsedField && proseRanges[0]) {
      segmentItems = parseSegmentItems(proseWithoutCode, proseRanges[0]);
      ({ fields: segmentFields, ambiguous: ambiguousFields } = readSegmentFields(segmentItems));
    }
    storyboards.push({
      relPath,
      document: {
        relPath,
        fileName,
        storyboardId,
        storyboardNumber: segment.number,
        title: `# ${segment.heading}`,
        displayName: displayNameFromTitle(`# ${segment.heading}`),
        raw: segBody,
        bodySection: proseWithoutCode,
        shotSize: segmentFields.shotSize ?? labeledLine(proseWithoutCode, ["景别与视角", "景别与拍法", "景别"]),
        segmentFields,
        segmentItems,
        segmentBodyRange: null,
        ambiguousFields,
        keyframeSection: keyframeText.trim(),
        promptSection: nonKeyframeText.trim(),
        keyframes,
        videoPromptSegment,
        issues: sbIssues
      }
    });
  }

  storyboards.sort((left, right) => left.document.storyboardNumber - right.document.storyboardNumber);
  return { document, storyboards };
}

/* ------------------------------ 整镜正文拼装 ------------------------------ */

export interface ShotPromptAssembly {
  /** 拼装后的整镜完整正文；无法拼装时为 null。 */
  text: string | null;
  /** 逐段结果，供差异定位与总表统计。 */
  segments: Array<{ storyboardId: string; number: number; text: string }>;
  issues: VerificationIssue[];
}

/** 整镜创作时长：各段时长齐全时取整数秒合计，否则保留原目标并标出缺口。 */
export interface ShotCreativeDuration {
  seconds: number | null;
  complete: boolean;
  missingCount: number;
  targetSeconds: number | null;
  source: "segments" | "target" | "none";
}

export function shotCreativeDuration(shot: ShotDocument, storyboards: StoryboardDocument[]): ShotCreativeDuration {
  const durations = storyboards.map((storyboard) => storyboard.segmentFields.durationSeconds);
  const missingCount = durations.filter((value) => value === null).length;
  const targetSeconds = durationSecondsOfTarget(shot.targetDuration);
  if (storyboards.length > 0 && missingCount === 0) {
    return { seconds: durations.reduce<number>((sum, value) => sum + (value ?? 0), 0), complete: true, missingCount: 0, targetSeconds, source: "segments" };
  }
  return {
    seconds: targetSeconds,
    complete: false,
    missingCount,
    targetSeconds,
    source: targetSeconds === null ? "none" : "target",
  };
}

const SEGMENT_PREFIX_PATTERN = /^镜头\s*(\d+)\s*[：:]/u;

/**
 * 把单分镜的视频提示词片段按分镜序号拼成整镜正文。
 *
 * 规则：分镜序号必须 1..N 连续；片段已带「镜头N：」且 N 一致时原样保留，
 * N 不一致时报 content-segment-prefix-mismatch；未带前缀时补上。
 */
export function assembleShotVideoPrompt(shot: ShotDocument, storyboards: StoryboardDocument[]): ShotPromptAssembly {
  const issues: VerificationIssue[] = [];
  const ordered = [...storyboards].sort((left, right) => left.storyboardNumber - right.storyboardNumber);

  if (ordered.length === 0) {
    issues.push({
      code: "content-tree-pending",
      message: "镜头 " + shot.shotId + " 目录下还没有分镜文件；补齐第一段分镜后才能拼装整镜正文与生成。",
      path: shot.relPath
    });
    return { text: null, segments: [], issues };
  }

  if (ordered.length > MAX_STORYBOARD_SEGMENTS) {
    issues.push({
      code: "invalid-storyboard-segment-count",
      message:
        "镜头 " + shot.shotId + " 有 " + String(ordered.length) + " 个分镜，超过上限 " + String(MAX_STORYBOARD_SEGMENTS) + " 个。",
      path: shot.relPath
    });
  }

  for (let index = 0; index < ordered.length; index += 1) {
    const expected = index + 1;
    if (ordered[index].storyboardNumber !== expected) {
      issues.push({
        code: "invalid-storyboard-segment-count",
        message:
          "镜头 " + shot.shotId + " 的分镜序号必须从 1 连续排到 " + String(ordered.length) + "，实际第 " + String(expected) +
          " 位是分镜-" + padNumber(ordered[index].storyboardNumber, 2) + "。",
        path: ordered[index].relPath
      });
    }
  }

  const segments: Array<{ storyboardId: string; number: number; text: string }> = [];
  let skippedSegment = false;
  for (const storyboard of ordered) {
    const raw = stripEntityRefSyntax(unwrapFencedBlock(storyboard.videoPromptSegment));
    if (raw.length === 0) {
      issues.push({
        code: "content-identity-invalid",
        message: "分镜 " + storyboard.storyboardId + " 没有视频提示词正文片段；整镜正文无法拼装。",
        path: storyboard.relPath
      });
      skippedSegment = true;
      continue;
    }
    const prefixMatched = raw.match(SEGMENT_PREFIX_PATTERN);
    let text: string;
    if (prefixMatched) {
      const declared = Number(prefixMatched[1]);
      if (declared !== storyboard.storyboardNumber) {
        issues.push({
          code: "content-segment-prefix-mismatch",
          message:
            "分镜 " + storyboard.storyboardId + " 的片段以「镜头" + String(declared) + "：」开头，但它的分镜序号是 " +
            String(storyboard.storyboardNumber) + "；前缀与序号必须一致。",
          path: storyboard.relPath
        });
        skippedSegment = true;
        continue;
      }
      text = raw;
    } else {
      text = "镜头" + String(storyboard.storyboardNumber) + "：" + raw;
    }
    segments.push({ storyboardId: storyboard.storyboardId, number: storyboard.storyboardNumber, text });
  }

  if (segments.length === 0 || skippedSegment) {
    return { text: null, segments, issues };
  }

  const cleanBefore = stripEntityRefSyntax(unwrapFencedBlock(shot.promptBefore));
  const cleanIntro = shot.introduction !== null ? stripEntityRefSyntax(unwrapFencedBlock(shot.introduction)) : "";
  const cleanAfter = stripEntityRefSyntax(unwrapFencedBlock(shot.promptAfter));

  const parts = [
    cleanBefore,
    ...(shot.introductionSource === "block" && cleanIntro.length > 0 && !cleanBefore.includes(cleanIntro) ? [cleanIntro] : []),
    segments.map((segment) => segment.text).join("\n\n"),
    cleanAfter
  ].filter((part) => part.length > 0);

  return { text: parts.join("\n\n"), segments, issues };
}

/* ------------------------------ 关键帧映射校验 ------------------------------ */

/** 关键帧上限：1..min(4, max(分镜数,1))；保持现行口径，不重新定值。 */
export function keyframeLimitForSegmentCount(segmentCount: number): number {
  return Math.min(MAX_KEYFRAMES_PER_SHOT, Math.max(segmentCount, 1));
}

export function validateShotKeyframes(shot: ShotDocument, storyboards: StoryboardDocument[]): VerificationIssue[] {
  const issues: VerificationIssue[] = [];
  const segmentNumbers = new Set(storyboards.map((storyboard) => storyboard.storyboardNumber));
  const limit = keyframeLimitForSegmentCount(segmentNumbers.size);
  const allKeyframes = storyboards.flatMap((storyboard) =>
    storyboard.keyframes.map((keyframe) => ({ storyboard, keyframe }))
  );

  if (allKeyframes.length > limit) {
    issues.push({
      code: "invalid-keyframe-mapping",
      message:
        "镜头 " + shot.shotId + " 有 " + String(allKeyframes.length) + " 张关键帧，超过上限 " + String(limit) +
        " 张（不超过 4 张，也不超过分镜数）。",
      path: shot.relPath
    });
  }

  // 关键帧编号整镜唯一、跨分镜连续不重启：同一镜头里两个分镜各写「关键帧 01」
  // 会让 04 执行文件路径互相争用（同 relPath 双渲染），整理与校验永不收敛。
  const keyframesByNumber = new Map<number, Array<{ storyboard: StoryboardDocument; keyframe: StoryboardKeyframe }>>();
  for (const entry of allKeyframes) {
    const sameNumber = keyframesByNumber.get(entry.keyframe.number) ?? [];
    sameNumber.push(entry);
    keyframesByNumber.set(entry.keyframe.number, sameNumber);
  }
  for (const [number, entries] of keyframesByNumber) {
    if (entries.length <= 1) continue;
    const locations = entries
      .map((entry) => "分镜-" + padNumber(entry.storyboard.storyboardNumber, 2))
      .join("、");
    issues.push({
      code: "invalid-keyframe-mapping",
      message:
        "镜头 " + shot.shotId + " 里关键帧编号 " + padNumber(number, 2) + " 被 " + String(entries.length) +
        " 个分镜重复使用（" + locations + "）；关键帧编号必须整镜连续、跨分镜不重启，请把重复的编号改成不重复的新编号。",
      path: entries[0]!.storyboard.relPath
    });
  }

  for (const entry of allKeyframes) {
    const keyframe = entry.keyframe;
    const storyboard = entry.storyboard;
    if (keyframe.mappedSegment === null) {
      issues.push({
        code: "invalid-keyframe-mapping",
        message: "关键帧 " + keyframe.id + " 没有写「对应分镜：N」。",
        path: storyboard.relPath
      });
      continue;
    }
    if (!segmentNumbers.has(keyframe.mappedSegment)) {
      issues.push({
        code: "invalid-keyframe-mapping",
        message:
          "关键帧 " + keyframe.id + " 对应的分镜 " + String(keyframe.mappedSegment) + " 不在本镜头（本镜头分镜为 " +
          [...segmentNumbers].sort((left, right) => left - right).join("、") + "）。",
        path: storyboard.relPath
      });
    }
    if (!keyframe.moment) {
      issues.push({
        code: "invalid-keyframe-mapping",
        message: "关键帧 " + keyframe.id + " 没有写「关键时刻」。",
        path: storyboard.relPath
      });
    }
  }

  return issues;
}

/* ------------------------------ 内容树构建 ------------------------------ */

export interface ContentTreeStoryboard {
  relPath: string;
  document: StoryboardDocument;
}

export interface ContentTreeShot {
  sceneId: string;
  groupId: string;
  shotId: string;
  /** 实际目录名（可能带人读短标题）。缺省时回退到裸编号，兼容旧夹具。 */
  directoryName?: string;
  /** 所属场／组的实际目录名（可能在编号后带人读短标题）。 */
  sceneDirectoryName?: string;
  groupDirectoryName?: string;
  /** 该镜头的中文短标题（H1 冒号后文字）；没有则为 null。 */
  shortTitle?: string | null;
  /** 镜头目录相对项目根的路径。 */
  directoryRelPath: string;
  /** 镜头汇总文件相对项目根的路径。 */
  relPath: string;
  document: ShotDocument;
  storyboards: ContentTreeStoryboard[];
  /** 拼装结果。 */
  assembly: ShotPromptAssembly;
  issues: VerificationIssue[];
}

export interface ContentTreeGroup {
  sceneId: string;
  groupId: string;
  /** 实际目录名（可能带人读短标题）。 */
  directoryName?: string;
  shortTitle?: string | null;
  directoryRelPath: string;
  overviewRelPath: string;
  shots: ContentTreeShot[];
}

export interface ContentTreeScene {
  sceneId: string;
  /** 实际目录名（可能带人读短标题）。 */
  directoryName?: string;
  shortTitle?: string | null;
  directoryRelPath: string;
  overviewRelPath: string;
  groups: ContentTreeGroup[];
}

export interface ContentTree {
  projectRoot: string;
  contentRoot: string;
  shotOverviewRelPath: string;
  storyboardOverviewRelPath: string;
  scenes: ContentTreeScene[];
  groups: ContentTreeGroup[];
  shots: ContentTreeShot[];
  issues: VerificationIssue[];
}

async function listDirectories(root: string): Promise<string[]> {
  const entries = await fs.readdir(root, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

async function listMarkdownFiles(root: string): Promise<string[]> {
  const entries = await fs.readdir(root, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".md"))
    .map((entry) => entry.name)
    .sort();
}

/**
 * 判断某个旧格式文件是否已经在「已迁移/」里留下只读快照。
 *
 * 迁移不删除用户文件，原件仍留在 03／04／05 原路径；但只要快照存在，原件就只是历史副本，
 * 不再参与链接检查、一致性校验与 Obsidian 投影（规范 §7.8），否则同一段正文会被当成两套当前原文。
 */
export async function hasMigrationSnapshot(projectRoot: string, projectRelPath: string): Promise<boolean> {
  const snapshotDir = path.join(projectRoot, MIGRATED_SNAPSHOT_DIRECTORY, path.dirname(projectRelPath));
  if (!(await fs.pathExists(snapshotDir))) return false;
  const base = path.basename(projectRelPath);
  const entries = await fs.readdir(snapshotDir);
  return entries.some((entry) => entry === base || entry.startsWith(base + ".conflict-"));
}

/**
 * 判定项目当前的正文读取模式（所有读取方只走这一个入口）。
 *
 * 缺 content.format_version → legacy（CLI 可按旧格式读取，桌面端按只读拦截）；=1 → content-tree；其他数值或越界版本 → supported: false。
 */
export async function resolveContentMode(projectRoot: string): Promise<ContentModeResolution> {
  const issues: VerificationIssue[] = [];
  const configResult = await readProjectConfig(projectRoot);
  const config = configResult.config;
  const version = contentFormatVersion(config);
  const contentRoot = path.join(projectRoot, CONTENT_ROOT_DIRECTORY);
  const contentRootExists = await fs.pathExists(contentRoot);

  const unsupportedIssues = configResult.issues.filter((issue) => issue.code === "unsupported-content-format");
  if (unsupportedIssues.length > 0) {
    return { mode: "legacy", supported: false, version, contentRoot, contentRootExists, issues: unsupportedIssues };
  }

  if (config === null) {
    return { mode: "legacy", supported: true, version, contentRoot, contentRootExists, issues: configResult.issues };
  }

  if (!isSupportedContentFormatVersion(version)) {
    issues.push({
      code: "unsupported-content-format",
      message:
        "project.config.yaml 声明的内容树格式版本 " + String(version) +
        " 本工具还不支持；请升级工具或改回受支持的版本（缺这个键的旧项目按旧格式读取，不受影响）。",
      path: "project.config.yaml"
    });
    return { mode: "legacy", supported: false, version, contentRoot, contentRootExists, issues };
  }

  if (version === null) {
    return { mode: "legacy", supported: true, version: null, contentRoot, contentRootExists, issues };
  }

  if (!contentRootExists) {
    issues.push({
      code: "content-tree-missing",
      message:
        "project.config.yaml 声明了 content.format_version=" + String(version) + "，但项目根没有「" +
        CONTENT_ROOT_DIRECTORY + "/」目录。",
      path: "project.config.yaml"
    });
  }

  return { mode: "content-tree", supported: true, version, contentRoot, contentRootExists, issues };
}

/**
 * 读取整个内容树。
 *
 * 结构固定：03_分镜与镜头/{00_镜头总表.md, 01_分镜总表.md, 场-XXX/{00_场总览.md, 镜头组-XXX/{00_镜头组总览.md, 镜头-NNN/{00_镜头-NNN.md, 分镜-NN.md}}}}。
 * 目录名、文件名、层级不匹配时记 content-identity-invalid，不猜测别名。
 */
export async function buildContentTree(projectRoot: string): Promise<ContentTree> {
  const contentRoot = path.join(projectRoot, CONTENT_ROOT_DIRECTORY);
  const issues: VerificationIssue[] = [];
  const scenes: ContentTreeScene[] = [];
  const allGroups: ContentTreeGroup[] = [];
  const allShots: ContentTreeShot[] = [];
  const { config } = await readProjectConfig(projectRoot);
  const maxShotSeconds = effectiveMaxShotSeconds(config);
  const singleFileShotMode = effectiveSingleFileShot(config);

  const shotOverviewRelPath = toPosix(path.join(CONTENT_ROOT_DIRECTORY, CONTENT_SHOT_OVERVIEW_FILE));
  const storyboardOverviewRelPath = toPosix(path.join(CONTENT_ROOT_DIRECTORY, CONTENT_STORYBOARD_OVERVIEW_FILE));

  if (!(await fs.pathExists(contentRoot))) {
    return {
      projectRoot,
      contentRoot,
      shotOverviewRelPath,
      storyboardOverviewRelPath,
      scenes,
      groups: [],
      shots: [],
      issues: [
        {
          code: "content-tree-missing",
          message: "项目根没有「" + CONTENT_ROOT_DIRECTORY + "/」目录。",
          path: CONTENT_ROOT_DIRECTORY
        }
      ]
    };
  }

  for (const requiredFile of [CONTENT_SHOT_OVERVIEW_FILE, CONTENT_STORYBOARD_OVERVIEW_FILE]) {
    if (!(await fs.pathExists(path.join(contentRoot, requiredFile)))) {
      issues.push({
        code: "content-tree-incomplete",
        message: "内容树缺少总表「" + requiredFile + "」。",
        path: toPosix(path.join(CONTENT_ROOT_DIRECTORY, requiredFile))
      });
    }
  }

  const seenSceneIds = new Map<string, string>();
  for (const sceneDirectory of await listDirectories(contentRoot)) {
    const sceneId = sceneIdFromDirectory(sceneDirectory);
    if (!sceneId) {
      if (sceneDirectory === MIGRATED_SNAPSHOT_DIRECTORY) continue;
      issues.push({
        code: "content-identity-invalid",
        message: "内容树根下的目录「" + sceneDirectory + "」不是场目录；场目录必须命名为 场-001 这种形式。",
        path: toPosix(path.join(CONTENT_ROOT_DIRECTORY, sceneDirectory))
      });
      continue;
    }
    const previousSceneDir = seenSceneIds.get(sceneId);
    if (previousSceneDir !== undefined) {
      issues.push({
        code: "content-identity-invalid",
        message:
          "场编号 " + sceneId + " 对应了多个场目录（「" + previousSceneDir + "」与「" + sceneDirectory + "」）；同一内容树下场编号必须唯一。",
        path: toPosix(path.join(CONTENT_ROOT_DIRECTORY, sceneDirectory))
      });
    } else {
      seenSceneIds.set(sceneId, sceneDirectory);
    }

    const sceneDirAbs = path.join(contentRoot, sceneDirectory);
    const sceneOverviewRelPath = toPosix(path.join(CONTENT_ROOT_DIRECTORY, sceneDirectory, SCENE_OVERVIEW_FILE));
    const sceneOverviewAbs = path.join(sceneDirAbs, SCENE_OVERVIEW_FILE);
    if (!(await fs.pathExists(sceneOverviewAbs))) {
      issues.push({
        code: "content-tree-incomplete",
        message: "场 " + sceneId + " 缺少总览文件「" + SCENE_OVERVIEW_FILE + "」。",
        path: toPosix(path.join(CONTENT_ROOT_DIRECTORY, sceneDirectory))
      });
    }
    const sceneShortTitle = (await fs.pathExists(sceneOverviewAbs))
      ? shortTitleFromTitle(firstHeading(await fs.readFile(sceneOverviewAbs, "utf8")))
      : null;

    const scene: ContentTreeScene = {
      sceneId,
      directoryName: sceneDirectory,
      shortTitle: sceneShortTitle,
      directoryRelPath: toPosix(path.join(CONTENT_ROOT_DIRECTORY, sceneDirectory)),
      overviewRelPath: sceneOverviewRelPath,
      groups: []
    };

    const seenGroupIds = new Map<string, string>();
    for (const groupDirectory of await listDirectories(sceneDirAbs)) {
      const groupId = shotGroupIdFromDirectory(groupDirectory);
      if (!groupId) {
        issues.push({
          code: "content-identity-invalid",
          message:
            "场 " + sceneId + " 下的目录「" + groupDirectory + "」不是镜头组目录；镜头组目录必须命名为 镜头组-001 这种形式。",
          path: toPosix(path.join(CONTENT_ROOT_DIRECTORY, sceneDirectory, groupDirectory))
        });
        continue;
      }
      const previousGroupDir = seenGroupIds.get(groupId);
      if (previousGroupDir !== undefined) {
        issues.push({
          code: "content-identity-invalid",
          message:
            "场 " + sceneId + " 下的镜头组编号 " + groupId + " 对应了多个目录（「" + previousGroupDir + "」与「" + groupDirectory + "」）；同一场内镜头组编号必须唯一。",
          path: toPosix(path.join(CONTENT_ROOT_DIRECTORY, sceneDirectory, groupDirectory))
        });
      } else {
        seenGroupIds.set(groupId, groupDirectory);
      }

      const groupDirAbs = path.join(sceneDirAbs, groupDirectory);
      const groupOverviewRelPath = toPosix(
        path.join(CONTENT_ROOT_DIRECTORY, sceneDirectory, groupDirectory, SHOT_GROUP_OVERVIEW_FILE)
      );
      const groupOverviewAbs = path.join(groupDirAbs, SHOT_GROUP_OVERVIEW_FILE);
      if (!(await fs.pathExists(groupOverviewAbs))) {
        issues.push({
          code: "content-tree-incomplete",
          message: "镜头组 " + groupId + " 缺少总览文件「" + SHOT_GROUP_OVERVIEW_FILE + "」。",
          path: toPosix(path.join(CONTENT_ROOT_DIRECTORY, sceneDirectory, groupDirectory))
        });
      }
      const groupShortTitle = (await fs.pathExists(groupOverviewAbs))
        ? shortTitleFromTitle(firstHeading(await fs.readFile(groupOverviewAbs, "utf8")))
        : null;

      const group: ContentTreeGroup = {
        sceneId,
        groupId,
        directoryName: groupDirectory,
        shortTitle: groupShortTitle,
        directoryRelPath: toPosix(path.join(CONTENT_ROOT_DIRECTORY, sceneDirectory, groupDirectory)),
        overviewRelPath: groupOverviewRelPath,
        shots: []
      };

      for (const shotDirectory of await listDirectories(groupDirAbs)) {
        const shotId = shotIdFromDirectory(shotDirectory);
        if (!shotId) {
          issues.push({
            code: "content-identity-invalid",
            message:
              "镜头组 " + groupId + " 下的目录「" + shotDirectory + "」不是镜头目录；镜头目录必须命名为 镜头-001 这种形式。",
            path: toPosix(path.join(CONTENT_ROOT_DIRECTORY, sceneDirectory, groupDirectory, shotDirectory))
          });
          continue;
        }

        const shotDirAbs = path.join(groupDirAbs, shotDirectory);
        const dirMarkdownFiles = await listMarkdownFiles(shotDirAbs);
        const resolvedSummary = resolveShotSummaryFileName(shotDirectory, shotId, dirMarkdownFiles);
        const shotFileName = resolvedSummary.fileName;
        const shotFileRelPath = toPosix(
          path.join(CONTENT_ROOT_DIRECTORY, sceneDirectory, groupDirectory, shotDirectory, shotFileName)
        );
        const shotFileAbs = path.join(shotDirAbs, shotFileName);
        const singleShotFileName =
          singleFileShotMode && !resolvedSummary.exists
            ? dirMarkdownFiles.find((file) => SINGLE_FILE_SHOT_PATTERN.test(file) && !file.startsWith("00_"))
            : undefined;

        if (singleShotFileName) {
          const singleRelPath = toPosix(
            path.join(CONTENT_ROOT_DIRECTORY, sceneDirectory, groupDirectory, shotDirectory, singleShotFileName)
          );
          const singleContent = await fs.readFile(path.join(shotDirAbs, singleShotFileName), "utf8");
          const parsed = parseSingleFileShot(singleRelPath, singleContent, shotId);
          const storyboardDocuments = parsed.storyboards.map((sb) => sb.document);
          const assembly = assembleShotVideoPrompt(parsed.document, storyboardDocuments);
          const shotIssues: VerificationIssue[] = [
            ...parsed.document.issues,
            ...assembly.issues,
            ...validateShotDuration(parsed.document, maxShotSeconds)
          ];
          for (const storyboard of parsed.storyboards) shotIssues.push(...storyboard.document.issues);
          shotIssues.push(...validateShotKeyframes(parsed.document, storyboardDocuments));

          const shot: ContentTreeShot = {
            sceneId,
            groupId,
            shotId,
            directoryName: shotDirectory,
            sceneDirectoryName: sceneDirectory,
            groupDirectoryName: groupDirectory,
            shortTitle: shortTitleFromTitle(parsed.document.title),
            directoryRelPath: toPosix(path.join(CONTENT_ROOT_DIRECTORY, sceneDirectory, groupDirectory, shotDirectory)),
            relPath: singleRelPath,
            document: parsed.document,
            storyboards: parsed.storyboards,
            assembly,
            issues: shotIssues
          };
          group.shots.push(shot);
          issues.push(...shotIssues);
          continue;
        }

        if (!resolvedSummary.exists) {
          const expectedSummaryLabel =
            resolvedSummary.bareFileName === resolvedSummary.titledFileName
              ? `「${resolvedSummary.bareFileName}」`
              : `「${resolvedSummary.bareFileName}」或「${resolvedSummary.titledFileName}」`;
          issues.push({
            code: "content-tree-incomplete",
            message: "镜头 " + shotId + " 缺少汇总文件" + expectedSummaryLabel + "。",
            path: toPosix(path.join(CONTENT_ROOT_DIRECTORY, sceneDirectory, groupDirectory, shotDirectory))
          });
        }

        const shotContent = resolvedSummary.exists ? await fs.readFile(shotFileAbs, "utf8") : "";
        const shotDocument = parseShotDocument(shotFileRelPath, shotContent);

        const storyboards: ContentTreeStoryboard[] = [];
        for (const markdownFile of dirMarkdownFiles) {
          const isSummaryFile =
            process.platform === "win32" || process.platform === "darwin"
              ? markdownFile.toLowerCase() === shotFileName.toLowerCase()
              : markdownFile === shotFileName;
          if (isSummaryFile) continue;
          const storyboardRelPath = toPosix(
            path.join(CONTENT_ROOT_DIRECTORY, sceneDirectory, groupDirectory, shotDirectory, markdownFile)
          );
          if (!storyboardIdFromFileName(markdownFile)) {
            issues.push({
              code: "content-identity-invalid",
              message:
                "镜头 " + shotId + " 目录下的文件「" + markdownFile + "」不是分镜文件；分镜文件必须命名为 分镜-01.md 这种形式。",
              path: storyboardRelPath
            });
            continue;
          }
          const storyboardContent = await fs.readFile(path.join(shotDirAbs, markdownFile), "utf8");
          storyboards.push({
            relPath: storyboardRelPath,
            document: parseStoryboardDocument(storyboardRelPath, storyboardContent)
          });
        }

        storyboards.sort((left, right) => left.document.storyboardNumber - right.document.storyboardNumber);
        const storyboardDocuments = storyboards.map((storyboard) => storyboard.document);

        const assembly = assembleShotVideoPrompt(shotDocument, storyboardDocuments);
        const shotIssues: VerificationIssue[] = [
          ...shotDocument.issues,
          ...assembly.issues,
          ...validateShotDuration(shotDocument, maxShotSeconds)
        ];
        for (const storyboard of storyboards) shotIssues.push(...storyboard.document.issues);
        shotIssues.push(...validateShotKeyframes(shotDocument, storyboardDocuments));

        const shot: ContentTreeShot = {
          sceneId,
          groupId,
          shotId,
          directoryName: shotDirectory,
          sceneDirectoryName: sceneDirectory,
          groupDirectoryName: groupDirectory,
          shortTitle: shortTitleFromTitle(shotDocument.title),
          directoryRelPath: toPosix(path.join(CONTENT_ROOT_DIRECTORY, sceneDirectory, groupDirectory, shotDirectory)),
          relPath: shotFileRelPath,
          document: shotDocument,
          storyboards,
          assembly,
          issues: shotIssues
        };
        group.shots.push(shot);
        issues.push(...shotIssues);
      }

      if (singleFileShotMode) {
        for (const markdownFile of await listMarkdownFiles(groupDirAbs)) {
          if (markdownFile === SHOT_GROUP_OVERVIEW_FILE) continue;
          const fileMatched = markdownFile.match(SINGLE_FILE_SHOT_PATTERN);
          if (!fileMatched) continue;
          const singleShotId = `shot-${padNumber(Number(fileMatched[1]), 3)}${(fileMatched[2] ?? "").toLowerCase()}`;
          const singleRelPath = toPosix(
            path.join(CONTENT_ROOT_DIRECTORY, sceneDirectory, groupDirectory, markdownFile)
          );
          if (group.shots.some((existing) => existing.shotId === singleShotId)) {
            issues.push({
              code: "duplicate-shot-id",
              message: "镜头编号 " + singleShotId + " 在内容树里出现了不止一次；镜头编号必须全局唯一。",
              path: singleRelPath
            });
            continue;
          }
          const singleContent = await fs.readFile(path.join(groupDirAbs, markdownFile), "utf8");
          const parsed = parseSingleFileShot(singleRelPath, singleContent, singleShotId);
          const storyboardDocuments = parsed.storyboards.map((sb) => sb.document);
          const assembly = assembleShotVideoPrompt(parsed.document, storyboardDocuments);
          const shotIssues: VerificationIssue[] = [
            ...parsed.document.issues,
            ...assembly.issues,
            ...validateShotDuration(parsed.document, maxShotSeconds)
          ];
          for (const storyboard of parsed.storyboards) shotIssues.push(...storyboard.document.issues);
          shotIssues.push(...validateShotKeyframes(parsed.document, storyboardDocuments));

          const shot: ContentTreeShot = {
            sceneId,
            groupId,
            shotId: singleShotId,
            directoryName: path.basename(markdownFile).replace(/\.md$/iu, ""),
            sceneDirectoryName: sceneDirectory,
            groupDirectoryName: groupDirectory,
            shortTitle: shortTitleFromTitle(parsed.document.title),
            directoryRelPath: toPosix(path.join(CONTENT_ROOT_DIRECTORY, sceneDirectory, groupDirectory)),
            relPath: singleRelPath,
            document: parsed.document,
            storyboards: parsed.storyboards,
            assembly,
            issues: shotIssues
          };
          group.shots.push(shot);
          issues.push(...shotIssues);
        }
      }

      group.shots.sort(
        (left, right) => shotSortKey(left.shotId) - shotSortKey(right.shotId) || left.shotId.localeCompare(right.shotId)
      );

      if (group.shots.length === 0) {
        issues.push({
          code: "content-tree-pending",
          message: "镜头组 " + groupId + " 下还没有镜头目录；补齐镜头后才能继续生成。",
          path: group.directoryRelPath
        });
      }

      scene.groups.push(group);
    }

    scene.groups.sort((left, right) => left.groupId.localeCompare(right.groupId));

    if (scene.groups.length === 0) {
      issues.push({
        code: "content-tree-pending",
        message: "场 " + sceneId + " 下还没有镜头组目录；补齐镜头组后才能继续分镜。",
        path: scene.directoryRelPath
      });
    }

    scenes.push(scene);
  }

  scenes.sort((left, right) => left.sceneId.localeCompare(right.sceneId));
  for (const scene of scenes) {
    for (const group of scene.groups) {
      allGroups.push(group);
      allShots.push(...group.shots);
    }
  }

  const shotIds = new Set<string>();
  for (const shot of allShots) {
    if (shotIds.has(shot.shotId)) {
      issues.push({
        code: "duplicate-shot-id",
        message: "镜头编号 " + shot.shotId + " 在内容树里出现了不止一次；镜头编号必须全局唯一。",
        path: shot.relPath
      });
    }
    shotIds.add(shot.shotId);
  }

  return {
    projectRoot,
    contentRoot,
    shotOverviewRelPath,
    storyboardOverviewRelPath,
    scenes,
    groups: allGroups,
    shots: allShots,
    issues
  };
}
