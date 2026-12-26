import crypto, { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import fs from "fs-extra";
import path from "node:path";

import { CliUserError } from "./cli-errors.js";
import { CONTENT_ROOT_DIRECTORY, SETTING_CATEGORY_DIRS, TRANSITION_FRAMES_DIR } from "./constants.js";
import { assertNoSymlinkInsideRoot } from "./fs-utils.js";
import { withProjectFileLock } from "./project-file-lock.js";
import { parseYaml, stringifyYaml } from "./yaml.js";
import type { MediaVariantEntry, VerificationIssue } from "./types.js";

export type { MediaVariantEntry } from "./types.js";

/**
 * 素材记录（B0／B1／B2）。
 *
 * 事实源是项目内可读的 Markdown 记录：frontmatter 存机器可读字段，正文存中文表格。
 * 不另建一份可被手改的“当前状态”文件；任何索引都从这些记录重建。
 * 稳定身份＝类别＋对象编号＋用途，展示名可改而身份键不变。
 */

/** 根据正文最长连续反引号数计算安全代码围栏（至少 3 个反引号，禁止使用 .exec）。 */
function chooseBacktickFence(text: string): string {
  const runs = text.match(/`+/gu) ?? [];
  let maxRun = 0;
  for (const run of runs) {
    if (run.length > maxRun) {
      maxRun = run.length;
    }
  }
  return "`".repeat(Math.max(3, maxRun + 1));
}

function escapeMediaTableCell(value: string): string {
  return value.replace(/\r?\n/gu, " ").replace(/\|/gu, "\\|");
}

function extractSubmittedPromptFromBatchBody(body: string): string {
  const normalizedBody = body.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
  const lines = normalizedBody.split("\n");
  const headingIdx = lines.findIndex((line) => /^###\s+实际提交的提示词\s*$/u.test(line.trim()));
  if (headingIdx < 0) return "";

  let cursor = headingIdx + 1;
  while (cursor < lines.length && lines[cursor]!.trim().length === 0) {
    cursor += 1;
  }
  if (cursor >= lines.length) return "";

  const openMatch = lines[cursor]!.match(/^(`{3,})[A-Za-z0-9_-]*[ \t]*$/u);
  if (!openMatch) return "";
  const fenceLen = openMatch[1]!.length;

  const contentLines: string[] = [];
  let closed = false;
  for (let i = cursor + 1; i < lines.length; i += 1) {
    const closeMatch = lines[i]!.match(/^(`{3,})[ \t]*$/u);
    if (closeMatch && closeMatch[1]!.length === fenceLen) {
      closed = true;
      break;
    }
    contentLines.push(lines[i]!);
  }
  if (!closed) return "";
  const rawPrompt = contentLines.join("\n").trim();
  return rawPrompt && rawPrompt !== "（未记录）" ? rawPrompt : "";
}

export const mediaRecordSchemaVersion = 1;

export const outputsDirectory = "outputs";
export const outputsReferencesDirectory = "outputs/references";
export const outputsImagesDirectory = "outputs/images";
export const outputsVideoDirectory = "outputs/video";
/**
 * 过程媒体的就近落盘目录口径（D64）。
 *
 * - Step 2 参考图：02_世界设定/<类别>/<实体名>/
 * - Step 4 关键帧：04_关键帧生成/<场目录>/<组目录>/<镜头目录>/
 * - Step 5 镜头视频：05_视频生成/<场目录>/<组目录>/<镜头目录>/
 * - Step 5 衔接帧：05_视频生成/_衔接帧/
 *
 * outputs/ 只保留 Step 6 最终成片导出与粗剪素材包，不再存放过程图片／视频。
 */
/** @deprecated D64 起新落盘媒体不再放入 _媒体/ 子目录；仅保留常量供旧数据保护与兼容检查。 */
export const processMediaDirectoryName = "_媒体";
export const settingMediaDirectory = "02_世界设定";
export const imageStepDirectory = "04_关键帧生成";
export const videoStepDirectory = "05_视频生成";
export const assetLibraryDirectory = "assets/library";
export const assetLibraryReferencesDirectory = "assets/library/references";
export const assetLibraryDraftsDirectory = "assets/library/drafts";
export const mediaRecordsDirectory = "素材记录";
export const generationBatchesDirectory = "素材记录/生成批次";
export const workRecordsDirectory = "工作记录";
export const pendingProposalDirectory = "工作记录/修改提案/待确认";
export const handledProposalDirectory = "工作记录/修改提案/已处理";
export const workRecordExploreDirectory = "工作记录/探索";
export const workRecordHandoverDirectory = "工作记录/交接";
export const workRecordGuideFileName = "00_工作记录说明.md";
export const workRecordProposalTemplateFileName = "00_修改提案模板.md";
export const workRecordHandoverTemplateFileName = "00_交接模板.md";
export const mediaRecordGuideFileName = "00_素材记录说明.md";

export const mediaProjectDirectories = [
  outputsDirectory,
  outputsReferencesDirectory,
  outputsImagesDirectory,
  outputsVideoDirectory,
  assetLibraryDirectory,
  assetLibraryReferencesDirectory,
  assetLibraryDraftsDirectory,
  settingMediaDirectory + "/" + SETTING_CATEGORY_DIRS.character,
  settingMediaDirectory + "/" + SETTING_CATEGORY_DIRS.scene,
  settingMediaDirectory + "/" + SETTING_CATEGORY_DIRS.prop,
  settingMediaDirectory + "/" + SETTING_CATEGORY_DIRS.style,
  mediaRecordsDirectory,
  generationBatchesDirectory,
  workRecordsDirectory,
  pendingProposalDirectory,
  handledProposalDirectory,
  workRecordExploreDirectory,
  workRecordHandoverDirectory
] as const;

export const mediaCategoryLabels = {
  character: "角色",
  scene: "场景",
  prop: "道具",
  style: "风格",
  transition: "衔接帧",
  keyframe: "关键帧",
  video: "视频"
} as const;

export type MediaCategory = keyof typeof mediaCategoryLabels;

export const referenceMediaCategories: readonly MediaCategory[] = ["character", "scene", "prop", "style"];

export const videoPurpose = "视频";

export const mediaPlatformStatusLabels = {
  "not-generated": "未生成",
  generating: "生成中",
  completed: "平台已完成",
  failed: "平台失败",
  unknown: "状态未知"
} as const;

export const mediaDownloadStatusLabels = {
  "not-downloaded": "未下载",
  downloaded: "已下载",
  failed: "下载失败",
  unknown: "下载状态未知",
  /**
   * 本地文件已被 media prune 清理，但候选元数据与远端地址仍保留。
   * 与「未下载」区分开：未下载是从没拿到文件，已清理是曾经下载过、后来主动瘦身。
   */
  pruned: "已清理（未本地保留）"
} as const;

export const mediaReviewStatusLabels = {
  unreviewed: "未审",
  accepted: "已审可用",
  rejected: "已审不可用"
} as const;

export const mediaSelectionLabels = {
  yes: "是",
  no: "否"
} as const;

export const mediaSourceLabels = {
  generated: "生成",
  edited: "改图",
  imported: "导入",
  external: "外部依赖"
} as const;

export const mediaBatchModeLabels = {
  generate: "生成",
  edit: "改图",
  import: "导入"
} as const;

export type MediaPlatformStatus = keyof typeof mediaPlatformStatusLabels;
export type MediaDownloadStatus = keyof typeof mediaDownloadStatusLabels;
export type MediaReviewStatus = keyof typeof mediaReviewStatusLabels;
export type MediaSource = keyof typeof mediaSourceLabels;
export type MediaBatchMode = keyof typeof mediaBatchModeLabels;

/** 三类失败态：远端状态未知、远端明确失败、生成成功但本地保存失败。 */
export type MediaFailureClass = "remote-unknown" | "remote-failed" | "local-save-failed";

export const mediaFailureClassLabels: Record<MediaFailureClass, string> = {
  "remote-unknown": "远端状态未知",
  "remote-failed": "远端明确失败",
  "local-save-failed": "生成成功但本地保存失败"
};

function reverseLabels<T extends Record<string, string>>(labels: T): Map<string, keyof T> {
  const map = new Map<string, keyof T>();
  for (const key of Object.keys(labels) as Array<keyof T>) {
    map.set(labels[key], key);
  }
  return map;
}

const platformStatusByLabel = reverseLabels(mediaPlatformStatusLabels);
const downloadStatusByLabel = reverseLabels(mediaDownloadStatusLabels);
const reviewStatusByLabel = reverseLabels(mediaReviewStatusLabels);
const sourceByLabel = reverseLabels(mediaSourceLabels);
const batchModeByLabel = reverseLabels(mediaBatchModeLabels);
const failureClassByLabel = reverseLabels(mediaFailureClassLabels);

export interface MediaIdentity {
  category: MediaCategory;
  /** 稳定对象编号，例如 角色-001 / 镜头-015。展示编号改变时这里不变。 */
  objectId: string;
  /** 用途，例如 造型-01 / 环境全景 / 关键帧-01；视频固定为 视频。 */
  purpose: string;
  /**
   * 项目相对目录，记录落盘时写入并随记录保存。
   * 展示短标题改变时旧文件原地不动，读取沿用这里存下的目录，不会去找新标题路径。
   */
  mediaDir?: string;
  /** 对象中文短标题，仅用于新落盘文件名；不进入稳定身份键。 */
  shortTitle?: string;
}

export function mediaIdentityKey(identity: MediaIdentity): string {
  return identity.category + ":" + identity.objectId + "/" + identity.purpose;
}

/** 人读编号前缀 → 内部编号前缀。长的先匹配，避免「镜头组-001」被当成「镜头」。 */
const mediaObjectIdPrefixes: ReadonlyArray<{ prefix: string; canonical: string }> = [
  { prefix: "镜头组", canonical: "group" },
  { prefix: "镜头", canonical: "shot" },
  { prefix: "场", canonical: "scene" }
];

const canonicalObjectIdPattern = /^(shot|scene|group)-(\d+)([a-z]?)$/iu;
const canonicalKeyframePurposePattern = /^(?:关键帧|keyframe)[\s_-]*(\d+)$/u;

function padDigits(digits: string, width: number): string {
  return String(Number.parseInt(digits, 10)).padStart(width, "0");
}

/**
 * 读取匹配用的规范化对象编号。
 *
 * 素材记录的稳定身份写作人读编号（镜头-001 / 镜头-007a / 场-001 / 镜头组-001），
 * 内容树内部用 shot-001 / shot-007a / scene-001 / group-001；读取匹配时两种写法统一。
 * 记录文件、路径与已存的编号一律不改，展示仍用记录里的原值。
 * 其他对象编号（如 角色-001）原样返回，不猜语义。
 */
export function canonicalMediaObjectId(objectId: string): string {
  const trimmed = objectId.trim();
  for (const { prefix, canonical } of mediaObjectIdPrefixes) {
    const head = prefix + "-";
    if (!trimmed.startsWith(head)) continue;
    const rest = trimmed.slice(head.length);
    const matched = rest.match(/^(\d+)([a-z]?)$/iu);
    if (matched) {
      return canonical + "-" + padDigits(matched[1]!, 3) + (matched[2] ?? "").toLowerCase();
    }
  }
  const internal = trimmed.match(canonicalObjectIdPattern);
  if (internal) {
    return internal[1]!.toLowerCase() + "-" + padDigits(internal[2]!, 3) + (internal[3] ?? "").toLowerCase();
  }
  return objectId;
}

/**
 * 读取匹配用的规范化用途。只归一关键帧（关键帧-01 / 关键帧 01 / keyframe-01），
 * 视频与其他类别保持原样。
 */
export function canonicalMediaPurpose(category: MediaCategory, purpose: string): string {
  if (category !== "keyframe") return purpose;
  const matched = purpose.trim().match(canonicalKeyframePurposePattern);
  if (!matched) return purpose;
  return "keyframe-" + padDigits(matched[1]!, 2);
}

/** 读取匹配键：身份经规范化后比较；记录文件键与路径仍用 mediaIdentityKey。 */
export function mediaIdentityCanonicalKey(identity: MediaIdentity): string {
  return (
    identity.category +
    ":" +
    canonicalMediaObjectId(identity.objectId) +
    "/" +
    canonicalMediaPurpose(identity.category, identity.purpose)
  );
}

/** 人读页面上的用途写法：关键帧统一显示为「关键帧 01」，其他类别原样返回。 */
export function mediaPurposeDisplayName(category: MediaCategory, purpose: string): string {
  if (category !== "keyframe") return purpose;
  const matched = purpose.trim().match(canonicalKeyframePurposePattern);
  if (!matched) return purpose;
  return "关键帧 " + padDigits(matched[1]!, 2);
}

export function parseMediaIdentityKey(key: string): MediaIdentity | undefined {
  const match = key.trim().match(/^([a-z-]+):([^/]+)\/(.+)$/u);
  if (!match) return undefined;
  const category = match[1] as MediaCategory;
  if (!(category in mediaCategoryLabels)) return undefined;
  const objectId = match[2]!;
  const purpose = match[3]!;
  if (!isSafeMediaSegment(objectId) || !isSafeMediaSegment(purpose)) return undefined;
  return { category, objectId, purpose };
}

/** 身份键期望格式的人读口径：校验报错与素材记录说明共用同一段话（K4）。 */
export const mediaIdentityKeyHint =
  "期望格式「类别:对象编号/用途」，如 video:镜头-001/视频 或 character:角色-001/造型-01；类别取值 character/scene/prop/style/transition/keyframe/video";

/** 身份键解析失败时给出含字段名与原值的可读原因；能正常解析时返回 undefined。 */
export function describeMediaIdentityKeyError(key: string): string | undefined {
  if (parseMediaIdentityKey(key)) return undefined;
  return "「身份键」的值 `" + key + "` 无法解析；" + mediaIdentityKeyHint;
}

const mediaSegmentPattern = /^[^\\/:*?"<>|\u0000-\u001f\u007f]{1,60}$/u;

export function isSafeMediaSegment(value: string): boolean {
  return (
    mediaSegmentPattern.test(value) &&
    value.trim() === value &&
    value !== "." &&
    value !== ".."
  );
}

export function formatMediaVersion(version: number): string {
  return "v" + String(Math.trunc(version)).padStart(3, "0");
}

export function formatMediaCandidate(candidate: number): string {
  return "c" + String(Math.trunc(candidate)).padStart(2, "0");
}

/**
 * 文件名主干：对象编号＋中文短标题＋用途＋版本＋候选。
 * 视频没有用途段；短标题缺省时退化为旧命名（兼容读取已落盘文件）。
 */
export function mediaFileStem(
  identity: MediaIdentity,
  version: number,
  candidate: number,
  shortTitle?: string | null
): string {
  const parts = [identity.objectId];
  const title = shortTitle ?? identity.shortTitle;
  if (title) parts.push(title.replace(/[\\/:*?"<>|\r\n]/gu, "_").trim());
  if (identity.purpose && identity.purpose !== videoPurpose) {
    parts.push(identity.purpose);
  }
  parts.push(formatMediaVersion(version), formatMediaCandidate(candidate));
  return parts.join("_");
}

const mediaFileStemVersionPattern = /^(.+)_(v[0-9]{3,})_(c[0-9]{2,})(\.[A-Za-z0-9]+)$/u;
const MEDIA_VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".webm", ".mkv", ".m4v", ".avi"]);

function matchPurposeForNonShotCategory(
  category: MediaCategory,
  rest: string,
  expectedPurpose: string,
  sanitizedShortTitle?: string
): boolean {
  if (canonicalMediaPurpose(category, rest) === expectedPurpose) {
    return true;
  }
  if (sanitizedShortTitle && rest.startsWith(sanitizedShortTitle + "_")) {
    const afterTitle = rest.slice(sanitizedShortTitle.length + 1);
    return canonicalMediaPurpose(category, afterTitle) === expectedPurpose;
  }
  return false;
}

/**
 * 按编号前缀匹配已落盘文件：镜头/关键帧短标题改了也不影响定位；
 * 非镜头资产（角色/场景/道具/风格/衔接帧）严格按 `objectId + (shortTitle?) + purpose` 匹配，
 * 绝不把 `道具-001_完整_道具图` 或 `道具_橘子_完整_道具图` 误算进 `道具-001` / `道具_橘子`。
 */
export function matchMediaFileName(
  fileName: string,
  identity: MediaIdentity,
  expected?: { version?: number; candidate?: number }
): boolean {
  const stemMatch = fileName.match(mediaFileStemVersionPattern);
  if (!stemMatch) return false;
  const extLower = stemMatch[4]!.toLowerCase();
  if (identity.purpose === videoPurpose) {
    if (!MEDIA_VIDEO_EXTENSIONS.has(extLower)) return false;
  } else if (identity.category !== "video" && MEDIA_VIDEO_EXTENSIONS.has(extLower)) {
    return false;
  }
  const rawStem = stemMatch[1]!;
  const version = Number.parseInt(stemMatch[2]!.slice(1), 10);
  const candidate = Number.parseInt(stemMatch[3]!.slice(1), 10);
  if (!Number.isFinite(version) || !Number.isFinite(candidate)) return false;
  if (expected?.version !== undefined && version !== expected.version) return false;
  if (expected?.candidate !== undefined && candidate !== expected.candidate) return false;

  const expectedPurpose = canonicalMediaPurpose(identity.category, identity.purpose);
  const isShotMedia = identity.category === "keyframe" || identity.category === "video";
  const sanitizedShortTitle = identity.shortTitle
    ? identity.shortTitle.replace(/[\\/:*?"<>|\r\n]/gu, "_").trim()
    : undefined;

  if (rawStem === identity.objectId) {
    return identity.purpose === videoPurpose;
  }
  if (rawStem.startsWith(identity.objectId + "_")) {
    if (identity.purpose === videoPurpose) return true;
    const rest = rawStem.slice(identity.objectId.length + 1);
    if (!isShotMedia) {
      return matchPurposeForNonShotCategory(identity.category, rest, expectedPurpose, sanitizedShortTitle);
    }
    const segments = rest.split("_");
    for (let index = 0; index < segments.length; index += 1) {
      const suffix = segments.slice(index).join("_");
      if (canonicalMediaPurpose(identity.category, suffix) === expectedPurpose) return true;
    }
    return false;
  }

  const parsed = parseMediaFileName(fileName);
  if (!parsed) return false;
  if (canonicalMediaObjectId(parsed.objectId) !== canonicalMediaObjectId(identity.objectId)) return false;
  if (identity.purpose === videoPurpose) return true;
  if (!isShotMedia) {
    return matchPurposeForNonShotCategory(
      identity.category,
      parsed.purpose ?? "",
      expectedPurpose,
      sanitizedShortTitle
    );
  }
  const segments = (parsed.purpose ?? "").split("_");
  for (let index = 0; index < segments.length; index += 1) {
    const suffix = segments.slice(index).join("_");
    if (canonicalMediaPurpose(identity.category, suffix) === expectedPurpose) return true;
  }
  return false;
}

/** 场／镜头组／镜头目录编号前缀；短标题改名只改后缀，编号前缀不动。 */
const mediaScenePrefixPattern = /^((?:场|scene)-\d+)(?=$|[^0-9])/iu;
const mediaGroupPrefixPattern = /^((?:镜头组|group)-\d+)(?=$|[^0-9])/iu;
const mediaShotPrefixPattern = /^((?:镜头|shot)-\d+[a-z]?)(?=$|[^0-9a-z])/iu;

function toPosixPath(value: string): string {
  return value.split(path.sep).join("/");
}

function safeProjectPath(projectRoot: string, relative: string): string | undefined {
  const root = path.resolve(projectRoot);
  const absolute = path.resolve(root, ...relative.split("/").filter(Boolean));
  const normRoot = process.platform === "win32" ? root.toLowerCase() : root;
  const normAbsolute = process.platform === "win32" ? absolute.toLowerCase() : absolute;
  const rootPrefix = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
  if (normAbsolute !== normRoot && !normAbsolute.startsWith(rootPrefix)) return undefined;
  return absolute;
}

function extractPrefixToken(segment: string, pattern: RegExp): string | undefined {
  return segment.match(pattern)?.[1];
}

async function listMatchingSiblingDirs(
  projectRoot: string,
  parentRel: string,
  token: string,
  pattern: RegExp
): Promise<string[]> {
  const parentAbs = safeProjectPath(projectRoot, parentRel);
  if (!parentAbs || !(await fs.pathExists(parentAbs))) return [];
  const target = token.toLowerCase();
  const matches: string[] = [];
  for (const entry of await fs.readdir(parentAbs, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const found = extractPrefixToken(entry.name, pattern);
    if (found && found.toLowerCase() === target) {
      matches.push(parentRel + "/" + entry.name);
    }
  }
  return matches.sort();
}

/** 候选落盘的目录：候选冻结目录优先，其次记录冻结目录与历史推导目录。 */
export function candidateMediaDirectory(
  identity: MediaIdentity,
  candidate?: Pick<MediaCandidateRecord, "mediaDir">
): string {
  return candidate?.mediaDir ?? mediaOutputDirectory(identity);
}

/**
 * 候选可能落盘的全部目录（项目相对，POSIX）。
 *
 * 顺序：候选冻结目录 → 记录冻结目录 → 推导/历史 outputs 目录 → 04_关键帧生成/ 与 05_视频生成/ 下按编号前缀匹配的改名兄弟目录。
 * 场/镜头组/镜头短标题改名后，旧文件留在旧目录里，靠编号前缀仍能被找到；新文件写入当前推导目录（不再附加 _媒体）。
 */
export async function collectMediaDirectories(
  projectRoot: string,
  identity: MediaIdentity,
  candidates: readonly Pick<MediaCandidateRecord, "mediaDir">[] = []
): Promise<string[]> {
  const dirs: string[] = [];
  const add = (directory?: string): void => {
    if (directory && !dirs.includes(directory)) dirs.push(directory);
  };
  for (const candidate of candidates) add(candidate.mediaDir);
  add(identity.mediaDir);
  add(mediaOutputDirectory({ ...identity, mediaDir: undefined }));

  for (const seed of [...dirs]) {
    const segments = seed.split("/").filter(Boolean);
    const stepDir = segments[0];
    if (stepDir !== imageStepDirectory && stepDir !== videoStepDirectory) continue;
    const sceneSeg = segments[1];
    const sceneToken = sceneSeg ? extractPrefixToken(sceneSeg, mediaScenePrefixPattern) : undefined;
    if (!sceneToken) continue;

    const sceneDirs = await listMatchingSiblingDirs(projectRoot, stepDir, sceneToken, mediaScenePrefixPattern);
    const groupSeg = segments[2];
    const groupToken = groupSeg ? extractPrefixToken(groupSeg, mediaGroupPrefixPattern) : undefined;
    if (!groupToken) continue;

    const shotSeg = segments[3];
    const shotToken = shotSeg ? extractPrefixToken(shotSeg, mediaShotPrefixPattern) : undefined;

    for (const sceneDir of sceneDirs) {
      const groupDirs = await listMatchingSiblingDirs(projectRoot, sceneDir, groupToken, mediaGroupPrefixPattern);
      for (const groupDir of groupDirs) {
        if (shotToken) {
          const shotDirs = await listMatchingSiblingDirs(projectRoot, groupDir, shotToken, mediaShotPrefixPattern);
          for (const shotDir of shotDirs) add(shotDir);
        } else {
          add(groupDir);
        }
      }
    }
  }
  return dirs;
}

function isSafeMediaFileName(fileName: string): boolean {
  if (!fileName || fileName.includes("\0") || fileName.includes("/") || fileName.includes("\\")) {
    return false;
  }
  if (/^[A-Za-z]:/u.test(fileName) || fileName === "." || fileName === "..") {
    return false;
  }
  return true;
}

/** 凭冻结目录与组编号前缀定位已落盘候选；找不到返回 undefined，绝不创建或搬动文件。 */
export async function resolveMediaFilePath(
  projectRoot: string,
  identity: MediaIdentity,
  candidate: MediaCandidateRecord,
  candidates: readonly Pick<MediaCandidateRecord, "mediaDir">[] = []
): Promise<string | undefined> {
  if (!isSafeMediaFileName(candidate.fileName)) {
    return undefined;
  }
  const dirs = await collectMediaDirectories(projectRoot, identity, candidates);
  for (const directory of dirs) {
    const absolute = safeProjectPath(projectRoot, directory + "/" + candidate.fileName);
    if (absolute && (await fs.pathExists(absolute))) return absolute;
  }
  // 短标题变了，文件名里的标题段可能跟着变；按稳定编号再从各目录找一次。
  for (const directory of dirs) {
    const absoluteDir = safeProjectPath(projectRoot, directory);
    if (!absoluteDir || !(await fs.pathExists(absoluteDir))) continue;
    for (const entry of (await fs.readdir(absoluteDir)).sort()) {
      if (path.extname(entry).toLowerCase() !== path.extname(candidate.fileName).toLowerCase()) continue;
      if (matchMediaFileName(entry, identity, { version: candidate.version, candidate: candidate.candidate })) {
        return path.join(absoluteDir, entry);
      }
    }
  }
  return undefined;
}

/** 候选的项目相对路径（POSIX）；文件已清理时返回冻结目录里的预期路径，便于提示。 */
export async function mediaCandidateRelativePath(
  projectRoot: string,
  identity: MediaIdentity,
  candidate: MediaCandidateRecord,
  candidates: readonly Pick<MediaCandidateRecord, "mediaDir">[] = []
): Promise<string> {
  const found = await resolveMediaFilePath(projectRoot, identity, candidate, candidates);
  return found ? toPosixPath(path.relative(projectRoot, found)) : candidateMediaDirectory(identity, candidate) + "/" + candidate.fileName;
}

/** 在候选可能落盘的全部目录里按稳定身份找到已落盘文件；找不到返回 undefined。 */
export async function findExistingMediaFile(
  projectRoot: string,
  identity: MediaIdentity,
  expected?: { version?: number; candidate?: number; fileName?: string }
): Promise<string | undefined> {
  const probe: MediaCandidateRecord | undefined =
    expected?.version !== undefined
      ? {
          version: expected.version,
          candidate: expected.candidate ?? 1,
          fileName: expected.fileName ?? "",
          platformStatus: "completed",
          downloadStatus: "downloaded",
          reviewStatus: "unreviewed",
          selected: false
        }
      : undefined;
  const dirs = await collectMediaDirectories(projectRoot, identity, probe ? [probe] : []);
  const absoluteDirs: string[] = [];
  for (const directory of dirs) {
    const absoluteDir = safeProjectPath(projectRoot, directory);
    if (absoluteDir && (await fs.pathExists(absoluteDir))) absoluteDirs.push(absoluteDir);
  }
  // 指定文件名时先在所有目录里精确找一次：新目录里的其它候选不能抢在旧文件前面。
  if (expected?.fileName && isSafeMediaFileName(expected.fileName)) {
    for (const absoluteDir of absoluteDirs) {
      const exact = path.join(absoluteDir, expected.fileName);
      if (await fs.pathExists(exact)) return exact;
    }
  }
  for (const absoluteDir of absoluteDirs) {
    for (const entry of (await fs.readdir(absoluteDir)).sort()) {
      if (matchMediaFileName(entry, identity, expected)) return path.join(absoluteDir, entry);
    }
  }
  return undefined;
}

export interface ParsedMediaFileName {
  objectId: string;
  purpose?: string;
  version: number;
  candidate: number;
  extension: string;
}

export function parseMediaFileName(fileName: string): ParsedMediaFileName | undefined {
  const match = fileName.match(/^(.+)_(v[0-9]{3,})_(c[0-9]{2,})(\.[A-Za-z0-9]+)$/u);
  if (!match) return undefined;
  const stem = match[1];
  const extension = match[4];
  const segments = stem.split("_");
  const objectId = segments.shift();
  if (!objectId) return undefined;
  const version = Number.parseInt(match[2].slice(1), 10);
  const candidate = Number.parseInt(match[3].slice(1), 10);
  if (!Number.isFinite(version) || !Number.isFinite(candidate)) return undefined;
  return {
    objectId,
    ...(segments.length > 0 ? { purpose: segments.join("_") } : {}),
    version,
    candidate,
    extension
  };
}

const minutesSecondsPattern = /^(\d{2}):([0-5]\d)$/u;
const hoursMinutesSecondsPattern = /^(\d{2}):([0-5]\d):([0-5]\d)$/u;

/**
 * 把记录里的时间位置文字换算成秒数，供嵌入写法 `![[file.mp4#t=<秒>]]` 使用。
 * 只认 `MM:SS` 与 `HH:MM:SS` 两种写法；空值或格式不认识返回 undefined，
 * 页面仍然显示原始文字。
 */
export function mediaTimecodeSeconds(timecode?: string): number | undefined {
  const text = timecode?.trim();
  if (!text) {
    return undefined;
  }
  const short = text.match(minutesSecondsPattern);
  if (short) {
    return Number.parseInt(short[1]!, 10) * 60 + Number.parseInt(short[2]!, 10);
  }
  const long = text.match(hoursMinutesSecondsPattern);
  if (long) {
    return Number.parseInt(long[1]!, 10) * 3600 + Number.parseInt(long[2]!, 10) * 60 + Number.parseInt(long[3]!, 10);
  }
  return undefined;
}

/**
 * 由场／组／镜头或设定实体目录名推导过程媒体的就近落盘目录（项目相对路径，分隔符为 /）。
 * 新落盘的记录会把返回值存进 mediaDir，之后改短标题也不会改变这个目录。
 */
export function deriveProcessMediaDirectory(input: {
  category: MediaCategory;
  sceneDirectory?: string;
  groupDirectory?: string;
  shotDirectory?: string;
  entityDirectory?: string;
}): string {
  if (input.category === "transition") {
    return TRANSITION_FRAMES_DIR;
  }
  if (input.category === "keyframe") {
    const base = imageStepDirectory;
    if (input.sceneDirectory && input.groupDirectory && input.shotDirectory) {
      return base + "/" + input.sceneDirectory + "/" + input.groupDirectory + "/" + input.shotDirectory;
    }
    return input.sceneDirectory && input.groupDirectory
      ? base + "/" + input.sceneDirectory + "/" + input.groupDirectory
      : base;
  }
  if (input.category === "video") {
    const base = videoStepDirectory;
    if (input.sceneDirectory && input.groupDirectory && input.shotDirectory) {
      return base + "/" + input.sceneDirectory + "/" + input.groupDirectory + "/" + input.shotDirectory;
    }
    return input.sceneDirectory && input.groupDirectory
      ? base + "/" + input.sceneDirectory + "/" + input.groupDirectory
      : base;
  }
  const categoryDir = SETTING_CATEGORY_DIRS[input.category];
  return input.entityDirectory
    ? settingMediaDirectory + "/" + categoryDir + "/" + input.entityDirectory
    : settingMediaDirectory + "/" + categoryDir;
}

/**
 * 媒体文件所在的项目相对目录。
 *
 * 新记录带 mediaDir（就近落盘目录），旧记录没有该字段时回退到历史 outputs/ 路径，
 * 让已经落盘的文件原地可读；这不是第二套写入逻辑，写入一律走新口径。
 */
export function mediaOutputDirectory(identity: MediaIdentity): string {
  if (identity.mediaDir) return identity.mediaDir;
  if (identity.category === "transition") {
    return TRANSITION_FRAMES_DIR;
  }
  if (identity.category === "keyframe") {
    return outputsImagesDirectory + "/" + identity.objectId + "/" + identity.purpose;
  }
  if (identity.category === "video") {
    return outputsVideoDirectory + "/" + identity.objectId;
  }
  return (
    outputsReferencesDirectory +
    "/" +
    mediaCategoryLabels[identity.category] +
    "/" +
    identity.objectId +
    "/" +
    identity.purpose
  );
}

export function mediaLibraryDirectory(objectId: string): string {
  return assetLibraryDirectory + "/" + objectId;
}

function assertSafeRelativeDirectory(dir: string, label: string): string {
  if (
    !dir ||
    dir.includes("\\") ||
    /[\u0000-\u001f\u007f]/u.test(dir) ||
    dir.startsWith("/") ||
    /^[A-Za-z]:/u.test(dir)
  ) {
    throw new CliUserError(`${label}路径不合法：${dir}`);
  }
  const segments = dir.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new CliUserError(`${label}路径包含非法目录段：${dir}`);
  }
  return dir;
}

function assertContainedPath(targetPath: string, allowedRoot: string, label: string): string {
  const resolvedRoot = path.resolve(allowedRoot);
  const resolvedTarget = path.resolve(targetPath);
  const normRoot = process.platform === "win32" ? resolvedRoot.toLowerCase() : resolvedRoot;
  const normTarget = process.platform === "win32" ? resolvedTarget.toLowerCase() : resolvedTarget;
  const rel = path.relative(normRoot, normTarget);
  if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new CliUserError(`${label}越出允许目录：${resolvedTarget}`);
  }
  return resolvedTarget;
}

function mediaRecordStem(identity: MediaIdentity): string {
  if (!isSafeMediaSegment(identity.objectId)) {
    throw new CliUserError("素材对象编号不合法：" + identity.objectId);
  }
  if (identity.purpose && !isSafeMediaSegment(identity.purpose)) {
    throw new CliUserError("素材用途不合法：" + identity.purpose);
  }
  return identity.purpose === videoPurpose || !identity.purpose
    ? identity.objectId + "_" + videoPurpose
    : identity.objectId + "_" + identity.purpose;
}

export function mediaRecordPath(identity: MediaIdentity): string {
  return mediaRecordsDirectory + "/" + mediaRecordStem(identity) + ".md";
}

export function mediaBatchRecordPath(identity: MediaIdentity, version: number): string {
  return generationBatchesDirectory + "/" + mediaRecordStem(identity) + "_" + formatMediaVersion(version) + ".md";
}

export interface MediaCandidateRecord {
  version: number;
  candidate: number;
  fileName: string;
  /** 相对于项目根目录的路径（`/` 分隔），供用户图库定妆图与迁移安全解析。 */
  relativePath?: string;
  platformStatus: MediaPlatformStatus;
  downloadStatus: MediaDownloadStatus;
  reviewStatus: MediaReviewStatus;
  selected: boolean;
  /** 多视角包模式下对应的 `@子标签`，例如 `@老陈_出行鸭舌帽夹克三视图`。 */
  subtag?: string;
  /** 该候选图已知视觉瑕疵清单，组装 Step 5 时透传至负面约束。 */
  known_defects?: string[];
  /** 视频生成积分消耗。 */
  credits?: number;
  taskId?: string;
  bytes?: number;
  sha256?: string;
  failureClass?: MediaFailureClass;
  platform?: string;
  model?: string;
  sourceUrl?: string;
  note?: string;
  /** 视频在成片里的时间位置（MM:SS 或 HH:MM:SS）；关键帧等图片候选不写。 */
  timecode?: string;
  /**
   * 候选落盘时冻结的项目相对目录。镜头组短标题改名后，记录身份可指向新目录，
   * 已落盘候选仍凭这里（或旧记录目录）原地定位，绝不搬动文件。
   */
  mediaDir?: string;
}

const windowsAbsolutePathPattern = /^[A-Za-z]:(?:[\\/]|$)/u;

/** 判断相对路径是否安全落在项目目录内（禁止绝对路径、盘符、UNC 与 .. 越界）。 */
export function resolveSafeProjectRelativePath(projectRoot: string, relativePath: string): string | null {
  const normalizedInput = relativePath.trim().replace(/\\/gu, "/");
  if (!normalizedInput || normalizedInput.startsWith("/") || windowsAbsolutePathPattern.test(normalizedInput)) {
    return null;
  }
  const segments = normalizedInput.split("/").filter((segment) => segment.length > 0);
  if (segments.length === 0 || segments.some((segment) => segment === "." || segment === "..")) {
    return null;
  }
  const rootResolved = path.resolve(projectRoot);
  const candidateResolved = path.resolve(rootResolved, segments.join("/"));
  const rel = path.relative(rootResolved, candidateResolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return null;
  }
  return candidateResolved;
}

/** 优先使用经安全校验的 relativePath；否则回退到本记录类别产出目录 + fileName。 */
export function resolveMediaCandidateFilePath(
  projectRoot: string,
  record: MediaRecord,
  candidate: MediaCandidateRecord
): { relativePath: string; absolutePath: string } | null {
  if (candidate.relativePath !== undefined && candidate.relativePath.trim().length > 0) {
    const normalized = candidate.relativePath.trim().replace(/\\/gu, "/");
    const absolutePath = resolveSafeProjectRelativePath(projectRoot, normalized);
    if (absolutePath === null) {
      return null;
    }
    return { relativePath: normalized, absolutePath };
  }
  const fallbackRel = candidate.fileName.includes("/")
    ? candidate.fileName.replace(/\\/gu, "/")
    : candidateMediaDirectory(record.identity, candidate) + "/" + candidate.fileName;
  const absolutePath = resolveSafeProjectRelativePath(projectRoot, fallbackRel);
  if (absolutePath === null) {
    return null;
  }
  return { relativePath: fallbackRel, absolutePath };
}

export interface MediaRecord {
  identity: MediaIdentity;
  displayName: string;
  source: MediaSource;
  currentSelection?: string;
  /** 多视角包模式下的启用清单，与单选赢家 `currentSelection` 共存兼容。 */
  active_variants?: MediaVariantEntry[];
  /** 各候选积分消耗汇总。 */
  totalCredits?: number;
  candidates: MediaCandidateRecord[];
  notes?: string;
  createdAt: string;
  updatedAt: string;
}

export function describeMediaCandidateState(candidate: MediaCandidateRecord): string {
  if (candidate.downloadStatus === "pruned") {
    return "已清理（本地未保留文件，元数据仍可追溯）";
  }
  if (candidate.selected) {
    return "已选用";
  }
  if (candidate.platformStatus === "not-generated") {
    return "没有生成";
  }
  if (candidate.platformStatus === "unknown") {
    return "状态未知";
  }
  if (candidate.platformStatus === "failed") {
    return "生成失败";
  }
  if (candidate.platformStatus === "generating") {
    return "生成中";
  }
  if (candidate.downloadStatus !== "downloaded") {
    return "生成了但没下载";
  }
  return "下载了但尚未选用";
}

export function isMediaCandidateComplete(candidate: MediaCandidateRecord): boolean {
  return candidate.downloadStatus === "downloaded" && candidate.bytes !== undefined && candidate.bytes > 0;
}

function frontmatterBlock(content: string): { frontmatter: Record<string, unknown>; body: string } | undefined {
  const normalized = content.replace(/^\uFEFF/u, "").replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
  if (!normalized.startsWith("---\n")) return undefined;
  const endMatch = normalized.slice(4).match(/\n---(?:\n|$)/u);
  if (!endMatch || endMatch.index === undefined) return undefined;
  const end = 4 + endMatch.index;
  const raw = normalized.slice(4, end);
  const body = normalized.slice(end + endMatch[0].length);
  try {
    const parsed = parseYaml<unknown>(raw);
    if (!parsed || typeof parsed !== "object") return undefined;
    return { frontmatter: parsed as Record<string, unknown>, body };
  } catch {
    return undefined;
  }
}

function asText(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number.parseInt(value, 10);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function asFloat(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.trim()) {
      items.push(item.trim());
    }
  }
  return items;
}

function isValidStringArrayValue(value: unknown): boolean {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function parseReviewStatusValue(value: unknown): MediaReviewStatus {
  const text = asText(value);
  if (!text) return "unreviewed";
  const byLabel = reviewStatusByLabel.get(text);
  if (byLabel) return byLabel;
  if (text === "unreviewed" || text === "accepted" || text === "rejected") return text;
  return "unreviewed";
}

function asBoolean(value: unknown): boolean {
  return value === true || value === "是" || value === "true";
}

function stripVersionPrefix(value: string | undefined): string | undefined {
  return value ? value.replace(/^v/u, "") : undefined;
}

function stripCandidatePrefix(value: string | undefined): string | undefined {
  return value ? value.replace(/^c/u, "") : undefined;
}

const defaultMediaNotesBoilerplate =
  "生成成功和下载成功属于任务状态，不能顶替人工判断；审核与选用只由用户确认后写入。";

function extractNotesSection(body: string): string | undefined {
  const normalized = body.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
  const match = normalized.match(/(?:^|\n)##\s+说明\s*\n+([\s\S]*?)(?=\n##\s+|$)/u);
  if (!match) return undefined;
  const text = match[1]!.trim();
  if (!text || text === defaultMediaNotesBoilerplate) return undefined;
  return text;
}

export function renderMediaRecord(record: MediaRecord): string {
  const identity = record.identity;
  const enabledVariantCount = (record.active_variants ?? []).filter((variant) => variant.enabled).length;
  const renderedSelection =
    record.currentSelection ??
    (enabledVariantCount > 0 ? `已启用 ${String(enabledVariantCount)} 张视角图（多视角包）` : "未选");
  const frontmatter: Record<string, unknown> = {
    记录类型: "素材",
    记录版本: mediaRecordSchemaVersion,
    身份键: mediaIdentityKey(identity),
    类别: mediaCategoryLabels[identity.category],
    对象编号: identity.objectId,
    用途: identity.purpose,
    展示名: record.displayName,
    短标题: identity.shortTitle ?? "",
    目录: identity.mediaDir ?? "",
    来源: mediaSourceLabels[record.source],
    当前选用: renderedSelection,
    ...(record.totalCredits !== undefined ? { 总积分: record.totalCredits } : {}),
    ...(record.active_variants && record.active_variants.length > 0
      ? {
          启用清单: record.active_variants.map((variant) => ({
            文件: variant.fileName,
            ...(variant.subtag ? { 子标签: variant.subtag } : {}),
            启用: variant.enabled ? mediaSelectionLabels.yes : mediaSelectionLabels.no,
            状态: mediaReviewStatusLabels[variant.status],
            ...(variant.known_defects && variant.known_defects.length > 0
              ? { 已知瑕疵: variant.known_defects }
              : {})
          }))
        }
      : {}),
    创建时间: record.createdAt,
    更新时间: record.updatedAt,
    候选: record.candidates.map((candidate) => ({
      版本: formatMediaVersion(candidate.version),
      候选: formatMediaCandidate(candidate.candidate),
      文件: candidate.fileName,
      ...(candidate.relativePath ? { 相对路径: candidate.relativePath.replace(/\\/gu, "/") } : {}),
      平台: mediaPlatformStatusLabels[candidate.platformStatus],
      下载: mediaDownloadStatusLabels[candidate.downloadStatus],
      审核: mediaReviewStatusLabels[candidate.reviewStatus],
      选用: candidate.selected ? mediaSelectionLabels.yes : mediaSelectionLabels.no,
      ...(candidate.subtag ? { 子标签: candidate.subtag } : {}),
      ...(candidate.known_defects && candidate.known_defects.length > 0
        ? { 已知瑕疵: candidate.known_defects }
        : {}),
      ...(candidate.credits !== undefined ? { 积分: candidate.credits } : {}),
      ...(candidate.failureClass ? { 失败类型: mediaFailureClassLabels[candidate.failureClass] } : {}),
      ...(candidate.taskId ? { 任务编号: candidate.taskId } : {}),
      ...(candidate.bytes !== undefined ? { 字节: candidate.bytes } : {}),
      ...(candidate.sha256 ? { 哈希: candidate.sha256 } : {}),
      ...(candidate.timecode ? { 时间位置: candidate.timecode } : {}),
      ...(candidate.mediaDir ? { 目录: candidate.mediaDir } : {}),
      ...(candidate.platform ? { 来源平台: candidate.platform } : {}),
      ...(candidate.model ? { 来源模型: candidate.model } : {}),
      ...(candidate.sourceUrl ? { 来源链接: candidate.sourceUrl } : {}),
      ...(candidate.note ? { 说明: candidate.note } : {})
    }))
  };

  const rows = record.candidates.map((candidate) => {
    const cells = [
      formatMediaVersion(candidate.version),
      formatMediaCandidate(candidate.candidate),
      candidate.fileName,
      candidate.timecode ?? "-",
      mediaPlatformStatusLabels[candidate.platformStatus],
      mediaDownloadStatusLabels[candidate.downloadStatus],
      mediaReviewStatusLabels[candidate.reviewStatus],
      candidate.selected ? mediaSelectionLabels.yes : mediaSelectionLabels.no,
      describeMediaCandidateState(candidate),
      escapeMediaTableCell(candidate.note ?? "")
    ];
    return "| " + cells.join(" | ") + " |";
  });

  const table =
    rows.length > 0
      ? [
          "| 版本 | 候选 | 文件 | 时间位置 | 平台 | 下载 | 审核 | 选用 | 当前状态 | 说明 |",
          "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
          ...rows
        ].join("\n")
      : "> 还没有候选。提交一次任务后这里会出现版本与候选。";

  const activeVariantSection =
    record.active_variants && record.active_variants.length > 0
      ? [
          "",
          "## 启用清单",
          "",
          "| 文件 | 子标签 | 启用 | 状态 | 已知瑕疵 |",
          "| --- | --- | --- | --- | --- |",
          ...record.active_variants.map(
            (variant) =>
              "| " +
              [
                variant.fileName,
                variant.subtag ?? "-",
                variant.enabled ? mediaSelectionLabels.yes : mediaSelectionLabels.no,
                mediaReviewStatusLabels[variant.status],
                variant.known_defects && variant.known_defects.length > 0
                  ? escapeMediaTableCell(variant.known_defects.join("；"))
                  : "-"
              ].join(" | ") +
              " |"
          )
        ]
      : [];

  return [
    "---",
    stringifyYaml(frontmatter).trimEnd(),
    "---",
    "",
    "# " + (record.displayName || identity.objectId),
    "",
    "身份键：" + mediaIdentityKey(identity) + "（展示名改变不影响这个键）",
    ...(record.totalCredits !== undefined ? ["", "- 累计积分：" + String(record.totalCredits)] : []),
    "",
    "## 版本与候选",
    "",
    table,
    ...activeVariantSection,
    "",
    "## 说明",
    "",
    record.notes?.trim() || defaultMediaNotesBoilerplate,
    ""
  ].join("\n");
}

export function parseMediaRecord(content: string): MediaRecord | undefined {
  const block = frontmatterBlock(content);
  if (!block) return undefined;
  const data = block.frontmatter;
  if (asText(data["记录类型"]) !== "素材") return undefined;

  const keyText = asText(data["身份键"]);
  const identity = keyText ? parseMediaIdentityKey(keyText) : undefined;
  if (!identity) return undefined;

  const rawCandidates = Array.isArray(data["候选"]) ? data["候选"] : [];
  const candidates: MediaCandidateRecord[] = [];
  for (const entry of rawCandidates) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    const version = asNumber(stripVersionPrefix(asText(item["版本"])));
    const candidate = asNumber(stripCandidatePrefix(asText(item["候选"])));
    const fileName = asText(item["文件"]);
    if (version === undefined || candidate === undefined || !fileName) continue;
    const failureLabel = asText(item["失败类型"]);
    const failureClass = failureLabel ? failureClassByLabel.get(failureLabel) : undefined;
    const bytes = asNumber(item["字节"]);
    const sha256 = asText(item["哈希"]);
    const timecode = asText(item["时间位置"]);
    const mediaDir = asText(item["目录"]);
    const platform = asText(item["来源平台"]);
    const model = asText(item["来源模型"]);
    const sourceUrl = asText(item["来源链接"]);
    const note = asText(item["说明"]);
    const taskId = asText(item["任务编号"]);
    const rawRelativePath = asText(item["相对路径"]);
    const relativePath = rawRelativePath ? rawRelativePath.replace(/\\/gu, "/") : undefined;
    const subtag = asText(item["子标签"] ?? item["subtag"]);
    const knownDefects = asStringArray(item["已知瑕疵"] ?? item["known_defects"]);
    const credits = asFloat(item["积分"] ?? item["credits"]);
    candidates.push({
      version,
      candidate,
      fileName,
      ...(relativePath ? { relativePath } : {}),
      platformStatus: platformStatusByLabel.get(asText(item["平台"]) ?? "") ?? "unknown",
      downloadStatus: downloadStatusByLabel.get(asText(item["下载"]) ?? "") ?? "unknown",
      reviewStatus: reviewStatusByLabel.get(asText(item["审核"]) ?? "") ?? "unreviewed",
      selected: asBoolean(item["选用"]),
      ...(subtag ? { subtag } : {}),
      ...(knownDefects && knownDefects.length > 0 ? { known_defects: knownDefects } : {}),
      ...(credits !== undefined ? { credits } : {}),
      ...(taskId ? { taskId } : {}),
      ...(bytes !== undefined ? { bytes } : {}),
      ...(sha256 ? { sha256 } : {}),
      ...(failureClass ? { failureClass: failureClass as MediaFailureClass } : {}),
      ...(timecode ? { timecode } : {}),
      ...(mediaDir ? { mediaDir } : {}),
      ...(platform ? { platform } : {}),
      ...(model ? { model } : {}),
      ...(sourceUrl ? { sourceUrl } : {}),
      ...(note ? { note } : {})
    });
  }

  const rawVariants = data["启用清单"] ?? data["active_variants"];
  let activeVariants: MediaVariantEntry[] | undefined;
  if (Array.isArray(rawVariants)) {
    activeVariants = [];
    for (const entry of rawVariants) {
      if (!entry || typeof entry !== "object") continue;
      const item = entry as Record<string, unknown>;
      const fileName = asText(item["文件"] ?? item["fileName"]);
      if (!fileName) continue;
      const subtag = asText(item["子标签"] ?? item["subtag"]);
      const enabledRaw = item["启用"] ?? item["enabled"];
      const enabled = enabledRaw === undefined ? true : asBoolean(enabledRaw);
      const status = parseReviewStatusValue(item["状态"] ?? item["status"]);
      const knownDefects = asStringArray(item["已知瑕疵"] ?? item["known_defects"]);
      activeVariants.push({
        fileName,
        ...(subtag ? { subtag } : {}),
        enabled,
        status,
        ...(knownDefects && knownDefects.length > 0 ? { known_defects: knownDefects } : {})
      });
    }
  }

  const selection = asText(data["当前选用"]);
  const isMultiVariantSummary = Boolean(selection && /^已启用\s*\d+\s*张视角图/u.test(selection));
  const storedDir = asText(data["目录"]);
  const storedTitle = asText(data["短标题"]);
  const totalCredits = asFloat(data["总积分"] ?? data["totalCredits"]);
  const enrichedIdentity: MediaIdentity = {
    ...identity,
    ...(storedDir ? { mediaDir: storedDir } : {}),
    ...(storedTitle ? { shortTitle: storedTitle } : {})
  };
  const notes = asText(data["说明"]) ?? extractNotesSection(block.body);
  return {
    identity: enrichedIdentity,
    displayName: asText(data["展示名"]) ?? identity.objectId,
    source: sourceByLabel.get(asText(data["来源"]) ?? "") ?? "generated",
    ...(selection && selection !== "未选" && !isMultiVariantSummary ? { currentSelection: selection } : {}),
    ...(activeVariants ? { active_variants: activeVariants } : {}),
    ...(totalCredits !== undefined ? { totalCredits } : {}),
    candidates,
    ...(notes ? { notes } : {}),
    createdAt: asText(data["创建时间"]) ?? "",
    updatedAt: asText(data["更新时间"]) ?? ""
  };
}

export class CorruptMediaRecordError extends CliUserError {
  constructor(
    readonly filePath: string,
    message: string
  ) {
    super(message, undefined, "media-record-corrupt");
    this.name = "CorruptMediaRecordError";
  }
}

function categoryCollisionError(relPath: string, existingIdentity: MediaIdentity, requestedIdentity: MediaIdentity): CliUserError {
  return new CliUserError(
    `素材记录文件名冲突：${relPath} 已属于「${mediaIdentityKey(existingIdentity)}」，与请求的「${mediaIdentityKey(requestedIdentity)}」类别不同，已拒绝混读或静默覆盖。`,
    undefined,
    "media-record-category-collision"
  );
}

export async function readMediaRecord(projectRoot: string, identity: MediaIdentity): Promise<MediaRecord | undefined> {
  const recordsRoot = path.join(projectRoot, mediaRecordsDirectory);
  const relRecordPath = mediaRecordPath(identity);
  const recordFile = assertContainedPath(
    path.join(projectRoot, relRecordPath),
    recordsRoot,
    "素材记录读取路径"
  );
  await assertNoSymlinkInsideRoot(projectRoot, recordFile, "素材记录读取路径");
  const stat = await fsp.lstat(recordFile).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return null;
    throw error;
  });
  if (stat === null) return undefined;
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new CliUserError("素材记录不是普通文件或为符号链接，已拒绝读取：" + relRecordPath);
  }
  const content = await fsp.readFile(recordFile, "utf8");
  const parsed = parseMediaRecord(content);
  if (!parsed) {
    throw new CorruptMediaRecordError(recordFile, invalidMediaRecordMessage(content, path.basename(recordFile)));
  }
  if (parsed.identity.category !== identity.category) {
    throw categoryCollisionError(relRecordPath, parsed.identity, identity);
  }
  return parsed;
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function renameWithWindowsRetry(tempPath: string, targetPath: string): Promise<void> {
  const retryDelays = [15, 45, 100, 200];
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fsp.rename(tempPath, targetPath);
      return;
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      const retryable = code === "EPERM" || code === "EBUSY" || code === "EACCES";
      if (!retryable || attempt === retryDelays.length) {
        throw error;
      }
      await delayMs(retryDelays[attempt]!);
    }
  }
}

async function atomicWriteUtf8(
  targetPath: string,
  content: string,
  allowedRoot: string,
  boundaryRoot: string = allowedRoot
): Promise<void> {
  const resolvedTarget = assertContainedPath(targetPath, allowedRoot, "素材记录写入路径");
  await assertNoSymlinkInsideRoot(boundaryRoot, resolvedTarget, "素材记录写入路径");
  const dir = path.dirname(resolvedTarget);
  await fsp.mkdir(dir, { recursive: true });
  await assertNoSymlinkInsideRoot(boundaryRoot, resolvedTarget, "素材记录写入路径");
  const existingStat = await fsp.lstat(resolvedTarget).catch(() => null);
  if (existingStat?.isSymbolicLink()) {
    throw new CliUserError("拒绝写入符号链接素材记录：" + resolvedTarget);
  }
  const buffer = Buffer.from(content, "utf8");
  const tmpPath = path.join(dir, `.${path.basename(resolvedTarget)}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`);
  let handle: fsp.FileHandle | null = null;
  try {
    handle = await fsp.open(tmpPath, "wx", 0o666);
    let offset = 0;
    while (offset < buffer.length) {
      const written = await handle.write(buffer, offset, buffer.length - offset);
      offset += written.bytesWritten;
    }
    await handle.sync();
    await handle.close();
    handle = null;
    await assertNoSymlinkInsideRoot(boundaryRoot, resolvedTarget, "素材记录写入路径");
    await renameWithWindowsRetry(tmpPath, resolvedTarget);
  } catch (error) {
    if (handle !== null) {
      await handle.close().catch(() => undefined);
    }
    await fsp.unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

async function exclusiveCreateUtf8(
  targetPath: string,
  content: string,
  allowedRoot: string,
  boundaryRoot: string = allowedRoot
): Promise<void> {
  const resolvedTarget = assertContainedPath(targetPath, allowedRoot, "生成批次写入路径");
  await assertNoSymlinkInsideRoot(boundaryRoot, resolvedTarget, "生成批次写入路径");
  const dir = path.dirname(resolvedTarget);
  await fsp.mkdir(dir, { recursive: true });
  await assertNoSymlinkInsideRoot(boundaryRoot, resolvedTarget, "生成批次写入路径");
  const buffer = Buffer.from(content, "utf8");
  let handle: fsp.FileHandle | null = null;
  let created = false;
  try {
    handle = await fsp.open(resolvedTarget, "wx", 0o666);
    created = true;
    let offset = 0;
    while (offset < buffer.length) {
      const written = await handle.write(buffer, offset, buffer.length - offset);
      offset += written.bytesWritten;
    }
    await handle.sync();
    await handle.close();
    handle = null;
  } catch (error) {
    if (handle !== null) {
      await handle.close().catch(() => undefined);
    }
    if (created) {
      await fsp.unlink(resolvedTarget).catch(() => undefined);
    }
    throw error;
  }
}

export async function writeMediaRecord(projectRoot: string, record: MediaRecord): Promise<string> {
  const recordsRoot = path.join(projectRoot, mediaRecordsDirectory);
  const relRecordPath = mediaRecordPath(record.identity);
  const recordFile = assertContainedPath(path.join(projectRoot, relRecordPath), recordsRoot, "素材记录写入路径");
  await assertNoSymlinkInsideRoot(projectRoot, recordFile, "素材记录写入路径");
  const existingStat = await fsp.lstat(recordFile).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return null;
    throw error;
  });
  if (existingStat) {
    if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
      throw new CliUserError("拒绝写入符号链接素材记录：" + recordFile);
    }
    const existingParsed = parseMediaRecord(await fsp.readFile(recordFile, "utf8"));
    if (existingParsed && existingParsed.identity.category !== record.identity.category) {
      throw categoryCollisionError(relRecordPath, existingParsed.identity, record.identity);
    }
  }
  await atomicWriteUtf8(recordFile, renderMediaRecord(record), recordsRoot, projectRoot);
  return recordFile;
}

