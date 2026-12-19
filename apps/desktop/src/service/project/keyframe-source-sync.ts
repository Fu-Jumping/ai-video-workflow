// 桌面端单镜关键帧 ↔ 正式分镜底稿双向同步模块：
// - 支持多文件分镜（内容/.../分镜-NN.md）与单文件镜头（内容/.../00_镜头-NNN.md）；
// - 全部正则采用 match / matchAll / 行扫描，严禁 RegExp exec 调用（D13）；
// - 删帧仅清理严格通过路径边界与 realpath 核验的 04_图片提示词/.../*.md 孤立派生文件，绝不触碰 _媒体/ 或 素材记录/；
// - 写回后自动执行 assembleContentTree({ force: false }) 与 syncBaselineAfterDesktopWrite。
import { lstat, readFile, realpath, unlink } from "node:fs/promises";
import path from "node:path";

import {
  assembleContentTree,
  shotReferenceAssets,
  step4FileRelPath,
  type AssembleResult,
} from "ai-video-workflow/lib/content-assemble";
import type { ContentTreeShot, ContentTreeStoryboard } from "ai-video-workflow/lib/content-tree";
import { extractBoundReferenceAssets, stripEntityRefSyntax } from "ai-video-workflow/lib/reference-assets";

import { atomicWriteFile } from "./atomic-write.js";
import { syncBaselineAfterDesktopWrite } from "./external-review-service.js";

