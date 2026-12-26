// E1 —— 聚合读取模型：把 CLI lib 的各路只读读取聚合成一次打开的项目快照。
// 产出：内容树导航数据（场/镜头组/镜头树）、两张总表入口、项目级材料入口（概念/设定/剧本）、
// 单镜头材料聚合（剧本与设定入口、分镜、参考图用途、媒体候选与人工审核四态、待人工处理事项）。
// 约束：全部只读、零写入；外部素材/路径缺失不报错，折叠进结构化字段（fileFound / pending / warnings / issues）。
import { readdir, realpath } from "node:fs/promises";
import type { Dirent } from "node:fs";
import path from "node:path";

import {
  SCRIPT_FILE,
  SETTING_OVERVIEW_REL_PATH,
  STEP_DIR_BY_NUMBER,
  STORY_KERNEL_FILE,
  activeWorkflowSteps,
  effectiveKeyframeMode,
  effectiveWorkflowProfile,
} from "cranefilm/lib/constants";
import {
  listStep2SettingDocuments,
  type Step2SettingDocument,
  type TopLevelSettingKind,
} from "cranefilm/lib/setting-models";
import {
  buildContentTree,
  displayNameFromTitle,
  firstHeading,
  type ContentTree,
  type ContentTreeShot,
} from "cranefilm/lib/content-tree";
import { buildShotGraph, type ShotGraph, type ShotGraphShot } from "cranefilm/lib/shot-graph";
import {
  canonicalMediaObjectId,
  describeMediaCandidateState,
  describeMediaFile,
  mediaCategoryLabels,
  mediaIdentityCanonicalKey,
  mediaLibraryDirectory,
  mediaOutputDirectory,
  mediaRecordPath,
  mediaRecordSchemaVersion,
  resolveSafeProjectRelativePath,
  type MediaCandidateRecord,
  type MediaCategory,
  type MediaRecord,
} from "cranefilm/lib/media-records";
import {
  primaryMediaCandidate,
  type HumanReviewState,
} from "cranefilm/lib/media-human-state";
import { readState } from "cranefilm/lib/libtv/project-binding";
import {
  loadMaterialIndex,
  shotReferenceAssets,
  type MaterialIndex,
} from "cranefilm/lib/content-assemble";
import type { ContentMode, KeyframeMode, VerificationIssue, WorkflowProfile } from "cranefilm/lib/types";
import { AVW_PROPOSALS_PENDING_REL_DIR } from "../persist/avw-paths.js";

import { readShotOverrides } from "./cascade-engine.js";
import { pathExists, readTextFileOrNull, type OpenProjectResult } from "./open-project.js";
import { readMediaReviewStore, type MediaReviewRead } from "../persist/media-review-store.js";
import { deriveMediaReviewState, type MediaReviewReason } from "./media-review-state.js";
import { candidateNeedsStructureRecheck, pendingStructureRechecksSafe } from "./structure-recheck.js";

/** 一句话梗概的标签行（示例项目故事内核.md 使用「一句话梗概」，兼容「一句话故事/梗概」写法）。 */
const LOGLINE_PATTERN = /^[^\S\r\n]*[-*>]*[^\S\r\n]*\**(?:一句话梗概|一句话故事|梗概)\**[^\S\r\n]*[：:]([^\r\n]*)$/mu;

/** 总表状态文案的「已选用」：与 describeMediaCandidateState 对已选用候选的输出一致（CLI 未出常量）。 */
const SELECTED_LABEL = "已选用";

/** 项目级材料文件入口：相对路径 + 是否真实存在。 */
export interface MaterialFileEntry {
  relPath: string;
  exists: boolean;
}

/** 一条媒体候选的面向人视图（四态口径见 CLI media-human-state.ts:25）。 */
export interface MediaAssetView {
  /** 规范化身份键（人读编号与内部编号归一后），形如 keyframe:shot-001/keyframe-01。 */
  identityKey: string;
  /** 资产类别（keyframe / video / transition / character / scene / prop / style）。 */
  category?: MediaCategory;
  /** 类别中文名（关键帧/视频/角色/场景/道具/风格）。 */
  categoryLabel: string;
  /** 记录里的对象编号原值（如 镜头-001）。 */
  objectId: string;
  purpose: string;
  /** 记录展示名。 */
  displayName: string;
  version: number;
  candidate: number;
  fileName: string;
  /** 当前文件是否读得到（读不到时即使记录写着已审也判 not-ready）。 */
  fileFound: boolean;
  humanState: HumanReviewState;
  humanStateLabel: string;
  /** 桌面当前审核文案：只有真实哈希审核通过才显示已审可用。 */
  reviewStatusLabel: string;
  selected: boolean;
  /** 规范 currentSelection/selected 对应的主候选；历史候选不阻塞镜头汇总。 */
  primary?: boolean;
  reviewReason?: MediaReviewReason;
  markedNeedsRecheck?: boolean;
  reviewFileInvalid?: boolean;
  /** 关键帧/视频类候选归属的镜头内部编号（shot-001 风格）；其他类别为 undefined。 */
  relatedShotId?: string;
}

