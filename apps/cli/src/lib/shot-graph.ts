import fs from "fs-extra";
import path from "node:path";

import { STEP4_PROMPT_SHEET_REL_PATH, STEP5_PROMPT_SHEET_REL_PATH, STEP_DIR_BY_NUMBER } from "./constants.js";
import { buildContentTree, hasMigrationSnapshot, resolveContentMode, shotSortKey } from "./content-tree.js";
import {
  extractCopyablePromptFromMarkdown,
  updateCodeFenceState,
  type CodeFenceState
} from "./markdown-fence.js";
import { parseMarkdownLinkDestination, safeDecodeUriPath } from "./reference-assets.js";

export type ShotGraphStep = 3 | 4 | 5;

export interface ShotGraphFile {
  step: ShotGraphStep;
  relPath: string;
  fileName: string;
  content: string;
  sceneId?: string;
  groupId?: string;
  shotId?: string;
  keyframeId?: string;
}

export interface ShotGraphShot {
  id: string;
  sceneId?: string;
  groupId?: string;
  storyboard?: ShotGraphFile;
  imagePrompts: ShotGraphFile[];
  videoPrompt?: ShotGraphFile;
  storyboardSegments: number[];
  videoPromptShots: number[];
  files: ShotGraphFile[];
}

export interface ShotGraphGroup {
  id: string;
  sceneId?: string;
  directoryName: string;
  description?: ShotGraphFile;
  shots: ShotGraphShot[];
}

export interface UnclosedDispatchSection {
  step: 4 | 5;
  relPath: string;
  sceneId?: string;
  groupId?: string;
  shotId?: string;
  keyframeId?: string;
}

export interface DuplicateShotFile {
  shotId: string;
  step: ShotGraphStep;
  relPaths: string[];
}

export interface ShotGroupMismatch {
  shotId: string;
  groupIds: string[];
  relPaths: string[];
}

export interface ShotGraph {
  files: ShotGraphFile[];
  shots: ShotGraphShot[];
  groups: ShotGraphGroup[];
  ungroupedShotFiles: ShotGraphFile[];
  duplicateShotFiles: DuplicateShotFile[];
  groupMismatches: ShotGroupMismatch[];
  unclosedDispatchSections?: UnclosedDispatchSection[];
}

export function shotGroupCompositeKey(sceneId: string | undefined, groupId: string): string {
  return sceneId ? `${sceneId}/${groupId}` : groupId;
}

// 目录名可在编号后带人读短标题：镜头组-001_清晨邀约。身份只取编号。
const groupDirectoryPattern = /^(?:镜头组|shot-group)[-_ ]?(\d{1,4})(?:[_-].*)?$/iu;
const shotFilePattern = /(?:^|[-_ ])(?:镜头|shot)[-_ ]?(\d+[a-z]?)/iu;
const keyframeFilePattern = /(?:关键帧|keyframe)[-_ ]?(\d+)/iu;
const markdownLinkPattern = /\]\((<[^>\r\n]+>(?:\s+(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^)\r\n]*\)))?|[^)\r\n]+)\)/g;

function normalizeRelPath(value: string): string {
  return value.replace(/\\/g, "/");
}

function canonicalNumber(value: string, width: number): string {
  const matched = value.trim().match(/^(\d+)([a-z])?$/iu);
  if (!matched) {
    return Number.parseInt(value, 10).toString().padStart(width, "0");
  }
  const num = Number.parseInt(matched[1], 10).toString().padStart(width, "0");
  const suffix = (matched[2] ?? "").toLowerCase();
  return `${num}${suffix}`;
}

export function shotGroupIdFromPath(relPath: string): string | undefined {
  for (const segment of normalizeRelPath(relPath).split("/")) {
    const match = segment.match(groupDirectoryPattern);
    if (match?.[1]) {
      return `group-${canonicalNumber(match[1], 3)}`;
    }
  }
  return undefined;
}

export function shotGroupDirectoryName(groupId: string): string {
  const number = groupId.match(/(\d+)$/)?.[1] ?? groupId;
  return `镜头组-${canonicalNumber(number, 3)}`;
}

export function shotIdFromFileName(fileName: string): string | undefined {
  const baseName = path.basename(fileName, path.extname(fileName));
  const match = baseName.match(shotFilePattern);
  return match?.[1] ? `shot-${canonicalNumber(match[1], 3)}` : undefined;
}

