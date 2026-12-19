export const PUBLISH_PLATFORM_IDS = [
  "douyin",
  "kuaishou",
  "channels",
  "xiaohongshu",
  "bilibili",
  "youtube",
] as const;

export type PublishPlatformId = (typeof PUBLISH_PLATFORM_IDS)[number];

export const COVER_RATIOS = ["16:9", "3:4", "4:3", "6:7"] as const;
export type CoverRatio = (typeof COVER_RATIOS)[number];

export interface SafeZoneGuide {
  label: string;
  topPct: number;
  bottomPct: number;
  leftPct: number;
  rightPct: number;
}

/** 弹窗预览用防挡参考线（仅传 UI 叠加渲染，绝不写入任何导出像素）。 */
export function getSafeZoneGuides(ratio: CoverRatio): SafeZoneGuide[] {
  if (ratio === "3:4") {
    return [
      { label: "小红书/抖音竖版底部互动遮挡区", topPct: 76, bottomPct: 100, leftPct: 0, rightPct: 100 },
      { label: "右侧点赞栏安全边距", topPct: 25, bottomPct: 80, leftPct: 84, rightPct: 100 },
    ];
  }
  return [
    { label: "播放进度条安全边距", topPct: 86, bottomPct: 100, leftPct: 0, rightPct: 100 },
    { label: "右上角角标安全区", topPct: 0, bottomPct: 16, leftPct: 78, rightPct: 100 },
  ];
}

export interface PublishPlatformMeta {
  id: PublishPlatformId;
  label: string;
  supportsMainTopic: boolean;
  /** hard = 平台硬限制会截断或失效；soft = 推荐运营标尺（只标黄提示不拦截）。 */
  rulerMode: "hard" | "soft";
}

export const PUBLISH_PLATFORM_META: Record<PublishPlatformId, PublishPlatformMeta> = {
  douyin: { id: "douyin", label: "抖音", supportsMainTopic: false, rulerMode: "soft" },
  kuaishou: { id: "kuaishou", label: "快手", supportsMainTopic: false, rulerMode: "soft" },
  channels: { id: "channels", label: "视频号", supportsMainTopic: false, rulerMode: "soft" },
  xiaohongshu: { id: "xiaohongshu", label: "小红书", supportsMainTopic: false, rulerMode: "soft" },
  bilibili: { id: "bilibili", label: "B 站", supportsMainTopic: true, rulerMode: "hard" },
  youtube: { id: "youtube", label: "YouTube", supportsMainTopic: false, rulerMode: "hard" },
};

export interface PublishPlatformCopy {
  enabled: boolean;
  title: string;
  titleCandidates: string[];
  body: string;
  /** B 站唯一主话题（<= 1）；其他平台留空。 */
  mainTopic: string;
  tags: string[];
  /** 仅快手生效：是否同步使用抖音文案。 */
  sameAsDouyin?: boolean;
}

export interface CoverCropRect {
  x: number;
  y: number;
  width: number;
  height: number;
  exportedRelPath: string | null;
  exportedWidth?: number;
  exportedHeight?: number;
  updatedAt: string | null;
}

export interface PublishCoverState {
  masterCoverRelPath: string | null;
  masterWidth: number | null;
  masterHeight: number | null;
  activeRatio: CoverRatio;
  crops: Record<CoverRatio, CoverCropRect>;
  coverTitles: {
    main: string;
    sub: string;
  };
}

export interface PublishBundle {
  schemaVersion: 1;
  updatedAt: string | null;
  platforms: Record<PublishPlatformId, PublishPlatformCopy>;
  cover: PublishCoverState;
}

export interface PlatformValidationNotice {
  level: "error" | "warning";
  code: string;
  field: "title" | "body" | "mainTopic" | "tags";
  message: string;
}

export interface PlatformMetrics {
  titleChars: number;
  bodyChars: number;
  bodyUtf8Bytes: number;
  tagCount: number;
  mainTopicCount: number;
  youtubeTotalHashtags: number;
  notices: PlatformValidationNotice[];
}

export function createEmptyPlatformCopy(id: PublishPlatformId, enabled = true): PublishPlatformCopy {
  return {
    enabled,
    title: "",
    titleCandidates: [],
    body: "",
    mainTopic: "",
    tags: [],
    ...(id === "kuaishou" ? { sameAsDouyin: false } : {}),
  };
}

export function createDefaultCoverState(): PublishCoverState {
  const emptyCrop = (): CoverCropRect => ({
    x: 0,
    y: 0,
    width: 1,
    height: 1,
    exportedRelPath: null,
    updatedAt: null,
  });
  return {
    masterCoverRelPath: null,
    masterWidth: null,
    masterHeight: null,
    activeRatio: "16:9",
    crops: {
      "16:9": emptyCrop(),
      "3:4": emptyCrop(),
      "4:3": emptyCrop(),
      "6:7": emptyCrop(),
    },
    coverTitles: { main: "", sub: "" },
  };
}