/**
 * 单条候选视图的统一构造（E9 抽出）：快照聚合与人工标记回执共用同一份字段口径，避免两处漂移。
 * currentSha256 为 undefined 表示文件读不到（fileFound=false，四态判 not-ready）。
 */
export function mediaAssetViewOf(
  record: MediaRecord,
  candidate: MediaCandidateRecord,
  currentSha256: string | undefined,
  review: MediaReviewRead = { status: "missing", needsRecheck: [] },
  structurePending = false,
): MediaAssetView {
  const category = record.identity.category;
  const shotScoped = category === "keyframe" || category === "video";
  const state = deriveMediaReviewState({ record, candidate, currentSha256, review, structurePending });
  const primary = primaryMediaCandidate(record);
  return {
    identityKey: mediaIdentityCanonicalKey(record.identity),
    category,
    categoryLabel: mediaCategoryLabels[category],
    objectId: record.identity.objectId,
    purpose: record.identity.purpose,
    displayName: record.displayName,
    version: candidate.version,
    candidate: candidate.candidate,
    fileName: candidate.fileName,
    fileFound: currentSha256 !== undefined,
    ...state,
    reviewStatusLabel: state.humanState === "accepted" ? "已审可用" : candidate.reviewStatus === "rejected" ? "不采用" : state.humanState === "needs-recheck" ? "待重看" : "未审",
    selected: candidate.selected,
    primary: primary?.version === candidate.version && primary.candidate === candidate.candidate && primary.fileName === candidate.fileName,
    relatedShotId: shotScoped ? canonicalMediaObjectId(record.identity.objectId) : undefined,
  };
}

/** 媒体状态汇总（与 E0 MediaStatus 形状同构：总数/就绪数/未就绪清单）。 */
export interface MediaStatusSummary {
  totalAssets: number;
  readyAssets: number;
  pending: string[];
}

/** 单镜头媒体候选清单视图（E9：材料页媒体状态区的数据源，含逐候选四态与汇总）。 */
export interface MediaAssetsView {
  shotId: string;
  assets: MediaAssetView[];
  media: MediaStatusSummary;
}

/** 内容树导航节点：组内镜头行（展示名与待人工处理数随树下发，界面无需逐镜头再查）。 */
export interface GroupShotNode {
  shotId: string;
  /** 镜头展示名（H1 冒号后）；缺省时界面回退 shotId。 */
  displayName?: string;
  /** 待人工处理事项数（与总表「本轮待看事项」同口径）。 */
  pendingCount: number;
}

/** 内容树导航节点：镜头组。 */
export interface GroupNode {
  groupId: string;
  overviewRelPath: string;
  /** 组总览标题（H1 冒号后的展示名；读不到时省略）。 */
  overviewName?: string;
  shots: GroupShotNode[];
}

/** 内容树导航节点：场。 */
export interface SceneNode {
  sceneId: string;
  directoryRelPath: string;
  overviewRelPath: string;
  overviewName?: string;
  groups: GroupNode[];
}

/** 单分镜视图。 */
export interface StoryboardView {
  id: string;
  relPath: string;
  number: number;
  title?: string;
  /** 本段景别与视角/拍法（一句话）。 */
  shotSize?: string;
  /** 本段正文（「本段画面与动作」区块）。 */
  body: string;
  keyframeIds: string[];
  /** 本段视频提示词代码块内容；缺失为 null。 */
  videoPrompt: string | null;
}

