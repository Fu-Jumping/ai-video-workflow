import path from "node:path";
import { readFile, realpath } from "node:fs/promises";

import { effectiveKeyframeMode, effectiveMaxShotSeconds, effectiveWorkflowProfile } from "cranefilm/lib/constants";
import { readProjectConfig } from "cranefilm/lib/project-config";
import { findModelByKey, resolveLegacyVideoModelKey } from "cranefilm/lib/libtv/model-catalog";
import {
  buildContentTree,
  parseStoryboardDocument,
  shotCreativeDuration,
  shotSortKey,
  type ContentTree,
  type ContentTreeShot,
  type ContentTreeScene,
  type StoryboardDocument,
} from "cranefilm/lib/content-tree";
import type { KeyframeMode, ProjectConfig, WorkflowProfile } from "cranefilm/lib/types";
import { loadMaterialIndex, type MaterialIndex } from "cranefilm/lib/content-assemble";
import { extractEntityRefs, extractReferenceAssets, type EntityRefToken, type ReferenceAssetToken } from "cranefilm/lib/reference-assets";
import {
  canonicalMediaObjectId,
  mediaIdentityCanonicalKey,
  mediaPurposeDisplayName,
  videoPurpose,
  type MediaCategory,
  type MediaRecord,
} from "cranefilm/lib/media-records";
import { primaryMediaCandidate } from "cranefilm/lib/media-human-state";
import type { SettingKind } from "cranefilm/lib/setting-models";
import type { ProjectSnapshot } from "./read-model.js";
import { candidateFileInfo, mediaAssetViewOf, type MediaAssetView } from "./read-model.js";
import { readMediaReviewStore } from "../persist/media-review-store.js";
import { readShotOverrides, type ShotOverridesStore } from "./cascade-engine.js";
import { DEFAULT_VIDEO_MODEL, videoDurationCapability, type VideoDurationCapability } from "./model-duration.js";
import { readSettingMediaChain, type SettingMediaKind } from "./setting-media.js";
import { scanStep2SettingsCatalog, type Step2CatalogDocument, type Step2CatalogEntity, type Step2SettingsCatalog } from "./setting-rename.js";
import { structureHash } from "./structure-model.js";

export const STORYBOARD_DURATION_LIMIT = 30;
export const STORYBOARD_SEGMENT_LIMIT = 6;
export const SCENE_GROUP_NAME_LIMIT = 12;

export interface StoryboardFieldView {
  shotSize: string;
  camera: string;
  action: string;
  movementType: string;
  movement: string;
  sound: string;
  durationSeconds: number | null;
}

export interface StoryboardKeyframeView {
  id: string;
  number: number;
  moment: string | null;
  mappedSegment: number | null;
  prompt: string | null;
  copyablePrompt: string | null;
}

export interface StoryboardCandidateView extends MediaAssetView {
  absolutePath?: string;
  matchedKeyframe?: string;
}

export interface StoryboardSegmentView {
  number: number;
  relPath: string;
  sha256: string;
  title: string;
  name: string | null;
  fields: StoryboardFieldView;
  durationSeconds: number | null;
  videoPrompt: string | null;
  keyframes: StoryboardKeyframeView[];
  candidateKeyframe: string | null;
  candidates: StoryboardCandidateView[];
  notes: string[];
}

export interface StoryboardDurationView {
  seconds: number | null;
  total?: number | null;
  complete: boolean;
  missingCount: number;
  limit: number;
  overBy: number;
  targetSeconds: number | null;
  source: "segments" | "target" | "none";
}

export interface StoryboardScriptReference {
  relPath: string;
  range: string | null;
  raw: string;
}

export interface StoryboardReferenceItem {
  identityKey: string;
  category: "character" | "scene" | "prop" | "style";
  categoryLabel: string;
  displayName: string;
  objectId: string;
  version: number;
  candidate: number;
  fileName: string;
  selected: boolean;
  fileFound: boolean;
  humanState: string;
  stateLabel: string;
  absolutePath?: string;
  matched: boolean;
  /** 命中的正式引用 token（`@名三视图` / `@名场景图`），不再是正文子串猜测。 */
  referenceToken?: string;
}

export type SettingReferenceStatusKind = "ready" | "missing-image" | "dangling-ref" | "ambiguous";

/** 「本镜设定」只读投影：正式引用或素材身份绑定 + 可读图片状态。 */
export interface StoryboardSettingReference {
  identityKey: string;
  category: StoryboardReferenceItem["category"];
  categoryLabel: string;
  name: string;
  token: string | null;
  objectId: string | null;
  version: number | null;
  candidate: number | null;
  fileName: string | null;
  stateLabel: string;
  missingImage: boolean;
  /** 区分：已定妆可用 / 设定存在待生图 / 悬空引用（设定库无此项）/ 歧义。 */
  statusKind?: SettingReferenceStatusKind;
  dangling?: boolean;
  entityId?: string | null;
  refSyntax?: string | null;
  /** 同名同用途记录多于一条：不猜缩略图，提示用户到素材里查阅。 */
  ambiguous?: boolean;
  absolutePath?: string;
}

export interface StoryboardDeclaredSettingSummary {
  entityId: string;
  category: SettingKind;
  categoryLabel: string;
  name: string;
  parentId: string | null;
  parentName: string | null;
  relPath: string;
  hasImage: boolean;
}

export interface StoryboardVideoModelLimit {
  model: string;
  resolvedModel: string;
  modelName?: string;
  displayName?: string;
  platformModel?: string;
  maxShotSeconds?: number;
  capability: VideoDurationCapability;
  maxSeconds: number | null;
}