const FENCE = "```";
const KEYFRAME_HEADING_RE = /^(#{2,5})\s*关键帧\s*0*(\d{1,3})\s*$/u;
const SECTION_KEYFRAME_RE = /^(#{2,3})\s+.*关键帧.*$/u;
const SECTION_VIDEO_PROMPT_RE = /^(#{2,3})\s+.*视频提示词.*$/u;
const ANY_HEADING_RE = /^(#{1,6})\s+/u;
const FENCE_LINE_RE = /^\s*`{3,}/u;
const VIDEO_PROMPT_LEAD_RE = /^\s*(?:[-*]\s+)?\*{0,2}(?:视频提示词(?:片段)?|本段视频提示词)\*{0,2}\s*[：:]?\s*$/u;
const AVW_BLOCK_START_RE = /^\s*<!--\s*avw:(?:auto|manual):start\b/u;
const NO_KEYFRAME_PLACEHOLDER_RE = /^(?:>\s*)?本段没有单独关键帧[。.]?\s*$/u;

export interface KeyframeSourceSyncResult {
  modifiedSourceRelPaths: string[];
  deletedDerivedRelPaths: string[];
  assembledChangedRelPaths: string[];
  touchedRelPaths: string[];
  writeFailures?: Array<{ relPath: string; message: string }>;
}

function detectEol(content: string): "\r\n" | "\n" {
  return content.includes("\r\n") ? "\r\n" : "\n";
}

function splitLinesLf(content: string): { lines: string[]; eol: "\r\n" | "\n" } {
  const eol = detectEol(content);
  const normalized = content.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
  return { lines: normalized.split("\n"), eol };
}

function joinLinesWithEol(lines: readonly string[], eol: "\r\n" | "\n"): string {
  const cleaned = [...lines];
  while (cleaned.length > 0 && cleaned[cleaned.length - 1]!.trim().length === 0) {
    cleaned.pop();
  }
  return `${cleaned.join(eol)}${eol}`;
}

function collapseBlankLinesAround(lines: readonly string[]): string[] {
  const out: string[] = [];
  let prevBlank = false;
  for (const line of lines) {
    const isBlank = line.trim().length === 0;
    if (isBlank && prevBlank) continue;
    out.push(line);
    prevBlank = isBlank;
  }
  return out;
}

function sanitizeMomentLine(rawMoment: string, keyframeNo: string): string {
  const collapsed = rawMoment.replace(/\s+/gu, " ").trim();
  return collapsed.length > 0 ? collapsed : `关键画面 ${keyframeNo}`;
}

function stripLinterRiskPhrases(text: string): string {
  return stripEntityRefSyntax(text)
    .replace(/\r\n?/gu, " ")
    .replace(/\s+/gu, " ")
    .replace(/参考图中/gu, "画面中")
    .replace(/不在本提示词中/gu, "")
    .replace(/前文所述/gu, "")
    .replace(/切镜不复制/gu, "")
    .replace(/避免[：:][\s\S]*$/u, "")
    .replace(/```+/gu, "")
    .trim();
}

export function buildKeyframeDraftPrompt(input: {
  shot: ContentTreeShot;
  storyboard: ContentTreeStoryboard;
  moment: string;
}): string {
  const refTokens: string[] = [];
  const seen = new Set<string>();
  const addToken = (token: string): void => {
    const trimmed = token.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    refTokens.push(trimmed);
  };
  for (const token of extractBoundReferenceAssets(input.storyboard.document.bodySection, { step: 4, excludeSections: true })) {
    addToken(token.token);
  }
  if (refTokens.length === 0) {
    for (const token of shotReferenceAssets(input.shot)) {
      addToken(token.token);
    }
  }

  const refLead = refTokens.length > 0 ? `主体与环境参照 ${refTokens.join("、")}。` : "";
  const shotSize = stripLinterRiskPhrases(input.storyboard.document.segmentFields.shotSize ?? "");
  const camera = stripLinterRiskPhrases(input.storyboard.document.segmentFields.camera ?? "");
  const action = stripLinterRiskPhrases(input.storyboard.document.segmentFields.action ?? "");
  const shotTitle = stripLinterRiskPhrases(input.shot.document.displayName ?? input.shot.shotId);
  const momentClean = stripLinterRiskPhrases(input.moment);

  const framing = [shotSize, camera].filter((part) => part.length > 0).join("，");
  const coreScene = action.length > 0 ? action : `${shotTitle}的稳定画面定格`;
  const momentClause = momentClean.length > 0 && !coreScene.includes(momentClean) ? `，定格于${momentClean}` : "";

  const body = [
    refLead,
    framing.length > 0 ? `${framing}，` : "",
    coreScene,
    momentClause,
    "。",
  ]
    .join("")
    .replace(/，+/gu, "，")
    .replace(/，。/gu, "。")
    .replace(/。+/gu, "。")
    .trim();

  return `${body}\n避免：画面变形、现代水印。`;
}

function renderKeyframeBlockLines(input: {
  keyframeNo: string;
  segmentNumber: number;
  moment: string;
  draftPrompt: string;
}): string[] {
  const safeMoment = sanitizeMomentLine(input.moment, input.keyframeNo);
  const safePrompt = input.draftPrompt.trim() || "主体稳定站定，环境光线自然。\n避免：画面变形、现代水印。";
  return [
    `#### 关键帧 ${input.keyframeNo}`,
    "",
    `- 对应分镜：分镜 ${input.segmentNumber}`,
    `- 关键时刻：${safeMoment}`,
    "",
    `${FENCE}text`,
    ...safePrompt.replace(/\r\n?/gu, "\n").split("\n"),
    FENCE,
  ];
}

function findMultiFileKeyframeSectionBounds(lines: readonly string[]): { start: number; level: number; end: number } | null {
  let inFence = false;
  let start = -1;
  let level = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (FENCE_LINE_RE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (start < 0) {
      const kfSectionMatch = line.match(SECTION_KEYFRAME_RE);
      if (kfSectionMatch && !KEYFRAME_HEADING_RE.test(line)) {
        start = i;
        level = kfSectionMatch[1]!.length;
      }
      continue;
    }
    const headingMatch = line.match(ANY_HEADING_RE);
    if (headingMatch && headingMatch[1]!.length <= level) {
      return { start, level, end: i };
    }
  }
  return start >= 0 ? { start, level, end: lines.length } : null;
}

function findMultiFileVideoSectionStart(lines: readonly string[]): number {
  let inFence = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (FENCE_LINE_RE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && SECTION_VIDEO_PROMPT_RE.test(line)) {
      return i;
    }
  }
  return -1;
}

export function insertKeyframeIntoMultiFileStoryboard(
  rawContent: string,
  input: { keyframeNo: string; segmentNumber: number; moment: string; draftPrompt: string },
): string {
  const { lines, eol } = splitLinesLf(rawContent);
  const blockLines = renderKeyframeBlockLines(input);
  const bounds = findMultiFileKeyframeSectionBounds(lines);

  if (bounds === null) {
    const insertAt = findMultiFileVideoSectionStart(lines);
    const sectionLines = ["## 二、本段关键帧", "", ...blockLines, ""];
    if (insertAt >= 0) {
      const head = lines.slice(0, insertAt);
      while (head.length > 0 && head[head.length - 1]!.trim().length === 0) head.pop();
      const tail = lines.slice(insertAt);
      return joinLinesWithEol([...head, "", ...sectionLines, ...tail], eol);
    }
    const base = [...lines];
    while (base.length > 0 && base[base.length - 1]!.trim().length === 0) base.pop();
    return joinLinesWithEol([...base, "", ...sectionLines], eol);
  }

  const head = lines.slice(0, bounds.start + 1);
  const existingBody = lines.slice(bounds.start + 1, bounds.end).filter((line) => !NO_KEYFRAME_PLACEHOLDER_RE.test(line.trim()));
  const tail = lines.slice(bounds.end);

  while (existingBody.length > 0 && existingBody[0]!.trim().length === 0) existingBody.shift();
  while (existingBody.length > 0 && existingBody[existingBody.length - 1]!.trim().length === 0) existingBody.pop();

  const mergedBody = existingBody.length > 0
    ? ["", ...existingBody, "", ...blockLines]
    : ["", ...blockLines];
  const mergedTail = tail.length > 0 ? ["", ...tail] : [];
  return joinLinesWithEol(collapseBlankLinesAround([...head, ...mergedBody, ...mergedTail]), eol);
}

export function insertKeyframeIntoSingleFileShot(
  rawContent: string,
  input: { keyframeNo: string; segmentNumber: number; moment: string; draftPrompt: string },
): string {
  const { lines, eol } = splitLinesLf(rawContent);
  const blockLines = renderKeyframeBlockLines(input);
  const targetSegRe = new RegExp(`^(#{2,3})\\s+分镜\\s*0*${input.segmentNumber}(?:[：:_\\s-].*)?$`, "u");

  let inFence = false;
  let segStart = -1;
  let segLevel = 0;
  let segEnd = lines.length;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (FENCE_LINE_RE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (segStart < 0) {
      const m = line.match(targetSegRe);
      if (m) {
        segStart = i;
        segLevel = m[1]!.length;
      }
      continue;
    }
    if (AVW_BLOCK_START_RE.test(line)) {
      segEnd = i;
      break;
    }
    const h = line.match(ANY_HEADING_RE);
    if (h && h[1]!.length <= segLevel && !KEYFRAME_HEADING_RE.test(line)) {
      segEnd = i;
      break;
    }
  }

  if (segStart < 0) {
    throw new Error(`单文件镜头中找不到分镜 ${input.segmentNumber} 段落，无法写入关键帧 ${input.keyframeNo}。`);
  }

  let insertAt = segEnd;
  let inSegFence = false;
  let inKeyframe = false;
  let kfLevel = 0;
  for (let i = segStart + 1; i < segEnd; i += 1) {
    const line = lines[i]!;
    if (FENCE_LINE_RE.test(line)) {
      if (!inKeyframe && !inSegFence) {
        insertAt = i;
        break;
      }
      inSegFence = !inSegFence;
      continue;
    }
    if (inSegFence) continue;
    const kfMatch = line.match(KEYFRAME_HEADING_RE);
    if (kfMatch) {
      inKeyframe = true;
      kfLevel = kfMatch[1]!.length;
      continue;
    }
    if (inKeyframe) {
      const h = line.match(ANY_HEADING_RE);
      if (
        (h && h[1]!.length <= kfLevel)
        || VIDEO_PROMPT_LEAD_RE.test(line)
        || AVW_BLOCK_START_RE.test(line)
      ) {
        inKeyframe = false;
      }
    }
    if (!inKeyframe && VIDEO_PROMPT_LEAD_RE.test(line)) {
      insertAt = i;
      break;
    }
  }

  const head = lines.slice(0, insertAt);
  while (head.length > 0 && head[head.length - 1]!.trim().length === 0) head.pop();
  const tail = lines.slice(insertAt);
  while (tail.length > 0 && tail[0]!.trim().length === 0) tail.shift();

  // 单文件镜头中紧跟关键帧代码块后的裸视频提示词代码块必须带引导行，否则 CLI parseSingleFileShot 会把它吞进关键帧。
  const needsVideoLead = tail.length > 0 && FENCE_LINE_RE.test(tail[0]!);
  const safeTail = needsVideoLead ? ["**视频提示词**：", "", ...tail] : tail;

  const merged = safeTail.length > 0
    ? [...head, "", ...blockLines, "", ...safeTail]
    : [...head, "", ...blockLines];
  return joinLinesWithEol(collapseBlankLinesAround(merged), eol);
}

export function removeKeyframeFromSourceMarkdown(
  rawContent: string,
  targetKeyframeNumber: number,
  options: { isMultiFileStoryboard: boolean },
): { content: string; changed: boolean } {
  const { lines, eol } = splitLinesLf(rawContent);
  const kept: string[] = [];
  let inFence = false;
  let skipping = false;
  let skipLevel = 0;
  let changed = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (FENCE_LINE_RE.test(line)) {
      inFence = !inFence;
      if (!skipping) kept.push(line);
      continue;
    }
    if (!inFence) {
      const kfMatch = line.match(KEYFRAME_HEADING_RE);
      if (skipping) {
        const headingMatch = line.match(ANY_HEADING_RE);
        if (
          (headingMatch && headingMatch[1]!.length <= skipLevel)
          || VIDEO_PROMPT_LEAD_RE.test(line)
          || AVW_BLOCK_START_RE.test(line)
        ) {
          skipping = false;
        } else {
          continue;
        }
      }
      if (kfMatch && Number(kfMatch[2]) === targetKeyframeNumber) {
        skipping = true;
        skipLevel = kfMatch[1]!.length;
        changed = true;
        continue;
      }
    }
    if (!skipping) {
      kept.push(line);
    }
  }

  let nextLines = collapseBlankLinesAround(kept);
  if (changed && options.isMultiFileStoryboard) {
    const bounds = findMultiFileKeyframeSectionBounds(nextLines);
    if (bounds !== null) {
      let bodyHasKfOrPlaceholder = false;
      let bodyInFence = false;
      for (let i = bounds.start + 1; i < bounds.end; i += 1) {
        const line = nextLines[i]!;
        if (FENCE_LINE_RE.test(line)) {
          bodyInFence = !bodyInFence;
          continue;
        }
        if (bodyInFence) continue;
        if (KEYFRAME_HEADING_RE.test(line) || NO_KEYFRAME_PLACEHOLDER_RE.test(line.trim())) {
          bodyHasKfOrPlaceholder = true;
          break;
        }
      }
      if (!bodyHasKfOrPlaceholder) {
        const head = nextLines.slice(0, bounds.start + 1);
        const tail = nextLines.slice(bounds.end);
        const existingExtra = nextLines
          .slice(bounds.start + 1, bounds.end)
          .filter((line) => line.trim().length > 0);
        const sectionBody = existingExtra.length > 0
          ? ["", ...existingExtra, "", "本段没有单独关键帧。"]
          : ["", "本段没有单独关键帧。"];
        const tailWithGap = tail.length > 0 ? ["", ...tail] : [];
        nextLines = collapseBlankLinesAround([...head, ...sectionBody, ...tailWithGap]);
      }
    }
  }

  return {
    content: joinLinesWithEol(nextLines, eol),
    changed,
  };
}

