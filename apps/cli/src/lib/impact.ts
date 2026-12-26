import fs from "fs-extra";
import path from "node:path";

import { CliUserError } from "./cli-errors.js";
import { CONTENT_ROOT_DIRECTORY, STEP_DIR_BY_NUMBER, WORKFLOW_STEPS } from "./constants.js";
import {
  collectLockedPromptOverrides,
  readShotOverridesForAssemble,
  type LockedShotOverrideSummary
} from "./content-assemble.js";
import { buildContentTree, hasMigrationSnapshot, resolveContentMode } from "./content-tree.js";
import { assertNoSymlinkInsideRoot } from "./fs-utils.js";
import {
  declaredReferenceAssetTokens,
  extractDeclaredTokenFileLinks,
  extractReferenceAssets
} from "./reference-assets.js";
import { parseSettingDocument } from "./setting-models.js";
import {
  buildShotGraph,
  shotGroupIdFromPath,
  shotIdFromFileName,
  type ShotGraph,
  type ShotGraphFile
} from "./shot-graph.js";
import { buildLibTvPlan } from "./libtv/assets.js";
import { readState } from "./libtv/project-binding.js";

export interface ImpactFileHit {
  /** Project-relative POSIX path. */
  relPath: string;
  step: number;
  stepDir: string;
  stepLabel: string;
  groupId?: string;
  shotId?: string;
  /** 内容树模式下命中分镜文件时的分镜身份（storyboard-01）；旧格式项目不填。 */
  storyboardId?: string;
  occurrences: number;
}

export interface ImpactResult {
  keyword: string;
  matches: ImpactFileHit[];
  reviewCandidates: ImpactFileHit[];
  affectedShots: string[];
  notes: string[];
  lockedAffectedShots?: LockedShotOverrideSummary[];
}

const stepByDirectory = new Map<string, { step: number; label: string }>();
for (const item of WORKFLOW_STEPS) {
  stepByDirectory.set(item.directory, { step: item.step, label: item.label });
}

/** 内容树（03_分镜与镜头/）的步骤归类：它是步骤三的正文。 */
const CONTENT_TREE_STEP = 3;
const CONTENT_TREE_STEP_LABEL = "分镜与镜头";

function normalizeRelPath(value: string): string {
  return value.replace(/\\/g, "/");
}

/**
 * 内容树（03_分镜与镜头/）在影响分析里的检索索引。
 *
 * 在内容树模式下提供精确的 shotId / groupId / storyboardId 映射。旧格式项目返回 null。
 */
interface ContentTreeIndex {
  /** 项目相对路径，正斜杠。 */
  files: string[];
  shotIdByPath: Map<string, string>;
  groupIdByPath: Map<string, string>;
  storyboardIdByPath: Map<string, string>;
}

async function readContentTreeIndex(projectRoot: string): Promise<ContentTreeIndex | null> {
  const resolution = await resolveContentMode(projectRoot);
  if (!resolution.supported || resolution.mode !== "content-tree" || !resolution.contentRootExists) {
    return null;
  }
  const tree = await buildContentTree(projectRoot);
  const files: string[] = [];
  const seenFiles = new Set<string>();
  const shotIdByPath = new Map<string, string>();
  const groupIdByPath = new Map<string, string>();
  const storyboardIdByPath = new Map<string, string>();
  const storyboardCountByPath = new Map<string, number>();

  const pushUniqueFile = (relPath: string): void => {
    if (!seenFiles.has(relPath)) {
      seenFiles.add(relPath);
      files.push(relPath);
    }
  };

  const register = (relPath: string, groupId: string, shotId: string): void => {
    pushUniqueFile(relPath);
    shotIdByPath.set(relPath, shotId);
    groupIdByPath.set(relPath, groupId);
  };

  for (const relPath of [tree.shotOverviewRelPath, tree.storyboardOverviewRelPath]) {
    if (await fs.pathExists(path.join(projectRoot, ...relPath.split("/")))) {
      pushUniqueFile(relPath);
    }
  }
  for (const scene of tree.scenes) {
    if (await fs.pathExists(path.join(projectRoot, ...scene.overviewRelPath.split("/")))) {
      pushUniqueFile(scene.overviewRelPath);
    }
    for (const group of scene.groups) {
      if (await fs.pathExists(path.join(projectRoot, ...group.overviewRelPath.split("/")))) {
        pushUniqueFile(group.overviewRelPath);
      }
    }
  }
  for (const shot of tree.shots) {
    if (await fs.pathExists(path.join(projectRoot, ...shot.relPath.split("/")))) {
      register(shot.relPath, shot.groupId, shot.shotId);
    }
    for (const storyboard of shot.storyboards) {
      register(storyboard.relPath, shot.groupId, shot.shotId);
      const nextCount = (storyboardCountByPath.get(storyboard.relPath) ?? 0) + 1;
      storyboardCountByPath.set(storyboard.relPath, nextCount);
      if (nextCount === 1 && storyboard.relPath !== shot.relPath) {
        storyboardIdByPath.set(storyboard.relPath, storyboard.document.storyboardId);
      } else {
        storyboardIdByPath.delete(storyboard.relPath);
      }
    }
  }
  return { files, shotIdByPath, groupIdByPath, storyboardIdByPath };
}

