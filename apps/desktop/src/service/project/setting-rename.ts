import { randomBytes, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

import {
  CONTENT_ROOT_DIRECTORY,
  SETTING_CATEGORY_DIRS,
  SETTING_OVERVIEW_FILE,
  SETTING_OVERVIEW_REL_PATH,
} from "cranefilm/lib/constants";
import { assembleContentTree } from "cranefilm/lib/content-assemble";
import {
  mediaRecordGuideFileName,
  mediaRecordsDirectory,
  parseMediaRecord,
  renderMediaRecord,
  type MediaRecord,
} from "cranefilm/lib/media-records";
import {
  listStep2SettingDocuments,
  parseSettingDocument,
  validateEntityDirectoryName,
  type SettingKind,
} from "cranefilm/lib/setting-models";
import { assertSafeAvwSegment, resolveAvwSafePath, SNAPSHOTS_DIR_NAME } from "../persist/avw-paths.js";
import { atomicWriteFile } from "./atomic-write.js";
import { renameWithTransientRetry, unlinkWithTransientRetry } from "./fs-transient-retry.js";
import { syncBaselineAfterDesktopWrite } from "./external-review-service.js";
import { applyCascadeImpactUnlocked, findShotsReferencingEntity } from "./cascade-engine.js";
import { autoZoneRanges, sha256Of } from "./diff-engine.js";
import { filterAssembledTouchedPaths } from "./keyframe-source-sync.js";
import { withProjectWriteLock } from "./project-write-lock.js";

const SETTINGS_DIR = "02_世界设定";
export const SETTING_ENTITY_ID_PATTERN = /^(chr|scn|sta|ang|prop|sty)-[0-9a-f]{24}$/u;
const ENTITY_ID_PATTERN = SETTING_ENTITY_ID_PATTERN;
const ENTITY_REF_PATTERN = /\[@([^\]\r\n]+?)\]\(ref:([A-Za-z0-9_-]+)\)/gu;
const SINGLE_ENTITY_PATH_PATTERN = /^02_世界设定\/(角色|场景|道具|风格)\/([^/]+)\/([^/]+\.md)$/u;
const SHOT_OVERRIDES_REL_PATH = ".cranefilm/shot-overrides.json";
const COVER_COPY_REL_PATH = "07_发布物料/04_封面文案.md";
const OVERRIDE_TEXT_FIELDS = [
  "manualPrompt",
  "leadText",
  "visualBody",
  "leadBinding",
  "overviewTask",
  "tailStyle",
  "styleLimit",
  "moment",
] as const;

export type TopLevelSettingCategory = "character" | "scene" | "prop" | "style";

export { SETTING_CATEGORY_DIRS };

export const SETTING_CATEGORY_BY_TYPE: Record<
  TopLevelSettingCategory,
  { dirRelPath: string; folderName: string; docTitle: string; prefix: "chr" | "scn" | "prop" | "sty"; label: string }
> = {
  character: {
    dirRelPath: `${SETTINGS_DIR}/${SETTING_CATEGORY_DIRS.character}`,
    folderName: SETTING_CATEGORY_DIRS.character,
    docTitle: "角色设定",
    prefix: "chr",
    label: "角色",
  },
  scene: {
    dirRelPath: `${SETTINGS_DIR}/${SETTING_CATEGORY_DIRS.scene}`,
    folderName: SETTING_CATEGORY_DIRS.scene,
    docTitle: "场景设定",
    prefix: "scn",
    label: "场景",
  },
  prop: {
    dirRelPath: `${SETTINGS_DIR}/${SETTING_CATEGORY_DIRS.prop}`,
    folderName: SETTING_CATEGORY_DIRS.prop,
    docTitle: "道具设定",
    prefix: "prop",
    label: "道具",
  },
  style: {
    dirRelPath: `${SETTINGS_DIR}/${SETTING_CATEGORY_DIRS.style}`,
    folderName: SETTING_CATEGORY_DIRS.style,
    docTitle: "风格设定",
    prefix: "sty",
    label: "风格",
  },
};

export const SETTING_FILE_BY_CATEGORY: Record<
  TopLevelSettingCategory,
  { relPath: string; dirRelPath: string; folderName: string; docTitle: string; prefix: "chr" | "scn" | "prop" | "sty"; label: string }
> = {
  character: { relPath: SETTING_CATEGORY_BY_TYPE.character.dirRelPath, ...SETTING_CATEGORY_BY_TYPE.character },
  scene: { relPath: SETTING_CATEGORY_BY_TYPE.scene.dirRelPath, ...SETTING_CATEGORY_BY_TYPE.scene },
  prop: { relPath: SETTING_CATEGORY_BY_TYPE.prop.dirRelPath, ...SETTING_CATEGORY_BY_TYPE.prop },
  style: { relPath: SETTING_CATEGORY_BY_TYPE.style.dirRelPath, ...SETTING_CATEGORY_BY_TYPE.style },
};

export function settingEntityDirRel(category: TopLevelSettingCategory, name: string): string {
  return `${SETTINGS_DIR}/${SETTING_CATEGORY_DIRS[category]}/${name}`;
}

export function settingEntityFileRel(category: TopLevelSettingCategory, name: string): string {
  return `${settingEntityDirRel(category, name)}/00_${name}.md`;
}

function isTopLevelSettingCategory(category: SettingKind): category is TopLevelSettingCategory {
  return category === "character" || category === "scene" || category === "prop" || category === "style";
}

function isSingleEntityDocRelPath(relPath: string): boolean {
  return SINGLE_ENTITY_PATH_PATTERN.test(relPath.replace(/\\/gu, "/"));
}

export interface Step2CatalogEntity {
  entityId: string;
  category: SettingKind;
  name: string;
  parentId: string | null;
  parentName: string | null;
  relPath: string;
  startLine: number;
  endLine: number;
  fields: Array<{ label: string; value: string; line: number }>;
  raw: string;
}

export interface Step2CatalogDocument {
  relPath: string;
  title: string;
  content: string;
  sha256: string;
  defaultCategory: TopLevelSettingCategory | null;
}

export interface Step2SettingsCatalog {
  documents: Step2CatalogDocument[];
  entities: Step2CatalogEntity[];
  byId: Map<string, Step2CatalogEntity>;
}

export class SettingRenameError extends Error {
  constructor(
    readonly code:
      | "invalid-input"
      | "setting-not-found"
      | "preview-expired"
      | "rename-conflict"
      | "rename-write-failed"
      | "snapshot-not-found"
      | "snapshot-invalid",
    message: string,
  ) {
    super(message);
    this.name = "SettingRenameError";
  }
}

export const settingRenamePreviewInputSchema = z.object({
  entityId: z.string().regex(ENTITY_ID_PATTERN, "实体编号格式不正确"),
  newName: z.string().min(1, "新名称不能为空").max(120, "新名称不能超过 120 字"),
}).strict();

export const settingRenameApplyInputSchema = z.object({
  previewId: z.string().min(1).max(120),
  expectedFingerprints: z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/u)),
}).strict();

export interface RenameFilePreview {
  relPath: string;
  beforeSha256: string;
  afterSha256: string;
  occurrenceCount: number;
  isStep2Declaration: boolean;
  snippets: Array<{ line: number; before: string; after: string }>;
}

export interface SettingRenameDirPlan {
  fromDirRel: string;
  toDirRel: string;
  fromFileRel: string;
  toFileRel: string;
}

export interface SettingRenamePreview {
  previewId: string;
  entityId: string;
  category: SettingKind;
  oldName: string;
  newName: string;
  totalReplacements: number;
  skippedAutoMatches: number;
  dirRename?: SettingRenameDirPlan;
  files: RenameFilePreview[];
  notes: string[];
}

export interface SettingRenameReceipt {
  previewId: string;
  snapshotId: string;
  snapshotRelPath: string;
  entityId: string;
  oldName: string;
  newName: string;
  dirRename?: SettingRenameDirPlan;
  updatedFiles: Array<{ relPath: string; occurrenceCount: number; beforeSha256: string; afterSha256: string }>;
  skippedAutoMatches: number;
  assembledOk: boolean;
  assembleIssues: string[];
  notes: string[];
}

export interface ApplySettingRenameOptions {
  /** 可选写前钩子：每次落盘目标文件前执行（供自动化回归验证多文件写入失败自动逆序回滚）。 */
  beforeWriteFile?: (change: { relPath: string; index: number; total: number }) => void | Promise<void>;
}

export interface RestoreSettingRenameSnapshotOptions {
  /** 可选写前钩子：每次恢复写入单个目标文件前执行（供自动化回归验证失败逆序回滚与新建文件清理）。 */
  beforeWriteFile?: (item: { relPath: string; index: number; total: number }) => void | Promise<void>;
}

export interface SettingRenameRestoreReceipt {
  snapshotId: string;
  snapshotRelPath: string;
  entityId: string;
  oldName: string;
  newName: string;
  restoredFiles: Array<{ relPath: string; beforeSha256: string; restoredSha256: string }>;
  assembledOk: boolean;
  assembleIssues: string[];
}

const KNOWN_REF_DISPLAY_SUFFIX_RE = /(?:三视图|场景图|道具图|参考图|风格图|衔接帧)$/u;

const settingRenameSnapshotSchema = z.object({
  schemaVersion: z.literal(1),
  snapshotId: z.string().min(1),
  createdAt: z.string().min(1),
  entityId: z.string().min(1),
  oldName: z.string(),
  newName: z.string(),
  dirRename: z.object({
    fromDirRel: z.string().min(1),
    toDirRel: z.string().min(1),
    fromFileRel: z.string().min(1),
    toFileRel: z.string().min(1),
  }).strict().optional(),
  shotOverrides: z.object({
    relPath: z.literal(SHOT_OVERRIDES_REL_PATH),
    sha256Before: z.string().regex(/^[a-f0-9]{64}$/u),
    sha256After: z.string().regex(/^[a-f0-9]{64}$/u),
    contentBefore: z.string(),
  }).strict().optional(),
  files: z.array(z.object({
    relPath: z.string().min(1),
    sha256Before: z.string().regex(/^[a-f0-9]{64}$/u),
    sha256After: z.string().regex(/^[a-f0-9]{64}$/u),
    contentBefore: z.string(),
    existedAfter: z.boolean().optional(),
  }).strict()),
}).strict();

function normalizePathForCompare(target: string): string {
  return process.platform === "win32" ? target.toLowerCase() : target;
}

