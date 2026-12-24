import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

import { loadMaterialIndex, type MaterialIndex } from "cranefilm/lib/content-assemble";
import { primaryMediaCandidate, type HumanReviewState } from "cranefilm/lib/media-human-state";
import {
  DEFAULT_IMAGE_MODEL_KEY,
  DEFAULT_VIDEO_MODEL_KEY,
  findModelByKey,
  getDefaultVideoMode,
  getImageModeType,
  resolveLegacyVideoModelKey,
  validateModelSettings,
} from "cranefilm/lib/libtv/model-catalog";
import { MODEL_PRICING_UPDATED_AT, estimateGenerationCredits } from "cranefilm/lib/libtv/model-pricing";
import {
  canonicalMediaObjectId,
  canonicalMediaPurpose,
  generationBatchesDirectory,
  mediaCategoryLabels,
  mediaIdentityCanonicalKey,
  mediaLibraryDirectory,
  mediaOutputDirectory,
  mediaPurposeDisplayName,
  parseMediaBatchRecord,
  resolveSafeProjectRelativePath,
  videoPurpose,
  type MediaCandidateRecord,
  type MediaRecord,
} from "cranefilm/lib/media-records";
import { readProjectConfig } from "cranefilm/lib/project-config";
import { settingMediaIdentity } from "cranefilm/lib/setting-media";

import { readMediaReviewStore, type MediaReviewRead } from "../persist/media-review-store.js";
import { listReferences } from "../references/library.js";
import type { ReferenceAdherenceStrength, ReferenceIntentTag, ReferenceViewItem } from "../references/types.js";
import { checkVideoDuration } from "./model-duration.js";
import { readStep4Workspace, readStep5Workspace } from "./prompt-workspace.js";
import { mediaAssetViewOf, type ProjectSnapshot } from "./read-model.js";
import { notOpenError, type ProjectSession } from "./session.js";
import { readSettingMediaChain, type SettingMediaKind } from "./setting-media.js";
import { scanStep2SettingsCatalog, type Step2CatalogEntity } from "./setting-rename.js";
import { candidateNeedsStructureRecheck, pendingStructureRechecks } from "./structure-recheck.js";
import { resolveCatalogModelKey, simulatedUnitCost, type GenerationPlatformName } from "../tasks/batch-authorization.js";
import type { StructuredToolResult } from "./read-types.js";

export type GenerationKindGroup = "setting" | "keyframe" | "video";

export interface GenerationCatalogRefItem {
  path: string;
  version: string;
  sha256: string;
  referenceId?: string;
  cropId?: string;
  intent?: ReferenceIntentTag;
  characterSubtype?: "face_only" | "full_outfit";
  strength?: ReferenceAdherenceStrength;
  label: string;
}

export interface GenerationCatalogItem {
  catalogKey: string;
  kindGroup: GenerationKindGroup;
  category: "character" | "scene" | "prop" | "style" | "transition" | "keyframe" | "video";
  objectId: string;
  objectLabel: string;
  purpose: string;
  purposeLabel: string;
  sceneId?: string;
  shotId?: string;
  settingKind?: SettingMediaKind;
  prompt: string;
  promptSummary: string;
  promptReady: boolean;
  references: GenerationCatalogRefItem[];
  model: string;
  modeType?: string;
  aspect: string;
  duration?: string;
  count: number;
  estimatedCredits: number;
  status: "missing" | "needs-recheck" | "unreviewed";
  statusLabel: string;
  hasActiveTask: boolean;
  hasUnpickedCandidates: boolean;
  unpickedCandidateCount: number;
  keyframeGatePassed?: boolean;
  defaultSelected: boolean;
  route: "settings" | "images" | "videos";
  routeParams?: Record<string, string>;
}

export interface GenerationCatalogData {
  checkedAt: string;
  activePlatform: GenerationPlatformName;
  effectivePlatform: GenerationPlatformName;
  libtvReady: boolean;
  pricingUpdatedAt: string;
  defaultImageModel: string;
  defaultVideoModel: string;
  summary: {
    total: number;
    setting: number;
    keyframe: number;
    video: number;
    missing: number;
    needsRecheck: number;
    unreviewed: number;
  };
  items: GenerationCatalogItem[];
}

export interface PickingActiveVariantItem {
  fileName: string;
  subtag?: string;
  enabled: boolean;
  status: "unreviewed" | "accepted" | "rejected";
  knownDefects?: string[];
}

export interface PickingCandidateItem {
  version: number;
  candidate: number;
  fileName: string;
  relativePath?: string;
  fileFound: boolean;
  selected: boolean;
  primary: boolean;
  humanState: HumanReviewState;
  humanStateLabel: string;
  reviewStatusLabel: string;
  reviewReason?: string;
  markedNeedsRecheck?: boolean;
  platformStatus: string;
  downloadStatus: string;
  subtag?: string;
  knownDefects?: string[];
  source?: "imported" | "generated";
  platform?: string;
  model?: string;
  prompt?: string;
  note?: string;
  sourceUrl?: string;
  taskId?: string;
  createdAt?: string;
}

export interface PickingQueueEntry {
  entryKey: string;
  identityKey: string;
  kindGroup: GenerationKindGroup;
  category: "character" | "scene" | "prop" | "style" | "transition" | "keyframe" | "video";
  categoryLabel: string;
  objectId: string;
  objectLabel: string;
  purpose: string;
  purposeLabel: string;
  sceneId?: string;
  shotId?: string;
  settingId?: string;
  settingKind?: SettingMediaKind;
  displayName: string;
  mediaType: "image" | "video";
  aspect?: string;
  durationSec?: number;
  model?: string;
  prompt?: string;
  references: Array<{ label: string; path?: string; version?: string }>;
  hasSelection: boolean;
  allReady: boolean;
  needsPick: boolean;
  upstreamChanged: boolean;
  upstreamReason?: string;
  selectedCandidate: { version: number; candidate: number; fileName: string; relativePath?: string } | null;
  candidates: PickingCandidateItem[];
  activeVariants?: PickingActiveVariantItem[];
  jumpRoute: "settings" | "images" | "videos";
  jumpParams: Record<string, string>;
}

export interface GenerationPickingQueueData {
  derivedAt: string;
  counts: {
    total: number;
    unpicked: number;
    setting: number;
    keyframe: number;
    video: number;
    selected: number;
    upstreamChanged: number;
  };
  items: PickingQueueEntry[];
}

const RAW_OBJECT_ID_PATTERN = /(?:chr|sta|ang|scn|prop|sty|rev)-[0-9a-f]{6,}|\bshot-\d+[a-z]?\b|\b[0-9a-f]{24}\b/iu;

function orphanSettingFallbackLabel(category: string, purpose: string): string {
  if (category === "character") {
    return purpose === "state" ? "未命名角色状态设定图" : "未命名角色设定图";
  }
  if (category === "scene") {
    return purpose === "angle" ? "未命名场景角度设定图" : "未命名场景设定图";
  }
  if (category === "prop") return "未命名道具设定图";
  if (category === "style") return "未命名风格设定图";
  return "未命名设定条目";
}

function cleanOrphanDisplayName(raw: string | undefined, fallback: string): string {
  const trimmed = raw?.trim() ?? "";
  if (trimmed.length === 0 || RAW_OBJECT_ID_PATTERN.test(trimmed)) {
    return fallback;
  }
  return trimmed;
}

function summarizePrompt(prompt: string): string {
  const collapsed = prompt.replace(/\s+/gu, " ").trim();
  if (collapsed.length <= 72) return collapsed;
  return `${collapsed.slice(0, 72)}…`;
}