const IGNORED_IMPACT_DIRS = new Set([
  "_媒体",
  "_衔接帧",
  "已迁移",
  ".git",
  ".tmp",
  ".cranefilm",
  "raw",
  "media",
  "full-comments",
  "browser-profile",
  "cookies",
  "_inbox"
]);

async function safeReadTextInsideRoot(projectRoot: string, absPath: string): Promise<string | null> {
  try {
    await assertNoSymlinkInsideRoot(projectRoot, absPath, "Impact scan target");
  } catch {
    return null;
  }
  const stat = await fs.lstat(absPath).catch(() => null);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
    return null;
  }
  return fs.readFile(absPath, "utf8");
}

async function walkMarkdownFiles(projectRoot: string, root: string, current = root): Promise<string[]> {
  try {
    await assertNoSymlinkInsideRoot(projectRoot, current, "Impact scan directory");
  } catch {
    return [];
  }
  const dirStat = await fs.lstat(current).catch(() => null);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return [];
  }
  const entries = await fs.readdir(current, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      continue;
    }
    if (entry.isDirectory() && IGNORED_IMPACT_DIRS.has(entry.name)) {
      continue;
    }
    const fullPath = path.join(current, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walkMarkdownFiles(projectRoot, root, fullPath)));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      files.push(normalizeRelPath(path.relative(root, fullPath)));
    }
  }
  return files.sort();
}

function countOccurrences(content: string, needle: string): number {
  const source = content.toLocaleLowerCase();
  const target = needle.toLocaleLowerCase();
  if (target.length === 0) {
    return 0;
  }
  let count = 0;
  let index = 0;
  while ((index = source.indexOf(target, index)) !== -1) {
    count += 1;
    index += target.length;
  }
  return count;
}

function splitAnchoredRelPath(relPath: string): { barePath: string; anchor: string } {
  const hashIndex = relPath.indexOf("#");
  if (hashIndex === -1) {
    return { barePath: relPath, anchor: "" };
  }
  return {
    barePath: relPath.slice(0, hashIndex),
    anchor: relPath.slice(hashIndex + 1)
  };
}

function shotIdFromAnchor(anchor: string): string | undefined {
  const matched = anchor.match(/^(shot-\d+[a-z]?)(?:$|[-_])/iu);
  return matched?.[1] ? matched[1].toLowerCase() : undefined;
}

function indexGraphFilesByRelPath(graph: ShotGraph): Map<string, ShotGraphFile> {
  const byRelPath = new Map<string, ShotGraphFile>();
  for (const file of graph.files) {
    if (!byRelPath.has(file.relPath)) {
      byRelPath.set(file.relPath, file);
    }
  }
  return byRelPath;
}

