// E1 —— ProjectDataSource 的 CLI lib 真实实现（快照式）。
// 打开时经 openProject（只读校验 + 格式探测）与 buildProjectSnapshot（聚合读取）预读成内存快照，
// 三个同步方法（getOverview / getShotContext / getMediaStatus）全部从快照出数——
// 接口保持同步签名以兼容现有 ProjectDataSource 契约与 foldDataSourceError（read-tools.ts:108）；
// 磁盘内容变化后调 rebuild() 重建快照（仍是纯读取、零写入）。
// 本步不接线：不改动 createSampleDataSource 的使用处，不进入 assembleToolSet。
import {
  ShotNotFoundError,
  type MediaStatus,
  type ProjectDataSource,
  type ProjectOverview,
  type ShotContext,
} from "./read-types.js";
import { openProject } from "./open-project.js";
import {
  buildProjectSnapshot,
  emptyMediaSummary,
  type MediaAssetView,
  type MediaAssetsView,
  type MediaStatusSummary,
  type ProjectSnapshot,
  type ShotMaterial,
} from "./read-model.js";
import { canonicalMediaObjectId } from "ai-video-workflow/lib/media-records";

/** 投影进 ShotContext 的文本字段上限，避免把整篇分镜/拼装正文塞给单次工具调用。 */
const SHOT_CONTEXT_MAX_CHARS = 500;

/** 同步数据源 + 快照访问与重建（打开/重建是异步的，读取是同步的）。 */
export interface CliProjectDataSource extends ProjectDataSource {
  /** 当前快照（每次 rebuild 后整体替换）。 */
  readonly snapshot: ProjectSnapshot;
  /** 重新打开并重建快照；打开失败的错误码语义与 openProject 一致。 */
  rebuild(): Promise<void>;
  /** 单镜头媒体候选清单（E9，材料页媒体状态区数据源）：镜头不存在抛 ShotNotFoundError。 */
  getMediaAssets(shotId: string): MediaAssetsView;
}

function truncate(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : text.slice(0, maxChars) + "…";
}

/**
 * 单镜头材料 → E0 ShotContext 投影：
 * - scene：场总览展示名（缺省回退场编号）；
 * - description：镜头展示名（与总表「内容」列同源）；
 * - storyboard：各分镜「编号：景别与拍法」拼接。
 */
function shotContextOf(snapshot: ProjectSnapshot, material: ShotMaterial): ShotContext {
  const index = snapshot.shots.findIndex((shot) => shot.shotId === material.shotId);
  const sceneNode =
    material.sceneId === undefined
      ? undefined
      : snapshot.scenes.find((scene) => scene.sceneId === material.sceneId);
  const scene = sceneNode?.overviewName ?? sceneNode?.sceneId ?? material.sceneId ?? "";

  const description = truncate(material.displayName ?? "", SHOT_CONTEXT_MAX_CHARS);
  const storyboard = material.storyboards
    .map((sb) => [sb.id, sb.shotSize].filter((part) => part !== undefined && part.length > 0).join("："))
    .filter((line) => line.length > 0)
    .join("；");

  return {
    shotId: material.shotId,
    scene,
    description,
    storyboard: truncate(storyboard, SHOT_CONTEXT_MAX_CHARS),
    prevShotId: index > 0 ? snapshot.shots[index - 1]!.shotId : undefined,
    nextShotId: index >= 0 && index < snapshot.shots.length - 1 ? snapshot.shots[index + 1]!.shotId : undefined,
  };
}

