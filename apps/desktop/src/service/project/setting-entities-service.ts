import { randomUUID } from "node:crypto";
import { lstat, readFile, realpath, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

import { SETTING_OVERVIEW_REL_PATH } from "cranefilm/lib/constants";
import { assembleContentTree, loadMaterialIndex, type MaterialIndex } from "cranefilm/lib/content-assemble";
import type { HumanReviewState } from "cranefilm/lib/media-human-state";
import { mediaIdentityCanonicalKey, mediaOutputDirectory } from "cranefilm/lib/media-records";
import { extractBoundReferenceAssets } from "cranefilm/lib/reference-assets";
import {
  findPrimarySettingField,
  isValidSettingFieldLabel,
  parseSettingDocument,
  parseSettingFieldLine,
  resolveSettingEntityDir,
  verifySettingIds,
} from "cranefilm/lib/setting-models";
import { resolveAvwSafePath, SNAPSHOTS_DIR_NAME } from "../persist/avw-paths.js";
import { readMediaReviewStore, type MediaReviewRead } from "../persist/media-review-store.js";
import { atomicWriteFile } from "./atomic-write.js";
import { syncBaselineAfterDesktopWrite } from "./external-review-service.js";
import { applyCascadeImpactUnlocked, findShotsReferencingEntity } from "./cascade-engine.js";
import { sha256Of } from "./diff-engine.js";
import { filterAssembledTouchedPaths } from "./keyframe-source-sync.js";
import { withProjectWriteLock } from "./project-write-lock.js";
import { candidateSha256, mediaAssetViewOf, type ProjectSnapshot } from "./read-model.js";
import { readSettingMediaChain, type SettingMediaChainView, type SettingMediaKind, type SettingMediaSelection } from "./setting-media.js";
import {
  SETTING_ENTITY_ID_PATTERN,
  SETTING_FILE_BY_CATEGORY,
  createStep2SettingEntryUnlocked,
  generateSettingId,
  isTemplatePlaceholderSettingEntity,
  scanStep2SettingsCatalog,
  settingEntityDirRel,
  settingEntityFileRel,
  validateSettingEntityName,
  type Step2CatalogDocument,
  type TopLevelSettingCategory,
} from "./setting-rename.js";

const SINGLE_ENTITY_PATH_PATTERN = /^02_世界设定\/(?:角色|场景|道具|风格)\/[^/]+\/[^/]+\.md$/u;

async function refreshSummariesAndSyncBaseline(projectRoot: string, touchedRelPaths: readonly string[]): Promise<string[]> {
  const warnings: string[] = [];
  let assembled: Awaited<ReturnType<typeof assembleContentTree>>;
  try {
    assembled = await assembleContentTree(projectRoot, { force: false, skipBackup: true });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    warnings.push(`自动汇总总单刷新失败：${msg}`);
    console.warn(`[setting-entities-service] assembleContentTree failed for ${projectRoot}: ${msg}`);
    if (touchedRelPaths.length > 0) {
      await syncBaselineAfterDesktopWrite(projectRoot, [...new Set(touchedRelPaths)]);
    }
    return warnings;
  }
  const filtered = filterAssembledTouchedPaths({
    modifiedSourceRelPaths: touchedRelPaths,
    deletedDerivedRelPaths: [],
    assembleResult: assembled,
  });
  for (const failure of filtered.writeFailures) {
    warnings.push(`汇总单写入失败（${failure.relPath}）：${failure.message}`);
  }
  for (const issue of assembled.issues ?? []) {
    if (issue.code === "content-summary-manual-drift") {
      warnings.push(issue.message);
    }
  }
  if (filtered.touchedRelPaths.length > 0) {
    await syncBaselineAfterDesktopWrite(projectRoot, filtered.touchedRelPaths);
  }
  return warnings;
}

const SETTINGS_SNAPSHOT_SUBDIR = "settings";
const EMPTY_MEDIA_REVIEW: MediaReviewRead = { status: "missing", needsRecheck: [] };

const OVERVIEW_LABELS: readonly string[] = [
  "核心身份与概述",
  "核心身份",
  "空间概述",
  "空间位置",
  "道具概述",
  "风格基调",
  "概述",
  "景别与视角",
];

const PROMPT_LABELS: readonly string[] = [
  "基础外观提示词",
  "基础场景提示词",
  "外观与材质提示词",
  "风格提示词",
  "生图提示词",
  "参考图提示词",
  "空间提示词",
  "提示词",
];

export type SettingWorkspaceCategory = TopLevelSettingCategory;

export interface Step2LinkedShotSummary {
  shotId: string;
  sceneId?: string;
  groupId?: string;
  label: string;
  matchReason: string;
  relPath: string;
}

export interface Step2EntityMediaCandidate {
  version: number;
  candidate: number;
  fileName: string;
  relativePath: string;
  sha256?: string;
  fileFound: boolean;
  selected: boolean;
  reviewStatus: string;
  humanState: HumanReviewState;
}

export interface Step2EntityMediaSummary {
  identityKey: string;
  kind: SettingMediaKind;
  selected: {
    version: number;
    candidate: number;
    fileName: string;
    relativePath: string;
    sha256?: string;
    readable: boolean;
  } | null;
  candidateCount: number;
  acceptedCount: number;
  recheckCount: number;
  unreviewedCount: number;
  candidates: Step2EntityMediaCandidate[];
  base: SettingMediaSelection | null;
  blocker: string | null;
  history: SettingMediaChainView["history"];
}

export interface Step2EntityField {
  label: string;
  value: string;
  line: number;
}

export interface Step2WorkspaceVariant {
  entityId: string;
  category: "state" | "angle";
  name: string;
  parentId: string;
  parentName: string;
  relPath: string;
  startLine: number;
  endLine: number;
  fileSha256: string;
  sectionSha256: string;
  fields: Step2EntityField[];
  overview: string;
  basePrompt: string;
  media: Step2EntityMediaSummary;
  linkedShots: Step2LinkedShotSummary[];
}

export interface Step2WorkspaceEntity {
  entityId: string;
  category: SettingWorkspaceCategory;
  name: string;
  relPath: string;
  startLine: number;
  endLine: number;
  fileSha256: string;
  sectionSha256: string;
  fields: Step2EntityField[];
  overview: string;
  basePrompt: string;
  referenceToken: string;
  isMain?: boolean;
  needsImage?: boolean;
  media: Step2EntityMediaSummary;
  variants: Step2WorkspaceVariant[];
  linkedShots: Step2LinkedShotSummary[];
}

export interface Step2PropInventoryRow {
  code: string;
  name: string;
  owner: string;
  needsImage: string;
  referenceToken: string;
  appearance: string;
  imageRelPath: string;
  avoidTerms: string;
}

export interface Step2SettingsWorkspaceView {
  projectRoot: string;
  overviewRelPath?: string;
  groups: Array<{
    category: SettingWorkspaceCategory;
    label: string;
    relPath: string;
    entities: Step2WorkspaceEntity[];
  }>;
  documents: Step2CatalogDocument[];
  propInventory?: {
    relPath: string;
    rows: Step2PropInventoryRow[];
  };
  entityCount: number;
  variantCount: number;
  warnings: string[];
}

export type SettingEntityErrorCode =
  | "invalid-input"
  | "setting-not-found"
  | "setting-conflict"
  | "setting-delete-forbidden"
  | "setting-verification-failed"
  | "setting-write-failed";

export class SettingEntityError extends Error {
  constructor(
    readonly code: SettingEntityErrorCode,
    message: string,
    readonly httpStatus: number,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "SettingEntityError";
  }
}

export const settingEntityCreateInputSchema = z.object({
  category: z.enum(["character", "scene", "prop", "style"]),
  name: z.string().min(1, "设定名称不能为空"),
  overview: z.string().optional(),
  basePrompt: z.string().optional(),
  isMain: z.boolean().optional(),
  needsImage: z.boolean().optional(),
}).strict();

export const settingEntityFieldInputSchema = z.object({
  label: z.string().min(1, "字段名不能为空"),
  value: z.string(),
}).strict();

export const settingEntitySaveInputSchema = z.object({
  entityId: z.string().regex(SETTING_ENTITY_ID_PATTERN, "entityId 必须为合法设定稳定 ID"),
  name: z.string().min(1, "名称不能为空").optional(),
  fields: z.array(settingEntityFieldInputSchema).optional(),
  overview: z.string().optional(),
  basePrompt: z.string().optional(),
  isMain: z.boolean().optional(),
  needsImage: z.boolean().optional(),
  baseSectionSha256: z.string().regex(/^[a-f0-9]{64}$/u, "baseSectionSha256 格式不合法").optional(),
  baseFileSha256: z.string().regex(/^[a-f0-9]{64}$/u, "baseFileSha256 格式不合法").optional(),
  resolution: z.enum(["check", "overwrite"]).optional(),
}).strict();

export const settingVariantAddInputSchema = z.object({
  parentId: z.string().regex(/^(chr|scn)-[0-9a-f]{24}$/u, "parentId 必须为角色或场景稳定 ID"),
  kind: z.enum(["state", "angle"]),
  name: z.string().min(1, "子项名称不能为空"),
  overview: z.string().optional(),
  basePrompt: z.string().optional(),
  fields: z.array(settingEntityFieldInputSchema).optional(),
}).strict();

export const settingVariantDeleteInputSchema = z.object({
  entityId: z.string().regex(SETTING_ENTITY_ID_PATTERN, "entityId 必须为合法设定稳定 ID"),
}).strict();

export type SettingEntityCreateInput = z.output<typeof settingEntityCreateInputSchema>;
export type SettingEntitySaveInput = z.output<typeof settingEntitySaveInputSchema>;
export type SettingVariantAddInput = z.output<typeof settingVariantAddInputSchema>;
export type SettingVariantDeleteInput = z.output<typeof settingVariantDeleteInputSchema>;

interface SectionSpan {
  relPath: string;
  absPath: string;
  eol: "\r\n" | "\n";
  lines: string[];
  fileContent: string;
  fileSha256: string;
  sectionStartIdx: number;
  sectionEndIdx: number;
  removeEndIdx: number;
  sectionText: string;
  sectionSha256: string;
  entityId: string;
  name: string;
  isChild: boolean;
  category: SettingWorkspaceCategory | "state" | "angle";
  parentId: string | null;
  parentName: string | null;
  parentEndIdx: number;
  fields: Step2EntityField[];
}

function cleanSingleLineValue(value: string): string {
  const normalized = value.replace(/\r?\n/gu, " ").trim();
  if (/<!--|-->/u.test(normalized)) {
    throw new SettingEntityError("invalid-input", "字段内容不能包含 HTML 注释标记。", 400);
  }
  return normalized;
}

function cleanFieldLabel(label: string, allowedExistingLabels?: ReadonlySet<string>): string {
  const trimmed = label.replace(/\r?\n/gu, " ").trim();
  if (trimmed.length === 0) {
    throw new SettingEntityError("invalid-input", "字段名称不能为空。", 400);
  }
  if (/<!--|-->/u.test(trimmed)) {
    throw new SettingEntityError("invalid-input", `字段名称「${trimmed}」不能包含顶层冒号、未闭合括号或注释标记。`, 400);
  }
  if (!isValidSettingFieldLabel(trimmed)) {
    // 仅放行磁盘原本已存在的历史未闭合括号键名（且须满足往返解析），严禁新建未闭合括号键名
    const roundTripped = parseSettingFieldLine(`- ${trimmed}：__v__`);
    const isLegacyExisting =
      allowedExistingLabels?.has(trimmed) === true
      && roundTripped !== null
      && roundTripped.label === trimmed
      && roundTripped.value === "__v__";
    if (!isLegacyExisting) {
      throw new SettingEntityError("invalid-input", `字段名称「${trimmed}」不能包含顶层冒号、未闭合括号或注释标记。`, 400);
    }
  }
  return trimmed;
}

function trimTrailingBlankIndices(lines: readonly string[], startIdx: number, endIdx: number): number {
  let cursor = endIdx;
  while (cursor > startIdx + 1 && lines[cursor - 1]!.trim() === "") {
    cursor -= 1;
  }
  return cursor;
}

function findEntitySpansInDocument(relPath: string, absPath: string, content: string): SectionSpan[] {
  const eol: "\r\n" | "\n" = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/u);
  const fileSha256 = sha256Of(content);
  const parsed = parseSettingDocument(content, relPath);
  const isSingle = SINGLE_ENTITY_PATH_PATTERN.test(relPath.replace(/\\/gu, "/"));
  const spans: SectionSpan[] = [];

  for (const item of parsed.items) {
    const itemStartIdx = Math.max(0, item.startLine - 1);
    const rawParentEnd = Math.min(lines.length, Math.max(itemStartIdx + 1, item.endLine));
    // 旧多条目文档按真实 ## 边界截断最后一条实体；D64 单实体文档内 ## 属于同实体小节，不截断。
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
    const firstChildIdx = sortedChildren.length > 0 ? sortedChildren[0]!.startLine - 1 : parentEndIdx;
    const ownEndIdx = trimTrailingBlankIndices(lines, itemStartIdx, Math.min(parentEndIdx, firstChildIdx));
    const ownSectionText = lines.slice(itemStartIdx, ownEndIdx).join("\n");
    const ownFields = item.fields.filter((f) => f.line >= item.startLine && f.line <= ownEndIdx);

    if (item.id.length > 0) {
      spans.push({
        relPath,
        absPath,
        eol,
        lines,
        fileContent: content,
        fileSha256,
        sectionStartIdx: itemStartIdx,
        sectionEndIdx: ownEndIdx,
        removeEndIdx: firstChildIdx,
        sectionText: ownSectionText,
        sectionSha256: sha256Of(ownSectionText),
        entityId: item.id,
        name: item.name,
        isChild: false,
        category: item.kind,
        parentId: null,
        parentName: null,
        parentEndIdx,
        fields: ownFields,
      });
    }

    for (let idx = 0; idx < sortedChildren.length; idx += 1) {
      const child = sortedChildren[idx]!;
      const childStartIdx = Math.max(0, child.startLine - 1);
      // parseSettingDocument 将 child.endLine 设成父段落的 end，不可直接用于切片；按下一个 ###/## 重新计算真实边界。
      let removeEndIdx = parentEndIdx;
      for (let scan = childStartIdx + 1; scan < parentEndIdx; scan += 1) {
        if (/^\s*#{1,3}\s+/u.test(lines[scan]!)) {
          removeEndIdx = scan;
          break;
        }
      }
      const childEndIdx = trimTrailingBlankIndices(lines, childStartIdx, removeEndIdx);
      const childText = lines.slice(childStartIdx, childEndIdx).join("\n");
      const childFields = child.fields.filter((f) => f.line >= child.startLine && f.line <= childEndIdx);
      if (child.id.length > 0) {
        spans.push({
          relPath,
          absPath,
          eol,
          lines,
          fileContent: content,
          fileSha256,
          sectionStartIdx: childStartIdx,
          sectionEndIdx: childEndIdx,
          removeEndIdx,
          sectionText: childText,
          sectionSha256: sha256Of(childText),
          entityId: child.id,
          name: child.name,
          isChild: true,
          category: child.kind,
          parentId: item.id || null,
          parentName: item.name,
          parentEndIdx,
          fields: childFields,
        });
      }
    }
  }
  return spans;
}