function toHit(
  relPath: string,
  stepDir: string,
  occurrences: number,
  contentTree?: ContentTreeIndex | null,
  graphFileByRelPath?: Map<string, ShotGraphFile>
): ImpactFileHit {
  const meta = stepByDirectory.get(stepDir);
  const { barePath, anchor } = splitAnchoredRelPath(relPath);
  const fileName = path.posix.basename(barePath);
  const graphFile = graphFileByRelPath?.get(relPath);
  // 内容树里既有镜头文件，也有两张总表、场总览、镜头组总览；按目录判断，
  // 这些文件都要归到步骤三的正文口径里，不能因为不是镜头文件就退化成 -1。
  const inContentTree = stepDir === CONTENT_ROOT_DIRECTORY;
  const hit: ImpactFileHit = {
    relPath,
    // 内容树是正文唯一事实源，归到步骤三分镜与镜头的口径里；
    // stepDir 取内容树目录名（03_分镜与镜头），另用 stepLabel 说明。
    step: inContentTree ? CONTENT_TREE_STEP : (meta?.step ?? -1),
    stepDir,
    stepLabel: inContentTree ? CONTENT_TREE_STEP_LABEL : (meta?.label ?? stepDir),
    groupId:
      contentTree?.groupIdByPath.get(relPath) ??
      graphFile?.groupId ??
      shotGroupIdFromPath(barePath),
    shotId:
      contentTree?.shotIdByPath.get(relPath) ??
      graphFile?.shotId ??
      (anchor ? shotIdFromAnchor(anchor) : undefined) ??
      shotIdFromFileName(fileName),
    occurrences
  };
  const storyboardId = contentTree?.storyboardIdByPath.get(relPath);
  if (storyboardId) {
    hit.storyboardId = storyboardId;
  }
  return hit;
}

function shotIdsForPath(graph: ShotGraph, relPath: string, contentTree?: ContentTreeIndex | null): string[] {
  // 内容树的镜头汇总与分镜文件直接带镜头身份：命中分镜时也能落到所属镜头。
  const contentTreeShotId = contentTree?.shotIdByPath.get(relPath);
  if (contentTreeShotId) {
    return [contentTreeShotId];
  }
  const matching = graph.files.filter(
    (file) => file.relPath === relPath || (!relPath.includes("#") && file.relPath.startsWith(`${relPath}#`))
  );
  if (matching.length > 0) {
    return [...new Set(matching.map((file) => file.shotId).filter((value): value is string => Boolean(value)))];
  }
  const shotId = shotIdFromFileName(path.posix.basename(relPath));
  return shotId ? [shotId] : [];
}

function collectShotDownstream(
  graph: ShotGraph,
  relPath: string,
  sourceStep: number,
  seen: Set<string>,
  contentTree?: ContentTreeIndex | null
): void {
  for (const shotId of shotIdsForPath(graph, relPath, contentTree)) {
    for (const shot of graph.shots.filter((candidate) => candidate.id === shotId)) {
      if (sourceStep === 3 && shot.storyboard && shot.storyboard.relPath !== relPath) {
        seen.add(shot.storyboard.relPath);
      }
      if (sourceStep <= 3) {
        for (const file of shot.imagePrompts) {
          seen.add(file.relPath);
        }
      }
      if (sourceStep <= 4 && shot.videoPrompt) {
        seen.add(shot.videoPrompt.relPath);
      }
    }
  }
}

function collectReferenceTokenFiles(
  projectRoot: string,
  matchedTokens: string[],
  directPaths: Set<string>,
  contentTree?: ContentTreeIndex | null
): Promise<Set<string>> {
  return collectFilesContainingAny(projectRoot, matchedTokens, directPaths, contentTree);
}

async function collectFilesContainingAny(
  projectRoot: string,
  needles: string[],
  directPaths: Set<string>,
  contentTree?: ContentTreeIndex | null
): Promise<Set<string>> {
  const result = new Set<string>();
  if (needles.length === 0) {
    return result;
  }
  const normalizedNeedles = needles.map((needle) => needle.toLocaleLowerCase()).filter((needle) => needle.length > 0);
  if (normalizedNeedles.length === 0) {
    return result;
  }
  const seenScanned = new Set<string>();
  for (const item of WORKFLOW_STEPS) {
    if (contentTree !== null && item.directory === CONTENT_ROOT_DIRECTORY) {
      continue;
    }
    const stepRoot = path.join(projectRoot, item.directory);
    if (!(await fs.pathExists(stepRoot))) {
      continue;
    }
    const relFiles = await walkMarkdownFiles(projectRoot, stepRoot);
    for (const withinStep of relFiles) {
      const relPath = normalizeRelPath(path.posix.join(item.directory, withinStep));
      if (directPaths.has(relPath) || seenScanned.has(relPath)) {
        continue;
      }
      seenScanned.add(relPath);
      if (await hasMigrationSnapshot(projectRoot, relPath)) {
        continue;
      }
      const content = await safeReadTextInsideRoot(projectRoot, path.join(projectRoot, ...relPath.split("/")));
      if (content === null) {
        continue;
      }
      const lower = content.toLocaleLowerCase();
      if (normalizedNeedles.some((needle) => lower.includes(needle))) {
        result.add(relPath);
      }
    }
  }
  for (const relPath of contentTree?.files ?? []) {
    if (directPaths.has(relPath) || seenScanned.has(relPath)) {
      continue;
    }
    seenScanned.add(relPath);
    const content = await safeReadTextInsideRoot(projectRoot, path.join(projectRoot, ...relPath.split("/")));
    if (content === null) {
      continue;
    }
    const lower = content.toLocaleLowerCase();
    if (normalizedNeedles.some((needle) => lower.includes(needle))) {
      result.add(relPath);
    }
  }
  return result;
}