/** 单镜头材料聚合。 */
export interface ShotMaterial {
  shotId: string;
  sceneId?: string;
  groupId?: string;
  /** 镜头展示名（H1 冒号后），与总表「内容」列同源。 */
  displayName?: string;
  targetDuration?: string;
  /** 镜头汇总文件相对路径（00_镜头-NNN.md）。 */
  summaryRelPath: string;
  /** 项目级剧本与设定入口（同一份对象被各镜头共享引用）。 */
  script: MaterialFileEntry;
  settings: {
    characters: MaterialFileEntry;
    scenes: MaterialFileEntry;
    /** D64 设定总表入口（02_世界设定/00_设定总表.md）。 */
    overview?: MaterialFileEntry;
    /** D64 单实体设定文档列表（覆盖角色/场景/道具/风格四类）。 */
    documents?: Array<{ relPath: string; category: TopLevelSettingKind }>;
  };
  storyboards: StoryboardView[];
  /** 整镜视频提示词拼装正文；拼不出来为 null。 */
  assembledVideoPrompt: string | null;
  /** 04 图片发片提示词总单分段路径（带 #anchor，如 ...总单.md#shot-001-keyframe-01）。 */
  imagePromptFiles: string[];
  /** 05 视频发片提示词总单分段路径（带 #anchor，如 ...总单.md#shot-001）；缺失为 null。 */
  videoPromptFile: string | null;
  /** 镜头正文声明的参考图（@名称三视图 / @名称场景图）。 */
  referenceAssets: Array<{ token: string; name: string; kind: string }>;
  media: MediaStatusSummary;
  /** 待人工处理事项（人话短语清单；空数组表示本镜头没有机器可判的缺口）。 */
  pending: string[];
}

/** 单次打开的项目只读快照（同步数据源在此之上出数）。 */
export interface ProjectSnapshot {
  projectRoot: string;
  projectName: string;
  mode: ContentMode;
  formatVersion: number | null;
  /** 内容树目录（03_分镜与镜头/）是否存在。 */
  contentRootExists: boolean;
  /** 一句话梗概；取自 01_概念策划 故事内核/剧本的标签行，项目没写时为空串。 */
  logline: string;
  /** 当前步骤：活跃步骤里最后一个实际存在（有目录）的步骤目录名。 */
  currentStep: string;
  /** 两张总表的入口（相对路径 + 打开时文件是否真实存在；content-tree 模式才有）。 */
  overviewTables: { shotOverview?: MaterialFileEntry; storyboardOverview?: MaterialFileEntry };
  concept: { kernel: MaterialFileEntry; script: MaterialFileEntry };
  settings: {
    characters: MaterialFileEntry;
    scenes: MaterialFileEntry;
    /** D64 设定总表入口（02_世界设定/00_设定总表.md）。 */
    overview?: MaterialFileEntry;
    /** D64 单实体设定文档列表（覆盖角色/场景/道具/风格四类）。 */
    documents?: Array<{ relPath: string; category: TopLevelSettingKind }>;
  };
  scenes: SceneNode[];
  shots: ShotMaterial[];
  media: {
    assets: MediaAssetView[];
    byShot: Map<string, MediaStatusSummary>;
    all: MediaStatusSummary;
    /** 同一规范身份下并存的多套编号记录（如 镜头-001 与 shot-001 并用）。 */
    identityConflicts: Array<{ canonicalKey: string; identityKeys: string[] }>;
  };
  libtv:
    | {
        available: true;
        keyframes: { total: number; approved: number; pending: number; failed: number; generating: number };
        videos: { total: number; generated: number; failed: number; generating: number };
      }
    | { available: false };
  /** 结构性问题（打开层 + 内容树/镜头图诊断），透传 CLI 的 VerificationIssue 形状。 */
  issues: VerificationIssue[];
  /** 软警告（如素材记录版本漂移）；不影响读取。 */
  warnings: string[];
  /** .cranefilm/proposals/pending/ 下的提案文件（.proposal.json 相对路径清单；目录不存在为空数组）。 */
  pendingProposals: string[];
  /** 待确认提案概要（E4 二轮：读 .proposal.json 取 id/状态/概要；坏文件不进概要但仍在路径清单）。 */
  pendingProposalSummaries: Array<{ id: string; status: string; summary: string }>;
  workflowProfile?: WorkflowProfile;
  keyframeMode?: KeyframeMode;
  step4Skipped?: boolean;
  openedAt: string;
}

/* ------------------------------ 内部辅助 ------------------------------ */

async function entryFor(projectRoot: string, relPath: string): Promise<MaterialFileEntry> {
  return { relPath, exists: await pathExists(path.join(projectRoot, relPath)) };
}