function isPathStrictlyInsideRoot(realRoot: string, realTarget: string): boolean {
  const rootNorm = normalizePathForCompare(path.resolve(realRoot));
  const targetNorm = normalizePathForCompare(path.resolve(realTarget));
  if (rootNorm === targetNorm) return false;
  const rel = path.relative(rootNorm, targetNorm);
  return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isPathInsideOrSameRoot(realRoot: string, realTarget: string): boolean {
  const rootNorm = normalizePathForCompare(path.resolve(realRoot));
  const targetNorm = normalizePathForCompare(path.resolve(realTarget));
  if (rootNorm === targetNorm) return true;
  return isPathStrictlyInsideRoot(rootNorm, targetNorm);
}

function resolveProjectSafeFilePath(projectRoot: string, relPath: string): string {
  if (
    relPath.length === 0
    || relPath.includes("\0")
    || path.isAbsolute(relPath)
    || /^[a-zA-Z]:/u.test(relPath)
  ) {
    throw new SettingRenameError("invalid-input", `非法的项目文件路径：${relPath}`);
  }
  const normalized = relPath.replace(/\\/gu, "/");
  const segments = normalized.split("/");
  for (const seg of segments) {
    if (
      seg.length === 0
      || seg === "."
      || seg === ".."
      || seg !== seg.trim()
      || /\.+$/u.test(seg)
      || seg.includes(":")
    ) {
      throw new SettingRenameError("invalid-input", `项目文件路径包含非法、越界或尾点/空白路径段：${relPath}`);
    }
  }
  const firstNormalized = segments[0]!.trim().replace(/\.+$/u, "").toLowerCase();
  if (firstNormalized === ".cranefilm" || firstNormalized === ".avw" || firstNormalized === ".git") {
    throw new SettingRenameError("invalid-input", `禁止通过改名或快照覆写受保护目录文件：${relPath}`);
  }
  const resolvedRoot = path.resolve(projectRoot);
  const resolvedTarget = path.resolve(resolvedRoot, ...segments);
  if (!isPathStrictlyInsideRoot(resolvedRoot, resolvedTarget)) {
    throw new SettingRenameError("invalid-input", `目标路径超出项目根目录范围：${relPath}`);
  }
  return resolvedTarget;
}

async function assertSnapshotChainSafe(
  realRoot: string,
  safeId: string,
  snapshotAbs: string,
  snapshotRelPath: string,
): Promise<void> {
  const chainSegments = [".cranefilm", SNAPSHOTS_DIR_NAME, "setting-rename", `${safeId}.json`];
  let cursor = realRoot;
  for (let index = 0; index < chainSegments.length; index += 1) {
    cursor = path.join(cursor, chainSegments[index]!);
    const isLast = index === chainSegments.length - 1;
    let stat: Awaited<ReturnType<typeof lstat>>;
    try {
      stat = await lstat(cursor);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        throw new SettingRenameError("snapshot-not-found", `找不到改名快照：${safeId}`);
      }
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw new SettingRenameError("snapshot-invalid", `改名快照路径包含符号链接或目录联结，已拒绝读取：${snapshotRelPath}`);
    }
    if (!isLast && !stat.isDirectory()) {
      throw new SettingRenameError("snapshot-invalid", `改名快照父路径不是合法目录：${snapshotRelPath}`);
    }
    if (isLast && !stat.isFile()) {
      throw new SettingRenameError("snapshot-invalid", `改名快照路径非法（必须为普通文件）：${snapshotRelPath}`);
    }
  }
  const realSnapshot = await realpath(snapshotAbs);
  if (!isPathStrictlyInsideRoot(realRoot, realSnapshot)) {
    throw new SettingRenameError("snapshot-invalid", `改名快照真实路径越出项目根目录边界：${snapshotRelPath}`);
  }
}

async function assertTargetPathSafeForRestore(
  realRoot: string,
  relPath: string,
  absPath: string,
): Promise<boolean> {
  const segments = relPath.replace(/\\/gu, "/").split("/");
  let cursor = realRoot;
  let deepestExistingDir = realRoot;
  let targetExists = false;

  for (let index = 0; index < segments.length; index += 1) {
    cursor = path.join(cursor, segments[index]!);
    const isLast = index === segments.length - 1;
    let stat: Awaited<ReturnType<typeof lstat>> | null = null;
    try {
      stat = await lstat(cursor);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        stat = null;
      } else {
        throw error;
      }
    }
    if (stat === null) break;
    if (stat.isSymbolicLink()) {
      throw new SettingRenameError("snapshot-invalid", `恢复目标路径包含符号链接或目录联结，已拒绝整批恢复：${relPath}`);
    }
    if (isLast) {
      if (stat.isDirectory()) {
        throw new SettingRenameError("snapshot-invalid", `恢复目标是目录而非文件，已拒绝整批恢复：${relPath}`);
      }
      targetExists = true;
    } else {
      if (!stat.isDirectory()) {
        throw new SettingRenameError("snapshot-invalid", `恢复目标父路径不是合法目录，已拒绝整批恢复：${relPath}`);
      }
      deepestExistingDir = cursor;
    }
  }

  const realParent = await realpath(deepestExistingDir);
  if (!isPathInsideOrSameRoot(realRoot, realParent)) {
    throw new SettingRenameError("snapshot-invalid", `恢复目标父目录越出项目根目录边界，已拒绝整批恢复：${relPath}`);
  }
  if (targetExists) {
    const realTarget = await realpath(absPath);
    if (!isPathStrictlyInsideRoot(realRoot, realTarget)) {
      throw new SettingRenameError("snapshot-invalid", `恢复目标文件越出项目根目录边界，已拒绝整批恢复：${relPath}`);
    }
  }
  return targetExists;
}

function buildRenamedEntityRefDisplay(
  rawDisplayName: string,
  oldName: string,
  newName: string,
): string {
  const cleanDisplay = rawDisplayName.replace(/^@/u, "");
  if (oldName.length > 0 && cleanDisplay.startsWith(oldName)) {
    return `${newName}${cleanDisplay.slice(oldName.length)}`;
  }
  const suffixMatch = cleanDisplay.match(KNOWN_REF_DISPLAY_SUFFIX_RE);
  if (suffixMatch !== null) {
    return `${newName}${suffixMatch[0]}`;
  }
  return newName;
}

interface InternalRenamePlan extends SettingRenamePreview {
  projectRoot: string;
  canonicalRoot: string;
  createdAt: string;
  createdAtMs: number;
  fileChanges: Array<{
    relPath: string;
    before: string;
    after: string;
    beforeSha256: string;
    afterSha256: string;
    occurrenceCount: number;
  }>;
  shotOverridesChange?: {
    relPath: typeof SHOT_OVERRIDES_REL_PATH;
    before: string;
    after: string;
    beforeSha256: string;
    afterSha256: string;
    occurrenceCount: number;
  };
}

const previewCache = new Map<string, InternalRenamePlan>();
const PREVIEW_CACHE_MAX = 100;
export const SETTING_RENAME_PREVIEW_TTL_MS = 15 * 60 * 1000;

function canonicalCompareProjectRoot(value: string): string {
  let resolved: string;
  try {
    resolved = realpathSync(value);
  } catch {
    resolved = path.resolve(value);
  }
  return normalizePathForCompare(resolved);
}

function pruneExpiredSettingRenamePreviews(nowMs: number = Date.now()): number {
  let removed = 0;
  for (const [previewId, plan] of previewCache.entries()) {
    if (nowMs - plan.createdAtMs >= SETTING_RENAME_PREVIEW_TTL_MS) {
      previewCache.delete(previewId);
      removed += 1;
    }
  }
  return removed;
}

/**
 * 清理设定改名预览缓存（U-207）：
 * - 传入 projectRoot 时仅清理归属该项目的预览计划（按 realpath 与 resolve 双口径规范化比对，兼顾已删除临时目录与符号链接）；
 * - 不传参数时清空全量缓存。
 */
export function clearSettingRenamePreviewCache(projectRoot?: string): number {
  if (projectRoot === undefined) {
    const removed = previewCache.size;
    previewCache.clear();
    return removed;
  }
  const targetCanonical = canonicalCompareProjectRoot(projectRoot);
  const targetResolved = normalizePathForCompare(path.resolve(projectRoot));
  let removed = 0;
  for (const [previewId, plan] of previewCache.entries()) {
    const planLiveCanonical = canonicalCompareProjectRoot(plan.projectRoot);
    if (
      plan.canonicalRoot === targetCanonical
      || plan.canonicalRoot === targetResolved
      || planLiveCanonical === targetCanonical
      || planLiveCanonical === targetResolved
    ) {
      previewCache.delete(previewId);
      removed += 1;
    }
  }
  return removed;
}

function trimName(value: string): string {
  if (/[\r\n]/u.test(value)) {
    throw new SettingRenameError("invalid-input", "设定名称只能写一行。");
  }
  const checked = validateEntityDirectoryName(value);
  if (!checked.ok) {
    throw new SettingRenameError("invalid-input", checked.message);
  }
  return checked.name;
}

export function validateSettingEntityName(value: string): string {
  return trimName(value);
}

