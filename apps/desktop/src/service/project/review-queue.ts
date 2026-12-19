// 桌面 V1 审核屏 —— 全项目待审汇总读取面（GET /api/review/queue）。
// 两块数据一次出全：
// 1. 待确认提案（与 GET /api/proposals?status=pending 同一条目形状，同一文件提案仓读取）；
// 2. 镜头生成内容对照数据：按镜头聚合 shot 作用域媒体（关键帧/视频）的全部候选，
//    附每条候选的本地文件绝对路径（界面拼 file:// 地址做并排对照）与四态标签。
// D26：全部记录主候选通过同源真实哈希审核且无重看事实，镜头才 reviewed=true。
// 约束：纯只读零写入；单条记录读取失败不阻断整体（折叠为该镜头缺该记录），坏数据如实可见。
import {
  canonicalMediaObjectId,
  mediaIdentityCanonicalKey,
  mediaPurposeDisplayName,
  type MediaCandidateRecord,
  type MediaRecord,
} from "ai-video-workflow/lib/media-records";
import { primaryMediaCandidate } from "ai-video-workflow/lib/media-human-state";
import { loadMaterialIndex } from "ai-video-workflow/lib/content-assemble";

import { candidateFileInfo, mediaAssetViewOf, type MediaAssetView, type SceneNode, type ShotMaterial } from "./read-model.js";
import type { ProposalRecord } from "../persist/proposal-store.js";
import { readMediaReviewStore, type MediaReviewRead } from "../persist/media-review-store.js";
import { countPendingExternalReviewBatches } from "./external-review-service.js";
import { candidateNeedsStructureRecheck, pendingStructureRechecks, type StructurePendingMap } from "./structure-recheck.js";

/** 对照用候选视图：E9 资产视图字段 + 本地文件绝对路径（fileFound=true 时必有）。 */
export interface ReviewCandidateView extends MediaAssetView {
  /** 候选文件当前落点（outputs/ 优先，回退 assets/library/）；文件读不到时缺省。 */
  absolutePath?: string;
}

/** 同一素材身份下的全部候选（审核屏对照的「一组」）。 */
export interface ReviewMediaRecordView {
  identityKey: string;
  categoryLabel: string;
  /** 人读用途名（关键帧统一「关键帧 01」写法）。 */
  purposeLabel: string;
  displayName: string;
  /** 该记录当前主候选；预选本身不能证明已审。 */
  selected: { version: number; candidate: number; fileName: string } | null;
  assets: ReviewCandidateView[];
}

/** 一个镜头的对照聚合：全部 shot 作用域媒体记录 + reviewed 派生标志与场/组导航信息。 */
export interface ReviewShotEntry {
  shotId: string;
  displayName?: string;
  sceneId?: string;
  groupId?: string;
  sceneName?: string;
  groupName?: string;
  /** 全部记录当前主候选的统一审核态为 accepted。 */
  reviewed: boolean;
  records: ReviewMediaRecordView[];
}

/** GET /api/review/queue 的返回：待确认提案 + 镜头对照聚合。 */
export interface ReviewQueueView {
  derivedAt: string;
  warnings?: string[];
  /** 待处理审核条目总数（M1 为 proposals.length；M2 起含外部推送批）。 */
  totalPendingCount?: number;
  /** 待确认提案条目（与 /api/proposals?status=pending 的条目同形）。 */
  proposals: Array<{
    id: string;
    status: ProposalRecord["status"];
    version: number;
    flags: string[];
    createdAt: string;
    updatedAt: string;
    newGoal: string;
    targetCount: number;
    shotIds?: string[];
  }>;
  /** 有 shot 作用域媒体的镜头（待审与已审都在列，界面按 reviewed 分区）。 */
  shots: ReviewShotEntry[];
}

/** 从镜头作用域记录 + 候选文件现状构建一条候选视图（复用 E9 的统一构造，追加 absolutePath）。 */
async function candidateViewOf(
  projectRoot: string,
  record: MediaRecord,
  candidate: MediaCandidateRecord,
  review: MediaReviewRead,
  structurePending: StructurePendingMap,
): Promise<ReviewCandidateView> {
  const info = await candidateFileInfo(projectRoot, record, candidate);
  const view = mediaAssetViewOf(record, candidate, info.sha256, review, candidateNeedsStructureRecheck(structurePending, record, candidate));
  return {
    ...view,
    ...(info.absolutePath === undefined ? {} : { absolutePath: info.absolutePath }),
  };
}

/** 镜头在场/组结构里的位置信息（分组导航用）。 */
export interface ReviewShotLocation {
  sceneId?: string;
  groupId?: string;
  sceneName?: string;
  groupName?: string;
}

/** 镜头信息（展示名与场/组归属）查询表：来自打开快照的树与镜头材料聚合。 */
export interface ReviewShotDirectory {
  /** canonical shotId → 展示名（缺省由界面回退 shotId）。 */
  displayNameById: Map<string, string>;
  /** canonical shotId → 场/组 id 与名。 */
  locationById: Map<string, ReviewShotLocation>;
}