function isInsideDirectory(parentDir: string, candidatePath: string): boolean {
  const rel = path.relative(parentDir, candidatePath);
  return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * 仅安全删除位于 projectRoot/04_图片提示词/ 内、扩展名为 .md、且绝不包含 _媒体 或 素材记录 的孤立派生文件。
 * 任何越界或符号链接一律拒绝；文件不存在静默返回 false。
 */
export async function removeOrphanStep4PromptFile(projectRoot: string, relPath: string): Promise<boolean> {
  const normalized = relPath.replace(/\\/gu, "/").trim().replace(/^\.\/+/u, "");
  if (!normalized || normalized.startsWith("/") || /^[A-Za-z]:/u.test(normalized)) {
    throw new Error(`拒绝删除非相对路径文件：${relPath}`);
  }
  const segments = normalized.split("/").filter((part) => part.length > 0);
  if (segments.length < 2 || segments[0] !== "04_图片提示词") {
    throw new Error(`拒绝删除非 04_图片提示词/ 目录下的文件：${relPath}`);
  }
  if (segments.some((seg) => seg === "." || seg === ".." || seg === "_媒体" || seg === "素材记录")) {
    throw new Error(`拒绝删除包含受保护或越界路径段的文件：${relPath}`);
  }
  const fileName = segments[segments.length - 1]!;
  if (!fileName.toLowerCase().endsWith(".md")) {
    throw new Error(`拒绝删除非 .md 派生文件：${relPath}`);
  }

  const resolvedRoot = path.resolve(projectRoot);
  const realRoot = await realpath(resolvedRoot).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw error;
  });
  if (realRoot === null) return false;

  const step4RootAbs = path.resolve(resolvedRoot, "04_图片提示词");
  const targetAbs = path.resolve(resolvedRoot, ...segments);
  if (!isInsideDirectory(step4RootAbs, targetAbs)) {
    throw new Error(`派生提示词路径越出 04_图片提示词/ 边界：${relPath}`);
  }

  let currentAbs = resolvedRoot;
  for (let i = 0; i < segments.length - 1; i += 1) {
    currentAbs = path.join(currentAbs, segments[i]!);
    const dirStat = await lstat(currentAbs).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
      throw error;
    });
    if (dirStat === null) return false;
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error(`拒绝删除经过符号链接或非普通目录的文件：${relPath}`);
    }
  }

  const targetStat = await lstat(targetAbs).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw error;
  });
  if (targetStat === null) return false;
  if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
    throw new Error(`拒绝删除符号链接或非普通文件：${relPath}`);
  }

  const realStep4Root = await realpath(step4RootAbs);
  const realTarget = await realpath(targetAbs);
  if (!isInsideDirectory(realRoot, realStep4Root) || !isInsideDirectory(realStep4Root, realTarget)) {
    throw new Error(`派生提示词真实路径越出 04_图片提示词/ 边界：${relPath}`);
  }
  const realRelSegments = path.relative(realStep4Root, realTarget).split(/[\\/]+/u).filter((part) => part.length > 0);
  if (
    realRelSegments.length === 0
    || realRelSegments.some((seg) => seg === "." || seg === ".." || seg === "_媒体" || seg === "素材记录")
  ) {
    throw new Error(`拒绝删除真实路径包含受保护或越界目录段的文件：${relPath}`);
  }
  if (path.extname(realTarget).toLowerCase() !== ".md") {
    throw new Error(`拒绝删除非 .md 派生文件：${relPath}`);
  }

  await unlink(realTarget);
  return true;
}