export interface StoryboardReferenceCategory {
  category: "character" | "scene" | "prop" | "style";
  label: string;
  items: StoryboardReferenceItem[];
  matchedCount: number;
}

export interface StoryboardBoundSettingPreview {
  id: string;
  title: string;
  category: string;
  relativePath: string;
  fileFound: boolean;
}

export interface StoryboardVideoStatusView {
  label: string;
  tone: "ok" | "warn" | "muted";
}

export interface StoryboardShotView {
  shotId: string;
  shotNumberLabel?: string;
  sceneId: string;
  groupId: string;
  name: string;
  title: string | null;
  summaryRelPath: string;
  summarySha256: string;
  sceneOverviewRelPath: string;
  sceneOverviewSha256: string;
  groupOverviewRelPath: string;
  groupOverviewSha256: string;
  status: "complete" | "pending";
  introduction: string | null;
  introductionSource: "block" | null;
  targetDuration: string | null;
  duration: StoryboardDurationView;
  segments: StoryboardSegmentView[];
  script: StoryboardScriptReference | null;
  referenceTokens: string[];
  referenceCategories: StoryboardReferenceCategory[];
  settingReferences: StoryboardSettingReference[];
  keyframeSkipped: boolean;
  boundSettingPreviews: StoryboardBoundSettingPreview[];
  imagePromptFiles: string[];
  videoStatus?: StoryboardVideoStatusView;
  videoPromptPreview?: string;
  notes: string[];
}

export interface StoryboardGroupView {
  groupId: string;
  sceneId: string;
  name: string;
  overviewRelPath: string;
  shotCount: number;
  pendingCount: number;
  shots: StoryboardShotView[];
}

export interface StoryboardSceneView {
  sceneId: string;
  name: string;
  overviewRelPath: string;
  groupCount: number;
  pendingCount: number;
  groups: StoryboardGroupView[];
}

export interface StoryboardReviewView {
  projectRoot: string;
  projectName: string;
  mode: ProjectSnapshot["mode"];
  scenes: StoryboardSceneView[];
  shotCount: number;
  segmentCount: number;
  overallPending: number;
  warnings: string[];
  generatedAt: string;
  workflowProfile?: WorkflowProfile;
  keyframeMode?: KeyframeMode;
  maxShotSeconds?: number;
  videoModelLimit?: StoryboardVideoModelLimit;
  declaredSettings?: StoryboardDeclaredSettingSummary[];
  step2Documents?: Step2CatalogDocument[];
}

/** 保存基线：镜头汇总 + 各分镜的当前文件指纹。 */
export interface StoryboardBaseline {
  summarySha256: string;
  segments: Array<{ relPath: string; sha256: string }>;
}

const CATEGORY_MAP: Record<MediaCategory, StoryboardReferenceItem["category"] | null> = {
  character: "character",
  scene: "scene",
  prop: "prop",
  style: "style",
  transition: null,
  keyframe: null,
  video: null,
};

const CATEGORY_LABELS: Record<StoryboardReferenceItem["category"], string> = {
  character: "人物",
  scene: "场景",
  prop: "道具",
  style: "风格",
};

const TOKEN_CATEGORY: Partial<Record<ReferenceAssetToken["kind"], StoryboardReferenceItem["category"]>> = {
  "character-triview": "character",
  "scene-image": "scene",
};

function normalizeReferenceName(value: string): string {
  return value
    .trim()
    .replace(/(?:\s*[·•\-—]\s*)?(?:三视图|场景图|道具图|风格图)$/u, "")
    .trim();
}

/**
 * 正式引用与素材记录的关联判定：token 的类别和规范化名称都要精确相等。
 * 不用正文子串判断——正文里随口提到的名字不构成引用依据。
 */
export function referenceIdentityMatches(
  token: Pick<ReferenceAssetToken, "name" | "kind">,
  record: { displayName: string; category: StoryboardReferenceItem["category"] },
): boolean {
  if (TOKEN_CATEGORY[token.kind] !== record.category) return false;
  const expected = normalizeReferenceName(token.name);
  return expected.length > 0 && normalizeReferenceName(record.displayName) === expected;
}

/** 引用类型对应素材用途：三视图引用认角色三视图/foundation/character-triview，场景图引用认场景图/scene-foundation/scene-image，不能靠遍历顺序挑同名的其他用途图。 */
export function referencePurposeMatches(token: Pick<ReferenceAssetToken, "kind">, purpose: string): boolean {
  const trimmed = purpose.trim();
  const lower = trimmed.toLowerCase();
  if (token.kind === "character-triview") {
    return trimmed.includes("三视图") || lower === "foundation" || lower === "character-triview";
  }
  if (token.kind === "scene-image") {
    return trimmed.includes("场景图") || lower === "scene-foundation" || lower === "scene-image";
  }
  return false;
}

export interface ReferenceMatchCandidate {
  identityKey: string;
  displayName: string;
  category: StoryboardReferenceItem["category"];
  purpose: string;
}

export interface ReferenceMatchResult {
  /** token → 唯一命中的身份；找不到或有多条都记 null，歧义另看 ambiguousTokens。 */
  byToken: Map<string, string | null>;
  /** 身份 → 命中的 token，用于条目上的「本镜引用」标记。 */
  byIdentity: Map<string, string>;
  ambiguousTokens: Set<string>;
}