/** 由打开快照的场树与镜头材料聚合出镜头信息查询表（审核屏分组导航用）。 */
export function reviewShotDirectoryOf(scenes: SceneNode[], shots: ShotMaterial[]): ReviewShotDirectory {
  const displayNameById = new Map<string, string>();
  const locationById = new Map<string, ReviewShotLocation>();
  const sceneNameById = new Map<string, string | undefined>();
  const groupNameByKey = new Map<string, string | undefined>();
  for (const scene of scenes) {
    sceneNameById.set(scene.sceneId, scene.overviewName);
    for (const group of scene.groups) {
      groupNameByKey.set(`${scene.sceneId}/${group.groupId}`, group.overviewName);
      for (const shot of group.shots) {
        locationById.set(shot.shotId, {
          sceneId: scene.sceneId,
          groupId: group.groupId,
          sceneName: scene.overviewName,
          groupName: group.overviewName,
        });
        if (shot.displayName !== undefined) displayNameById.set(shot.shotId, shot.displayName);
      }
    }
  }
  for (const shot of shots) {
    if (shot.displayName !== undefined) displayNameById.set(shot.shotId, shot.displayName);
    if (locationById.has(shot.shotId) === false) {
      locationById.set(shot.shotId, {
        ...(shot.sceneId === undefined ? {} : { sceneId: shot.sceneId }),
        ...(shot.groupId === undefined ? {} : { groupId: shot.groupId }),
        ...(shot.sceneId === undefined ? {} : { sceneName: sceneNameById.get(shot.sceneId) }),
        ...(shot.sceneId === undefined || shot.groupId === undefined
          ? {}
          : { groupName: groupNameByKey.get(`${shot.sceneId}/${shot.groupId}`) }),
      });
    }
  }
  return { displayNameById, locationById };
}

/**
 * 构建全项目待审汇总视图。逐记录容错：某条素材记录解析失败只跳过该记录，不阻断整份汇总。
 * proposals 由调用方注入（会话层持提案仓，读同一批 待确认/ 文件）。
 */
export async function buildReviewQueueView(input: {
  projectRoot: string;
  listPendingProposals: () => Promise<ProposalRecord[]>;
  directory: ReviewShotDirectory;
}): Promise<ReviewQueueView> {
  const { projectRoot, directory } = input;

  const proposalRecords = await input.listPendingProposals();
  const proposals = proposalRecords.map((record) => ({
    id: record.id,
    status: record.status,
    version: record.version,
    flags: record.flags,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    newGoal: record.requirements.newGoal,
    targetCount: record.targets.length,
    ...(record.shotIds === undefined ? {} : { shotIds: record.shotIds }),
  }));

  const index = await loadMaterialIndex(projectRoot);
  const review = await readMediaReviewStore(projectRoot);
  const structurePending = await pendingStructureRechecks(projectRoot, index);
  const shotsById = new Map<string, ReviewShotEntry>();
  for (const record of index.records.values()) {
    // 只聚合 shot 作用域媒体（关键帧/视频）：对照以镜头为单位（拍板十一条）；
    // 角色/场景/道具/风格是项目级素材，不在镜头对照范围。
    const category = record.identity.category;
    if (category !== "keyframe" && category !== "video") continue;
    if (record.candidates.length === 0) continue;
    const shotId = canonicalMediaObjectId(record.identity.objectId);
    let entry = shotsById.get(shotId);
    if (entry === undefined) {
      const location = directory.locationById.get(shotId);
      const displayName = directory.displayNameById.get(shotId);
      entry = {
        shotId,
        ...(displayName === undefined ? {} : { displayName }),
        ...(location ?? {}),
        reviewed: true,
        records: [],
      };
      shotsById.set(shotId, entry);
    }
    const assets: ReviewCandidateView[] = [];
    for (const candidate of record.candidates) {
      assets.push(await candidateViewOf(projectRoot, record, candidate, review, structurePending));
    }
    const selectedCandidate = primaryMediaCandidate(record) ?? null;
    entry.records.push({
      identityKey: mediaIdentityCanonicalKey(record.identity),
      categoryLabel: assets[0]?.categoryLabel ?? "",
      purposeLabel: mediaPurposeDisplayName(category, record.identity.purpose),
      displayName: record.displayName,
      selected:
        selectedCandidate === null
          ? null
          : { version: selectedCandidate.version, candidate: selectedCandidate.candidate, fileName: selectedCandidate.fileName },
      assets,
    });
    const selectedView = selectedCandidate === null ? undefined : assets.find((asset) => asset.version === selectedCandidate.version && asset.candidate === selectedCandidate.candidate && asset.fileName === selectedCandidate.fileName);
    if (selectedView?.humanState !== "accepted") entry.reviewed = false;
  }

  const shots = [...shotsById.values()].sort((left, right) => left.shotId.localeCompare(right.shotId));
  const externalPendingCount = await countPendingExternalReviewBatches(projectRoot);
  return {
    derivedAt: new Date().toISOString(),
    totalPendingCount: proposals.length + externalPendingCount,
    proposals,
    shots,
    ...(review.status === "invalid" ? { warnings: [review.warning] } : {}),
  };
}
