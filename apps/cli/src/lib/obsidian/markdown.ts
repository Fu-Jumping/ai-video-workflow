import fs from "node:fs";
import path from "node:path";

import { CONTENT_ROOT_DIRECTORY, STEP_DIR_BY_NUMBER } from "../constants.js";
import { formatReferenceAssets, safeDecodeUriPath } from "../reference-assets.js";
import { shotGroupDirectoryName } from "../shot-graph.js";
import { sanitizeVaultFileName, sanitizeWikiLinkAlias, toVaultPath } from "./paths.js";
import { obsidianProperties, obsidianPropertyValues } from "./properties.js";
import { singleShotPagePath, stageReviewDirectory, stageReviewPath, stepDisplayDirectory } from "./routes.js";
import type { ObsidianSourceFile } from "./types.js";

const stepNames: Record<number, string> = {
  0: "前期研究",
  1: "概念策划",
  2: "世界设定",
  3: "分镜与镜头",
  4: "关键帧生成",
  5: "视频生成",
  6: "执行计划",
  7: "发布物料"
};

const stepTags: Record<number, string> = {
  0: "ai-video/step/00-research",
  1: "ai-video/step/01-concept",
  2: "ai-video/step/02-setting",
  3: "ai-video/step/03-storyboard",
  4: "ai-video/step/04-image-prompt",
  5: "ai-video/step/05-video-prompt",
  6: "ai-video/step/06-execution",
  7: "ai-video/step/07-publish"
};

type StageGroup = keyof typeof obsidianPropertyValues.stageGroup;
type ReviewStatus = keyof typeof obsidianPropertyValues.reviewStatus;
type ExecutionStatus = keyof typeof obsidianPropertyValues.executionStatus;

const stageGroups: Record<number, StageGroup> = {
  0: "research",
  1: "foundation",
  2: "foundation",
  3: "shot-review",
  4: "prompt-production",
  5: "prompt-production",
  6: "execution",
  7: "publish"
};

export function stepFolderName(step: number): string {
  return stepDisplayDirectory(step);
}

export function generatedFileName(sourceFile: ObsidianSourceFile): string {
  if (sourceFile.shotId) {
    const suffixByKind: Partial<Record<typeof sourceFile.sourceKind, string>> = {
      storyboard: "分镜脚本",
      "image-prompt": "图片提示词",
      "video-prompt": "视频提示词"
    };
    const suffix = suffixByKind[sourceFile.sourceKind];
    if (suffix) {
      return `${sanitizeVaultFileName(`${sourceFile.title} - ${suffix}`)}.md`;
    }
  }
  return `${sanitizeVaultFileName(sourceFile.title)}.md`;
}

export function workflowVaultPath(sourceFile: ObsidianSourceFile): string {
  // 03_分镜与镜头/、02_世界设定/ 与 05_视频生成/_衔接帧/ 按原目录结构投影到 01_阶段审核/ 下：
  // 保留相对子路径可避免同名实体、镜头/分镜或 _衔接帧/*.md 文件撞名，并维持树内相对链接有效。
  const step2Dir = STEP_DIR_BY_NUMBER[2];
  const transitionDir = `${STEP_DIR_BY_NUMBER[5]}/_衔接帧`;
  if (
    sourceFile.sourcePath === CONTENT_ROOT_DIRECTORY ||
    sourceFile.sourcePath.startsWith(`${CONTENT_ROOT_DIRECTORY}/`) ||
    sourceFile.sourcePath === step2Dir ||
    sourceFile.sourcePath.startsWith(`${step2Dir}/`) ||
    sourceFile.sourcePath === transitionDir ||
    sourceFile.sourcePath.startsWith(`${transitionDir}/`)
  ) {
    return toVaultPath(path.posix.join(stageReviewDirectory, sourceFile.sourcePath));
  }
  const groupDirectory = sourceFile.shotGroupId ? shotGroupDirectoryName(sourceFile.shotGroupId) : undefined;
  return toVaultPath(path.posix.join(stageReviewPath(sourceFile.step), ...(groupDirectory ? [groupDirectory] : []), generatedFileName(sourceFile)));
}

export function wikiLinkTargetForVaultPath(vaultPath: string): string {
  return vaultPath.endsWith(".md") ? vaultPath.slice(0, -3) : vaultPath;
}