/** 正式引用与素材记录的只读关联；多条同名同用途记录时不猜首条，保留名称并提示查阅素材。 */
export function matchFormalReferences(tokens: ReferenceAssetToken[], candidates: ReferenceMatchCandidate[]): ReferenceMatchResult {
  const byToken = new Map<string, string | null>();
  const byIdentity = new Map<string, string>();
  const ambiguousTokens = new Set<string>();
  for (const token of tokens) {
    const matches = candidates.filter((candidate) =>
      referencePurposeMatches(token, candidate.purpose) &&
      referenceIdentityMatches(token, { displayName: candidate.displayName, category: candidate.category }));
    if (matches.length === 1) {
      byToken.set(token.token, matches[0]!.identityKey);
      byIdentity.set(matches[0]!.identityKey, token.token);
    } else {
      byToken.set(token.token, null);
      if (matches.length > 1) ambiguousTokens.add(token.token);
    }
  }
  return { byToken, byIdentity, ambiguousTokens };
}

/** 素材记录的稳定身份指向当前镜头或场时，视为显式绑定（道具/风格等无 `@` token 的类别由此进入本镜设定）。 */
function materialBoundToShot(record: { identity: { objectId: string } }, shotId: string, sceneId: string): boolean {
  const objectId = canonicalMediaObjectId(record.identity.objectId);
  return objectId === shotId || objectId === sceneId;
}