export interface MediaBatchCandidate {
  candidate: number;
  fileName?: string;
  complete: boolean;
  note?: string;
}

export interface MediaBatchRecord {
  identity: MediaIdentity;
  version: number;
  mode: MediaBatchMode;
  editSource?: string;
  prompt: string;
  references: Array<{ order: number; fileName: string; purpose?: string }>;
  platform?: string;
  model?: string;
  sourceUrl?: string;
  note?: string;
  aspect?: string;
  duration?: string;
  submittedAt?: string;
  taskId?: string;
  expectedCount?: number;
  actualCount?: number;
  candidates: MediaBatchCandidate[];
  sources: Array<{ kind: string; path: string }>;
  createdAt: string;
}

export function renderMediaBatchRecord(record: MediaBatchRecord): string {
  const frontmatter = {
    记录类型: "生成批次",
    记录版本: mediaRecordSchemaVersion,
    身份键: mediaIdentityKey(record.identity),
    批次: mediaRecordStem(record.identity) + "_" + formatMediaVersion(record.version),
    轮次: formatMediaVersion(record.version),
    方式: mediaBatchModeLabels[record.mode],
    ...(record.editSource ? { 改图来源: record.editSource } : {}),
    平台: record.platform ?? "未知",
    模型: record.model ?? "未知",
    ...(record.sourceUrl ? { 来源链接: record.sourceUrl } : {}),
    ...(record.note ? { 备注: record.note } : {}),
    画幅: record.aspect ?? "未知",
    时长: record.duration ?? "未知",
    提交时间: record.submittedAt ?? "未知",
    任务编号: record.taskId ?? "未知",
    期望数量: record.expectedCount ?? "未知",
    实际数量: record.actualCount ?? "未知",
    创建时间: record.createdAt,
    参考图: record.references.map((reference) => ({
      顺序: reference.order,
      文件: reference.fileName,
      ...(reference.purpose ? { 用途: reference.purpose } : {})
    })),
    候选: record.candidates.map((candidate) => ({
      候选: formatMediaCandidate(candidate.candidate),
      ...(candidate.fileName ? { 文件: candidate.fileName } : {}),
      完整: candidate.complete ? mediaSelectionLabels.yes : mediaSelectionLabels.no,
      ...(candidate.note ? { 说明: candidate.note } : {})
    })),
    引用来源: record.sources.map((source) => ({ 类型: source.kind, 路径: source.path }))
  };

  const referenceLines =
    record.references.length > 0
      ? record.references
          .slice()
          .sort((a, b) => a.order - b.order)
          .map(
            (reference) =>
              reference.order + ". " + reference.fileName + (reference.purpose ? "（" + reference.purpose + "）" : "")
          )
          .join("\n")
      : "> 本次没有参考图。";

  const candidateLines =
    record.candidates.length > 0
      ? record.candidates
          .map(
            (candidate) =>
              "- " +
              formatMediaCandidate(candidate.candidate) +
              "：" +
              (candidate.fileName ?? "未保存") +
              (candidate.complete ? "" : "（不完整，不登记为完整文件）") +
              (candidate.note ? " — " + candidate.note : "")
          )
          .join("\n")
      : "> 还没有返回结果。";

  const sourceLines =
    record.sources.length > 0
      ? record.sources.map((source) => "- " + source.kind + "：" + source.path).join("\n")
      : "> 未知。";

  const submittedPromptText = record.prompt.trim() || "（未记录）";
  const submittedPromptFence = chooseBacktickFence(submittedPromptText);

  return [
    "---",
    stringifyYaml(frontmatter).trimEnd(),
    "---",
    "",
    "# 提交批次 " + mediaRecordStem(record.identity) + " " + formatMediaVersion(record.version),
    "",
    "## 提交材料",
    "",
    "### 实际提交的提示词",
    "",
    submittedPromptFence + "text",
    submittedPromptText,
    submittedPromptFence,
    "",
    "### 参考图与顺序",
    "",
    referenceLines,
    "",
    "### 平台参数",
    "",
    "- 平台：" + (record.platform ?? "未知"),
    "- 模型：" + (record.model ?? "未知"),
    "- 画幅：" + (record.aspect ?? "未知"),
    "- 时长：" + (record.duration ?? "未知"),
    ...(record.sourceUrl ? ["- 来源链接：" + record.sourceUrl] : []),
    ...(record.note ? ["- 备注：" + record.note] : []),
    "",
    "## 结果",
    "",
    candidateLines,
    "",
    "## 当时引用的来源",
    "",
    sourceLines,
    "",
    "> 这份批次记录固定当时的提示词与参考图版本；上游文件后来更新时，这里不跟着改写。",
    ""
  ].join("\n");
}