function shotOrder(shotId: string | undefined): number | undefined {
  const match = shotId?.match(/(\d+)[a-z]?$/iu);
  return match ? Number.parseInt(match[1], 10) : undefined;
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

function noteTitle(sourceFile: ObsidianSourceFile): string {
  return sourceFile.headingTitle?.trim() || sourceFile.title;
}

function shotDisplayName(sourceFile: ObsidianSourceFile, sourceFiles: ObsidianSourceFile[] = [sourceFile]): string {
  if (!sourceFile.shotId) {
    return noteTitle(sourceFile);
  }
  const shotFiles = sourceFiles.filter((file) => file.shotId === sourceFile.shotId);
  const storyboard = shotFiles.find((file) => file.sourceKind === "storyboard");
  const title = storyboard?.headingTitle ?? storyboard?.title ?? sourceFile.headingTitle ?? sourceFile.title;
  return title?.trim() || sourceFile.shotId;
}

function shotIndexLink(sourceFile: ObsidianSourceFile, sourceFiles: ObsidianSourceFile[] = [sourceFile]): string | undefined {
  if (!sourceFile.shotId) {
    return undefined;
  }
  return `[[${singleShotPagePath(sourceFile.shotId)}|${shotDisplayName(sourceFile, sourceFiles)}]]`;
}

function reviewStatus(sourceFile: ObsidianSourceFile): ReviewStatus {
  if (sourceFile.step === 7) {
    return "publish-review";
  }
  if (sourceFile.step >= 6) {
    return "execution-review";
  }
  if (sourceFile.step >= 3) {
    return "shot-review";
  }
  return "reference";
}

function executionStatus(sourceFile: ObsidianSourceFile): ExecutionStatus {
  if (sourceFile.step === 7) {
    return "ready-for-publish";
  }
  if (sourceFile.step >= 6) {
    return "ready-for-execution";
  }
  if (sourceFile.step >= 4) {
    return "prompt-ready";
  }
  return "not-applicable";
}

function stripFrontmatter(content: string): string {
  const normalized = content.replace(/^\uFEFF/u, "").replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return normalized;
  }
  const closeMatch = normalized.slice(4).match(/\n---(?:\n|$)/u);
  if (!closeMatch || closeMatch.index === undefined) {
    return normalized;
  }
  const afterClose = 4 + closeMatch.index + closeMatch[0].length;
  return normalized.slice(afterClose);
}

