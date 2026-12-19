import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

import { assembleContentTree, readGeneratedFileHash, stripGeneratedFileHash } from "ai-video-workflow/lib/content-assemble";
import { parseSettingDocument, type SettingKind } from "ai-video-workflow/lib/setting-models";
import { assertSafeAvwSegment, resolveAvwSafePath, SNAPSHOTS_DIR_NAME } from "../persist/avw-paths.js";
import { atomicWriteFile } from "./atomic-write.js";
import { syncBaselineAfterDesktopWrite } from "./external-review-service.js";
import { applyCascadeImpactUnlocked, findShotsReferencingEntity } from "./cascade-engine.js";
import { autoZoneRanges, sha256Of } from "./diff-engine.js";
import { withProjectWriteLock } from "./project-write-lock.js";

const SETTINGS_DIR = "02_世界设定";
export const SETTING_ENTITY_ID_PATTERN = /^(chr|scn|sta|ang|prop|sty)-[0-9a-f]{24}$/u;
const ENTITY_ID_PATTERN = SETTING_ENTITY_ID_PATTERN;
const ENTITY_REF_PATTERN = /\[@([^\]\r\n]+?)\]\(ref:([A-Za-z0-9_-]+)\)/gu;
const LOCK_MARKER_PATTERN = /<!--\s*avw:locked\b|状态\s*[：:]\s*已锁定/u;
const PREFERRED_SETTING_FILES = ["角色设定.md", "场景设定.md", "道具设定.md", "风格设定.md"] as const;

export type TopLevelSettingCategory = "character" | "scene" | "prop" | "style";

export const SETTING_FILE_BY_CATEGORY: Record<TopLevelSettingCategory, { relPath: string; docTitle: string; prefix: "chr" | "scn" | "prop" | "sty"; label: string }> = {
  character: { relPath: "02_世界设定/角色设定.md", docTitle: "角色设定", prefix: "chr", label: "角色" },
  scene: { relPath: "02_世界设定/场景设定.md", docTitle: "场景设定", prefix: "scn", label: "场景" },
  prop: { relPath: "02_世界设定/道具设定.md", docTitle: "道具设定", prefix: "prop", label: "道具" },
  style: { relPath: "02_世界设定/风格设定.md", docTitle: "风格设定", prefix: "sty", label: "风格" },
};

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
  newName: z.string().trim().min(1, "新名称不能为空").max(120, "新名称不能超过 120 字"),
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