function matchedReferenceTokens(content: string, keyword: string): string[] {
  const keywordLower = keyword.toLocaleLowerCase();
  return extractReferenceAssets(content)
    .map((asset) => asset.token)
    .filter((token) => token.toLocaleLowerCase().includes(keywordLower));
}

function matchedStep2EntityTokens(relPath: string, content: string, keyword: string): string[] {
  const tokens = new Set<string>(matchedReferenceTokens(content, keyword));
  const keywordLower = keyword.toLocaleLowerCase();
  const parsed = parseSettingDocument(content, relPath);
  let matchedAnyItem = false;

  for (const item of parsed.items) {
    const itemMatches =
      item.name.toLocaleLowerCase().includes(keywordLower) ||
      item.raw.toLocaleLowerCase().includes(keywordLower) ||
      item.id.toLocaleLowerCase().includes(keywordLower);
    const matchingChildren = item.children.filter(
      (child) =>
        itemMatches ||
        child.name.toLocaleLowerCase().includes(keywordLower) ||
        child.raw.toLocaleLowerCase().includes(keywordLower) ||
        child.id.toLocaleLowerCase().includes(keywordLower)
    );
    if (itemMatches || matchingChildren.length > 0) {
      matchedAnyItem = true;
      for (const asset of declaredReferenceAssetTokens(item.raw, { relPath })) {
        tokens.add(asset.token);
      }
      for (const asset of extractReferenceAssets(item.raw)) {
        tokens.add(asset.token);
      }
      for (const token of extractDeclaredTokenFileLinks(item.raw, relPath).keys()) {
        tokens.add(token);
      }
      for (const child of matchingChildren) {
        for (const asset of extractReferenceAssets(child.raw)) {
          tokens.add(asset.token);
        }
        for (const token of extractDeclaredTokenFileLinks(child.raw, relPath).keys()) {
          tokens.add(token);
        }
      }
    }
  }

  // Single-entity Step 2 file: propagate all tokens declared by this entity document
  // (e.g. `@林小满三视图` declared in header or `## 参考资产` when body detail changed).
  if (parsed.items.length <= 1 && (matchedAnyItem || content.toLocaleLowerCase().includes(keywordLower))) {
    for (const asset of declaredReferenceAssetTokens(content, { relPath })) {
      tokens.add(asset.token);
    }
    for (const token of extractDeclaredTokenFileLinks(content, relPath).keys()) {
      tokens.add(token);
    }
  }

  return [...tokens];
}

function matchedSettingRefNeedles(relPath: string, content: string, keyword: string): string[] {
  const parsed = parseSettingDocument(content, relPath);
  if (!parsed) {
    return [];
  }
  const keywordLower = keyword.toLocaleLowerCase();
  const needles = new Set<string>();
  for (const item of parsed.items) {
    const itemMatches =
      item.name.toLocaleLowerCase().includes(keywordLower) ||
      item.raw.toLocaleLowerCase().includes(keywordLower) ||
      item.id.toLocaleLowerCase().includes(keywordLower);
    if (itemMatches && item.id) {
      needles.add(`ref:${item.id}`);
    }
    for (const child of item.children) {
      const childMatches =
        itemMatches ||
        child.name.toLocaleLowerCase().includes(keywordLower) ||
        child.raw.toLocaleLowerCase().includes(keywordLower) ||
        child.id.toLocaleLowerCase().includes(keywordLower);
      if (childMatches && child.id) {
        needles.add(`ref:${child.id}`);
      }
    }
  }
  return [...needles];
}