function normalizeSourcePath(value: string): string {
  return path.posix.normalize(value.replace(/\\/g, "/")).replace(/^\.\//, "");
}

export function splitMarkdownLinkDestinationAndAnchor(rawTarget: string): { pathPart: string; anchor: string } {
  const trimmed = rawTarget.trim();
  let dest = trimmed;
  if (dest.startsWith("<")) {
    const closeIndex = dest.indexOf(">");
    dest = closeIndex > 1 ? dest.slice(1, closeIndex).trim() : dest.slice(1).trim();
  } else {
    dest = dest
      .replace(/\s+(?:"(?:\\.|[^"\r\n])*"|'(?:\\.|[^'\r\n])*'|\((?:\\.|[^()\r\n])*\))\s*$/u, "")
      .trim();
  }
  const hashIndex = dest.indexOf("#");
  const beforeHash = hashIndex === -1 ? dest : dest.slice(0, hashIndex);
  const anchor = hashIndex === -1 ? "" : dest.slice(hashIndex);
  const pathPart = beforeHash.split("?", 1)[0]?.trim() ?? "";
  return { pathPart, anchor };
}

function isRelativeProjectTargetPath(target: string): boolean {
  return (
    target.length > 0 &&
    !target.startsWith("#") &&
    !target.startsWith("/") &&
    !target.includes("\\") &&
    !/^[a-z][a-z0-9+.-]*:/i.test(target)
  );
}

function isRewritableSourceMarkdownTarget(target: string): boolean {
  return isRelativeProjectTargetPath(target) && target.endsWith(".md");
}

function isVaultCheckedRelativeTarget(target: string): boolean {
  if (!isRelativeProjectTargetPath(target)) {
    return false;
  }
  const ext = path.posix.extname(target).toLowerCase();
  return ext === ".md" || ext === ".canvas" || ext === ".base";
}

function formatSafeInlineCode(value: string): string {
  let maxRun = 0;
  let currentRun = 0;
  for (let i = 0; i < value.length; i += 1) {
    if (value[i] === "`") {
      currentRun += 1;
      if (currentRun > maxRun) {
        maxRun = currentRun;
      }
    } else {
      currentRun = 0;
    }
  }
  const delimiter = "`".repeat(maxRun + 1);
  const needsPadding =
    value.startsWith("`") ||
    value.endsWith("`") ||
    (value.trim().length > 0 && (value.startsWith(" ") || value.endsWith(" ")));
  const content = needsPadding ? ` ${value} ` : value;
  return `${delimiter}${content}${delimiter}`;
}

function updateCodeFenceState(
  line: string,
  current: { char: "`" | "~"; len: number } | null
): { next: { char: "`" | "~"; len: number } | null; isFenceLine: boolean } {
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

function mapOutsideInlineCode(line: string, transform: (segment: string) => string): string {
  let result = "";
  let segStart = 0;
  let i = 0;
  while (i < line.length) {
    // CommonMark §6.1: outside code spans, backslash escapes backticks and backslashes.
    if (line[i] === "\\" && i + 1 < line.length && (line[i + 1] === "\\" || line[i + 1] === "`")) {
      i += 2;
      continue;
    }
    if (line[i] !== "`") {
      i += 1;
      continue;
    }
    const openStart = i;
    while (i < line.length && line[i] === "`") {
      i += 1;
    }
    const runLen = i - openStart;
    // Inside code spans backslashes are literal; find an exact run of `runLen` backticks.
    let search = i;
    let closeEnd = -1;
    while (search < line.length) {
      if (line[search] !== "`") {
        search += 1;
        continue;
      }
      const closeStart = search;
      while (search < line.length && line[search] === "`") {
        search += 1;
      }
      if (search - closeStart === runLen) {
        closeEnd = search;
        break;
      }
    }
    if (closeEnd !== -1) {
      if (openStart > segStart) {
        result += transform(line.slice(segStart, openStart));
      }
      result += line.slice(openStart, closeEnd);
      i = closeEnd;
      segStart = closeEnd;
    }
  }
  if (segStart < line.length) {
    result += transform(line.slice(segStart));
  }
  return result;
}

/**
 * 按 CommonMark 规则剥离文本中任意反引号长度（1 个、2 个、3 个…）的行内代码片段，
 * 供 Obsidian 投影校验器避免将双反引号代码内的示例路径或链接误判为正文链接。
 */
export function stripInlineCodeSpans(text: string): string {
  return text
    .split(/\r?\n/u)
    .map((line) => {
      let result = "";
      let segStart = 0;
      let i = 0;
      while (i < line.length) {
        if (line[i] === "\\" && i + 1 < line.length && (line[i + 1] === "\\" || line[i + 1] === "`")) {
          i += 2;
          continue;
        }
        if (line[i] !== "`") {
          i += 1;
          continue;
        }
        const openStart = i;
        while (i < line.length && line[i] === "`") {
          i += 1;
        }
        const runLen = i - openStart;
        let search = i;
        let closeEnd = -1;
        while (search < line.length) {
          if (line[search] !== "`") {
            search += 1;
            continue;
          }
          const closeStart = search;
          while (search < line.length && line[search] === "`") {
            search += 1;
          }
          if (search - closeStart === runLen) {
            closeEnd = search;
            break;
          }
        }
        if (closeEnd !== -1) {
          if (openStart > segStart) {
            result += line.slice(segStart, openStart);
          }
          i = closeEnd;
          segStart = closeEnd;
        }
      }
      if (segStart < line.length) {
        result += line.slice(segStart);
      }
      return result;
    })
    .join("\n");
}

function findStrictMarkdownLinkCloseParen(segment: string, openParenIndex: number): number {
  let i = openParenIndex + 1;
  const len = segment.length;
  while (i < len && (segment[i] === " " || segment[i] === "\t")) {
    i += 1;
  }
  if (i >= len || segment[i] === "\r" || segment[i] === "\n") {
    return -1;
  }

  let hasDestination = false;
  if (segment[i] === "<") {
    i += 1;
    const destStart = i;
    while (i < len) {
      const ch = segment[i]!;
      if (ch === "\r" || ch === "\n" || ch === "<") {
        return -1;
      }
      if (ch === "\\" && i + 1 < len) {
        i += 2;
        continue;
      }
      if (ch === ">") {
        hasDestination = i > destStart;
        i += 1;
        break;
      }
      i += 1;
    }
    if (!hasDestination) {
      return -1;
    }
  } else {
    let parenDepth = 0;
    const destStart = i;
    while (i < len) {
      const ch = segment[i]!;
      if (ch === "\r" || ch === "\n") {
        return -1;
      }
      if (ch === "\\" && i + 1 < len) {
        i += 2;
        continue;
      }
      if (ch === "(") {
        parenDepth += 1;
        i += 1;
        continue;
      }
      if (ch === ")") {
        if (parenDepth === 0) {
          hasDestination = i > destStart;
          return hasDestination ? i : -1;
        }
        parenDepth -= 1;
        i += 1;
        continue;
      }
      if ((ch === " " || ch === "\t") && parenDepth === 0) {
        hasDestination = i > destStart;
        break;
      }
      i += 1;
    }
    if (!hasDestination || parenDepth !== 0) {
      return -1;
    }
  }

  const wsStart = i;
  while (i < len && (segment[i] === " " || segment[i] === "\t")) {
    i += 1;
  }
  if (i < len && segment[i] === ")") {
    return i;
  }
  if (i === wsStart || i >= len) {
    return -1;
  }

  const openQuote = segment[i]!;
  const closeQuote = openQuote === '"' ? '"' : openQuote === "'" ? "'" : openQuote === "(" ? ")" : null;
  if (!closeQuote) {
    return -1;
  }
  i += 1;
  let closedTitle = false;
  while (i < len) {
    const ch = segment[i]!;
    if (ch === "\r" || ch === "\n") {
      return -1;
    }
    if (ch === "\\" && i + 1 < len) {
      i += 2;
      continue;
    }
    if (openQuote === "(" && ch === "(") {
      return -1;
    }
    if (ch === closeQuote) {
      closedTitle = true;
      i += 1;
      break;
    }
    i += 1;
  }
  if (!closedTitle) {
    return -1;
  }
  while (i < len && (segment[i] === " " || segment[i] === "\t")) {
    i += 1;
  }
  return i < len && segment[i] === ")" ? i : -1;
}

function findBalancedLinkCloseParen(segment: string, openParenIndex: number): number {
  const strictClose = findStrictMarkdownLinkCloseParen(segment, openParenIndex);
  if (strictClose !== -1) {
    return strictClose;
  }
  // Fallback for unescaped spaces in bare destinations (while keeping balanced parentheses on the same line).
  let parenDepth = 0;
  for (let i = openParenIndex + 1; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (ch === "\r" || ch === "\n") {
      return -1;
    }
    if (ch === "\\" && i + 1 < segment.length) {
      i += 1;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      continue;
    }
    if (ch === ")") {
      if (parenDepth === 0) {
        return i > openParenIndex + 1 ? i : -1;
      }
      parenDepth -= 1;
    }
  }
  return -1;
}

export function extractMarkdownLinkTargets(segment: string): string[] {
  const targets: string[] = [];
  rewriteMarkdownLinksInSegment(segment, (fullMatch, isImage, _label, rawTarget) => {
    if (!isImage) {
      targets.push(rawTarget);
    }
    return fullMatch;
  });
  return targets;
}

function rewriteMarkdownLinksInSegment(
  segment: string,
  replacer: (fullMatch: string, isImage: boolean, label: string, rawTarget: string) => string
): string {
  let result = "";
  let i = 0;
  const len = segment.length;
  while (i < len) {
    const ch = segment[i]!;
    if (ch === "\\" && i + 1 < len) {
      result += segment.slice(i, i + 2);
      i += 2;
      continue;
    }
    const isImage = ch === "!" && i + 1 < len && segment[i + 1] === "[";
    if (ch !== "[" && !isImage) {
      result += ch;
      i += 1;
      continue;
    }
    const bracketStart = isImage ? i + 1 : i;
    if (bracketStart + 1 < len && segment[bracketStart + 1] === "[") {
      result += segment.slice(i, bracketStart + 2);
      i = bracketStart + 2;
      continue;
    }
    let labelEnd = -1;
    for (let j = bracketStart + 1; j < len; j += 1) {
      const c = segment[j]!;
      if (c === "\r" || c === "\n" || c === "[") {
        break;
      }
      if (c === "\\" && j + 1 < len) {
        j += 1;
        continue;
      }
      if (c === "]") {
        labelEnd = j;
        break;
      }
    }
    if (labelEnd > bracketStart + 1 && labelEnd + 1 < len && segment[labelEnd + 1] === "(") {
      const closeParen = findBalancedLinkCloseParen(segment, labelEnd + 1);
      if (closeParen !== -1) {
        const fullMatch = segment.slice(i, closeParen + 1);
        const label = segment.slice(bracketStart + 1, labelEnd);
        const rawTarget = segment.slice(labelEnd + 2, closeParen);
        result += replacer(fullMatch, isImage, label, rawTarget);
        i = closeParen + 1;
        continue;
      }
    }
    result += ch;
    i += 1;
  }
  return result;
}

function createProjectFileExistsChecker(projectRoot?: string): ((relPosixPath: string) => boolean) | undefined {
  if (!projectRoot) {
    return undefined;
  }
  const resolvedRoot = path.resolve(projectRoot);
  let realRoot = resolvedRoot;
  try {
    realRoot = fs.realpathSync(resolvedRoot);
  } catch {
    realRoot = resolvedRoot;
  }
  const normRoot = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
  const cache = new Map<string, boolean>();
  return (relPosixPath: string): boolean => {
    const cached = cache.get(relPosixPath);
    if (cached !== undefined) {
      return cached;
    }
    if (
      !relPosixPath ||
      relPosixPath === "." ||
      relPosixPath === ".." ||
      relPosixPath.startsWith("../") ||
      relPosixPath.startsWith("/") ||
      relPosixPath.includes("\\") ||
      relPosixPath.includes("\0") ||
      /^[A-Za-z]:/u.test(relPosixPath)
    ) {
      cache.set(relPosixPath, false);
      return false;
    }
    const segments = relPosixPath.split("/");
    if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
      cache.set(relPosixPath, false);
      return false;
    }
    const firstSegment = segments[0]?.toLowerCase() ?? "";
    if (firstSegment === "_views" || firstSegment === ".obsidian") {
      cache.set(relPosixPath, false);
      return false;
    }
    try {
      // Walk every intermediate segment and final file with lstatSync to block directory/file symlinks.
      let cursor = resolvedRoot;
      let finalStat: fs.Stats | null = null;
      for (const segment of segments) {
        cursor = path.join(cursor, segment);
        const segStat = fs.lstatSync(cursor);
        if (segStat.isSymbolicLink()) {
          cache.set(relPosixPath, false);
          return false;
        }
        finalStat = segStat;
      }
      if (!finalStat || !finalStat.isFile()) {
        cache.set(relPosixPath, false);
        return false;
      }
      const realAbs = fs.realpathSync(cursor);
      const normAbs = process.platform === "win32" ? realAbs.toLowerCase() : realAbs;
      const rel = path.relative(normRoot, normAbs);
      const inside = Boolean(rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
      if (!inside) {
        cache.set(relPosixPath, false);
        return false;
      }
      const realFirstSegment = rel.split(path.sep)[0]?.toLowerCase() ?? "";
      if (realFirstSegment === "_views" || realFirstSegment === ".obsidian") {
        cache.set(relPosixPath, false);
        return false;
      }
      cache.set(relPosixPath, true);
      return true;
    } catch {
      cache.set(relPosixPath, false);
      return false;
    }
  };
}

function rewriteEntityReferenceLinks(
  content: string,
  entityTargets?: ReadonlyMap<string, string>
): string {
  const entityRefPattern = /\[@((?:\\.|\[[^\[\]\r\n]*\]|[^\\\[\]\r\n])+)\]\(ref:([A-Za-z0-9_-]+)\)/gu;
  return content.replace(entityRefPattern, (_full, rawDisplayName: string, entityId: string) => {
    const cleanName = rawDisplayName.startsWith("@") ? rawDisplayName.slice(1) : rawDisplayName;
    const label = `@${cleanName}`;
    const target = entityTargets?.get(entityId);
    return target ? `[[${target}|${sanitizeWikiLinkAlias(label)}]]` : label;
  });
}

function rewriteSourceMarkdownLinks(
  content: string,
  sourceFile: ObsidianSourceFile,
  sourceFiles: ObsidianSourceFile[],
  entityTargets?: ReadonlyMap<string, string>,
  projectRoot?: string
): string {
  const sourcePathToVaultPath = new Map(sourceFiles.map((file) => [normalizeSourcePath(file.sourcePath), workflowVaultPath(file)]));
  const sourceDir = path.posix.dirname(normalizeSourcePath(sourceFile.sourcePath));
  const projectFileExists = createProjectFileExistsChecker(projectRoot);
  const wikiLinkPattern = /(!?)\[\[([^\]\r\n]+)\]\]/g;

  const rewriteProjectedTarget = (target: string): string | undefined => {
    const { pathPart, anchor } = splitMarkdownLinkDestinationAndAnchor(target);
    const decodedPathPart = safeDecodeUriPath(pathPart);
    if (!isRewritableSourceMarkdownTarget(decodedPathPart)) {
      return undefined;
    }
    const resolvedSourcePath = normalizeSourcePath(path.posix.join(sourceDir, decodedPathPart));
    if (resolvedSourcePath === ".." || resolvedSourcePath.startsWith("../")) {
      return undefined;
    }
    const vaultPath = sourcePathToVaultPath.get(resolvedSourcePath);
    return vaultPath ? `${wikiLinkTargetForVaultPath(vaultPath)}${anchor}` : undefined;
  };

  const resolveExistingUnprojectedProjectTarget = (target: string): string | undefined => {
    if (!projectFileExists) {
      return undefined;
    }
    const { pathPart, anchor } = splitMarkdownLinkDestinationAndAnchor(target);
    const decodedPathPart = safeDecodeUriPath(pathPart);
    if (!isVaultCheckedRelativeTarget(decodedPathPart) && !isVaultCheckedRelativeTarget(pathPart)) {
      return undefined;
    }
    const candidates: string[] = [];
    if (isVaultCheckedRelativeTarget(decodedPathPart)) {
      candidates.push(normalizeSourcePath(path.posix.join(sourceDir, decodedPathPart)));
    }
    if (pathPart !== decodedPathPart && isVaultCheckedRelativeTarget(pathPart)) {
      candidates.push(normalizeSourcePath(path.posix.join(sourceDir, pathPart)));
    }
    for (const candidate of candidates) {
      if (candidate === ".." || candidate.startsWith("../") || sourcePathToVaultPath.has(candidate)) {
        continue;
      }
      if (projectFileExists(candidate)) {
        return `${candidate}${anchor}`;
      }
    }
    return undefined;
  };

  const transformSegment = (segment: string): string => {
    const withWikiLinks = segment.replace(wikiLinkPattern, (match, embedPrefix: string, rawTarget: string) => {
      const pipeIndex = rawTarget.indexOf("|");
      const target = (pipeIndex === -1 ? rawTarget : rawTarget.slice(0, pipeIndex)).trim();
      const alias = pipeIndex === -1 ? undefined : rawTarget.slice(pipeIndex + 1);
      const rewrittenTarget = rewriteProjectedTarget(target);
      if (rewrittenTarget) {
        return `${embedPrefix}[[${rewrittenTarget}${alias ? `|${alias}` : ""}]]`;
      }
      const existingUnprojected = resolveExistingUnprojectedProjectTarget(target);
      if (existingUnprojected) {
        const cleanLabel = alias?.trim();
        return cleanLabel
          ? `${cleanLabel}（项目内文件：${formatSafeInlineCode(existingUnprojected)}）`
          : `项目内文件：${formatSafeInlineCode(existingUnprojected)}`;
      }
      return match;
    });

    const withMarkdownLinks = rewriteMarkdownLinksInSegment(
      withWikiLinks,
      (match, isImage, label, rawTarget) => {
        if (isImage) {
          return match;
        }
        const rewrittenTarget = rewriteProjectedTarget(rawTarget);
        if (rewrittenTarget) {
          return `[[${rewrittenTarget}|${sanitizeWikiLinkAlias(label)}]]`;
        }
        const existingUnprojected = resolveExistingUnprojectedProjectTarget(rawTarget);
        if (existingUnprojected) {
          return `${label}（项目内文件：${formatSafeInlineCode(existingUnprojected)}）`;
        }
        return match;
      }
    );

    return rewriteEntityReferenceLinks(withMarkdownLinks, entityTargets);
  };

  let fence: { char: "`" | "~"; len: number } | null = null;
  return content
    .split("\n")
    .map((line) => {
      const updated = updateCodeFenceState(line, fence);
      const wasInFence = fence !== null;
      fence = updated.next;
      if (updated.isFenceLine || wasInFence) {
        return line;
      }
      return mapOutsideInlineCode(line, transformSegment);
    })
    .join("\n");
}

function renderTags(sourceFile: ObsidianSourceFile): string[] {
  const tags = [
    "ai-video/project",
    stepTags[sourceFile.step] ?? `ai-video/step/${sourceFile.step}`,
    `ai-video/type/${sourceFile.sourceKind}`,
    "ai-video/status/ready"
  ];
  if (sourceFile.shotId) {
    tags.push(`ai-video/shot/${sourceFile.shotId}`);
  }
  if (sourceFile.shotGroupId) {
    tags.push(`ai-video/shot-group/${sourceFile.shotGroupId}`);
  }
  return tags;
}

export function renderFrontmatter(sourceFile: ObsidianSourceFile, projectName: string, sourceFiles: ObsidianSourceFile[] = [sourceFile]): string {
  const order = shotOrder(sourceFile.shotId);
  const stageGroup = stageGroups[sourceFile.step] ?? "other";
  const lines = [
    "---",
    `${obsidianProperties.projectionGenerated}: ${obsidianPropertyValues.yes}`,
    `${obsidianProperties.title}: ${yamlString(noteTitle(sourceFile))}`,
    `${obsidianProperties.sourcePath}: ${yamlString(sourceFile.sourcePath)}`,
    `${obsidianProperties.sourceKind}: ${obsidianPropertyValues.sourceKind[sourceFile.sourceKind]}`,
    `${obsidianProperties.step}: ${sourceFile.step}`,
    `${obsidianProperties.stepName}: ${stepNames[sourceFile.step] ?? obsidianPropertyValues.sourceKind[sourceFile.sourceKind]}`,
    `${obsidianProperties.stageGroup}: ${obsidianPropertyValues.stageGroup[stageGroup]}`,
    `${obsidianProperties.reviewStatus}: ${obsidianPropertyValues.reviewStatus[reviewStatus(sourceFile)]}`,
    `${obsidianProperties.executionStatus}: ${obsidianPropertyValues.executionStatus[executionStatus(sourceFile)]}`
  ];
  if (sourceFile.shotId) {
    lines.push(`${obsidianProperties.shotId}: ${sourceFile.shotId}`);
    if (order !== undefined) {
      lines.push(`${obsidianProperties.shotOrder}: ${order}`);
    }
    lines.push(`${obsidianProperties.shotTitle}: ${yamlString(shotDisplayName(sourceFile, sourceFiles))}`);
    lines.push(`${obsidianProperties.shotIndex}: ${yamlString(shotIndexLink(sourceFile, sourceFiles) ?? "")}`);
  }
  if (sourceFile.shotGroupId) {
    lines.push(`${obsidianProperties.shotGroupId}: ${sourceFile.shotGroupId}`);
  }
  if (sourceFile.referenceAssets?.length) {
    lines.push(`${obsidianProperties.referenceAssets}: ${yamlString(formatReferenceAssets(sourceFile.referenceAssets))}`);
  }
  lines.push(`${obsidianProperties.status}: ${obsidianPropertyValues.ready}`, `${obsidianProperties.tags}:`);
  for (const tag of renderTags(sourceFile)) {
    lines.push(`  - ${tag}`);
  }
  lines.push("---");
  return lines.join("\n");
}

export function renderGeneratedWorkflowNote(
  sourceFile: ObsidianSourceFile,
  originalContent: string,
  projectName: string,
  sourceFiles: ObsidianSourceFile[] = [sourceFile],
  entityTargets?: ReadonlyMap<string, string>,
  projectRoot?: string
): string {
  const navigation = [
    `> 源文件：\`${sourceFile.sourcePath}\``
  ];
  const body = rewriteSourceMarkdownLinks(
    stripFrontmatter(originalContent).trim(),
    sourceFile,
    sourceFiles,
    entityTargets,
    projectRoot
  );

  return [renderFrontmatter(sourceFile, projectName, sourceFiles), "", ...navigation, "", body, ""].join("\n");
}