export function parseMediaBatchRecord(content: string): MediaBatchRecord | undefined {
  const block = frontmatterBlock(content);
  if (!block) return undefined;
  const data = block.frontmatter;
  if (asText(data["记录类型"]) !== "生成批次") return undefined;
  const keyText = asText(data["身份键"]);
  const identity = keyText ? parseMediaIdentityKey(keyText) : undefined;
  if (!identity) return undefined;
  const version = asNumber(stripVersionPrefix(asText(data["轮次"])));
  if (version === undefined) return undefined;

  const references = (Array.isArray(data["参考图"]) ? data["参考图"] : [])
    .map((entry) => {
      if (!entry || typeof entry !== "object") return undefined;
      const item = entry as Record<string, unknown>;
      const fileName = asText(item["文件"]);
      const order = asNumber(item["顺序"]);
      if (!fileName || order === undefined) return undefined;
      const purpose = asText(item["用途"]);
      return { order, fileName, ...(purpose ? { purpose } : {}) };
    })
    .filter((entry): entry is { order: number; fileName: string; purpose?: string } => entry !== undefined);

  const candidates = (Array.isArray(data["候选"]) ? data["候选"] : [])
    .map((entry) => {
      if (!entry || typeof entry !== "object") return undefined;
      const item = entry as Record<string, unknown>;
      const candidate = asNumber(stripCandidatePrefix(asText(item["候选"])));
      if (candidate === undefined) return undefined;
      const fileName = asText(item["文件"]);
      const note = asText(item["说明"]);
      return {
        candidate,
        ...(fileName ? { fileName } : {}),
        complete: asBoolean(item["完整"]),
        ...(note ? { note } : {})
      };
    })
    .filter((entry): entry is MediaBatchCandidate => entry !== undefined);

  const sources = (Array.isArray(data["引用来源"]) ? data["引用来源"] : [])
    .map((entry) => {
      if (!entry || typeof entry !== "object") return undefined;
      const item = entry as Record<string, unknown>;
      const sourcePath = asText(item["路径"]);
      if (!sourcePath) return undefined;
      return { kind: asText(item["类型"]) ?? "未知", path: sourcePath };
    })
    .filter((entry): entry is { kind: string; path: string } => entry !== undefined);

  const platform = asText(data["平台"]);
  const model = asText(data["模型"]);
  const sourceUrl = asText(data["来源链接"]);
  const note = asText(data["备注"]);
  const aspect = asText(data["画幅"]);
  const duration = asText(data["时长"]);
  const submittedAt = asText(data["提交时间"]);
  const taskId = asText(data["任务编号"]);
  const expectedCount = asNumber(data["期望数量"]);
  const actualCount = asNumber(data["实际数量"]);
  const editSource = asText(data["改图来源"]);
  const parsedPrompt = extractSubmittedPromptFromBatchBody(block.body);

  return {
    identity,
    version,
    mode: batchModeByLabel.get(asText(data["方式"]) ?? "") ?? "generate",
    ...(editSource ? { editSource } : {}),
    prompt: parsedPrompt,
    references,
    ...(platform && platform !== "未知" ? { platform } : {}),
    ...(model && model !== "未知" ? { model } : {}),
    ...(sourceUrl ? { sourceUrl } : {}),
    ...(note ? { note } : {}),
    ...(aspect && aspect !== "未知" ? { aspect } : {}),
    ...(duration && duration !== "未知" ? { duration } : {}),
    ...(submittedAt && submittedAt !== "未知" ? { submittedAt } : {}),
    ...(taskId && taskId !== "未知" ? { taskId } : {}),
    ...(expectedCount !== undefined ? { expectedCount } : {}),
    ...(actualCount !== undefined ? { actualCount } : {}),
    candidates,
    sources,
    createdAt: asText(data["创建时间"]) ?? ""
  };
}