/** 依次读候选文件，取「一句话梗概」标签行；都没有返回空串（不算错误）。 */
async function readLogline(projectRoot: string): Promise<string> {
  const candidates = [
    path.posix.join(STEP_DIR_BY_NUMBER[1], STORY_KERNEL_FILE),
    path.posix.join(STEP_DIR_BY_NUMBER[1], SCRIPT_FILE),
  ];
  for (const relPath of candidates) {
    const text = await readTextFileOrNull(path.join(projectRoot, relPath));
    if (text === null) continue;
    const matched = text.match(LOGLINE_PATTERN);
    const value = matched?.[1];
    if (value !== undefined && value.trim().length > 0) return value.trim();
  }
  return "";
}

/** 当前步骤：活跃步骤里最后一个目录实际存在的。 */
async function resolveCurrentStep(open: OpenProjectResult): Promise<string> {
  const steps = activeWorkflowSteps(open.config);
  let current: string = steps[0].directory;
  let bestStep = -1;
  for (const step of steps) {
    const dirExists = await pathExists(path.join(open.projectRoot, step.directory));
    const present = step.step === 3 ? dirExists || open.contentRootExists : dirExists;
    if (!present || step.step < bestStep) continue;
    bestStep = step.step;
    current = step.directory;
  }
  return current;
}

/** 场/组总览的展示名（H1 冒号后的文字）；读不到返回 undefined。 */
async function readOverviewName(projectRoot: string, overviewRelPath: string): Promise<string | undefined> {
  const text = await readTextFileOrNull(path.join(projectRoot, overviewRelPath));
  if (text === null) return undefined;
  const heading = firstHeading(text);
  if (heading === null) return undefined;
  return displayNameFromTitle(heading) ?? undefined;
}

/**
 * 候选文件的当前位置与内容指纹：依次查 relativePath、candidate.mediaDir、identity.mediaDir、
 * mediaOutputDirectory(record.identity) 落点，最后回退 assets/library/；都读不到返回空。
 * 审核屏（V1）读取面用 absolutePath 给界面拼本地文件地址；sha256 与四态派生同源，避免「看的是 A 标的是 B」。
 */
export async function candidateFileInfo(
  projectRoot: string,
  record: MediaRecord,
  candidate: MediaCandidateRecord,
): Promise<{ sha256?: string; absolutePath?: string }> {
  const realRoot = await realpath(projectRoot).catch(() => path.resolve(projectRoot));
  const checkCandidatePath = async (candidateAbs: string): Promise<{ sha256: string; absolutePath: string } | undefined> => {
    try {
      const resolvedReal = await realpath(candidateAbs);
      const rel = path.relative(realRoot, resolvedReal);
      if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
        return undefined;
      }
      const described = await describeMediaFile(resolvedReal).catch(() => undefined);
      return described === undefined ? undefined : { sha256: described.sha256, absolutePath: resolvedReal };
    } catch {
      return undefined;
    }
  };

  if (typeof candidate.relativePath === "string" && candidate.relativePath.trim().length > 0) {
    const safeRel = resolveSafeProjectRelativePath(projectRoot, candidate.relativePath);
    if (safeRel !== null) {
      const hit = await checkCandidatePath(safeRel);
      if (hit !== undefined) return hit;
    }
  }
  for (const mediaDir of [candidate.mediaDir, record.identity.mediaDir]) {
    if (typeof mediaDir !== "string" || mediaDir.trim().length === 0) continue;
    const safeDir = resolveSafeProjectRelativePath(projectRoot, mediaDir);
    if (safeDir === null) continue;
    const hit = await checkCandidatePath(path.join(safeDir, candidate.fileName));
    if (hit !== undefined) return hit;
  }
  const outputAbs = path.join(projectRoot, mediaOutputDirectory(record.identity), candidate.fileName);
  const outputHit = await checkCandidatePath(outputAbs);
  if (outputHit !== undefined) return outputHit;
  const libraryAbs = path.join(
    projectRoot,
    mediaLibraryDirectory(canonicalMediaObjectId(record.identity.objectId)),
    candidate.fileName,
  );
  const libraryHit = await checkCandidatePath(libraryAbs);
  return libraryHit === undefined ? {} : libraryHit;
}

/** 候选文件的当前 sha256（审核屏之外的既有调用面；与 candidateFileInfo 同一次解析）。 */
export async function candidateSha256(
  projectRoot: string,
  record: MediaRecord,
  candidate: MediaCandidateRecord,
): Promise<string | undefined> {
  return (await candidateFileInfo(projectRoot, record, candidate)).sha256;
}

/** 与 CLI 总表同口径的「主候选状态文案」（content-assemble.ts:214-219 recordState 的本地复刻）。 */
function primaryStateText(index: MaterialIndex, category: MediaCategory, objectId: string, purpose: string): string | null {
  const record = index.canonicalRecords.get(mediaIdentityCanonicalKey({ category, objectId, purpose }));
  if (record === undefined) return null;
  const primary = primaryMediaCandidate(record);
  return primary ? describeMediaCandidateState(primary) : null;
}

