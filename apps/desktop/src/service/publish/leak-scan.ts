import { PUBLISH_PLATFORM_IDS, type PublishBundle, type PublishPlatformId } from "./types.js";

export interface PublishLeakHit {
  id: string;
  platformId: PublishPlatformId | "cover";
  field: string;
  token: string;
  message: string;
}

export const INTERNAL_CODE_REGEX = /\b(?:chr|scn|sta|ang|prop|sty|style|shot|scene|group|grp|seg)-(?:[0-9a-f]{24}|\d+[a-z]?)(?:[-_](?:[0-9a-f]{24}|\d+[a-z]?))*\b/giu;
export const SEARCH_KEYWORD_LABEL_REGEX = /搜索关键词\s*[：:]/gu;
export const LOCAL_PATH_REGEX =
  /(?:file:\/\/[^\s"'<>|，。；、！？：（）【】《》]+|[\\/]{2}[?.][\\/](?:UNC[\\/])?[^\s"'<>|，。；、！？：（）【】《》]+|(?<![A-Za-z0-9+.-])[A-Za-z]:[\\/][^\s"'<>|，。；、！？：（）【】《》]+|\\\\[^\s"'<>|，。；、！？：（）【】《》]+|(?<![A-Za-z0-9:/._-])(?:\/(?:private\/(?:var|tmp)|Users|home|tmp|var|root|Volumes|mnt)|~)\/[^\s"'<>|，。；、！？：（）【】《》]+)/gu;

function scanTextField(
  hits: PublishLeakHit[],
  platformId: PublishPlatformId | "cover",
  field: string,
  text: string,
): void {
  if (!text) return;
  for (const match of text.matchAll(INTERNAL_CODE_REGEX)) {
    hits.push({
      id: `${platformId}-${field}-${hits.length + 1}`,
      platformId,
      field,
      token: match[0],
      message: `检测到内部生产编号「${match[0]}」，发布对外文案前建议清除。`,
    });
  }
  for (const match of text.matchAll(SEARCH_KEYWORD_LABEL_REGEX)) {
    hits.push({
      id: `${platformId}-${field}-kw-${hits.length + 1}`,
      platformId,
      field,
      token: match[0],
      message: "检测到残留字段标签「搜索关键词：」，该字段已废弃且不应写入对外文案。",
    });
  }
  for (const match of text.matchAll(LOCAL_PATH_REGEX)) {
    hits.push({
      id: `${platformId}-${field}-path-${hits.length + 1}`,
      platformId,
      field,
      token: match[0],
      message: `检测到本机个人目录路径「${match[0]}」，请清除后再发布。`,
    });
  }
}

/** 扫描发布物料中是否误夹带 chr-/scn-/sta-/ang-/prop-/sty-/group-/scene-/seg-/shot- 或「搜索关键词：」。 */
export function scanPublishBundleLeaks(bundle: PublishBundle): PublishLeakHit[] {
  const hits: PublishLeakHit[] = [];
  for (const platformId of PUBLISH_PLATFORM_IDS) {
    const rawCopy = bundle.platforms[platformId];
    if (!rawCopy.enabled) continue;
    const copy =
      platformId === "kuaishou" && rawCopy.sameAsDouyin
        ? { ...bundle.platforms.douyin, enabled: rawCopy.enabled, sameAsDouyin: true }
        : rawCopy;
    scanTextField(hits, platformId, "title", copy.title);
    copy.titleCandidates.forEach((cand, idx) => scanTextField(hits, platformId, `titleCandidates[${idx}]`, cand));
    scanTextField(hits, platformId, "body", copy.body);
    scanTextField(hits, platformId, "mainTopic", copy.mainTopic);
    copy.tags.forEach((tag, idx) => scanTextField(hits, platformId, `tags[${idx}]`, tag));
  }
  scanTextField(hits, "cover", "coverTitles.main", bundle.cover.coverTitles.main);
  scanTextField(hits, "cover", "coverTitles.sub", bundle.cover.coverTitles.sub);
  return hits;
}

function stripLeaksFromString(text: string): string {
  return text
    .replace(INTERNAL_CODE_REGEX, "")
    .replace(SEARCH_KEYWORD_LABEL_REGEX, "")
    .replace(LOCAL_PATH_REGEX, "")
    .replace(/[ \t]{2,}/gu, " ")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

/** 一键净化所有启用平台及封面文案里的内部编号与废弃前缀。 */
export function cleanPublishBundleLeaks(bundle: PublishBundle): PublishBundle {
  const next: PublishBundle = structuredClone(bundle);
  for (const platformId of PUBLISH_PLATFORM_IDS) {
    const copy = next.platforms[platformId];
    copy.title = stripLeaksFromString(copy.title);
    copy.titleCandidates = copy.titleCandidates.map(stripLeaksFromString).filter((item) => item.length > 0);
    copy.body = stripLeaksFromString(copy.body);
    copy.mainTopic = stripLeaksFromString(copy.mainTopic);
    copy.tags = copy.tags.map(stripLeaksFromString).filter((item) => item.length > 0);
  }
  if (next.platforms.kuaishou.sameAsDouyin) {
    next.platforms.kuaishou = {
      ...structuredClone(next.platforms.douyin),
      enabled: next.platforms.kuaishou.enabled,
      sameAsDouyin: true,
    };
  }
  next.cover.coverTitles.main = stripLeaksFromString(next.cover.coverTitles.main);
  next.cover.coverTitles.sub = stripLeaksFromString(next.cover.coverTitles.sub);
  return next;
}