export async function analyzeImpact(projectRoot: string, keyword: string): Promise<ImpactResult> {
  const trimmed = keyword.trim();
  if (trimmed.length === 0) {
    throw new CliUserError("Impact keyword must not be empty.");
  }

  const contentTree = await readContentTreeIndex(projectRoot);
  const matches = new Map<string, ImpactFileHit>();
  for (const item of WORKFLOW_STEPS) {
    if (contentTree !== null && item.directory === CONTENT_ROOT_DIRECTORY) {
      continue;
    }
    const stepRoot = path.join(projectRoot, item.directory);
    if (!(await fs.pathExists(stepRoot))) {
      continue;
    }
    const relFiles = await walkMarkdownFiles(projectRoot, stepRoot);
    for (const withinStep of relFiles) {
      const relPath = normalizeRelPath(path.posix.join(item.directory, withinStep));
      if (await hasMigrationSnapshot(projectRoot, relPath)) {
        continue;
      }
      const content = await safeReadTextInsideRoot(projectRoot, path.join(projectRoot, ...relPath.split("/")));
      if (content === null) {
        continue;
      }
      const count = countOccurrences(content, trimmed);
      if (count > 0) {
        matches.set(relPath, toHit(relPath, item.directory, count, contentTree));
      }
    }
  }
  // 内容树（03_分镜与镜头/）是正文唯一事实源，携带精确的镜头与分镜身份。
  for (const relPath of contentTree?.files ?? []) {
    const content = await safeReadTextInsideRoot(projectRoot, path.join(projectRoot, ...relPath.split("/")));
    if (content === null) {
      continue;
    }
    const count = countOccurrences(content, trimmed);
    if (count > 0) {
      matches.set(relPath, toHit(relPath, CONTENT_ROOT_DIRECTORY, count, contentTree));
    }
  }

  const directPaths = new Set(matches.keys());
  const reviewPaths = new Set<string>();
  const graph = await buildShotGraph(projectRoot);

  // Shot-chain propagation: Step 3/4/5 changes imply later files in the same shot.
  for (const hit of matches.values()) {
    if (hit.step === 3 || hit.step === 4 || hit.step === 5) {
      collectShotDownstream(graph, hit.relPath, hit.step, reviewPaths, contentTree);
    }
  }

  // Reference-token & V6 setting ref propagation: if the keyword corresponds to a declared Step 2 asset
  // (`@角色三视图` / `@场景场景图`) or Step 2 entity body attribute / V6 setting entity (`ref:<settingId>`),
  // find downstream files that carry it.
  const matchedTokens = new Set<string>();
  for (const hit of matches.values()) {
    if (hit.step <= 2) {
      const content = await safeReadTextInsideRoot(projectRoot, path.join(projectRoot, ...hit.relPath.split("/")));
      if (content === null) {
        continue;
      }
      if (hit.step === 2) {
        for (const token of matchedStep2EntityTokens(hit.relPath, content, trimmed)) {
          matchedTokens.add(token);
        }
        for (const refNeedle of matchedSettingRefNeedles(hit.relPath, content, trimmed)) {
          matchedTokens.add(refNeedle);
        }
      } else {
        for (const token of matchedReferenceTokens(content, trimmed)) {
          matchedTokens.add(token);
        }
      }
    }
  }
  const tokenFiles = await collectReferenceTokenFiles(projectRoot, [...matchedTokens], directPaths, contentTree);
  for (const relPath of tokenFiles) {
    reviewPaths.add(relPath);
    const stepDir = relPath.split("/")[0] ?? "";
    if (stepDir === CONTENT_ROOT_DIRECTORY || stepDir === STEP_DIR_BY_NUMBER[3]) {
      collectShotDownstream(graph, relPath, 3, reviewPaths, contentTree);
    } else if (stepDir === STEP_DIR_BY_NUMBER[4] || relPath.startsWith("04_")) {
      collectShotDownstream(graph, relPath, 4, reviewPaths, contentTree);
    }
  }

  // Remove paths that are already direct matches (or anchored entries under a directly matched sheet) from the "additional review" list.
  for (const relPath of reviewPaths) {
    const barePath = relPath.includes("#") ? relPath.slice(0, relPath.indexOf("#")) : relPath;
    if (directPaths.has(relPath) || (barePath !== relPath && directPaths.has(barePath))) {
      reviewPaths.delete(relPath);
    }
  }

  const affectedShots = new Set<string>();
  const allAffected = [...directPaths, ...reviewPaths];
  for (const relPath of allAffected) {
    for (const shotId of shotIdsForPath(graph, relPath, contentTree)) {
      affectedShots.add(shotId);
    }
  }

  const graphFileByRelPath = indexGraphFilesByRelPath(graph);
  const reviewHits = [...reviewPaths]
    .map((relPath) => {
      const stepDir = relPath.split("/")[0] ?? "";
      const direct = matches.get(relPath);
      return toHit(relPath, stepDir, direct?.occurrences ?? 0, contentTree, graphFileByRelPath);
    })
    .sort((left, right) => left.step - right.step || left.relPath.localeCompare(right.relPath));

  const notes = [
    "排序按步骤和路径；`matches` 是直接包含关键词的文件。",
    "`reviewCandidates` 是未直接命中、但位于同镜头下游链或携带匹配 Step 2 参考资产 token 的待复核文件。",
    "这是文本/结构辅助，不等同于完整语义影响分析；仍需按影响面排查手册人工复核色彩、动作、视线、母题等语义影响。"
  ];

  const sortedAffectedShots = [...affectedShots].sort();
  let lockedAffectedShots: LockedShotOverrideSummary[] = [];
  if (sortedAffectedShots.length > 0) {
    const overrides = await readShotOverridesForAssemble(projectRoot);
    lockedAffectedShots = collectLockedPromptOverrides(overrides, {
      filterShotIds: affectedShots
    });
  }

  return {
    keyword: trimmed,
    matches: [...matches.values()].sort((left, right) => left.step - right.step || left.relPath.localeCompare(right.relPath)),
    reviewCandidates: reviewHits,
    affectedShots: sortedAffectedShots,
    notes,
    ...(lockedAffectedShots.length > 0 ? { lockedAffectedShots } : {})
  };
}