/** 把一批资产视图汇总成 MediaStatus 形状（就绪 = 四态中的「你已接受」）。 */
function summarizeAssets(assets: readonly MediaAssetView[]): MediaStatusSummary {
  const selectedIdentities = new Set(assets.filter((asset) => asset.primary).map((asset) => asset.identityKey));
  const currentAssets = assets.filter((asset) => asset.primary || !selectedIdentities.has(asset.identityKey));
  return {
    totalAssets: currentAssets.length,
    readyAssets: currentAssets.filter((asset) => asset.primary && asset.humanState === "accepted").length,
    pending: currentAssets
      .filter((asset) => !asset.primary || asset.humanState !== "accepted")
      .map(
        (asset) =>
          `${asset.categoryLabel}·${asset.objectId}·${asset.purpose} 候选${asset.candidate}：${asset.primary ? asset.humanStateLabel : "待选用"}` +
          (asset.fileFound ? "" : "（文件读取不到）"),
      ),
  };
}

const EMPTY_MEDIA: MediaStatusSummary = { totalAssets: 0, readyAssets: 0, pending: [] };

/** 空汇总（每次新对象）：镜头没有任何素材记录时的回落值（会话层标记回执用，不共享可变对象）。 */
export function emptyMediaSummary(): MediaStatusSummary {
  return { totalAssets: 0, readyAssets: 0, pending: [] };
}

/* ------------------------------ 快照构建 ------------------------------ */

