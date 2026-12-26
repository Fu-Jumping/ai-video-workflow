/**
 * 素材审阅（B3）：把「素材记录/」里的素材记录投影成 Obsidian 观看层页面。
 *
 * 素材记录仍然是唯一事实源；这里只生成只读展示页面：
 * - 一个总览页（mediaReviewIndexPath），按类别分组列出全部素材；
 * - 每条素材一个单条页（mediaReviewPagePath），展示身份、当前选用与全部候选。
 *
 * 项目里没有「素材记录/」目录（或目录里没有可解析的素材记录）时不生成任何文件，
 * 导出结果与新增本模块之前完全一致。
 */
import crypto from "node:crypto";
import fs from "fs-extra";
import path from "node:path";

import {
  candidateMediaDirectory,
  describeMediaCandidateState,
  describeMediaFile,
  formatMediaCandidate,
  formatMediaVersion,
  listMediaRecords,
  mediaCategoryLabels,
  mediaDownloadStatusLabels,
  mediaIdentityKey,
  mediaPlatformStatusLabels,
  mediaRecordPath,
  mediaRecordsDirectory,
  mediaReviewStatusLabels,
  mediaSelectionLabels,
  mediaSourceLabels,
  mediaTimecodeSeconds,
  resolveMediaCandidateFilePath,
  type MediaCandidateRecord,
  type MediaCategory,
  type MediaIdentity,
  type MediaRecord
} from "../media-records.js";
import {
  deriveCandidateHumanState,
  humanReviewStateLabels,
  primaryMediaCandidate,
  type HumanReviewState
} from "../media-human-state.js";
import { wikiLinkTargetForVaultPath } from "./markdown.js";
import { sanitizeWikiLinkAlias, WINDOWS_RESERVED_DEVICE_NAME_RE } from "./paths.js";
import {
  mediaReviewCategorySubpath,
  mediaReviewDirectory,
  mediaReviewIndexPath,
  mediaReviewPagePath
} from "./routes.js";
import type { ObsidianGeneratedFile } from "./types.js";

/** 总览页的分类顺序与 mediaCategoryLabels 保持一致。 */
const categoryOrder: readonly MediaCategory[] = ["character", "scene", "prop", "style", "transition", "keyframe", "video"];

function escapeCell(value: string): string {
  return value.split("\n").join(" ").split("\r").join(" ").split("|").join("｜").trim();
}

function mediaPagePathFor(record: MediaRecord): string {
  const identity = record.identity;
  return mediaReviewPagePath(identity.category, identity.objectId, identity.purpose);
}

export const UNSAFE_MEDIA_PATH_PLACEHOLDER = "路径不安全或已超出项目目录，已跳过引用";

export function isSafeMediaDisplayPath(candidatePath: string): boolean {
  const trimmed = candidatePath.trim();
  if (!trimmed) return false;
  const normalized = trimmed.replace(/\\/gu, "/");
  if (
    normalized.startsWith("/") ||
    /^[A-Za-z]:/u.test(normalized) ||
    /^(?:file|vscode|cursor):\/\//iu.test(normalized) ||
    /^\/\//u.test(normalized) ||
    trimmed.startsWith("\\\\")
  ) {
    return false;
  }
  const segments = normalized.split("/");
  return !segments.some((segment) => segment === "..");
}

function mediaFileDisplayRelativePath(record: MediaRecord, candidate: MediaCandidateRecord): string {
  if (candidate.relativePath !== undefined && candidate.relativePath.trim().length > 0) {
    const trimmed = candidate.relativePath.trim();
    if (!isSafeMediaDisplayPath(trimmed)) {
      return UNSAFE_MEDIA_PATH_PLACEHOLDER;
    }
    return trimmed.replace(/\\/gu, "/");
  }
  const fallback = candidate.fileName.includes("/")
    ? candidate.fileName.replace(/\\/gu, "/")
    : candidateMediaDirectory(record.identity, candidate) + "/" + candidate.fileName;
  return isSafeMediaDisplayPath(fallback) ? fallback : UNSAFE_MEDIA_PATH_PLACEHOLDER;
}

/**
 * 素材副本在 vault 内的根目录。刻意不放进 routes.ts 的页面目录里：
 * 05_素材审阅/参考素材 与 05_素材审阅/关键帧 存放的是页面，素材副本另起 _素材/ 子树。
 */