function normalizeRelPathKey(relPath: string): string {
  return relPath.replace(/\\/gu, "/").trim().replace(/^\.\/+/u, "");
}

export function filterAssembledTouchedPaths(input: {
  modifiedSourceRelPaths: readonly string[];
  deletedDerivedRelPaths: readonly string[];
  assembleResult: Pick<AssembleResult, "changes" | "issues" | "writeFailures">;
}): {
  assembledChangedRelPaths: string[];
  touchedRelPaths: string[];
  writeFailures: Array<{ relPath: string; message: string }>;
} {
  const writeFailures = (input.assembleResult.writeFailures ?? []).map((failure) => ({
    relPath: failure.relPath,
    message: failure.message,
  }));
  const failedSet = new Set(writeFailures.map((failure) => normalizeRelPathKey(failure.relPath)));
  const manualDriftSet = new Set(
    (input.assembleResult.issues ?? [])
      .filter((issue) => issue.code === "content-summary-manual-drift" && typeof issue.path === "string" && issue.path.length > 0)
      .map((issue) => normalizeRelPathKey(issue.path!)),
  );
  const assembledChangedRelPaths = input.assembleResult.changes
    .filter(
      (change) =>
        change.kind !== "unchanged"
        && !failedSet.has(normalizeRelPathKey(change.relPath))
        && !manualDriftSet.has(normalizeRelPathKey(change.relPath)),
    )
    .map((change) => change.relPath);
  const touchedRelPaths = [...new Set([
    ...input.modifiedSourceRelPaths,
    ...input.deletedDerivedRelPaths,
    ...assembledChangedRelPaths,
  ])].filter((relPath) => !failedSet.has(normalizeRelPathKey(relPath)));
  return {
    assembledChangedRelPaths,
    touchedRelPaths,
    writeFailures,
  };
}