/** 打开之后聚合完整快照。全链路只读，约等于打开时把要用到的文件各读一遍。 */
export async function buildProjectSnapshot(open: OpenProjectResult): Promise<ProjectSnapshot> {
  const { projectRoot } = open;
  const warnings: string[] = [];

  const [logline, currentStep] = await Promise.all([readLogline(projectRoot), resolveCurrentStep(open)]);

  // 内容树 / 镜头图 / 素材索引 / Step 2 单实体文档：读取方一律走 CLI 统一入口，不自行判断格式。
  const [tree, graph, materialIndex, step2Docs] = await Promise.all([
    open.contentRootExists ? buildContentTree(projectRoot) : Promise.resolve<ContentTree | null>(null),
    buildShotGraph(projectRoot),
    loadMaterialIndex(projectRoot),
    listStep2SettingDocuments(projectRoot).catch((): Step2SettingDocument[] => []),
  ]);

  // ---- 项目级材料入口（先取好，镜头材料与快照顶层共享同一批对象） ----
  const conceptDir = STEP_DIR_BY_NUMBER[1];
  const kernelEntry = await entryFor(projectRoot, path.posix.join(conceptDir, STORY_KERNEL_FILE));
  const scriptEntry = await entryFor(projectRoot, path.posix.join(conceptDir, SCRIPT_FILE));
  const settingsOverviewEntry = await entryFor(projectRoot, SETTING_OVERVIEW_REL_PATH);
  const firstCharacterDoc = step2Docs.find((doc) => doc.category === "character");
  const firstSceneDoc = step2Docs.find((doc) => doc.category === "scene");
  const charactersEntry: MaterialFileEntry = firstCharacterDoc
    ? { relPath: firstCharacterDoc.relPath, exists: true }
    : settingsOverviewEntry;
  const scenesEntry: MaterialFileEntry = firstSceneDoc
    ? { relPath: firstSceneDoc.relPath, exists: true }
    : settingsOverviewEntry;
  const settingDocumentEntries = step2Docs.map((doc) => ({ relPath: doc.relPath, category: doc.category }));

  // ---- 媒体资产四态视图 + 记录版本自查 ----
  const assets: MediaAssetView[] = [];
  const mediaReview = await readMediaReviewStore(projectRoot);
  const { pending: structurePending, corruptFiles: corruptStructureReceipts } = await pendingStructureRechecksSafe(
    projectRoot,
    materialIndex,
  );
  if (mediaReview.status === "invalid") warnings.push(mediaReview.warning);
  if (corruptStructureReceipts.length > 0) {
    warnings.push(
      `结构编辑回执存在 ${corruptStructureReceipts.length} 份损坏文件（${corruptStructureReceipts.map((item) => item.fileName).join("、")}），已跳过并保留原文件；请核对受影响镜头的待重看状态。`,
    );
  }
  for (const record of materialIndex.records.values()) {
    for (const candidate of record.candidates) {
      assets.push(mediaAssetViewOf(record, candidate, await candidateSha256(projectRoot, record, candidate), mediaReview,
        candidateNeedsStructureRecheck(structurePending, record, candidate)));
    }

    // 记录版本只在写入时落 frontmatter，读取解析不比对版本号（media-records.ts:509-563）；
    // 按勘察要求自查：声明的版本不是本工具认识的版本时给软警告，不报错。
    const raw = await readTextFileOrNull(path.join(projectRoot, mediaRecordPath(record.identity)));
    if (raw !== null) {
      const matched = raw.match(/^\s*记录版本\s*[：:]\s*(\d+)/mu);
      const declared = matched === null ? undefined : Number(matched[1]);
      if (declared !== undefined && declared !== mediaRecordSchemaVersion) {
        warnings.push(
          `素材记录「${mediaRecordPath(record.identity)}」声明的记录版本是 ${declared}，` +
            `本工具按版本 ${mediaRecordSchemaVersion} 解析，个别字段可能读不出原意。`,
        );
      }
    }
  }

  const byShot = new Map<string, MediaStatusSummary>();
  const shotBuckets = new Map<string, MediaAssetView[]>();
  for (const asset of assets) {
    if (asset.relatedShotId === undefined) continue;
    const bucket = shotBuckets.get(asset.relatedShotId) ?? [];
    bucket.push(asset);
    shotBuckets.set(asset.relatedShotId, bucket);
  }
  for (const [shotId, bucket] of shotBuckets) {
    byShot.set(shotId, summarizeAssets(bucket));
  }

  // ---- 单镜头材料聚合（先于导航树：组内镜头行要带展示名与待处理数） ----
  const workflowProfile = effectiveWorkflowProfile(open.config);
  const keyframeMode = effectiveKeyframeMode(open.config);
  const shotOverrides = await readShotOverrides(projectRoot);
  const isShotKfExplicitlyCleared = (shotId: string): boolean => {
    const entry = shotOverrides.shots[shotId] ?? shotOverrides.shots[canonicalMediaObjectId(shotId)];
    return entry?.skipKeyframes === true
      || (Array.isArray(entry?.keyframes) && entry.keyframes.length === 0);
  };
  const graphShotById = new Map<string, ShotGraphShot>(graph.shots.map((shot) => [shot.id, shot]));
  const shotMaterials: ShotMaterial[] = [];
  if (tree !== null) {
    for (const shot of tree.shots) {
      const skipKeyframes = keyframeMode !== "all" || isShotKfExplicitlyCleared(shot.shotId);
      shotMaterials.push(
        buildTreeShotMaterial(
          shot,
          graphShotById.get(shot.shotId),
          materialIndex,
          byShot.get(shot.shotId),
          scriptEntry,
          charactersEntry,
          scenesEntry,
          skipKeyframes,
        ),
      );
    }
  }
  const shotInfoById = new Map(
    shotMaterials.map((material) => [material.shotId, { displayName: material.displayName, pendingCount: material.pending.length }]),
  );

  // ---- 导航树 ----
  const sceneNodes = tree === null ? [] : await buildTreeSceneNodes(projectRoot, tree, shotInfoById);

  // ---- 待确认修改提案（E4 二轮：扫描 .proposal.json；路径清单 + id/状态/概要） ----
  const pendingScan = await listPendingProposals(projectRoot);

  // ---- 结构性问题透传 ----
  const issues: VerificationIssue[] = [...open.issues];
  if (tree !== null) {
    issues.push(...tree.issues);
    for (const shot of tree.shots) issues.push(...shot.issues);
  }
  for (const duplicate of graph.duplicateShotFiles) {
    issues.push({
      code: "duplicate-shot-id",
      message: `镜头 ${duplicate.shotId} 的第 ${duplicate.step} 步文件有多份：${duplicate.relPaths.join("、")}`,
      path: duplicate.relPaths[0],
    });
  }
  for (const mismatch of graph.groupMismatches) {
    issues.push({
      code: "shot-group-mismatch",
      message: `镜头 ${mismatch.shotId} 的文件分属多个镜头组（${mismatch.groupIds.join("、")}）：${mismatch.relPaths.join("、")}`,
      path: mismatch.relPaths[0],
    });
  }

  // ---- LibTV 状态（未绑定不是错误，available=false） ----
  const libtvState = await readState(projectRoot);
  const libtv: ProjectSnapshot["libtv"] = libtvState
    ? {
        available: true,
        keyframes: {
          total: libtvState.keyframes.length,
          approved: libtvState.keyframes.filter((item) => item.status === "approved" || item.status === "final_approved").length,
          pending: libtvState.keyframes.filter((item) => item.status === "pending-approval" || item.status === "queued").length,
          failed: libtvState.keyframes.filter((item) => item.status === "failed").length,
          generating: libtvState.keyframes.filter((item) => item.status === "generating").length,
        },
        videos: {
          total: libtvState.videos.length,
          generated: libtvState.videos.filter((item) => item.status === "generated").length,
          failed: libtvState.videos.filter((item) => item.status === "failed").length,
          generating: libtvState.videos.filter((item) => item.status === "generating").length,
        },
      }
    : { available: false };

  const totalPlannedKeyframes = shotMaterials.reduce(
    (sum, shot) => sum + shot.storyboards.reduce((s, sb) => s + sb.keyframeIds.length, 0),
    0,
  );
  const allShotsExplicitlySkipped =
    shotMaterials.length > 0
    && totalPlannedKeyframes === 0
    && keyframeMode === "all"
    && shotMaterials.every((shot) => isShotKfExplicitlyCleared(shot.shotId));
  const step4Skipped =
    shotMaterials.length > 0
    && totalPlannedKeyframes === 0
    && (keyframeMode !== "all" || allShotsExplicitlySkipped);

  return {
    projectRoot,
    projectName: open.projectName,
    mode: open.mode,
    formatVersion: open.formatVersion,
    contentRootExists: open.contentRootExists,
    logline,
    currentStep,
    overviewTables:
      tree === null
        ? {}
        : {
            shotOverview: await entryFor(projectRoot, tree.shotOverviewRelPath),
            storyboardOverview: await entryFor(projectRoot, tree.storyboardOverviewRelPath),
          },
    concept: { kernel: kernelEntry, script: scriptEntry },
    settings: {
      characters: charactersEntry,
      scenes: scenesEntry,
      overview: settingsOverviewEntry,
      documents: settingDocumentEntries,
    },
    scenes: sceneNodes,
    shots: shotMaterials,
    media: {
      assets,
      byShot,
      all: summarizeAssets(assets),
      identityConflicts: materialIndex.identityConflicts,
    },
    libtv,
    issues,
    warnings,
    pendingProposals: pendingScan.paths,
    pendingProposalSummaries: pendingScan.summaries,
    workflowProfile,
    keyframeMode,
    step4Skipped,
    openedAt: new Date().toISOString(),
  };
}