const mediaLocks = new Map<string, Promise<unknown>>();

async function withMediaLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = mediaLocks.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  mediaLocks.set(
    key,
    run.then(
      () => undefined,
      () => undefined
    )
  );
  return run;
}

export function nextMediaVersion(existingVersions: readonly number[]): number {
  let max = 0;
  for (const version of existingVersions) {
    if (Number.isFinite(version) && version > max) {
      max = Math.trunc(version);
    }
  }
  return max + 1;
}

export async function existingMediaVersions(projectRoot: string, identity: MediaIdentity): Promise<number[]> {
  const versions = new Set<number>();
  const record = await readMediaRecord(projectRoot, identity);
  for (const candidate of record?.candidates ?? []) {
    versions.add(candidate.version);
  }
  // 旧目录里的文件同样占号：镜头组改名后新目录不能从 v001 重来覆盖历史；
  // 必须只统计属于当前 identity 的文件，绝不把同目录下其它道具/场景的版本混入。
  for (const directory of await collectMediaDirectories(projectRoot, identity, record?.candidates ?? [])) {
    const absoluteDir = safeProjectPath(projectRoot, directory);
    if (!absoluteDir || !(await fs.pathExists(absoluteDir))) continue;
    for (const entry of await fs.readdir(absoluteDir)) {
      if (!matchMediaFileName(entry, identity)) continue;
      const parsed = parseMediaFileName(entry);
      if (parsed) versions.add(parsed.version);
    }
  }
  const batchDir = path.join(projectRoot, generationBatchesDirectory);
  if (await fs.pathExists(batchDir)) {
    await assertNoSymlinkInsideRoot(projectRoot, batchDir, "生成批次目录");
    const prefix = mediaRecordStem(identity) + "_v";
    for (const entry of await fs.readdir(batchDir)) {
      if (!entry.startsWith(prefix) || !entry.endsWith(".md")) continue;
      const middle = entry.slice(prefix.length, entry.length - 3);
      if (!/^\d+$/u.test(middle)) continue;
      const entryPath = path.join(batchDir, entry);
      const entryStat = await fsp.lstat(entryPath).catch(() => null);
      if (entryStat && !entryStat.isSymbolicLink() && entryStat.isFile()) {
        const parsedBatch = parseMediaBatchRecord(await fsp.readFile(entryPath, "utf8"));
        if (parsedBatch && parsedBatch.identity.category !== identity.category) {
          throw categoryCollisionError(`${generationBatchesDirectory}/${entry}`, parsedBatch.identity, identity);
        }
      }
      const parsed = Number.parseInt(middle, 10);
      if (Number.isFinite(parsed)) versions.add(parsed);
    }
  }
  return [...versions].sort((a, b) => a - b);
}