export function createEmptyPublishBundle(): PublishBundle {
  return {
    schemaVersion: 1,
    updatedAt: null,
    platforms: {
      douyin: createEmptyPlatformCopy("douyin", true),
      kuaishou: createEmptyPlatformCopy("kuaishou", false),
      channels: createEmptyPlatformCopy("channels", true),
      xiaohongshu: createEmptyPlatformCopy("xiaohongshu", true),
      bilibili: createEmptyPlatformCopy("bilibili", true),
      youtube: createEmptyPlatformCopy("youtube", false),
    },
    cover: createDefaultCoverState(),
  };
}

export function utf8Length(text: string): number {
  return Array.from(text).length;
}

export function extractHashtagCount(body: string, tags: string[]): number {
  const inlineMatches = body.match(/#[^\s#]+/gu) ?? [];
  const tagSet = new Set<string>(inlineMatches.map((item) => item.replace(/^#+/u, "").toLowerCase()));
  for (const tag of tags) {
    const clean = tag.trim().replace(/^#+/u, "").toLowerCase();
    if (clean.length > 0) tagSet.add(clean);
  }
  return tagSet.size;
}

export function countBilibiliMainTopics(mainTopic: string): number {
  const trimmed = mainTopic.trim();
  if (trimmed.length === 0) return 0;
  return trimmed.split(/[\s,，、;；]+/u).filter((part) => part.replace(/^#+/u, "").length > 0).length;
}

/** 计算单个平台的精确字数、话题/标签数量与黄/红灯提示。 */
export function evaluatePlatformMetrics(
  platformId: PublishPlatformId,
  copy: PublishPlatformCopy,
): PlatformMetrics {
  const titleChars = utf8Length(copy.title.trim());
  const bodyChars = utf8Length(copy.body.trim());
  const bodyUtf8Bytes = new TextEncoder().encode(copy.body.trim()).length;
  const cleanTags = copy.tags.map((t) => t.trim()).filter((t) => t.length > 0);
  const tagCount = cleanTags.length;
  const mainTopicCount = countBilibiliMainTopics(copy.mainTopic);
  const youtubeTotalHashtags = extractHashtagCount(copy.body, cleanTags);
  const notices: PlatformValidationNotice[] = [];

  if (platformId === "bilibili") {
    if (titleChars > 80) {
      notices.push({ level: "error", code: "bili-title-limit", field: "title", message: `B 站标题超出 80 字上限（当前 ${titleChars}/80）。` });
    }
    if (mainTopicCount > 1) {
      notices.push({
        level: "error",
        code: "bili-main-topic-limit",
        field: "mainTopic",
        message: `B 站主话题最多只能填 1 个（当前识别到 ${mainTopicCount} 个）；多余词请移入普通标签。`,
      });
    }
    if (tagCount > 10) {
      notices.push({
        level: "error",
        code: "bili-tags-limit",
        field: "tags",
        message: `B 站标签最多 10 个（当前 ${tagCount}/10）。`,
      });
    }
    if (bodyChars > 2000) {
      notices.push({ level: "error", code: "bili-body-limit", field: "body", message: `B 站简介超出 2000 字上限（当前 ${bodyChars}/2000）。` });
    }
  } else if (platformId === "youtube") {
    if (titleChars > 100) {
      notices.push({ level: "error", code: "yt-title-limit", field: "title", message: `YouTube 标题超出 100 字符上限（当前 ${titleChars}/100）。` });
    }
    if (bodyUtf8Bytes > 5000) {
      notices.push({
        level: "error",
        code: "yt-body-limit",
        field: "body",
        message: `YouTube 说明正文超出 5000 UTF-8 字节上限（当前 ${bodyUtf8Bytes}/5000 字节，${bodyChars} 字符）。`,
      });
    }
    if (youtubeTotalHashtags > 60) {
      notices.push({
        level: "error",
        code: "yt-hashtag-limit",
        field: "tags",
        message: `YouTube 全文及标签区 #话题 总数超过 60 个（当前 ${youtubeTotalHashtags}/60），超出将导致平台隐藏全部话题。`,
      });
    }
  } else {
    // 抖音 / 快手 / 视频号 / 小红书：软标尺黄灯提醒
    const titleSoft = platformId === "xiaohongshu" ? 20 : 30;
    const bodySoft = (platformId === "douyin" || platformId === "kuaishou") ? 300 : 1000;
    const tagSoft = (platformId === "douyin" || platformId === "kuaishou") ? 5 : 10;
    if (titleChars > titleSoft) {
      notices.push({
        level: "warning",
        code: "soft-title-ruler",
        field: "title",
        message: `建议标题控制在 ${titleSoft} 字以内避免列表折叠（当前 ${titleChars} 字）。`,
      });
    }
    if (bodyChars > bodySoft) {
      notices.push({
        level: "warning",
        code: "soft-body-ruler",
        field: "body",
        message: `建议正文控制在 ${bodySoft} 字以内以保持重点首屏可读（当前 ${bodyChars} 字）。`,
      });
    }
    if (tagCount > tagSoft) {
      notices.push({
        level: "warning",
        code: "soft-tag-ruler",
        field: "tags",
        message: `建议话题控制在 ${tagSoft} 个以内以免分散推荐权重（当前 ${tagCount} 个）。`,
      });
    }
  }

  return {
    titleChars,
    bodyChars,
    bodyUtf8Bytes,
    tagCount,
    mainTopicCount,
    youtubeTotalHashtags,
    notices,
  };
}