export async function analyzeImageNodeImpact(projectRoot: string, imageNode: string): Promise<ImpactResult> {
  const state = await readState(projectRoot);
  const plan = await buildLibTvPlan(projectRoot);
  const reviewPaths = new Set<string>();
  const affectedShots = new Set<string>();

  let matchedNode = false;
  const keyframe = state?.keyframes.find((item) =>
    item.nodeId === imageNode ||
    item.finalNodeId === imageNode ||
    item.refineRounds?.some((round) => round.refineNodeId === imageNode)
  );
  if (keyframe) {
    matchedNode = true;
    affectedShots.add(keyframe.shotId);
    const video = plan.videos.find((candidate) =>
      candidate.groupId === keyframe.groupId && candidate.shotId === keyframe.shotId
    );
    if (video) {
      reviewPaths.add(video.sourcePath);
    }
    const candidate = plan.keyframes.find((candidate) =>
      candidate.groupId === keyframe.groupId && candidate.shotId === keyframe.shotId && candidate.keyframeId === keyframe.keyframeId
    );
    if (candidate) {
      reviewPaths.add(candidate.sourcePath);
    }
  } else {
    const anchor = state?.anchors.find((item) =>
      item.nodeId === imageNode ||
      item.finalNodeId === imageNode ||
      item.refineRounds?.some((round) => round.refineNodeId === imageNode)
    );
    if (anchor) {
      matchedNode = true;
      for (const keyframe of plan.keyframes.filter((candidate) => candidate.referenceTokens.includes(anchor.token))) {
        reviewPaths.add(keyframe.sourcePath);
        affectedShots.add(keyframe.shotId);
        const video = plan.videos.find((candidate) =>
          candidate.groupId === keyframe.groupId && candidate.shotId === keyframe.shotId
        );
        if (video) {
          reviewPaths.add(video.sourcePath);
        }
      }
      for (const video of plan.videos.filter((candidate) => candidate.referenceTokens.includes(anchor.token))) {
        reviewPaths.add(video.sourcePath);
        affectedShots.add(video.shotId);
      }
    }
  }

  const notes = [
    `已按 LibTV 图片节点 ${imageNode} 定位影响面。`,
    "`reviewCandidates` 是会受该首版/精修图影响的 Step 4/5 源文件，需人工复核。",
    "这是执行层节点关联辅助，不代替语义影响分析。"
  ];
  if (!state) {
    notes.push("告警：项目尚未生成 .libtv/state.json，无法确认该图片节点的下游影响，请勿误判为无影响。");
  } else if (!matchedNode) {
    notes.push(`告警：未在 .libtv/state.json 中找到图片节点 ${imageNode}，请核对节点编号是否拼写正确，切勿误判为无下游影响。`);
  }

  const [contentTree, graph] = await Promise.all([
    readContentTreeIndex(projectRoot),
    buildShotGraph(projectRoot)
  ]);
  const graphFileByRelPath = indexGraphFilesByRelPath(graph);
  const reviewHits = [...reviewPaths]
    .map((relPath) => {
      const stepDir = relPath.split("/")[0] ?? "";
      return toHit(relPath, stepDir, 0, contentTree, graphFileByRelPath);
    })
    .sort((left, right) => left.step - right.step || left.relPath.localeCompare(right.relPath));

  const sortedAffectedShots = [...affectedShots].sort();
  let lockedAffectedShots: LockedShotOverrideSummary[] = [];
  if (sortedAffectedShots.length > 0) {
    const overrides = await readShotOverridesForAssemble(projectRoot);
    lockedAffectedShots = collectLockedPromptOverrides(overrides, {
      filterShotIds: affectedShots
    });
  }

  return {
    keyword: `image:${imageNode}`,
    matches: [],
    reviewCandidates: reviewHits,
    affectedShots: sortedAffectedShots,
    notes,
    ...(lockedAffectedShots.length > 0 ? { lockedAffectedShots } : {})
  };
}