/**
 * 分配下一轮提交编号。通过跨进程文件锁 + wx 独占创建批次提交材料，
 * 因此两个并行进程不会拿到同一个 v 号或静默覆盖；失败轮次同样占用编号，不回收。
 */
export async function reserveMediaBatch(
  projectRoot: string,
  batch: Omit<MediaBatchRecord, "version" | "createdAt"> & { createdAt?: string }
): Promise<MediaBatchRecord> {
  const identity = batch.identity;
  return withProjectFileLock(projectRoot, "project-write", () =>
    withMediaLock(mediaIdentityKey(identity), async () => {
      const batchesRoot = path.join(projectRoot, generationBatchesDirectory);
      let version = nextMediaVersion(await existingMediaVersions(projectRoot, identity));
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const record: MediaBatchRecord = {
          ...batch,
          version,
          createdAt: batch.createdAt ?? new Date().toISOString()
        };
        const batchRelPath = mediaBatchRecordPath(identity, version);
        const batchFile = path.join(projectRoot, batchRelPath);
        try {
          await exclusiveCreateUtf8(batchFile, renderMediaBatchRecord(record), batchesRoot, projectRoot);
          return record;
        } catch (error: unknown) {
          if ((error as NodeJS.ErrnoException | null)?.code !== "EEXIST") {
            throw error;
          }
          const existingStat = await fsp.lstat(batchFile).catch(() => null);
          if (existingStat && !existingStat.isSymbolicLink() && existingStat.isFile()) {
            const existingBatch = parseMediaBatchRecord(await fsp.readFile(batchFile, "utf8"));
            if (existingBatch && existingBatch.identity.category !== identity.category) {
              throw categoryCollisionError(batchRelPath, existingBatch.identity, identity);
            }
          }
          version += 1;
        }
      }
      throw new CliUserError("生成批次编号连续冲突，未能独占创建批次记录：" + mediaIdentityKey(identity));
    })
  );
}