function headingTitle(content: string, fallback: string): string {
  const line = content.split(/\r?\n/u).find((item) => /^#\s+/u.test(item));
  return line ? line.replace(/^#\s+/u, "").trim() : fallback;
}

export function isTemplatePlaceholderSettingEntity(input: {
  entityId: string;
  name: string;
  parentId?: string | null;
  parentName?: string | null;
}): boolean {
  if (input.entityId === "chr-000000000000000000000000" && input.name === "角色一") return true;
  if (input.entityId === "scn-000000000000000000000000" && input.name === "场景一") return true;
  if (input.entityId === "prop-000000000000000000000000" && input.name === "道具一") return true;
  if (
    input.entityId === "sta-000000000000000000000001"
    && input.name === "工作时"
    && (input.parentId === "chr-000000000000000000000000" || input.parentName === "角色一")
  ) return true;
  if (
    input.entityId === "ang-000000000000000000000001"
    && input.name === "入口"
    && (input.parentId === "scn-000000000000000000000000" || input.parentName === "场景一")
  ) return true;
  return false;
}

export async function scanStep2SettingsCatalog(projectRoot: string): Promise<Step2SettingsCatalog> {
  const root = path.resolve(projectRoot);
  const step2Docs = await listStep2SettingDocuments(root);

  const documents: Step2CatalogDocument[] = [];
  const entities: Step2CatalogEntity[] = [];
  const byId = new Map<string, Step2CatalogEntity>();

  for (const doc of step2Docs) {
    const relPath = doc.relPath.replace(/\\/gu, "/");
    if (relPath === SETTING_OVERVIEW_REL_PATH || path.posix.basename(relPath) === SETTING_OVERVIEW_FILE) {
      continue;
    }
    const title = headingTitle(doc.content, doc.fileName.replace(/\.md$/iu, ""));
    documents.push({
      relPath,
      title,
      content: doc.content,
      sha256: sha256Of(doc.content),
      defaultCategory: doc.category,
    });
    const parsed = parseSettingDocument(doc.content, relPath);
    const lines = doc.content.split(/\r?\n/u);
    const isSingle = isSingleEntityDocRelPath(relPath);
    for (const item of parsed.items) {
      const itemStartIdx = Math.max(0, item.startLine - 1);
      const rawParentEnd = Math.min(lines.length, Math.max(itemStartIdx + 1, item.endLine));
      let parentEndIdx = rawParentEnd;
      if (!isSingle) {
        for (let scan = itemStartIdx + 1; scan < rawParentEnd; scan += 1) {
          if (/^\s*#{1,2}\s+/u.test(lines[scan]!)) {
            parentEndIdx = scan;
            break;
          }
        }
      }
      const sortedChildren = [...item.children].sort((a, b) => a.startLine - b.startLine);
      const firstChildIdx = sortedChildren.length > 0
        ? Math.max(itemStartIdx + 1, sortedChildren[0]!.startLine - 1)
        : parentEndIdx;
      let ownEndIdx = Math.min(parentEndIdx, firstChildIdx);
      while (ownEndIdx > itemStartIdx + 1 && lines[ownEndIdx - 1]!.trim() === "") ownEndIdx -= 1;

      if (item.id.length > 0 && !isTemplatePlaceholderSettingEntity({ entityId: item.id, name: item.name })) {
        const entity: Step2CatalogEntity = {
          entityId: item.id,
          category: doc.category,
          name: item.name,
          parentId: null,
          parentName: null,
          relPath,
          startLine: item.startLine,
          endLine: parentEndIdx,
          fields: item.fields.filter((f) => f.line >= item.startLine && f.line <= ownEndIdx),
          raw: lines.slice(itemStartIdx, parentEndIdx).join("\n"),
        };
        entities.push(entity);
        byId.set(entity.entityId, entity);
      }
      for (const child of item.children) {
        if (child.id.length === 0) continue;
        if (isTemplatePlaceholderSettingEntity({ entityId: child.id, name: child.name, parentId: item.id || null, parentName: item.name })) continue;
        const childStartIdx = Math.max(0, child.startLine - 1);
        let childBoundary = parentEndIdx;
        for (let scan = childStartIdx + 1; scan < parentEndIdx; scan += 1) {
          if (/^\s*#{1,3}\s+/u.test(lines[scan]!)) {
            childBoundary = scan;
            break;
          }
        }
        let childEndIdx = childBoundary;
        while (childEndIdx > childStartIdx + 1 && lines[childEndIdx - 1]!.trim() === "") childEndIdx -= 1;
        const childEntity: Step2CatalogEntity = {
          entityId: child.id,
          category: child.kind,
          name: child.name,
          parentId: item.id || null,
          parentName: item.name,
          relPath,
          startLine: child.startLine,
          endLine: childEndIdx,
          fields: child.fields.filter((f) => f.line >= child.startLine && f.line <= childEndIdx),
          raw: lines.slice(childStartIdx, childEndIdx).join("\n"),
        };
        entities.push(childEntity);
        byId.set(childEntity.entityId, childEntity);
      }
    }
  }

  return { documents, entities, byId };
}

export function generateSettingId(prefix: "chr" | "scn" | "sta" | "ang" | "prop" | "sty"): string {
  return `${prefix}-${randomBytes(12).toString("hex")}`;
}

function buildNewEntryDocument(category: TopLevelSettingCategory, id: string, name: string, overview?: string, basePrompt?: string): string {
  const safeOverview = overview?.trim() || "（补充核心描述与外观特征。）";
  const safePrompt = basePrompt?.trim() || `${name}，统一视觉风格与核心特征。`;
  if (category === "character") {
    return [
      `# ${name}`,
      `- ID：${id}`,
      `- 主角色：是`,
      `- 三视图引用：@${name}三视图`,
      `- 核心身份与概述：${safeOverview}`,
      `- 基础外观提示词：${safePrompt}`,
      "",
    ].join("\n");
  }
  if (category === "scene") {
    return [
      `# ${name}`,
      `- ID：${id}`,
      `- 需要场景图：是`,
      `- 场景图引用：@${name}场景图`,
      `- 空间概述：${safeOverview}`,
      `- 基础场景提示词：${safePrompt}`,
      "",
    ].join("\n");
  }
  if (category === "prop") {
    return [
      `# ${name}`,
      `- ID：${id}`,
      `- 道具概述：${safeOverview}`,
      `- 外观与材质提示词：${safePrompt}`,
      "",
    ].join("\n");
  }
  return [
    `# ${name}`,
    `- ID：${id}`,
    `- 风格基调：${safeOverview}`,
    `- 风格提示词：${safePrompt}`,
    "",
  ].join("\n");
}

export async function createStep2SettingEntryUnlocked(
  projectRoot: string,
  input: { category: TopLevelSettingCategory; name: string; overview?: string; basePrompt?: string; skipCascade?: boolean; skipAssemble?: boolean },
): Promise<{ entity: Step2CatalogEntity; relPath: string; sha256: string; touchedRelPaths: string[]; summaryWarnings?: string[] }> {
  const root = path.resolve(projectRoot);
  const spec = SETTING_CATEGORY_BY_TYPE[input.category];
  const name = trimName(input.name);
  const nameLower = name.toLowerCase();

  // Windows 不区分大小写：检查同类别目录下文件夹重名与已有实体重名。
  const categoryAbs = path.join(root, spec.dirRelPath);
  const existingEntries = await readdir(categoryAbs, { withFileTypes: true }).catch(() => []);
  const dupFolder = existingEntries.find(
    (entry) => entry.isDirectory() && entry.name.toLowerCase() === nameLower,
  );
  if (dupFolder !== undefined) {
    throw new SettingRenameError(
      "rename-conflict",
      `${spec.label}分类下已存在同名文件夹「${dupFolder.name}」（不区分大小写），请换一个名称。`,
    );
  }
  const existingCatalog = await scanStep2SettingsCatalog(root);
  const dupEntity = existingCatalog.entities.find(
    (item) => item.parentId === null && item.category === input.category && item.name.toLowerCase() === nameLower,
  );
  if (dupEntity !== undefined) {
    throw new SettingRenameError(
      "rename-conflict",
      `${spec.label}分类下已存在同名设定「${dupEntity.name}」（不区分大小写），请换一个名称。`,
    );
  }

  const entityId = generateSettingId(spec.prefix);
  const relPath = settingEntityFileRel(input.category, name);
  const absPath = resolveProjectSafeFilePath(root, relPath);
  const nextContent = buildNewEntryDocument(input.category, entityId, name, input.overview, input.basePrompt);
  await atomicWriteFile(absPath, nextContent, { allowedRoot: root });

  let touchedRelPaths: string[] = [relPath];
  const summaryWarnings: string[] = [];
  if (!input.skipAssemble) {
    try {
      const assembled = await assembleContentTree(root, { force: false, skipBackup: true });
      const filtered = filterAssembledTouchedPaths({
        modifiedSourceRelPaths: [relPath],
        deletedDerivedRelPaths: [],
        assembleResult: assembled,
      });
      touchedRelPaths = filtered.touchedRelPaths;
      for (const failure of filtered.writeFailures) {
        summaryWarnings.push(`汇总单写入失败（${failure.relPath}）：${failure.message}`);
      }
      for (const issue of assembled.issues ?? []) {
        if (issue.code === "content-summary-manual-drift") {
          summaryWarnings.push(issue.message);
        }
      }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      summaryWarnings.push(`自动汇总总单刷新失败：${msg}`);
      console.warn(`[setting-rename] assembleContentTree failed for ${root}: ${msg}`);
    }
    await syncBaselineAfterDesktopWrite(root, touchedRelPaths);
  }

  const catalog = await scanStep2SettingsCatalog(root);
  const entity = catalog.byId.get(entityId);
  if (entity === undefined) {
    throw new SettingRenameError("rename-write-failed", `新建第 2 步设定「${name}」后未能重新读出。`);
  }
  if (!input.skipCascade) {
    const impacted = await findShotsReferencingEntity(root, [entityId], entity.name);
    if (impacted.length > 0) {
      await applyCascadeImpactUnlocked(root, {
        changeKind: "setting-entity",
        targetShotIds: impacted,
        scope: "all",
        reason: `第 2 步新增设定「${entity.name}」关联已引用镜头`,
      });
    }
  }
  return {
    entity,
    relPath,
    sha256: sha256Of(nextContent),
    touchedRelPaths,
    ...(summaryWarnings.length > 0 ? { summaryWarnings } : {}),
  };
}

export async function createStep2SettingEntry(
  projectRoot: string,
  input: { category: TopLevelSettingCategory; name: string; overview?: string; basePrompt?: string },
): Promise<{ entity: Step2CatalogEntity; relPath: string; sha256: string; touchedRelPaths: string[] }> {
  const root = path.resolve(projectRoot);
  return withProjectWriteLock(root, () => createStep2SettingEntryUnlocked(root, input));
}

async function collectMarkdownFilesRecursive(root: string, dirRel: string, result: string[]): Promise<void> {
  const absDir = path.join(root, dirRel);
  const entries = await readdir(absDir, { withFileTypes: true }).catch(() => null);
  if (entries === null) return;
  entries.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
  for (const entry of entries) {
    const childRel = path.posix.join(dirRel, entry.name);
    if (entry.isDirectory()) {
      await collectMarkdownFilesRecursive(root, childRel, result);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      result.push(childRel);
    }
  }
}

async function collectRenameTargetFiles(root: string): Promise<string[]> {
  const seen = new Set<string>();
  const ordered: string[] = [];
  const pushUnique = (relPath: string): void => {
    const normalized = relPath.replace(/\\/gu, "/");
    if (normalized === SETTING_OVERVIEW_REL_PATH) return;
    if (!seen.has(normalized)) {
      seen.add(normalized);
      ordered.push(normalized);
    }
  };

  const step2Files: string[] = [];
  await collectMarkdownFilesRecursive(root, SETTINGS_DIR, step2Files);
  for (const rel of step2Files) {
    if (rel === SETTING_OVERVIEW_REL_PATH || path.posix.basename(rel) === SETTING_OVERVIEW_FILE) continue;
    pushUnique(rel);
  }

  const step1Files: string[] = [];
  await collectMarkdownFilesRecursive(root, "01_概念策划", step1Files);
  for (const rel of step1Files) pushUnique(rel);

  const contentFiles: string[] = [];
  await collectMarkdownFilesRecursive(root, CONTENT_ROOT_DIRECTORY, contentFiles);
  for (const rel of contentFiles) pushUnique(rel);

  return ordered;
}

function intersectsZones(start: number, end: number, zones: ReadonlyArray<{ start: number; end: number }>): boolean {
  return zones.some((zone) => start < zone.end && end > zone.start);
}

function lineNumberAtOffset(content: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset; i += 1) {
    if (content.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function lineBoundsAtNumber(content: string, oneBasedLine: number): { start: number; end: number; lineText: string; eol: string } | null {
  let line = 1;
  let lineStart = 0;
  while (line < oneBasedLine) {
    const nl = content.indexOf("\n", lineStart);
    if (nl === -1) return null;
    lineStart = nl + 1;
    line += 1;
  }
  const nl = content.indexOf("\n", lineStart);
  const rawEnd = nl === -1 ? content.length : nl;
  const hasCr = rawEnd > lineStart && content.charCodeAt(rawEnd - 1) === 13;
  const end = hasCr ? rawEnd - 1 : rawEnd;
  return {
    start: lineStart,
    end,
    lineText: content.slice(lineStart, end),
    eol: hasCr ? "\r" : "",
  };
}

function computeDirRenamePlan(entity: Step2CatalogEntity, newName: string): SettingRenameDirPlan | undefined {
  if (!isTopLevelSettingCategory(entity.category) || entity.parentId !== null) return undefined;
  const match = entity.relPath.replace(/\\/gu, "/").match(SINGLE_ENTITY_PATH_PATTERN);
  if (match === null) return undefined;
  const categoryDir = SETTING_CATEGORY_DIRS[entity.category];
  const oldFolderName = match[2]!;
  const oldFileName = match[3]!;
  const fromDirRel = `${SETTINGS_DIR}/${categoryDir}/${oldFolderName}`;
  const toDirRel = `${SETTINGS_DIR}/${categoryDir}/${newName}`;
  const fromFileRel = `${fromDirRel}/${oldFileName}`;
  const renamePrimaryFile =
    oldFileName === `00_${oldFolderName}.md`
    || oldFileName === `00_${entity.name}.md`
    || oldFileName.startsWith("00_");
  const newFileName = renamePrimaryFile ? `00_${newName}.md` : oldFileName;
  const toFileRel = `${toDirRel}/${newFileName}`;
  if (fromDirRel === toDirRel && fromFileRel === toFileRel) return undefined;
  return { fromDirRel, toDirRel, fromFileRel, toFileRel };
}

function rewriteFolderPathPrefix(raw: string, oldDirRel: string, newDirRel: string): string {
  const norm = raw.replace(/\\/gu, "/");
  const oldNorm = oldDirRel.replace(/\\/gu, "/");
  const normCmp = normalizePathForCompare(norm);
  const oldCmp = normalizePathForCompare(oldNorm);
  if (normCmp === oldCmp) return newDirRel;
  if (normCmp.startsWith(`${oldCmp}/`)) return `${newDirRel}${norm.slice(oldNorm.length)}`;
  return raw;
}

function mapRenamedRelPath(relPath: string, dirRename: SettingRenameDirPlan | undefined): string {
  if (dirRename === undefined) return relPath;
  const normRel = relPath.replace(/\\/gu, "/");
  const normFrom = dirRename.fromFileRel.replace(/\\/gu, "/");
  if (normalizePathForCompare(normRel) === normalizePathForCompare(normFrom)) return dirRename.toFileRel;
  return rewriteFolderPathPrefix(normRel, dirRename.fromDirRel, dirRename.toDirRel);
}

function replaceFolderPathsInText(
  text: string,
  dirRename: SettingRenameDirPlan | undefined,
): { text: string; count: number } {
  if (dirRename === undefined) return { text, count: 0 };
  let count = 0;
  let working = text;
  const replacements: Array<{ from: string; to: string }> = [];
  if (dirRename.fromFileRel !== dirRename.toFileRel) {
    replacements.push({ from: dirRename.fromFileRel, to: dirRename.toFileRel });
    const fromFileWin = dirRename.fromFileRel.replaceAll("/", "\\");
    const toFileWin = dirRename.toFileRel.replaceAll("/", "\\");
    if (fromFileWin !== dirRename.fromFileRel) {
      replacements.push({ from: fromFileWin, to: toFileWin });
    }
  }
  const fromPrefix = `${dirRename.fromDirRel}/`;
  const toPrefix = `${dirRename.toDirRel}/`;
  if (fromPrefix !== toPrefix) {
    replacements.push({ from: fromPrefix, to: toPrefix });
    const fromPrefixWin = fromPrefix.replaceAll("/", "\\");
    const toPrefixWin = toPrefix.replaceAll("/", "\\");
    if (fromPrefixWin !== fromPrefix) {
      replacements.push({ from: fromPrefixWin, to: toPrefixWin });
    }
  }
  for (const pair of replacements) {
    if (working.includes(pair.from)) {
      const parts = working.split(pair.from);
      count += parts.length - 1;
      working = parts.join(pair.to);
    }
  }
  return { text: working, count };
}

function buildLineDiffSnippets(
  before: string,
  after: string,
  maxCount = 8,
): Array<{ line: number; before: string; after: string }> {
  const beforeLines = before.split(/\r?\n/u);
  const afterLines = after.split(/\r?\n/u);
  const len = Math.max(beforeLines.length, afterLines.length);
  const snippets: Array<{ line: number; before: string; after: string }> = [];
  for (let i = 0; i < len && snippets.length < maxCount; i += 1) {
    const b = beforeLines[i] ?? "";
    const a = afterLines[i] ?? "";
    if (b !== a) {
      snippets.push({ line: i + 1, before: b, after: a });
    }
  }
  return snippets;
}

function rewriteOverrideSlotTitle(
  rawTitle: string,
  oldName: string,
  newName: string,
): string {
  if (oldName === newName || rawTitle.length === 0) return rawTitle;
  const pattern = new RegExp(
    `^(@?)${escapeRegExp(oldName)}((?:_[^\\s·（(]+)?(?:三视图|场景图|道具图|参考图|风格图|衔接帧)?(?:[·（(].*)?)$`,
    "u",
  );
  const match = rawTitle.match(pattern);
  if (match === null) return rawTitle;
  return `${match[1]}${newName}${match[2] ?? ""}`;
}

function rewriteOverrideText(
  text: string,
  entity: Step2CatalogEntity,
  newName: string,
  dirRename: SettingRenameDirPlan | undefined,
): { text: string; count: number } {
  let working = text;
  let count = 0;

  const refRebuilt = working.replace(ENTITY_REF_PATTERN, (raw, rawDisplay: string, refId: string) => {
    if (refId !== entity.entityId) return raw;
    const nextDisplay = buildRenamedEntityRefDisplay(rawDisplay, entity.name, newName);
    const next = `[@${nextDisplay}](ref:${entity.entityId})`;
    if (next !== raw) count += 1;
    return next;
  });
  working = refRebuilt;

  if (entity.category === "character" || entity.category === "scene" || entity.category === "prop" || entity.category === "style") {
    if (entity.name !== newName) {
      const assetSuffixPattern = "(?:三视图|场景图|道具图|参考图|风格图)";
      const tokenRegex = new RegExp(
        `(?<!\\[)@${escapeRegExp(entity.name)}((?:_[^@\\s，。、；;：:（）()【】\\[\\]<>《》"'\`]+)?)(${assetSuffixPattern})(?=$|[\\s，。、；;：:（）()【】\\[\\]<>《》"'\`.,!?！？/·])`,
        "gu",
      );
      working = working.replace(tokenRegex, (_match, variantSuffix: string, suffix: string) => {
        count += 1;
        return `@${newName}${variantSuffix}${suffix}`;
      });
    }
  }

  const folderReplaced = replaceFolderPathsInText(working, dirRename);
  working = folderReplaced.text;
  count += folderReplaced.count;
  return { text: working, count };
}

function rewriteShotOverridesObject(
  target: Record<string, unknown>,
  entity: Step2CatalogEntity,
  newName: string,
  dirRename: SettingRenameDirPlan | undefined,
): number {
  let changes = 0;
  const rewriteRefOrder = (value: unknown): void => {
    if (!Array.isArray(value)) return;
    for (const slot of value) {
      if (!slot || typeof slot !== "object") continue;
      const rec = slot as Record<string, unknown>;
      if (dirRename && typeof rec.path === "string") {
        const nextPath = rewriteFolderPathPrefix(rec.path, dirRename.fromDirRel, dirRename.toDirRel);
        if (nextPath !== rec.path) {
          rec.path = nextPath;
          changes += 1;
        }
      }
      if (typeof rec.title === "string") {
        let nextTitle = rewriteOverrideSlotTitle(rec.title, entity.name, newName);
        if (nextTitle === rec.title) {
          const rewritten = rewriteOverrideText(rec.title, entity, newName, dirRename);
          nextTitle = rewritten.text;
        }
        if (nextTitle !== rec.title) {
          rec.title = nextTitle;
          changes += 1;
        }
      }
    }
  };

  const rewriteSection = (section: Record<string, unknown>): void => {
    rewriteRefOrder(section.referenceOrder);
    for (const key of OVERRIDE_TEXT_FIELDS) {
      if (typeof section[key] === "string") {
        const rewritten = rewriteOverrideText(section[key] as string, entity, newName, dirRename);
        if (rewritten.text !== section[key]) {
          section[key] = rewritten.text;
          if (key === "manualPrompt" && typeof section.promptSha256 === "string") {
            section.promptSha256 = sha256Of(rewritten.text.replace(/\r\n?/gu, "\n").replace(/\n+$/u, ""));
          }
          changes += rewritten.count || 1;
        }
      }
    }
    if (Array.isArray(section.segmentLines)) {
      const nextLines = section.segmentLines.map((line) => {
        if (typeof line !== "string") return line;
        const rewritten = rewriteOverrideText(line, entity, newName, dirRename);
        if (rewritten.text !== line) {
          changes += rewritten.count || 1;
          return rewritten.text;
        }
        return line;
      });
      section.segmentLines = nextLines;
    }
  };

  const shots = target.shots;
  if (!shots || typeof shots !== "object" || Array.isArray(shots)) return 0;
  for (const shotEntry of Object.values(shots as Record<string, unknown>)) {
    if (!shotEntry || typeof shotEntry !== "object" || Array.isArray(shotEntry)) continue;
    const shotRec = shotEntry as Record<string, unknown>;
    if (Array.isArray(shotRec.keyframes)) {
      for (const kf of shotRec.keyframes) {
        if (kf && typeof kf === "object" && !Array.isArray(kf)) {
          rewriteSection(kf as Record<string, unknown>);
        }
      }
    }
    if (shotRec.video && typeof shotRec.video === "object" && !Array.isArray(shotRec.video)) {
      rewriteSection(shotRec.video as Record<string, unknown>);
    }
  }
  return changes;
}

async function renamePathSafe(fromAbs: string, toAbs: string, label: string): Promise<void> {
  try {
    await renameWithTransientRetry(fromAbs, toAbs);
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EBUSY" || code === "EPERM" || code === "EACCES") {
      throw new SettingRenameError(
        "rename-write-failed",
        `无法重命名${label}（文件或文件夹可能正被资源管理器、编辑器、看图软件或杀毒程序占用，错误码 ${code}）。请关闭占用该目录的程序后重试。`,
      );
    }
    throw error;
  }
}

async function renamePathCaseAware(fromAbs: string, toAbs: string, label: string): Promise<void> {
  const isCaseOnly = fromAbs.toLowerCase() === toAbs.toLowerCase() && fromAbs !== toAbs;
  if (!isCaseOnly) {
    await renamePathSafe(fromAbs, toAbs, label);
    return;
  }
  const tempAbs = path.join(path.dirname(fromAbs), `.tmp-rename-${randomUUID()}`);
  await renamePathSafe(fromAbs, tempAbs, label);
  try {
    await renamePathSafe(tempAbs, toAbs, label);
  } catch (error) {
    await renameWithTransientRetry(tempAbs, fromAbs).catch(() => undefined);
    throw error;
  }
}

async function assertDirRenamePreconditions(root: string, dirRename: SettingRenameDirPlan): Promise<void> {
  const realRoot = await realpath(root);
  const fromDirAbs = resolveProjectSafeFilePath(root, dirRename.fromDirRel);
  const toDirAbs = resolveProjectSafeFilePath(root, dirRename.toDirRel);
  const fromFileAbs = resolveProjectSafeFilePath(root, dirRename.fromFileRel);
  resolveProjectSafeFilePath(root, dirRename.toFileRel);

  const fromDirStat = await lstat(fromDirAbs).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      throw new SettingRenameError("setting-not-found", `找不到待改名设定目录：${dirRename.fromDirRel}`);
    }
    throw error;
  });
  if (fromDirStat.isSymbolicLink() || !fromDirStat.isDirectory()) {
    throw new SettingRenameError("invalid-input", `待改名设定目录非法或为符号链接：${dirRename.fromDirRel}`);
  }
  const realFromDir = await realpath(fromDirAbs);
  if (!isPathStrictlyInsideRoot(realRoot, realFromDir)) {
    throw new SettingRenameError("invalid-input", `待改名设定目录越出项目根目录：${dirRename.fromDirRel}`);
  }

  const fromFileStat = await lstat(fromFileAbs).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      throw new SettingRenameError("setting-not-found", `找不到待改名设定主文档：${dirRename.fromFileRel}`);
    }
    throw error;
  });
  if (fromFileStat.isSymbolicLink() || !fromFileStat.isFile()) {
    throw new SettingRenameError("invalid-input", `待改名设定主文档非法或为符号链接：${dirRename.fromFileRel}`);
  }
  const realFromFile = await realpath(fromFileAbs);
  if (!isPathStrictlyInsideRoot(realRoot, realFromFile)) {
    throw new SettingRenameError("invalid-input", `待改名设定主文档越出项目根目录：${dirRename.fromFileRel}`);
  }

  const fromDirName = path.posix.basename(dirRename.fromDirRel);
  const toDirName = path.posix.basename(dirRename.toDirRel);
  const isCaseOnlyDir = fromDirName.toLowerCase() === toDirName.toLowerCase() && fromDirName !== toDirName;
  if (fromDirName !== toDirName && !isCaseOnlyDir) {
    const categoryAbs = path.dirname(toDirAbs);
    const siblings = await readdir(categoryAbs, { withFileTypes: true }).catch(() => []);
    const collision = siblings.find((entry) => entry.name.toLowerCase() === toDirName.toLowerCase());
    if (collision !== undefined) {
      throw new SettingRenameError(
        "rename-conflict",
        `目标名称「${toDirName}」与同目录下已有条目「${collision.name}」冲突（Windows 不区分大小写），请换一个名称。`,
      );
    }
  }

  const fromFileName = path.posix.basename(dirRename.fromFileRel);
  const toFileName = path.posix.basename(dirRename.toFileRel);
  const isCaseOnlyFile = fromFileName.toLowerCase() === toFileName.toLowerCase() && fromFileName !== toFileName;
  if (fromFileName !== toFileName && !isCaseOnlyFile) {
    const dirEntries = await readdir(path.dirname(fromFileAbs), { withFileTypes: true }).catch(() => []);
    const fileCollision = dirEntries.find((entry) => entry.name.toLowerCase() === toFileName.toLowerCase());
    if (fileCollision !== undefined) {
      throw new SettingRenameError(
        "rename-conflict",
        `目标主文档名「${toFileName}」与同目录下已有条目「${fileCollision.name}」冲突（不区分大小写），请换一个名称。`,
      );
    }
  }
}