/* ------------------------------ 内容树模式细节 ------------------------------ */

/** 组内镜头行的装配：树上只带展示名与待处理数，重材料仍走逐镜头上下文。 */
type ShotNodeInfo = { displayName?: string; pendingCount: number };

function shotNodeOf(shotId: string, infoById: Map<string, ShotNodeInfo>): GroupShotNode {
  const info = infoById.get(shotId);
  return { shotId, displayName: info?.displayName, pendingCount: info?.pendingCount ?? 0 };
}

async function buildTreeSceneNodes(projectRoot: string, tree: ContentTree, shotInfoById: Map<string, ShotNodeInfo>): Promise<SceneNode[]> {
  const sceneNodes: SceneNode[] = [];
  for (const scene of tree.scenes) {
    const groupNodes: GroupNode[] = [];
    for (const group of scene.groups) {
      groupNodes.push({
        groupId: group.groupId,
        overviewRelPath: group.overviewRelPath,
        overviewName: await readOverviewName(projectRoot, group.overviewRelPath),
        shots: group.shots.map((shot) => shotNodeOf(shot.shotId, shotInfoById)),
      });
    }
    sceneNodes.push({
      sceneId: scene.sceneId,
      directoryRelPath: scene.directoryRelPath,
      overviewRelPath: scene.overviewRelPath,
      overviewName: await readOverviewName(projectRoot, scene.overviewRelPath),
      groups: groupNodes,
    });
  }
  return sceneNodes;
}