/**
 * 命中身份后缀。
 *
 * 旧格式保持原来的 ` [shotId]` 写法；内容树模式命中分镜时，额外标出镜头组与分镜，
 * 说明这一段属于哪个镜头、哪个组。
 */
function hitIdentity(hit: ImpactFileHit): string {
  if (hit.storyboardId) {
    const parts = [hit.groupId, hit.shotId, hit.storyboardId].filter((value): value is string => Boolean(value));
    return ` [${parts.join(" / ")}]`;
  }
  return hit.shotId ? ` [${hit.shotId}]` : "";
}

export function renderImpactResult(result: ImpactResult): string {
  const lines: string[] = [];
  lines.push(`Impact analysis for "${result.keyword}"`);
  lines.push("");
  lines.push(`Direct matches (${result.matches.length}):`);
  for (const hit of result.matches) {
    lines.push(`- [Step ${hit.step} ${hit.stepLabel}] ${hit.relPath} (${hit.occurrences})${hitIdentity(hit)}`);
  }
  lines.push("");
  lines.push(`Additional review candidates (${result.reviewCandidates.length}):`);
  for (const hit of result.reviewCandidates) {
    lines.push(`- [Step ${hit.step} ${hit.stepLabel}] ${hit.relPath}${hitIdentity(hit)}`);
  }
  lines.push("");
  lines.push(`Affected shots (${result.affectedShots.length}): ${result.affectedShots.length > 0 ? result.affectedShots.join(", ") : "none"}`);
  lines.push("");
  for (const note of result.notes) {
    lines.push(`Note: ${note}`);
  }
  if (result.lockedAffectedShots && result.lockedAffectedShots.length > 0) {
    lines.push("");
    lines.push(`受影响的桌面端手工锁定镜头 (${result.lockedAffectedShots.length}):`);
    for (const item of result.lockedAffectedShots) {
      const parts: string[] = [];
      if (item.lockedKeyframeIds.length > 0) {
        parts.push(`关键帧 ${item.lockedKeyframeIds.join("、")}`);
      }
      if (item.videoPromptLocked) {
        parts.push("视频提示词");
      }
      lines.push(`- ${item.shotId}: ${parts.join("；")}（桌面端已手工锁定，上游分镜修改不会自动覆盖锁定文案，请在桌面端核对合并或解锁）`);
    }
  }
  return lines.join("\n");
}