async function syncAfterSourceMutationUnlocked(
  projectRoot: string,
  modifiedSourceRelPaths: readonly string[],
  deletedDerivedRelPaths: readonly string[],
): Promise<KeyframeSourceSyncResult> {
  const assembleResult = await assembleContentTree(projectRoot, { force: false });
  const filtered = filterAssembledTouchedPaths({
    modifiedSourceRelPaths,
    deletedDerivedRelPaths,
    assembleResult,
  });
  if (filtered.touchedRelPaths.length > 0) {
    await syncBaselineAfterDesktopWrite(projectRoot, filtered.touchedRelPaths);
  }
  return {
    modifiedSourceRelPaths: [...modifiedSourceRelPaths],
    deletedDerivedRelPaths: [...deletedDerivedRelPaths],
    assembledChangedRelPaths: filtered.assembledChangedRelPaths,
    touchedRelPaths: filtered.touchedRelPaths,
    ...(filtered.writeFailures.length > 0 ? { writeFailures: filtered.writeFailures } : {}),
  };
}

export async function addKeyframeToSourceUnlocked(input: {
  projectRoot: string;
  shot: ContentTreeShot;
  storyboard: ContentTreeStoryboard;
  keyframeNo: string;
  segmentNumber: number;
  moment: string;
}): Promise<KeyframeSourceSyncResult> {
  const isSingleFile =
    input.shot.document.isSingleFile === true || input.storyboard.relPath === input.shot.relPath;
  const sourceRelPath = isSingleFile ? input.shot.relPath : input.storyboard.relPath;
  const sourceAbs = path.join(input.projectRoot, sourceRelPath);
  const raw = await readFile(sourceAbs, "utf8");
  const draftPrompt = buildKeyframeDraftPrompt({
    shot: input.shot,
    storyboard: input.storyboard,
    moment: input.moment,
  });
  const updated = isSingleFile
    ? insertKeyframeIntoSingleFileShot(raw, {
        keyframeNo: input.keyframeNo,
        segmentNumber: input.segmentNumber,
        moment: input.moment,
        draftPrompt,
      })
    : insertKeyframeIntoMultiFileStoryboard(raw, {
        keyframeNo: input.keyframeNo,
        segmentNumber: input.segmentNumber,
        moment: input.moment,
        draftPrompt,
      });
  await atomicWriteFile(sourceAbs, updated, { allowedRoot: input.projectRoot });
  return syncAfterSourceMutationUnlocked(input.projectRoot, [sourceRelPath], []);
}