function settingKindAndCategory(entity: Pick<Step2CatalogEntity, "entityId" | "category">): {
  kind: SettingMediaKind;
  category: "character" | "scene" | "prop" | "style";
  purpose: string;
} {
  // 优先按 Step 2 文档解析出的 entity.category 映射，前缀仅作回退
  switch (entity.category) {
    case "state":
      return { kind: "state", category: "character", purpose: "state" };
    case "angle":
      return { kind: "angle", category: "scene", purpose: "angle" };
    case "scene":
      return { kind: "scene-foundation", category: "scene", purpose: "scene-foundation" };
    case "prop":
      return { kind: "prop", category: "prop", purpose: "prop" };
    case "style":
      return { kind: "style", category: "style", purpose: "style" };
    case "character":
      return { kind: "foundation", category: "character", purpose: "foundation" };
    default: {
      const entityId = entity.entityId;
      if (entityId.startsWith("sta-")) return { kind: "state", category: "character", purpose: "state" };
      if (entityId.startsWith("ang-")) return { kind: "angle", category: "scene", purpose: "angle" };
      if (entityId.startsWith("scn-")) return { kind: "scene-foundation", category: "scene", purpose: "scene-foundation" };
      if (entityId.startsWith("prop-")) return { kind: "prop", category: "prop", purpose: "prop" };
      if (entityId.startsWith("sty-")) return { kind: "style", category: "style", purpose: "style" };
      return { kind: "foundation", category: "character", purpose: "foundation" };
    }
  }
}

function settingKindFromPurpose(category: string, purpose: string): SettingMediaKind | undefined {
  if (purpose === "state") return "state";
  if (purpose === "angle") return "angle";
  if (purpose === "scene-foundation") return "scene-foundation";
  if (purpose === "prop" || category === "prop") return "prop";
  if (purpose === "style" || category === "style") return "style";
  if (purpose === "foundation" || category === "character") return "foundation";
  if (category === "scene") return "scene-foundation";
  return undefined;
}

function sanitizeSettingPromptText(raw: string): string {
  return raw
    .replace(/\bID\s*[:：]\s*(?:chr|scn|sta|ang|prp|prop|sty)-[0-9a-f]+\s*[;；]?\s*/giu, "")
    .replace(/\s*[;；]\s*(?=[;；])/gu, "")
    .trim();
}

function extractSettingPrompt(entity: Step2CatalogEntity): { prompt: string; promptReady: boolean } {
  const preferredKeys = ["生图提示词", "参考图提示词", "提示词", "视觉描述", "外貌特征", "画面描述", "质感描述", "造型特征"];
  for (const key of preferredKeys) {
    const matched = entity.fields.find((field) => field.label.includes(key) && field.value.trim().length > 0);
    if (matched !== undefined) {
      const cleaned = sanitizeSettingPromptText(matched.value.trim());
      if (cleaned.length > 0) return { prompt: cleaned, promptReady: true };
    }
  }
  const summaryParts = entity.fields
    .filter((field) => {
      const lbl = field.label.trim();
      return field.value.trim().length > 0 && !lbl.includes("编号") && !lbl.includes("状态") && !/^(?:id|ID)$/u.test(lbl);
    })
    .slice(0, 4)
    .map((field) => `${field.label}：${sanitizeSettingPromptText(field.value.trim())}`)
    .filter((line) => !line.endsWith("："));
  if (summaryParts.length > 0) {
    return { prompt: `${entity.name}，${summaryParts.join("；")}`, promptReady: true };
  }
  const trimmedName = entity.name.trim();
  return {
    prompt: trimmedName.length > 0 ? `${trimmedName}，角色/场景设定标准参考图` : "",
    promptReady: false,
  };
}

const MAX_MEDIA_HASH_CACHE_ENTRIES = 10_000;

interface CachedMediaHashEntry {
  mtimeMs: number;
  size: number;
  sha256: string;
}

const mediaHashCache = new Map<string, CachedMediaHashEntry>();
let mediaHashCacheHits = 0;
let mediaHashCacheMisses = 0;

export function clearMediaHashCache(): void {
  mediaHashCache.clear();
  mediaHashCacheHits = 0;
  mediaHashCacheMisses = 0;
}

export function getMediaHashCacheStats(): { size: number; hits: number; misses: number } {
  return {
    size: mediaHashCache.size,
    hits: mediaHashCacheHits,
    misses: mediaHashCacheMisses,
  };
}