/** 查询媒体状态：按镜头取快照汇总；镜头存在但没有素材记录是正常态（全零，不是错误）。 */
function mediaStatusOf(snapshot: ProjectSnapshot, query: { shotId?: string }): MediaStatus {
  // 按镜头分组汇总（界面线扩展）：全局查询带全部镜头，单镜头查询只带该镜头。
  if (query.shotId === undefined) {
    const byShot = [...snapshot.media.byShot.entries()].map(([shotId, summary]) => ({ shotId, ...summary }));
    return { shotId: undefined, ...snapshot.media.all, byShot };
  }
  const canonical = canonicalMediaObjectId(query.shotId);
  const scopedSummaries = filterEntries(snapshot.media.byShot.entries(), canonical);
  const byShot = scopedSummaries.map(([shotId, summary]) => ({ shotId, ...summary }));
  const scoped = snapshot.media.byShot.get(canonical);
  if (scoped === undefined) {
    if (!snapshot.shots.some((shot) => canonicalMediaObjectId(shot.shotId) === canonical)) {
      throw new ShotNotFoundError(query.shotId);
    }
    return { shotId: query.shotId, totalAssets: 0, readyAssets: 0, pending: [], byShot };
  }
  return { shotId: query.shotId, totalAssets: scoped.totalAssets, readyAssets: scoped.readyAssets, pending: [...scoped.pending], byShot };
}

/** Map.entries 过滤出指定键（保持稳定排序辅助）。 */
function filterEntries<K, V>(entries: Iterable<[K, V]>, key: K): Array<[K, V]> {
  return [...entries].filter(([candidate]) => candidate === key);
}

/** 单镜头媒体候选清单：快照资产按镜头作用域过滤 + 该镜头汇总（镜头没有素材是正常态，全零）。 */
function mediaAssetsOf(snapshot: ProjectSnapshot, shotId: string): MediaAssetsView {
  if (!snapshot.shots.some((shot) => shot.shotId === shotId)) {
    throw new ShotNotFoundError(shotId);
  }
  const canonical = canonicalMediaObjectId(shotId);
  const assets: MediaAssetView[] = snapshot.media.assets.filter((asset) => asset.relatedShotId === canonical);
  const media: MediaStatusSummary = snapshot.media.byShot.get(canonical) ?? emptyMediaSummary();
  return { shotId, assets, media };
}

/**
 * 创建基于 CLI lib 的真实数据源。打开失败（路径不存在 / 格式不识别 / 版本不匹配 / 步骤目录缺失）
 * 抛 ProjectOpenError（code + message + hint），由接线层折叠成结构化错误；本函数不吞错。
 */
export async function createCliProjectDataSource(projectPath: string): Promise<CliProjectDataSource> {
  const open = await openProject(projectPath);
  let snapshot = await buildProjectSnapshot(open);

  return {
    get snapshot(): ProjectSnapshot {
      return snapshot;
    },
    getOverview(): ProjectOverview {
      return {
        projectName: snapshot.projectName,
        logline: snapshot.logline,
        currentStep: snapshot.currentStep,
        shotCount: snapshot.shots.length,
        // 界面线扩展（2026-10-27 拍板选项1）：结构性问题/软警告/待确认提案/LibTV 状态随概览下发。
        issues: snapshot.issues,
        warnings: snapshot.warnings,
        pendingProposals: snapshot.pendingProposals,
        pendingProposalSummaries: snapshot.pendingProposalSummaries,
        libtv: snapshot.libtv,
        ...(snapshot.workflowProfile !== undefined ? { workflowProfile: snapshot.workflowProfile } : {}),
        ...(snapshot.keyframeMode !== undefined ? { keyframeMode: snapshot.keyframeMode } : {}),
        ...(snapshot.step4Skipped !== undefined ? { step4Skipped: snapshot.step4Skipped } : {}),
      };
    },
    getShotContext(shotId: string): ShotContext {
      const material = snapshot.shots.find((shot) => shot.shotId === shotId);
      if (material === undefined) {
        throw new ShotNotFoundError(shotId);
      }
      return shotContextOf(snapshot, material);
    },
    getMediaStatus(query: { shotId?: string }): MediaStatus {
      return mediaStatusOf(snapshot, query);
    },
    getMediaAssets(shotId: string): MediaAssetsView {
      return mediaAssetsOf(snapshot, shotId);
    },
    async rebuild(): Promise<void> {
      const reopened = await openProject(projectPath);
      snapshot = await buildProjectSnapshot(reopened);
    },
  };
}