export function shotFileNumber(shotId: string): string {
  const number = shotId.match(/(\d+[a-z]?)$/iu)?.[1] ?? shotId;
  return canonicalNumber(number, 3);
}

export function keyframeIdFromFileName(fileName: string): string | undefined {
  const match = path.basename(fileName, path.extname(fileName)).match(keyframeFilePattern);
  return match?.[1] ? `keyframe-${canonicalNumber(match[1], 2)}` : undefined;
}

export function storyboardSegmentNumbers(content: string): number[] {
  const numbers = [...content.matchAll(/^#{2,4}\s+分镜\s*([0-9]+)\s*$/gmu)].map((match) => Number.parseInt(match[1] ?? "", 10));
  return numbers.filter((value) => Number.isFinite(value));
}

const NON_PROMPT_STEP5_HEADING_PATTERN =
  /^#{2,4}\s*(?:负面约束|参考映射|维护元信息|画布执行卡|(?:中文?)?自检)(?:\s|#|$|[：:])/u;

function stripNonPromptStep5Sections(content: string): string {
  const lines = content.replace(/^\uFEFF/u, "").replace(/\r\n/gu, "\n").replace(/\r/gu, "\n").split("\n");
  const kept: string[] = [];
  let skipLevel: number | null = null;
  let fence: CodeFenceState | null = null;
  for (const line of lines) {
    const updated = updateCodeFenceState(line, fence);
    const wasInFence = fence !== null;
    fence = updated.next;
    if (updated.isFenceLine || wasInFence) {
      if (skipLevel === null) kept.push(line);
      continue;
    }
    const headingMatch = line.match(/^(#{1,6})\s+/u);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      if (skipLevel !== null && level <= skipLevel) {
        skipLevel = null;
      }
      if (skipLevel === null && NON_PROMPT_STEP5_HEADING_PATTERN.test(line)) {
        skipLevel = level;
        continue;
      }
    }
    if (skipLevel === null) kept.push(line);
  }
  return kept.join("\n");
}

export function videoPromptShotNumbers(content: string): number[] {
  const copyable = extractCopyablePromptFromMarkdown(content);
  const target = copyable !== null ? copyable : stripNonPromptStep5Sections(content);
  const numbers = [...target.matchAll(/^镜头\s*([0-9]+)\s*[：:]/gmu)].map((match) => Number.parseInt(match[1] ?? "", 10));
  return numbers.filter((value) => Number.isFinite(value));
}

export function keyframeMappedSegment(content: string): number | undefined {
  const value = content.match(/对应分镜\s*[：:]\s*(?:分镜\s*)?([0-9]+)/u)?.[1];
  return value ? Number.parseInt(value, 10) : undefined;
}

async function walkMarkdownFiles(root: string, current = root): Promise<string[]> {
  const entries = await fs.readdir(current, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(current, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "_媒体" || entry.name === "_衔接帧") continue;
      files.push(...(await walkMarkdownFiles(root, fullPath)));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      files.push(normalizeRelPath(path.relative(root, fullPath)));
    }
  }
  return files.sort();
}

const DISPATCH_START_PATTERN = /^<!--\s*avw:dispatch:start\s+([^>]+?)\s*-->\s*$/u;
const DISPATCH_END_PATTERN = /^<!--\s*avw:dispatch:end\s*-->\s*$/u;

/**
 * 解析发片提示词总单（04_关键帧生成/00_图片发片提示词总单.md 或 05_视频生成/00_视频发片提示词总单.md）中的分段条目。
 *
 * 每个条目由 `<!-- avw:dispatch:start kind=... scene=... group=... shot=... [keyframe=...] -->` 与
 * `<!-- avw:dispatch:end -->` 包裹，并返回唯一带锚点的 `relPath`（例如 `...总单.md#shot-001-keyframe-01`）。
 */
export async function parseDispatchSheetSectionsWithDiagnostics(
  projectRoot: string,
  step: 4 | 5
): Promise<{ sections: ShotGraphFile[]; unclosedMarkers: UnclosedDispatchSection[] }> {
  const sheetRelPath = step === 4 ? STEP4_PROMPT_SHEET_REL_PATH : STEP5_PROMPT_SHEET_REL_PATH;
  const sheetAbsPath = path.join(projectRoot, ...sheetRelPath.split("/"));
  if (!(await fs.pathExists(sheetAbsPath))) {
    return { sections: [], unclosedMarkers: [] };
  }
  const raw = await fs.readFile(sheetAbsPath, "utf8");
  const normalized = raw.replace(/^\uFEFF/u, "").replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
  const lines = normalized.split("\n");
  const fileName = path.posix.basename(sheetRelPath);
  const sections: ShotGraphFile[] = [];
  const unclosedMarkers: UnclosedDispatchSection[] = [];

  let activeAttrs: Record<string, string> | null = null;
  let buffer: string[] = [];
  let fence: CodeFenceState | null = null;

  for (const line of lines) {
    const fenceUpdated = updateCodeFenceState(line, fence);
    const wasInFence = fence !== null;
    fence = fenceUpdated.next;

    if (activeAttrs === null) {
      if (fenceUpdated.isFenceLine || wasInFence) continue;
      const startMatch = line.match(DISPATCH_START_PATTERN);
      if (!startMatch) continue;
      const attrs: Record<string, string> = {};
      for (const attrMatch of (startMatch[1] ?? "").matchAll(/([a-zA-Z]+)=([^\s>]+)/gu)) {
        const key = attrMatch[1];
        const value = attrMatch[2];
        if (key && value) attrs[key] = value;
      }
      activeAttrs = attrs;
      buffer = [];
      fence = null;
      continue;
    }

    if (fenceUpdated.isFenceLine || wasInFence) {
      buffer.push(line);
      continue;
    }

    if (DISPATCH_END_PATTERN.test(line)) {
      const sceneId = activeAttrs.scene || undefined;
      const shotId = activeAttrs.shot || undefined;
      const groupId = activeAttrs.group || undefined;
      const keyframeId = step === 4 ? (activeAttrs.keyframe || undefined) : undefined;
      const anchor = shotId
        ? step === 4 && keyframeId
          ? `#${shotId}-${keyframeId}`
          : `#${shotId}`
        : "";
      sections.push({
        step,
        relPath: `${sheetRelPath}${anchor}`,
        fileName,
        content: buffer.join("\n").replace(/^\n+|\n+$/gu, ""),
        ...(sceneId ? { sceneId } : {}),
        ...(groupId ? { groupId } : {}),
        ...(shotId ? { shotId } : {}),
        ...(keyframeId ? { keyframeId } : {})
      });
      activeAttrs = null;
      buffer = [];
      continue;
    }
    buffer.push(line);
  }

  if (activeAttrs !== null) {
    const sceneId = activeAttrs.scene || undefined;
    const shotId = activeAttrs.shot || undefined;
    const groupId = activeAttrs.group || undefined;
    const keyframeId = step === 4 ? (activeAttrs.keyframe || undefined) : undefined;
    const anchor = shotId
      ? step === 4 && keyframeId
        ? `#${shotId}-${keyframeId}`
        : `#${shotId}`
      : "";
    unclosedMarkers.push({
      step,
      relPath: `${sheetRelPath}${anchor}`,
      ...(sceneId ? { sceneId } : {}),
      ...(groupId ? { groupId } : {}),
      ...(shotId ? { shotId } : {}),
      ...(keyframeId ? { keyframeId } : {})
    });
  }

  return { sections, unclosedMarkers };
}

export async function parseDispatchSheetSections(
  projectRoot: string,
  step: 4 | 5
): Promise<ShotGraphFile[]> {
  const { sections } = await parseDispatchSheetSectionsWithDiagnostics(projectRoot, step);
  return sections;
}

export async function listStepMarkdownFilesFromDir(
  projectRoot: string,
  stepDir: string,
  step: ShotGraphStep
): Promise<ShotGraphFile[]> {
  const fullStepDir = path.join(projectRoot, stepDir);
  if (!(await fs.pathExists(fullStepDir))) {
    return [];
  }
  const relFiles = await walkMarkdownFiles(fullStepDir);
  const validFiles: string[] = [];
  for (const withinStep of relFiles) {
    const relPath = normalizeRelPath(path.posix.join(stepDir, withinStep));
    // 迁移后旧平铺 04/05 原件只在「已迁移/」留快照的语境下留档，不再当当前执行文件读，
    // 否则会和按内容树生成到带场目录的新执行文件形成重复镜头／重复关键帧。
    if (await hasMigrationSnapshot(projectRoot, relPath)) continue;
    validFiles.push(withinStep);
  }
  return Promise.all(
    validFiles.map(async (withinStep) => {
      const relPath = normalizeRelPath(path.posix.join(stepDir, withinStep));
      const fileName = path.posix.basename(relPath);
      return {
        step,
        relPath,
        fileName,
        content: await fs.readFile(path.join(projectRoot, ...relPath.split("/")), "utf8"),
        groupId: shotGroupIdFromPath(relPath),
        shotId: shotIdFromFileName(fileName),
        keyframeId: step === 4 ? keyframeIdFromFileName(fileName) : undefined
      } satisfies ShotGraphFile;
    })
  );
}

export async function listStepMarkdownFiles(projectRoot: string, step: ShotGraphStep): Promise<ShotGraphFile[]> {
  return listStepMarkdownFilesFromDir(projectRoot, STEP_DIR_BY_NUMBER[step], step);
}

export function resolveProjectMarkdownLink(sourceRelPath: string, rawTarget: string): string | undefined {
  const parsed = parseMarkdownLinkDestination(rawTarget);
  if (!parsed) {
    return undefined;
  }
  const target = safeDecodeUriPath(parsed).replace(/\\/g, "/");
  if (!target || target.includes("\0") || /^[a-z]+:/iu.test(target) || target.startsWith("/") || /^[A-Za-z]:/u.test(target)) {
    return undefined;
  }
  return path.posix.normalize(path.posix.join(path.posix.dirname(normalizeRelPath(sourceRelPath)), target));
}

export function linkedStepFiles(file: ShotGraphFile, step: ShotGraphStep): string[] {
  const targetDir = `${STEP_DIR_BY_NUMBER[step]}/`;
  const links: string[] = [];
  for (const match of file.content.matchAll(markdownLinkPattern)) {
    const resolved = resolveProjectMarkdownLink(file.relPath, match[1] ?? "");
    if (resolved?.startsWith(targetDir)) {
      links.push(resolved);
    }
  }
  return [...new Set(links)];
}

export interface ShotGraphBuildOptions {
  /** 按镜头覆盖分镜序号（内容树模式下由分镜文件推导，而不是从「### 分镜 N」标题读）。 */
  segmentOverrides?: Map<string, number[]>;
  /** 按镜头组键（`scene-001/group-001` 或旧式裸 `group-001`）覆盖说明文件（内容树模式下是 00_镜头组总览.md）。 */
  groupDescriptions?: Map<string, ShotGraphFile>;
  /** 发片提示词总单中未闭合的 `avw:dispatch:start` 标记列表。 */
  unclosedDispatchSections?: UnclosedDispatchSection[];
}

export function assembleShotGraph(files: ShotGraphFile[], options: ShotGraphBuildOptions = {}): ShotGraph {
  const segmentOverrides = options.segmentOverrides ?? new Map<string, number[]>();
  const groupDescriptions = options.groupDescriptions ?? new Map<string, ShotGraphFile>();
  const unclosedDispatchSections = options.unclosedDispatchSections ?? [];
  const byShot = new Map<string, ShotGraphFile[]>();
  for (const file of files) {
    if (!file.shotId) {
      continue;
    }
    const bucket = byShot.get(file.shotId) ?? [];
    bucket.push(file);
    byShot.set(file.shotId, bucket);
  }

  const duplicateShotFiles: DuplicateShotFile[] = [];
  const groupMismatches: ShotGroupMismatch[] = [];
  const shots = [...byShot.entries()]
    .map(([id, shotFiles]) => {
      for (const step of [3, 5] as const) {
        const sameStep = shotFiles.filter((file) => file.step === step);
        if (sameStep.length > 1) {
          duplicateShotFiles.push({ shotId: id, step, relPaths: sameStep.map((file) => file.relPath) });
        }
      }
      const imagePromptKeyframes = new Map<string, ShotGraphFile[]>();
      for (const file of shotFiles.filter((candidate) => candidate.step === 4 && candidate.keyframeId)) {
        const bucket = imagePromptKeyframes.get(file.keyframeId ?? "") ?? [];
        bucket.push(file);
        imagePromptKeyframes.set(file.keyframeId ?? "", bucket);
      }
      for (const keyframeFiles of imagePromptKeyframes.values()) {
        if (keyframeFiles.length > 1) {
          duplicateShotFiles.push({ shotId: id, step: 4, relPaths: keyframeFiles.map((file) => file.relPath) });
        }
      }
      const groupKeys = [
        ...new Set(
          shotFiles
            .filter((file): file is ShotGraphFile & { groupId: string } => Boolean(file.groupId))
            .map((file) => shotGroupCompositeKey(file.sceneId, file.groupId))
        )
      ];
      if (groupKeys.length > 1) {
        groupMismatches.push({ shotId: id, groupIds: groupKeys, relPaths: shotFiles.map((file) => file.relPath) });
      }
      const firstWithGroup = shotFiles.find((file) => Boolean(file.groupId));
      const imagePrompts = shotFiles
        .filter((file) => file.step === 4)
        .sort((left, right) => (left.keyframeId ?? "").localeCompare(right.keyframeId ?? "") || left.relPath.localeCompare(right.relPath));
      return {
        id,
        ...(firstWithGroup?.sceneId ? { sceneId: firstWithGroup.sceneId } : {}),
        groupId: firstWithGroup?.groupId,
        storyboard: shotFiles.find((file) => file.step === 3),
        imagePrompts,
        videoPrompt: shotFiles.find((file) => file.step === 5),
        storyboardSegments:
          segmentOverrides.get(id) ?? storyboardSegmentNumbers(shotFiles.find((file) => file.step === 3)?.content ?? ""),
        videoPromptShots: videoPromptShotNumbers(shotFiles.find((file) => file.step === 5)?.content ?? ""),
        files: [...shotFiles].sort((left, right) => left.step - right.step || left.relPath.localeCompare(right.relPath))
      } satisfies ShotGraphShot;
    })
    .sort((left, right) => shotSortKey(left.id) - shotSortKey(right.id) || left.id.localeCompare(right.id));

  const groupMetaByKey = new Map<string, { id: string; sceneId?: string }>();
  for (const file of files) {
    if (!file.groupId) continue;
    const key = shotGroupCompositeKey(file.sceneId, file.groupId);
    if (!groupMetaByKey.has(key)) {
      groupMetaByKey.set(key, { id: file.groupId, ...(file.sceneId ? { sceneId: file.sceneId } : {}) });
    }
  }

  const groups: ShotGraphGroup[] = [...groupMetaByKey.entries()]
    .sort(([leftKey], [rightKey]) => leftKey.localeCompare(rightKey))
    .map(([key, meta]) => ({
      id: meta.id,
      ...(meta.sceneId ? { sceneId: meta.sceneId } : {}),
      directoryName: shotGroupDirectoryName(meta.id),
      description:
        groupDescriptions.get(key) ??
        (meta.sceneId ? undefined : groupDescriptions.get(meta.id)) ??
        files.find(
          (file) =>
            file.step === 3 &&
            file.groupId === meta.id &&
            file.sceneId === meta.sceneId &&
            !file.shotId &&
            /^(?:00[-_ ])?(?:镜头组说明|shot-group-notes)\.md$/iu.test(file.fileName)
        ),
      shots: shots.filter(
        (shot) => shot.groupId === meta.id && (meta.sceneId === undefined || shot.sceneId === meta.sceneId)
      )
    }));

  return {
    files,
    shots,
    groups,
    ungroupedShotFiles: files.filter((file) => file.shotId && !file.groupId),
    duplicateShotFiles,
    groupMismatches,
    ...(unclosedDispatchSections.length > 0 ? { unclosedDispatchSections } : {})
  };
}
/**
 * 用内容树构建镜头图（content-tree v1）：
 * 1. Step 3 视图由内容树的镜头汇总文件（00_镜头-NNN.md）提供；
 * 2. 分镜序号由分镜文件（分镜-NN.md）推导；
 * 3. 镜头组说明由 00_镜头组总览.md 提供（按 sceneId/groupId 复合键隔离不同场的同号镜头组）；
 * 4. Step 4／Step 5 从发片提示词总单（04_关键帧生成/00_图片发片提示词总单.md、05_视频生成/00_视频发片提示词总单.md）解析分段，保持合同校验。
 */
export function buildContentTreeShotGraph(
  projectRoot: string,
  tree: {
    shots: Array<{
      relPath: string;
      sceneId?: string;
      shotId: string;
      groupId: string;
      document: { raw: string };
      storyboards: Array<{ document: { storyboardNumber: number } }>;
    }>;
    groups: Array<{ sceneId?: string; groupId: string; overviewRelPath: string }>;
  },
  extraFiles: ShotGraphFile[],
  unclosedDispatchSections: UnclosedDispatchSection[] = []
): ShotGraph {
  const files: ShotGraphFile[] = [];
  const segmentOverrides = new Map<string, number[]>();
  const groupDescriptions = new Map<string, ShotGraphFile>();

  for (const shot of tree.shots) {
    files.push({
      step: 3,
      relPath: normalizeRelPath(shot.relPath),
      fileName: path.posix.basename(normalizeRelPath(shot.relPath)),
      content: shot.document.raw,
      ...(shot.sceneId ? { sceneId: shot.sceneId } : {}),
      groupId: shot.groupId,
      shotId: shot.shotId
    });
    segmentOverrides.set(
      shot.shotId,
      shot.storyboards.map((storyboard) => storyboard.document.storyboardNumber)
    );
  }

  for (const group of tree.groups) {
    const relPath = normalizeRelPath(group.overviewRelPath);
    const overview = extraFiles.find((file) => file.relPath === relPath);
    const file: ShotGraphFile = overview ?? {
      step: 3,
      relPath,
      fileName: path.posix.basename(relPath),
      content: "",
      ...(group.sceneId ? { sceneId: group.sceneId } : {}),
      groupId: group.groupId
    };
    const scopedFile: ShotGraphFile = {
      ...file,
      ...(group.sceneId ? { sceneId: group.sceneId } : {}),
      groupId: group.groupId
    };
    files.push(scopedFile);
    groupDescriptions.set(shotGroupCompositeKey(group.sceneId, group.groupId), scopedFile);
  }

  for (const file of extraFiles) {
    if (file.step === 4 || file.step === 5) files.push(file);
  }

  return assembleShotGraph(files, { segmentOverrides, groupDescriptions, unclosedDispatchSections });
}

/** 项目当前的正文读取模式。读取方一律走这里，不自行判断格式。 */
export async function resolveShotGraphMode(projectRoot: string) {
  return resolveContentMode(projectRoot);
}

/**
 * 判定并构建镜头图：版本不受支持返回空图；content-tree 走内容树，legacy 在 CLI 中走 03/04/05 目录。
 */
export async function buildShotGraph(projectRoot: string): Promise<ShotGraph> {
  const resolution = await resolveContentMode(projectRoot);
  if (!resolution.supported) {
    return buildContentTreeShotGraph(projectRoot, { shots: [], groups: [] }, []);
  }
  if (resolution.mode === "content-tree") {
    if (!resolution.contentRootExists) {
      return buildContentTreeShotGraph(projectRoot, { shots: [], groups: [] }, []);
    }
    const tree = await buildContentTree(projectRoot);
    const groupOverviewFiles: ShotGraphFile[] = [];
    for (const group of tree.groups) {
      const relPath = normalizeRelPath(group.overviewRelPath);
      const overviewAbs = path.join(projectRoot, ...relPath.split("/"));
      const stat = await fs.stat(overviewAbs).catch(() => null);
      if (!stat || !stat.isFile()) {
        continue;
      }
      groupOverviewFiles.push({
        step: 3,
        relPath,
        fileName: path.posix.basename(relPath),
        content: await fs.readFile(overviewAbs, "utf8"),
        sceneId: group.sceneId,
        groupId: group.groupId
      });
    }
    const [step4Parsed, step5Parsed] = await Promise.all([
      parseDispatchSheetSectionsWithDiagnostics(projectRoot, 4),
      parseDispatchSheetSectionsWithDiagnostics(projectRoot, 5)
    ]);
    const extraFiles = [
      ...groupOverviewFiles,
      ...step4Parsed.sections,
      ...step5Parsed.sections
    ];
    const unclosedDispatchSections = [
      ...step4Parsed.unclosedMarkers,
      ...step5Parsed.unclosedMarkers
    ];
    return buildContentTreeShotGraph(projectRoot, tree, extraFiles, unclosedDispatchSections);
  }
  const stepFiles = await Promise.all([3, 4, 5].map((step) => listStepMarkdownFiles(projectRoot, step as ShotGraphStep)));
  return assembleShotGraph(stepFiles.flat());
}