async function collectMediaRecordRenameChanges(
  root: string,
  affectedIds: ReadonlySet<string>,
  dirRename: SettingRenameDirPlan,
): Promise<InternalRenamePlan["fileChanges"]> {
  const recordsDirAbs = path.join(root, mediaRecordsDirectory);
  const entries = await readdir(recordsDirAbs, { withFileTypes: true }).catch(() => []);
  entries.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
  const changes: InternalRenamePlan["fileChanges"] = [];

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md") || entry.name === mediaRecordGuideFileName) {
      continue;
    }
    const relPath = path.posix.join(mediaRecordsDirectory, entry.name);
    const absPath = path.join(recordsDirAbs, entry.name);
    const before = await readFile(absPath, "utf8").catch(() => null);
    if (before === null) continue;
    const parsed = parseMediaRecord(before);
    if (parsed === undefined) continue;

    let count = 0;
    const nextIdentity: MediaRecord["identity"] = { ...parsed.identity };
    if (typeof parsed.identity.mediaDir === "string" && parsed.identity.mediaDir.length > 0) {
      const nextDir = rewriteFolderPathPrefix(parsed.identity.mediaDir, dirRename.fromDirRel, dirRename.toDirRel);
      if (nextDir !== parsed.identity.mediaDir) {
        nextIdentity.mediaDir = nextDir;
        count += 1;
      }
    }
    const nextCandidates = parsed.candidates.map((cand) => {
      let candChanged = false;
      const nextCand = { ...cand };
      if (typeof cand.mediaDir === "string" && cand.mediaDir.length > 0) {
        const nextDir = rewriteFolderPathPrefix(cand.mediaDir, dirRename.fromDirRel, dirRename.toDirRel);
        if (nextDir !== cand.mediaDir) {
          nextCand.mediaDir = nextDir;
          count += 1;
          candChanged = true;
        }
      }
      if (typeof cand.relativePath === "string" && cand.relativePath.length > 0) {
        const nextRel = rewriteFolderPathPrefix(cand.relativePath, dirRename.fromDirRel, dirRename.toDirRel);
        if (nextRel !== cand.relativePath) {
          nextCand.relativePath = nextRel;
          count += 1;
          candChanged = true;
        }
      }
      return candChanged ? nextCand : cand;
    });

    if (count === 0) continue;

    const updated: MediaRecord = {
      ...parsed,
      identity: nextIdentity,
      candidates: nextCandidates,
    };
    const after = renderMediaRecord(updated);
    if (after === before) continue;
    changes.push({
      relPath,
      before,
      after,
      beforeSha256: sha256Of(before),
      afterSha256: sha256Of(after),
      occurrenceCount: count,
    });
  }

  return changes;
}