const mediaAssetsDirectory = "_素材";

/** 一条需要复制进 vault 的素材文件。 */
export interface MediaReviewAsset {
  /** 源文件在项目内的绝对路径（复制源）。 */
  sourcePath: string;
  /** 源文件在项目内的相对路径（POSIX，用于「文件缺失」提示）。 */
  relativePath: string;
  /** 复制到 vault 之后的 vault 内相对路径。 */
  vaultPath: string;
  /** 页面里应使用的 vault 内 wiki 嵌入目标。 */
  embedTarget: string;
  /** 源文件当前是否存在；不存在时只提示「文件缺失」，不复制也不抛错。 */
  exists: boolean;
  /** 候选路径越界或为绝对路径时标 true，渲染层只输出安全占位文案。 */
  unsafePath?: boolean;
}

function sanitizeMediaAssetFileName(raw: string): string {
  const normalized = raw.replace(/\\/gu, "/").replace(/^[A-Za-z]:/u, "");
  const leaf = path.posix.basename(normalized);
  let cleaned = leaf
    .replace(/[\u0000-\u001f\u007f<>:"|?*\[\]#^]/gu, "")
    .trim()
    .replace(/[. ]+$/u, "");
  let isFallback = false;
  if (!cleaned || cleaned === "." || cleaned === "..") {
    cleaned = "asset";
    isFallback = true;
  }
  const isReserved = WINDOWS_RESERVED_DEVICE_NAME_RE.test(cleaned);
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

/** 素材副本的 vault 内路径：05_素材审阅/_素材/<类别子目录>/<objectId>/<purpose>/<文件名>。 */
function mediaAssetVaultPath(
  record: MediaRecord,
  candidate: MediaCandidateRecord,
  disambiguator?: string
): string {
  const identity = record.identity;
  const categorySubpath = mediaReviewCategorySubpath(identity.category);
  const objectId = sanitizeMediaAssetFileName(identity.objectId);
  const purpose = sanitizeMediaAssetFileName(identity.purpose);
  const baseFileName = sanitizeMediaAssetFileName(candidate.fileName);
  let fileName = baseFileName;
  if (disambiguator) {
    const ext = path.posix.extname(baseFileName);
    const stem = ext ? baseFileName.slice(0, -ext.length) : baseFileName;
    fileName = `${stem}__${disambiguator}${ext}`;
  }
  return [mediaReviewDirectory, mediaAssetsDirectory, categorySubpath, objectId, purpose, fileName].join("/");
}

/**
 * 算出「需要复制进 vault 的素材文件」清单。
 *
 * 外部 vault 里没有项目的 outputs/ 目录，所以页面不能再用项目相对路径嵌入；
 * 这份清单同时被页面渲染（决定嵌入目标）和导出流程（真正复制）使用。
 * 没有素材记录时返回空数组，导出行为与新增本功能之前完全一致。
 */
export async function planMediaReviewAssets(projectRoot: string): Promise<MediaReviewAsset[]> {
  const records = await readProjectMediaRecords(projectRoot);
  return (await planAssetsForRecordsWithSlots(projectRoot, records)).assets;
}

interface PlannedAssetsResult {
  assets: MediaReviewAsset[];
  assetBySlotKey: Map<string, MediaReviewAsset>;
}

async function planAssetsForRecordsWithSlots(projectRoot: string, records: MediaRecord[]): Promise<PlannedAssetsResult> {
  const basePathCounts = new Map<string, number>();
  for (const record of records) {
    for (const candidate of record.candidates) {
      const basePathKey = mediaAssetVaultPath(record, candidate).toLowerCase();
      basePathCounts.set(basePathKey, (basePathCounts.get(basePathKey) ?? 0) + 1);
    }
  }

  const assets = new Map<string, MediaReviewAsset>();
  const usedVaultPathKeys = new Map<string, string>();
  const assetBySlotKey = new Map<string, MediaReviewAsset>();

  for (const record of records) {
    for (const candidate of record.candidates) {
      const slotKey = mediaCandidateSlotKey(record.identity, candidate);
      const resolved = resolveMediaCandidateFilePath(projectRoot, record, candidate);
      const unsafePath = resolved === null;
      const relativePath = resolved?.relativePath ?? UNSAFE_MEDIA_PATH_PLACEHOLDER;
      const sourcePath = resolved?.absolutePath ?? "";
      const sourceIdentityKey = unsafePath ? `unsafe:${slotKey}` : sourcePath;
      const hashInputRel = resolved?.relativePath ?? (candidate.relativePath ?? candidate.fileName);
      const basePath = mediaAssetVaultPath(record, candidate);
      const needsDisambiguation = (basePathCounts.get(basePath.toLowerCase()) ?? 0) > 1;

      let vaultPath = basePath;
      if (needsDisambiguation) {
        const shortHash = crypto
          .createHash("sha256")
          .update(`${mediaIdentityKey(record.identity)}|${hashInputRel}|${candidate.fileName}`, "utf8")
          .digest("hex")
          .slice(0, 8);
        const token = `${formatMediaVersion(candidate.version)}_${formatMediaCandidate(candidate.candidate)}_${shortHash}`;
        vaultPath = mediaAssetVaultPath(record, candidate, token);
      }

      // 若消歧后仍撞到不同源文件，按序号递增确保不同候选绝不互覆
      let collisionSuffix = 2;
      while (true) {
        const keyLower = vaultPath.toLowerCase();
        const existingSource = usedVaultPathKeys.get(keyLower);
        if (existingSource === undefined || existingSource === sourceIdentityKey) {
          break;
        }
        const shortHash = crypto
          .createHash("sha256")
          .update(`${mediaIdentityKey(record.identity)}|${hashInputRel}|${candidate.fileName}|${collisionSuffix}`, "utf8")
          .digest("hex")
          .slice(0, 8);
        const token = `${formatMediaVersion(candidate.version)}_${formatMediaCandidate(candidate.candidate)}_${shortHash}_${collisionSuffix}`;
        vaultPath = mediaAssetVaultPath(record, candidate, token);
        collisionSuffix += 1;
      }

      const keyLower = vaultPath.toLowerCase();
      let asset = assets.get(vaultPath);
      if (!asset) {
        asset = {
          sourcePath,
          relativePath,
          vaultPath,
          embedTarget: wikiLinkTargetForVaultPath(vaultPath),
          exists: !unsafePath && (await fs.pathExists(sourcePath)),
          ...(unsafePath ? { unsafePath: true } : {})
        };
        assets.set(vaultPath, asset);
        usedVaultPathKeys.set(keyLower, sourceIdentityKey);
      }
      assetBySlotKey.set(slotKey, asset);
    }
  }
  return { assets: [...assets.values()], assetBySlotKey };
}

function linkToIndexPage(label: string): string {
  return "[[" + wikiLinkTargetForVaultPath(mediaReviewIndexPath) + "|" + sanitizeWikiLinkAlias(label) + "]]";
}

function linkToRecordPage(record: MediaRecord, label?: string): string {
  return "[[" + wikiLinkTargetForVaultPath(mediaPagePathFor(record)) + "|" + sanitizeWikiLinkAlias(label ?? record.displayName) + "]]";
}

/** 候选在展示层的稳定键：身份键 + 文件名（保留兼容导出签名）。 */
export function mediaCandidateKey(identity: MediaIdentity, fileName: string): string {
  return mediaIdentityKey(identity) + "|" + fileName;
}

/** 同记录多候选同名消歧键：纳入版本、候选号与相对路径，杜绝同名候选互覆错图与四态误判。 */
export function mediaCandidateSlotKey(identity: MediaIdentity, candidate: MediaCandidateRecord): string {
  const rel = (candidate.relativePath ?? "").trim().replace(/\\/gu, "/");
  return `${mediaIdentityKey(identity)}|v${candidate.version}|c${candidate.candidate}|${candidate.fileName}|${rel}`;
}

export function resolveCandidateAsset(
  record: MediaRecord,
  candidate: MediaCandidateRecord,
  display: MediaReviewDisplay
): MediaReviewAsset | undefined {
  return (
    display.assetsByCandidate.get(mediaCandidateSlotKey(record.identity, candidate)) ??
    display.assetsByCandidate.get(mediaCandidateKey(record.identity, candidate.fileName))
  );
}

export function resolveCandidateHumanState(
  record: MediaRecord,
  candidate: MediaCandidateRecord,
  humanStates: Map<string, HumanReviewState>
): HumanReviewState {
  return (
    humanStates.get(mediaCandidateSlotKey(record.identity, candidate)) ??
    humanStates.get(mediaCandidateKey(record.identity, candidate.fileName)) ??
    "not-ready"
  );
}

/** 素材审阅页一次构建的展示数据：记录、素材副本、按候选索引与四态。 */
export interface MediaReviewDisplay {
  records: MediaRecord[];
  /** vaultPath -> asset */
  assets: Map<string, MediaReviewAsset>;
  /** mediaCandidateSlotKey / mediaCandidateKey -> asset */
  assetsByCandidate: Map<string, MediaReviewAsset>;
  /** mediaCandidateSlotKey / mediaCandidateKey -> 四态 */
  humanStates: Map<string, HumanReviewState>;
}

/**
 * 读取全部素材记录、规划素材副本，并按候选计算当前文件哈希与四态。
 *
 * 导出流程只调用这一次：素材页、镜头页与分镜页共用同一份哈希结果，
 * 不在各处重复读记录或重复算哈希。
 */
export async function buildMediaReviewDisplay(projectRoot: string): Promise<MediaReviewDisplay> {
  const records = await readProjectMediaRecords(projectRoot);
  const planned = await planAssetsForRecordsWithSlots(projectRoot, records);
  const assets = new Map<string, MediaReviewAsset>();
  for (const asset of planned.assets) {
    assets.set(asset.vaultPath, asset);
  }
  const assetsByCandidate = new Map<string, MediaReviewAsset>();
  const humanStates = new Map<string, HumanReviewState>();
  for (const record of records) {
    const primary = primaryMediaCandidate(record);
    for (const candidate of record.candidates) {
      const slotKey = mediaCandidateSlotKey(record.identity, candidate);
      const legacyKey = mediaCandidateKey(record.identity, candidate.fileName);
      const asset = planned.assetBySlotKey.get(slotKey);
      if (asset) {
        assetsByCandidate.set(slotKey, asset);
        if (!assetsByCandidate.has(legacyKey) || candidate === primary) {
          assetsByCandidate.set(legacyKey, asset);
        }
      }
      const described = asset && asset.exists ? await describeMediaFile(asset.sourcePath) : undefined;
      const state = deriveCandidateHumanState({ candidate, currentSha256: described?.sha256 });
      humanStates.set(slotKey, state);
      if (!humanStates.has(legacyKey) || candidate === primary) {
        humanStates.set(legacyKey, state);
      }
    }
  }
  return { records, assets, assetsByCandidate, humanStates };
}

/** 一条素材记录的主候选四态；没有主候选时按「还没准备好」处理。 */
export function recordHumanReviewState(
  record: MediaRecord,
  humanStates: Map<string, HumanReviewState>
): HumanReviewState {
  const candidate = primaryMediaCandidate(record);
  if (!candidate) {
    return "not-ready";
  }
  return resolveCandidateHumanState(record, candidate, humanStates);
}

function selectedCandidate(record: MediaRecord): MediaCandidateRecord | undefined {
  return primaryMediaCandidate(record);
}

function describeCurrentSelection(record: MediaRecord): string {
  const selected = selectedCandidate(record);
  if (!selected) {
    return "尚未选用";
  }
  return formatMediaVersion(selected.version) + " / " + formatMediaCandidate(selected.candidate);
}

function compareRecords(left: MediaRecord, right: MediaRecord): number {
  const leftIndex = categoryOrder.indexOf(left.identity.category);
  const rightIndex = categoryOrder.indexOf(right.identity.category);
  if (leftIndex !== rightIndex) {
    return leftIndex - rightIndex;
  }
  const byObject = left.identity.objectId.localeCompare(right.identity.objectId, "zh-Hans-CN");
  return byObject !== 0 ? byObject : left.identity.purpose.localeCompare(right.identity.purpose, "zh-Hans-CN");
}

/** 读取项目里全部素材记录；目录不存在时返回空数组（复用 listMediaRecords 软链隔离）。 */
export async function readProjectMediaRecords(projectRoot: string): Promise<MediaRecord[]> {
  const records = await listMediaRecords(projectRoot);
  return [...records].sort(compareRecords);
}

/** 校验用：每条素材记录应当存在的那一页，以及它对应的素材记录。 */
export async function expectedMediaReviewPages(
  projectRoot: string
): Promise<{ pagePath: string; recordPath: string }[]> {
  const records = await readProjectMediaRecords(projectRoot);
  return records.map((record) => ({
    pagePath: mediaPagePathFor(record),
    recordPath: mediaRecordPath(record.identity)
  }));
}

function renderIndexRow(record: MediaRecord, humanStates: Map<string, HumanReviewState>): string {
  const selected = selectedCandidate(record);
  const humanState = humanStateFor(record, selected, humanStates);
  const cells = [
    escapeCell(record.displayName),
    escapeCell(describeCurrentSelection(record)),
    selected ? mediaPlatformStatusLabels[selected.platformStatus] : "-",
    selected ? mediaDownloadStatusLabels[selected.downloadStatus] : "-",
    selected ? mediaReviewStatusLabels[selected.reviewStatus] : "-",
    selected && selected.selected ? mediaSelectionLabels.yes : mediaSelectionLabels.no,
    humanReviewStateLabels[humanState],
    linkToRecordPage(record, "打开单条页")
  ];
  return "| " + cells.join(" | ") + " |";
}

function humanStateFor(
  record: MediaRecord,
  candidate: MediaCandidateRecord | undefined,
  humanStates: Map<string, HumanReviewState>
): HumanReviewState {
  if (!candidate) {
    return "not-ready";
  }
  return resolveCandidateHumanState(record, candidate, humanStates);
}

function renderIndexCategorySection(
  category: MediaCategory,
  bucket: MediaRecord[],
  order: number,
  humanStates: Map<string, HumanReviewState>
): string {
  const heading = "## " + order + ". " + mediaCategoryLabels[category];
  if (bucket.length === 0) {
    return heading + "\n\n- 暂无" + mediaCategoryLabels[category] + "素材记录。\n";
  }
  const rows = [
    "| 展示名 | 当前选用 | 平台状态 | 下载状态 | 审核状态 | 是否选用 | 人工审核 | 单条页 |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...bucket.map((record) => renderIndexRow(record, humanStates))
  ];
  return heading + "\n\n" + rows.join("\n") + "\n";
}

interface PriorityEntry {
  record: MediaRecord;
  candidate: MediaCandidateRecord;
  state: HumanReviewState;
  asset?: MediaReviewAsset;
}

/**
 * 优先队列只从素材记录派生，是「快捷入口」而不是第五种状态。
 * 「新落盘未审」覆盖刚下载、还没选用的候选：四态里它们仍是「还没准备好」，
 * 但对人来说这就是「等我看一眼」，所以在此单独冒头，且不改 deriveCandidateHumanState。
 */
function priorityEntries(
  display: MediaReviewDisplay,
  predicate: (state: HumanReviewState, candidate: MediaCandidateRecord, asset: MediaReviewAsset | undefined) => boolean
): PriorityEntry[] {
  const entries: PriorityEntry[] = [];
  for (const record of display.records) {
    for (const candidate of record.candidates) {
      const state = resolveCandidateHumanState(record, candidate, display.humanStates);
      const asset = resolveCandidateAsset(record, candidate, display);
      if (!predicate(state, candidate, asset)) continue;
      entries.push({
        record,
        candidate,
        state,
        ...(asset ? { asset } : {})
      });
    }
  }
  return entries.sort((left, right) => {
    const byUpdated = right.record.updatedAt.localeCompare(left.record.updatedAt);
    if (byUpdated !== 0) return byUpdated;
    return right.candidate.version - left.candidate.version || right.candidate.candidate - left.candidate.candidate;
  });
}

function renderPrioritySection(heading: string, emptyHint: string, entries: PriorityEntry[]): string[] {
  const lines = [
    heading,
    "",
    "> 这里是素材记录的只读快捷入口，按最近更新排序；不改变四态定义，审核结论仍请写回素材记录。",
    ""
  ];
  if (entries.length === 0) {
    lines.push("- " + emptyHint);
    return lines;
  }
  for (const { record, candidate, state, asset } of entries) {
    lines.push(
      "- " +
        linkToRecordPage(record, record.displayName) +
        " — " +
        formatMediaVersion(candidate.version) +
        " / " +
        formatMediaCandidate(candidate.candidate) +
        "，" +
        escapeCell(candidate.fileName) +
        "；下载 **" +
        mediaDownloadStatusLabels[candidate.downloadStatus] +
        "**，审核 **" +
        mediaReviewStatusLabels[candidate.reviewStatus] +
        "**，选用 **" +
        (candidate.selected ? mediaSelectionLabels.yes : mediaSelectionLabels.no) +
        "**，人工审核 **" +
        humanReviewStateLabels[state] +
        "**"
    );
    if (asset?.exists) {
      const seconds = record.identity.category === "video" ? mediaTimecodeSeconds(candidate.timecode) : undefined;
      lines.push("  ![[" + asset.embedTarget + (seconds !== undefined ? "#t=" + String(seconds) : "") + "]]");
    }
  }
  return lines;
}

function renderIndexPage(display: MediaReviewDisplay): ObsidianGeneratedFile {
  const records = display.records;
  const humanStates = display.humanStates;
  const grouped = new Map<MediaCategory, MediaRecord[]>();
  for (const category of categoryOrder) {
    grouped.set(category, []);
  }
  for (const record of records) {
    grouped.get(record.identity.category)?.push(record);
  }
  const visibleCategories = categoryOrder.filter(
    (category) => category !== "transition" || (grouped.get("transition")?.length ?? 0) > 0
  );
  const summary = visibleCategories
    .map((category) => mediaCategoryLabels[category] + " " + (grouped.get(category)?.length ?? 0) + " 条")
    .join(" / ");
  const sections = visibleCategories.map((category, index) =>
    renderIndexCategorySection(category, grouped.get(category) ?? [], index + 1, humanStates)
  );

  const waiting = priorityEntries(display, (state, candidate, asset) => {
    if (state === "waiting") return true;
    return (
      candidate.reviewStatus === "unreviewed" &&
      candidate.downloadStatus === "downloaded" &&
      !candidate.selected &&
      asset?.exists === true
    );
  });
  const recheck = priorityEntries(display, (state) => state === "needs-recheck");
  const priority = [
    ...renderPrioritySection("## 待我审阅 / 新落盘未审", "暂无待审阅的新候选。", waiting),
    "",
    ...renderPrioritySection("## 改过了需要重看", "暂无改过了需要重看的候选。", recheck),
    ""
  ];

  const content = [
    "# 素材总览",
    "",
    "素材记录（" + mediaRecordsDirectory + "/）是素材的唯一事实源；本页与每条素材页只是它的只读展示，审核结论请写回素材记录。",
    "",
    "- 素材记录数：" + records.length,
    "- 分类：" + summary,
    "- 人工审核：" + humanReviewStateLabels["not-ready"] + " / " + humanReviewStateLabels.waiting + " / " +
      humanReviewStateLabels.accepted + " / " + humanReviewStateLabels["needs-recheck"],
    "",
    ...priority,
    ...sections
  ].join("\n");
  return { vaultPath: mediaReviewIndexPath, content };
}

function renderCandidateRow(candidate: MediaCandidateRecord, humanState: HumanReviewState): string {
  const cells = [
    formatMediaVersion(candidate.version),
    formatMediaCandidate(candidate.candidate),
    escapeCell(candidate.fileName),
    mediaPlatformStatusLabels[candidate.platformStatus],
    mediaDownloadStatusLabels[candidate.downloadStatus],
    mediaReviewStatusLabels[candidate.reviewStatus],
    candidate.selected ? mediaSelectionLabels.yes : mediaSelectionLabels.no,
    humanReviewStateLabels[humanState],
    escapeCell(describeMediaCandidateState(candidate)),
    escapeCell(candidate.note ?? (candidate.failureClass ? "失败分类：" + candidate.failureClass : "-"))
  ];
  return "| " + cells.join(" | ") + " |";
}

function renderCandidateFileSection(record: MediaRecord, display: MediaReviewDisplay): string[] {
  if (record.candidates.length === 0) {
    return ["- 暂无候选。"];
  }
  const blocks: string[] = [];
  for (const candidate of record.candidates) {
    const asset = resolveCandidateAsset(record, candidate, display);
    const isUnsafe = asset?.unsafePath === true;
    const relativePath = isUnsafe
      ? UNSAFE_MEDIA_PATH_PLACEHOLDER
      : (asset?.relativePath ?? mediaFileDisplayRelativePath(record, candidate));
    const seconds = record.identity.category === "video" ? mediaTimecodeSeconds(candidate.timecode) : undefined;
    const embed = asset?.exists
      ? "![[" + asset.embedTarget + (seconds !== undefined ? "#t=" + String(seconds) : "") + "]]"
      : isUnsafe || relativePath === UNSAFE_MEDIA_PATH_PLACEHOLDER
        ? UNSAFE_MEDIA_PATH_PLACEHOLDER
        : "文件缺失：" + relativePath;
    blocks.push("### " + formatMediaVersion(candidate.version) + " / " + formatMediaCandidate(candidate.candidate), "", embed);
    if (candidate.timecode) {
      blocks.push("", "时间位置：" + candidate.timecode);
    }
    if (seconds !== undefined) {
      blocks.push("", "> 时间位置只作文字提示：Obsidian 播放器是否按 #t= 跳到该时间点取决于实际环境。");
    }
  }
  return blocks;
}

function renderRecordPage(
  record: MediaRecord,
  display: MediaReviewDisplay
): ObsidianGeneratedFile {
  const identity = record.identity;
  const humanStates = display.humanStates;
  const selected = selectedCandidate(record);
  const selectedState = humanStateFor(record, selected, humanStates);
  const candidateTable = [
    "| 版本 | 候选 | 文件 | 平台 | 下载 | 审核 | 选用 | 人工审核 | 当前状态 | 说明 |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...record.candidates.map((candidate) =>
      renderCandidateRow(candidate, humanStateFor(record, candidate, humanStates))
    )
  ];
  const fileBlocks = renderCandidateFileSection(record, display);
  const selectionLines = selected
    ? [
        "- 选用：**" + describeCurrentSelection(record) + "**（" + selected.fileName + "）",
        "- 平台状态：" + mediaPlatformStatusLabels[selected.platformStatus],
        "- 下载状态：" + mediaDownloadStatusLabels[selected.downloadStatus],
        "- 审核状态：" + mediaReviewStatusLabels[selected.reviewStatus],
        "- 人工审核：**" + humanReviewStateLabels[selectedState] + "**"
      ]
    : ["- 尚未选用任何候选。", "- 人工审核：**" + humanReviewStateLabels[humanStateFor(record, undefined, humanStates)] + "**"];
  const content = [
    "# " + record.displayName,
    "",
    "返回：" + linkToIndexPage("素材总览"),
    "",
    "## 1. 身份",
    "",
    "- 类别：" + mediaCategoryLabels[identity.category],
    "- 对象编号：" + identity.objectId,
    "- 用途：" + identity.purpose,
    "- 身份键：" + mediaIdentityKey(identity),
    "- 素材记录：" + mediaRecordPath(identity),
    "- 来源：" + (mediaSourceLabels[record.source] ?? record.source),
    "",
    "## 2. 当前选用",
    "",
    ...selectionLines,
    "",
    "## 3. 候选",
    "",
    ...(record.candidates.length > 0 ? candidateTable : ["- 暂无候选。"]),
    "",
    "## 4. 候选文件",
    "",
    ...fileBlocks,
    ...(record.notes ? ["", "## 5. 备注", "", record.notes] : [])
  ].join("\n");
  return { vaultPath: mediaPagePathFor(record), content };
}

/** 生成素材审阅页；没有素材记录时返回空数组（导出结果不变）。 */
export async function renderMediaReviewFiles(
  projectRoot: string,
  display?: MediaReviewDisplay
): Promise<ObsidianGeneratedFile[]> {
  const resolved = display ?? (await buildMediaReviewDisplay(projectRoot));
  if (resolved.records.length === 0) {
    return [];
  }
  const files: ObsidianGeneratedFile[] = [renderIndexPage(resolved)];
  for (const record of resolved.records) {
    files.push(renderRecordPage(record, resolved));
  }
  return files;
}