function normalizeCachePath(absPath: string): string {
  const resolved = path.resolve(absPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isInsideRealRoot(realRoot: string, realTarget: string): boolean {
  const normRoot = normalizeCachePath(realRoot);
  const normTarget = normalizeCachePath(realTarget);
  const rel = path.relative(normRoot, normTarget);
  return rel !== "" && rel !== "." && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function hashFileStreaming(absPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(absPath, { highWaterMark: 64 * 1024 });
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

const CANDIDATE_STAT_CONCURRENCY = 24;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  for (let i = 0; i < items.length; i += concurrency) {
    const slice = items.slice(i, i + concurrency);
    const chunkResults = await Promise.all(slice.map((item) => fn(item)));
    for (let j = 0; j < chunkResults.length; j += 1) {
      results[i + j] = chunkResults[j]!;
    }
  }
  return results;
}

async function cachedDescribeCandidatePath(
  realRoot: string,
  candidateAbs: string,
  perCallDescribeCache?: Map<string, Promise<{ sha256: string; absolutePath: string; relativePath: string } | undefined>>,
): Promise<{ sha256: string; absolutePath: string; relativePath: string } | undefined> {
  const rawKey = normalizeCachePath(candidateAbs);
  const existing = perCallDescribeCache?.get(rawKey);
  if (existing !== undefined) return existing;

  const task = (async () => {
    try {
      const linkInfo = await lstat(candidateAbs);
      if (linkInfo.isSymbolicLink() || !linkInfo.isFile()) {
        return undefined;
      }
      const resolvedReal = await realpath(candidateAbs);
      if (!isInsideRealRoot(realRoot, resolvedReal)) {
        return undefined;
      }
      const info = await stat(resolvedReal);
      if (!info.isFile() || info.size <= 0) {
        return undefined;
      }
      const cacheKey = normalizeCachePath(resolvedReal);
      const hit = mediaHashCache.get(cacheKey);
      let sha256: string;
      if (hit !== undefined && hit.mtimeMs === info.mtimeMs && hit.size === info.size) {
        mediaHashCacheHits += 1;
        mediaHashCache.delete(cacheKey);
        mediaHashCache.set(cacheKey, hit);
        sha256 = hit.sha256;
      } else {
        mediaHashCacheMisses += 1;
        sha256 = await hashFileStreaming(resolvedReal);
        if (mediaHashCache.has(cacheKey)) {
          mediaHashCache.delete(cacheKey);
        } else if (mediaHashCache.size >= MAX_MEDIA_HASH_CACHE_ENTRIES) {
          const oldestKey = mediaHashCache.keys().next().value;
          if (oldestKey !== undefined) {
            mediaHashCache.delete(oldestKey);
          }
        }
        mediaHashCache.set(cacheKey, { mtimeMs: info.mtimeMs, size: info.size, sha256 });
      }
      const rel = path.relative(realRoot, resolvedReal).replaceAll("\\", "/");
      return { sha256, absolutePath: resolvedReal, relativePath: rel };
    } catch {
      return undefined;
    }
  })();

  perCallDescribeCache?.set(rawKey, task);
  return task;
}

async function resolveSafeRelAndHash(
  projectRoot: string,
  realRoot: string,
  relPath: string,
  perCallCache?: Map<string, { path: string; sha256: string } | null>,
  perCallDescribeCache?: Map<string, Promise<{ sha256: string; absolutePath: string; relativePath: string } | undefined>>,
): Promise<{ path: string; sha256: string } | null> {
  if (perCallCache?.has(relPath)) {
    return perCallCache.get(relPath) ?? null;
  }
  const safeAbs = resolveSafeProjectRelativePath(projectRoot, relPath);
  if (safeAbs === null) {
    perCallCache?.set(relPath, null);
    return null;
  }
  const described = await cachedDescribeCandidatePath(realRoot, safeAbs, perCallDescribeCache);
  if (described === undefined || !/^[a-f0-9]{64}$/u.test(described.sha256)) {
    perCallCache?.set(relPath, null);
    return null;
  }
  const result = { path: described.relativePath, sha256: described.sha256 };
  perCallCache?.set(relPath, result);
  return result;
}

async function safeRelPathOfCandidate(
  projectRoot: string,
  realRoot: string,
  record: MediaRecord,
  candidate: MediaCandidateRecord,
  perCallDescribeCache?: Map<string, Promise<{ sha256: string; absolutePath: string; relativePath: string } | undefined>>,
): Promise<{ relativePath?: string; sha256?: string; fileFound: boolean }> {
  if (typeof candidate.relativePath === "string" && candidate.relativePath.trim().length > 0) {
    const safeRel = resolveSafeProjectRelativePath(projectRoot, candidate.relativePath);
    if (safeRel !== null) {
      const hit = await cachedDescribeCandidatePath(realRoot, safeRel, perCallDescribeCache);
      if (hit !== undefined) {
        return { relativePath: hit.relativePath, sha256: hit.sha256, fileFound: true };
      }
    }
  }
  if (typeof candidate.mediaDir === "string" && candidate.mediaDir.trim().length > 0) {
    const safeCandidateDir = resolveSafeProjectRelativePath(
      projectRoot,
      path.posix.join(candidate.mediaDir.trim().replaceAll("\\", "/"), candidate.fileName),
    );
    if (safeCandidateDir !== null) {
      const candidateDirHit = await cachedDescribeCandidatePath(realRoot, safeCandidateDir, perCallDescribeCache);
      if (candidateDirHit !== undefined) {
        return { relativePath: candidateDirHit.relativePath, sha256: candidateDirHit.sha256, fileFound: true };
      }
    }
  }
  if (typeof record.identity.mediaDir === "string" && record.identity.mediaDir.trim().length > 0) {
    const safeIdentityDir = resolveSafeProjectRelativePath(
      projectRoot,
      path.posix.join(record.identity.mediaDir.trim().replaceAll("\\", "/"), candidate.fileName),
    );
    if (safeIdentityDir !== null) {
      const identityDirHit = await cachedDescribeCandidatePath(realRoot, safeIdentityDir, perCallDescribeCache);
      if (identityDirHit !== undefined) {
        return { relativePath: identityDirHit.relativePath, sha256: identityDirHit.sha256, fileFound: true };
      }
    }
  }
  const outputAbs = path.join(projectRoot, mediaOutputDirectory(record.identity), candidate.fileName);
  const outputHit = await cachedDescribeCandidatePath(realRoot, outputAbs, perCallDescribeCache);
  if (outputHit !== undefined) {
    return { relativePath: outputHit.relativePath, sha256: outputHit.sha256, fileFound: true };
  }
  const libraryAbs = path.join(
    projectRoot,
    mediaLibraryDirectory(canonicalMediaObjectId(record.identity.objectId)),
    candidate.fileName,
  );
  const libraryHit = await cachedDescribeCandidatePath(realRoot, libraryAbs, perCallDescribeCache);
  if (libraryHit !== undefined) {
    return { relativePath: libraryHit.relativePath, sha256: libraryHit.sha256, fileFound: true };
  }
  return {
    ...(typeof candidate.relativePath === "string" && candidate.relativePath.length > 0
      ? { relativePath: candidate.relativePath.replaceAll("\\", "/") }
      : {}),
    fileFound: false,
  };
}

const EMPTY_MEDIA_REVIEW: MediaReviewRead = { status: "missing", needsRecheck: [] };

function isRecordAcceptedAndHealthy(
  record: MediaRecord | undefined,
  review: MediaReviewRead,
  structurePending: Map<string, unknown[]>,
  candidatePaths: Map<string, { fileFound: boolean; sha256?: string }>,
): {
  ready: boolean;
  hasNeedsRecheck: boolean;
  unpickedCount: number;
  status: "missing" | "needs-recheck" | "unreviewed";
} {
  if (record === undefined || record.candidates.length === 0) {
    return { ready: false, hasNeedsRecheck: false, unpickedCount: 0, status: "missing" };
  }
  const primary = primaryMediaCandidate(record);
  let unpickedCount = 0;

  for (const cand of record.candidates) {
    const key = `${mediaIdentityCanonicalKey(record.identity)}#${cand.version}#${cand.candidate}`;
    const candState = candidatePaths.get(key);
    const fileFound = candState?.fileFound ?? false;
    const view = mediaAssetViewOf(
      record,
      cand,
      fileFound ? candState?.sha256 : undefined,
      review,
      candidateNeedsStructureRecheck(structurePending as never, record, cand),
    );
    if (fileFound && (view.humanState === "waiting" || (cand.reviewStatus === "unreviewed" && view.humanState !== "accepted"))) {
      unpickedCount += 1;
    }
  }

  let hasNeedsRecheck = false;
  if (primary !== undefined && primary !== null) {
    const primaryKey = `${mediaIdentityCanonicalKey(record.identity)}#${primary.version}#${primary.candidate}`;
    const primaryState = candidatePaths.get(primaryKey);
    const primaryFileFound = primaryState?.fileFound ?? false;
    const primaryView = mediaAssetViewOf(
      record,
      primary,
      primaryFileFound ? primaryState?.sha256 : undefined,
      review,
      candidateNeedsStructureRecheck(structurePending as never, record, primary),
    );
    hasNeedsRecheck = primaryView.humanState === "needs-recheck" || primaryView.markedNeedsRecheck === true;
    if (primaryFileFound && primaryView.humanState === "accepted" && !hasNeedsRecheck) {
      return { ready: true, hasNeedsRecheck: false, unpickedCount, status: "unreviewed" };
    }
    if (hasNeedsRecheck) {
      return { ready: false, hasNeedsRecheck: true, unpickedCount, status: "needs-recheck" };
    }
  }

  if (hasNeedsRecheck) {
    return { ready: false, hasNeedsRecheck: true, unpickedCount, status: "needs-recheck" };
  }
  if (unpickedCount > 0) {
    return { ready: false, hasNeedsRecheck: false, unpickedCount, status: "unreviewed" };
  }
  return { ready: false, hasNeedsRecheck: false, unpickedCount: 0, status: "missing" };
}

function resolveCatalogItemCredits(input: {
  category: GenerationCatalogItem["category"];
  model: string;
  duration?: string;
  aspect?: string;
  modeType?: string;
  referencesCount: number;
}): number {
  const batchCategory = input.category === "transition" ? "keyframe" : input.category;
  try {
    return simulatedUnitCost({
      category: batchCategory,
      model: input.model,
      duration: input.duration,
      aspect: input.aspect,
      modeType: input.modeType,
      references: Array.from({ length: input.referencesCount }, () => ({
        path: "placeholder.png",
        version: "1",
        sha256: "0".repeat(64),
      })),
    });
  } catch {
    try {
      const est = estimateGenerationCredits({
        modelKey: resolveCatalogModelKey(batchCategory, input.model),
        count: 1,
        ...(input.duration !== undefined ? { durationSeconds: Number.parseFloat(input.duration) || 5 } : {}),
        settings: input.aspect ? { aspectRatio: input.aspect } : {},
      });
      return est.credits;
    } catch {
      return input.category === "video" ? 20 : 6;
    }
  }
}

function chooseSafeVideoMode(modelKey: string, requestedMode: string | undefined, refCount: number): string | undefined {
  const model = findModelByKey(modelKey);
  if (model === undefined || model.modality !== "video") return requestedMode;
  if (requestedMode !== undefined) {
    const check = validateModelSettings(model.key, requestedMode, {}, { imageCount: refCount, videoCount: 0, audioCount: 0 });
    if (check.valid) return requestedMode;
  }
  if (refCount > 0) {
    const imgMode = getDefaultVideoMode(model, "image2video");
    if (validateModelSettings(model.key, imgMode, {}, { imageCount: refCount, videoCount: 0, audioCount: 0 }).valid) {
      return imgMode;
    }
  }
  const t2vMode = getDefaultVideoMode(model, "text2video");
  if (validateModelSettings(model.key, t2vMode, {}, { imageCount: refCount, videoCount: 0, audioCount: 0 }).valid) {
    return t2vMode;
  }
  return undefined;
}

function chooseSafeVideoDuration(modelKey: string, targetSec: number | null): string {
  const candidate = targetSec !== null && Number.isFinite(targetSec) && targetSec > 0 ? Math.round(targetSec) : 5;
  if (checkVideoDuration(modelKey, candidate).supported) return String(candidate);
  const fallbacks = [5, 4, 6, 8, 10, 12, 15];
  for (const sec of fallbacks) {
    if (checkVideoDuration(modelKey, sec).supported) return String(sec);
  }
  return String(candidate);
}

async function resolvePlatformMeta(session: ProjectSession): Promise<{
  activePlatform: GenerationPlatformName;
  effectivePlatform: GenerationPlatformName;
  libtvReady: boolean;
}> {
  if (session.generationExtension?.isEnabled?.()) {
    const extStatus = await session.generationExtension.provider.getPlatformStatus().catch(() => null);
    const providerId = extStatus?.providerId ?? session.generationExtension.getActiveProviderId();
    if (providerId === "dreamina") {
      return {
        activePlatform: "dreamina",
        effectivePlatform: "dreamina",
        libtvReady: false,
      };
    }
    if (providerId === "libtv") {
      const libtvReady = Boolean(extStatus?.available);
      return {
        activePlatform: "libtv",
        effectivePlatform: libtvReady ? "libtv" : "mock",
        libtvReady,
      };
    }
    if (providerId === "mock") {
      return {
        activePlatform: "mock",
        effectivePlatform: "mock",
        libtvReady: false,
      };
    }
  }
  const extTaskStatus = session.tasks?.getExtensionPlatformStatus?.();
  if (extTaskStatus) {
    return {
      activePlatform: extTaskStatus.activePlatform,
      effectivePlatform: extTaskStatus.effectivePlatform,
      libtvReady: extTaskStatus.libtvReady,
    };
  }
  const taskStatus = session.tasks?.getPlatformStatus();
  const activePlatform: GenerationPlatformName = taskStatus?.activePlatform ?? "mock";
  const libtvReady = taskStatus?.libtvReady ?? false;
  const effectivePlatform: GenerationPlatformName =
    taskStatus?.effectivePlatform ?? (activePlatform === "libtv" && libtvReady ? "libtv" : "mock");
  return { activePlatform, effectivePlatform, libtvReady };
}

function buildSettingReferenceList(
  entity: Step2CatalogEntity,
  libraryItems: ReferenceViewItem[],
  parentSelectedRef: GenerationCatalogRefItem | null,
): GenerationCatalogRefItem[] {
  const refs: GenerationCatalogRefItem[] = [];
  if (parentSelectedRef !== null) {
    refs.push(parentSelectedRef);
  }
  const { kind: entityKind } = settingKindAndCategory(entity);
  for (const item of libraryItems) {
    if (item.missingOnDisk || !/^[a-f0-9]{64}$/u.test(item.sha256)) continue;
    const bound = item.usages.some((usage) => {
      if (usage.targetType !== "setting") return false;
      if (usage.targetId === entity.entityId) return true;
      const colonIdx = usage.targetId.indexOf(":");
      if (colonIdx <= 0) return false;
      const targetKind = usage.targetId.slice(0, colonIdx);
      const targetStableId = usage.targetId.slice(colonIdx + 1);
      if (targetStableId !== entity.entityId) return false;
      if (usage.kind !== undefined) return usage.kind === entityKind;
      return targetKind === entityKind;
    });
    if (!bound) continue;
    refs.push({
      path: item.relativePath,
      version: "1",
      sha256: item.sha256,
      referenceId: item.id,
      ...(item.intent ? { intent: item.intent } : {}),
      ...(item.characterSubtype ? { characterSubtype: item.characterSubtype } : {}),
      ...(item.strength ? { strength: item.strength } : {}),
      label: item.creatorView.title || item.fileName,
    });
  }
  return refs;
}

async function collectCandidateStates(
  projectRoot: string,
  realRoot: string,
  index: MaterialIndex,
  perCallDescribeCache?: Map<string, Promise<{ sha256: string; absolutePath: string; relativePath: string } | undefined>>,
): Promise<Map<string, { relativePath?: string; sha256?: string; fileFound: boolean }>> {
  const workItems: Array<{ key: string; record: MediaRecord; candidate: MediaCandidateRecord }> = [];
  for (const record of index.records.values()) {
    const idKey = mediaIdentityCanonicalKey(record.identity);
    for (const candidate of record.candidates) {
      workItems.push({ key: `${idKey}#${candidate.version}#${candidate.candidate}`, record, candidate });
    }
  }
  const resolved = await mapWithConcurrency(
    workItems,
    CANDIDATE_STAT_CONCURRENCY,
    async (item) => [item.key, await safeRelPathOfCandidate(projectRoot, realRoot, item.record, item.candidate, perCallDescribeCache)] as const,
  );
  return new Map(resolved);
}

export async function buildGenerationCatalog(session: ProjectSession): Promise<StructuredToolResult<GenerationCatalogData>> {
  const source = session.dataSource;
  if (source === null) return notOpenError();

  const { projectRoot } = source.snapshot;
  const realRoot = await realpath(projectRoot).catch(() => path.resolve(projectRoot));
  const refHashCache = new Map<string, { path: string; sha256: string } | null>();
  const describeCache = new Map<string, Promise<{ sha256: string; absolutePath: string; relativePath: string } | undefined>>();
  const [platformMeta, configRead, materialIndex, mediaReview, settingsCatalog, step4Res, step5Res, refLib] =
    await Promise.all([
      resolvePlatformMeta(session),
      readProjectConfig(projectRoot).catch(() => null),
      loadMaterialIndex(projectRoot),
      readMediaReviewStore(projectRoot).catch((): MediaReviewRead => EMPTY_MEDIA_REVIEW),
      scanStep2SettingsCatalog(projectRoot).catch(() => ({ documents: [], entities: [], byId: new Map() })),
      readStep4Workspace(projectRoot).catch(() => null),
      readStep5Workspace(projectRoot).catch(() => null),
      listReferences(projectRoot).catch(() => ({ items: [] as ReferenceViewItem[], counts: {}, orphans: [] })),
    ]);

  const config = configRead?.config ?? null;
  const shotMap = buildShotLabelMap(source.snapshot);
  const structurePending = await pendingStructureRechecks(projectRoot, materialIndex).catch(() => new Map());
  const candidateStates = await collectCandidateStates(projectRoot, realRoot, materialIndex, describeCache);
  const activeTasks = (session.tasks?.listTasks() ?? []).filter(
    (task) => task.type === "generation" && (task.state === "queued" || task.state === "running"),
  );

  const defaultImageModel = resolveCatalogModelKey("keyframe", config?.libtv?.image_model || DEFAULT_IMAGE_MODEL_KEY);
  const defaultVideoModel = resolveCatalogModelKey("video", resolveLegacyVideoModelKey(config?.libtv?.video_model || DEFAULT_VIDEO_MODEL_KEY));
  const defaultAspect = config?.aspect_ratio || step4Res?.aspectRatio || "16:9";

  const items: GenerationCatalogItem[] = [];

  // 1. Step 2 Settings (character / state / scene / angle / prop / style)
  for (const entity of settingsCatalog.entities) {
    const { kind, category, purpose } = settingKindAndCategory(entity);
    const identity = settingMediaIdentity(kind, entity.entityId);
    const canonicalKey = identity ? mediaIdentityCanonicalKey(identity) : `${category}:${entity.entityId}/${purpose}`;
    const record = materialIndex.canonicalRecords.get(canonicalKey) ?? materialIndex.records.get(canonicalKey);
    const health = isRecordAcceptedAndHealthy(record, mediaReview, structurePending, candidateStates);
    if (health.ready) continue;

    let parentRef: GenerationCatalogRefItem | null = null;
    if (kind === "state" && entity.parentId) {
      const parentIdentity = settingMediaIdentity("foundation", entity.parentId);
      const parentKey = parentIdentity ? mediaIdentityCanonicalKey(parentIdentity) : null;
      const parentRecord = parentKey ? materialIndex.canonicalRecords.get(parentKey) : undefined;
      const parentPrimary = parentRecord ? primaryMediaCandidate(parentRecord) : undefined;
      if (parentRecord && parentPrimary) {
        const key = `${mediaIdentityCanonicalKey(parentRecord.identity)}#${parentPrimary.version}#${parentPrimary.candidate}`;
        const state = candidateStates.get(key);
        if (state?.fileFound && state.relativePath && state.sha256) {
          parentRef = {
            path: state.relativePath,
            version: String(parentPrimary.version),
            sha256: state.sha256,
            intent: "character",
            label: `${entity.parentName ?? "基底"} · 已定妆基底`,
          };
        }
      }
    }

    const { prompt, promptReady } = extractSettingPrompt(entity);
    const references = buildSettingReferenceList(entity, refLib.items, parentRef);
    const model = defaultImageModel;
    const catalogImgModel = findModelByKey(model);
    const modeType = getImageModeType(catalogImgModel?.modality === "image" ? catalogImgModel : undefined, references.length);
    const estimatedCredits = resolveCatalogItemCredits({
      category,
      model,
      aspect: defaultAspect,
      modeType,
      referencesCount: references.length,
    });
    const hasActiveTask = activeTasks.some(
      (task) =>
        task.generation?.item?.category === category
        && String(task.generation?.item?.purpose ?? "") === purpose
        && canonicalMediaObjectId(String(task.generation?.item?.objectId ?? "")) === canonicalMediaObjectId(entity.entityId),
    );

    items.push({
      catalogKey: `setting:${entity.entityId}:${purpose}`,
      kindGroup: "setting",
      category,
      objectId: entity.entityId,
      objectLabel: entity.parentName ? `${entity.parentName} · ${entity.name}` : entity.name,
      purpose,
      purposeLabel: mediaPurposeDisplayName(category, purpose),
      settingKind: kind,
      prompt,
      promptSummary: summarizePrompt(prompt),
      promptReady,
      references,
      model,
      modeType,
      aspect: defaultAspect,
      count: 1,
      estimatedCredits,
      status: health.status,
      statusLabel: health.status === "needs-recheck" ? "待重看" : health.status === "unreviewed" ? "待挑片" : "缺设定图",
      hasActiveTask,
      hasUnpickedCandidates: health.unpickedCount > 0,
      unpickedCandidateCount: health.unpickedCount,
      defaultSelected: !hasActiveTask && health.unpickedCount === 0 && promptReady,
      route: "settings",
      routeParams: { view: entity.entityId },
    });
  }

  // 2. Step 4 Keyframes
  for (const shot of step4Res?.shots ?? []) {
    const cid = canonicalMediaObjectId(shot.shotId);
    const shotLabel = cleanOrphanDisplayName(
      shot.displayName,
      cleanOrphanDisplayName(shotMap.get(cid)?.displayName, humanShotDisplayName(cid)),
    );
    for (const kf of shot.keyframes) {
      const canonicalKey = `keyframe:${cid}/${kf.id}`;
      const record = materialIndex.canonicalRecords.get(canonicalKey) ?? materialIndex.records.get(canonicalKey);
      const health = isRecordAcceptedAndHealthy(record, mediaReview, structurePending, candidateStates);
      const needsSync = kf.syncState === "manual-upstream-changed";
      if (health.ready && !needsSync) continue;

      const references: GenerationCatalogRefItem[] = [];
      for (const slot of kf.referenceOrder) {
        const verified = await resolveSafeRelAndHash(projectRoot, realRoot, slot.path, refHashCache, describeCache);
        if (verified === null) continue;
        references.push({
          path: verified.path,
          version: "1",
          sha256: verified.sha256,
          ...(slot.referenceId ? { referenceId: slot.referenceId } : {}),
          ...(slot.cropId ? { cropId: slot.cropId } : {}),
          intent: slot.intent,
          ...(slot.characterSubtype ? { characterSubtype: slot.characterSubtype } : {}),
          strength: slot.strength,
          label: slot.title || path.posix.basename(verified.path),
        });
      }

      const model = resolveCatalogModelKey("keyframe", kf.modelKey || defaultImageModel);
      const aspect = typeof kf.params?.aspectRatio === "string"
        ? kf.params.aspectRatio
        : typeof kf.params?.ratio === "string"
          ? kf.params.ratio
          : (step4Res?.aspectRatio || defaultAspect);
      const catalogImgModel = findModelByKey(model);
      const modeType = getImageModeType(catalogImgModel?.modality === "image" ? catalogImgModel : undefined, references.length);
      const prompt = kf.assembledPrompt.trim() || `${shotLabel} ${kf.moment}`.trim();
      const promptReady = kf.assembledPrompt.trim().length > 0;
      const estimatedCredits = resolveCatalogItemCredits({
        category: "keyframe",
        model,
        aspect,
        modeType,
        referencesCount: references.length,
      });
      const hasActiveTask = activeTasks.some(
        (task) => task.generation?.item?.category === "keyframe"
          && canonicalMediaObjectId(String(task.generation?.item?.objectId ?? "")) === cid
          && String(task.generation?.item?.purpose ?? "") === kf.id,
      );
      const itemStatus: GenerationCatalogItem["status"] = needsSync || health.status === "needs-recheck"
        ? "needs-recheck"
        : health.status;

      items.push({
        catalogKey: canonicalKey,
        kindGroup: "keyframe",
        category: "keyframe",
        objectId: cid,
        objectLabel: `${shotLabel} · 关键帧 ${kf.no}`,
        purpose: kf.id,
        purposeLabel: `关键帧 ${kf.no}`,
        sceneId: shot.sceneId,
        shotId: cid,
        prompt,
        promptSummary: summarizePrompt(prompt),
        promptReady,
        references,
        model,
        modeType,
        aspect,
        count: 1,
        estimatedCredits,
        status: itemStatus,
        statusLabel: itemStatus === "needs-recheck" ? "待重看" : itemStatus === "unreviewed" ? "待挑片" : "缺关键帧",
        hasActiveTask,
        hasUnpickedCandidates: health.unpickedCount > 0,
        unpickedCandidateCount: health.unpickedCount,
        defaultSelected: !hasActiveTask && health.unpickedCount === 0 && promptReady,
        route: "images",
        routeParams: { shot: cid },
      });
    }
  }

  // 3. Step 5 Videos
  for (const shot of step5Res?.shots ?? []) {
    const cid = canonicalMediaObjectId(shot.shotId);
    const shotLabel = cleanOrphanDisplayName(
      shot.displayName,
      cleanOrphanDisplayName(shotMap.get(cid)?.displayName, humanShotDisplayName(cid)),
    );
    const canonicalKey = `video:${cid}/${videoPurpose}`;
    const record = materialIndex.canonicalRecords.get(canonicalKey) ?? materialIndex.records.get(canonicalKey);
    const health = isRecordAcceptedAndHealthy(record, mediaReview, structurePending, candidateStates);
    const needsSync = shot.syncState === "manual-upstream-changed";
    if (health.ready && !needsSync) continue;

    const references: GenerationCatalogRefItem[] = [];
    for (const slot of shot.referenceOrder) {
      const verified = await resolveSafeRelAndHash(projectRoot, realRoot, slot.path, refHashCache, describeCache);
      if (verified === null) continue;
      references.push({
        path: verified.path,
        version: "1",
        sha256: verified.sha256,
        ...(slot.referenceId ? { referenceId: slot.referenceId } : {}),
        ...(slot.cropId ? { cropId: slot.cropId } : {}),
        intent: slot.intent,
        ...(slot.characterSubtype ? { characterSubtype: slot.characterSubtype } : {}),
        strength: slot.strength,
        label: slot.title || path.posix.basename(verified.path),
      });
    }

    const model = resolveCatalogModelKey("video", shot.modelKey || defaultVideoModel);
    const aspect = typeof shot.params?.aspectRatio === "string"
      ? shot.params.aspectRatio
      : typeof shot.params?.ratio === "string"
        ? shot.params.ratio
        : (step5Res?.aspectRatio || defaultAspect);
    const safeMode = chooseSafeVideoMode(model, shot.modeType, references.length);
    const safeDuration = chooseSafeVideoDuration(model, shot.targetDurationSeconds);
    const prompt = shot.assembledPrompt.trim() || `${shotLabel} 镜头视频`.trim();
    const promptReady = shot.assembledPrompt.trim().length > 0;
    const estimatedCredits = resolveCatalogItemCredits({
      category: "video",
      model,
      duration: safeDuration,
      aspect,
      modeType: safeMode,
      referencesCount: references.length,
    });
    const hasActiveTask = activeTasks.some(
      (task) => task.generation?.item?.category === "video"
        && String(task.generation?.item?.purpose ?? videoPurpose) === videoPurpose
        && canonicalMediaObjectId(String(task.generation?.item?.objectId ?? "")) === cid,
    );
    const itemStatus: GenerationCatalogItem["status"] = needsSync || health.status === "needs-recheck"
      ? "needs-recheck"
      : health.status;

    items.push({
      catalogKey: canonicalKey,
      kindGroup: "video",
      category: "video",
      objectId: cid,
      objectLabel: `${shotLabel} · 镜头视频`,
      purpose: videoPurpose,
      purposeLabel: "镜头视频",
      sceneId: shot.sceneId,
      shotId: cid,
      prompt,
      promptSummary: summarizePrompt(prompt),
      promptReady,
      references,
      model,
      ...(safeMode !== undefined ? { modeType: safeMode } : {}),
      aspect,
      duration: safeDuration,
      count: 1,
      estimatedCredits,
      status: itemStatus,
      statusLabel: itemStatus === "needs-recheck" ? "待重看" : itemStatus === "unreviewed" ? "待挑片" : "缺镜头视频",
      hasActiveTask,
      hasUnpickedCandidates: health.unpickedCount > 0,
      unpickedCandidateCount: health.unpickedCount,
      keyframeGatePassed: shot.keyframeGate.passed,
      defaultSelected: !hasActiveTask && health.unpickedCount === 0 && promptReady && shot.keyframeGate.passed,
      route: "videos",
      routeParams: { shot: cid },
    });
  }

  return {
    ok: true,
    data: {
      checkedAt: new Date().toISOString(),
      activePlatform: platformMeta.activePlatform,
      effectivePlatform: platformMeta.effectivePlatform,
      libtvReady: platformMeta.libtvReady,
      pricingUpdatedAt: MODEL_PRICING_UPDATED_AT,
      defaultImageModel,
      defaultVideoModel,
      summary: {
        total: items.length,
        setting: items.filter((item) => item.kindGroup === "setting").length,
        keyframe: items.filter((item) => item.kindGroup === "keyframe").length,
        video: items.filter((item) => item.kindGroup === "video").length,
        missing: items.filter((item) => item.status === "missing").length,
        needsRecheck: items.filter((item) => item.status === "needs-recheck").length,
        unreviewed: items.filter((item) => item.status === "unreviewed").length,
      },
      items,
    },
  };
}

interface BatchHistoryMetaEntry {
  mode?: "generate" | "edit" | "import";
  platform?: string;
  model?: string;
  prompt?: string;
  note?: string;
  sourceUrl?: string;
  references: Array<{ label: string; version?: string }>;
}

const PLACEHOLDER_BATCH_PLATFORMS = new Set(["", "未知", "本地导入", "批量本地导入"]);
const PLACEHOLDER_BATCH_MODELS = new Set(["", "未知", "本地文件"]);
const PLACEHOLDER_BATCH_PROMPTS = new Set([
  "",
  "（未记录）",
  "（本地文件导入，没有提示词提交）",
  "（批量本地文件导入，没有提示词提交）",
]);

function batchHistoryLookupKey(
  category: MediaRecord["identity"]["category"],
  objectId: string,
  purpose: string,
  version: number,
): string {
  return `${category}:${canonicalMediaObjectId(objectId)}:${canonicalMediaPurpose(category, purpose)}:v${version}`;
}

async function readBatchHistoryMeta(projectRoot: string): Promise<Map<string, BatchHistoryMetaEntry>> {
  const result = new Map<string, BatchHistoryMetaEntry>();
  const dir = path.join(projectRoot, generationBatchesDirectory);
  try {
    const files = await readdir(dir);
    for (const file of files) {
      if (!file.endsWith(".md")) continue;
      const parsed = parseMediaBatchRecord(await readFile(path.join(dir, file), "utf8"));
      if (parsed === undefined) continue;
      const key = batchHistoryLookupKey(
        parsed.identity.category,
        parsed.identity.objectId,
        parsed.identity.purpose,
        parsed.version,
      );
      const platform = parsed.platform && !PLACEHOLDER_BATCH_PLATFORMS.has(parsed.platform.trim())
        ? parsed.platform.trim()
        : undefined;
      const model = parsed.model && !PLACEHOLDER_BATCH_MODELS.has(parsed.model.trim())
        ? parsed.model.trim()
        : undefined;
      const prompt = parsed.prompt && !PLACEHOLDER_BATCH_PROMPTS.has(parsed.prompt.trim())
        ? parsed.prompt.trim()
        : undefined;
      const note = parsed.note?.trim() || undefined;
      const sourceUrl = parsed.sourceUrl?.trim() || undefined;
      result.set(key, {
        mode: parsed.mode,
        ...(platform ? { platform } : {}),
        ...(model ? { model } : {}),
        ...(prompt ? { prompt } : {}),
        ...(note ? { note } : {}),
        ...(sourceUrl ? { sourceUrl } : {}),
        references: parsed.references
          .slice()
          .sort((a, b) => a.order - b.order)
          .map((ref) => ({
            label: ref.purpose || ref.fileName,
            ...(ref.purpose ? { version: ref.purpose } : {}),
          })),
      });
    }
  } catch {
    // Missing batch directory is expected in fresh fixtures.
  }
  return result;
}

function humanShotDisplayName(shotId: string): string {
  const matched = shotId.trim().match(/^shot-(\d+)([a-z]?)$/iu);
  return matched ? `镜头-${matched[1]!.padStart(3, "0")}${(matched[2] ?? "").toLowerCase()}` : shotId;
}

function buildShotLabelMap(snapshot: ProjectSnapshot): Map<string, { displayName: string; sceneId?: string }> {
  const map = new Map<string, { displayName: string; sceneId?: string }>();
  for (const shot of snapshot.shots) {
    const cid = canonicalMediaObjectId(shot.shotId);
    map.set(cid, {
      displayName: shot.displayName?.trim() || humanShotDisplayName(cid),
      ...(shot.sceneId ? { sceneId: shot.sceneId } : {}),
    });
  }
  return map;
}

export async function buildGenerationPickingQueue(session: ProjectSession): Promise<StructuredToolResult<GenerationPickingQueueData>> {
  const source = session.dataSource;
  if (source === null) return notOpenError();

  const snapshot = source.snapshot;
  const { projectRoot } = snapshot;
  const realRoot = await realpath(projectRoot).catch(() => path.resolve(projectRoot));
  const describeCache = new Map<string, Promise<{ sha256: string; absolutePath: string; relativePath: string } | undefined>>();

  const [materialIndex, mediaReview, settingsCatalog, step4Res, step5Res, batchMeta, refLib] = await Promise.all([
    loadMaterialIndex(projectRoot),
    readMediaReviewStore(projectRoot).catch((): MediaReviewRead => EMPTY_MEDIA_REVIEW),
    scanStep2SettingsCatalog(projectRoot).catch(() => ({ documents: [], entities: [], byId: new Map() })),
    readStep4Workspace(projectRoot).catch(() => null),
    readStep5Workspace(projectRoot).catch(() => null),
    readBatchHistoryMeta(projectRoot),
    listReferences(projectRoot).catch(() => ({ items: [] as ReferenceViewItem[], counts: {}, orphans: [] })),
  ]);

  const [structurePending, candidateStates] = await Promise.all([
    pendingStructureRechecks(projectRoot, materialIndex).catch(() => new Map()),
    collectCandidateStates(projectRoot, realRoot, materialIndex, describeCache),
  ]);
  const shotMap = buildShotLabelMap(snapshot);
  const step4KfMap = new Map<string, {
    prompt: string;
    modelKey: string;
    syncState: string;
    references: Array<{ label: string; path: string; version: string }>;
  }>();
  for (const shot of step4Res?.shots ?? []) {
    const cid = canonicalMediaObjectId(shot.shotId);
    for (const kf of shot.keyframes) {
      step4KfMap.set(`${cid}:${kf.id}`, {
        prompt: kf.assembledPrompt,
        modelKey: kf.modelKey,
        syncState: kf.syncState,
        references: kf.referenceOrder.map((slot) => ({
          label: slot.title,
          path: slot.path,
          version: "当前",
        })),
      });
    }
  }
  const step5Map = new Map<string, {
    prompt: string;
    modelKey: string;
    syncState: string;
    durationSec?: number;
    references: Array<{ label: string; path: string; version: string }>;
  }>();
  for (const shot of step5Res?.shots ?? []) {
    const cid = canonicalMediaObjectId(shot.shotId);
    step5Map.set(cid, {
      prompt: shot.assembledPrompt,
      modelKey: shot.modelKey,
      syncState: shot.syncState,
      ...(shot.targetDurationSeconds !== null ? { durationSec: shot.targetDurationSeconds } : {}),
      references: shot.referenceOrder.map((slot) => ({
        label: slot.title,
        path: slot.path,
        version: "当前",
      })),
    });
  }

  const items: PickingQueueEntry[] = [];

  for (const record of materialIndex.canonicalRecords.values()) {
    if (record.candidates.length === 0) continue;
    const category = record.identity.category;
    const kindGroup: GenerationKindGroup = category === "keyframe"
      ? "keyframe"
      : category === "video"
        ? "video"
        : "setting";
    const cid = canonicalMediaObjectId(record.identity.objectId);
    const identityKey = mediaIdentityCanonicalKey(record.identity);
    const purpose = record.identity.purpose;

    const variantByFile = new Map((record.active_variants ?? []).map((variant) => [variant.fileName, variant]));
    const candidates: PickingCandidateItem[] = [];
    for (const cand of record.candidates) {
      const stateKey = `${identityKey}#${cand.version}#${cand.candidate}`;
      const resolved = candidateStates.get(stateKey) ?? { fileFound: false };
      const assetView = mediaAssetViewOf(
        record,
        cand,
        resolved.sha256,
        mediaReview,
        candidateNeedsStructureRecheck(structurePending, record, cand),
      );
      const historyKey = batchHistoryLookupKey(category, cid, purpose, cand.version);
      const history = batchMeta.get(historyKey);
      const matchedVariant = variantByFile.get(cand.fileName);
      const subtag = cand.subtag ?? matchedVariant?.subtag;
      const knownDefects =
        cand.known_defects && cand.known_defects.length > 0
          ? [...cand.known_defects]
          : matchedVariant?.known_defects && matchedVariant.known_defects.length > 0
            ? [...matchedVariant.known_defects]
            : undefined;
      const candidateSource: "imported" | "generated" =
        history?.mode === "import"
          ? "imported"
          : history?.mode === "generate" || history?.mode === "edit"
            ? "generated"
            : record.source === "imported" || record.source === "external"
              ? "imported"
              : "generated";
      const candidatePlatform = cand.platform?.trim() || history?.platform;
      const candidateModel = cand.model?.trim() || history?.model;
      const candidatePrompt = history?.prompt;
      const candidateNote = cand.note?.trim() || history?.note || undefined;
      const candidateSourceUrl = cand.sourceUrl?.trim() || history?.sourceUrl;
      candidates.push({
        version: cand.version,
        candidate: cand.candidate,
        fileName: cand.fileName,
        ...(resolved.relativePath ? { relativePath: resolved.relativePath } : {}),
        fileFound: resolved.fileFound,
        selected: assetView.selected,
        primary: assetView.primary === true,
        humanState: assetView.humanState,
        humanStateLabel: assetView.humanStateLabel,
        reviewStatusLabel: assetView.reviewStatusLabel,
        ...(assetView.reviewReason ? { reviewReason: assetView.reviewReason } : {}),
        ...(assetView.markedNeedsRecheck ? { markedNeedsRecheck: true } : {}),
        platformStatus: cand.platformStatus,
        downloadStatus: cand.downloadStatus,
        ...(subtag ? { subtag } : {}),
        ...(knownDefects ? { knownDefects } : {}),
        source: candidateSource,
        ...(candidatePlatform ? { platform: candidatePlatform } : {}),
        ...(candidateModel ? { model: candidateModel } : {}),
        ...(candidatePrompt ? { prompt: candidatePrompt } : {}),
        ...(candidateNote ? { note: candidateNote } : {}),
        ...(candidateSourceUrl ? { sourceUrl: candidateSourceUrl } : {}),
      });
    }

    const activeVariants: PickingActiveVariantItem[] | undefined =
      record.active_variants && record.active_variants.length > 0
        ? record.active_variants.map((variant) => {
            const matchedCand = record.candidates.find((c) => c.fileName === variant.fileName);
            const defects =
              variant.known_defects && variant.known_defects.length > 0
                ? [...variant.known_defects]
                : matchedCand?.known_defects && matchedCand.known_defects.length > 0
                  ? [...matchedCand.known_defects]
                  : [];
            return {
              fileName: variant.fileName,
              ...(variant.subtag ?? matchedCand?.subtag ? { subtag: variant.subtag ?? matchedCand?.subtag } : {}),
              enabled: variant.enabled,
              status: variant.status,
              ...(defects.length > 0 ? { knownDefects: defects } : {}),
            };
          })
        : record.candidates.some((c) => Boolean(c.subtag))
          ? record.candidates
              .filter((c) => Boolean(c.subtag))
              .map((c) => ({
                fileName: c.fileName,
                subtag: c.subtag,
                enabled: c.selected,
                status: c.reviewStatus,
                ...(c.known_defects && c.known_defects.length > 0 ? { knownDefects: [...c.known_defects] } : {}),
              }))
          : undefined;

    const selectedCand = candidates.find((c) => c.primary) ?? candidates.find((c) => c.selected) ?? null;
    const hasSelection = selectedCand !== null && selectedCand.fileFound;
    const allReady = selectedCand !== null && selectedCand.fileFound && selectedCand.humanState === "accepted";

    let upstreamChanged = selectedCand !== null
      ? (selectedCand.humanState === "needs-recheck" || selectedCand.markedNeedsRecheck === true)
      : candidates.some((c) => c.humanState === "needs-recheck" || c.markedNeedsRecheck === true);
    let upstreamReason: string | undefined;

    let objectLabel = kindGroup === "setting"
      ? cleanOrphanDisplayName(record.displayName, orphanSettingFallbackLabel(category, purpose))
      : cleanOrphanDisplayName(record.displayName, `${shotMap.get(cid)?.displayName ?? "未命名镜头"}`);
    let prompt: string | undefined;
    let model: string | undefined;
    let durationSec: number | undefined;
    let references: Array<{ label: string; path?: string; version?: string }> = [];
    let sceneId: string | undefined;
    let shotId: string | undefined;
    let settingId: string | undefined;
    let settingKind: SettingMediaKind | undefined;
    let jumpRoute: PickingQueueEntry["jumpRoute"] = "images";
    let jumpParams: Record<string, string> = {};

    if (kindGroup === "keyframe") {
      const shotInfo = shotMap.get(cid);
      sceneId = shotInfo?.sceneId;
      shotId = cid;
      objectLabel = shotInfo?.displayName
        ? `${shotInfo.displayName} · ${mediaPurposeDisplayName(category, purpose)}`
        : cleanOrphanDisplayName(record.displayName, "未命名分镜关键帧");
      const kfInfo = step4KfMap.get(`${cid}:${purpose}`);
      prompt = kfInfo?.prompt;
      model = selectedCand?.model || kfInfo?.modelKey || candidates[0]?.model;
      references = kfInfo?.references ?? [];
      if (kfInfo?.syncState === "manual-upstream-changed") {
        upstreamChanged = true;
        upstreamReason = "上游分镜或关键帧提示词已更新";
      } else if (upstreamChanged) {
        upstreamReason = "结构变化或人工标记重看";
      }
      jumpRoute = "images";
      jumpParams = { shot: cid };
    } else if (kindGroup === "video") {
      const shotInfo = shotMap.get(cid);
      sceneId = shotInfo?.sceneId;
      shotId = cid;
      objectLabel = shotInfo?.displayName
        ? `${shotInfo.displayName} · 视频`
        : cleanOrphanDisplayName(record.displayName, "未命名镜头视频");
      const vidInfo = step5Map.get(cid);
      prompt = vidInfo?.prompt;
      model = selectedCand?.model || vidInfo?.modelKey || candidates[0]?.model;
      durationSec = vidInfo?.durationSec;
      references = vidInfo?.references ?? [];
      if (vidInfo?.syncState === "manual-upstream-changed") {
        upstreamChanged = true;
        upstreamReason = "上游关键帧或视频提示词已更新";
      } else if (upstreamChanged) {
        upstreamReason = "结构变化或人工标记重看";
      }
      jumpRoute = "videos";
      jumpParams = { shot: cid };
    } else {
      settingId = cid;
      settingKind = settingKindFromPurpose(category, purpose);
      const entity = settingsCatalog.byId.get(cid) ?? settingsCatalog.byId.get(record.identity.objectId);
      if (entity !== undefined) {
        objectLabel = entity.parentName ? `${entity.parentName} · ${entity.name}` : entity.name;
        prompt = extractSettingPrompt(entity).prompt;
      } else {
        // 孤立设定资产兜底：绝不把含 24 位十六进制 ID 的 cid 原样透出到主视图
        objectLabel = cleanOrphanDisplayName(record.displayName, orphanSettingFallbackLabel(category, purpose));
      }
      const latestVersion = candidates[candidates.length - 1]?.version ?? 1;
      const history = batchMeta.get(batchHistoryLookupKey(category, cid, purpose, latestVersion));
      const chain = history === undefined && settingKind
        ? await readSettingMediaChain(projectRoot, {
          kind: settingKind,
          stableId: cid,
          ...(settingKind === "state" && entity?.parentId ? { baseStableId: entity.parentId } : {}),
        }).catch(() => null)
        : null;
      model = selectedCand?.model
        || history?.model
        || (chain && chain.ok ? chain.history[0]?.model : undefined)
        || candidates[0]?.model;
      if (history !== undefined && history.references.length > 0) {
        references = history.references;
      } else {
        const mergedRefs: Array<{ label: string; path?: string; version?: string }> = [];
        const seenPaths = new Set<string>();
        if (chain && chain.ok && chain.base) {
          const baseLabel = `${entity?.parentName ?? "基底"} · 已定妆基底`;
          mergedRefs.push({
            label: baseLabel,
            path: chain.base.relativePath,
            version: `v${chain.base.version}`,
          });
          seenPaths.add(chain.base.relativePath);
        }
        if (entity !== undefined) {
          for (const boundRef of buildSettingReferenceList(entity, refLib.items, null)) {
            if (seenPaths.has(boundRef.path)) continue;
            seenPaths.add(boundRef.path);
            mergedRefs.push({
              label: boundRef.label,
              path: boundRef.path,
              version: boundRef.version || "1",
            });
          }
        }
        if (mergedRefs.length === 0 && chain && chain.ok && chain.history[0]?.references.length) {
          for (const hRef of chain.history[0].references) {
            mergedRefs.push({
              label: hRef.purpose ? `${hRef.fileName} · ${hRef.purpose}` : hRef.fileName,
              version: `v${chain.history[0].version}`,
            });
          }
        }
        references = mergedRefs;
      }
      if (upstreamChanged) upstreamReason = "设定内容变动或标记需重看";
      jumpRoute = "settings";
      jumpParams = { view: cid };
    }

    if (!prompt) {
      prompt = selectedCand?.prompt || candidates[candidates.length - 1]?.prompt || candidates[0]?.prompt;
    }

    const hasNewerUnreviewed = selectedCand !== null && candidates.some(
      (c) =>
        c.fileFound
        && c.version > selectedCand.version
        && (c.humanState === "waiting" || (c.humanState === "not-ready" && c.reviewStatusLabel === "未审")),
    );
    const needsPick = !allReady || upstreamChanged || hasNewerUnreviewed;

    items.push({
      entryKey: identityKey,
      identityKey,
      kindGroup,
      category,
      categoryLabel: mediaCategoryLabels[category],
      objectId: cid,
      objectLabel,
      purpose,
      purposeLabel: mediaPurposeDisplayName(category, purpose),
      ...(sceneId ? { sceneId } : {}),
      ...(shotId ? { shotId } : {}),
      ...(settingId ? { settingId } : {}),
      ...(settingKind ? { settingKind } : {}),
      displayName: cleanOrphanDisplayName(record.displayName, objectLabel),
      mediaType: kindGroup === "video" ? "video" : "image",
      ...(durationSec !== undefined ? { durationSec } : {}),
      ...(model ? { model } : {}),
      ...(prompt ? { prompt } : {}),
      references,
      hasSelection,
      allReady,
      needsPick,
      upstreamChanged,
      ...(upstreamReason ? { upstreamReason } : {}),
      selectedCandidate: selectedCand
        ? {
            version: selectedCand.version,
            candidate: selectedCand.candidate,
            fileName: selectedCand.fileName,
            ...(selectedCand.relativePath ? { relativePath: selectedCand.relativePath } : {}),
          }
        : null,
      candidates,
      ...(activeVariants ? { activeVariants } : {}),
      jumpRoute,
      jumpParams,
    });
  }

  const groupRank: Record<GenerationKindGroup, number> = { setting: 0, keyframe: 1, video: 2 };
  items.sort((a, b) => {
    const rankDiff = groupRank[a.kindGroup] - groupRank[b.kindGroup];
    if (rankDiff !== 0) return rankDiff;
    if (a.needsPick !== b.needsPick) return a.needsPick ? -1 : 1;
    return a.entryKey.localeCompare(b.entryKey);
  });

  return {
    ok: true,
    data: {
      derivedAt: new Date().toISOString(),
      counts: {
        total: items.length,
        unpicked: items.filter((i) => i.needsPick).length,
        setting: items.filter((i) => i.kindGroup === "setting").length,
        keyframe: items.filter((i) => i.kindGroup === "keyframe").length,
        video: items.filter((i) => i.kindGroup === "video").length,
        selected: items.filter((i) => i.allReady).length,
        upstreamChanged: items.filter((i) => i.upstreamChanged).length,
      },
      items,
    },
  };
}