async function resolveSettingDirectoryDocs(projectRoot: string): Promise<Array<{ relPath: string; absPath: string; content: string }>> {
  const catalog = await scanStep2SettingsCatalog(projectRoot);
  return catalog.documents.map((doc) => ({
    relPath: doc.relPath,
    absPath: path.join(path.resolve(projectRoot), doc.relPath),
    content: doc.content,
  }));
}

async function findSpanByEntityId(projectRoot: string, entityId: string): Promise<{ span: SectionSpan; allDocs: Array<{ relPath: string; absPath: string; content: string }> }> {
  const allDocs = await resolveSettingDirectoryDocs(projectRoot);
  for (const doc of allDocs) {
    const spans = findEntitySpansInDocument(doc.relPath, doc.absPath, doc.content);
    const hit = spans.find((item) => item.entityId === entityId);
    if (hit !== undefined) {
      return { span: hit, allDocs };
    }
  }
  throw new SettingEntityError("setting-not-found", "未找到对应的设定条目。", 404, { entityId });
}

async function writeSettingsSnapshotUnlocked(input: {
  projectRoot: string;
  operation: "create" | "save" | "variant-add" | "variant-delete";
  entityId: string;
  relPath: string;
  existedBefore: boolean;
  contentBefore: string | null;
}): Promise<string> {
  const snapshotId = `set-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const relSnapshot = path.posix.join(".cranefilm", SNAPSHOTS_DIR_NAME, SETTINGS_SNAPSHOT_SUBDIR, `${snapshotId}.json`);
  const fileAbs = resolveAvwSafePath(input.projectRoot, SNAPSHOTS_DIR_NAME, SETTINGS_SNAPSHOT_SUBDIR, `${snapshotId}.json`);
  const payload = {
    schemaVersion: 1,
    snapshotId,
    operation: input.operation,
    entityId: input.entityId,
    relPath: input.relPath,
    createdAt: new Date().toISOString(),
    existedBefore: input.existedBefore,
    sha256Before: input.contentBefore === null ? null : sha256Of(input.contentBefore),
    contentBefore: input.contentBefore,
  };
  await atomicWriteFile(fileAbs, `${JSON.stringify(payload, null, 2)}\n`, { allowedRoot: path.resolve(input.projectRoot) });
  return relSnapshot;
}

function verifyAllSettingDocsOrThrow(docs: ReadonlyArray<{ relPath: string; content: string }>, targetRelPath?: string): void {
  const idCountByPath = new Map(docs.map((doc) => [doc.relPath, parseSettingDocument(doc.content, doc.relPath).ids.size]));
  const issues = verifySettingIds(docs).filter(
    (issue) =>
      !(
        issue.code === "missing-setting-id"
        && issue.path !== undefined
        && issue.path !== targetRelPath
        && (idCountByPath.get(issue.path) ?? 0) === 0
      ),
  );
  if (issues.length > 0) {
    throw new SettingEntityError(
      "setting-verification-failed",
      `设定结构校验未通过：${issues.map((item) => item.message).join("；")}`,
      422,
      { issues },
    );
  }
}

function firstMatchingFieldValue(fields: readonly Step2EntityField[], candidates: readonly string[]): string {
  return findPrimarySettingField(fields, candidates)?.value.trim() ?? "";
}

function canonicalOverviewLabel(
  category: SettingWorkspaceCategory | "state" | "angle",
  fields: readonly Step2EntityField[],
  incomingFields?: ReadonlyArray<{ label: string; value: string }>,
): string {
  const candidates = category === "state" ? [...OVERVIEW_LABELS, "外观特征"] : OVERVIEW_LABELS;
  const fromDisk = findPrimarySettingField(fields, candidates);
  if (fromDisk !== null) return fromDisk.label;
  if (incomingFields !== undefined) {
    const fromIncoming = findPrimarySettingField(incomingFields, candidates);
    if (fromIncoming !== null) return fromIncoming.label;
  }
  switch (category) {
    case "character":
      return "核心身份与概述";
    case "scene":
      return "空间概述";
    case "prop":
      return "道具概述";
    case "style":
      return "风格基调";
    case "state":
      return "外观特征";
    case "angle":
      return "景别与视角";
  }
}

function canonicalPromptLabel(
  category: SettingWorkspaceCategory | "state" | "angle",
  fields: readonly Step2EntityField[],
  incomingFields?: ReadonlyArray<{ label: string; value: string }>,
): string {
  const fromDisk = findPrimarySettingField(fields, PROMPT_LABELS);
  if (fromDisk !== null) return fromDisk.label;
  if (incomingFields !== undefined) {
    const fromIncoming = findPrimarySettingField(incomingFields, PROMPT_LABELS);
    if (fromIncoming !== null) return fromIncoming.label;
  }
  switch (category) {
    case "character":
      return "基础外观提示词";
    case "scene":
      return "基础场景提示词";
    case "prop":
      return "外观与材质提示词";
    case "style":
      return "风格提示词";
    case "state":
      return "生图提示词";
    case "angle":
      return "空间提示词";
  }
}

function mediaKindForCategory(category: SettingWorkspaceCategory | "state" | "angle"): SettingMediaKind {
  switch (category) {
    case "character":
      return "foundation";
    case "state":
      return "state";
    case "scene":
      return "scene-foundation";
    case "angle":
      return "angle";
    case "prop":
      return "prop";
    case "style":
      return "style";
  }
}

function humanShotLabel(shot: ProjectSnapshot["shots"][number], orderIndex: number): string {
  const numMatch = shot.shotId.match(/(\d+)([a-z])?$/iu);
  const seqText = numMatch ? `${Number(numMatch[1])}${(numMatch[2] ?? "").toLowerCase()}` : String(orderIndex + 1);
  return shot.displayName ? `第 ${seqText} 镜 · ${shot.displayName}` : `第 ${seqText} 镜`;
}

function collectLinkedShotsForEntity(
  snapshot: ProjectSnapshot | null | undefined,
  entityId: string,
  entityName: string,
  category: SettingWorkspaceCategory | "state" | "angle",
  referenceToken: string,
  summaryTextsByShotId?: ReadonlyMap<string, string>,
): Step2LinkedShotSummary[] {
  if (!snapshot) return [];
  const linked: Step2LinkedShotSummary[] = [];
  const refMarker = `(ref:${entityId})`;
  const directTokens = new Set<string>();
  if (referenceToken.length > 0) directTokens.add(referenceToken);
  if (category === "character") directTokens.add(`@${entityName}三视图`);
  if (category === "scene") directTokens.add(`@${entityName}场景图`);

  snapshot.shots.forEach((shot, idx) => {
    const reasons: string[] = [];
    const textChunks: string[] = [];
    const summaryText = summaryTextsByShotId?.get(shot.shotId) ?? "";
    if (summaryText) textChunks.push(summaryText);
    if (shot.assembledVideoPrompt) textChunks.push(shot.assembledVideoPrompt);
    for (const sb of shot.storyboards) {
      textChunks.push(sb.body);
      if (sb.videoPrompt) textChunks.push(sb.videoPrompt);
    }
    const joined = textChunks.join("\n");
    if (joined.includes(refMarker)) {
      reasons.push("显式关联此设定");
    }
    const summaryAssets = summaryText
      ? extractBoundReferenceAssets(summaryText, { step: 5, excludeSections: true })
      : [];
    const tokenHit = [...shot.referenceAssets, ...summaryAssets].some(
      (asset) => directTokens.has(asset.token) || (category !== "state" && category !== "angle" && asset.name === entityName && asset.token === `@${entityName}`),
    );
    if (tokenHit) {
      reasons.push(category === "character" ? "镜头引用角色三视图" : category === "scene" ? "镜头引用场景图" : "镜头引用参考资产");
    }
    if (reasons.length > 0) {
      linked.push({
        shotId: shot.shotId,
        ...(shot.sceneId ? { sceneId: shot.sceneId } : {}),
        ...(shot.groupId ? { groupId: shot.groupId } : {}),
        label: humanShotLabel(shot, idx),
        matchReason: [...new Set(reasons)].join("；"),
        relPath: shot.summaryRelPath,
      });
    }
  });
  return linked;
}

async function buildMediaSummary(
  projectRoot: string,
  kind: SettingMediaKind,
  stableId: string,
  baseStableId: string | undefined,
  materialIndex: MaterialIndex,
  mediaReview: MediaReviewRead,
): Promise<Step2EntityMediaSummary> {
  const chainRes = await readSettingMediaChain(projectRoot, {
    kind,
    stableId,
    ...(baseStableId ? { baseStableId } : {}),
  });
  if (!chainRes.ok) {
    return {
      identityKey: `${kind}:${stableId}`,
      kind,
      selected: null,
      candidateCount: 0,
      acceptedCount: 0,
      recheckCount: 0,
      unreviewedCount: 0,
      candidates: [],
      base: null,
      blocker: chainRes.message,
      history: [],
    };
  }
  const canonicalKey = mediaIdentityCanonicalKey(
    materialIndex.canonicalRecords.get(chainRes.identityKey)?.identity ??
      materialIndex.records.get(chainRes.identityKey)?.identity ?? {
        category: kind === "scene-foundation" || kind === "angle" ? "scene" : kind === "prop" ? "prop" : kind === "style" ? "style" : "character",
        objectId: stableId,
        purpose: kind,
      },
  );
  const record = materialIndex.canonicalRecords.get(canonicalKey) ?? materialIndex.records.get(chainRes.identityKey);
  const ownCandidates = chainRes.own?.candidates ?? [];
  const enrichedCandidates: Step2EntityMediaCandidate[] = [];
  let acceptedCount = 0;
  let recheckCount = 0;
  let unreviewedCount = 0;

  for (const cand of ownCandidates) {
    const recCand = record?.candidates.find((item) => item.version === cand.version && item.candidate === cand.candidate);
    let sha256: string | undefined;
    if (record && recCand) {
      sha256 = await candidateSha256(projectRoot, record, recCand);
    }
    const fileFound = sha256 !== undefined;
    const view =
      record && recCand
        ? mediaAssetViewOf(record, recCand, sha256, mediaReview, false)
        : null;
    const humanState: HumanReviewState = view?.humanState ?? (cand.reviewStatus === "approved" || cand.reviewStatus === "accepted" ? "accepted" : cand.reviewStatus === "rejected" ? "not-ready" : "waiting");
    if (humanState === "accepted") acceptedCount += 1;
    else if (humanState === "needs-recheck") recheckCount += 1;
    else if (humanState === "waiting") unreviewedCount += 1;

    const candRelPath = (cand as { relativePath?: string }).relativePath;
    const hasExplicitPath = Boolean(candRelPath || recCand?.relativePath || recCand?.mediaDir || record?.identity.mediaDir);
    const resolvedEntityDir = hasExplicitPath ? null : await resolveSettingEntityDir(projectRoot, stableId).catch(() => null);
    const rawRelPath =
      candRelPath
      ?? recCand?.relativePath
      ?? (recCand?.mediaDir ? `${recCand.mediaDir.replace(/\/+$/u, "")}/${cand.fileName}` : undefined)
      ?? (record?.identity.mediaDir ? `${record.identity.mediaDir.replace(/\/+$/u, "")}/${cand.fileName}` : undefined)
      ?? (resolvedEntityDir ? `${resolvedEntityDir.relDir}/${cand.fileName}` : undefined)
      ?? (record ? `${mediaOutputDirectory(record.identity)}/${cand.fileName}` : "");
    const relPath = rawRelPath.replaceAll("\\", "/");
    enrichedCandidates.push({
      version: cand.version,
      candidate: cand.candidate,
      fileName: cand.fileName,
      relativePath: relPath,
      ...(sha256 ? { sha256 } : {}),
      fileFound,
      selected: cand.selected,
      reviewStatus: cand.reviewStatus,
      humanState,
    });
  }

  const rawSelected = chainRes.own?.selected ?? null;
  return {
    identityKey: chainRes.identityKey,
    kind,
    selected: rawSelected
      ? {
          version: rawSelected.version,
          candidate: rawSelected.candidate,
          fileName: rawSelected.fileName,
          relativePath: rawSelected.relativePath,
          ...(rawSelected.sha256 ? { sha256: rawSelected.sha256 } : {}),
          readable: rawSelected.readable,
        }
      : null,
    candidateCount: enrichedCandidates.length,
    acceptedCount,
    recheckCount,
    unreviewedCount,
    candidates: enrichedCandidates,
    base: chainRes.base,
    blocker: chainRes.blocker,
    history: chainRes.history,
  };
}

export async function readStep2SettingsWorkspace(
  projectRoot: string,
  snapshot?: ProjectSnapshot | null,
): Promise<Step2SettingsWorkspaceView> {
  const root = await realpath(projectRoot);
  const warnings: string[] = [];
  const [catalog, materialIndex, mediaReview] = await Promise.all([
    scanStep2SettingsCatalog(root),
    loadMaterialIndex(root),
    readMediaReviewStore(root).catch((): MediaReviewRead => EMPTY_MEDIA_REVIEW),
  ]);
  const summaryTextsByShotId = new Map<string, string>();
  if (snapshot && snapshot.shots.length > 0) {
    const entries = await Promise.all(
      snapshot.shots.map(async (shot) => {
        const text = await readFile(path.join(root, shot.summaryRelPath), "utf8").catch(() => "");
        return [shot.shotId, text] as const;
      }),
    );
    for (const [shotId, text] of entries) {
      if (text) summaryTextsByShotId.set(shotId, text);
    }
  }
  if (mediaReview.status === "invalid" && "warning" in mediaReview) {
    warnings.push(mediaReview.warning);
  }

  const groupsMap: Record<SettingWorkspaceCategory, Step2WorkspaceEntity[]> = {
    character: [],
    scene: [],
    prop: [],
    style: [],
  };

  let variantCount = 0;

  for (const doc of catalog.documents) {
    const absPath = path.join(root, doc.relPath);
    const spans = findEntitySpansInDocument(doc.relPath, absPath, doc.content);
    const parentSpans = spans.filter((item) => !item.isChild);
    const childrenByParent = new Map<string, SectionSpan[]>();
    for (const childSpan of spans) {
      if (!childSpan.isChild || !childSpan.parentId) continue;
      const list = childrenByParent.get(childSpan.parentId) ?? [];
      list.push(childSpan);
      childrenByParent.set(childSpan.parentId, list);
    }

    for (const parentSpan of parentSpans) {
      const cat = parentSpan.category as SettingWorkspaceCategory;
      if (!(cat in groupsMap)) continue;
      if (isTemplatePlaceholderSettingEntity({ entityId: parentSpan.entityId, name: parentSpan.name })) continue;
      const childSpans = (childrenByParent.get(parentSpan.entityId) ?? []).filter(
        (childSpan) => !isTemplatePlaceholderSettingEntity({
          entityId: childSpan.entityId,
          name: childSpan.name,
          parentId: parentSpan.entityId,
          parentName: parentSpan.name,
        }),
      );
      const variants: Step2WorkspaceVariant[] = [];

      for (const childSpan of childSpans) {
        const childKind = childSpan.category === "angle" ? "angle" : "state";
        const media = await buildMediaSummary(
          root,
          mediaKindForCategory(childKind),
          childSpan.entityId,
          childKind === "state" ? parentSpan.entityId : undefined,
          materialIndex,
          mediaReview,
        );
        const childOverview = firstMatchingFieldValue(
          childSpan.fields,
          childKind === "state" ? [...OVERVIEW_LABELS, "外观特征"] : OVERVIEW_LABELS,
        );
        const childPrompt = firstMatchingFieldValue(childSpan.fields, PROMPT_LABELS);
        variants.push({
          entityId: childSpan.entityId,
          category: childKind,
          name: childSpan.name,
          parentId: parentSpan.entityId,
          parentName: parentSpan.name,
          relPath: childSpan.relPath,
          startLine: childSpan.sectionStartIdx + 1,
          endLine: childSpan.sectionEndIdx,
          fileSha256: childSpan.fileSha256,
          sectionSha256: childSpan.sectionSha256,
          fields: childSpan.fields,
          overview: childOverview,
          basePrompt: childPrompt,
          media,
          linkedShots: collectLinkedShotsForEntity(snapshot, childSpan.entityId, childSpan.name, childKind, "", summaryTextsByShotId),
        });
        variantCount += 1;
      }

      const mainField = parentSpan.fields.find((item) => item.label === "主角色")?.value.trim();
      const needsImageField = parentSpan.fields.find((item) => item.label === "需要场景图")?.value.trim();
      const isMain = cat === "character" ? mainField !== "否" : undefined;
      const needsImage = cat === "scene" ? needsImageField !== "否" : undefined;
      const explicitRef =
        cat === "character"
          ? parentSpan.fields.find((item) => item.label === "三视图引用")?.value.trim()
          : cat === "scene"
            ? parentSpan.fields.find((item) => item.label === "场景图引用")?.value.trim()
            : "";
      const referenceToken =
        explicitRef && explicitRef.startsWith("@")
          ? explicitRef
          : cat === "character" && isMain
            ? `@${parentSpan.name}三视图`
            : cat === "scene" && needsImage
              ? `@${parentSpan.name}场景图`
              : "";

      const media = await buildMediaSummary(
        root,
        mediaKindForCategory(cat),
        parentSpan.entityId,
        undefined,
        materialIndex,
        mediaReview,
      );

      groupsMap[cat].push({
        entityId: parentSpan.entityId,
        category: cat,
        name: parentSpan.name,
        relPath: parentSpan.relPath,
        startLine: parentSpan.sectionStartIdx + 1,
        endLine: parentSpan.sectionEndIdx,
        fileSha256: parentSpan.fileSha256,
        sectionSha256: parentSpan.sectionSha256,
        fields: parentSpan.fields,
        overview: firstMatchingFieldValue(parentSpan.fields, OVERVIEW_LABELS),
        basePrompt: firstMatchingFieldValue(parentSpan.fields, PROMPT_LABELS),
        referenceToken,
        ...(isMain !== undefined ? { isMain } : {}),
        ...(needsImage !== undefined ? { needsImage } : {}),
        media,
        variants,
        linkedShots: collectLinkedShotsForEntity(snapshot, parentSpan.entityId, parentSpan.name, cat, referenceToken, summaryTextsByShotId),
      });
    }
  }

  const orderedCategories: readonly SettingWorkspaceCategory[] = ["character", "scene", "prop", "style"];
  const groups = orderedCategories.map((category) => ({
    category,
    label: SETTING_FILE_BY_CATEGORY[category].label,
    relPath: SETTING_FILE_BY_CATEGORY[category].dirRelPath,
    entities: groupsMap[category],
  }));

  const entityCount = groups.reduce((sum, group) => sum + group.entities.length, 0);

  return {
    projectRoot: root,
    overviewRelPath: SETTING_OVERVIEW_REL_PATH,
    groups,
    documents: catalog.documents,
    entityCount,
    variantCount,
    warnings,
  };
}

export async function createStep2SettingEntity(
  projectRoot: string,
  input: SettingEntityCreateInput,
): Promise<{
  entityId: string;
  category: SettingWorkspaceCategory;
  name: string;
  relPath: string;
  sha256: string;
  snapshotRelPath: string;
  summaryWarnings?: string[];
}> {
  const root = await realpath(projectRoot);
  const validName = validateSettingEntityName(input.name);
  const entityDirRel = settingEntityDirRel(input.category, validName);
  const entityFileRel = settingEntityFileRel(input.category, validName);

  return withProjectWriteLock(root, async () => {
    const entityDirAbs = path.join(root, entityDirRel);
    const absPath = path.join(root, entityFileRel);
    let contentBefore: string | null = null;
    let fileExistedBefore = false;
    let dirExistedBefore = false;
    try {
      await lstat(entityDirAbs);
      dirExistedBefore = true;
    } catch (error: unknown) {
      if ((error as { code?: string }).code !== "ENOENT") {
        throw error;
      }
    }
    try {
      await lstat(absPath);
      fileExistedBefore = true;
      contentBefore = await readFile(absPath, "utf8");
    } catch (error: unknown) {
      if (!fileExistedBefore && (error as { code?: string }).code === "ENOENT") {
        fileExistedBefore = false;
      } else {
        throw error;
      }
    }
    let created: Awaited<ReturnType<typeof createStep2SettingEntryUnlocked>>;
    let finalSha256: string;
    let verified = false;
    try {
      created = await createStep2SettingEntryUnlocked(root, {
        category: input.category,
        name: validName,
        overview: input.overview,
        basePrompt: input.basePrompt,
        skipCascade: true,
        skipAssemble: true,
      });

      finalSha256 = created.sha256;
      if (
        (input.category === "character" && input.isMain === false)
        || (input.category === "scene" && input.needsImage === false)
      ) {
        const updatedContent = await readFile(absPath, "utf8");
        const spans = findEntitySpansInDocument(created.relPath, absPath, updatedContent);
        const targetSpan = spans.find((item) => item.entityId === created.entity.entityId);
        if (targetSpan) {
          const nextSectionLines = applyStructuredFieldUpdates(targetSpan, {
            isMain: input.category === "character" ? input.isMain : undefined,
            needsImage: input.category === "scene" ? input.needsImage : undefined,
          });
          const spliced = replaceSectionLines(targetSpan.lines, targetSpan.sectionStartIdx, targetSpan.sectionEndIdx, nextSectionLines, targetSpan.eol);
          await atomicWriteFile(absPath, spliced, { allowedRoot: root });
          finalSha256 = sha256Of(spliced);
        }
      }

      const docsAfter = await resolveSettingDirectoryDocs(root);
      verifyAllSettingDocsOrThrow(docsAfter, created.relPath);
      verified = true;
    } catch (error) {
      if (!verified) {
        if (!fileExistedBefore) {
          await unlink(absPath).catch(() => undefined);
          if (!dirExistedBefore) {
            await rmdir(entityDirAbs).catch(() => undefined);
          }
        } else if (contentBefore !== null) {
          await atomicWriteFile(absPath, contentBefore, { allowedRoot: root }).catch(() => undefined);
        }
        await refreshSummariesAndSyncBaseline(root, [entityFileRel]).catch((rbErr: unknown) => {
          console.warn(`[setting-entities-service] rollback refresh failed for ${root}: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`);
        });
      }
      throw error;
    }
    const summaryWarnings = await refreshSummariesAndSyncBaseline(root, [created.relPath]);

    const snapshotRelPath = await writeSettingsSnapshotUnlocked({
      projectRoot: root,
      operation: "create",
      entityId: created.entity.entityId,
      relPath: created.relPath,
      existedBefore: fileExistedBefore,
      contentBefore,
    });

    const impactedShots = await findShotsReferencingEntity(root, [created.entity.entityId], created.entity.name);
    if (impactedShots.length > 0) {
      await applyCascadeImpactUnlocked(root, {
        changeKind: "setting-entity",
        targetShotIds: impactedShots,
        scope: "all",
        reason: `第 2 步新增设定「${created.entity.name}」已被引用`,
      });
    }

    return {
      entityId: created.entity.entityId,
      category: input.category,
      name: created.entity.name,
      relPath: created.relPath,
      sha256: finalSha256,
      snapshotRelPath,
      ...(summaryWarnings.length > 0 ? { summaryWarnings } : {}),
    };
  });
}

function applyStructuredFieldUpdates(
  span: SectionSpan,
  updates: {
    name?: string;
    fields?: Array<{ label: string; value: string }>;
    overview?: string;
    basePrompt?: string;
    isMain?: boolean;
    needsImage?: boolean;
  },
): string[] {
  const effectiveName = updates.name !== undefined ? validateSettingEntityName(updates.name) : span.name;
  const sectionLines = span.lines.slice(span.sectionStartIdx, span.sectionEndIdx);
  if (sectionLines.length === 0) {
    throw new SettingEntityError("setting-write-failed", "设定段落内容为空，无法写回。", 500);
  }

  // 1. 首行标题
  if (span.isChild) {
    const prefix = span.category === "angle" ? "角度" : "状态";
    const headingMatch = sectionLines[0]!.match(/^(\s*#{2,3})\s+/u);
    const hashes = headingMatch ? headingMatch[1]!.trim() : "###";
    sectionLines[0] = `${hashes} ${prefix}：${effectiveName}`;
  } else {
    const isSingle = SINGLE_ENTITY_PATH_PATTERN.test(span.relPath.replace(/\\/gu, "/"));
    const hashes = isSingle || /^\s*#\s+/u.test(sectionLines[0]!) ? "#" : "##";
    sectionLines[0] = `${hashes} ${effectiveName}`;
  }

  // 2. 合并有序字段改动（保留 ID 与既有非冲突字段）
  const existingDiskLabels = new Set(span.fields.map((field) => field.label));
  const orderedLabels: string[] = [];
  const nextValueByLabel = new Map<string, string>();
  const setUpdate = (rawLabel: string, rawValue: string) => {
    const label = cleanFieldLabel(rawLabel, existingDiskLabels);
    if (label === "ID") return;
    const value = cleanSingleLineValue(rawValue);
    if (!orderedLabels.includes(label)) orderedLabels.push(label);
    nextValueByLabel.set(label, value);
  };

  const explicitFieldLabels = new Set<string>();
  if (updates.fields) {
    for (const field of updates.fields) {
      const cleanLabel = cleanFieldLabel(field.label, existingDiskLabels);
      explicitFieldLabels.add(cleanLabel);
      setUpdate(cleanLabel, field.value);
    }
  }
  if (updates.overview !== undefined) {
    const ovLabel = canonicalOverviewLabel(span.category, span.fields, updates.fields);
    const diskOv = span.fields.find((f) => f.label === ovLabel)?.value.trim() ?? "";
    const explicitChanged = explicitFieldLabels.has(ovLabel) && nextValueByLabel.get(ovLabel) !== diskOv;
    if (!explicitChanged || cleanSingleLineValue(updates.overview) !== diskOv) {
      setUpdate(ovLabel, updates.overview);
    }
  }
  if (updates.basePrompt !== undefined) {
    const promptLabel = canonicalPromptLabel(span.category, span.fields, updates.fields);
    const diskPrompt = span.fields.find((f) => f.label === promptLabel)?.value.trim() ?? "";
    const explicitChanged = explicitFieldLabels.has(promptLabel) && nextValueByLabel.get(promptLabel) !== diskPrompt;
    // 若调用方通过 fields 修改了提示词字段且同时带了未同步的旧 basePrompt，不得覆盖已改字段。
    if (!explicitChanged || cleanSingleLineValue(updates.basePrompt) !== diskPrompt) {
      setUpdate(promptLabel, updates.basePrompt);
    }
  }

  if (!span.isChild && span.category === "character") {
    const existingMain = span.fields.find((item) => item.label === "主角色")?.value.trim() !== "否";
    const effectiveMain =
      updates.isMain !== undefined
        ? updates.isMain
        : (nextValueByLabel.get("主角色") ?? span.fields.find((item) => item.label === "主角色")?.value.trim()) !== "否";
    const isMainChanged =
      (updates.isMain !== undefined && updates.isMain !== existingMain)
      || (explicitFieldLabels.has("主角色") && effectiveMain !== existingMain);
    const hasExistingRef = span.fields.some((item) => item.label === "三视图引用" && item.value.trim().length > 0);
    const hasExplicitRef = explicitFieldLabels.has("三视图引用");
    if (updates.isMain !== undefined) {
      setUpdate("主角色", effectiveMain ? "是" : "否");
    }
    if (!hasExplicitRef) {
      if (effectiveMain) {
        if (isMainChanged || !hasExistingRef) {
          setUpdate("三视图引用", `@${effectiveName}三视图`);
        } else if (
          updates.name !== undefined
          && effectiveName !== span.name
          && span.fields.some((item) => item.label === "三视图引用" && item.value.trim().startsWith("@"))
        ) {
          setUpdate("三视图引用", `@${effectiveName}三视图`);
        }
      } else if (isMainChanged) {
        setUpdate("三视图引用", "无（配角不声明三视图）");
      }
    }
  }

  if (!span.isChild && span.category === "scene") {
    const existingNeeds = span.fields.find((item) => item.label === "需要场景图")?.value.trim() !== "否";
    const effectiveNeeds =
      updates.needsImage !== undefined
        ? updates.needsImage
        : (nextValueByLabel.get("需要场景图") ?? span.fields.find((item) => item.label === "需要场景图")?.value.trim()) !== "否";
    const isNeedsChanged =
      (updates.needsImage !== undefined && updates.needsImage !== existingNeeds)
      || (explicitFieldLabels.has("需要场景图") && effectiveNeeds !== existingNeeds);
    const hasExistingRef = span.fields.some((item) => item.label === "场景图引用" && item.value.trim().length > 0);
    const hasExplicitRef = explicitFieldLabels.has("场景图引用");
    if (updates.needsImage !== undefined) {
      setUpdate("需要场景图", effectiveNeeds ? "是" : "否");
    }
    if (!hasExplicitRef) {
      if (effectiveNeeds) {
        if (isNeedsChanged || !hasExistingRef) {
          setUpdate("场景图引用", `@${effectiveName}场景图`);
        } else if (
          updates.name !== undefined
          && effectiveName !== span.name
          && span.fields.some((item) => item.label === "场景图引用" && item.value.trim().startsWith("@"))
        ) {
          setUpdate("场景图引用", `@${effectiveName}场景图`);
        }
      } else if (isNeedsChanged) {
        setUpdate("场景图引用", "无（通用空间无需独立场景图）");
      }
    }
  }

  const consumedLabels = new Set<string>();
  let lastFieldIndex = 0;
  const outLines = sectionLines.map((line, index) => {
    if (index === 0) return line;
    const idMatch = line.match(/^\s*[-*]\s*ID\s*[：:]\s*(\S+)\s*$/u);
    if (idMatch) {
      lastFieldIndex = index;
      return `- ID：${span.entityId}`;
    }
    const parsedField = parseSettingFieldLine(line);
    if (parsedField !== null) {
      lastFieldIndex = index;
      const existingLabel = parsedField.label;
      if (nextValueByLabel.has(existingLabel)) {
        consumedLabels.add(existingLabel);
        return `- ${existingLabel}：${nextValueByLabel.get(existingLabel)!}`;
      }
      return line;
    }
    if (/^\s+[-*]\s+/u.test(line) && lastFieldIndex === index - 1) {
      lastFieldIndex = index;
    }
    return line;
  });

  const extraLines: string[] = [];
  for (const label of orderedLabels) {
    if (!consumedLabels.has(label) && nextValueByLabel.has(label)) {
      extraLines.push(`- ${label}：${nextValueByLabel.get(label)!}`);
    }
  }
  if (extraLines.length > 0) {
    outLines.splice(lastFieldIndex + 1, 0, ...extraLines);
  }
  return outLines;
}

function replaceSectionLines(
  lines: readonly string[],
  startIdx: number,
  endIdx: number,
  replacementLines: readonly string[],
  eol: "\r\n" | "\n",
): string {
  const next = [...lines.slice(0, startIdx), ...replacementLines, ...lines.slice(endIdx)];
  const joined = next.join(eol);
  return joined.endsWith(eol) ? joined : `${joined}${eol}`;
}

export async function saveStep2SettingEntity(
  projectRoot: string,
  input: SettingEntitySaveInput,
): Promise<{
  entityId: string;
  relPath: string;
  fileSha256: string;
  sectionSha256: string;
  snapshotRelPath: string;
  sectionText: string;
  summaryWarnings?: string[];
}> {
  const root = await realpath(projectRoot);
  if (input.name !== undefined) {
    validateSettingEntityName(input.name);
  }

  return withProjectWriteLock(root, async () => {
    const { span, allDocs } = await findSpanByEntityId(root, input.entityId);
    if (!span.isChild && input.name !== undefined) {
      const requestedName = validateSettingEntityName(input.name);
      if (requestedName !== span.name) {
        throw new SettingEntityError(
          "invalid-input",
          "请使用“改名”功能修改名称，以确保文件夹、参考图与引用同步更新。",
          400,
        );
      }
    }
    if (span.isChild && input.name !== undefined) {
      const requestedName = validateSettingEntityName(input.name);
      const siblingSpans = findEntitySpansInDocument(span.relPath, span.absPath, span.fileContent);
      const dupSibling = siblingSpans.find(
        (item) =>
          item.isChild
          && item.parentId === span.parentId
          && item.entityId !== span.entityId
          && item.name.toLowerCase() === requestedName.toLowerCase(),
      );
      if (dupSibling !== undefined) {
        throw new SettingEntityError(
          "setting-conflict",
          `「${span.parentName ?? "主设定"}」下已存在同名子项「${dupSibling.name}」（不区分大小写），请换一个名称。`,
          409,
        );
      }
    }
    const nextSectionLines = applyStructuredFieldUpdates(span, input);
    const proposedSectionText = nextSectionLines.join("\n");

    const sectionMismatch = input.baseSectionSha256 !== undefined && input.baseSectionSha256 !== span.sectionSha256;
    const fileMismatch =
      input.baseSectionSha256 === undefined
      && input.baseFileSha256 !== undefined
      && input.baseFileSha256 !== span.fileSha256;

    if ((sectionMismatch || fileMismatch) && input.resolution !== "overwrite") {
      throw new SettingEntityError(
        "setting-conflict",
        "磁盘上的该设定条目已被外部改动，当前草稿与磁盘最新内容存在冲突。",
        409,
        {
          entityId: span.entityId,
          relPath: span.relPath,
          expectedSectionSha256: input.baseSectionSha256 ?? null,
          currentSectionSha256: span.sectionSha256,
          expectedFileSha256: input.baseFileSha256 ?? null,
          currentFileSha256: span.fileSha256,
          diskSectionText: span.sectionText,
          diskFields: span.fields,
          proposedSectionText,
        },
      );
    }

    const nextContent = replaceSectionLines(span.lines, span.sectionStartIdx, span.sectionEndIdx, nextSectionLines, span.eol);
    const nextDocs = allDocs.map((doc) => (doc.relPath === span.relPath ? { relPath: doc.relPath, content: nextContent } : { relPath: doc.relPath, content: doc.content }));
    verifyAllSettingDocsOrThrow(nextDocs, span.relPath);

    const snapshotRelPath = await writeSettingsSnapshotUnlocked({
      projectRoot: root,
      operation: "save",
      entityId: span.entityId,
      relPath: span.relPath,
      existedBefore: true,
      contentBefore: span.fileContent,
    });

    await atomicWriteFile(span.absPath, nextContent, { allowedRoot: root });
    const summaryWarnings = await refreshSummariesAndSyncBaseline(root, [span.relPath]);
    const updatedSpans = findEntitySpansInDocument(span.relPath, span.absPath, nextContent);
    const refreshed = updatedSpans.find((item) => item.entityId === span.entityId);

    const impactedShots = await findShotsReferencingEntity(
      root,
      [span.entityId, ...(span.parentId ? [span.parentId] : [])],
      input.name ?? span.name,
    );
    if (impactedShots.length > 0) {
      await applyCascadeImpactUnlocked(root, {
        changeKind: "setting-entity",
        targetShotIds: impactedShots,
        scope: "all",
        reason: `第 2 步设定「${input.name ?? span.name}」字段已修改`,
      });
    }

    return {
      entityId: span.entityId,
      relPath: span.relPath,
      fileSha256: sha256Of(nextContent),
      sectionSha256: refreshed?.sectionSha256 ?? sha256Of(proposedSectionText),
      snapshotRelPath,
      sectionText: refreshed?.sectionText ?? proposedSectionText,
      ...(summaryWarnings.length > 0 ? { summaryWarnings } : {}),
    };
  });
}

export async function addStep2SettingVariant(
  projectRoot: string,
  input: SettingVariantAddInput,
): Promise<{
  entityId: string;
  parentId: string;
  category: "state" | "angle";
  name: string;
  relPath: string;
  fileSha256: string;
  sectionSha256: string;
  snapshotRelPath: string;
  summaryWarnings?: string[];
}> {
  const root = await realpath(projectRoot);
  const validName = validateSettingEntityName(input.name);

  return withProjectWriteLock(root, async () => {
    const { span: parentSpan, allDocs } = await findSpanByEntityId(root, input.parentId);
    if (parentSpan.isChild || parentSpan.parentId !== null) {
      throw new SettingEntityError("invalid-input", "只能为主角色或主场景添加状态或角度子项。", 400);
    }
    if (input.kind === "state" && parentSpan.category !== "character") {
      throw new SettingEntityError("invalid-input", "只有角色设定才能添加状态子项。", 400);
    }
    if (input.kind === "angle" && parentSpan.category !== "scene") {
      throw new SettingEntityError("invalid-input", "只有场景设定才能添加角度子项。", 400);
    }

    const docSpans = findEntitySpansInDocument(parentSpan.relPath, parentSpan.absPath, parentSpan.fileContent);
    const duplicate = docSpans.find(
      (item) => item.isChild && item.parentId === parentSpan.entityId && item.name.toLowerCase() === validName.toLowerCase(),
    );
    if (duplicate) {
      throw new SettingEntityError("invalid-input", `「${parentSpan.name}」下已存在同名子项「${validName}」。`, 400);
    }

    const prefix = input.kind === "state" ? "sta" : "ang";
    const variantId = generateSettingId(prefix);
    const headingPrefix = input.kind === "state" ? "状态" : "角度";
    const safeOverview = cleanSingleLineValue(input.overview ?? "") || (input.kind === "state" ? "（补充该状态下的外观差异与重点细节。）" : "（补充该机位的景别、视角与空间特征。）");
    const safePrompt = cleanSingleLineValue(input.basePrompt ?? "") || `${parentSpan.name}（${validName}），保持主体一致性。`;

    const linesToInsert: string[] = [`### ${headingPrefix}：${validName}`, `- ID：${variantId}`];
    if (input.fields && input.fields.length > 0) {
      const seen = new Set<string>(["ID"]);
      for (const field of input.fields) {
        const label = cleanFieldLabel(field.label);
        if (seen.has(label)) continue;
        seen.add(label);
        linesToInsert.push(`- ${label}：${cleanSingleLineValue(field.value)}`);
      }
      if (!seen.has(input.kind === "state" ? "生图提示词" : "空间提示词") && input.basePrompt !== undefined) {
        linesToInsert.push(`- ${input.kind === "state" ? "生图提示词" : "空间提示词"}：${safePrompt}`);
      }
    } else if (input.kind === "state") {
      linesToInsert.push(`- 外观特征：${safeOverview}`);
      linesToInsert.push("- 常见服装：同主角色基础设定（如有变化请补充）");
      linesToInsert.push("- 关键道具：无补充");
      linesToInsert.push(`- 生图提示词：${safePrompt}`);
    } else {
      linesToInsert.push(`- 景别与视角：${safeOverview}`);
      linesToInsert.push("- 前景元素：无补充");
      linesToInsert.push("- 中景元素：同主场景主体");
      linesToInsert.push(`- 空间提示词：${safePrompt}`);
    }

    const insertPos = trimTrailingBlankIndices(parentSpan.lines, parentSpan.sectionStartIdx, parentSpan.parentEndIdx);
    const beforeSlice = parentSpan.lines.slice(0, insertPos);
    const afterSlice = parentSpan.lines.slice(insertPos);
    const needLeadingBlank = beforeSlice.length > 0 && beforeSlice[beforeSlice.length - 1]!.trim() !== "";
    const needTrailingBlank = afterSlice.length > 0 && afterSlice[0]!.trim() !== "";
    const nextLines = [
      ...beforeSlice,
      ...(needLeadingBlank ? [""] : []),
      ...linesToInsert,
      ...(needTrailingBlank ? [""] : []),
      ...afterSlice,
    ];
    let nextContent = nextLines.join(parentSpan.eol);
    if (!nextContent.endsWith(parentSpan.eol)) nextContent += parentSpan.eol;

    const nextDocs = allDocs.map((doc) => (doc.relPath === parentSpan.relPath ? { relPath: doc.relPath, content: nextContent } : { relPath: doc.relPath, content: doc.content }));
    verifyAllSettingDocsOrThrow(nextDocs, parentSpan.relPath);

    const snapshotRelPath = await writeSettingsSnapshotUnlocked({
      projectRoot: root,
      operation: "variant-add",
      entityId: variantId,
      relPath: parentSpan.relPath,
      existedBefore: true,
      contentBefore: parentSpan.fileContent,
    });

    await atomicWriteFile(parentSpan.absPath, nextContent, { allowedRoot: root });
    const summaryWarnings = await refreshSummariesAndSyncBaseline(root, [parentSpan.relPath]);
    const refreshed = findEntitySpansInDocument(parentSpan.relPath, parentSpan.absPath, nextContent).find(
      (item) => item.entityId === variantId,
    );

    const impactedShots = await findShotsReferencingEntity(root, [parentSpan.entityId], parentSpan.name);
    if (impactedShots.length > 0) {
      await applyCascadeImpactUnlocked(root, {
        changeKind: "setting-entity",
        targetShotIds: impactedShots,
        scope: "all",
        reason: `第 2 步设定「${parentSpan.name}」新增${input.kind === "state" ? "状态" : "角度"}「${validName}」`,
      });
    }

    return {
      entityId: variantId,
      parentId: parentSpan.entityId,
      category: input.kind,
      name: validName,
      relPath: parentSpan.relPath,
      fileSha256: sha256Of(nextContent),
      sectionSha256: refreshed?.sectionSha256 ?? sha256Of(linesToInsert.join("\n")),
      snapshotRelPath,
      ...(summaryWarnings.length > 0 ? { summaryWarnings } : {}),
    };
  });
}

