import fs from "node:fs";
import path from "node:path";

import { CONTENT_ROOT_DIRECTORY, STEP_DIR_BY_NUMBER } from "../constants.js";
import { formatReferenceAssets, safeDecodeUriPath } from "../reference-assets.js";
import { shotGroupDirectoryName } from "../shot-graph.js";
import { sanitizeVaultFileName, toVaultPath } from "./paths.js";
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

function splitMarkdownLinkDestinationAndAnchor(rawTarget: string): { pathPart: string; anchor: string } {
  const trimmed = rawTarget.trim();
  let dest = trimmed;
  if (dest.startsWith("<")) {
    const closeIndex = dest.indexOf(">");
    dest = closeIndex > 1 ? dest.slice(1, closeIndex).trim() : dest.slice(1).trim();
  } else {
    dest = dest
      .replace(/\s+(?:"(?:\\.|[^"\r\n])*"|'(?:\\.|[^'\r\n])*'|\([^)\r\n]*\))\s*$/u, "")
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
  if (!value.includes("`")) {
    return `\`${value}\``;
  }
  const padded = value.startsWith("`") || value.endsWith("`") ? ` ${value} ` : value;
  return `\`\`${padded}\`\``;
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
  const inlineCodePattern = /`[^`\r\n]*`/gu;
  let result = "";
  let lastIndex = 0;
  for (const match of line.matchAll(inlineCodePattern)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      result += transform(line.slice(lastIndex, start));
    }
    result += match[0];
    lastIndex = start + match[0].length;
  }
  if (lastIndex < line.length) {
    result += transform(line.slice(lastIndex));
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
    const firstSegment = relPosixPath.split("/")[0]?.toLowerCase() ?? "";
    if (firstSegment === "_views" || firstSegment === ".obsidian") {
      cache.set(relPosixPath, false);
      return false;
    }
    const absPath = path.resolve(resolvedRoot, ...relPosixPath.split("/"));
    try {
      const stat = fs.lstatSync(absPath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        cache.set(relPosixPath, false);
        return false;
      }
      const realAbs = fs.realpathSync(absPath);
      const normAbs = process.platform === "win32" ? realAbs.toLowerCase() : realAbs;
      const rel = path.relative(normRoot, normAbs);
      const inside = Boolean(rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
      cache.set(relPosixPath, inside);
      return inside;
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
  const entityRefPattern = /\[@([^\]\r\n]+?)\]\(ref:([A-Za-z0-9_-]+)\)/gu;
  return content.replace(entityRefPattern, (_full, rawDisplayName: string, entityId: string) => {
    const cleanName = rawDisplayName.startsWith("@") ? rawDisplayName.slice(1) : rawDisplayName;
    const label = `@${cleanName}`;
    const target = entityTargets?.get(entityId);
    return target ? `[[${target}|${label}]]` : label;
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
  const markdownLinkPattern = /(!?)\[([^\]\r\n]+)\]\(([^)\r\n]+)\)/g;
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

  const contentWithEntityLinks = rewriteEntityReferenceLinks(content, entityTargets);

  const transformSegment = (segment: string): string => {
    const withMarkdownLinks = segment.replace(markdownLinkPattern, (match, imagePrefix: string, label: string, rawTarget: string) => {
      if (imagePrefix) {
        return match;
      }
      const rewrittenTarget = rewriteProjectedTarget(rawTarget);
      if (rewrittenTarget) {
        return `[[${rewrittenTarget}|${label}]]`;
      }
      const existingUnprojected = resolveExistingUnprojectedProjectTarget(rawTarget);
      if (existingUnprojected) {
        return `${label}（项目内文件：${formatSafeInlineCode(existingUnprojected)}）`;
      }
      return match;
    });

    return withMarkdownLinks.replace(wikiLinkPattern, (match, embedPrefix: string, rawTarget: string) => {
      const [target, alias] = rawTarget.split("|", 2);
      const rewrittenTarget = rewriteProjectedTarget(target?.trim() ?? "");
      if (!rewrittenTarget) {
        return match;
      }
      return `${embedPrefix}[[${rewrittenTarget}${alias ? `|${alias}` : ""}]]`;
    });
  };

  let fence: { char: "`" | "~"; len: number } | null = null;
  return contentWithEntityLinks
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
    `${obsidianProperties.sourcePath}: ${sourceFile.sourcePath}`,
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