export interface MediaTarget {
  version: number;
  candidate: number;
  fileName: string;
  filePath: string;
  relativePath: string;
}

/** 为某一轮分配候选落点。已存在的目标文件不会被覆盖，候选号顺延。 */
export async function allocateMediaTarget(
  projectRoot: string,
  identity: MediaIdentity,
  version: number,
  extension: string
): Promise<MediaTarget> {
  const normalizedExtension = extension.startsWith(".") ? extension : "." + extension;
  return withProjectFileLock(projectRoot, "project-write", () =>
    withMediaLock(mediaIdentityKey(identity), async () => {
      if (!isSafeMediaSegment(identity.objectId) || (identity.purpose && !isSafeMediaSegment(identity.purpose))) {
        throw new CliUserError("素材身份键包含非法字符：" + mediaIdentityKey(identity));
      }
      const directory = assertSafeRelativeDirectory(mediaOutputDirectory(identity), "媒体输出目录");
      const absoluteDir = assertContainedPath(path.join(projectRoot, directory), projectRoot, "媒体输出目录");
      await assertNoSymlinkInsideRoot(projectRoot, absoluteDir, "媒体输出目录");
      await fs.ensureDir(absoluteDir);
      await assertNoSymlinkInsideRoot(projectRoot, absoluteDir, "媒体输出目录");
      const existingStems = new Set(
        (await fs.readdir(absoluteDir)).map((entry) => entry.slice(0, entry.length - path.extname(entry).length))
      );
      let candidate = 1;
      for (;;) {
        const stem = mediaFileStem(identity, version, candidate);
        if (!existingStems.has(stem)) {
          const fileName = stem + normalizedExtension;
          const filePath = assertContainedPath(path.join(absoluteDir, fileName), absoluteDir, "媒体落盘路径");
          await assertNoSymlinkInsideRoot(projectRoot, filePath, "媒体落盘路径");
          return {
            version,
            candidate,
            fileName,
            filePath,
            relativePath: directory + "/" + fileName
          };
        }
        candidate += 1;
      }
    })
  );
}

export function mediaFileSha256(content: Buffer | string): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

export async function describeMediaFile(filePath: string): Promise<{ bytes: number; sha256: string } | undefined> {
  if (!(await fs.pathExists(filePath))) return undefined;
  const stat = await fs.stat(filePath);
  if (!stat.isFile()) return undefined;
  return { bytes: stat.size, sha256: mediaFileSha256(await fs.readFile(filePath)) };
}