function replaceInFile(
  relPath: string,
  content: string,
  entity: Step2CatalogEntity,
  newName: string,
  dirRename?: SettingRenameDirPlan,
  options?: { allowBareAssetRefs?: boolean },
): {
  after: string;
  occurrenceCount: number;
  skippedAutoMatches: number;
  isStep2Declaration: boolean;
  snippets: Array<{ line: number; before: string; after: string }>;
} {
  let working = content;
  const originalLines = content.split(/\r?\n/u);
  let isStep2Declaration = false;
  let headingCount = 0;
  const snippets: Array<{ line: number; before: string; after: string }> = [];
  const isSingle = isSingleEntityDocRelPath(relPath);

  // Step 2 自身标题与角色/场景自身声明的 @旧名三视图 / @旧名场景图（精确用 entity.startLine..endLine 锚定，不依赖全局同名替换以免误伤同名条目）。
  if (relPath === entity.relPath) {
    const initialZones = autoZoneRanges(working, relPath);
    const sectionLineEdits: Array<{ line: number; start: number; end: number; nextLine: string; beforeLine: string }> = [];

    const headBounds = lineBoundsAtNumber(working, entity.startLine);
    if (headBounds !== null && !intersectsZones(headBounds.start, headBounds.end, initialZones)) {
      let nextLine: string | null = null;
      if (entity.category === "state" || entity.category === "angle") {
        const subMatch = headBounds.lineText.match(/^(\s*#{2,3}\s+(?:状态|角度)\s*[：:])\s*(.+?)(\s*)$/u);
        if (subMatch !== null) {
          nextLine = `${subMatch[1]}${newName}${subMatch[3] ?? ""}`;
        }
      } else {
        const headingMatch = isSingle
          ? headBounds.lineText.match(/^(\s*#\s+)(.+?)(\s*)$/u)
          : headBounds.lineText.match(/^(\s*##\s+)(.+?)(\s*)$/u);
        const fallbackMatch = headingMatch ?? headBounds.lineText.match(/^(\s*#{1,2}\s+)(.+?)(\s*)$/u);
        if (fallbackMatch !== null) {
          nextLine = `${fallbackMatch[1]}${newName}${fallbackMatch[3] ?? ""}`;
        }
      }
      if (nextLine !== null && nextLine !== headBounds.lineText) {
        sectionLineEdits.push({
          line: entity.startLine,
          start: headBounds.start,
          end: headBounds.end,
          nextLine,
          beforeLine: headBounds.lineText,
        });
      }
    }

    if (entity.category === "character" || entity.category === "scene" || entity.category === "prop") {
      const assetSuffix =
        entity.category === "character"
          ? "三视图"
          : entity.category === "scene"
            ? "场景图"
            : "道具图";
      const refFieldPattern =
        entity.category === "character"
          ? /^\s*[-*]\s*(?:三视图引用|参考图引用|状态参考图|参考图|多装束参考映射)\s*(?:[：:（(]|$)/u
          : entity.category === "scene"
            ? /^\s*[-*]\s*(?:场景图引用|参考图引用|角度参考图|参考图|多机位|多状态参考映射)\s*(?:[：:（(/]|$)/u
            : /^\s*[-*]\s*(?:道具图引用|参考图引用|参考图|多状态参考映射)\s*(?:[：:（(]|$)/u;
      if (entity.name !== newName) {
        // 同步匹配基础标记 `@老陈三视图` 与官方模板细分装束/机位子标记 `@老陈_雨夜三视图`，完整保留 `_子后缀` 与资产后缀
        const tokenRegex = new RegExp(
          `(?<!\\[)@${escapeRegExp(entity.name)}((?:_[^@\\s，。、；;：:（）()【】\\[\\]<>《》"'\`]+)?)${assetSuffix}(?=$|[\\s，。、；;：:（）()【】\\[\\]<>《》"'\`.,!?！？/·])`,
          "gu",
        );
        let inChildSection = false;
        let inChildRefBlock = false;
        const maxLine = Math.max(entity.startLine, entity.endLine);
        for (let lineNo = entity.startLine + 1; lineNo <= maxLine; lineNo += 1) {
          const lineBounds = lineBoundsAtNumber(working, lineNo);
          if (lineBounds === null) break;
          if (!isSingle && /^\s*##\s+/u.test(lineBounds.lineText)) break;
          if (/^\s*#{2,3}\s+(?:状态|角度)\s*[：:]/u.test(lineBounds.lineText) || /^\s*###\s+/u.test(lineBounds.lineText)) {
            inChildSection = true;
            inChildRefBlock = false;
            continue;
          }
          if (isSingle && /^\s*##\s+/u.test(lineBounds.lineText)) {
            inChildSection = false;
            inChildRefBlock = false;
            continue;
          }
          if (inChildSection) {
            if (refFieldPattern.test(lineBounds.lineText)) {
              inChildRefBlock = true;
            } else if (!(inChildRefBlock && /^\s+[-*]\s+/u.test(lineBounds.lineText))) {
              inChildRefBlock = false;
              continue;
            }
          }
          if (intersectsZones(lineBounds.start, lineBounds.end, initialZones)) continue;
          const updatedLine = lineBounds.lineText.replace(
            tokenRegex,
            (_match, variantSuffix: string) => `@${newName}${variantSuffix}${assetSuffix}`,
          );
          if (updatedLine !== lineBounds.lineText) {
            sectionLineEdits.push({
              line: lineNo,
              start: lineBounds.start,
              end: lineBounds.end,
              nextLine: updatedLine,
              beforeLine: lineBounds.lineText,
            });
          }
        }
      }
    }

    if (sectionLineEdits.length > 0) {
      sectionLineEdits.sort((a, b) => b.start - a.start);
      for (const edit of sectionLineEdits) {
        working = `${working.slice(0, edit.start)}${edit.nextLine}${working.slice(edit.end)}`;
      }
      for (const edit of [...sectionLineEdits].sort((a, b) => a.line - b.line)) {
        snippets.push({ line: edit.line, before: edit.beforeLine, after: edit.nextLine });
      }
      isStep2Declaration = true;
      headingCount = sectionLineEdits.length;
    }
  }

  const zones = autoZoneRanges(working, relPath);
  const replacements: Array<{ start: number; end: number; next: string; line: number }> = [];
  const allEntityRefRanges: Array<{ start: number; end: number }> = [];
  let skippedAutoMatches = 0;

  for (const match of working.matchAll(ENTITY_REF_PATTERN)) {
    const index = match.index;
    if (index === undefined) continue;
    const raw = match[0];
    const rawDisplay = match[1] ?? "";
    const refId = match[2] ?? "";
    const end = index + raw.length;
    allEntityRefRanges.push({ start: index, end });
    if (refId !== entity.entityId) continue;
    if (intersectsZones(index, end, zones)) {
      skippedAutoMatches += 1;
      continue;
    }
    const nextDisplay = buildRenamedEntityRefDisplay(rawDisplay, entity.name, newName);
    const next = `[@${nextDisplay}](ref:${entity.entityId})`;
    if (next !== raw) {
      replacements.push({ start: index, end, next, line: lineNumberAtOffset(working, index) });
    }
  }

  // U-060：同步替换非 Step 2 自身文件中的裸 `@旧名(?:_子后缀)?(三视图|场景图|道具图|风格图|参考图)`（如第 3 步分镜/关键帧提示词与第 1 步策划文档），
  // 严守 avw:auto 禁区与所有 [@...](ref:...) 链接区间不重叠，避免误改其他实体的引用。
  if (
    options?.allowBareAssetRefs !== false
    && relPath !== entity.relPath
    && entity.name !== newName
    && (entity.category === "character" || entity.category === "scene" || entity.category === "prop" || entity.category === "style")
  ) {
    const bareSuffixPattern =
      entity.category === "character"
        ? "三视图|参考图"
        : entity.category === "scene"
          ? "场景图|参考图"
          : entity.category === "prop"
            ? "道具图|参考图"
            : "风格图|参考图";
    const bareTokenRegex = new RegExp(
      `(?<!@)@${escapeRegExp(entity.name)}((?:_[^@\\s，。、；;：:（）()【】\\[\\]<>《》"'\`]+)?)(${bareSuffixPattern})(?=$|[\\s，。、；;：:（）()【】\\[\\]<>《》"'\`.,!?！？/·])`,
      "gu",
    );
    for (const match of working.matchAll(bareTokenRegex)) {
      const index = match.index;
      if (index === undefined) continue;
      const raw = match[0];
      const end = index + raw.length;
      if (intersectsZones(index, end, allEntityRefRanges)) continue;
      if (intersectsZones(index, end, zones)) {
        skippedAutoMatches += 1;
        continue;
      }
      if (replacements.some((existing) => index < existing.end && end > existing.start)) continue;
      const variantSuffix = match[1] ?? "";
      const assetSuffix = match[2] ?? "";
      const next = `@${newName}${variantSuffix}${assetSuffix}`;
      if (next !== raw) {
        replacements.push({ start: index, end, next, line: lineNumberAtOffset(working, index) });
      }
    }
  }

  if (replacements.length > 0) {
    replacements.sort((a, b) => a.start - b.start);
    let rebuilt = working;
    for (let i = replacements.length - 1; i >= 0; i -= 1) {
      const item = replacements[i]!;
      rebuilt = `${rebuilt.slice(0, item.start)}${item.next}${rebuilt.slice(item.end)}`;
    }
    working = rebuilt;
  }

  let pathCount = 0;
  if (dirRename !== undefined) {
    const pathZones = autoZoneRanges(working, relPath);
    const pathEdits: Array<{ start: number; end: number; next: string }> = [];
    const targets: Array<{ from: string; to: string }> = [];
    if (dirRename.fromFileRel !== dirRename.toFileRel) {
      targets.push({ from: dirRename.fromFileRel, to: dirRename.toFileRel });
      const fromFileWin = dirRename.fromFileRel.replaceAll("/", "\\");
      const toFileWin = dirRename.toFileRel.replaceAll("/", "\\");
      if (fromFileWin !== dirRename.fromFileRel) {
        targets.push({ from: fromFileWin, to: toFileWin });
      }
    }
    const fromPrefix = `${dirRename.fromDirRel}/`;
    const toPrefix = `${dirRename.toDirRel}/`;
    if (fromPrefix !== toPrefix) {
      targets.push({ from: fromPrefix, to: toPrefix });
      const fromPrefixWin = fromPrefix.replaceAll("/", "\\");
      const toPrefixWin = toPrefix.replaceAll("/", "\\");
      if (fromPrefixWin !== fromPrefix) {
        targets.push({ from: fromPrefixWin, to: toPrefixWin });
      }
    }
    const covered: Array<{ start: number; end: number }> = [];
    for (const pair of targets) {
      let searchIdx = 0;
      while (searchIdx <= working.length - pair.from.length) {
        const hit = working.indexOf(pair.from, searchIdx);
        if (hit < 0) break;
        const end = hit + pair.from.length;
        searchIdx = end;
        if (covered.some((r) => hit < r.end && end > r.start)) continue;
        if (intersectsZones(hit, end, pathZones)) {
          skippedAutoMatches += 1;
          continue;
        }
        covered.push({ start: hit, end });
        pathEdits.push({ start: hit, end, next: pair.to });
      }
    }
    if (pathEdits.length > 0) {
      pathEdits.sort((a, b) => b.start - a.start);
      for (const edit of pathEdits) {
        working = `${working.slice(0, edit.start)}${edit.next}${working.slice(edit.end)}`;
      }
      pathCount = pathEdits.length;
    }
  }

  if (replacements.length > 0 || pathCount > 0) {
    const afterLines = working.split(/\r?\n/u);
    const seenLines = new Set<number>(snippets.map((item) => item.line));
    const maxLen = Math.max(originalLines.length, afterLines.length);
    for (let i = 0; i < maxLen && snippets.length < 8; i += 1) {
      const lineNo = i + 1;
      if (seenLines.has(lineNo)) continue;
      const beforeLine = originalLines[i] ?? "";
      const afterLine = afterLines[i] ?? "";
      if (beforeLine !== afterLine) {
        seenLines.add(lineNo);
        snippets.push({ line: lineNo, before: beforeLine, after: afterLine });
      }
    }
  }

  return {
    after: working,
    occurrenceCount: headingCount + replacements.length + pathCount,
    skippedAutoMatches,
    isStep2Declaration,
    snippets: snippets.slice(0, 8),
  };
}

export async function previewSettingRename(
  projectRoot: string,
  rawInput: unknown,
): Promise<SettingRenamePreview> {
  const parsed = settingRenamePreviewInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new SettingRenameError("invalid-input", parsed.error.issues.map((issue) => issue.message).join("；"));
  }
  const root = path.resolve(projectRoot);
  const newName = trimName(parsed.data.newName);
  const catalog = await scanStep2SettingsCatalog(root);
  const entity = catalog.byId.get(parsed.data.entityId);
  if (entity === undefined) {
    throw new SettingRenameError("setting-not-found", `第 2 步设定库里找不到实体编号 ${parsed.data.entityId}。`);
  }

  const dirRename = computeDirRenamePlan(entity, newName);
  if (dirRename !== undefined) {
    await assertDirRenamePreconditions(root, dirRename);
  }

  const hasSameNameSibling = catalog.entities.some(
    (other) =>
      other.entityId !== entity.entityId
      && other.name === entity.name
      && (other.category === entity.category || (other.category !== "state" && other.category !== "angle")),
  );
  const allowBareAssetRefs = !hasSameNameSibling;

  const targetFiles = await collectRenameTargetFiles(root);
  const fileChanges: InternalRenamePlan["fileChanges"] = [];
  const files: RenameFilePreview[] = [];
  let totalReplacements = 0;
  let skippedAutoMatches = 0;

  for (const relPath of targetFiles) {
    const absPath = path.join(root, relPath);
    const content = await readFile(absPath, "utf8").catch(() => null);
    if (content === null) continue;
    const patched = replaceInFile(relPath, content, entity, newName, dirRename, { allowBareAssetRefs });
    skippedAutoMatches += patched.skippedAutoMatches;
    if (patched.after === content) continue;

    const beforeSha256 = sha256Of(content);
    const afterSha256 = sha256Of(patched.after);
    totalReplacements += patched.occurrenceCount;
    files.push({
      relPath,
      beforeSha256,
      afterSha256,
      occurrenceCount: patched.occurrenceCount,
      isStep2Declaration: patched.isStep2Declaration,
      snippets: patched.snippets,
    });
    fileChanges.push({
      relPath,
      before: content,
      after: patched.after,
      beforeSha256,
      afterSha256,
      occurrenceCount: patched.occurrenceCount,
    });
  }

  if (dirRename !== undefined) {
    const affectedIds = new Set<string>([entity.entityId]);
    for (const candidate of catalog.entities) {
      if (candidate.parentId === entity.entityId) {
        affectedIds.add(candidate.entityId);
      }
    }
    const mediaChanges = await collectMediaRecordRenameChanges(root, affectedIds, dirRename);
    for (const mc of mediaChanges) {
      totalReplacements += mc.occurrenceCount;
      files.push({
        relPath: mc.relPath,
        beforeSha256: mc.beforeSha256,
        afterSha256: mc.afterSha256,
        occurrenceCount: mc.occurrenceCount,
        isStep2Declaration: false,
        snippets: buildLineDiffSnippets(mc.before, mc.after),
      });
      fileChanges.push(mc);
    }
  }

  const coverCopyAbs = path.join(root, COVER_COPY_REL_PATH);
  const coverCopyStat = await lstat(coverCopyAbs).catch(() => null);
  const coverCopyBefore =
    coverCopyStat !== null && !coverCopyStat.isSymbolicLink() && coverCopyStat.isFile()
      ? await readFile(coverCopyAbs, "utf8").catch(() => null)
      : null;
  if (coverCopyBefore !== null) {
    const coverPatched = replaceInFile(COVER_COPY_REL_PATH, coverCopyBefore, entity, newName, dirRename, { allowBareAssetRefs });
    skippedAutoMatches += coverPatched.skippedAutoMatches;
    if (coverPatched.after !== coverCopyBefore) {
      const beforeSha256 = sha256Of(coverCopyBefore);
      const afterSha256 = sha256Of(coverPatched.after);
      totalReplacements += coverPatched.occurrenceCount;
      files.push({
        relPath: COVER_COPY_REL_PATH,
        beforeSha256,
        afterSha256,
        occurrenceCount: coverPatched.occurrenceCount,
        isStep2Declaration: false,
        snippets: coverPatched.snippets,
      });
      fileChanges.push({
        relPath: COVER_COPY_REL_PATH,
        before: coverCopyBefore,
        after: coverPatched.after,
        beforeSha256,
        afterSha256,
        occurrenceCount: coverPatched.occurrenceCount,
      });
    }
  }

  let shotOverridesChange: InternalRenamePlan["shotOverridesChange"];
  const overridesAbs = resolveAvwSafePath(root, "shot-overrides.json");
  const overridesBefore = await readFile(overridesAbs, "utf8").catch(() => null);
  if (overridesBefore !== null) {
    try {
      const parsedOverrides = JSON.parse(overridesBefore) as unknown;
      if (parsedOverrides && typeof parsedOverrides === "object" && !Array.isArray(parsedOverrides)) {
        const overrideCount = rewriteShotOverridesObject(
          parsedOverrides as Record<string, unknown>,
          entity,
          newName,
          dirRename,
        );
        if (overrideCount > 0) {
          const overridesAfter = `${JSON.stringify(parsedOverrides, null, 2)}\n`;
          if (overridesAfter !== overridesBefore) {
            const beforeSha256 = sha256Of(overridesBefore);
            const afterSha256 = sha256Of(overridesAfter);
            totalReplacements += overrideCount;
            shotOverridesChange = {
              relPath: SHOT_OVERRIDES_REL_PATH,
              before: overridesBefore,
              after: overridesAfter,
              beforeSha256,
              afterSha256,
              occurrenceCount: overrideCount,
            };
            files.push({
              relPath: SHOT_OVERRIDES_REL_PATH,
              beforeSha256,
              afterSha256,
              occurrenceCount: overrideCount,
              isStep2Declaration: false,
              snippets: buildLineDiffSnippets(overridesBefore, overridesAfter),
            });
          }
        }
      }
    } catch {
      // 覆写文件损坏时跳过，避免阻断设定改名预览。
    }
  }

  const previewId = `srp-${randomUUID()}`;
  const notes: string[] = [];
  if (dirRename !== undefined) {
    notes.push(`将同步重命名目录 ${dirRename.fromDirRel} → ${dirRename.toDirRel}，并更新主文档、素材记录与发片引用。`);
  }
  if (skippedAutoMatches > 0) {
    notes.push(`已跳过 ${skippedAutoMatches} 处位于 avw:auto 自动区块的引用，应用后将通过整理自动区块统一刷新。`);
  }
  if (files.length === 0 && dirRename === undefined) {
    notes.push("没有检测到需要改名的文字差异。");
  }

  const nowMs = Date.now();
  pruneExpiredSettingRenamePreviews(nowMs);

  const plan: InternalRenamePlan = {
    previewId,
    projectRoot: root,
    canonicalRoot: canonicalCompareProjectRoot(root),
    createdAt: new Date(nowMs).toISOString(),
    createdAtMs: nowMs,
    entityId: entity.entityId,
    category: entity.category,
    oldName: entity.name,
    newName,
    totalReplacements,
    skippedAutoMatches,
    ...(dirRename !== undefined ? { dirRename } : {}),
    files,
    notes,
    fileChanges,
    ...(shotOverridesChange !== undefined ? { shotOverridesChange } : {}),
  };

  if (previewCache.size >= PREVIEW_CACHE_MAX) {
    const oldest = previewCache.keys().next().value;
    if (oldest !== undefined) previewCache.delete(oldest);
  }
  previewCache.set(previewId, plan);

  return {
    previewId,
    entityId: plan.entityId,
    category: plan.category,
    oldName: plan.oldName,
    newName: plan.newName,
    totalReplacements: plan.totalReplacements,
    skippedAutoMatches: plan.skippedAutoMatches,
    ...(plan.dirRename !== undefined ? { dirRename: plan.dirRename } : {}),
    files: plan.files,
    notes: plan.notes,
  };
}

export async function applySettingRename(
  projectRoot: string,
  rawInput: unknown,
  options?: ApplySettingRenameOptions,
): Promise<SettingRenameReceipt> {
  const parsed = settingRenameApplyInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new SettingRenameError("invalid-input", parsed.error.issues.map((issue) => issue.message).join("；"));
  }
  const root = path.resolve(projectRoot);
  pruneExpiredSettingRenamePreviews();
  const plan = previewCache.get(parsed.data.previewId);
  if (plan === undefined || canonicalCompareProjectRoot(plan.projectRoot) !== canonicalCompareProjectRoot(root)) {
    throw new SettingRenameError("preview-expired", "改名预览已失效，请重新预览后再确认应用。");
  }

  return withProjectWriteLock(root, async () => {
    const dirRename = plan.dirRename;
    if (dirRename !== undefined) {
      await assertDirRenamePreconditions(root, dirRename);
    }

    for (const change of plan.fileChanges) {
      const expected = parsed.data.expectedFingerprints[change.relPath];
      if (expected !== change.beforeSha256) {
        throw new SettingRenameError("rename-conflict", `确认指纹与预览不一致（${change.relPath}），请重新预览后应用。`);
      }
      const absPath = resolveProjectSafeFilePath(root, change.relPath);
      const current = await readFile(absPath, "utf8").catch(() => null);
      if (current === null || sha256Of(current) !== change.beforeSha256) {
        throw new SettingRenameError("rename-conflict", `${change.relPath} 在预览后已被外部修改，已取消写入并保留外部内容。`);
      }
    }

    if (plan.shotOverridesChange !== undefined) {
      const ov = plan.shotOverridesChange;
      const expected = parsed.data.expectedFingerprints[ov.relPath];
      if (expected !== ov.beforeSha256) {
        throw new SettingRenameError("rename-conflict", `确认指纹与预览不一致（${ov.relPath}），请重新预览后应用。`);
      }
      const ovAbs = resolveAvwSafePath(root, "shot-overrides.json");
      const current = await readFile(ovAbs, "utf8").catch(() => null);
      if (current === null || sha256Of(current) !== ov.beforeSha256) {
        throw new SettingRenameError("rename-conflict", `${ov.relPath} 在预览后已被外部修改，已取消写入并保留外部内容。`);
      }
    }

    const snapshotId = `rename-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const snapshotAbs = resolveAvwSafePath(root, SNAPSHOTS_DIR_NAME, "setting-rename", `${snapshotId}.json`);
    const snapshotRelPath = path.relative(root, snapshotAbs).replace(/\\/gu, "/");
    const snapshotRecord = {
      schemaVersion: 1,
      snapshotId,
      createdAt: new Date().toISOString(),
      entityId: plan.entityId,
      oldName: plan.oldName,
      newName: plan.newName,
      ...(dirRename !== undefined ? { dirRename } : {}),
      ...(plan.shotOverridesChange !== undefined
        ? {
            shotOverrides: {
              relPath: plan.shotOverridesChange.relPath,
              sha256Before: plan.shotOverridesChange.beforeSha256,
              sha256After: plan.shotOverridesChange.afterSha256,
              contentBefore: plan.shotOverridesChange.before,
            },
          }
        : {}),
      files: plan.fileChanges.map((change) => ({
        relPath: change.relPath,
        sha256Before: change.beforeSha256,
        sha256After: change.afterSha256,
        contentBefore: change.before,
        existedAfter: true,
      })),
    };
    await atomicWriteFile(snapshotAbs, `${JSON.stringify(snapshotRecord, null, 2)}\n`, { allowedRoot: root });

    const updatedFiles: SettingRenameReceipt["updatedFiles"] = [];
    const writtenChanges: Array<{ relPath: string; absPath: string; before: string }> = [];
    let dirRenamed = false;
    let fileRenamed = false;
    let overridesWritten = false;
    let currentRelPath = "";
    const fromDirAbs = dirRename ? resolveProjectSafeFilePath(root, dirRename.fromDirRel) : "";
    const toDirAbs = dirRename ? resolveProjectSafeFilePath(root, dirRename.toDirRel) : "";
    const movedFileFromAbs = dirRename ? resolveProjectSafeFilePath(root, `${dirRename.toDirRel}/${path.posix.basename(dirRename.fromFileRel)}`) : "";
    const movedFileToAbs = dirRename ? resolveProjectSafeFilePath(root, dirRename.toFileRel) : "";

    try {
      if (dirRename !== undefined) {
        if (dirRename.fromDirRel !== dirRename.toDirRel) {
          currentRelPath = dirRename.fromDirRel;
          await renamePathCaseAware(fromDirAbs, toDirAbs, `设定目录「${dirRename.fromDirRel}」`);
          dirRenamed = true;
        }
        if (dirRename.fromFileRel !== dirRename.toFileRel) {
          const fromBase = path.posix.basename(dirRename.fromFileRel);
          const toBase = path.posix.basename(dirRename.toFileRel);
          if (fromBase !== toBase) {
            currentRelPath = `${dirRename.toDirRel}/${fromBase}`;
            await renamePathCaseAware(movedFileFromAbs, movedFileToAbs, `设定主文档「${fromBase}」`);
            fileRenamed = true;
          }
        }
      }

      for (let index = 0; index < plan.fileChanges.length; index += 1) {
        const change = plan.fileChanges[index]!;
        const effectiveRelPath = mapRenamedRelPath(change.relPath, dirRename);
        currentRelPath = effectiveRelPath;
        const absPath = resolveProjectSafeFilePath(root, effectiveRelPath);
        await options?.beforeWriteFile?.({
          relPath: effectiveRelPath,
          index,
          total: plan.fileChanges.length,
        });
        await atomicWriteFile(absPath, change.after, { allowedRoot: root });
        writtenChanges.push({ relPath: effectiveRelPath, absPath, before: change.before });
        updatedFiles.push({
          relPath: effectiveRelPath,
          occurrenceCount: change.occurrenceCount,
          beforeSha256: change.beforeSha256,
          afterSha256: change.afterSha256,
        });
      }

      if (plan.shotOverridesChange !== undefined) {
        const ov = plan.shotOverridesChange;
        currentRelPath = ov.relPath;
        const ovAbs = resolveAvwSafePath(root, "shot-overrides.json");
        await atomicWriteFile(ovAbs, ov.after, { allowedRoot: root });
        overridesWritten = true;
        updatedFiles.push({
          relPath: ov.relPath,
          occurrenceCount: ov.occurrenceCount,
          beforeSha256: ov.beforeSha256,
          afterSha256: ov.afterSha256,
        });
      }
    } catch (writeError: unknown) {
      const rollbackErrors: string[] = [];
      if (overridesWritten && plan.shotOverridesChange !== undefined) {
        try {
          const ovAbs = resolveAvwSafePath(root, "shot-overrides.json");
          await atomicWriteFile(ovAbs, plan.shotOverridesChange.before, { allowedRoot: root });
        } catch (rbError: unknown) {
          rollbackErrors.push(`${SHOT_OVERRIDES_REL_PATH}：${rbError instanceof Error ? rbError.message : String(rbError)}`);
        }
      }
      for (let i = writtenChanges.length - 1; i >= 0; i -= 1) {
        const written = writtenChanges[i]!;
        try {
          await atomicWriteFile(written.absPath, written.before, { allowedRoot: root });
        } catch (rbError: unknown) {
          const rbMsg = rbError instanceof Error ? rbError.message : String(rbError);
          rollbackErrors.push(`${written.relPath}：${rbMsg}`);
        }
      }
      if (fileRenamed && dirRename !== undefined) {
        try {
          await renamePathCaseAware(movedFileToAbs, movedFileFromAbs, "设定主文档（回滚）");
        } catch (rbError: unknown) {
          rollbackErrors.push(`${dirRename.toFileRel}：${rbError instanceof Error ? rbError.message : String(rbError)}`);
        }
      }
      if (dirRenamed && dirRename !== undefined) {
        try {
          await renamePathCaseAware(toDirAbs, fromDirAbs, "设定目录（回滚）");
        } catch (rbError: unknown) {
          rollbackErrors.push(`${dirRename.toDirRel}：${rbError instanceof Error ? rbError.message : String(rbError)}`);
        }
      }
      const writeMsg = writeError instanceof Error ? writeError.message : String(writeError);
      if (rollbackErrors.length > 0) {
        throw new SettingRenameError(
          "rename-write-failed",
          `改名写入 ${currentRelPath} 失败（${writeMsg}），自动回滚部分失败（${rollbackErrors.join("；")}）；请使用快照 ${snapshotId} 恢复。`,
        );
      }
      throw new SettingRenameError(
        "rename-write-failed",
        `改名写入 ${currentRelPath} 失败（${writeMsg}），已自动回滚前 ${writtenChanges.length} 个已写入文件及目录变更（快照：${snapshotRelPath}）。`,
      );
    }

    previewCache.delete(plan.previewId);

    let assembled: Awaited<ReturnType<typeof assembleContentTree>>;
    try {
      assembled = await assembleContentTree(root, { force: false });
    } catch (assembleError: unknown) {
      const msg = assembleError instanceof Error ? assembleError.message : String(assembleError);
      throw new SettingRenameError(
        "rename-write-failed",
        `改名已写入 ${updatedFiles.length} 个文件，但自动区块整理失败（${msg}）；如需恢复改前原貌，请使用快照编号 ${snapshotId}（${snapshotRelPath}）调用 restoreSettingRenameSnapshot。`,
      );
    }
    const assembleIssues = assembled.issues
      .filter((issue) => issue.code !== "content-tree-pending")
      .map((issue) => issue.message);
    const filteredApply = filterAssembledTouchedPaths({
      modifiedSourceRelPaths: [
        ...updatedFiles.map((f) => f.relPath).filter((rel) => !rel.startsWith(".cranefilm/")),
        ...(dirRename !== undefined ? [dirRename.fromFileRel, dirRename.toFileRel] : []),
      ],
      deletedDerivedRelPaths: [],
      assembleResult: assembled,
    });
    for (const failure of filteredApply.writeFailures) {
      assembleIssues.push(`${failure.relPath}：${failure.message}`);
    }
    if (filteredApply.touchedRelPaths.length > 0) {
      await syncBaselineAfterDesktopWrite(root, filteredApply.touchedRelPaths);
    }

    // assembleContentTree 会刷新受改名影响的镜头汇总自动区块，同步更新快照内对应文件的 sha256After，
    // 否则紧接着执行 restoreSettingRenameSnapshot 会把本工具自己的自动刷新误判为外部修改。
    const failedRelSet = new Set(
      filteredApply.writeFailures.map((failure) => failure.relPath.replace(/\\/gu, "/")),
    );
    const assembledRefreshedSet = new Set(
      assembled.changes
        .filter((change) => change.kind !== "unchanged" && !failedRelSet.has(change.relPath.replace(/\\/gu, "/")))
        .map((change) => change.relPath.replace(/\\/gu, "/")),
    );
    let snapshotRefreshed = false;
    for (const fileEntry of snapshotRecord.files) {
      const effectiveRel = mapRenamedRelPath(fileEntry.relPath, dirRename).replace(/\\/gu, "/");
      if (!assembledRefreshedSet.has(effectiveRel)) continue;
      const effectiveAbs = resolveProjectSafeFilePath(root, effectiveRel);
      const effectiveStat = await lstat(effectiveAbs).catch(() => null);
      if (effectiveStat === null || effectiveStat.isSymbolicLink() || !effectiveStat.isFile()) continue;
      const latestText = await readFile(effectiveAbs, "utf8").catch(() => null);
      if (latestText === null) continue;
      const latestSha = sha256Of(latestText);
      if (latestSha !== fileEntry.sha256After) {
        fileEntry.sha256After = latestSha;
        snapshotRefreshed = true;
      }
    }
    if (snapshotRefreshed) {
      await atomicWriteFile(snapshotAbs, `${JSON.stringify(snapshotRecord, null, 2)}\n`, { allowedRoot: root });
    }

    const impactedShots = await findShotsReferencingEntity(root, [plan.entityId], plan.newName);
    if (impactedShots.length > 0) {
      await applyCascadeImpactUnlocked(root, {
        changeKind: "setting-entity",
        targetShotIds: impactedShots,
        scope: "all",
        reason: `第 2 步设定「${plan.oldName}」已更名为「${plan.newName}」`,
      });
    }
    const notes = [...plan.notes];
    if (assembleIssues.length > 0) {
      notes.push(`自动区块整理提示：${assembleIssues.join("；")}`);
    }

    return {
      previewId: plan.previewId,
      snapshotId,
      snapshotRelPath,
      entityId: plan.entityId,
      oldName: plan.oldName,
      newName: plan.newName,
      ...(dirRename !== undefined ? { dirRename } : {}),
      updatedFiles,
      skippedAutoMatches: plan.skippedAutoMatches,
      assembledOk: assembled.ok && assembled.writeFailures.length === 0,
      assembleIssues,
      notes,
    };
  });
}

/**
 * 按快照编号恢复一次 Step 2 安全改名记录的所有正式文件为改前原文，
 * 严格校验快照父链与全部目标文件路径在项目根边界内且无符号链接/NTFS Junction 绕过。
 */
export async function restoreSettingRenameSnapshot(
  projectRoot: string,
  snapshotId: string,
  options?: RestoreSettingRenameSnapshotOptions,
): Promise<SettingRenameRestoreReceipt> {
  const trimmedId = snapshotId.trim();
  let safeId: string;
  try {
    safeId = assertSafeAvwSegment(trimmedId, "改名快照编号");
  } catch (error: unknown) {
    throw new SettingRenameError(
      "invalid-input",
      error instanceof Error ? error.message : `非法的改名快照编号：${snapshotId}`,
    );
  }
  if (safeId !== snapshotId || /\.+$/u.test(safeId)) {
    throw new SettingRenameError("invalid-input", `改名快照编号不能包含首尾空白或尾部点号：${snapshotId}`);
  }
  const root = await realpath(path.resolve(projectRoot));
  let snapshotAbs: string;
  try {
    snapshotAbs = resolveAvwSafePath(root, SNAPSHOTS_DIR_NAME, "setting-rename", `${safeId}.json`);
  } catch (error: unknown) {
    throw new SettingRenameError(
      "invalid-input",
      error instanceof Error ? error.message : `非法的改名快照路径：${snapshotId}`,
    );
  }
  const snapshotRelPath = path.relative(root, snapshotAbs).replace(/\\/gu, "/");

  return withProjectWriteLock(root, async () => {
    await assertSnapshotChainSafe(root, safeId, snapshotAbs, snapshotRelPath);
    let rawJson: string;
    try {
      rawJson = await readFile(snapshotAbs, "utf8");
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        throw new SettingRenameError("snapshot-not-found", `找不到改名快照：${safeId}`);
      }
      throw error;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawJson);
    } catch {
      throw new SettingRenameError("snapshot-invalid", `改名快照 JSON 已损坏，无法解析：${snapshotRelPath}`);
    }
    const validated = settingRenameSnapshotSchema.safeParse(parsedJson);
    if (!validated.success) {
      throw new SettingRenameError(
        "snapshot-invalid",
        `改名快照结构不合法：${validated.error.issues.map((issue) => issue.message).join("；")}`,
      );
    }
    const snapshot = validated.data;
    if (snapshot.snapshotId !== safeId) {
      throw new SettingRenameError(
        "snapshot-invalid",
        `改名快照编号不一致：请求为 ${safeId}，快照内容声明为 ${snapshot.snapshotId}。`,
      );
    }

    const dirRename = snapshot.dirRename;
    if (dirRename !== undefined) {
      for (const rel of [dirRename.fromDirRel, dirRename.toDirRel, dirRename.fromFileRel, dirRename.toFileRel]) {
        resolveProjectSafeFilePath(root, rel);
      }
      if (
        !/^02_世界设定\/(?:角色|场景|道具|风格)\/[^/]+$/u.test(dirRename.fromDirRel.replace(/\\/gu, "/"))
        || !/^02_世界设定\/(?:角色|场景|道具|风格)\/[^/]+$/u.test(dirRename.toDirRel.replace(/\\/gu, "/"))
        || !SINGLE_ENTITY_PATH_PATTERN.test(dirRename.fromFileRel.replace(/\\/gu, "/"))
        || !SINGLE_ENTITY_PATH_PATTERN.test(dirRename.toFileRel.replace(/\\/gu, "/"))
        || normalizePathForCompare(path.posix.dirname(dirRename.fromFileRel.replace(/\\/gu, "/")))
          !== normalizePathForCompare(dirRename.fromDirRel.replace(/\\/gu, "/"))
        || normalizePathForCompare(path.posix.dirname(dirRename.toFileRel.replace(/\\/gu, "/")))
          !== normalizePathForCompare(dirRename.toDirRel.replace(/\\/gu, "/"))
      ) {
        throw new SettingRenameError("snapshot-invalid", "改名快照中的目录重命名记录超出第 2 步实体目录范围。");
      }
      await assertDirRenamePreconditions(root, {
        fromDirRel: dirRename.toDirRel,
        toDirRel: dirRename.fromDirRel,
        fromFileRel: dirRename.toFileRel,
        toFileRel: dirRename.fromFileRel,
      });
    }

    let overridesRestoreBefore: string | null = null;
    if (snapshot.shotOverrides !== undefined) {
      if (sha256Of(snapshot.shotOverrides.contentBefore) !== snapshot.shotOverrides.sha256Before) {
        throw new SettingRenameError(
          "snapshot-invalid",
          `改名快照校验失败：${SHOT_OVERRIDES_REL_PATH} 的内容指纹与记录不一致。`,
        );
      }
      const ovAbs = resolveAvwSafePath(root, "shot-overrides.json");
      const ovStat = await lstat(ovAbs).catch(() => null);
      if (ovStat !== null && (ovStat.isSymbolicLink() || !ovStat.isFile())) {
        throw new SettingRenameError("invalid-input", `${SHOT_OVERRIDES_REL_PATH} 为符号链接或非常规文件，已拒绝恢复快照。`);
      }
      overridesRestoreBefore = ovStat !== null ? await readFile(ovAbs, "utf8").catch(() => null) : null;
      if (overridesRestoreBefore === null || sha256Of(overridesRestoreBefore) !== snapshot.shotOverrides.sha256After) {
        throw new SettingRenameError(
          "rename-conflict",
          `${SHOT_OVERRIDES_REL_PATH} 在改名后已被其他操作修改或删除，已拒绝恢复快照以免覆盖最新内容。`,
        );
      }
    }

    // 预校验分两遍：先对全部文件完成路径边界、重复目标、contentBefore/sha256Before 与父链非符号链接/NTFS 联结校验
    //（确保任何篡改或越权路径一律报 snapshot-invalid），再校验已存在目标的 sha256After 是否漂移（避免覆盖改名后的新编辑）。
    const validatedEntries: Array<{
      file: (typeof snapshot.files)[number];
      absPath: string;
      checkRelPath: string;
      checkAbsPath: string;
      targetExists: boolean;
    }> = [];
    const seenTargetKeys = new Set<string>();
    for (const file of snapshot.files) {
      const absPath = resolveProjectSafeFilePath(root, file.relPath);
      const targetKey = normalizePathForCompare(absPath);
      if (seenTargetKeys.has(targetKey)) {
        throw new SettingRenameError("snapshot-invalid", `改名快照包含重复目标路径：${file.relPath}`);
      }
      seenTargetKeys.add(targetKey);
      if (sha256Of(file.contentBefore) !== file.sha256Before) {
        throw new SettingRenameError(
          "snapshot-invalid",
          `改名快照校验失败：${file.relPath} 的内容指纹与记录不一致。`,
        );
      }
      const checkRelPath = mapRenamedRelPath(file.relPath, dirRename);
      const checkAbsPath = checkRelPath === file.relPath ? absPath : resolveProjectSafeFilePath(root, checkRelPath);
      const targetExists = await assertTargetPathSafeForRestore(root, checkRelPath, checkAbsPath);
      validatedEntries.push({ file, absPath, checkRelPath, checkAbsPath, targetExists });
    }
    const restorePlan: Array<{
      relPath: string;
      absPath: string;
      contentBefore: string;
      sha256Before: string;
      currentBeforeRestore: string | null;
    }> = [];
    for (const entry of validatedEntries) {
      const currentBeforeRestore = entry.targetExists ? await readFile(entry.checkAbsPath, "utf8") : null;
      if (
        (currentBeforeRestore === null && entry.file.existedAfter !== false)
        || (currentBeforeRestore !== null && sha256Of(currentBeforeRestore) !== entry.file.sha256After)
      ) {
        throw new SettingRenameError(
          "rename-conflict",
          `${entry.checkRelPath} 在改名后已被外部修改或删除，已拒绝整批恢复以免覆盖最新内容。`,
        );
      }
      restorePlan.push({
        relPath: entry.file.relPath,
        absPath: entry.absPath,
        contentBefore: entry.file.contentBefore,
        sha256Before: entry.file.sha256Before,
        currentBeforeRestore,
      });
    }

    const restoredFiles: SettingRenameRestoreReceipt["restoredFiles"] = [];
    const writtenRestores: Array<{ absPath: string; previous: string | null }> = [];
    let dirRestored = false;
    let fileRestored = false;
    let overridesRestored = false;
    let activeRelPath = "";
    const fromDirAbs = dirRename ? resolveProjectSafeFilePath(root, dirRename.fromDirRel) : "";
    const toDirAbs = dirRename ? resolveProjectSafeFilePath(root, dirRename.toDirRel) : "";
    const oldFileInToDirAbs = dirRename
      ? resolveProjectSafeFilePath(root, `${dirRename.toDirRel}/${path.posix.basename(dirRename.fromFileRel)}`)
      : "";
    const toFileAbs = dirRename ? resolveProjectSafeFilePath(root, dirRename.toFileRel) : "";

    try {
      if (dirRename !== undefined) {
        if (dirRename.fromFileRel !== dirRename.toFileRel) {
          const fromBase = path.posix.basename(dirRename.fromFileRel);
          const toBase = path.posix.basename(dirRename.toFileRel);
          if (fromBase !== toBase) {
            activeRelPath = dirRename.toFileRel;
            await renamePathCaseAware(toFileAbs, oldFileInToDirAbs, `设定主文档「${toBase}」`);
            fileRestored = true;
          }
        }
        if (dirRename.fromDirRel !== dirRename.toDirRel) {
          activeRelPath = dirRename.toDirRel;
          await renamePathCaseAware(toDirAbs, fromDirAbs, `设定目录「${dirRename.toDirRel}」`);
          dirRestored = true;
        }
      }

      for (let index = 0; index < restorePlan.length; index += 1) {
        const item = restorePlan[index]!;
        activeRelPath = item.relPath;
        await options?.beforeWriteFile?.({
          relPath: item.relPath,
          index,
          total: restorePlan.length,
        });
        const preSha = item.currentBeforeRestore === null ? "" : sha256Of(item.currentBeforeRestore);
        await atomicWriteFile(item.absPath, item.contentBefore, { allowedRoot: root });
        writtenRestores.push({ absPath: item.absPath, previous: item.currentBeforeRestore });
        restoredFiles.push({
          relPath: item.relPath,
          beforeSha256: preSha,
          restoredSha256: item.sha256Before,
        });
      }

      if (snapshot.shotOverrides !== undefined) {
        activeRelPath = SHOT_OVERRIDES_REL_PATH;
        const ovAbs = resolveAvwSafePath(root, "shot-overrides.json");
        await atomicWriteFile(ovAbs, snapshot.shotOverrides.contentBefore, { allowedRoot: root });
        overridesRestored = true;
        restoredFiles.push({
          relPath: SHOT_OVERRIDES_REL_PATH,
          beforeSha256: overridesRestoreBefore === null ? "" : sha256Of(overridesRestoreBefore),
          restoredSha256: snapshot.shotOverrides.sha256Before,
        });
      }
    } catch (restoreError: unknown) {
      if (overridesRestored && overridesRestoreBefore !== null) {
        const ovAbs = resolveAvwSafePath(root, "shot-overrides.json");
        await atomicWriteFile(ovAbs, overridesRestoreBefore, { allowedRoot: root }).catch(() => undefined);
      }
      for (let i = writtenRestores.length - 1; i >= 0; i -= 1) {
        const entry = writtenRestores[i]!;
        if (entry.previous !== null) {
          await atomicWriteFile(entry.absPath, entry.previous, { allowedRoot: root }).catch(() => undefined);
        } else {
          await unlinkWithTransientRetry(entry.absPath, { ignoreEnoent: true }).catch(() => undefined);
        }
      }
      if (dirRestored && dirRename !== undefined) {
        await renamePathCaseAware(fromDirAbs, toDirAbs, "设定目录（回退）").catch(() => undefined);
      }
      if (fileRestored && dirRename !== undefined) {
        await renamePathCaseAware(oldFileInToDirAbs, toFileAbs, "设定主文档（回退）").catch(() => undefined);
      }
      const msg = restoreError instanceof Error ? restoreError.message : String(restoreError);
      throw new SettingRenameError(
        "rename-write-failed",
        `恢复快照 ${safeId} 时写入 ${activeRelPath} 失败（${msg}），已逆序回退前 ${writtenRestores.length} 个文件及目录变更。`,
      );
    }

    let assembled: Awaited<ReturnType<typeof assembleContentTree>>;
    try {
      assembled = await assembleContentTree(root, { force: false });
    } catch (assembleError: unknown) {
      const msg = assembleError instanceof Error ? assembleError.message : String(assembleError);
      throw new SettingRenameError(
        "rename-write-failed",
        `快照 ${safeId} 已恢复 ${restoredFiles.length} 个文件，但自动区块整理失败（${msg}）。`,
      );
    }
    const assembleIssues = assembled.issues
      .filter((issue) => issue.code !== "content-tree-pending")
      .map((issue) => issue.message);
    const filteredRestore = filterAssembledTouchedPaths({
      modifiedSourceRelPaths: [
        ...restoredFiles.map((f) => f.relPath).filter((rel) => !rel.startsWith(".cranefilm/")),
        ...(dirRename !== undefined ? [dirRename.fromFileRel, dirRename.toFileRel] : []),
      ],
      deletedDerivedRelPaths: [],
      assembleResult: assembled,
    });
    for (const failure of filteredRestore.writeFailures) {
      assembleIssues.push(`${failure.relPath}：${failure.message}`);
    }
    if (filteredRestore.touchedRelPaths.length > 0) {
      await syncBaselineAfterDesktopWrite(root, filteredRestore.touchedRelPaths);
    }

    return {
      snapshotId: snapshot.snapshotId,
      snapshotRelPath,
      entityId: snapshot.entityId,
      oldName: snapshot.oldName,
      newName: snapshot.newName,
      restoredFiles,
      assembledOk: assembled.ok && assembled.writeFailures.length === 0,
      assembleIssues,
    };
  });
}
