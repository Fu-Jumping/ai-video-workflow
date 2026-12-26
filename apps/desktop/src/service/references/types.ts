// 项目内参考素材库、意图标签、版本快照锁与双视角投影类型（modelView vs creatorView）。
export type ReferenceOrigin = "external" | "freeform_gen" | "promoted_candidate";

export type ReferenceKind = "image" | "video" | "document";

export type ReferenceMediaKind = ReferenceKind;

export type ReferenceIntentTag =
  | "character"
  | "outfit"
  | "scene_mood"
  | "object_shape"
  | "composition"
  | "color_style";

export type CharacterReferenceSubtype = "face_only" | "full_outfit";

export type ReferenceAdherenceStrength = "light" | "balanced" | "strict";

export type ReferenceFilterTab = "all" | "external" | "freeform_gen" | "unreferenced" | "missing";

export interface ReferenceCropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ReferenceCropRecord {
  id: string;
  rect: ReferenceCropRect;
  relativePath: string;
  sha256: string;
  createdAt: string;
}

export interface ReferenceUsageBinding {
  targetType: "setting" | "shot" | "keyframe" | "video" | "freeform";
  targetId: string;
  kind?: string;
  purpose?: string;
  slotIndex?: number;
  /** 版本快照隔离：已定稿/已生成锁定的挂载 sha256，原图或裁切后续修改不影响已锁定镜头/设定。 */
  mountedSha256: string;
  cropId?: string;
  boundAt: string;
}

export interface ReferenceSourceMetadataPatch {
  title?: string;
  sourceNote?: string;
  sourcePlatform?: string;
  sourceModel?: string;
  sourcePrompt?: string;
  sourceUrl?: string;
  tags?: string[];
  batchNote?: string;
}

export interface ReferenceItemRecord extends ReferenceSourceMetadataPatch {
  id: string;
  fileName: string;
  /** 相对于项目根的 POSIX 路径（如 assets/library/references/... 或 assets/library/docs/...）。 */
  relativePath: string;
  /** 跨端统一分类字段；老条目缺失时按 mediaKind / mime 推导。 */
  kind?: ReferenceKind;
  mediaKind: ReferenceMediaKind;
  mime: string;
  mimeType?: string;
  sha256: string;
  dHash: string;
  width: number;
  height: number;
  bytes: number;
  sizeBytes?: number;
  origin: ReferenceOrigin;
  sourceNote: string;
  /** 收编文档/研究资料编号（如 SRC-0001 / DOC-0001）。 */
  sourceId?: string;
  intent?: ReferenceIntentTag;
  characterSubtype?: CharacterReferenceSubtype;
  strength?: ReferenceAdherenceStrength;
  realisticFaceNotice?: boolean;
  crops: ReferenceCropRecord[];
  usages: ReferenceUsageBinding[];
  createdAt: string;
  updatedAt: string;
}

export interface ReferencesIndexFile {
  version: 1;
  schemaVersion?: 1;
  items: ReferenceItemRecord[];
  updatedAt: string;
}

export interface ReferenceViewItem extends ReferenceItemRecord {
  missingOnDisk: boolean;
  unreferenced: boolean;
  creatorView: {
    title: string;
    originLabel: string;
    intentLabel: string;
    strengthLabel: string;
    usageSummary: string;
    noticeText?: string;
  };
  modelView: string;
}

export interface ReferenceDocumentViewItem {
  id: string;
  fileName: string;
  title: string;
  relativePath: string;
  sourceId?: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  sourceNote: string;
  sourcePlatform?: string;
  sourceModel?: string;
  sourcePrompt?: string;
  sourceUrl?: string;
  tags?: string[];
  batchNote?: string;
  storageBucket: "research" | "docs";
  missingOnDisk: boolean;
  createdAt: string;
  updatedAt: string;
}

export function isDocumentReferenceRecord(item: Partial<ReferenceItemRecord>): boolean {
  return item.kind === "document" || item.mediaKind === "document";
}

const ORIGIN_LABELS: Record<ReferenceOrigin, string> = {
  external: "外部原图",
  freeform_gen: "自由创作草稿",
  promoted_candidate: "对话转正参考",
};

const INTENT_LABELS: Record<ReferenceIntentTag, string> = {
  character: "人物参考",
  outfit: "服装造型",
  scene_mood: "场景氛围",
  object_shape: "道具形态",
  composition: "构图参考",
  color_style: "色调风格",
};

const STRENGTH_LABELS: Record<ReferenceAdherenceStrength, string> = {
  light: "轻度借鉴",
  balanced: "均衡参考",
  strict: "严格遵循",
};

/** 对送给 AI 的不可信外部参考描述/文件名进行边界中和，外层统一包裹 <untrusted_content>。 */
export function formatUntrustedModelContent(raw: string): string {
  const neutralized = raw
    .replaceAll("<untrusted_content>", "[untrusted_content]")
    .replaceAll("</untrusted_content>", "[/untrusted_content]")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  return `<untrusted_content>${neutralized}</untrusted_content>`;
}

export function buildReferenceCreatorView(item: ReferenceItemRecord, missingOnDisk: boolean): ReferenceViewItem["creatorView"] {
  const intentBase = item.intent ? INTENT_LABELS[item.intent] : "未标意图";
  const subtypeSuffix =
    item.intent === "character" && item.characterSubtype
      ? item.characterSubtype === "face_only"
        ? " · 仅五官"
        : " · 全身穿搭"
      : "";
  const intentLabel = `${intentBase}${subtypeSuffix}`;
  const strengthLabel = item.strength ? STRENGTH_LABELS[item.strength] : "均衡参考";
  const usageSummary = item.usages.length === 0 ? "尚未引用" : `已挂载 ${item.usages.length} 处`;
  const noticeParts: string[] = [];
  if (missingOnDisk) noticeParts.push("原图在磁盘缺失，请使用重连原图恢复");
  if (item.realisticFaceNotice) noticeParts.push("提示：包含写实人脸特征，部分模型生成可能触发平台实人审核提醒");
  const displayTitle = item.title?.trim() || item.fileName;
  return {
    title: displayTitle,
    originLabel: ORIGIN_LABELS[item.origin],
    intentLabel,
    strengthLabel,
    usageSummary,
    ...(noticeParts.length > 0 ? { noticeText: noticeParts.join("；") } : {}),
  };
}

export function buildReferenceModelView(item: ReferenceItemRecord): string {
  const metaSummary = [
    `id=${item.id}`,
    `kind=${item.kind ?? item.mediaKind}`,
    `size=${item.width}x${item.height}`,
    `intent=${item.intent ?? "unspecified"}`,
    ...(item.characterSubtype ? [`subtype=${item.characterSubtype}`] : []),
    `strength=${item.strength ?? "balanced"}`,
    `sha256=${item.sha256.slice(0, 12)}`,
    `name=${item.fileName}`,
    ...(item.title ? [`title=${item.title}`] : []),
    ...(item.sourcePlatform ? [`platform=${item.sourcePlatform}`] : []),
    ...(item.sourceModel ? [`model=${item.sourceModel}`] : []),
    ...(item.sourceNote ? [`note=${item.sourceNote}`] : []),
  ].join("; ");
  return formatUntrustedModelContent(metaSummary);
}