export async function deleteStep2SettingVariant(
  projectRoot: string,
  input: SettingVariantDeleteInput,
): Promise<{
  deletedEntityId: string;
  parentId: string;
  relPath: string;
  fileSha256: string;
  snapshotRelPath: string;
  summaryWarnings?: string[];
}> {
  const root = await realpath(projectRoot);
  return withProjectWriteLock(root, async () => {
    const { span, allDocs } = await findSpanByEntityId(root, input.entityId);
    const isVariant =
      span.isChild
      && span.parentId !== null
      && (span.category === "state" || span.category === "angle")
      && (span.entityId.startsWith("sta-") || span.entityId.startsWith("ang-"));

    if (!isVariant) {
      throw new SettingEntityError(
        "setting-delete-forbidden",
        "主设定实体受保护，当前仅允许删除角色状态或场景角度子项。",
        403,
        { entityId: span.entityId, category: span.category },
      );
    }

    const beforeSlice = span.lines.slice(0, span.sectionStartIdx);
    const afterSlice = span.lines.slice(span.removeEndIdx);
    // 消除删除交界处可能多出的连续空行，但不改写相邻区块本身内容
    while (
      beforeSlice.length > 0
      && afterSlice.length > 0
      && beforeSlice[beforeSlice.length - 1]!.trim() === ""
      && afterSlice[0]!.trim() === ""
    ) {
      afterSlice.shift();
    }
    if (afterSlice.length === 0) {
      while (beforeSlice.length > 1 && beforeSlice[beforeSlice.length - 1]!.trim() === "") {
        beforeSlice.pop();
      }
    }

    const nextLines = [...beforeSlice, ...afterSlice];
    let nextContent = nextLines.join(span.eol);
    if (!nextContent.endsWith(span.eol)) nextContent += span.eol;

    const nextDocs = allDocs.map((doc) => (doc.relPath === span.relPath ? { relPath: doc.relPath, content: nextContent } : { relPath: doc.relPath, content: doc.content }));
    verifyAllSettingDocsOrThrow(nextDocs, span.relPath);

    const snapshotRelPath = await writeSettingsSnapshotUnlocked({
      projectRoot: root,
      operation: "variant-delete",
      entityId: span.entityId,
      relPath: span.relPath,
      existedBefore: true,
      contentBefore: span.fileContent,
    });

    await atomicWriteFile(span.absPath, nextContent, { allowedRoot: root });
    const summaryWarnings = await refreshSummariesAndSyncBaseline(root, [span.relPath]);

    const impactedShots = await findShotsReferencingEntity(
      root,
      [span.entityId, span.parentId!],
      span.name,
    );
    if (impactedShots.length > 0) {
      await applyCascadeImpactUnlocked(root, {
        changeKind: "setting-entity",
        targetShotIds: impactedShots,
        scope: "all",
        reason: `第 2 步设定子项「${span.name}」已删除`,
      });
    }

    return {
      deletedEntityId: span.entityId,
      parentId: span.parentId!,
      relPath: span.relPath,
      fileSha256: sha256Of(nextContent),
      snapshotRelPath,
      ...(summaryWarnings.length > 0 ? { summaryWarnings } : {}),
    };
  });
}
