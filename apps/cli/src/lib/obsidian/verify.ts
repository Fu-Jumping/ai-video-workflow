import fs from "fs-extra";
import path from "node:path";

import { activeStepDirs } from "../constants.js";
import { readProjectConfig } from "../project-config.js";
import { buildShotGraph } from "../shot-graph.js";
import type { VerificationIssue, VerificationResult } from "../types.js";
import { projectRootIssues } from "../project-root.js";
import { parseYaml } from "../yaml.js";
import { safeDecodeUriPath } from "../reference-assets.js";
import { hashContent, projectionManifestPath, readProjectionManifest } from "./manifest.js";
import {
  extractMarkdownLinkTargets,
  splitMarkdownLinkDestinationAndAnchor,
  stripInlineCodeSpans
} from "./markdown.js";
import { frontmatterValue, isGeneratedFrontmatter, obsidianPropertyValues } from "./properties.js";
import { scanProjectForObsidian } from "./scan.js";
import {
  agentHandoffPath,
  notesIndexPath,
  productionBoardPath,
  productionStatusBasePath,
  projectHomePath,
  reviewMapCanvasPath,
  reviewOverviewPath,
  shotBasePath,
  shotLookupIndexPath,
  shotReviewCanvasPath,
  singleShotPagePath,
  stageReviewHubPath,
  stageReviewOverviewPath,
  stageReviewPath,
  stepDisplayDirectories,
  workflowBasePath,
  workflowCanvasPath,
  shotPipelineCanvasPath
} from "./routes.js";
import type { ObsidianProjectionManifest, ObsidianProjectionManifestEntry } from "./types.js";
import { expectedMediaReviewPages } from "./media-viewer.js";