function buildTreeShotMaterial(
  shot: ContentTreeShot,
  graphShot: ShotGraphShot | undefined,
  materialIndex: MaterialIndex,
  media: MediaStatusSummary | undefined,
  scriptEntry: MaterialFileEntry,
  charactersEntry: MaterialFileEntry,
  scenesEntry: MaterialFileEntry,
  skipKeyframes = false,
): ShotMaterial {
  const keyframeIds = shot.storyboards.flatMap((storyboard) => storyboard.document.keyframes.map((keyframe) => keyframe.id));

  // 待人工处理事项：与总表「本轮待看事项」列同口径（content-assemble.ts:246-256 pendingHints），
  // 再追加媒体四态里「等你看 / 改过了需要重看」的具体条目。
  const pending: string[] = [];
  if (shot.storyboards.length === 0) pending.push("还没有分镜");
  if (shot.assembly.text === null || shot.assembly.text.length === 0) pending.push("整镜正文未拼装");
  if (keyframeIds.length === 0) {
    if (!skipKeyframes) pending.push("没有关键帧");
  } else if (keyframeIds.some((id) => primaryStateText(materialIndex, "keyframe", shot.shotId, id) !== SELECTED_LABEL)) {
    pending.push("关键帧待选定");
  }
  if (primaryStateText(materialIndex, "video", shot.shotId, "视频") !== SELECTED_LABEL) pending.push("视频待选定");
  if (shot.document.displayName === null || shot.document.displayName.length === 0) pending.push("缺展示名");
  if (media !== undefined) pending.push(...media.pending);

  return {
    shotId: shot.shotId,
    sceneId: shot.sceneId,
    groupId: shot.groupId,
    displayName: shot.document.displayName ?? undefined,
    targetDuration: shot.document.targetDuration ?? undefined,
    summaryRelPath: shot.relPath,
    script: scriptEntry,
    settings: { characters: charactersEntry, scenes: scenesEntry },
    storyboards: shot.storyboards.map((storyboard) => ({
      id: storyboard.document.storyboardId,
      relPath: storyboard.relPath,
      number: storyboard.document.storyboardNumber,
      title: storyboard.document.displayName ?? undefined,
      shotSize: storyboard.document.shotSize ?? undefined,
      body: storyboard.document.bodySection,
      keyframeIds: storyboard.document.keyframes.map((keyframe) => keyframe.id),
      videoPrompt: storyboard.document.videoPromptSegment,
    })),
    assembledVideoPrompt: shot.assembly.text,
    imagePromptFiles: graphShot === undefined ? [] : graphShot.imagePrompts.map((file) => file.relPath),
    videoPromptFile: graphShot?.videoPrompt?.relPath ?? null,
    referenceAssets: shotReferenceAssets(shot).map((asset) => ({ token: asset.token, name: asset.name, kind: asset.kind })),
    media: media ?? EMPTY_MEDIA,
    pending,
  };
}

/* ------------------------------ 通用工具 ------------------------------ */

/** 待确认提案扫描结果：路径清单（凡 .proposal.json 文件即入列）+ 概要（仅能解析的文件）。 */
interface PendingProposalScan {
  paths: string[];
  summaries: Array<{ id: string; status: string; summary: string }>;
}

/**
 * 待确认修改提案：扫描 .cranefilm/proposals/pending/ 下的 *.proposal.json（E4 二轮口径）。
 * 目录不存在返回空（没有提案是正常态，不是错误）；概要取 requirements.newGoal，
 * JSON 解析失败或字段缺失的文件跳过概要（路径清单仍保留，界面可见异常文件）。
 */
async function listPendingProposals(projectRoot: string): Promise<PendingProposalScan> {
  const dirAbs = path.join(projectRoot, AVW_PROPOSALS_PENDING_REL_DIR);
  let entries: Dirent[];
  try {
    entries = await readdir(dirAbs, { withFileTypes: true });
  } catch {
    return { paths: [], summaries: [] };
  }
  const paths: string[] = [];
  const summaries: PendingProposalScan["summaries"] = [];
  for (const entry of entries) {
    if (entry.isFile() === false || entry.name.toLowerCase().endsWith(".proposal.json") === false) continue;
    paths.push(path.posix.join(AVW_PROPOSALS_PENDING_REL_DIR, entry.name));
    const content = await readTextFileOrNull(path.join(dirAbs, entry.name));
    if (content === null) continue;
    try {
      const parsed = JSON.parse(content) as { id?: unknown; status?: unknown; requirements?: { newGoal?: unknown } };
      if (typeof parsed.id !== "string" || typeof parsed.status !== "string") continue;
      summaries.push({
        id: parsed.id,
        status: parsed.status,
        summary: typeof parsed.requirements?.newGoal === "string" ? parsed.requirements.newGoal : "",
      });
    } catch {
      // 坏文件：只保留路径清单，不进概要。
    }
  }
  paths.sort();
  summaries.sort((left, right) => left.id.localeCompare(right.id));
  return { paths, summaries };
}