function displayNameOfHeading(heading: string | null): string | null {
  if (heading === null) return null;
  const plain = heading.replace(/^#\s+/u, "").trim();
  const colon = plain.search(/[：:]/u);
  if (colon < 0) return plain;
  const name = plain.slice(colon + 1).trim();
  return name.length > 0 ? name : plain.slice(0, colon).trim();
}

async function headingOf(projectRoot: string, relPath: string): Promise<string | null> {
  try {
    const text = await readFile(path.join(projectRoot, relPath), "utf8");
    return text.match(/^#\s+(.+?)\s*$/mu)?.[1] ?? null;
  } catch {
    return null;
  }
}

function fieldView(document: StoryboardDocument): StoryboardFieldView {
  return {
    shotSize: document.segmentFields.shotSize ?? "",
    camera: document.segmentFields.camera ?? "",
    action: document.segmentFields.action ?? "",
    movementType: document.segmentFields.movementType ?? "",
    movement: document.segmentFields.movement ?? "",
    sound: document.segmentFields.sound ?? "",
    durationSeconds: document.segmentFields.durationSeconds,
  };
}

function segmentNotes(document: StoryboardDocument): string[] {
  const notes: string[] = [];
  const fields = document.segmentFields;
  if (fields.durationSeconds === null) notes.push("这一段还没有可计算的分镜时长，整镜合计不完整。");
  if (fields.action === null) notes.push("这一段还没有「画面与动作」正文。");
  if (document.ambiguousFields.length > 0) notes.push(`字段重复，读取时按缺口处理：${document.ambiguousFields.join("、")}。保存前请先合并重复项。`);
  return notes;
}

function scriptReference(text: string): StoryboardScriptReference | null {
  const matched = text.match(/对应剧本\s*[：:]\s*(.+)$/mu);
  if (!matched) return null;
  const raw = matched[1]!.trim();
  const pathMatch = raw.match(/`([^`]+\.md)`/u);
  if (!pathMatch) return null;
  const rangeMatch = raw.match(/[（(]([^）)]*)[）)]/u);
  return { relPath: pathMatch[1]!, range: rangeMatch?.[1]?.trim() ?? null, raw };
}

const ENTITY_CATEGORY_TO_REF_CATEGORY: Record<string, StoryboardReferenceItem["category"]> = {
  character: "character",
  state: "character",
  scene: "scene",
  angle: "scene",
  prop: "prop",
  style: "style",
};

const SETTING_KIND_LABELS: Record<SettingKind, string> = {
  character: "人物",
  scene: "场景",
  state: "状态",
  angle: "角度",
  prop: "道具",
  style: "风格",
};

const SETTING_MEDIA_KIND_BY_CATEGORY: Record<SettingKind, SettingMediaKind> = {
  character: "foundation",
  state: "state",
  scene: "scene-foundation",
  angle: "angle",
  prop: "prop",
  style: "style",
};

interface ResolvedSettingMedia {
  readable: boolean;
  identityKey: string;
  absolutePath?: string;
  version?: number;
  candidate?: number;
  fileName?: string;
  stateLabel?: string;
}

async function resolveEntityMediaStatus(
  projectRoot: string,
  entity: Step2CatalogEntity,
): Promise<ResolvedSettingMedia> {
  const mediaKind = SETTING_MEDIA_KIND_BY_CATEGORY[entity.category];
  if (entity.category === "state" && !entity.parentId) {
    return { readable: false, identityKey: `character:${entity.entityId}/state` };
  }
  const chain = await readSettingMediaChain(projectRoot, {
    kind: mediaKind,
    stableId: entity.entityId,
    ...(entity.category === "state" && entity.parentId ? { baseStableId: entity.parentId } : {}),
  }).catch(() => null);
  if (chain === null || !chain.ok) {
    return { readable: false, identityKey: `${entity.category}:${entity.entityId}` };
  }
  const selected = chain.own?.selected ?? null;
  if (selected !== null && selected.readable) {
    const candidate = chain.own?.candidates.find((entry) => entry.version === selected.version && entry.candidate === selected.candidate);
    const reviewLabel = candidate?.reviewStatus === "accepted"
      ? "已定妆"
      : candidate?.reviewStatus === "rejected"
        ? "需调整"
        : "已选用";
    return {
      readable: true,
      identityKey: chain.identityKey,
      absolutePath: selected.absolutePath,
      version: selected.version,
      candidate: selected.candidate,
      fileName: selected.fileName,
      stateLabel: reviewLabel,
    };
  }
  return { readable: false, identityKey: chain.identityKey };
}

function isTokenDeclaredInStep2(token: ReferenceAssetToken, catalog: Step2SettingsCatalog): boolean {
  const targetCategory = TOKEN_CATEGORY[token.kind];
  if (!targetCategory) return false;
  const expectedName = normalizeReferenceName(token.name);
  return catalog.entities.some((entity) =>
    ENTITY_CATEGORY_TO_REF_CATEGORY[entity.category] === targetCategory &&
    (normalizeReferenceName(entity.name) === expectedName || entity.raw.includes(token.token)),
  );
}

function formatShotNumberLabel(shotId: string): string {
  const matched = shotId.match(/(\d+)([a-z])?$/iu);
  if (!matched?.[1]) return shotId;
  const num = Number.parseInt(matched[1], 10);
  const padded = String(Number.isFinite(num) ? num : matched[1]).padStart(2, "0");
  return `${padded}${(matched[2] ?? "").toLowerCase()}`;
}

function formatVideoPlatformDisplay(config: ProjectConfig | null, fallbackName: string, effectiveCap: number): {
  displayName: string;
  platformModel?: string;
} {
  const rawModel = config?.platforms?.video?.model?.trim();
  const defaultPlatform = config?.platforms?.video?.default;
  if (rawModel) {
    if (/seedance[-_\s]*2\.?5/iu.test(rawModel)) {
      return { displayName: "Seedance 2.5", platformModel: rawModel };
    }
    return { displayName: rawModel, platformModel: rawModel };
  }
  if (defaultPlatform === "seedance" && effectiveCap >= 30) {
    return { displayName: "Seedance 2.5", platformModel: "seedance-2.5" };
  }
  return { displayName: fallbackName };
}

function readVideoModelLimitFromConfig(config: ProjectConfig | null): StoryboardVideoModelLimit {
  const model = config?.libtv?.video_model ?? DEFAULT_VIDEO_MODEL;
  const resolvedModel = resolveLegacyVideoModelKey(model);
  const modelName = findModelByKey(resolvedModel)?.name ?? findModelByKey(model)?.name ?? resolvedModel;
  const capability = videoDurationCapability(model);
  const capabilityMax = capability.kind === "range"
    ? capability.max
    : capability.kind === "discrete" && capability.values.length > 0
      ? Math.max(...capability.values)
      : null;
  const explicitMax = config?.platforms?.video?.max_shot_seconds;
  const effectiveCap = capabilityMax !== null && explicitMax !== undefined
    ? Math.max(1, Math.min(capabilityMax, explicitMax))
    : explicitMax !== undefined
      ? Math.max(1, explicitMax)
      : (capabilityMax ?? effectiveMaxShotSeconds(config));
  const { displayName, platformModel } = formatVideoPlatformDisplay(config, modelName, effectiveCap);
  return {
    model,
    resolvedModel,
    modelName,
    displayName,
    ...(platformModel ? { platformModel } : {}),
    maxShotSeconds: effectiveCap,
    capability,
    maxSeconds: effectiveCap,
  };
}

export function computeCreativeDurationLimit(config: ProjectConfig | null): number {
  const videoModelLimit = readVideoModelLimitFromConfig(config);
  const maxShotSeconds = videoModelLimit.maxShotSeconds ?? effectiveMaxShotSeconds(config);
  return Math.max(STORYBOARD_DURATION_LIMIT, maxShotSeconds);
}

export async function readCreativeDurationLimit(projectRoot: string): Promise<number> {
  const configResult = await readProjectConfig(path.resolve(projectRoot)).catch(() => null);
  return computeCreativeDurationLimit(configResult?.config ?? null);
}

async function referenceCategories(
  projectRoot: string,
  index: MaterialIndex,
  tokens: ReferenceAssetToken[],
  entityRefs: EntityRefToken[],
  step2Catalog: Step2SettingsCatalog,
  entityMediaMap: Map<string, ResolvedSettingMedia>,
  shotId: string,
  sceneId: string,
  review: Awaited<ReturnType<typeof readMediaReviewStore>>,
): Promise<{ categories: StoryboardReferenceCategory[]; settingReferences: StoryboardSettingReference[] }> {
  const categories: StoryboardReferenceCategory[] = [];
  const entries: Array<{ item: StoryboardReferenceItem; purpose: string }> = [];
  const categoryOrder = ["character", "scene", "prop", "style"] as const;
  for (const category of categoryOrder) {
    const items: StoryboardReferenceItem[] = [];
    for (const record of index.canonicalRecords.values()) {
      if (CATEGORY_MAP[record.identity.category] !== category) continue;
      const candidate = primaryMediaCandidate(record) ?? record.candidates[0];
      if (candidate === undefined) continue;
      const info = await candidateFileInfo(projectRoot, record, candidate);
      const view = mediaAssetViewOf(record, candidate, info.sha256, review);
      const displayName = record.identity.category === "keyframe"
        ? mediaPurposeDisplayName(record.identity.category, record.identity.purpose) || record.displayName
        : record.displayName;
      const boundByIdentity = materialBoundToShot(record, shotId, sceneId);
      const item: StoryboardReferenceItem = {
        identityKey: mediaIdentityCanonicalKey(record.identity),
        category,
        categoryLabel: CATEGORY_LABELS[category],
        displayName,
        objectId: record.identity.objectId,
        version: candidate.version,
        candidate: candidate.candidate,
        fileName: candidate.fileName,
        selected: candidate.selected === true,
        fileFound: info.sha256 !== undefined,
        humanState: view.humanState,
        stateLabel: view.humanStateLabel,
        ...(info.absolutePath === undefined ? {} : { absolutePath: info.absolutePath }),
        matched: boundByIdentity,
      };
      items.push(item);
      entries.push({ item, purpose: record.identity.purpose });
    }
    items.sort((left, right) => Number(right.matched) - Number(left.matched) || left.displayName.localeCompare(right.displayName));
    categories.push({ category, label: CATEGORY_LABELS[category], items, matchedCount: items.filter((item) => item.matched).length });
  }

  const matches = matchFormalReferences(tokens, entries.map(({ item, purpose }) => ({
    identityKey: item.identityKey,
    displayName: item.displayName,
    category: item.category,
    purpose,
  })));
  for (const entry of entries) {
    const token = matches.byIdentity.get(entry.item.identityKey);
    if (token === undefined) continue;
    entry.item.matched = true;
    entry.item.referenceToken = token;
  }
  for (const category of categories) {
    category.matchedCount = category.items.filter((item) => item.matched).length;
    category.items.sort((left, right) => Number(right.matched) - Number(left.matched) || left.displayName.localeCompare(right.displayName));
  }

  const settingReferences: StoryboardSettingReference[] = [];
  const seen = new Set<string>();
  const resolvedEntityKeys = new Set<string>();
  const addSettingReference = (reference: StoryboardSettingReference): void => {
    if (seen.has(reference.identityKey)) return;
    seen.add(reference.identityKey);
    settingReferences.push(reference);
  };
  // 1. 先按稳定 ID 引用（[@显示名](ref:实体编号)）识别：区分「设定存在但待生图」与「悬空引用（设定库无此项）」。
  for (const ref of entityRefs) {
    if (ref.category === "shot" || ref.category === "scene-unit" || ref.category === "group" || ref.category === "segment") {
      continue;
    }
    const catalogEntity = step2Catalog.byId.get(ref.entityId);
    const refCategory = catalogEntity !== undefined
      ? (ENTITY_CATEGORY_TO_REF_CATEGORY[catalogEntity.category] ?? "character")
      : (ENTITY_CATEGORY_TO_REF_CATEGORY[ref.category] ?? "character");
    const categoryLabel = catalogEntity !== undefined
      ? SETTING_KIND_LABELS[catalogEntity.category]
      : (SETTING_KIND_LABELS[ref.category as SettingKind] ?? CATEGORY_LABELS[refCategory]);

    if (catalogEntity === undefined) {
      addSettingReference({
        identityKey: `dangling:${ref.entityId}`,
        category: refCategory,
        categoryLabel,
        name: ref.displayName,
        token: ref.label,
        objectId: ref.entityId,
        entityId: ref.entityId,
        refSyntax: ref.raw,
        version: null,
        candidate: null,
        fileName: null,
        stateLabel: "悬空引用",
        statusKind: "dangling-ref",
        dangling: true,
        missingImage: true,
      });
      continue;
    }

    resolvedEntityKeys.add(`${refCategory}:${normalizeReferenceName(catalogEntity.name)}`);
    const media = entityMediaMap.get(catalogEntity.entityId);
    const stableSettingIdPattern = /^(?:chr|scn|sta|ang|prop|sty)-[0-9a-f]{24}$/u;
    const indexItem = entries.find((entry) => {
      const canonicalId = canonicalMediaObjectId(entry.item.objectId);
      if (canonicalId === catalogEntity.entityId) return true;
      if (stableSettingIdPattern.test(canonicalId)) return false;
      return entry.item.category === refCategory
        && normalizeReferenceName(entry.item.displayName) === normalizeReferenceName(catalogEntity.name);
    })?.item;
    const readable = media?.readable === true || (indexItem !== undefined && indexItem.fileFound && indexItem.absolutePath !== undefined);
    const absolutePath = media?.readable ? media.absolutePath : indexItem?.absolutePath;

    addSettingReference({
      identityKey: media?.identityKey ?? indexItem?.identityKey ?? `entity:${catalogEntity.entityId}`,
      category: refCategory,
      categoryLabel,
      name: catalogEntity.name,
      token: ref.label,
      objectId: catalogEntity.entityId,
      entityId: catalogEntity.entityId,
      refSyntax: ref.raw,
      version: media?.readable ? (media.version ?? null) : (indexItem?.version ?? null),
      candidate: media?.readable ? (media.candidate ?? null) : (indexItem?.candidate ?? null),
      fileName: media?.readable ? (media.fileName ?? null) : (indexItem?.fileName ?? null),
      stateLabel: readable ? (media?.readable ? (media.stateLabel ?? "已定妆") : indexItem!.stateLabel) : "待生图",
      statusKind: readable ? "ready" : "missing-image",
      dangling: false,
      missingImage: !readable,
      ...(absolutePath === undefined ? {} : { absolutePath }),
    });
  }

  // 2. 兼容传统 `@名称三视图 / @名称场景图` 引用声明。
  for (const token of tokens) {
    const category = TOKEN_CATEGORY[token.kind];
    if (!category) continue;
    const normalizedTokenName = normalizeReferenceName(token.name);
    if (resolvedEntityKeys.has(`${category}:${normalizedTokenName}`)) continue;
    const identityKey = matches.byToken.get(token.token) ?? null;
    const item = identityKey === null ? undefined : entries.find((entry) => entry.item.identityKey === identityKey)?.item;
    // 传统 @名称三视图 / @名称场景图 没有素材记录时，仍可从 Step 2 声明解析实体身份，供界面行内解绑。
    const declaredEntity = item === undefined
      ? step2Catalog.entities.find((entity) =>
          ENTITY_CATEGORY_TO_REF_CATEGORY[entity.category] === category &&
          normalizeReferenceName(entity.name) === normalizedTokenName) ??
        step2Catalog.entities.find((entity) =>
          ENTITY_CATEGORY_TO_REF_CATEGORY[entity.category] === category && entity.raw.includes(token.token))
      : undefined;
    const ambiguous = matches.ambiguousTokens.has(token.token);
    const missingImage = item === undefined || !item.fileFound || item.absolutePath === undefined;
    const declaredInStep2 = item !== undefined || isTokenDeclaredInStep2(token, step2Catalog);
    const statusKind: SettingReferenceStatusKind = ambiguous
      ? "ambiguous"
      : !missingImage
        ? "ready"
        : declaredInStep2
          ? "missing-image"
          : "dangling-ref";
    const dangling = statusKind === "dangling-ref";
    addSettingReference({
      identityKey: item?.identityKey ?? `declared:${token.token}`,
      category,
      categoryLabel: CATEGORY_LABELS[category],
      name: normalizedTokenName,
      token: token.token,
      // U2-13：歧义传统 @名称三视图/场景图 无法唯一归属单个设定实体，不得挂靠任意 declaredEntity.entityId，
      // 防止前端改绑对话框把实体编号发给后端而漏替换正文里的传统 @ 引用。
      objectId: ambiguous ? null : (item?.objectId ?? declaredEntity?.entityId ?? null),
      entityId: ambiguous ? null : (item?.objectId ?? declaredEntity?.entityId ?? null),
      version: item?.version ?? null,
      candidate: item?.candidate ?? null,
      fileName: item?.fileName ?? null,
      stateLabel: ambiguous ? "需查阅素材" : !missingImage ? item!.stateLabel : dangling ? "悬空引用" : "待生图",
      statusKind,
      dangling,
      missingImage,
      ...(ambiguous ? { ambiguous: true } : {}),
      ...(item?.absolutePath === undefined ? {} : { absolutePath: item.absolutePath }),
    });
  }
  // 3. 身份显式绑定到当前镜头或场的素材记录也进入本镜设定（道具、风格等）。
  for (const record of index.canonicalRecords.values()) {
    const category = CATEGORY_MAP[record.identity.category];
    if (category === null || !materialBoundToShot(record, shotId, sceneId)) continue;
    const identityKey = mediaIdentityCanonicalKey(record.identity);
    const item = entries.find((entry) => entry.item.identityKey === identityKey)?.item;
    const name = item?.displayName ?? record.displayName;
    const missingImage = item === undefined || !item.fileFound || item.absolutePath === undefined;
    addSettingReference({
      identityKey,
      category,
      categoryLabel: CATEGORY_LABELS[category],
      name,
      token: item?.referenceToken ?? null,
      objectId: record.identity.objectId,
      entityId: record.identity.objectId,
      version: item?.version ?? null,
      candidate: item?.candidate ?? null,
      fileName: item?.fileName ?? null,
      stateLabel: missingImage ? "待生图" : item!.stateLabel,
      statusKind: missingImage ? "missing-image" : "ready",
      dangling: false,
      missingImage,
      ...(item?.absolutePath === undefined ? {} : { absolutePath: item.absolutePath }),
    });
  }
  settingReferences.sort((left, right) => categoryOrder.indexOf(left.category) - categoryOrder.indexOf(right.category) || left.name.localeCompare(right.name));
  return { categories, settingReferences };
}

async function keyframeCandidates(
  projectRoot: string,
  index: MaterialIndex,
  shotId: string,
  keyframes: StoryboardKeyframeView[],
  review: Awaited<ReturnType<typeof readMediaReviewStore>>,
): Promise<{ all: StoryboardCandidateView[]; byKeyframe: Map<string, StoryboardCandidateView[]> }> {
  const canonical = canonicalMediaObjectId(shotId);
  const all: StoryboardCandidateView[] = [];
  const byKeyframe = new Map<string, StoryboardCandidateView[]>();
  for (const record of index.canonicalRecords.values()) {
    if (record.identity.category !== "keyframe") continue;
    if (canonicalMediaObjectId(record.identity.objectId) !== canonical) continue;
    for (const candidate of record.candidates) {
      const info = await candidateFileInfo(projectRoot, record, candidate);
      const view = mediaAssetViewOf(record, candidate, info.sha256, review);
      const item: StoryboardCandidateView = { ...view, ...(info.absolutePath === undefined ? {} : { absolutePath: info.absolutePath }) };
      const purpose = mediaPurposeDisplayName("keyframe", record.identity.purpose);
      const keyframe = keyframes.find((entry) => entry.id === purpose || entry.id === record.identity.purpose || entry.number === Number(purpose.match(/(\d+)/u)?.[1]));
      if (keyframe !== undefined) {
        item.matchedKeyframe = keyframe.id;
        const list = byKeyframe.get(keyframe.id) ?? [];
        list.push(item);
        byKeyframe.set(keyframe.id, list);
      }
      all.push(item);
    }
  }
  return { all, byKeyframe };
}

async function shotVideoStatus(
  projectRoot: string,
  index: MaterialIndex,
  shot: ContentTreeShot,
  review: Awaited<ReturnType<typeof readMediaReviewStore>>,
  hasManualVideoPrompt: boolean,
): Promise<StoryboardVideoStatusView> {
  const videoKey = mediaIdentityCanonicalKey({ category: "video", objectId: shot.shotId, purpose: videoPurpose });
  const record = index.canonicalRecords.get(videoKey);
  if (record && record.candidates.length > 0) {
    const primary = primaryMediaCandidate(record);
    const views: MediaAssetView[] = [];
    let selected: MediaAssetView | undefined;
    for (const candidate of record.candidates) {
      const info = await candidateFileInfo(projectRoot, record, candidate);
      const view = mediaAssetViewOf(record, candidate, info.sha256, review);
      views.push(view);
      if (primary !== undefined && candidate.version === primary.version && candidate.candidate === primary.candidate) {
        selected = view;
      }
    }
    if (selected?.humanState === "needs-recheck") {
      return { label: "待重看", tone: "warn" };
    }
    if (selected?.humanState === "accepted") {
      return { label: "已选用", tone: "ok" };
    }
    if (selected !== undefined || views.some((view) => view.fileFound)) {
      return { label: "待选片", tone: "muted" };
    }
  }
  if (Boolean(shot.assembly?.text?.trim()) || hasManualVideoPrompt) {
    return { label: "待生成", tone: "muted" };
  }
  return { label: "待同步", tone: "muted" };
}

function shotText(shot: ContentTreeShot): string {
  return [shot.document.raw, ...shot.storyboards.map((storyboard) => `${storyboard.document.bodySection}\n${storyboard.document.videoPromptSegment ?? ""}`)].join("\n");
}

function segmentsOf(shot: ContentTreeShot, byKeyframe: Map<string, StoryboardCandidateView[]>, hashes: Map<string, string>): StoryboardSegmentView[] {
  return shot.storyboards.map((storyboard) => {
    const document = storyboard.document;
    const keyframes = document.keyframes.map((keyframe) => ({
      id: keyframe.id,
      number: keyframe.number,
      moment: keyframe.moment,
      mappedSegment: keyframe.mappedSegment,
      prompt: keyframe.prompt,
      copyablePrompt: keyframe.copyablePrompt,
    }));
    return {
      number: document.storyboardNumber,
      relPath: storyboard.relPath,
      sha256: hashes.get(storyboard.relPath) ?? "",
      title: document.title ?? document.fileName,
      name: document.displayName,
      fields: fieldView(document),
      durationSeconds: document.segmentFields.durationSeconds,
      videoPrompt: document.videoPromptSegment,
      keyframes,
      candidateKeyframe: keyframes[0]?.id ?? null,
      candidates: keyframes.flatMap((keyframe) => byKeyframe.get(keyframe.id) ?? []),
      notes: segmentNotes(document),
    };
  });
}

export async function readStoryboardReview(projectRoot: string, snapshot: ProjectSnapshot): Promise<StoryboardReviewView> {
  const root = path.resolve(projectRoot);
  const realRoot = await realpath(root).catch(() => root);
  const tree: ContentTree = await buildContentTree(root);
  const index = await loadMaterialIndex(root);
  const review = await readMediaReviewStore(root).catch((): { status: "missing"; needsRecheck: [] } => ({ status: "missing", needsRecheck: [] }));
  const shotOverrides = await readShotOverrides(root).catch(
    (): ShotOverridesStore => ({ version: 1, updatedAt: "", shots: {} }),
  );
  const step2Catalog = await scanStep2SettingsCatalog(root);
  const configResult = await readProjectConfig(root).catch(() => null);
  const projectConfig = configResult?.config ?? null;
  const workflowProfile = effectiveWorkflowProfile(projectConfig);
  const keyframeMode = effectiveKeyframeMode(projectConfig);
  const videoModelLimit = readVideoModelLimitFromConfig(projectConfig);
  const maxShotSeconds = videoModelLimit.maxShotSeconds ?? effectiveMaxShotSeconds(projectConfig);
  const creativeDurationLimit = computeCreativeDurationLimit(projectConfig);
  const entityMediaMap = new Map<string, ResolvedSettingMedia>();
  for (const entity of step2Catalog.entities) {
    entityMediaMap.set(entity.entityId, await resolveEntityMediaStatus(root, entity));
  }
  const declaredSettings: StoryboardDeclaredSettingSummary[] = step2Catalog.entities.map((entity) => ({
    entityId: entity.entityId,
    category: entity.category,
    categoryLabel: SETTING_KIND_LABELS[entity.category],
    name: entity.name,
    parentId: entity.parentId,
    parentName: entity.parentName,
    relPath: entity.relPath,
    hasImage: entityMediaMap.get(entity.entityId)?.readable === true,
  }));
  const warnings: string[] = [];
  const scenes: StoryboardSceneView[] = [];
  let shotCount = 0;
  let segmentCount = 0;
  let overallPending = 0;

  for (const scene of tree.scenes) {
    const sceneName = displayNameOfHeading(await headingOf(root, scene.overviewRelPath)) ?? scene.sceneId;
    const groups: StoryboardGroupView[] = [];
    for (const group of scene.groups) {
      const groupName = displayNameOfHeading(await headingOf(root, group.overviewRelPath)) ?? group.groupId;
      const sceneOverviewSha256 = structureHash(await readFile(path.join(root, scene.overviewRelPath), "utf8").catch(() => ""));
      const groupOverviewSha256 = structureHash(await readFile(path.join(root, group.overviewRelPath), "utf8").catch(() => ""));
      const shots: StoryboardShotView[] = [];
      const sortedShots = [...group.shots].sort((a, b) => shotSortKey(a.shotId) - shotSortKey(b.shotId));
      for (const shot of sortedShots) {
        shotCount += 1;
        const hashes = new Map<string, string>();
        const summaryText = await readFile(path.join(root, shot.relPath), "utf8").catch(() => "");
        for (const storyboard of shot.storyboards) {
          hashes.set(storyboard.relPath, structureHash(await readFile(path.join(root, storyboard.relPath), "utf8").catch(() => "")));
        }
        const keyframes = shot.storyboards.flatMap((storyboard) => storyboard.document.keyframes.map((keyframe) => ({ id: keyframe.id, number: keyframe.number, moment: keyframe.moment, mappedSegment: keyframe.mappedSegment, prompt: keyframe.prompt, copyablePrompt: keyframe.copyablePrompt })));
        const candidates = await keyframeCandidates(root, index, shot.shotId, keyframes, review);
        const hasManualVideoPrompt = Boolean(shotOverrides.shots[shot.shotId]?.video?.manualPrompt?.trim());
        const videoStatus = await shotVideoStatus(root, index, shot, review, hasManualVideoPrompt);
        const segments = segmentsOf(shot, candidates.byKeyframe, hashes);
        segmentCount += segments.length;
        const duration = shotCreativeDuration(shot.document, shot.storyboards.map((storyboard) => storyboard.document));
        const overBy = duration.seconds !== null ? Math.max(0, duration.seconds - creativeDurationLimit) : 0;
        const pending = segments.length === 0 || segments.some((segment) => segment.fields.action === "") || !duration.complete || overBy > 0;
        if (pending) overallPending += 1;
        const text = shotText(shot);
        const tokens = extractReferenceAssets(text);
        const entityRefs = extractEntityRefs(text);
        const references = await referenceCategories(
          root,
          index,
          tokens,
          entityRefs,
          step2Catalog,
          entityMediaMap,
          shot.shotId,
          scene.sceneId,
          review,
        );
        const script = scriptReference(shot.document.raw) ?? shot.storyboards.map((storyboard) => scriptReference(storyboard.document.bodySection)).find((value) => value !== null) ?? null;
        const previewSeen = new Set<string>();
        const boundSettingPreviews: StoryboardBoundSettingPreview[] = [];
        for (const ref of references.settingReferences) {
          if (ref.dangling === true) continue;
          const previewId = ref.entityId ?? ref.objectId ?? ref.identityKey;
          if (previewSeen.has(previewId)) continue;
          previewSeen.add(previewId);
          let relativePath = "";
          if (ref.absolutePath) {
            const rel = path.relative(realRoot, ref.absolutePath);
            if (rel.length > 0 && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
              relativePath = rel.split(path.sep).join("/");
            }
          }
          boundSettingPreviews.push({
            id: previewId,
            title: ref.name,
            category: ref.category,
            relativePath,
            fileFound: !ref.missingImage && relativePath.length > 0,
          });
        }
        boundSettingPreviews.sort((a, b) => Number(b.fileFound) - Number(a.fileFound));
        shots.push({
          shotId: shot.shotId,
          shotNumberLabel: formatShotNumberLabel(shot.shotId),
          sceneId: scene.sceneId,
          groupId: group.groupId,
          name: shot.document.displayName ?? shot.shotId,
          title: shot.document.title,
          summaryRelPath: shot.relPath,
          summarySha256: structureHash(summaryText),
          sceneOverviewRelPath: scene.overviewRelPath,
          sceneOverviewSha256,
          groupOverviewRelPath: group.overviewRelPath,
          groupOverviewSha256,
          status: pending ? "pending" : "complete",
          introduction: shot.document.introduction,
          introductionSource: shot.document.introductionSource,
          targetDuration: shot.document.targetDuration,
          duration: {
            seconds: duration.seconds,
            total: duration.seconds,
            complete: duration.complete,
            missingCount: duration.missingCount,
            limit: creativeDurationLimit,
            overBy,
            targetSeconds: duration.targetSeconds,
            source: duration.source,
          },
          segments,
          script,
          referenceTokens: tokens.map((token) => token.token),
          referenceCategories: references.categories,
          settingReferences: references.settingReferences,
          keyframeSkipped: keyframes.length === 0,
          boundSettingPreviews,
          imagePromptFiles: snapshot.shots.find((entry) => entry.shotId === shot.shotId)?.imagePromptFiles ?? [],
          videoStatus,
          ...(shot.document.videoPromptPreview?.trim()
            ? { videoPromptPreview: shot.document.videoPromptPreview.trim() }
            : {}),
          notes: [
            ...(segments.length === 0 ? ["这个镜头还没有分镜，补齐后才能生成。"] : []),
            ...(duration.missingCount > 0 ? [`有 ${duration.missingCount} 段缺少分镜时长，整镜合计不完整。`] : []),
            ...(overBy > 0 ? [`整镜合计超出 ${overBy} 秒，保存与新增都会禁用，请先调回 ${creativeDurationLimit} 秒以内。`] : []),
          ],
        });
      }
      if (shots.length === 0) overallPending += 1;
      groups.push({
        groupId: group.groupId,
        sceneId: scene.sceneId,
        name: groupName,
        overviewRelPath: group.overviewRelPath,
        shotCount: shots.length,
        pendingCount: shots.filter((shot) => shot.status === "pending").length + (shots.length === 0 ? 1 : 0),
        shots,
      });
    }
    if (groups.length === 0) overallPending += 1;
    scenes.push({
      sceneId: scene.sceneId,
      name: sceneName,
      overviewRelPath: scene.overviewRelPath,
      groupCount: groups.length,
      pendingCount: groups.reduce((sum, group) => sum + group.pendingCount, 0) + (groups.length === 0 ? 1 : 0),
      groups,
    });
  }

  for (const issue of tree.issues) {
    if (issue.code === "content-tree-pending") continue;
    if (issue.code === "content-identity-invalid" || issue.code === "content-block-marker-invalid") warnings.push(issue.message);
  }

  return {
    projectRoot: root,
    projectName: snapshot.projectName,
    mode: snapshot.mode,
    scenes,
    shotCount,
    segmentCount,
    overallPending,
    warnings,
    generatedAt: new Date().toISOString(),
    workflowProfile,
    keyframeMode,
    maxShotSeconds,
    videoModelLimit,
    declaredSettings,
    step2Documents: step2Catalog.documents,
  };
}
