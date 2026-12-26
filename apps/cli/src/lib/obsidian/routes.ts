import crypto from "node:crypto";
import path from "node:path";

/**
 * Canonical relative paths for the generated Obsidian viewing layer.
 *
 * Keep these values vault-relative and POSIX-style. Source Step files remain
 * the project fact source; these routes only describe their generated views.
 */
export const startReviewDirectory = "00_开始审阅";
export const stageReviewDirectory = "01_阶段审核";
export const shotLookupDirectory = "02_按镜头联查";
export const reviewToolsDirectory = "03_审阅工具";
export const userNotesDirectory = "04_个人笔记";
export const mediaReviewDirectory = "05_素材审阅";

export const stepDisplayDirectories: Readonly<Record<number, string>> = Object.freeze({
  0: "00_前期研究",
  1: "01_概念策划",
  2: "02_世界设定",
  3: "03_分镜与镜头",
  4: "04_关键帧生成",
  5: "05_视频生成",
  6: "06_执行计划",
  7: "07_发布物料"
});

export function stepDisplayDirectory(step: number): string {
  return stepDisplayDirectories[step] ?? `步骤${step}`;
}

export function stageReviewPath(step: number): string {
  return `${stageReviewDirectory}/${stepDisplayDirectory(step)}`;
}

export function stageReviewHubPath(step: number): string {
  return `${stageReviewPath(step)}/00_阶段审核.md`;
}

export const stageReviewOverviewPath = `${stageReviewDirectory}/00_阶段总览.md`;

export function singleShotPagePath(shotId: string): string {
  return `${shotLookupDirectory}/单镜头/${shotId}.md`;
}

export function shotGroupPagePath(groupId: string): string {
  return `${shotLookupDirectory}/镜头组/${groupId}.md`;
}

export function shotReviewCanvasPath(shotId: string): string {
  return `${shotLookupDirectory}/逐镜头审阅画布/${shotId}.canvas`;
}

export const shotLookupIndexPath = `${shotLookupDirectory}/00_镜头联查.md`;

// 内容树（03_分镜与镜头/）在观看层里的入口：内容树是分层目录，按场／镜头组／镜头／分镜投影，
// 让「这个镜头有几段分镜」可以直接点开看。
export const contentTreeDirectory = `${shotLookupDirectory}/内容树`;
export const contentTreeIndexPath = `${shotLookupDirectory}/00_内容树.md`;
export const contentSceneDirectory = `${contentTreeDirectory}/场`;
export const contentStoryboardDirectory = `${contentTreeDirectory}/分镜`;

export function contentScenePagePath(sceneId: string): string {
  return `${contentSceneDirectory}/${sceneId}.md`;
}

// 分镜身份在镜头内唯一（每个镜头都有自己的 分镜-01），所以路径按镜头分目录，避免不同镜头的
// storyboard-01 撞到同一个 vault 文件。
export function contentStoryboardPagePath(shotId: string, storyboardId: string): string {
  return `${contentStoryboardDirectory}/${shotId}/${storyboardId}.md`;
}

export const reviewToolsDashboardDirectory = `${reviewToolsDirectory}/数据看板`;
export const globalCanvasDirectory = `${reviewToolsDirectory}/全局画布`;
export const collaborationTemplatesDirectory = `${reviewToolsDirectory}/协作模板`;
export const shotReviewNotesDirectory = `${userNotesDirectory}/镜头审阅`;