const requiredDashboardMarkers: Record<string, string[]> = {
  [projectHomePath]: ["## 1. 打开路线", "## 2. 审阅入口", "## 3. 镜头审阅", "## 4. 项目状态", "## 5. 工具入口"],
  [reviewOverviewPath]: ["## 1. 需要关注", "## 2. 异常镜头"],
  [shotLookupIndexPath]: ["## 1. 镜头组入口", "## 2. 镜头入口", "## 3. 镜头表", "## 4. 镜头进度", "## 5. 沉浸式审阅表"],
  [productionBoardPath]: ["## 1. 执行就绪", "## 2. 制作状态", "## 3. 镜头进度", "## 4. 导航"]
};
const requiredBaseFiles = [workflowBasePath, shotBasePath, productionStatusBasePath];
const requiredBaseViews: Record<string, string[]> = {
  [workflowBasePath]: ["流程文件", "审阅队列", "已改动生成文件"],
  [shotBasePath]: ["镜头表", "镜头卡片", "镜头进度", "沉浸式审阅", "智能体交接"],
  [productionStatusBasePath]: ["制作状态", "执行就绪"]
};
const requiredCanvasFiles = [workflowCanvasPath, shotPipelineCanvasPath, reviewMapCanvasPath];
const requiredAgentHandoffMarkers = ["## 1. 导航", "## 2. 单镜头交接", "分镜脚本源文件", "## 3. 源文件编辑边界", "## 4. 可复制提示词", "## 5. 验证命令"];
const requiredShotAgentHandoffLink = `[[${agentHandoffPath}#2. 单镜头交接|智能体交接]]`;
const suggestedUiDir = ".obsidian/cranefilm-suggested";
const requiredSuggestedUiFiles = ["bookmarks.json", "workspace.json", "core-plugins.json", "appearance.json"];
const requiredBookmarkPaths = [
  projectHomePath,
  agentHandoffPath,
  stageReviewOverviewPath,
  shotLookupIndexPath,
  productionBoardPath,
  reviewMapCanvasPath,
  shotPipelineCanvasPath,
  notesIndexPath
];
const requiredWorkspacePaths = [projectHomePath, stageReviewOverviewPath, reviewOverviewPath, reviewMapCanvasPath];
const requiredShotReviewMarkers = [
  "## 1. 快速审阅",
  "## 2. 审阅路径",
  "## 3. 源文件序列",
  "## 4. 画面连续性",
  "## 5. 视频提示词",
  "## 6. 执行检查",
  "## 7. 修改入口",
  "## 8. 审阅画布"
];
// 盘符分支带负向后行：https:// 里的 s:/ 不再误判（K1）；同时覆盖 cursor://、Windows UNC 与 POSIX 用户目录路径。
const absoluteLinkPattern =
  /(?:(?<![A-Za-z])[A-Za-z]:[\\/]|(?:^|[\s(["'`])\\\\[^\\/\s]+[\\/][^\\/\s]+|file:\/\/|vscode:\/\/|cursor:\/\/|\]\(\/(?!\/)|(?:^|[\s(["'`])\/(?:Users|home)\/[^\s)\]"'`]+)/i;
const unsafeLocalPathStringPattern =
  /(?:^|[^A-Za-z])[A-Za-z]:[\\/]|(?:^|[\s(["'`])\\\\[^\\/\s]+[\\/][^\\/\s]+|file:\/\/|vscode:\/\/|cursor:\/\/|(?:^|[\s(["'`])\/(?:Users|home)\/[^\s)\]"'`]+/i;

interface VerifyObsidianOptions {
  projectRoot: string;
  vaultRoot: string;
}

interface CanvasNode {
  id?: string;
  type?: string;
  file?: string;
  subpath?: string;
}

interface CanvasEdge {
  id?: string;
  fromNode?: string;
  toNode?: string;
}

interface CanvasFile {
  nodes?: CanvasNode[];
  edges?: CanvasEdge[];
}

interface BaseView {
  name?: string;
}

interface BaseFile {
  views?: BaseView[];
}

interface VaultLinkTarget {
  target: string;
  anchor: string;
}

function pushIssue(issues: VerificationIssue[], issue: VerificationIssue): void {
  issues.push(issue);
}

function vaultFsPath(vaultRoot: string, vaultPath: string): string {
  return path.join(vaultRoot, ...vaultPath.split("/"));
}

function isRelativeVaultPath(value: string): boolean {
  return (
    value.length > 0 &&
    !value.includes("\\") &&
    !path.isAbsolute(value) &&
    !unsafeLocalPathStringPattern.test(value) &&
    !value.startsWith("../") &&
    !value.includes("/../") &&
    !value.split("/").some((segment) => segment === "." || segment === ".." || segment.length === 0)
  );
}

function collectJsonStrings(value: unknown, strings: string[] = []): string[] {
  if (typeof value === "string") {
    strings.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) {
      collectJsonStrings(item, strings);
    }
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value)) {
      collectJsonStrings(item, strings);
    }
  }
  return strings;
}

function containsUnsafePathString(value: unknown): boolean {
  return collectJsonStrings(value).some((item) => !isRelativeVaultPath(item) && /\.(md|canvas|base|json)$/i.test(item));
}

function containsUnsafeManifestString(value: unknown): boolean {
  return collectJsonStrings(value).some((item) => unsafeLocalPathStringPattern.test(item));
}

function splitLinkTarget(target: string): { pathPart: string; anchor: string } {
  const withoutAlias = target.split("|")[0] ?? "";
  const hashIndex = withoutAlias.indexOf("#");
  if (hashIndex === -1) {
    return { pathPart: withoutAlias.trim(), anchor: "" };
  }
  return { pathPart: withoutAlias.slice(0, hashIndex).trim(), anchor: withoutAlias.slice(hashIndex + 1).trim() };
}

function isExternalLink(target: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(target);
}

const noteVaultExtensions = new Set([".md", ".canvas", ".base"]);
const knownNonNoteWikiExtensions = new Set([
  ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".svg", ".ico", ".avif", ".tiff", ".tif",
  ".mp4", ".mov", ".webm", ".mkv", ".avi", ".m4v",
  ".mp3", ".wav", ".ogg", ".m4a", ".aac", ".flac",
  ".pdf", ".json", ".yaml", ".yml", ".toml", ".txt", ".csv", ".tsv", ".xml",
  ".html", ".htm", ".css", ".js", ".ts", ".mjs", ".cjs",
  ".zip", ".gz", ".tar", ".7z", ".rar", ".excalidraw", ".docx", ".xlsx", ".pptx"
]);

function vaultLinkTargetCandidates(currentFile: string, target: string, isWikiLink: boolean): VaultLinkTarget[] {
  const { pathPart, anchor } = splitLinkTarget(target);
  if (pathPart.length === 0 || isExternalLink(pathPart)) {
    return [];
  }
  if (isWikiLink) {
    const ext = path.posix.extname(pathPart).toLowerCase();
    if (!ext) {
      return [{ target: `${pathPart}.md`, anchor }];
    }
    if (noteVaultExtensions.has(ext)) {
      return [{ target: pathPart, anchor }];
    }
    // 素材审阅页会嵌入图片/视频等真实素材文件；它们不是观看层笔记，
    // 存在性由素材记录校验负责。带点号的笔记名（如 v1.0 镜头）仍按 .md 校验。
    if (knownNonNoteWikiExtensions.has(ext)) {
      return [];
    }
    return [{ target: `${pathPart}.md`, anchor }];
  }
  const decodedPathPart = safeDecodeUriPath(pathPart);
  const ext = path.posix.extname(decodedPathPart).toLowerCase();
  if (!noteVaultExtensions.has(ext)) {
    return [];
  }
  return [{ target: path.posix.normalize(path.posix.join(path.posix.dirname(currentFile), decodedPathPart)), anchor }];
}

function isOptionalUserNoteTarget(target: string): boolean {
  return target.startsWith("04_个人笔记/镜头审阅/");
}

function sourceFsPath(projectRoot: string, sourcePath: string): string {
  return path.join(projectRoot, ...sourcePath.split("/"));
}

async function listVaultFiles(root: string, current = root): Promise<string[]> {
  const entries = await fs.readdir(current, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === "node_modules") {
      continue;
    }
    const fullPath = path.join(current, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listVaultFiles(root, fullPath)));
    } else if (entry.isFile() && /\.(md|base|canvas)$/i.test(entry.name)) {
      files.push(path.relative(root, fullPath).replace(/\\/g, "/"));
    }
  }
  return files;
}

async function listJsonFiles(root: string, current = root): Promise<string[]> {
  if (!(await fs.pathExists(current))) {
    return [];
  }
  const entries = await fs.readdir(current, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(current, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listJsonFiles(root, fullPath)));
    } else if (entry.isFile() && entry.name.endsWith(".json")) {
      files.push(path.relative(root, fullPath).replace(/\\/g, "/"));
    }
  }
  return files;
}

async function listDirectJsonFiles(root: string): Promise<string[]> {
  if (!(await fs.pathExists(root))) {
    return [];
  }
  const entries = await fs.readdir(root, { withFileTypes: true });
  return entries.filter((entry) => entry.isFile() && entry.name.endsWith(".json")).map((entry) => entry.name);
}

