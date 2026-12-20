import fs from "fs-extra";
import path from "node:path";

import {
  CONTENT_ROOT_DIRECTORY,
  SETTING_OVERVIEW_FILE,
  SETTING_OVERVIEW_REL_PATH,
  STEP4_PROMPT_SHEET_REL_PATH,
  STEP5_PROMPT_SHEET_REL_PATH,
  activeWorkflowSteps
} from "../constants.js";
import { expectedExecutionPaths } from "../content-assemble.js";
import { hasMigrationSnapshot, resolveContentMode } from "../content-tree.js";
import { readWorkflowProjectConfig } from "../project-root.js";
import { extractReferenceAssets } from "../reference-assets.js";
import { shotGroupIdFromPath, shotIdFromFileName } from "../shot-graph.js";
import { toVaultPath } from "./paths.js";
import type { ObsidianSourceFile, ObsidianSourceKind } from "./types.js";

function titleFromFileName(fileName: string): string {
  return path
    .basename(fileName, ".md")
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

// Source cards live under `_资料库/SRC-xxxx/source-card.md`. Projecting them by file name alone
// would map every card to the same "Source Card" title (and vault path), silently overwriting all
// but the last card. Keep the SRC id in the title so each card gets its own projection.
const sourceCardEntryPattern = /^_资料库\/(SRC-\d{4})\/source-card\.md$/;

function titleForEntry(entry: string): string {
  const sourceCardMatch = entry.match(sourceCardEntryPattern);
  if (sourceCardMatch) {
    return `${sourceCardMatch[1]} 来源卡`;
  }
  return titleFromFileName(entry);
}

function titleFromMarkdownContent(content: string, fallback: string): string {
  const heading = content.split(/\r?\n/).find((line) => line.startsWith("# "));
  const title = heading?.replace(/^#\s+/, "").trim();
  return title || fallback;
}

export async function scanProjectForObsidian(projectRoot: string): Promise<ObsidianSourceFile[]> {
  const files: ObsidianSourceFile[] = [];
  const config = await readWorkflowProjectConfig(projectRoot);
  const stepDirs: Array<{ dir: string; step: number; sourceKind: ObsidianSourceKind }> = activeWorkflowSteps(config).map((step) => ({
    dir: step.directory,
    step: step.step,
    sourceKind: step.sourceKind
  }));
  const contentMode = await resolveContentMode(projectRoot);
  const isContentTreeMode = contentMode.supported && contentMode.mode === "content-tree";
  // 内容树模式下，04／05 原路径仅保留只读汇总总单（00_图片发片提示词总单.md、00_视频发片提示词总单.md）；
  // 只有「有迁移快照、又不是当前汇总文件」的才是历史旧正文，不再重复投影。
  const executionPaths = await expectedExecutionPaths(projectRoot);
  for (const stepDir of stepDirs) {
    // 仅在内容树模式下跳过 03_分镜与镜头/，由 scanContentTree() 按分层结构扫描避免重复投影碰撞；
    // 非内容树模式下仍需扫描 Step 3 目录下的镜头组与分镜文件。
    if (isContentTreeMode && stepDir.dir === CONTENT_ROOT_DIRECTORY) {
      continue;
    }
    const fullDir = path.join(projectRoot, stepDir.dir);
    if (!(await fs.pathExists(fullDir))) {
      continue;
    }
    const entries = await walkMarkdownFiles(fullDir);
    for (const entry of entries) {
      const filePath = path.join(fullDir, ...entry.split("/"));
      const projectRelPath = path.posix.join(stepDir.dir, entry);
      if (!executionPaths.has(projectRelPath) && (await hasMigrationSnapshot(projectRoot, projectRelPath))) {
        continue;
      }
      const content = await fs.readFile(filePath, "utf8");
      const sourcePath = toVaultPath(projectRelPath);
      const isSettingOverview =
        projectRelPath === SETTING_OVERVIEW_REL_PATH ||
        (stepDir.step === 2 && path.posix.basename(entry) === SETTING_OVERVIEW_FILE);
      const isMasterPromptSheet =
        projectRelPath === STEP4_PROMPT_SHEET_REL_PATH || projectRelPath === STEP5_PROMPT_SHEET_REL_PATH;
      const isStep2EntityDoc = stepDir.step === 2 && !isSettingOverview && entry.includes("/");
      const fallbackTitle = titleForEntry(entry);
      const headingTitle = titleFromMarkdownContent(content, fallbackTitle);
      const sourceKind: ObsidianSourceKind = isSettingOverview ? "index" : stepDir.sourceKind;
      files.push({
        sourcePath,
        sourceKind,
        step: stepDir.step,
        title: isStep2EntityDoc || isSettingOverview || isMasterPromptSheet ? headingTitle : fallbackTitle,
        headingTitle,
        shotGroupId: shotGroupIdFromPath(sourcePath),
        shotId: shotIdFromFileName(entry),
        referenceAssets: extractReferenceAssets(content)
      });
    }
  }
  files.push(...(await scanContentTree(projectRoot)));
  return files;
}

// 03_分镜与镜头/ 是正文唯一事实源（content.format_version=1 时）。上方步骤循环已跳过它，
// 这里单独扫描并保留关键帧声明与 H1 标题，避免与通用扫描冲突。
const contentStoryboardFilePattern = /^(?:分镜[-_ ]?\d+|(?:00_)?镜头[-_ ]?\d+[a-z]?(?:[_-][^\r\n]+)?)\.md$/iu;
// 分镜文件与单文件镜头汇总（00_镜头-NNN*.md 或 镜头-NNN*.md）都可能声明关键帧小节。
const contentStoryboardOnlyFilePattern = /^(?:分镜[-_ ]?\d+|(?:00_)?镜头[-_ ]?\d+[a-z]?(?:[_-][^\r\n]+)?)\.md$/iu;
const keyframeHeadingPattern = /^#{2,5}\s*关键帧\s*0*(\d{1,3})\s*$/u;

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

/** 从分镜正文里读出 `#### 关键帧 01` 声明，转成内部 id keyframe-01。 */
function keyframeIdsFromContent(content: string): string[] {
  const ids: string[] = [];
  let fence: { char: "`" | "~"; len: number } | null = null;
  for (const line of content.split(/\r?\n/)) {
    const updated = updateCodeFenceState(line, fence);
    const wasInFence = fence !== null;
    fence = updated.next;
    if (updated.isFenceLine || wasInFence) {
      continue;
    }
    const matched = line.trim().match(keyframeHeadingPattern);
    if (!matched) {
      continue;
    }
    const number = Number.parseInt(matched[1]!, 10);
    if (!Number.isFinite(number)) {
      continue;
    }
    const id = "keyframe-" + String(number).padStart(2, "0");
    if (!ids.includes(id)) {
      ids.push(id);
    }
  }
  return ids;
}

async function scanContentTree(projectRoot: string): Promise<ObsidianSourceFile[]> {
  const resolution = await resolveContentMode(projectRoot);
  if (!resolution.supported || resolution.mode !== "content-tree") {
    return [];
  }
  const contentRoot = path.join(projectRoot, CONTENT_ROOT_DIRECTORY);
  if (!(await fs.pathExists(contentRoot))) {
    return [];
  }
  const entries = await walkMarkdownFiles(contentRoot);
  const files: ObsidianSourceFile[] = [];
  for (const entry of entries) {
    const filePath = path.join(contentRoot, ...entry.split("/"));
    const content = await fs.readFile(filePath, "utf8");
    const sourcePath = toVaultPath(path.posix.join(CONTENT_ROOT_DIRECTORY, entry));
    const fileName = path.posix.basename(entry);
    const sourceKind: ObsidianSourceKind = contentStoryboardFilePattern.test(fileName) ? "storyboard" : "index";
    // 内容树的文件名是编号（00_镜头-001.md、分镜-01.md），拿它当标题只会显示成 "00 镜头 001"；
    // 展示名取 H1，编号身份另由目录与文件名推导。
    const fallbackTitle = titleForEntry(fileName);
    const keyframeIds = contentStoryboardOnlyFilePattern.test(fileName) ? keyframeIdsFromContent(content) : [];
    files.push({
      sourcePath,
      sourceKind,
      step: 3,
      title: titleFromMarkdownContent(content, fallbackTitle),
      headingTitle: titleFromMarkdownContent(content, fallbackTitle),
      shotGroupId: shotGroupIdFromPath(sourcePath),
      shotId: shotIdFromFileName(fileName),
      referenceAssets: extractReferenceAssets(content),
      ...(keyframeIds.length > 0 ? { keyframeIds } : {})
    });
  }
  return files;
}

// Research archive subdirectories (raw extracts, media, comment samples, browser profiles) are
// gitignored and must not be projected into the Obsidian viewing layer.
const ignoredScanDirectories = new Set(["raw", "media", "full-comments", "browser-profile", "cookies", "_inbox", "_媒体"]);

async function walkMarkdownFiles(root: string, current = root): Promise<string[]> {
  const entries = await fs.readdir(current, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(current, entry.name);
    if (entry.isDirectory()) {
      if (ignoredScanDirectories.has(entry.name)) {
        continue;
      }
      files.push(...(await walkMarkdownFiles(root, fullPath)));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      files.push(toVaultPath(path.relative(root, fullPath)));
    }
  }
  return files.sort();
}