export const projectHomePath = `${startReviewDirectory}/00_项目首页.md`;
export const reviewOverviewPath = `${startReviewDirectory}/01_审阅总览.md`;
export const projectionInfoPath = `${startReviewDirectory}/02_观看层说明.md`;
export const productionBoardPath = `${reviewToolsDirectory}/00_制作看板.md`;
export const agentHandoffPath = `${reviewToolsDirectory}/01_智能体交接.md`;
export const workflowBasePath = `${reviewToolsDashboardDirectory}/流程文件.base`;
export const shotBasePath = `${reviewToolsDashboardDirectory}/镜头.base`;
export const productionStatusBasePath = `${reviewToolsDashboardDirectory}/制作状态.base`;
export const reviewMapCanvasPath = `${globalCanvasDirectory}/审阅地图.canvas`;
export const workflowCanvasPath = `${globalCanvasDirectory}/流程图.canvas`;
export const shotPipelineCanvasPath = `${globalCanvasDirectory}/镜头流水线.canvas`;
export const communityPluginRecipesPath = `${collaborationTemplatesDirectory}/社区插件配方.md`;

export function shotReviewNotePath(shotId: string): string {
  return `${shotReviewNotesDirectory}/${shotId}.md`;
}

export const notesIndexPath = `${userNotesDirectory}/说明.md`;
export const notesIndexLink = notesIndexPath.slice(0, -3);

// 素材审阅（B3）：参考媒体与产出文件的独立查看器。每个素材一页，
// 与素材记录同构：身份键决定页面位置，展示名只影响标题。
export const mediaReviewIndexPath = `${mediaReviewDirectory}/00_素材总览.md`;
export const mediaReviewReferenceDirectory = `${mediaReviewDirectory}/参考素材`;
export const mediaReviewKeyframeDirectory = `${mediaReviewDirectory}/关键帧`;
export const mediaReviewVideoDirectory = `${mediaReviewDirectory}/视频`;

const referenceCategorySubdirectories: Readonly<Record<string, string>> = Object.freeze({
  character: "角色",
  scene: "场景",
  prop: "道具",
  style: "风格",
  transition: "衔接帧"
});

export function mediaReviewCategorySubpath(category: string): string {
  if (category === "keyframe") return "关键帧";
  if (category === "video") return "视频";
  const known = referenceCategorySubdirectories[category];
  if (known) {
    return `参考素材/${known}`;
  }
  return `参考素材/${sanitizeMediaRouteSegment(category || "未分类")}`;
}

export function mediaReviewCategoryDirectory(category: string): string {
  return `${mediaReviewDirectory}/${mediaReviewCategorySubpath(category)}`;
}

const WINDOWS_RESERVED_DEVICE_NAME = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])[ ]*(?:\.|$)/iu;

function sanitizeMediaRouteSegment(raw: string): string {
  const normalized = raw.replace(/\\/gu, "/").replace(/^[A-Za-z]:/u, "");
  const leaf = path.posix.basename(normalized);
  let cleaned = leaf
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/gu, "")
    .trim()
    .replace(/[. ]+$/u, "");
  let isFallback = false;
  if (!cleaned || cleaned === "." || cleaned === "..") {
    cleaned = "asset";
    isFallback = true;
  }
  const isReserved = WINDOWS_RESERVED_DEVICE_NAME.test(cleaned);
  if (isReserved) {
    cleaned = `_${cleaned}`;
  }
  if (isFallback || isReserved || cleaned !== raw) {
    const shortHash = crypto.createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 8);
    const ext = path.posix.extname(cleaned);
    const stem = ext ? cleaned.slice(0, -ext.length) : cleaned;
    return `${stem}-${shortHash}${ext}`;
  }
  return cleaned;
}

export function mediaReviewPagePath(category: string, objectId: string, purpose: string): string {
  return `${mediaReviewCategoryDirectory(category)}/${sanitizeMediaRouteSegment(objectId)}/${sanitizeMediaRouteSegment(purpose)}.md`;
}

// Naming aliases keep the route contract readable at call sites that refer
// to the top-level areas as entry, tools, or personal-notes directories.
export const entryDirectory = startReviewDirectory;
export const toolsDirectory = reviewToolsDirectory;
export const personalNotesDirectory = userNotesDirectory;
export const startReviewHomePath = projectHomePath;
export const startReviewOverviewPath = reviewOverviewPath;