export interface SettingRenamePreview {
  previewId: string;
  entityId: string;
  category: SettingKind;
  oldName: string;
  newName: string;
  totalReplacements: number;
  skippedAutoMatches: number;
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
  files: z.array(z.object({
    relPath: z.string().min(1),
    sha256Before: z.string().regex(/^[a-f0-9]{64}$/u),
    sha256After: z.string().regex(/^[a-f0-9]{64}$/u),
    contentBefore: z.string(),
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
  if (firstNormalized === ".avw" || firstNormalized === ".git") {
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
  const chainSegments = [".avw", SNAPSHOTS_DIR_NAME, "setting-rename", `${safeId}.json`];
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
  createdAt: string;
  fileChanges: Array<{
    relPath: string;
    before: string;
    after: string;
    beforeSha256: string;
    afterSha256: string;
    occurrenceCount: number;
  }>;
}

const previewCache = new Map<string, InternalRenamePlan>();
const PREVIEW_CACHE_MAX = 100;

function trimName(value: string): string {
  const normalized = value.replace(/\r\n?/gu, "\n").trim();
  if (normalized.length === 0) throw new SettingRenameError("invalid-input", "名称不能为空。");
  if (/[\r\n]/u.test(normalized)) throw new SettingRenameError("invalid-input", "设定名称只能写一行。");
  if (/<!--|-->/u.test(normalized) || /[[\]()]/u.test(normalized)) {
    throw new SettingRenameError("invalid-input", "设定名称不能包含 HTML 注释或方括号、圆括号。");
  }
  return normalized;
}

export function validateSettingEntityName(value: string): string {
  return trimName(value);
}

function docCategoryHint(relPath: string, title: string): TopLevelSettingCategory | null {
  const joined = `${relPath} ${title}`;
  if (/道具|物品/u.test(joined)) return "prop";
  if (/风格|画风/u.test(joined)) return "style";
  if (/场景/u.test(joined)) return "scene";
  if (/角色|人物/u.test(joined)) return "character";
  return null;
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
  const dirAbs = path.join(root, SETTINGS_DIR);
  let names: string[] = [];
  try {
    const entries = await readdir(dirAbs, { withFileTypes: true });
    names = entries
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".md"))
      .map((entry) => entry.name);
  } catch {
    return { documents: [], entities: [], byId: new Map() };
  }

  const preferredOrder = new Map<string, number>(PREFERRED_SETTING_FILES.map((name, idx) => [name, idx]));
  names.sort((a, b) => {
    const pa = preferredOrder.get(a) ?? Number.MAX_SAFE_INTEGER;
    const pb = preferredOrder.get(b) ?? Number.MAX_SAFE_INTEGER;
    return pa !== pb ? pa - pb : a.localeCompare(b, "zh-CN");
  });

  const documents: Step2CatalogDocument[] = [];
  const entities: Step2CatalogEntity[] = [];
  const byId = new Map<string, Step2CatalogEntity>();

  for (const name of names) {
    const relPath = path.posix.join(SETTINGS_DIR, name);
    const content = await readFile(path.join(dirAbs, name), "utf8").catch(() => null);
    if (content === null) continue;
    const title = headingTitle(content, name.replace(/\.md$/iu, ""));
    documents.push({
      relPath,
      title,
      content,
      sha256: sha256Of(content),
      defaultCategory: docCategoryHint(relPath, title),
    });
    const parsed = parseSettingDocument(content, relPath);
    const lines = content.split(/\r?\n/u);
    for (const item of parsed.items) {
      const itemStartIdx = Math.max(0, item.startLine - 1);
      const rawParentEnd = Math.min(lines.length, Math.max(itemStartIdx + 1, item.endLine));
      let parentEndIdx = rawParentEnd;
      for (let scan = itemStartIdx + 1; scan < rawParentEnd; scan += 1) {
        if (/^\s*#{1,2}\s+/u.test(lines[scan]!)) {
          parentEndIdx = scan;
          break;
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
          category: item.kind,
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

function buildNewEntrySection(category: TopLevelSettingCategory, id: string, name: string, overview?: string, basePrompt?: string): string {
  const safeOverview = overview?.trim() || "（补充核心描述与外观特征。）";
  const safePrompt = basePrompt?.trim() || `${name}，统一视觉风格与核心特征。`;
  if (category === "character") {
    return [
      `## ${name}`,
      `- ID：${id}`,
      `- 主角色：是`,
      `- 三视图引用：@${name}三视图`,
      `- 核心身份与概述：${safeOverview}`,
      `- 基础外观提示词：${safePrompt}`,
    ].join("\n");
  }
  if (category === "scene") {
    return [
      `## ${name}`,
      `- ID：${id}`,
      `- 需要场景图：是`,
      `- 场景图引用：@${name}场景图`,
      `- 空间概述：${safeOverview}`,
      `- 基础场景提示词：${safePrompt}`,
    ].join("\n");
  }
  if (category === "prop") {
    return [
      `## ${name}`,
      `- ID：${id}`,
      `- 道具概述：${safeOverview}`,
      `- 外观与材质提示词：${safePrompt}`,
    ].join("\n");
  }
  return [
    `## ${name}`,
    `- ID：${id}`,
    `- 风格基调：${safeOverview}`,
    `- 风格提示词：${safePrompt}`,
  ].join("\n");
}

function insertTopLevelSectionPreservingRules(existing: string, section: string): string {
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const lines = existing.split(/\r?\n/u);
  let tailRuleIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s*##\s+(?:连续性规则|下游继承规则)\s*$/u.test(lines[i]!)) {
      tailRuleIdx = i;
      break;
    }
  }
  const sectionLines = section.split(/\r?\n/u);
  if (tailRuleIdx === -1) {
    const baseText = existing.replace(/\s+$/u, "");
    const normalizedSection = sectionLines.join(eol);
    return baseText.length > 0 ? `${baseText}${eol}${eol}${normalizedSection}${eol}` : `${normalizedSection}${eol}`;
  }
  const before = lines.slice(0, tailRuleIdx);
  while (before.length > 0 && before[before.length - 1]!.trim() === "") {
    before.pop();
  }
  const after = lines.slice(tailRuleIdx);
  while (after.length > 0 && after[after.length - 1]!.trim() === "") {
    after.pop();
  }
  const nextLines = [...before, ...(before.length > 0 ? [""] : []), ...sectionLines, "", ...after];
  return `${nextLines.join(eol)}${eol}`;
}

export async function createStep2SettingEntryUnlocked(
  projectRoot: string,
  input: { category: TopLevelSettingCategory; name: string; overview?: string; basePrompt?: string },
): Promise<{ entity: Step2CatalogEntity; relPath: string; sha256: string }> {
  const root = path.resolve(projectRoot);
  const spec = SETTING_FILE_BY_CATEGORY[input.category];
  const name = trimName(input.name);
  const entityId = generateSettingId(spec.prefix);
  const absPath = path.join(root, spec.relPath);
  const existing = await readFile(absPath, "utf8").catch(() => `# ${spec.docTitle}\n`);
  const section = buildNewEntrySection(input.category, entityId, name, input.overview, input.basePrompt);
  const nextContent = insertTopLevelSectionPreservingRules(existing, section);
  await mkdir(path.dirname(absPath), { recursive: true });
  await atomicWriteFile(absPath, nextContent, { allowedRoot: root });
  await syncBaselineAfterDesktopWrite(root, [spec.relPath]);
  const catalog = await scanStep2SettingsCatalog(root);
  const entity = catalog.byId.get(entityId);
  if (entity === undefined) {
    throw new SettingRenameError("rename-write-failed", `新建第 2 步设定「${name}」后未能重新读出。`);
  }
  const impacted = await findShotsReferencingEntity(root, [entityId], entity.name);
  if (impacted.length > 0) {
    await applyCascadeImpactUnlocked(root, {
      changeKind: "setting-entity",
      targetShotIds: impacted,
      scope: "all",
      reason: `第 2 步新增设定「${entity.name}」关联已引用镜头`,
    });
  }
  return { entity, relPath: spec.relPath, sha256: sha256Of(nextContent) };
}

export async function createStep2SettingEntry(
  projectRoot: string,
  input: { category: TopLevelSettingCategory; name: string; overview?: string; basePrompt?: string },
): Promise<{ entity: Step2CatalogEntity; relPath: string; sha256: string }> {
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

function isAutoGeneratedUneditedPrompt(content: string): boolean {
  if (LOCK_MARKER_PATTERN.test(content)) return false;
  const recorded = readGeneratedFileHash(content);
  if (recorded === null) return false;
  const stripped = stripGeneratedFileHash(content).replace(/\r\n?/gu, "\n").replace(/\n+$/u, "");
  const digest = createHash("sha256").update(stripped, "utf8").digest("hex");
  return recorded === digest;
}

async function collectRenameTargetFiles(root: string): Promise<string[]> {
  const seen = new Set<string>();
  const ordered: string[] = [];
  const pushUnique = (relPath: string): void => {
    const normalized = relPath.replace(/\\/gu, "/");
    if (!seen.has(normalized)) {
      seen.add(normalized);
      ordered.push(normalized);
    }
  };

  const step2Files: string[] = [];
  await collectMarkdownFilesRecursive(root, SETTINGS_DIR, step2Files);
  for (const rel of step2Files) pushUnique(rel);

  const scriptRel = "01_概念策划/剧本.md";
  const scriptContent = await readFile(path.join(root, scriptRel), "utf8").catch(() => null);
  if (scriptContent !== null) pushUnique(scriptRel);

  const contentFiles: string[] = [];
  await collectMarkdownFilesRecursive(root, "内容", contentFiles);
  for (const rel of contentFiles) pushUnique(rel);

  for (const promptDir of ["04_图片提示词", "05_视频提示词"]) {
    const promptFiles: string[] = [];
    await collectMarkdownFilesRecursive(root, promptDir, promptFiles);
    for (const rel of promptFiles) {
      const content = await readFile(path.join(root, rel), "utf8").catch(() => null);
      if (content === null) continue;
      // 未手工修改/锁定的自动生成文件由后续 assembleContentTree 统一刷新；人工写过或锁定的提示词才直接扫描替换。
      if (!isAutoGeneratedUneditedPrompt(content)) {
        pushUnique(rel);
      }
    }
  }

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

function replaceInFile(
  relPath: string,
  content: string,
  entity: Step2CatalogEntity,
  newName: string,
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

  // Step 2 自身标题与角色/场景自身声明的 @旧名三视图 / @旧名场景图（精确用 entity.startLine..endLine 锚定，不依赖全局同名替换以免误伤同名条目）。
  if (relPath === entity.relPath) {
    const initialZones = autoZoneRanges(working, relPath);
    const sectionLineEdits: Array<{ line: number; start: number; end: number; nextLine: string; beforeLine: string }> = [];

    const headBounds = lineBoundsAtNumber(working, entity.startLine);
    if (headBounds !== null && !intersectsZones(headBounds.start, headBounds.end, initialZones)) {
      let nextLine: string | null = null;
      if (entity.category === "state" || entity.category === "angle") {
        const subMatch = headBounds.lineText.match(/^(\s*###\s+(?:状态|角度)\s*[：:])\s*(.+?)(\s*)$/u);
        if (subMatch !== null) {
          nextLine = `${subMatch[1]}${newName}${subMatch[3] ?? ""}`;
        }
      } else {
        const h2Match = headBounds.lineText.match(/^(\s*##\s+)(.+?)(\s*)$/u);
        if (h2Match !== null) {
          nextLine = `${h2Match[1]}${newName}${h2Match[3] ?? ""}`;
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
          `(?<!\\[)@${escapeRegExp(entity.name)}((?:_[^@\\s，。、；;：:（）()【】\\[\\]<>《》"'\`]+)?)${assetSuffix}(?=$|[\\s，。、；;：:)）】\\]'"\`<>])`,
          "gu",
        );
        let inChildSection = false;
        let inChildRefBlock = false;
        const maxLine = Math.max(entity.startLine, entity.endLine);
        for (let lineNo = entity.startLine + 1; lineNo <= maxLine; lineNo += 1) {
          const lineBounds = lineBoundsAtNumber(working, lineNo);
          if (lineBounds === null) break;
          if (/^\s*##\s+/u.test(lineBounds.lineText)) break;
          if (/^\s*###\s+/u.test(lineBounds.lineText)) {
            inChildSection = true;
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
  let skippedAutoMatches = 0;

  for (const match of working.matchAll(ENTITY_REF_PATTERN)) {
    const index = match.index;
    if (index === undefined) continue;
    const raw = match[0];
    const rawDisplay = match[1] ?? "";
    const refId = match[2] ?? "";
    if (refId !== entity.entityId) continue;
    const end = index + raw.length;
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

  if (replacements.length > 0) {
    let rebuilt = working;
    for (let i = replacements.length - 1; i >= 0; i -= 1) {
      const item = replacements[i]!;
      rebuilt = `${rebuilt.slice(0, item.start)}${item.next}${rebuilt.slice(item.end)}`;
    }
    working = rebuilt;
    const afterLines = working.split(/\r?\n/u);
    const seenLines = new Set<number>(snippets.map((item) => item.line));
    for (const item of replacements) {
      if (seenLines.has(item.line)) continue;
      seenLines.add(item.line);
      snippets.push({
        line: item.line,
        before: originalLines[item.line - 1] ?? "",
        after: afterLines[item.line - 1] ?? "",
      });
    }
  }

  return {
    after: working,
    occurrenceCount: headingCount + replacements.length,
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

  const targetFiles = await collectRenameTargetFiles(root);
  const fileChanges: InternalRenamePlan["fileChanges"] = [];
  const files: RenameFilePreview[] = [];
  let totalReplacements = 0;
  let skippedAutoMatches = 0;

  for (const relPath of targetFiles) {
    const absPath = path.join(root, relPath);
    const content = await readFile(absPath, "utf8").catch(() => null);
    if (content === null) continue;
    const patched = replaceInFile(relPath, content, entity, newName);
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

  const previewId = `srp-${randomUUID()}`;
  const notes: string[] = [];
  if (skippedAutoMatches > 0) {
    notes.push(`已跳过 ${skippedAutoMatches} 处位于 avw:auto 自动区块的引用，应用后将通过整理自动区块统一刷新。`);
  }
  if (files.length === 0) {
    notes.push("没有检测到需要改名的文字差异。");
  }

  const plan: InternalRenamePlan = {
    previewId,
    projectRoot: root,
    createdAt: new Date().toISOString(),
    entityId: entity.entityId,
    category: entity.category,
    oldName: entity.name,
    newName,
    totalReplacements,
    skippedAutoMatches,
    files,
    notes,
    fileChanges,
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
  const plan = previewCache.get(parsed.data.previewId);
  if (plan === undefined || path.resolve(plan.projectRoot) !== root) {
    throw new SettingRenameError("preview-expired", "改名预览已失效，请重新预览后再确认应用。");
  }

  return withProjectWriteLock(root, async () => {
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

    const snapshotId = `rename-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const snapshotAbs = resolveAvwSafePath(root, SNAPSHOTS_DIR_NAME, "setting-rename", `${snapshotId}.json`);
    const snapshotRelPath = path.relative(root, snapshotAbs).replace(/\\/gu, "/");
    await mkdir(path.dirname(snapshotAbs), { recursive: true });
    await atomicWriteFile(
      snapshotAbs,
      `${JSON.stringify({
        schemaVersion: 1,
        snapshotId,
        createdAt: new Date().toISOString(),
        entityId: plan.entityId,
        oldName: plan.oldName,
        newName: plan.newName,
        files: plan.fileChanges.map((change) => ({
          relPath: change.relPath,
          sha256Before: change.beforeSha256,
          sha256After: change.afterSha256,
          contentBefore: change.before,
        })),
      }, null, 2)}\n`,
      { allowedRoot: root },
    );

    const updatedFiles: SettingRenameReceipt["updatedFiles"] = [];
    const writtenChanges: Array<{ relPath: string; absPath: string; before: string }> = [];
    let currentRelPath = "";
    try {
      for (let index = 0; index < plan.fileChanges.length; index += 1) {
        const change = plan.fileChanges[index]!;
        currentRelPath = change.relPath;
        const absPath = resolveProjectSafeFilePath(root, change.relPath);
        await options?.beforeWriteFile?.({
          relPath: change.relPath,
          index,
          total: plan.fileChanges.length,
        });
        await atomicWriteFile(absPath, change.after, { allowedRoot: root });
        writtenChanges.push({ relPath: change.relPath, absPath, before: change.before });
        updatedFiles.push({
          relPath: change.relPath,
          occurrenceCount: change.occurrenceCount,
          beforeSha256: change.beforeSha256,
          afterSha256: change.afterSha256,
        });
      }
    } catch (writeError: unknown) {
      const rollbackErrors: string[] = [];
      for (let i = writtenChanges.length - 1; i >= 0; i -= 1) {
        const written = writtenChanges[i]!;
        try {
          await atomicWriteFile(written.absPath, written.before, { allowedRoot: root });
        } catch (rbError: unknown) {
          const rbMsg = rbError instanceof Error ? rbError.message : String(rbError);
          rollbackErrors.push(`${written.relPath}：${rbMsg}`);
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
        `改名写入 ${currentRelPath} 失败（${writeMsg}），已自动回滚前 ${writtenChanges.length} 个已写入文件（快照：${snapshotRelPath}）。`,
      );
    }

    previewCache.delete(plan.previewId);

    let assembled: Awaited<ReturnType<typeof assembleContentTree>>;
    try {
      assembled = await assembleContentTree(root);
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
    for (const failure of assembled.writeFailures) {
      assembleIssues.push(`${failure.relPath}：${failure.message}`);
    }
    await syncBaselineAfterDesktopWrite(root, [
      ...updatedFiles.map((f) => f.relPath),
      ...assembled.changes.filter((change) => change.kind !== "unchanged").map((change) => change.relPath),
    ]);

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

    // 预校验全部目标文件路径、父链非符号链接/目录联结且 contentBefore 与 sha256Before 一致；任一非法整批拒绝，不触碰磁盘
    const restorePlan: Array<{
      relPath: string;
      absPath: string;
      contentBefore: string;
      sha256Before: string;
      currentBeforeRestore: string | null;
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
      const targetExists = await assertTargetPathSafeForRestore(root, file.relPath, absPath);
      const currentBeforeRestore = targetExists ? await readFile(absPath, "utf8") : null;
      restorePlan.push({
        relPath: file.relPath,
        absPath,
        contentBefore: file.contentBefore,
        sha256Before: file.sha256Before,
        currentBeforeRestore,
      });
    }

    const restoredFiles: SettingRenameRestoreReceipt["restoredFiles"] = [];
    const writtenRestores: Array<{ absPath: string; previous: string | null }> = [];
    let activeRelPath = "";
    try {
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
    } catch (restoreError: unknown) {
      for (let i = writtenRestores.length - 1; i >= 0; i -= 1) {
        const entry = writtenRestores[i]!;
        if (entry.previous !== null) {
          await atomicWriteFile(entry.absPath, entry.previous, { allowedRoot: root }).catch(() => undefined);
        } else {
          await unlink(entry.absPath).catch(() => undefined);
        }
      }
      const msg = restoreError instanceof Error ? restoreError.message : String(restoreError);
      throw new SettingRenameError(
        "rename-write-failed",
        `恢复快照 ${safeId} 时写入 ${activeRelPath} 失败（${msg}），已逆序回退前 ${writtenRestores.length} 个文件。`,
      );
    }

    let assembled: Awaited<ReturnType<typeof assembleContentTree>>;
    try {
      assembled = await assembleContentTree(root);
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
    for (const failure of assembled.writeFailures) {
      assembleIssues.push(`${failure.relPath}：${failure.message}`);
    }
    await syncBaselineAfterDesktopWrite(root, [
      ...restoredFiles.map((f) => f.relPath),
      ...assembled.changes.filter((change) => change.kind !== "unchanged").map((change) => change.relPath),
    ]);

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