/** 记录解析失败时的报错：能定位到身份键问题时带上字段名、原值与期望格式（K4）。 */
function invalidMediaRecordMessage(content: string, fileName: string): string {
  const block = frontmatterBlock(content);
  if (block && asText(block.frontmatter["记录类型"]) === "素材") {
    const keyText = asText(block.frontmatter["身份键"]);
    if (!keyText) {
      return "素材记录无法解析：frontmatter 缺少「身份键」字段；" + mediaIdentityKeyHint;
    }
    const keyError = describeMediaIdentityKeyError(keyText);
    if (keyError) {
      return "素材记录无法解析：" + keyError;
    }
  }
  return "素材记录无法解析：" + fileName;
}

/**
 * 素材记录自检。项目里没有 素材记录/ 时完全不介入，不影响既有项目。
 */
export async function verifyMediaRecords(projectRoot: string, issues: VerificationIssue[]): Promise<void> {
  const recordsRoot = path.join(projectRoot, mediaRecordsDirectory);
  if (!(await fs.pathExists(recordsRoot))) return;

  const seenKeys = new Map<string, string>();
  const entries = await fs.readdir(recordsRoot, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".md") || entry.name === mediaRecordGuideFileName) continue;
    const relPath = mediaRecordsDirectory + "/" + entry.name;
    const content = await fs.readFile(path.join(recordsRoot, entry.name), "utf8");
    const record = parseMediaRecord(content);
    if (!record) {
      issues.push({
        code: "invalid-media-record",
        message: invalidMediaRecordMessage(content, entry.name),
        path: relPath
      });
      continue;
    }

    const key = mediaIdentityKey(record.identity);
    const previous = seenKeys.get(key);
    if (previous) {
      issues.push({
        code: "duplicate-media-record",
        message: "同一身份键出现在两份记录里：" + key + "（" + previous + " 与 " + relPath + "）",
        path: relPath
      });
    } else {
      seenKeys.set(key, relPath);
    }

    const expectedPath = mediaRecordPath(record.identity);
    if (expectedPath !== relPath) {
      issues.push({
        code: "media-record-identity-mismatch",
        message: "记录文件名与身份键不一致：" + relPath + " 应为 " + expectedPath,
        path: relPath
      });
    }

    const seenSlots = new Set<string>();
    for (const candidate of record.candidates) {
      const slot = `${candidate.version}:${candidate.candidate}`;
      if (seenSlots.has(slot)) {
        issues.push({
          code: "duplicate-media-version",
          message:
            "同一轮次与候选号出现两次：" +
            formatMediaVersion(candidate.version) +
            formatMediaCandidate(candidate.candidate),
          path: relPath
        });
      }
      seenSlots.add(slot);

      // 已清理的候选刻意不保留本地文件，元数据与远端地址仍有效，不报缺文件。
      if (candidate.downloadStatus === "downloaded") {
        const resolvedTarget = resolveMediaCandidateFilePath(projectRoot, record, candidate);
        if (!resolvedTarget) {
          issues.push({
            code: "media-record-unsafe-path",
            message: "候选文件路径不安全或越出项目根目录：" + (candidate.relativePath ?? candidate.fileName),
            path: relPath
          });
          continue;
        }
        let described = await describeMediaFile(resolvedTarget.absolutePath);
        if (!described) {
          const fallbackPath = await resolveMediaFilePath(projectRoot, record.identity, candidate, record.candidates);
          described = fallbackPath ? await describeMediaFile(fallbackPath) : undefined;
        }
        if (!described) {
          issues.push({
            code: "media-record-missing-file",
            message: "记录写已下载但文件不存在：" + resolvedTarget.relativePath,
            path: relPath
          });
        } else if (described.bytes === 0) {
          issues.push({
            code: "media-record-empty-file",
            message: "下载到的文件是空文件，不能登记为完整文件：" + resolvedTarget.relativePath,
            path: relPath
          });
        } else if (candidate.bytes !== undefined && candidate.bytes !== described.bytes) {
          // 半文件：下载中断会留下大小不符的文件，记录里的字节数就是当时写下的完整大小。
          issues.push({
            code: "media-record-size-mismatch",
            message:
              "文件大小与记录不符，可能是下载未完成的半文件：" +
              resolvedTarget.relativePath +
              "（记录 " +
              candidate.bytes +
              " 字节，实际 " +
              described.bytes +
              " 字节）",
            path: relPath
          });
        } else if (candidate.sha256 && candidate.sha256 !== described.sha256) {
          issues.push({
            code: "media-record-hash-mismatch",
            message:
              "文件校验哈希与记录不符：" +
              resolvedTarget.relativePath +
              "（记录 " +
              candidate.sha256 +
              "，实际 " +
              described.sha256 +
              "）",
            path: relPath
          });
        }
      }
    }

    if (
      record.currentSelection &&
      !record.candidates.some((candidate) => candidate.fileName === record.currentSelection)
    ) {
      issues.push({
        code: "media-record-selection-missing",
        message: "当前选用指向不存在的候选：" + record.currentSelection,
        path: relPath
      });
    }

    // 多视角包：校验启用清单引用的 fileName 必须存在，且 known_defects / 已知瑕疵 必须为字符串数组。
    for (const variant of record.active_variants ?? []) {
      if (!record.candidates.some((candidate) => candidate.fileName === variant.fileName)) {
        issues.push({
          code: "media-record-selection-missing",
          message: "启用清单指向不存在的候选：" + variant.fileName,
          path: relPath
        });
      }
      if (variant.known_defects !== undefined && !isValidStringArrayValue(variant.known_defects)) {
        issues.push({
          code: "invalid-media-record",
          message: "启用清单的「已知瑕疵」必须为字符串数组：" + variant.fileName,
          path: relPath
        });
      }
    }

    const rawFm = frontmatterBlock(content)?.frontmatter;
    if (rawFm) {
      const rawCandidates = Array.isArray(rawFm["候选"]) ? rawFm["候选"] : [];
      for (const item of rawCandidates) {
        if (!item || typeof item !== "object") continue;
        const defects = (item as Record<string, unknown>)["已知瑕疵"] ?? (item as Record<string, unknown>)["known_defects"];
        if (defects !== undefined && !isValidStringArrayValue(defects)) {
          issues.push({
            code: "invalid-media-record",
            message: "候选的「已知瑕疵」必须为字符串数组",
            path: relPath
          });
        }
      }
      const rawVariants = rawFm["启用清单"] ?? rawFm["active_variants"];
      if (Array.isArray(rawVariants)) {
        for (const item of rawVariants) {
          if (!item || typeof item !== "object") continue;
          const defects = (item as Record<string, unknown>)["已知瑕疵"] ?? (item as Record<string, unknown>)["known_defects"];
          if (defects !== undefined && !isValidStringArrayValue(defects)) {
            issues.push({
              code: "invalid-media-record",
              message: "启用清单的「已知瑕疵」必须为字符串数组",
              path: relPath
            });
          }
        }
      }
    }
  }
}

export interface CorruptMediaRecordDiagnostic {
  relPath: string;
  filePath: string;
  reason: string;
}

export interface MediaRecordsWithDiagnostics {
  records: MediaRecord[];
  corruptFiles: CorruptMediaRecordDiagnostic[];
}

/**
 * 读出项目里全部素材记录，并显式报告任何损坏、不可读或符号链接的 `素材记录/*.md` 文件。
 * 供 `media prune` 等安全敏感操作执行 fail-closed 检查；不改变既有 `listMediaRecords` 的只读兼容行为。
 */
export async function listMediaRecordsWithDiagnostics(projectRoot: string): Promise<MediaRecordsWithDiagnostics> {
  const resolvedRoot = path.resolve(projectRoot);
  const recordsRoot = path.join(resolvedRoot, mediaRecordsDirectory);
  const dirStat = await fsp.lstat(recordsRoot).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw error;
  });
  if (dirStat === null) {
    return { records: [], corruptFiles: [] };
  }
  await assertNoSymlinkInsideRoot(resolvedRoot, recordsRoot, "素材记录目录");
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new CliUserError("素材记录目录不是普通目录或为符号链接，已拒绝读取：" + mediaRecordsDirectory);
  }

  const entries = await fsp.readdir(recordsRoot, { withFileTypes: true });
  entries.sort((left, right) => (left.name === right.name ? 0 : left.name < right.name ? -1 : 1));
  const records: MediaRecord[] = [];
  const corruptFiles: CorruptMediaRecordDiagnostic[] = [];

  for (const entry of entries) {
    if (!entry.name.toLowerCase().endsWith(".md") || entry.name === mediaRecordGuideFileName) continue;
    const relPath = mediaRecordsDirectory + "/" + entry.name;
    const filePath = path.join(recordsRoot, entry.name);
    if (entry.isSymbolicLink() || !entry.isFile()) {
      corruptFiles.push({
        relPath,
        filePath,
        reason: "素材记录不是普通文件或为符号链接：" + relPath
      });
      continue;
    }
    let content: string;
    try {
      content = await fsp.readFile(filePath, "utf8");
    } catch (error: unknown) {
      corruptFiles.push({
        relPath,
        filePath,
        reason: "素材记录读取失败：" + (error instanceof Error ? error.message : String(error))
      });
      continue;
    }
    const record = parseMediaRecord(content);
    if (!record) {
      corruptFiles.push({
        relPath,
        filePath,
        reason: invalidMediaRecordMessage(content, entry.name)
      });
      continue;
    }
    records.push(record);
  }

  records.sort((left, right) => {
    const keyLeft = mediaIdentityKey(left.identity);
    const keyRight = mediaIdentityKey(right.identity);
    return keyLeft === keyRight ? 0 : keyLeft < keyRight ? -1 : 1;
  });
  return { records, corruptFiles };
}

/**
 * 读出项目里全部素材记录（B2 的只读入口）。
 * 记录目录不存在时返回空数组，不报错；但拒绝目录或记录文件为符号链接（U-044 边界防逃逸，兼容桌面端项目根联接点）。
 */
export async function listMediaRecords(projectRoot: string): Promise<MediaRecord[]> {
  const resolvedRoot = path.resolve(projectRoot);
  const rootStat = await fsp.stat(resolvedRoot).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw error;
  });
  if (rootStat === null || !rootStat.isDirectory()) return [];
  const realRoot = await fsp.realpath(resolvedRoot);
  const recordsRoot = path.join(realRoot, mediaRecordsDirectory);
  const dirStat = await fsp.lstat(recordsRoot).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw error;
  });
  if (dirStat === null) return [];
  await assertNoSymlinkInsideRoot(realRoot, recordsRoot, "素材记录目录");
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new CliUserError("素材记录目录不是普通目录或为符号链接，已拒绝读取：" + mediaRecordsDirectory);
  }
  const entries = await fsp.readdir(recordsRoot, { withFileTypes: true });
  const records: MediaRecord[] = [];
  for (const entry of entries) {
    if (!entry.name.endsWith(".md") || entry.name === mediaRecordGuideFileName) continue;
    const entryPath = path.join(recordsRoot, entry.name);
    if (entry.isSymbolicLink()) {
      throw new CliUserError("素材记录不是普通文件或为符号链接，已拒绝读取：" + mediaRecordsDirectory + "/" + entry.name);
    }
    if (!entry.isFile()) {
      continue;
    }
    await assertNoSymlinkInsideRoot(realRoot, entryPath, "素材记录读取路径");
    const record = parseMediaRecord(await fsp.readFile(entryPath, "utf8"));
    if (record) records.push(record);
  }
  records.sort((left, right) => {
    const keyLeft = mediaIdentityKey(left.identity);
    const keyRight = mediaIdentityKey(right.identity);
    return keyLeft === keyRight ? 0 : keyLeft < keyRight ? -1 : 1;
  });
  return records;
}

/**
 * 把全部素材记录渲染成一份人能读的清单。
 * 四种状态分别显示，不合并成“已完成”。
 */