function decodeAnchor(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function updateFenceState(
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

function markdownHeadingAnchors(content: string): Set<string> {
  const headings = new Set<string>();
  let fence: { char: "`" | "~"; len: number } | null = null;
  for (const line of content.replace(/^\uFEFF/u, "").split(/\r?\n/)) {
    const updated = updateFenceState(line, fence);
    const wasInFence = fence !== null;
    fence = updated.next;
    if (updated.isFenceLine || wasInFence) {
      continue;
    }
    const match = line.match(/^#{1,6}\s+(.+?)\s*#*\s*$/u);
    if (match) {
      headings.add(match[1].trim());
    }
    for (const anchorMatch of line.matchAll(/<a\s+[^>]*\b(?:id|name)=["']([^"'<>]+)["']/giu)) {
      const id = anchorMatch[1]?.trim();
      if (id) {
        headings.add(id);
        headings.add(decodeAnchor(id));
      }
    }
  }
  return headings;
}

async function markdownHeadingIndex(vaultRoot: string, files: string[]): Promise<Map<string, Set<string>>> {
  const index = new Map<string, Set<string>>();
  for (const file of files.filter((filePath) => filePath.toLowerCase().endsWith(".md"))) {
    index.set(file, markdownHeadingAnchors(await fs.readFile(vaultFsPath(vaultRoot, file), "utf8")));
  }
  return index;
}

async function baseViewIndex(vaultRoot: string, files: string[]): Promise<Map<string, Set<string>>> {
  const index = new Map<string, Set<string>>();
  for (const file of files.filter((filePath) => filePath.toLowerCase().endsWith(".base"))) {
    try {
      const base = parseYaml<BaseFile>(await fs.readFile(vaultFsPath(vaultRoot, file), "utf8"));
      index.set(file, new Set((base.views ?? []).map((view) => view.name).filter((name): name is string => Boolean(name))));
    } catch {
      index.set(file, new Set());
    }
  }
  return index;
}

function isContainedRealPath(parent: string | null, child: string | null): boolean {
  if (!parent || !child) return false;
  const normParent = process.platform === "win32" ? parent.toLowerCase() : parent;
  const normChild = process.platform === "win32" ? child.toLowerCase() : child;
  const rel = path.relative(normParent, normChild);
  return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function anchorExistsInVault(
  linkTarget: VaultLinkTarget,
  markdownHeadings: ReadonlyMap<string, ReadonlySet<string>>,
  baseViews: ReadonlyMap<string, ReadonlySet<string>>
): boolean {
  const { target, anchor } = linkTarget;
  if (!anchor || anchor.startsWith("^")) {
    return true;
  }
  const anchors = new Set([anchor, decodeAnchor(anchor)]);
  if (target.toLowerCase().endsWith(".md")) {
    const headings = markdownHeadings.get(target) ?? new Set<string>();
    return [...anchors].some((candidate) => headings.has(candidate));
  }
  if (target.toLowerCase().endsWith(".base")) {
    const views = baseViews.get(target) ?? new Set<string>();
    return [...anchors].some((candidate) => views.has(candidate));
  }
  return true;
}

interface ParsedFrontmatter {
  present: boolean;
  ok: boolean;
  values: Record<string, string> | null;
  error?: string;
}

function readFrontmatterDetailed(content: string): ParsedFrontmatter {
  const normalized = content.replace(/^\uFEFF/u, "").replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { present: false, ok: true, values: null };
  }
  const closeMatch = normalized.slice(4).match(/\n---(?:\n|$)/u);
  if (!closeMatch || closeMatch.index === undefined) {
    return { present: false, ok: true, values: null };
  }
  const frontmatter = normalized.slice(4, 4 + closeMatch.index);
  if (frontmatter.trim().length === 0) {
    return { present: true, ok: true, values: {} };
  }
  let parsed: unknown;
  try {
    parsed = parseYaml<unknown>(frontmatter);
  } catch (error) {
    return {
      present: true,
      ok: false,
      values: null,
      error: error instanceof Error ? error.message : String(error)
    };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      present: true,
      ok: false,
      values: null,
      error: "YAML frontmatter must be a mapping object"
    };
  }
  const values: Record<string, string> = {};
  for (const [key, rawValue] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof rawValue === "string") {
      values[key] = rawValue;
    } else if (typeof rawValue === "number" || typeof rawValue === "boolean") {
      values[key] = String(rawValue);
    }
  }
  return { present: true, ok: true, values };
}

function readFrontmatter(content: string): Record<string, string> | null {
  return readFrontmatterDetailed(content).values;
}

async function verifyRequiredFiles(vaultRoot: string, issues: VerificationIssue[]): Promise<void> {
  for (const [file, markers] of Object.entries(requiredDashboardMarkers)) {
    const fullPath = vaultFsPath(vaultRoot, file);
    if (!(await fs.pathExists(fullPath))) {
      pushIssue(issues, { code: "missing-obsidian-dashboard", message: `Missing Obsidian dashboard: ${file}`, path: file });
      continue;
    }
    const content = await fs.readFile(fullPath, "utf8");
    for (const marker of markers) {
      if (!content.includes(marker)) {
        pushIssue(issues, { code: "invalid-obsidian-dashboard", message: `Obsidian dashboard is missing marker: ${marker}`, path: file });
      }
    }
  }
  for (const file of requiredBaseFiles) {
    const fullPath = vaultFsPath(vaultRoot, file);
    if (!(await fs.pathExists(fullPath))) {
      pushIssue(issues, { code: "missing-obsidian-base", message: `Missing Obsidian base: ${file}`, path: file });
      continue;
    }
    let base: BaseFile;
    try {
      base = parseYaml<BaseFile>(await fs.readFile(fullPath, "utf8"));
    } catch {
      pushIssue(issues, { code: "invalid-obsidian-base-yaml", message: `Obsidian base YAML is invalid: ${file}`, path: file });
      continue;
    }
    const viewNames = new Set((base.views ?? []).map((view) => view.name).filter(Boolean));
    for (const viewName of requiredBaseViews[file] ?? []) {
      if (!viewNames.has(viewName)) {
        pushIssue(issues, { code: "missing-obsidian-base-view", message: `Obsidian base is missing view: ${viewName}`, path: file });
      }
    }
  }
}

async function verifyStageReviewHubs(vaultRoot: string, files: string[], issues: VerificationIssue[]): Promise<void> {
  const hasStageFiles = Object.keys(stepDisplayDirectories).some((stepValue) => {
    const step = Number(stepValue);
    const prefix = `${stageReviewPath(step)}/`;
    return files.some((file) => file.startsWith(prefix) && file.toLowerCase().endsWith(".md") && file !== stageReviewHubPath(step));
  });
  if (hasStageFiles && !(await fs.pathExists(vaultFsPath(vaultRoot, stageReviewOverviewPath)))) {
    pushIssue(issues, { code: "missing-obsidian-dashboard", message: `Missing stage review overview: ${stageReviewOverviewPath}`, path: stageReviewOverviewPath });
  }
  for (const stepValue of Object.keys(stepDisplayDirectories)) {
    const step = Number(stepValue);
    const prefix = `${stageReviewPath(step)}/`;
    const stageFiles = files.filter((file) => file.startsWith(prefix) && file.toLowerCase().endsWith(".md") && file !== stageReviewHubPath(step));
    if (stageFiles.length === 0) {
      continue;
    }
    const hubPath = stageReviewHubPath(step);
    const fullPath = vaultFsPath(vaultRoot, hubPath);
    if (!(await fs.pathExists(fullPath))) {
      pushIssue(issues, { code: "missing-obsidian-dashboard", message: `Missing stage review page: ${hubPath}`, path: hubPath });
      continue;
    }
    const content = await fs.readFile(fullPath, "utf8");
    for (const marker of ["## 1. 审核顺序", "## 2. 本阶段检查", "## 3. 上下游导航"]) {
      if (!content.includes(marker)) {
        pushIssue(issues, { code: "invalid-obsidian-dashboard", message: `Stage review page is missing marker: ${marker}`, path: hubPath });
      }
    }
    for (const stageFile of stageFiles) {
      const target = stageFile.slice(0, -3);
      if (!content.includes(`[[${target}`)) {
        pushIssue(issues, { code: "invalid-obsidian-dashboard", message: `Stage review page is missing file link: ${stageFile}`, path: hubPath });
      }
    }
  }
}

async function verifyAgentHandoff(projectRoot: string, vaultRoot: string, files: string[], issues: VerificationIssue[]): Promise<void> {
  const fullPath = vaultFsPath(vaultRoot, agentHandoffPath);
  if (!(await fs.pathExists(fullPath))) {
    pushIssue(issues, { code: "invalid-obsidian-agent-handoff", message: `Missing Obsidian agent handoff page: ${agentHandoffPath}`, path: agentHandoffPath });
  } else {
    const content = await fs.readFile(fullPath, "utf8");
    // Shot-specific markers (for example 分镜脚本源文件) only exist in per-shot handoff
    // entries. A freshly seeded project without any storyboard cards exports a placeholder
    // ("尚未发现镜头文件。") instead, so these markers must not be required in that case.
    const graph = await buildShotGraph(projectRoot);
    const hasStoryboardShots = graph.shots.some((shot) => Boolean(shot.storyboard));
    const markers = hasStoryboardShots ? requiredAgentHandoffMarkers : requiredAgentHandoffMarkers.filter((marker) => marker !== "分镜脚本源文件");
    for (const marker of markers) {
      if (!content.includes(marker)) {
        pushIssue(issues, { code: "invalid-obsidian-agent-handoff", message: `Obsidian agent handoff page is missing marker: ${marker}`, path: agentHandoffPath });
      }
    }
  }

  for (const file of files.filter((filePath) => filePath.startsWith(`${"02_按镜头联查/单镜头"}/`) && filePath.toLowerCase().endsWith(".md"))) {
    const content = await fs.readFile(vaultFsPath(vaultRoot, file), "utf8");
    if (!content.includes(requiredShotAgentHandoffLink)) {
      pushIssue(issues, { code: "invalid-obsidian-agent-handoff", message: `镜头页缺少智能体交接入口：${file}`, path: file });
    }
  }
}

async function verifyCanvasFiles(
  vaultRoot: string,
  files: string[],
  markdownHeadings: ReadonlyMap<string, ReadonlySet<string>>,
  baseViews: ReadonlyMap<string, ReadonlySet<string>>,
  issues: VerificationIssue[]
): Promise<void> {
  const realVaultRoot = await fs.realpath(vaultRoot).catch(() => null);
  const canvasFiles = [
    ...new Set([
      ...requiredCanvasFiles,
      ...files.filter((file) => file.toLowerCase().endsWith(".canvas") && !file.startsWith("04_个人笔记/"))
    ])
  ];
  for (const file of canvasFiles) {
    const fullPath = vaultFsPath(vaultRoot, file);
    const canvasStat = await fs.lstat(fullPath).catch(() => null);
    if (!canvasStat) {
      pushIssue(issues, { code: "invalid-obsidian-canvas-json", message: `Missing Obsidian canvas: ${file}`, path: file });
      continue;
    }
    if (canvasStat.isSymbolicLink() || !canvasStat.isFile()) {
      pushIssue(issues, { code: "invalid-obsidian-canvas-json", message: `Obsidian canvas must be a regular non-symlink file: ${file}`, path: file });
      continue;
    }
    const realCanvasPath = await fs.realpath(fullPath).catch(() => null);
    if (!isContainedRealPath(realVaultRoot, realCanvasPath)) {
      pushIssue(issues, { code: "invalid-obsidian-canvas-json", message: `Obsidian canvas resolves outside vault: ${file}`, path: file });
      continue;
    }
    try {
      const canvas = (await fs.readJson(realCanvasPath!)) as CanvasFile;
      if (!Array.isArray(canvas.nodes)) {
        pushIssue(issues, { code: "invalid-obsidian-canvas-json", message: "Canvas JSON must contain a nodes array", path: file });
        continue;
      }
      if (!Array.isArray(canvas.edges)) {
        pushIssue(issues, { code: "invalid-obsidian-canvas-json", message: "Canvas JSON must contain an edges array", path: file });
        continue;
      }
      const nodeIds = new Set<string>();
      for (const node of canvas.nodes) {
        if (!node.id) {
          pushIssue(issues, { code: "invalid-obsidian-canvas-json", message: "Canvas node must contain an id", path: file });
          continue;
        }
        if (nodeIds.has(node.id)) {
          pushIssue(issues, { code: "invalid-obsidian-canvas-json", message: `Canvas node id is duplicated: ${node.id}`, path: file });
        }
        nodeIds.add(node.id);
        if (node.type === "file") {
          if (!node.file || !isRelativeVaultPath(node.file)) {
            pushIssue(issues, { code: "invalid-obsidian-canvas-json", message: "Canvas file node must use a relative vault path", path: file });
            continue;
          }
          const targetFullPath = vaultFsPath(vaultRoot, node.file);
          const targetStat = await fs.lstat(targetFullPath).catch(() => null);
          const realTargetPath = targetStat ? await fs.realpath(targetFullPath).catch(() => null) : null;
          if (!targetStat || targetStat.isSymbolicLink() || !targetStat.isFile() || !isContainedRealPath(realVaultRoot, realTargetPath)) {
            pushIssue(issues, { code: "invalid-obsidian-canvas-json", message: `Canvas file node target is missing or unsafe: ${node.file}`, path: file });
            continue;
          }
          if (node.subpath !== undefined) {
            if (typeof node.subpath !== "string" || !node.subpath.startsWith("#") || node.subpath.slice(1).trim().length === 0) {
              pushIssue(issues, {
                code: "invalid-obsidian-canvas-json",
                message: `Canvas file node subpath is invalid: ${String(node.subpath)}`,
                path: file
              });
            } else {
              const anchor = node.subpath.slice(1).trim();
              if (!anchorExistsInVault({ target: node.file, anchor }, markdownHeadings, baseViews)) {
                pushIssue(issues, {
                  code: "invalid-obsidian-canvas-json",
                  message: `Canvas file node subpath is missing: ${node.file}${node.subpath}`,
                  path: file
                });
              }
            }
          }
        }
      }
      for (const edge of canvas.edges) {
        if (!edge.fromNode || !nodeIds.has(edge.fromNode) || !edge.toNode || !nodeIds.has(edge.toNode)) {
          pushIssue(issues, {
            code: "invalid-obsidian-canvas-json",
            message: `Canvas edge endpoint is missing: ${edge.id ?? "unnamed-edge"}`,
            path: file
          });
        }
      }
    } catch {
      pushIssue(issues, { code: "invalid-obsidian-canvas-json", message: "Canvas JSON is invalid", path: file });
    }
  }
}

async function verifyShotReviewPages(vaultRoot: string, files: string[], issues: VerificationIssue[]): Promise<void> {
  for (const file of files.filter((filePath) => filePath.startsWith("02_按镜头联查/单镜头/") && filePath.toLowerCase().endsWith(".md"))) {
    const content = await fs.readFile(vaultFsPath(vaultRoot, file), "utf8");
    const frontmatter = readFrontmatter(content);
    const shotId = frontmatterValue(frontmatter ?? {}, "shotId") ?? path.basename(file, ".md");
    if (frontmatterValue(frontmatter ?? {}, "reviewMode") !== obsidianPropertyValues.reviewMode.immersive) {
      pushIssue(issues, { code: "invalid-obsidian-shot-review", message: `Shot review page is missing immersive review mode: ${file}`, path: file });
    }
    for (const marker of requiredShotReviewMarkers) {
      if (!content.includes(marker)) {
        pushIssue(issues, { code: "invalid-obsidian-shot-review", message: `Shot review page is missing marker: ${marker}`, path: file });
      }
    }
    const reviewCanvasPath = shotReviewCanvasPath(shotId);
    if (!content.includes(`[[${reviewCanvasPath}`) || !(await fs.pathExists(vaultFsPath(vaultRoot, reviewCanvasPath)))) {
      pushIssue(issues, { code: "invalid-obsidian-shot-review", message: `Shot review canvas is missing or not linked: ${reviewCanvasPath}`, path: file });
    }
  }
}

function manifestEntryByVaultPath(manifest: ObsidianProjectionManifest | null): Map<string, ObsidianProjectionManifestEntry> {
  const entries = new Map<string, ObsidianProjectionManifestEntry>();
  for (const entry of manifest?.files ?? []) {
    entries.set(entry.vaultPath, entry);
  }
  return entries;
}

function isValidManifest(manifest: ObsidianProjectionManifest): boolean {
  return (
    (manifest.schemaVersion === 1 || manifest.schemaVersion === 2) &&
    manifest.generator === "cranefilm" &&
    typeof manifest.projectRoot === "string" &&
    Array.isArray(manifest.files)
  );
}

async function verifyManifest(projectRoot: string, vaultRoot: string, issues: VerificationIssue[]): Promise<ObsidianProjectionManifest | null> {
  const manifestFile = vaultFsPath(vaultRoot, projectionManifestPath);
  if (!(await fs.pathExists(manifestFile))) {
    pushIssue(issues, { code: "missing-obsidian-manifest", message: "Missing Obsidian projection manifest", path: projectionManifestPath });
    return null;
  }

  let manifest: ObsidianProjectionManifest;
  try {
    manifest = await readProjectionManifest(vaultRoot) as ObsidianProjectionManifest;
  } catch {
    pushIssue(issues, { code: "invalid-obsidian-manifest", message: "Obsidian projection manifest JSON is invalid", path: projectionManifestPath });
    return null;
  }
  if (!manifest || !isValidManifest(manifest)) {
    pushIssue(issues, { code: "invalid-obsidian-manifest", message: "Obsidian projection manifest schema is invalid", path: projectionManifestPath });
    return null;
  }
  if (
    containsUnsafeManifestString(manifest) ||
    path.isAbsolute(manifest.projectRoot) ||
    (manifest.projectRootRelativePath && path.isAbsolute(manifest.projectRootRelativePath))
  ) {
    pushIssue(issues, { code: "invalid-obsidian-manifest", message: "Obsidian projection manifest contains an unsafe local path", path: projectionManifestPath });
    return null;
  }

  const realVaultRoot = await fs.realpath(vaultRoot).catch(() => null);
  const realProjectRoot = await fs.realpath(projectRoot).catch(() => null);

  for (const entry of manifest.files) {
    if (!entry.vaultPath || !isRelativeVaultPath(entry.vaultPath) || !entry.contentHash) {
      pushIssue(issues, { code: "invalid-obsidian-manifest", message: "Obsidian projection manifest entry is invalid", path: projectionManifestPath });
      continue;
    }
    const fullPath = vaultFsPath(vaultRoot, entry.vaultPath);
    const fullStat = await fs.lstat(fullPath).catch(() => null);
    if (!fullStat) {
      pushIssue(issues, { code: "missing-obsidian-manifest-file", message: `Manifest file is missing: ${entry.vaultPath}`, path: entry.vaultPath });
      continue;
    }
    if (fullStat.isSymbolicLink()) {
      pushIssue(issues, { code: "invalid-obsidian-manifest", message: `Manifest file must not be a symlink: ${entry.vaultPath}`, path: entry.vaultPath });
      continue;
    }
    if (!fullStat.isFile()) {
      pushIssue(issues, { code: "missing-obsidian-manifest-file", message: `Manifest file is not a regular file: ${entry.vaultPath}`, path: entry.vaultPath });
      continue;
    }
    const realFullPath = await fs.realpath(fullPath).catch(() => null);
    if (!isContainedRealPath(realVaultRoot, realFullPath)) {
      pushIssue(issues, { code: "invalid-obsidian-manifest", message: `Manifest file resolves outside vault: ${entry.vaultPath}`, path: entry.vaultPath });
      continue;
    }
    const content = await fs.readFile(realFullPath!, "utf8");
    if (hashContent(content) !== entry.contentHash) {
      pushIssue(issues, { code: "obsidian-manifest-hash-mismatch", message: `Manifest hash does not match generated file: ${entry.vaultPath}`, path: entry.vaultPath });
    }
    if (entry.sourcePath) {
      if (!isRelativeVaultPath(entry.sourcePath)) {
        pushIssue(issues, { code: "obsidian-manifest-source-mismatch", message: `Manifest source path does not resolve: ${entry.sourcePath}`, path: entry.vaultPath });
      } else {
        const sourcePath = sourceFsPath(projectRoot, entry.sourcePath);
        const sourceStat = await fs.lstat(sourcePath).catch(() => null);
        const realSourcePath = sourceStat ? await fs.realpath(sourcePath).catch(() => null) : null;
        if (!sourceStat || sourceStat.isSymbolicLink() || !sourceStat.isFile() || !isContainedRealPath(realProjectRoot, realSourcePath)) {
          pushIssue(issues, { code: "obsidian-manifest-source-mismatch", message: `Manifest source path does not resolve: ${entry.sourcePath}`, path: entry.vaultPath });
        } else if (manifest.schemaVersion === 2 && entry.sourceContentHash) {
          if (hashContent(await fs.readFile(realSourcePath!, "utf8")) !== entry.sourceContentHash) {
            pushIssue(issues, {
              code: "obsidian-view-stale",
              message: `Obsidian projection is stale for source file: ${entry.sourcePath}`,
              path: entry.vaultPath
            });
          }
        }
      }
    }
  }
  return manifest;
}

async function verifyUnprojectedSources(
  projectRoot: string,
  manifest: ObsidianProjectionManifest | null,
  files: string[],
  issues: VerificationIssue[]
): Promise<void> {
  if (!manifest) {
    return;
  }
  const currentSourceFiles = await scanProjectForObsidian(projectRoot);
  const projectedSourcePaths = new Set(
    manifest.files.map((entry) => entry.sourcePath).filter((sourcePath): sourcePath is string => Boolean(sourcePath))
  );
  const existingVaultFiles = new Set(files);
  const checkedShots = new Set<string>();

  for (const sourceFile of currentSourceFiles) {
    if (!projectedSourcePaths.has(sourceFile.sourcePath)) {
      pushIssue(issues, {
        code: "obsidian-view-stale",
        message: `Obsidian projection is missing source file: ${sourceFile.sourcePath}`,
        path: sourceFile.sourcePath
      });
    }
    if (sourceFile.shotId && !checkedShots.has(sourceFile.shotId)) {
      checkedShots.add(sourceFile.shotId);
      const shotPage = singleShotPagePath(sourceFile.shotId);
      if (!existingVaultFiles.has(shotPage)) {
        pushIssue(issues, {
          code: "obsidian-view-stale",
          message: `Obsidian projection is missing shot review page: ${shotPage}`,
          path: shotPage
        });
      }
    }
  }
}

async function verifyGeneratedMarkdown(
  projectRoot: string,
  vaultRoot: string,
  files: string[],
  manifest: ObsidianProjectionManifest | null,
  issues: VerificationIssue[]
): Promise<void> {
  const manifestEntries = manifestEntryByVaultPath(manifest);
  const realProjectRoot = await fs.realpath(projectRoot).catch(() => null);
  for (const file of files.filter((filePath) => filePath.toLowerCase().endsWith(".md"))) {
    const content = await fs.readFile(vaultFsPath(vaultRoot, file), "utf8");
    const parsedFrontmatter = readFrontmatterDetailed(content);
    if (parsedFrontmatter.present && !parsedFrontmatter.ok) {
      if (!file.startsWith("04_个人笔记/") || manifestEntries.has(file)) {
        pushIssue(issues, {
          code: "invalid-obsidian-frontmatter",
          message: `Obsidian note YAML frontmatter is invalid: ${parsedFrontmatter.error ?? "parse error"}`,
          path: file
        });
      }
      continue;
    }
    const frontmatter = parsedFrontmatter.values;
    if (!isGeneratedFrontmatter(frontmatter)) {
      continue;
    }
    const sourcePath = frontmatterValue(frontmatter ?? {}, "sourcePath");
    if (!sourcePath) {
      pushIssue(issues, { code: "missing-obsidian-source-path", message: "Generated Obsidian note is missing 源文件路径", path: file });
      continue;
    }
    let sourceValid = false;
    if (isRelativeVaultPath(sourcePath)) {
      const fullSourcePath = sourceFsPath(projectRoot, sourcePath);
      const sourceStat = await fs.lstat(fullSourcePath).catch(() => null);
      const realSourcePath = sourceStat ? await fs.realpath(fullSourcePath).catch(() => null) : null;
      sourceValid = Boolean(
        sourceStat &&
          !sourceStat.isSymbolicLink() &&
          sourceStat.isFile() &&
          isContainedRealPath(realProjectRoot, realSourcePath)
      );
    }
    if (!sourceValid) {
      pushIssue(issues, { code: "broken-obsidian-source-path", message: `Generated Obsidian 源文件路径 does not resolve: ${sourcePath}`, path: file });
    }
    const manifestEntry = manifestEntries.get(file);
    if (manifestEntry?.sourcePath && manifestEntry.sourcePath !== sourcePath) {
      pushIssue(issues, { code: "obsidian-manifest-source-mismatch", message: `Generated note source_path does not match manifest: ${file}`, path: file });
    }
  }
}

async function verifyNoAbsoluteLinks(vaultRoot: string, files: string[], issues: VerificationIssue[]): Promise<void> {
  for (const file of files) {
    const content = await fs.readFile(vaultFsPath(vaultRoot, file), "utf8");
    const searchable = file.toLowerCase().endsWith(".md")
      ? stripInlineCodeSpans(stripFencedCodeBlocks(content))
      : stripInlineCodeSpans(content);
    if (absoluteLinkPattern.test(searchable)) {
      pushIssue(issues, { code: "obsidian-absolute-link", message: "Found absolute link in Obsidian projection", path: file });
    }
  }
}

async function verifyMediaReviewPages(
  projectRoot: string,
  vaultRoot: string,
  issues: VerificationIssue[]
): Promise<void> {
  const expectedPages = await expectedMediaReviewPages(projectRoot);
  if (expectedPages.length === 0) {
    return;
  }
  const existingFiles = new Set(await listVaultFiles(vaultRoot));
  for (const expected of expectedPages) {
    if (existingFiles.has(expected.pagePath)) {
      continue;
    }
    pushIssue(issues, {
      code: "missing-obsidian-dashboard",
      message: `素材记录已存在，但观看层缺少对应的素材审阅页：${expected.pagePath}（来源素材记录：${expected.recordPath}）`,
      path: expected.pagePath
    });
  }
}

/** 按 CommonMark 围栏规则剥离多行代码围栏块（支持 ``` / ~~~ 及长度 >= openLen 的嵌套围栏）。 */
function stripFencedCodeBlocks(content: string): string {
  const lines = content.split(/\r?\n/u);
  const kept: string[] = [];
  let activeFence: { char: "`" | "~"; len: number } | null = null;

  for (const line of lines) {
    if (activeFence !== null) {
      const closeMatch = line.match(/^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/u);
      if (
        closeMatch &&
        closeMatch[1]![0] === activeFence.char &&
        closeMatch[1]!.length >= activeFence.len
      ) {
        activeFence = null;
      }
      continue;
    }

    const openMatch = line.match(/^[ ]{0,3}(`{3,}|~{3,})(.*)$/u);
    if (openMatch) {
      const fence = openMatch[1]!;
      const fenceChar = fence[0] as "`" | "~";
      const info = openMatch[2] ?? "";
      if (fenceChar === "~" || !info.includes("`")) {
        activeFence = { char: fenceChar, len: fence.length };
        continue;
      }
    }

    kept.push(line);
  }

  return kept.join("\n");
}

async function verifyMarkdownLinks(
  vaultRoot: string,
  files: string[],
  markdownHeadings: ReadonlyMap<string, ReadonlySet<string>>,
  baseViews: ReadonlyMap<string, ReadonlySet<string>>,
  issues: VerificationIssue[]
): Promise<void> {
  const existingFiles = new Set(files);
  const wikiLinkPattern = /!?\[\[([^\r\n]+?)\]\]/g;
  for (const file of files.filter((filePath) => filePath.toLowerCase().endsWith(".md"))) {
    const content = await fs.readFile(vaultFsPath(vaultRoot, file), "utf8");
    const searchableContent = stripInlineCodeSpans(stripFencedCodeBlocks(content));
    const markdownTargets = extractMarkdownLinkTargets(searchableContent).flatMap((rawTarget) => {
      const { pathPart, anchor } = splitMarkdownLinkDestinationAndAnchor(rawTarget);
      const combined = anchor ? `${pathPart}${anchor}` : pathPart;
      return vaultLinkTargetCandidates(file, combined, false);
    });
    const wikiTargets = [...searchableContent.matchAll(wikiLinkPattern)].flatMap((match) =>
      vaultLinkTargetCandidates(file, match[1]?.trim() ?? "", true)
    );
    const targets = [...markdownTargets, ...wikiTargets];
    for (const linkTarget of targets) {
      const { target, anchor } = linkTarget;
      if (isOptionalUserNoteTarget(target)) {
        continue;
      }
      if (!isRelativeVaultPath(target) || !existingFiles.has(target)) {
        pushIssue(issues, { code: "broken-obsidian-markdown-link", message: `Obsidian Markdown link target is missing: ${target}`, path: file });
        continue;
      }
      if (!anchorExistsInVault(linkTarget, markdownHeadings, baseViews)) {
        pushIssue(issues, { code: "broken-obsidian-markdown-anchor", message: `Obsidian Markdown link anchor is missing: ${target}#${anchor}`, path: file });
      }
    }
  }
}

function isVaultFilePathString(value: string): boolean {
  return /\.(md|canvas|base)$/i.test(value);
}

function verifyJsonVaultPathStrings(vaultPath: string, value: unknown, existingFiles: Set<string>, issues: VerificationIssue[]): void {
  for (const item of collectJsonStrings(value)) {
    if (!isVaultFilePathString(item)) {
      continue;
    }
    if (!isRelativeVaultPath(item) || !existingFiles.has(item)) {
      pushIssue(issues, { code: "invalid-obsidian-ui-config", message: `Optional Obsidian UI config path is missing or unsafe: ${item}`, path: vaultPath });
    }
  }
}

async function verifyOptionalUiConfig(vaultRoot: string, files: string[], issues: VerificationIssue[]): Promise<void> {
  const existingFiles = new Set(files);
  async function readUiJson(vaultPath: string): Promise<unknown | null> {
    try {
      const value = await fs.readJson(vaultFsPath(vaultRoot, vaultPath));
      if (containsUnsafePathString(value)) {
        pushIssue(issues, { code: "invalid-obsidian-ui-config", message: `Optional Obsidian UI config contains an absolute path: ${vaultPath}`, path: vaultPath });
      }
      verifyJsonVaultPathStrings(vaultPath, value, existingFiles, issues);
      return value;
    } catch {
      pushIssue(issues, { code: "invalid-obsidian-ui-config", message: `Optional Obsidian UI config JSON is invalid: ${vaultPath}`, path: vaultPath });
      return null;
    }
  }

  const directUiRoot = vaultFsPath(vaultRoot, ".obsidian");
  for (const file of await listDirectJsonFiles(directUiRoot)) {
    await readUiJson(`.obsidian/${file}`);
  }

  const suggestedDirPath = vaultFsPath(vaultRoot, suggestedUiDir);
  if (!(await fs.pathExists(suggestedDirPath))) {
    return;
  }

  const suggestedFiles = new Set(await listJsonFiles(suggestedDirPath));
  for (const file of requiredSuggestedUiFiles) {
    if (!suggestedFiles.has(file)) {
      pushIssue(issues, { code: "invalid-obsidian-ui-config", message: `Optional Obsidian UI suggestion is missing: ${suggestedUiDir}/${file}`, path: `${suggestedUiDir}/${file}` });
    }
  }

  const suggestedJson = new Map<string, unknown | null>();
  for (const file of suggestedFiles) {
    suggestedJson.set(file, await readUiJson(`${suggestedUiDir}/${file}`));
  }

  const bookmarksPath = `${suggestedUiDir}/bookmarks.json`;
  const bookmarks = suggestedJson.get("bookmarks.json") ?? null;
  if (bookmarks) {
    const bookmarkStrings = new Set(collectJsonStrings(bookmarks));
    for (const requiredPath of requiredBookmarkPaths) {
      if (!bookmarkStrings.has(requiredPath)) {
        pushIssue(issues, {
          code: "invalid-obsidian-ui-config",
          message: `Optional Obsidian UI bookmarks are missing route: ${requiredPath}`,
          path: bookmarksPath
        });
      }
    }
  }

  const workspacePath = `${suggestedUiDir}/workspace.json`;
  const workspace = suggestedJson.get("workspace.json") ?? null;
  if (workspace) {
    const workspaceStrings = new Set(collectJsonStrings(workspace));
    for (const requiredPath of requiredWorkspacePaths) {
      if (!workspaceStrings.has(requiredPath)) {
        pushIssue(issues, {
          code: "invalid-obsidian-ui-config",
          message: `Optional Obsidian UI workspace is missing route: ${requiredPath}`,
          path: workspacePath
        });
      }
    }
  }
}

export async function verifyObsidianVault({ projectRoot, vaultRoot }: VerifyObsidianOptions): Promise<VerificationResult> {
  const issues: VerificationIssue[] = [];
  const resolvedProjectRoot = path.resolve(projectRoot);
  const resolvedVaultRoot = path.resolve(vaultRoot);
  const sourceRootIssues = await projectRootIssues(resolvedProjectRoot);
  if (sourceRootIssues.length > 0) {
    return { ok: false, issues: sourceRootIssues };
  }
  const { config, issues: configIssues } = await readProjectConfig(resolvedProjectRoot);
  if (!config) {
    return { ok: false, issues: configIssues };
  }
  const optionalStepDirs = new Set(["07_发布物料"]);
  for (const stepDir of activeStepDirs(config)) {
    const stepPath = path.join(resolvedProjectRoot, stepDir);
    if (!(await fs.pathExists(stepPath)) || !(await fs.stat(stepPath)).isDirectory()) {
      if (!(await fs.pathExists(stepPath)) && optionalStepDirs.has(stepDir)) {
        continue;
      }
      return {
        ok: false,
        issues: [{ code: "invalid-export-project", message: `Source project is missing Step directory: ${stepDir}`, path: stepDir }]
      };
    }
  }
  const vaultStat = await fs.lstat(resolvedVaultRoot).catch((error: unknown) => {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return null;
    throw error;
  });
  if (!vaultStat) {
    return {
      ok: false,
      issues: [{ code: "missing-obsidian-dashboard", message: "Obsidian vault projection directory does not exist", path: resolvedVaultRoot }]
    };
  }
  if (vaultStat.isSymbolicLink()) {
    return {
      ok: false,
      issues: [{ code: "obsidian-vault-not-directory", message: "Obsidian vault projection path must not be a symbolic link", path: resolvedVaultRoot }]
    };
  }
  if (!vaultStat.isDirectory()) {
    return {
      ok: false,
      issues: [{ code: "obsidian-vault-not-directory", message: "Obsidian vault projection path must be a directory", path: resolvedVaultRoot }]
    };
  }

  const files = await listVaultFiles(resolvedVaultRoot);
  const markdownHeadings = await markdownHeadingIndex(resolvedVaultRoot, files);
  const baseViews = await baseViewIndex(resolvedVaultRoot, files);
  await verifyRequiredFiles(resolvedVaultRoot, issues);
  await verifyCanvasFiles(resolvedVaultRoot, files, markdownHeadings, baseViews, issues);
  const manifest = await verifyManifest(resolvedProjectRoot, resolvedVaultRoot, issues);
  await verifyUnprojectedSources(resolvedProjectRoot, manifest, files, issues);
  await verifyStageReviewHubs(resolvedVaultRoot, files, issues);
  await verifyAgentHandoff(resolvedProjectRoot, resolvedVaultRoot, files, issues);
  await verifyShotReviewPages(resolvedVaultRoot, files, issues);
  await verifyMediaReviewPages(resolvedProjectRoot, resolvedVaultRoot, issues);
  await verifyGeneratedMarkdown(resolvedProjectRoot, resolvedVaultRoot, files, manifest, issues);
  await verifyNoAbsoluteLinks(resolvedVaultRoot, files, issues);
  await verifyMarkdownLinks(resolvedVaultRoot, files, markdownHeadings, baseViews, issues);
  await verifyOptionalUiConfig(resolvedVaultRoot, files, issues);
  return { ok: issues.length === 0, issues };
}