export async function removeKeyframesFromSourceUnlocked(input: {
  projectRoot: string;
  shot: ContentTreeShot;
  keyframeIds: readonly string[];
}): Promise<KeyframeSourceSyncResult> {
  const targetNumbers = new Set(
    input.keyframeIds
      .map((id) => Number(id.replace(/^keyframe-/iu, "")))
      .filter((num) => Number.isInteger(num) && num > 0),
  );
  if (targetNumbers.size === 0) {
    return {
      modifiedSourceRelPaths: [],
      deletedDerivedRelPaths: [],
      assembledChangedRelPaths: [],
      touchedRelPaths: [],
    };
  }

  const candidateRelPaths = [...new Set([
    input.shot.relPath,
    ...input.shot.storyboards.map((sb) => sb.relPath),
  ])];
  const modifiedSourceRelPaths: string[] = [];

  for (const relPath of candidateRelPaths) {
    const isMultiFileStoryboard = relPath !== input.shot.relPath;
    const absPath = path.join(input.projectRoot, relPath);
    const raw = await readFile(absPath, "utf8").catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
      throw error;
    });
    if (raw === null) continue;
    let current = raw;
    let anyChanged = false;
    for (const num of targetNumbers) {
      const removed = removeKeyframeFromSourceMarkdown(current, num, { isMultiFileStoryboard });
      if (removed.changed) {
        current = removed.content;
        anyChanged = true;
      }
    }
    if (anyChanged) {
      await atomicWriteFile(absPath, current, { allowedRoot: input.projectRoot });
      modifiedSourceRelPaths.push(relPath);
    }
  }

  const deletedDerivedRelPaths: string[] = [];
  for (const keyframeId of input.keyframeIds) {
    const derivedRel = step4FileRelPath(input.shot, keyframeId);
    const deleted = await removeOrphanStep4PromptFile(input.projectRoot, derivedRel);
    if (deleted) {
      deletedDerivedRelPaths.push(derivedRel);
    }
  }

  return syncAfterSourceMutationUnlocked(input.projectRoot, modifiedSourceRelPaths, deletedDerivedRelPaths);
}