export function renderMediaOverview(records: readonly MediaRecord[]): string {
  const lines: string[] = [];
  lines.push("素材记录：" + records.length + " 条");
  if (records.length === 0) {
    lines.push("项目里还没有素材记录。生成或导入一次素材后，这里会出现登记项。");
    return lines.join("\n");
  }

  const byCategory = new Map<string, MediaRecord[]>();
  for (const record of records) {
    const label = mediaCategoryLabels[record.identity.category];
    const bucket = byCategory.get(label);
    if (bucket) {
      bucket.push(record);
    } else {
      byCategory.set(label, [record]);
    }
  }

  for (const [label, bucket] of byCategory) {
    lines.push("");
    lines.push("## " + label + "（" + bucket.length + " 条）");
    for (const record of bucket) {
      const selection = record.currentSelection
        ? record.candidates.find((candidate) => candidate.fileName === record.currentSelection)
        : undefined;
      const enabledVariants =
        record.active_variants && record.active_variants.length > 0
          ? record.active_variants.filter((variant) => variant.enabled)
          : record.candidates.filter((candidate) => candidate.selected && Boolean(candidate.subtag)).map((candidate) => ({
              fileName: candidate.fileName,
              subtag: candidate.subtag,
              enabled: true,
              status: candidate.reviewStatus,
              known_defects: candidate.known_defects
            }));
      lines.push("- " + record.displayName + "（" + mediaIdentityKey(record.identity) + "）");
      if (enabledVariants.length > 0) {
        lines.push(
          "  当前选用：已启用 " +
            enabledVariants.length +
            " 张视角图" +
            (selection
              ? "（主选：" +
                formatMediaVersion(selection.version) +
                formatMediaCandidate(selection.candidate) +
                " " +
                selection.fileName +
                "）"
              : "")
        );
        for (const variant of enabledVariants) {
          const variantParts = [
            variant.subtag ? "子标签 " + variant.subtag : undefined,
            variant.fileName,
            "状态 " + mediaReviewStatusLabels[variant.status],
            variant.known_defects && variant.known_defects.length > 0
              ? "已知瑕疵 " + variant.known_defects.join("；")
              : undefined
          ].filter((part): part is string => Boolean(part));
          lines.push("    * " + variantParts.join("｜"));
        }
      } else {
        lines.push(
          "  当前选用：" +
            (selection
              ? formatMediaVersion(selection.version) + formatMediaCandidate(selection.candidate) + " " + selection.fileName
              : "未选")
        );
      }
      if (record.totalCredits !== undefined) {
        lines.push("  总积分：" + String(record.totalCredits));
      }
      for (const candidate of record.candidates) {
        const parts = [
          formatMediaVersion(candidate.version) + formatMediaCandidate(candidate.candidate),
          "平台 " + mediaPlatformStatusLabels[candidate.platformStatus],
          "下载 " + mediaDownloadStatusLabels[candidate.downloadStatus],
          "审核 " + mediaReviewStatusLabels[candidate.reviewStatus],
          "选用 " + (candidate.selected ? mediaSelectionLabels.yes : mediaSelectionLabels.no)
        ];
        if (candidate.subtag) parts.push("子标签 " + candidate.subtag);
        if (candidate.credits !== undefined) parts.push("积分 " + String(candidate.credits));
        if (candidate.known_defects && candidate.known_defects.length > 0) {
          parts.push("已知瑕疵 " + candidate.known_defects.join("；"));
        }
        if (candidate.failureClass) parts.push("失败类型 " + mediaFailureClassLabels[candidate.failureClass]);
        lines.push("    " + parts.join("｜") + "　" + describeMediaCandidateState(candidate));
      }
    }
  }
  return lines.join("\n");
}

export type ShotVideoProgressStatus = "passed" | "generated" | "failed";

export interface MarkShotVideoProgressArgs {
  projectRoot: string;
  shot: string;
  status: ShotVideoProgressStatus;
  credits?: number;
  version?: number;
  note?: string;
}

export interface MarkShotVideoProgressResult {
  recordPath: string;
  record: MediaRecord;
  candidate: MediaCandidateRecord;
  totalCredits?: number;
  summary: string;
}

function normalizeShotObjectId(shot: string): string {
  const trimmed = shot.trim();
  const prefixed = trimmed.match(/^(?:镜头|shot)[-_ ]?(\d+)([a-z]?)(?:[_-].*)?$/iu);
  if (prefixed) {
    return "镜头-" + padDigits(prefixed[1]!, 3) + (prefixed[2] ?? "").toLowerCase();
  }
  const bare = trimmed.match(/^(\d+)([a-z]?)$/iu);
  if (bare) {
    return "镜头-" + padDigits(bare[1]!, 3) + (bare[2] ?? "").toLowerCase();
  }
  throw new CliUserError("无法识别镜头编号「" + shot + "」；支持 shot-001、shot-007a、镜头-001、镜头-007a。");
}

async function resolveShotVideoMediaDirectory(projectRoot: string, objectId: string): Promise<string> {
  const targetCanonical = canonicalMediaObjectId(objectId);
  const contentRoot = path.join(projectRoot, CONTENT_ROOT_DIRECTORY);
  if (await fs.pathExists(contentRoot)) {
    const sceneEntries = await fs.readdir(contentRoot, { withFileTypes: true });
    for (const sceneEntry of sceneEntries) {
      if (!sceneEntry.isDirectory() || !/^场[-_ ]?\d+/u.test(sceneEntry.name)) continue;
      const sceneDirAbs = path.join(contentRoot, sceneEntry.name);
      const groupEntries = await fs.readdir(sceneDirAbs, { withFileTypes: true });
      for (const groupEntry of groupEntries) {
        if (!groupEntry.isDirectory() || !/^镜头组[-_ ]?\d+/u.test(groupEntry.name)) continue;
        const groupDirAbs = path.join(sceneDirAbs, groupEntry.name);
        const shotEntries = await fs.readdir(groupDirAbs, { withFileTypes: true });
        for (const shotEntry of shotEntries) {
          if (!shotEntry.isDirectory() && !(shotEntry.isFile() && shotEntry.name.toLowerCase().endsWith(".md"))) {
            continue;
          }
          const matched = shotEntry.name.match(/^镜头[-_ ]?(\d+)([a-z])?(?:[_-].*)?(?:\.md)?$/iu);
          if (!matched) continue;
          const entryCanonical = "shot-" + padDigits(matched[1]!, 3) + (matched[2] ?? "").toLowerCase();
          if (entryCanonical === targetCanonical) {
            return deriveProcessMediaDirectory({
              category: "video",
              sceneDirectory: sceneEntry.name,
              groupDirectory: groupEntry.name,
              shotDirectory: shotEntry.isDirectory() ? shotEntry.name : shotEntry.name.replace(/\.md$/iu, "")
            });
          }
        }
      }
    }
  }
  return deriveProcessMediaDirectory({ category: "video" });
}

/**
 * 轻量视频生成进度与积分回写（无需复制大体积 MP4 文件）。
 * 更新或创建 `video:镜头-NNN[a]/视频` 记录，将 downloadStatus 置为 `not-downloaded`，
 * 并在 `status === "passed"` 时精确同步 `currentSelection` 与 `selected: true`。
 */
export async function markShotVideoProgress(args: MarkShotVideoProgressArgs): Promise<MarkShotVideoProgressResult> {
  const projectRoot = path.resolve(args.projectRoot);
  const objectId = normalizeShotObjectId(args.shot);
  if (args.credits !== undefined && (typeof args.credits !== "number" || !Number.isFinite(args.credits) || args.credits < 0)) {
    throw new CliUserError("--credits 必须为非负数字。");
  }
  if (args.version !== undefined && (!Number.isInteger(args.version) || args.version < 1)) {
    throw new CliUserError("--version 必须为大于等于 1 的整数。");
  }

  const baseIdentity: MediaIdentity = { category: "video", objectId, purpose: videoPurpose };
  return withMediaLock(mediaIdentityKey(baseIdentity), async () => {
    const existing = await readMediaRecord(projectRoot, baseIdentity);
    const resolvedMediaDir = await resolveShotVideoMediaDirectory(projectRoot, objectId);
    const identity: MediaIdentity = existing?.identity
      ? {
          ...existing.identity,
          mediaDir:
            existing.identity.mediaDir && existing.identity.mediaDir !== deriveProcessMediaDirectory({ category: "video" })
              ? existing.identity.mediaDir
              : resolvedMediaDir
        }
      : {
          ...baseIdentity,
          mediaDir: resolvedMediaDir
        };

    let targetVersion = args.version;
    if (targetVersion === undefined) {
      if (args.status === "passed" && existing) {
        const pendingCandidates = existing.candidates
          .filter(
            (item) =>
              item.candidate === 1 &&
              item.downloadStatus === "not-downloaded" &&
              item.platformStatus === "completed" &&
              item.reviewStatus === "unreviewed"
          )
          .sort((left, right) => right.version - left.version);
        if (pendingCandidates.length > 0) {
          targetVersion = pendingCandidates[0]!.version;
        }
      }
      if (targetVersion === undefined) {
        targetVersion = nextMediaVersion(await existingMediaVersions(projectRoot, identity));
      }
    }

    const existingCandidate = existing?.candidates.find(
      (item) => item.version === targetVersion && item.candidate === 1
    );
    const fileName = existingCandidate?.fileName ?? mediaFileStem(identity, targetVersion, 1) + ".mp4";
    const platformStatus: MediaPlatformStatus = args.status === "failed" ? "failed" : "completed";
    const reviewStatus: MediaReviewStatus = args.status === "passed" ? "accepted" : "unreviewed";
    const selected = args.status === "passed";
    const credits = args.credits !== undefined ? args.credits : existingCandidate?.credits;
    const note = args.note !== undefined ? args.note : existingCandidate?.note;

    const nextCandidate: MediaCandidateRecord = {
      ...(existingCandidate ?? {}),
      version: targetVersion,
      candidate: 1,
      fileName,
      platformStatus,
      downloadStatus: existingCandidate?.downloadStatus === "downloaded" ? "downloaded" : "not-downloaded",
      reviewStatus,
      selected,
      ...(credits !== undefined ? { credits } : {}),
      ...(args.status === "failed" ? { failureClass: "remote-failed" as const } : {}),
      ...(note ? { note } : {})
    };
    if (args.status !== "failed") {
      delete nextCandidate.failureClass;
    }

    const candidates: MediaCandidateRecord[] = [];
    let replaced = false;
    for (const item of existing?.candidates ?? []) {
      if (item.version === targetVersion && item.candidate === 1) {
        candidates.push(nextCandidate);
        replaced = true;
      } else {
        candidates.push(selected ? { ...item, selected: false } : item);
      }
    }
    if (!replaced) {
      candidates.push(nextCandidate);
    }

    let creditSum = 0;
    let hasCredits = false;
    for (const item of candidates) {
      if (typeof item.credits === "number" && Number.isFinite(item.credits)) {
        creditSum += item.credits;
        hasCredits = true;
      }
    }
    const totalCredits = hasCredits
      ? Math.round(creditSum * 1_000_000) / 1_000_000
      : existing?.totalCredits;

    const now = new Date().toISOString();
    const currentSelection = selected
      ? nextCandidate.fileName
      : existing?.currentSelection === nextCandidate.fileName
        ? undefined
        : existing?.currentSelection;
    const record: MediaRecord = {
      identity,
      displayName: existing?.displayName ?? objectId,
      source: existing?.source ?? "generated",
      ...(currentSelection ? { currentSelection } : {}),
      ...(existing?.active_variants ? { active_variants: existing.active_variants } : {}),
      ...(totalCredits !== undefined ? { totalCredits } : {}),
      candidates,
      ...(existing?.notes ? { notes: existing.notes } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now
    };

    await writeMediaRecord(projectRoot, record);
    const relRecordPath = mediaRecordPath(identity);
    const statusText = args.status === "passed" ? "已通过选用" : args.status === "generated" ? "平台已生成（未下载）" : "生成失败";
    const summaryLines = [
      `已更新 ${objectId} 视频进度：${statusText}（${formatMediaVersion(targetVersion)}${formatMediaCandidate(1)} ${fileName}）`,
      `- 素材记录：${relRecordPath}`,
      ...(totalCredits !== undefined ? [`- 累计积分：${totalCredits}`] : []),
      "- 提示：可运行 `content assemble` 刷新 `03_分镜与镜头/00_镜头总表.md` 状态。"
    ];
    return {
      recordPath: relRecordPath,
      record,
      candidate: nextCandidate,
      ...(totalCredits !== undefined ? { totalCredits } : {}),
      summary: summaryLines.join("\n")
    };
  });
}
