// Step 4 关键帧提示词与 Step 5 视频提示词专属工作台服务端核心：
// - D64 起取消独立单帧/单镜提示词 .md 文件，三态指纹（syncMode / manualPrompt / storedBaseSha256 / promptSha256 / manualUpdatedAt）与单镜覆盖项统一收口至 <projectRoot>/.cranefilm/shot-overrides.json；
// - 写前必存 <projectRoot>/.cranefilm/snapshots/prompts/ 轻快照（schemaVersion: 2）并受 withProjectWriteLock + atomicWriteFile 保护；
// - 每次写入 .cranefilm/shot-overrides.json 后调用 assembleContentTree 刷新 04/05 发片提示词总单并同步基线；
// - Step 4 三段 \n\n 拼装（中文 避免： vs Midjourney --no <ascii> --ar --stylize）与 1..4 关键帧平等增删；
// - Step 5 四区块 \n\n + 动作行 \n、时长附带默认关、「全片默认风格限制」、声音三开关冲突预警、frames2video 锁定与 Step 4 未审门禁。
import { createHash, randomUUID } from "node:crypto";
import { lstat, readdir, readFile, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

import {
  DEFAULT_MAX_SHOT_SECONDS,
  STEP4_PROMPT_SHEET_REL_PATH,
  STEP5_PROMPT_SHEET_REL_PATH,
  TRANSITION_FRAMES_DIR,
  effectiveKeyframeMode,
  effectiveMaxShotSeconds,
  effectiveWorkflowProfile,
} from "cranefilm/lib/constants";
import { extractBoundReferenceAssets, extractEntityRefs, stripEntityRefSyntax } from "cranefilm/lib/reference-assets";
import {
  assembleShotVideoPrompt,
  buildContentTree,
  sceneDirectoryName,
  shotCreativeDuration,
  shotDirectoryName,
  shotGroupDirectoryName,
  shotSortKey,
  type ContentTree,
  type ContentTreeShot,
} from "cranefilm/lib/content-tree";
import {
  assembleContentTree,
  buildCanvasExecutionCard,
  collectShotNegativeConstraints,
  loadMaterialIndex,
  shotKeyframeIds,
  shotReferenceAssets,
  type MaterialIndex,
} from "cranefilm/lib/content-assemble";
import {
  buildNormalizedParams,
  DEFAULT_IMAGE_MODEL_KEY,
  DEFAULT_VIDEO_MODEL_KEY,
  describeImageModel,
  describeVideoModel,
  evaluateSettingsRules,
  findModelByKey,
  getDefaultVideoMode,
  getImageModeType,
  getPrimaryDurationPropKey,
  getVideoDurationSpec,
  LIBTV_IMAGE_MODELS,
  LIBTV_VIDEO_MODELS,
  MODE_TYPE_LABELS,
  resolveLegacyVideoModelKey,
  validateModelSettings,
  type CatalogModel,
  type ImageCatalogModel,
  type NormalizedProjectModelDefaults,
  type VideoCatalogModel,
} from "cranefilm/lib/libtv/model-catalog";
import {
  MODEL_PRICING_UPDATED_AT,
  getModelPricing,
  type ModelPricingEntry,
} from "cranefilm/lib/libtv/model-pricing";
import { PROJECT_CONFIG_DEFAULTS, readProjectConfig, type ExtendedProjectConfig, type ProjectStyleMode } from "cranefilm/lib/project-config";
import {
  canonicalMediaObjectId,
  deriveProcessMediaDirectory,
  describeMediaFile,
  mediaIdentityCanonicalKey,
  mediaOutputDirectory,
  parseMediaIdentityKey,
  resolveSafeProjectRelativePath,
  videoPurpose,
  type MediaCandidateRecord,
  type MediaRecord,
} from "cranefilm/lib/media-records";
import { primaryMediaCandidate } from "cranefilm/lib/media-human-state";
import type { KeyframeMode, ProjectConfig, WorkflowProfile } from "cranefilm/lib/types";

import { resolveAvwSafePath, SNAPSHOTS_DIR_NAME } from "../persist/avw-paths.js";
import { readMediaReviewStore, type MediaReviewRead } from "../persist/media-review-store.js";
import { importReferenceAsset, isSafeProjectFilePresent, listReferences } from "../references/library.js";
import type { ReferenceViewItem } from "../references/types.js";
import { atomicWriteFile } from "./atomic-write.js";
import { syncBaselineAfterDesktopWrite } from "./external-review-service.js";
import {
  addKeyframeToSourceUnlocked,
  filterAssembledTouchedPaths,
  removeKeyframesFromSourceUnlocked,
} from "./keyframe-source-sync.js";
import {
  readShotOverrides,
  readShotOverridesStrict,
  referenceSlotSchema,
  tryAllocateProportionalDurations,
  writeShotOverridesUnlocked,
  type PromptOverrideMode,
  type PromptReferenceSlot,
  type PromptSyncMode,
  type ShotOverridesStore,
  type ShotPromptOverrideEntry,
  type SoundSubtitleConstraints,
  type Step4KeyframeOverride,
  type Step5VideoOverride,
} from "./cascade-engine.js";
import { DEFAULT_VIDEO_MODEL, videoDurationCapability } from "./model-duration.js";
import { buildFilteredRecheckMap, type RecheckReason } from "./recheck.js";
import { candidateFileInfo, mediaAssetViewOf, type MediaAssetView } from "./read-model.js";
import {
  candidateNeedsStructureRecheck,
  pendingStructureRechecks,
  type StructurePendingMap,
} from "./structure-recheck.js";
export type {
  MediaAssetView,
  PromptOverrideMode,
  PromptReferenceSlot,
  PromptSyncMode,
  ShotOverridesStore,
  ShotPromptOverrideEntry,
  SoundSubtitleConstraints,
  Step4KeyframeOverride,
  Step5VideoOverride,
};
export { readShotOverrides };
import { withProjectWriteLock } from "./project-write-lock.js";

const MAX_KEYFRAMES = 4;
const PROMPT_SNAPSHOTS_SUBDIR = "prompts";

const SEPARATED_HEADER_RE = /^<!--\s*avw:auto:hash=([0-9a-f]{64})\s+mode=(auto|manual-locked)\s+base=([0-9a-f]{64})\s*-->\r?\n?/u;
const LEGACY_HEADER_RE = /^<!--\s*avw:auto:hash=([0-9a-f]{64})\s*-->\r?\n?/u;
const LEGACY_FOOTER_RE = /(?:\r?\n|^)<!--\s*avw:auto:hash=([0-9a-f]{64})\s*-->\s*$/u;
const CJK_TEST_RE = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/u;

export type PromptSyncState = "auto" | "manual-locked" | "manual-upstream-changed";

export interface UnlinkedReferenceNotice {
  token: string;
  name: string;
  kind: string;
  message: string;
  suggestedRoute: "#/settings" | "#/library";
}

export interface ModelValidationSummary {
  valid: boolean;
  reason?: string;
  errorCode?: string;
}

export interface PromptCandidateAssetView extends MediaAssetView {
  relativePath: string;
}

export interface Step4KeyframeView {
  id: string;
  no: string;
  segmentNumber: number;
  moment: string;
  relPath: string;
  mediaDirRelPath?: string;
  fileExists: boolean;
  isCustomAdded: boolean;
  syncState: PromptSyncState;
  autoUpdatedFromUpstream: boolean;
  fileSha256: string | null;
  storedBaseSha256: string | null;
  upstreamBaseSha256: string;
  modelKey: string;
  modeType: string;
  platform: "gpt-image-2" | "midjourney";
  params: Record<string, unknown>;
  validCounts: number[];
  ruleNotices: string[];
  modelValidation: ModelValidationSummary;
  isOverridden: boolean;
  recheckReasons: RecheckReason[];
  avoidMode: PromptOverrideMode;
  avoidTerms: string[];
  avoidTermsEn: string[];
  projectDefaultAvoidTerms: string[];
  turnaroundKeepWhiteBg: boolean;
  referenceOrder: PromptReferenceSlot[];
  unlinkedRefs: UnlinkedReferenceNotice[];
  leadText: string;
  visualBody: string;
  avoidTail: string;
  assembledPrompt: string;
  upstreamText: string;
  manualText: string;
  wordCount: number;
  warnings: string[];
  shotSize?: string;
  camera?: string;
  canvasCardText?: string;
  negativeConstraints?: string[];
  negativeConstraintsText?: string;
  copyablePromptSection?: string;
  candidates: PromptCandidateAssetView[];
}

export interface Step4ShotWorkspaceView {
  shotId: string;
  shotNumberLabel?: string;
  sceneId: string;
  groupId: string;
  sceneName?: string;
  groupName?: string;
  displayName: string;
  activeKeyframeId: string;
  keyframeSkipped: boolean;
  isOverridden: boolean;
  recheckReasons: RecheckReason[];
  keyframes: Step4KeyframeView[];
  summaryWarnings?: string[];
}

export interface Step4WorkspaceView {
  projectRoot: string;
  projectName: string;
  aspectRatio: string;
  styleMode: ProjectStyleMode;
  styleModeNotice: string;
  turnaroundKeepWhiteBg: boolean;
  projectDefaultAvoidTerms: string[];
  defaultImageModelKey: string;
  defaultImagePlatform: "gpt-image-2" | "midjourney";
  defaultImageSettings: Record<string, unknown>;
  pricingUpdatedAt: string;
  workflowProfile?: WorkflowProfile;
  keyframeMode?: KeyframeMode;
  maxShotSeconds?: number;
  libraryItems: ReferenceViewItem[];
  shots: Step4ShotWorkspaceView[];
}

export interface Step5SegmentLine {
  storyboardId: string;
  number: number;
  durationSeconds: number | null;
  rawText: string;
  renderedText: string;
  shotSize?: string;
  camera?: string;
  movementType?: string;
  movement?: string;
  sound?: string;
}

export interface Step5KeyframeGateSummary {
  passed: boolean;
  total: number;
  accepted: number;
  unreviewedKeyframeIds: string[];
  message: string;
}

export interface Step5TransitionFrameView {
  fileName: string;
  relPath: string;
  token: string;
  matchedShotIds: string[];
  boundToCurrentShot?: boolean;
}

export interface Step5ShotWorkspaceView {
  shotId: string;
  shotNumberLabel?: string;
  sceneId: string;
  groupId: string;
  sceneName?: string;
  groupName?: string;
  displayName: string;
  relPath: string;
  mediaDirRelPath?: string;
  fileExists: boolean;
  syncState: PromptSyncState;
  autoUpdatedFromUpstream: boolean;
  fileSha256: string | null;
  storedBaseSha256: string | null;
  upstreamBaseSha256: string;
  modelKey: string;
  modeType: string;
  isFrames2Video: boolean;
  frames2VideoNotice: string | null;
  params: Record<string, unknown>;
  validCounts: number[];
  ruleNotices: string[];
  modelValidation: ModelValidationSummary;
  isOverridden: boolean;
  recheckReasons: RecheckReason[];
  targetDurationSeconds: number | null;
  effectiveGenDurationSeconds: number | null;
  durationDeltaSeconds: number | null;
  proportionalDurations: number[];
  durationAllocationError: string | null;
  durationWarning: string | null;
  includeSegmentDuration: boolean;
  styleLimitMode: PromptOverrideMode;
  styleLimit: string;
  projectDefaultStyleLimit: string;
  soundConstraints: SoundSubtitleConstraints;
  soundConflicts: string[];
  strippedImageFlags: string[];
  referenceOrder: PromptReferenceSlot[];
  unlinkedRefs: UnlinkedReferenceNotice[];
  leadBinding: string;
  overviewTask: string;
  segments: Step5SegmentLine[];
  tailStyle: string;
  assembledPrompt: string;
  upstreamText: string;
  manualText: string;
  wordCount: number;
  warnings: string[];
  keyframeSkipped: boolean;
  keyframeGate: Step5KeyframeGateSummary;
  canvasCardText?: string;
  negativeConstraints?: string[];
  negativeConstraintsText?: string;
  copyablePromptSection?: string;
  transitionFrames?: Step5TransitionFrameView[];
  candidates: PromptCandidateAssetView[];
}

export interface Step5WorkspaceView {
  projectRoot: string;
  projectName: string;
  aspectRatio: string;
  styleMode: ProjectStyleMode;
  styleModeNotice: string;
  projectDefaultStyleLimit: string;
  projectDefaultSoundConstraints: SoundSubtitleConstraints;
  projectDefaultIncludeSegmentDuration: boolean;
  defaultVideoModelKey: string;
  defaultVideoSettings: Record<string, unknown>;
  pricingUpdatedAt: string;
  workflowProfile?: WorkflowProfile;
  keyframeMode?: KeyframeMode;
  maxShotSeconds?: number;
  videoModelDisplayName?: string;
  transitionFrames?: Step5TransitionFrameView[];
  libraryItems: ReferenceViewItem[];
  shots: Step5ShotWorkspaceView[];
}

export class PromptWorkspaceError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly httpStatus = 200,
  ) {
    super(message);
    this.name = "PromptWorkspaceError";
  }
}

export const resetShotOverrideInputSchema = z
  .object({
    shotId: z.string().min(1).max(120),
    step: z.enum(["step4", "step5", "all"]).default("all"),
    keyframeId: z.string().regex(/^keyframe-0[1-4]$/u).optional(),
  })
  .strict();

export const step4PreviewInputSchema = z
  .object({
    shotId: z.string().min(1).max(120),
    keyframeId: z.string().regex(/^keyframe-0[1-4]$/u),
    modelKey: z.string().min(1).max(120).optional(),
    platform: z.enum(["gpt-image-2", "midjourney"]).optional(),
    params: z.record(z.string(), z.unknown()).optional(),
    avoidMode: z.enum(["inherit", "override"]).optional(),
    avoidTerms: z.array(z.string().max(120)).max(40).optional(),
    avoidTermsEn: z.array(z.string().max(120)).max(40).optional(),
    referenceOrder: z.array(referenceSlotSchema).max(20).optional(),
    leadText: z.string().max(2_000).optional(),
    visualBody: z.string().max(12_000).optional(),
    assembledPrompt: z.string().max(16_000).optional(),
    manualEdit: z.boolean().optional(),
  })
  .strict();

export const step4SaveInputSchema = step4PreviewInputSchema;

export const step4KeyframeAddInputSchema = z
  .object({
    shotId: z.string().min(1).max(120),
    segmentNumber: z.number().int().min(1).max(6).default(1),
    moment: z.string().max(500).default(""),
  })
  .strict();

export const step4KeyframeDeleteInputSchema = z
  .object({
    shotId: z.string().min(1).max(120),
    keyframeId: z.string().regex(/^keyframe-0[1-4]$/u),
  })
  .strict();

export const step4ToggleShotKeyframesInputSchema = z
  .object({
    shotId: z.string().min(1).max(120),
    action: z.enum(["skip", "enable"]),
    segmentNumber: z.number().int().min(1).max(6).optional(),
    moment: z.string().max(240).optional(),
  })
  .strict();

export const step5PreviewInputSchema = z
  .object({
    shotId: z.string().min(1).max(120),
    modelKey: z.string().min(1).max(120).optional(),
    modeType: z.string().min(1).max(60).optional(),
    params: z.record(z.string(), z.unknown()).optional(),
    includeSegmentDuration: z.boolean().optional(),
    styleLimitMode: z.enum(["inherit", "override"]).optional(),
    styleLimit: z.string().max(1_000).optional(),
    soundConstraints: z
      .object({
        keepAmbient: z.boolean(),
        noMusic: z.boolean(),
        noSubtitle: z.boolean(),
      })
      .strict()
      .optional(),
    referenceOrder: z.array(referenceSlotSchema).max(20).optional(),
    leadBinding: z.string().max(4_000).optional(),
    overviewTask: z.string().max(4_000).optional(),
    segmentLines: z.array(z.string().max(4_000)).max(6).optional(),
    tailStyle: z.string().max(4_000).optional(),
    assembledPrompt: z.string().max(20_000).optional(),
    manualEdit: z.boolean().optional(),
  })
  .strict();

export const step5SaveInputSchema = step5PreviewInputSchema;

export const promptConflictResolveInputSchema = z
  .object({
    shotId: z.string().min(1).max(120),
    keyframeId: z.string().regex(/^keyframe-0[1-4]$/u).optional(),
    action: z.enum(["merge", "reset-to-upstream", "acknowledge-upstream"]),
    mergedPrompt: z.string().max(20_000).optional(),
  })
  .strict();

export const promptPromoteCandidateInputSchema = z
  .object({
    shotId: z.string().min(1).max(120),
    identityKey: z.string().min(1).max(200),
    version: z.number().int().positive(),
    candidate: z.number().int().positive(),
    action: z.enum(["attach-as-ref", "save-to-library"]),
    intent: z.enum(["character", "outfit", "scene_mood", "object_shape", "composition", "color_style"]).optional(),
    strength: z.enum(["light", "balanced", "strict"]).optional(),
    sourceNote: z.string().max(300).optional(),
  })
  .strict();

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function stripTrailingNewlines(value: string): string {
  return value.replace(/\r?\n+$/u, "");
}

function normalizeNewlines(value: string): string {
  return value.replace(/\r\n?/gu, "\n");
}

function toPosix(value: string): string {
  return value.replace(/\\/gu, "/");
}

export function normalizeVideoModeType(modeType: string | undefined): string | undefined {
  if (modeType === "first_last") return "frames2video";
  return modeType;
}

export interface ParsedPromptFile {
  kind: "separated" | "legacy" | "none";
  recordedHash: string | null;
  mode: "auto" | "manual-locked" | null;
  base: string | null;
  body: string;
}

export function parsePromptFileHeader(rawContent: string): ParsedPromptFile {
  const normalized = normalizeNewlines(rawContent);
  const sep = normalized.match(SEPARATED_HEADER_RE);
  if (sep !== null) {
    return {
      kind: "separated",
      recordedHash: sep[1]!,
      mode: sep[2] as "auto" | "manual-locked",
      base: sep[3]!,
      body: stripTrailingNewlines(normalized.slice(sep[0].length)),
    };
  }
  const leg = normalized.match(LEGACY_HEADER_RE);
  if (leg !== null) {
    return {
      kind: "legacy",
      recordedHash: leg[1]!,
      mode: null,
      base: null,
      body: stripTrailingNewlines(normalized.slice(leg[0].length)),
    };
  }
  const legTail = normalized.match(LEGACY_FOOTER_RE);
  if (legTail !== null) {
    return {
      kind: "legacy",
      recordedHash: legTail[1]!,
      mode: null,
      base: null,
      body: stripTrailingNewlines(normalized.slice(0, legTail.index)),
    };
  }
  return {
    kind: "none",
    recordedHash: null,
    mode: null,
    base: null,
    body: stripTrailingNewlines(normalized),
  };
}

async function readTextIfPresent(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

function readExtendedConfigDefaults(config: ProjectConfig | null): {
  aspectRatio: string;
  styleMode: ProjectStyleMode;
  styleModeNotice: string;
  turnaroundKeepWhiteBg: boolean;
  avoidTerms: string[];
  videoStyleLimit: string;
  videoNoMusic: boolean;
  videoNoSubtitle: boolean;
  videoKeepAmbient: boolean;
  videoIncludeSegDuration: boolean;
  defaultImageModelKey: string;
  defaultVideoModelKey: string;
  imageSettings: Record<string, unknown>;
  videoSettings: Record<string, unknown>;
  projDefaults: NormalizedProjectModelDefaults;
} {
  const ext = config as ExtendedProjectConfig | null;
  const aspectRatio = ext?.aspect_ratio?.trim() || PROJECT_CONFIG_DEFAULTS.aspect_ratio;
  const styleMode: ProjectStyleMode = ext?.style_mode === "reference" ? "reference" : PROJECT_CONFIG_DEFAULTS.style_mode;
  const styleModeNotice =
    styleMode === "reference"
      ? "当前全片启用「参考图定风格（reference）」，提示词减少堆砌文字画风词，优先由已挂载风格参考图主导视觉统一。"
      : "当前全片启用「纯文字风格控制（text）」，由全片默认风格限制句主导画风一致性。";
  const turnaroundKeepWhiteBg = ext?.turnaround_keep_white_bg ?? PROJECT_CONFIG_DEFAULTS.turnaround_keep_white_bg;
  const avoidTerms = readProjectDefaultAvoidTerms(config);
  const videoStyleLimit = readProjectDefaultStyleLimit(config);
  const videoNoMusic = ext?.video_no_music ?? PROJECT_CONFIG_DEFAULTS.video_no_music;
  const videoNoSubtitle = ext?.video_no_subtitle ?? PROJECT_CONFIG_DEFAULTS.video_no_subtitle;
  const videoKeepAmbient = ext?.video_keep_ambient ?? PROJECT_CONFIG_DEFAULTS.video_keep_ambient;
  const videoIncludeSegDuration = ext?.video_include_seg_duration ?? PROJECT_CONFIG_DEFAULTS.video_include_seg_duration;
  const defaultImageModelKey = config?.libtv?.image_model || DEFAULT_IMAGE_MODEL_KEY;
  const defaultVideoModelKey = resolveLegacyVideoModelKey(config?.libtv?.video_model || DEFAULT_VIDEO_MODEL_KEY);
  const imageSettings = { ...(config?.libtv?.image_settings ?? {}) };
  const videoSettings = { ...(config?.libtv?.video_settings ?? {}) };

  const projDefaults: NormalizedProjectModelDefaults = {
    aspectRatio,
    defaultVideoEnableSound: videoKeepAmbient,
    ...(typeof imageSettings.resolution === "string" ? { defaultImageResolution: imageSettings.resolution } : {}),
    ...(typeof videoSettings.resolution === "string" ? { defaultVideoResolution: videoSettings.resolution } : {}),
    ...(typeof imageSettings.quality === "string" ? { defaultImageQuality: imageSettings.quality } : {}),
    ...(typeof videoSettings.quality === "string" ? { defaultVideoQuality: videoSettings.quality } : {}),
    ...(typeof imageSettings.background === "string" ? { defaultImageBackground: imageSettings.background } : {}),
  };

  return {
    aspectRatio,
    styleMode,
    styleModeNotice,
    turnaroundKeepWhiteBg,
    avoidTerms,
    videoStyleLimit,
    videoNoMusic,
    videoNoSubtitle,
    videoKeepAmbient,
    videoIncludeSegDuration,
    defaultImageModelKey,
    defaultVideoModelKey,
    imageSettings,
    videoSettings,
    projDefaults,
  };
}

function normalizePromptText(value: string): string {
  return stripTrailingNewlines(normalizeNewlines(value));
}

function shotMediaDirRelPath(shot: ContentTreeShot, category: "keyframe" | "video"): string {
  return deriveProcessMediaDirectory({
    category,
    sceneDirectory: shot.sceneDirectoryName ?? sceneDirectoryName(shot.sceneId),
    groupDirectory: shot.groupDirectoryName ?? shotGroupDirectoryName(shot.groupId),
    shotDirectory: shot.directoryName ?? shotDirectoryName(shot.shotId),
  });
}

async function checkPromptSheetExists(projectRoot: string, relPath: string): Promise<boolean> {
  const abs = resolveSafeProjectRelativePath(projectRoot, relPath);
  if (abs === null) return false;
  const info = await lstat(abs).catch(() => null);
  return Boolean(info?.isFile());
}

async function refreshSummarySheetsAndBaselineUnlocked(projectRoot: string): Promise<{
  touchedRelPaths: string[];
  summaryWarnings: string[];
}> {
  const summaryWarnings: string[] = [];
  let assembleResult: Awaited<ReturnType<typeof assembleContentTree>>;
  try {
    assembleResult = await assembleContentTree(projectRoot, { force: false });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    summaryWarnings.push(`自动汇总总单刷新失败：${msg}`);
    console.warn(`[prompt-workspace] assembleContentTree failed for ${projectRoot}: ${msg}`);
    return { touchedRelPaths: [], summaryWarnings };
  }
  const filtered = filterAssembledTouchedPaths({
    modifiedSourceRelPaths: [],
    deletedDerivedRelPaths: [],
    assembleResult,
  });
  for (const failure of filtered.writeFailures) {
    summaryWarnings.push(`汇总单写入失败（${failure.relPath}）：${failure.message}`);
  }
  for (const issue of assembleResult.issues ?? []) {
    if (issue.code === "content-summary-manual-drift") {
      summaryWarnings.push(issue.message);
    }
  }
  if (filtered.touchedRelPaths.length > 0) {
    await syncBaselineAfterDesktopWrite(projectRoot, filtered.touchedRelPaths);
  }
  return { touchedRelPaths: filtered.touchedRelPaths, summaryWarnings };
}

interface SourceMutationRollbackSnapshot {
  overridesAbs: string;
  overridesRawBefore: string | null;
  sourceFiles: Array<{ relPath: string; absPath: string; contentBefore: string | null }>;
}

async function captureSourceMutationRollbackSnapshot(
  projectRoot: string,
  shot: ContentTreeShot,
): Promise<SourceMutationRollbackSnapshot> {
  const overridesAbs = resolveAvwSafePath(projectRoot, "shot-overrides.json");
  let overridesRawBefore: string | null = null;
  try {
    overridesRawBefore = await readFile(overridesAbs, "utf8");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
      throw error;
    }
  }
  const relPaths = [...new Set([shot.relPath, ...shot.storyboards.map((sb) => sb.relPath)])];
  const sourceFiles: SourceMutationRollbackSnapshot["sourceFiles"] = [];
  for (const relPath of relPaths) {
    const absPath = resolveSafeProjectRelativePath(projectRoot, relPath);
    if (absPath === null) continue;
    let contentBefore: string | null = null;
    try {
      const info = await lstat(absPath);
      if (info.isSymbolicLink() || !info.isFile()) continue;
      contentBefore = await readFile(absPath, "utf8");
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        throw error;
      }
    }
    sourceFiles.push({ relPath, absPath, contentBefore });
  }
  return { overridesAbs, overridesRawBefore, sourceFiles };
}

async function restoreSourceMutationRollbackSnapshot(
  projectRoot: string,
  snapshot: SourceMutationRollbackSnapshot,
): Promise<void> {
  if (snapshot.overridesRawBefore === null) {
    await unlink(snapshot.overridesAbs).catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        console.warn(`[prompt-workspace] 回滚删除 ${snapshot.overridesAbs} 失败：`, err);
      }
    });
  } else {
    await atomicWriteFile(snapshot.overridesAbs, snapshot.overridesRawBefore, { allowedRoot: projectRoot }).catch(
      (err: unknown) => {
        console.warn(`[prompt-workspace] 回滚恢复 ${snapshot.overridesAbs} 失败：`, err);
      },
    );
  }
  for (const file of snapshot.sourceFiles) {
    if (file.contentBefore === null) {
      await unlink(file.absPath).catch((err: unknown) => {
        if ((err as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
          console.warn(`[prompt-workspace] 回滚删除 ${file.relPath} 失败：`, err);
        }
      });
    } else {
      await atomicWriteFile(file.absPath, file.contentBefore, { allowedRoot: projectRoot }).catch((err: unknown) => {
        console.warn(`[prompt-workspace] 回滚恢复 ${file.relPath} 失败：`, err);
      });
    }
  }
  try {
    const { summaryWarnings: warnings } = await refreshSummarySheetsAndBaselineUnlocked(projectRoot);
    if (warnings.length > 0) {
      console.warn(`[prompt-workspace] 回滚后刷新总单存在警告：${warnings.join("；")}`);
    }
  } catch (err: unknown) {
    console.warn("[prompt-workspace] 回滚后刷新总单失败：", err);
  }
}

async function savePromptSnapshotUnlocked(input: {
  projectRoot: string;
  step: "step4" | "step5";
  shotId: string;
  keyframeId?: string;
  entryBefore: ShotPromptOverrideEntry | null;
}): Promise<string> {
  const snapshotId = `${input.step}-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}.json`;
  const snapshotAbs = resolveAvwSafePath(input.projectRoot, SNAPSHOTS_DIR_NAME, PROMPT_SNAPSHOTS_SUBDIR, snapshotId);
  const serializedBefore = input.entryBefore === null ? null : JSON.stringify(input.entryBefore);
  const payload = {
    schemaVersion: 2,
    step: input.step,
    shotId: input.shotId,
    ...(input.keyframeId !== undefined ? { keyframeId: input.keyframeId } : {}),
    createdAt: new Date().toISOString(),
    entryBefore: input.entryBefore,
    sha256Before: serializedBefore === null ? null : sha256(serializedBefore),
  };
  await atomicWriteFile(snapshotAbs, `${JSON.stringify(payload, null, 2)}\n`, { allowedRoot: input.projectRoot });
  return toPosix(path.relative(input.projectRoot, snapshotAbs));
}

function splitTermList(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  const raw = Array.isArray(value) ? value : [value];
  const out: string[] = [];
  for (const entry of raw) {
    for (const part of entry.split(/[,，、;\n]+/u)) {
      const cleaned = part.trim();
      if (cleaned.length > 0 && !out.includes(cleaned)) out.push(cleaned);
    }
  }
  return out;
}

function readProjectDefaultAvoidTerms(config: ProjectConfig | null): string[] {
  const fromConfig = splitTermList(config?.image_avoid_words);
  return fromConfig.length > 0 ? fromConfig : ["现代文字", "水印", "画面变形"];
}

function readProjectDefaultStyleLimit(config: ProjectConfig | null): string {
  const ext = config as ExtendedProjectConfig | null;
  const raw = config?.video_style_limit;
  const fallback =
    ext?.style_mode === "reference"
      ? "以已挂载风格参考图为准保持全片光影质感与角色三视图特征"
      : "保持全片统一光影质感与角色三视图特征";
  if (raw === undefined) return fallback;
  if (Array.isArray(raw)) {
    const joined = raw.map((item) => item.trim()).filter(Boolean).join("；");
    return joined || fallback;
  }
  return raw.trim() || fallback;
}

function defaultAspectRatio(config: ProjectConfig | null): string {
  return config?.aspect_ratio?.trim() || "16:9";
}

function isMidjourneyPlatformOrModel(platform: string | undefined, modelKey: string | undefined): boolean {
  const p = (platform ?? "").toLowerCase();
  const m = (modelKey ?? "").toLowerCase();
  return p === "midjourney" || m.includes("midjourney") || m.startsWith("mj-");
}

function stripCopyableAvoidTail(rawVisual: string): string {
  return normalizeNewlines(rawVisual)
    .replace(/\n*(?:避免[：:][^\n]*)$/u, "")
    .replace(/\s+--no\s+[^\n]+(?:\s+--(?:ar|stylize|style|v)\s+\S+)*/gu, "")
    .trim();
}

function sanitizeEnglishTerms(terms: readonly string[]): { clean: string[]; rejectedChinese: string[] } {
  const clean: string[] = [];
  const rejectedChinese: string[] = [];
  for (const term of terms) {
    const trimmed = term.trim();
    if (!trimmed) continue;
    if (CJK_TEST_RE.test(trimmed)) {
      rejectedChinese.push(trimmed);
      continue;
    }
    const ascii = trimmed.replace(/[^\x20-\x7e]/gu, "").trim();
    if (ascii.length > 0 && !clean.includes(ascii)) clean.push(ascii);
  }
  return { clean, rejectedChinese };
}

const SETTING_REF_SUFFIX_RE = /(?:三视图|场景图|道具图|风格图|参考图|定妆图|角色图)$/u;
const NON_SETTING_ENTITY_CATEGORIES = new Set(["shot", "scene-unit", "group", "segment"]);

function compactSettingKey(raw: string): string {
  return raw
    .trim()
    .replace(/^@+/u, "")
    .replace(/\.[a-z0-9]{2,5}$/iu, "")
    .replace(SETTING_REF_SUFFIX_RE, "")
    .replace(/[\s_·•\-—]+/gu, "")
    .toLowerCase();
}

function extractUsageEntityIds(targetId: string): string[] {
  const ids = new Set<string>();
  const trimmed = targetId.trim().toLowerCase();
  if (trimmed.length === 0) return [];
  ids.add(trimmed);
  for (const seg of trimmed.split(":")) {
    const part = seg.trim();
    if (part.length > 0) ids.add(part);
  }
  return [...ids];
}

function collectSeedReferencesAndUnlinked(
  shot: ContentTreeShot,
  libraryItems: readonly ReferenceViewItem[],
  verifiedFileHashes: ReadonlyMap<string, string>,
  styleMode: ProjectStyleMode = "text",
): { slots: PromptReferenceSlot[]; unlinkedRefs: UnlinkedReferenceNotice[] } {
  const slots: PromptReferenceSlot[] = [];
  const seen = new Set<string>();
  const refTokens = [...shotReferenceAssets(shot)];
  const seenTokens = new Set(refTokens.map((t) => t.token));
  for (const sb of shot.storyboards) {
    for (const token of extractBoundReferenceAssets(sb.document.bodySection, { step: 4, excludeSections: true })) {
      if (seenTokens.has(token.token)) continue;
      seenTokens.add(token.token);
      refTokens.push(token);
    }
  }

  const referencedEntityIds = new Set<string>();
  const referencedNames = new Set<string>();
  for (const token of refTokens) {
    const key = compactSettingKey(token.name);
    if (key.length > 0) referencedNames.add(key);
  }
  for (const rawText of [shot.document.raw, ...shot.storyboards.map((sb) => sb.document.raw)]) {
    for (const entityRef of extractEntityRefs(rawText)) {
      if (NON_SETTING_ENTITY_CATEGORIES.has(entityRef.category)) continue;
      referencedEntityIds.add(entityRef.entityId.toLowerCase());
      const key = compactSettingKey(entityRef.displayName);
      if (key.length > 0) referencedNames.add(key);
    }
  }

  const canonicalShotId = canonicalMediaObjectId(shot.shotId);
  // 仅挂载经过 realpath 与真盘 sha256 校验通过的真实参考文件，绝不为缺失文件合成假路径或假哈希；
  // 设定图仅按本镜实际引用的实体 ID 或分隔符归一化后的完整名称精准挂载，避免把全片设定图或近似子名串入本镜。
  for (const item of libraryItems) {
    if (item.missingOnDisk) continue;
    const titleKey = compactSettingKey(item.creatorView.title || "");
    const fileStem = (item.fileName || "").replace(/\.[^.\\/]+$/u, "");
    const fileStemKey = compactSettingKey(fileStem);
    const matchesReferencedName =
      referencedNames.size > 0
      && (
        (titleKey.length > 0 && referencedNames.has(titleKey))
        || (fileStemKey.length > 0 && referencedNames.has(fileStemKey))
      );
    const isStyleRefItem = (item.intent as string | undefined) === "style" || item.intent === "color_style";

    const isBound = item.usages.some((u) => {
      if (u.targetType !== "setting" && canonicalMediaObjectId(u.targetId) === canonicalShotId) {
        return true;
      }
      if (u.targetType === "setting") {
        const usageEntityIds = extractUsageEntityIds(u.targetId);
        if (styleMode === "reference" && (isStyleRefItem || usageEntityIds.some((eid) => eid.startsWith("sty-")))) {
          return true;
        }
        if (usageEntityIds.some((eid) => referencedEntityIds.has(eid))) {
          return true;
        }
        if (matchesReferencedName) {
          return true;
        }
      }
      return false;
    });
    if (!isBound) continue;
    const diskSha = verifiedFileHashes.get(item.relativePath);
    if (diskSha === undefined) continue;
    if (seen.has(item.relativePath)) continue;
    seen.add(item.relativePath);
    slots.push({
      id: item.id,
      referenceId: item.id,
      path: item.relativePath,
      sha256: diskSha,
      title: item.creatorView.title || item.fileName,
      intent: item.intent ?? "character",
      ...(item.characterSubtype ? { characterSubtype: item.characterSubtype } : {}),
      strength: item.strength ?? "balanced",
      ...(item.realisticFaceNotice ? { realisticFaceNotice: true } : {}),
    });
  }

  const unlinkedRefs: UnlinkedReferenceNotice[] = [];
  for (const token of refTokens) {
    const tokenNameKey = compactSettingKey(token.name);
    const tokenRawKey = compactSettingKey(token.token);
    const refIdMatch =
      token.token.match(/\(ref:([A-Za-z0-9_-]+)\)/iu)
      ?? token.token.match(/\bref:([A-Za-z0-9_-]+)/iu)
      ?? token.name.match(/\bref:([A-Za-z0-9_-]+)/iu);
    const tokenRefId = refIdMatch?.[1]?.trim().toLowerCase() ?? "";
    const matched = slots.some((slot) => {
      if (tokenRefId.length > 0) {
        const slotRefId = (slot.referenceId ?? "").trim().toLowerCase();
        const slotId = slot.id.trim().toLowerCase();
        if (slotRefId === tokenRefId || slotId === tokenRefId) {
          return true;
        }
      }
      const slotTitleKey = compactSettingKey(slot.title);
      const slotStemKey = compactSettingKey(path.basename(slot.path).replace(/\.[^.\\/]+$/u, ""));
      const slotKeys = [slotTitleKey, slotStemKey].filter((k) => k.length > 0);
      if (slotKeys.length === 0) return false;
      return (
        (tokenNameKey.length > 0 && slotKeys.includes(tokenNameKey))
        || (tokenRawKey.length > 0 && slotKeys.includes(tokenRawKey))
      );
    });
    if (matched) continue;
    unlinkedRefs.push({
      token: token.token,
      name: token.name,
      kind: token.kind,
      message: `「${token.token}」尚无真实参考文件，需先在第 2 步设为定妆或从素材库绑定真图。`,
      suggestedRoute: "#/settings",
    });
  }
  return { slots, unlinkedRefs };
}

function sameReferenceOrder(
  a: readonly PromptReferenceSlot[],
  b: readonly PromptReferenceSlot[],
): boolean {
  if (a.length !== b.length) return false;
  return a.every((slot, idx) => {
    const other = b[idx]!;
    return (
      slot.path === other.path
      && slot.sha256 === other.sha256
      && slot.intent === other.intent
      && slot.strength === other.strength
      && slot.characterSubtype === other.characterSubtype
    );
  });
}

function filterVerifiedSlotsSync(
  slots: readonly PromptReferenceSlot[] | undefined,
  verifiedFileHashes: ReadonlyMap<string, string>,
): PromptReferenceSlot[] | undefined {
  if (slots === undefined) return undefined;
  const out: PromptReferenceSlot[] = [];
  for (const slot of slots) {
    const realSha = verifiedFileHashes.get(slot.path);
    if (realSha === undefined) continue;
    out.push({ ...slot, sha256: realSha });
  }
  return out;
}

function buildStep4Lead(slots: readonly PromptReferenceSlot[], platform: "gpt-image-2" | "midjourney"): string {
  if (slots.length === 0) return "";
  if (platform === "midjourney") {
    return `Reference ${slots.map((slot, idx) => `{{Image ${idx + 1}}}`).join(", ")}, consistent visual identity and lighting.`;
  }
  return `参考${slots.map((slot, idx) => `{{Image ${idx + 1}}}（${slot.title}）`).join("、")}。`;
}

function buildStep4AvoidTail(input: {
  platform: "gpt-image-2" | "midjourney";
  avoidTerms: readonly string[];
  avoidTermsEn: readonly string[];
  aspectRatio: string;
  stylize: number;
}): { tail: string; rejectedChineseForMj: string[] } {
  if (input.platform === "midjourney") {
    const enCheck = sanitizeEnglishTerms(input.avoidTermsEn);
    const parts: string[] = [];
    if (enCheck.clean.length > 0) {
      parts.push(`--no ${enCheck.clean.join(", ")}`);
    }
    parts.push(`--ar ${input.aspectRatio}`);
    parts.push(`--stylize ${Math.max(0, Math.min(1000, Math.round(input.stylize)))}`);
    return { tail: parts.join(" "), rejectedChineseForMj: enCheck.rejectedChinese };
  }
  const cleanCn = input.avoidTerms.map((item) => item.trim()).filter(Boolean);
  return {
    tail: cleanCn.length > 0 ? `避免：${cleanCn.join("、")}。` : "",
    rejectedChineseForMj: [],
  };
}

export function assembleStep4PromptParts(input: {
  platform: "gpt-image-2" | "midjourney";
  slots: readonly PromptReferenceSlot[];
  leadText?: string;
  visualBody: string;
  avoidTerms: readonly string[];
  avoidTermsEn: readonly string[];
  aspectRatio: string;
  stylize?: number;
}): {
  leadText: string;
  visualBody: string;
  avoidTail: string;
  assembledPrompt: string;
  warnings: string[];
} {
  const warnings: string[] = [];
  const leadText = (input.leadText !== undefined ? input.leadText : buildStep4Lead(input.slots, input.platform)).trim();
  const visualBody = stripCopyableAvoidTail(stripEntityRefSyntax(input.visualBody));
  const { tail: avoidTail, rejectedChineseForMj } = buildStep4AvoidTail({
    platform: input.platform,
    avoidTerms: input.avoidTerms,
    avoidTermsEn: input.avoidTermsEn,
    aspectRatio: input.aspectRatio,
    stylize: input.stylize ?? 200,
  });

  if (rejectedChineseForMj.length > 0) {
    warnings.push(`Midjourney 英文规避词禁止混入中文，已过滤：${rejectedChineseForMj.join("、")}。`);
  }
  if (input.platform === "midjourney" && CJK_TEST_RE.test(leadText)) {
    warnings.push("Midjourney 模式参考引导句含中文字符，请改用英文参考描述。");
  }
  if (/--cref\b/iu.test(visualBody) || /--cref\b/iu.test(avoidTail)) {
    warnings.push("检测到 --cref 参数；V8 目录不支持该参数，建议改用工作台参考槽位。");
  }

  const assembledPrompt = [leadText, visualBody, avoidTail].filter((block) => block.length > 0).join("\n\n");
  if (assembledPrompt.length > 1000) {
    warnings.push(`当前图片提示词共 ${assembledPrompt.length} 字符，超过 1000 字上限，建议精简以免被模型截断。`);
  } else if (assembledPrompt.length > 800) {
    warnings.push(`当前图片提示词共 ${assembledPrompt.length} 字符，接近长句预警线（800 字）。`);
  }

  return { leadText, visualBody, avoidTail, assembledPrompt, warnings };
}

export function detectSoundSubtitleConflicts(
  textWithoutConstraintLine: string,
  constraints: SoundSubtitleConstraints,
): string[] {
  const conflicts: string[] = [];
  if (
    constraints.noMusic &&
    /(?:加配乐|加背景音乐|配背景音乐|配乐(?:起|响|渐强|伴奏)|有配乐|加入配乐|加入\s*BGM|添加背景音乐|背景音乐渐入)/iu.test(
      textWithoutConstraintLine,
    )
  ) {
    conflicts.push("已勾选「无配乐」，但画面/动作正文出现配乐矛盾词（如加配乐/加背景音乐），请删改冲突表述。");
  }
  if (
    constraints.noSubtitle &&
    /(?:带字幕|加字幕|显示字幕|加上字幕|配上字幕|有字幕)/iu.test(textWithoutConstraintLine)
  ) {
    conflicts.push("已勾选「无字幕」，但画面/动作正文出现字幕矛盾词（如带字幕/加字幕），请删改冲突表述。");
  }
  if (
    !constraints.keepAmbient &&
    /(?:保留环境声|环境音效清晰|保留原声环境)/iu.test(textWithoutConstraintLine)
  ) {
    conflicts.push("已取消勾选「保留环境声」，但正文写有“保留环境声”字样，请确认是否一致。");
  }
  return conflicts;
}

export function stripAccidentalImageFlags(text: string): { cleaned: string; stripped: string[] } {
  const stripped: string[] = [];
  const patterns: Array<{ label: string; regex: RegExp }> = [
    { label: "--no", regex: /\s*--no\s+[^-\n]+/gu },
    { label: "--ar", regex: /\s*--ar\s+\S+/gu },
    { label: "--stylize", regex: /\s*--stylize\s+\d+/gu },
    { label: "--style", regex: /\s*--style\s+\S+/gu },
    { label: "--v", regex: /\s*--v\s+\S+/gu },
    { label: "--cref", regex: /\s*--cref\s+\S+/gu },
    { label: "--sref", regex: /\s*--sref\s+\S+/gu },
  ];
  let cleaned = normalizeNewlines(text);
  for (const item of patterns) {
    if (item.regex.test(cleaned)) {
      stripped.push(item.label);
      cleaned = cleaned.replace(item.regex, "");
    }
  }
  cleaned = cleaned.replace(/[ \t]+\n/gu, "\n").replace(/\n{3,}/gu, "\n\n").trim();
  return { cleaned, stripped };
}

function formatSegmentWithOptionalDuration(text: string, durationSeconds: number | null, includeDuration: boolean): string {
  const clean = stripTrailingNewlines(stripEntityRefSyntax(text)).replace(
    /^(镜头\s*\d+)\s*[（(][^）)]*[）)]\s*([：:])/u,
    "$1$2",
  );
  if (!includeDuration || durationSeconds === null) return clean;
  const matched = clean.match(/^(镜头\s*\d+)\s*([：:])([\s\S]*)$/u);
  if (matched !== null) {
    return `${matched[1]}（${durationSeconds}秒）${matched[2]}${matched[3]}`;
  }
  return `${clean}（${durationSeconds}秒）`;
}

function buildStep5Lead(input: {
  modeType: string;
  refs: readonly PromptReferenceSlot[];
  upstreamBefore: string;
  isManualLead?: boolean;
}): { leadBinding: string; notice: string | null } {
  const isFrames = normalizeVideoModeType(input.modeType) === "frames2video";
  if (isFrames) {
    const first = input.refs[0];
    const second = input.refs[1];
    const leadText =
      first && second
        ? `首帧为{{Image 1}}（${first.title}），尾帧为{{Image 2}}（${second.title}），动作自首帧连贯过渡至尾帧。`
        : first
          ? `首帧为{{Image 1}}（${first.title}）。`
          : input.upstreamBefore || "请挂载 1-2 张首尾帧参考图以生成过渡视频。";
    return {
      leadBinding: leadText,
      notice: "当前处于首尾帧模式（frames2video）：前 2 张参考图已锁定为首帧/尾帧；请保持首尾帧比例与目标视频画幅一致。",
    };
  }
  if (input.upstreamBefore.trim().length > 0) {
    return { leadBinding: input.upstreamBefore.trim(), notice: null };
  }
  if (input.refs.length > 0) {
    return {
      leadBinding: `参考主体按顺序对应${input.refs.map((ref, idx) => `{{Mixed ${idx + 1}}}（${ref.title}）`).join("、")}。`,
      notice: null,
    };
  }
  return { leadBinding: "", notice: null };
}

function buildStep5Tail(styleLimit: string, constraints: SoundSubtitleConstraints): string {
  const base = styleLimit.trim();
  const soundTokens: string[] = [];
  if (constraints.keepAmbient && !base.includes("保留环境声")) soundTokens.push("保留环境声");
  if (constraints.noMusic && !base.includes("无配乐")) soundTokens.push("无配乐");
  if (constraints.noSubtitle && !base.includes("无字幕")) soundTokens.push("无字幕");
  const soundLine = soundTokens.length > 0 ? `${soundTokens.join("、")}。` : "";
  if (base && soundLine) {
    const punctuated = /[。！？!?]$/u.test(base) ? base : `${base}。`;
    return `${punctuated} ${soundLine}`;
  }
  return base || soundLine;
}

export function assembleStep5PromptParts(input: {
  modeType: string;
  refs: readonly PromptReferenceSlot[];
  upstreamBefore: string;
  leadBindingOverride?: string;
  overviewTask: string;
  segmentLines: readonly {
    storyboardId: string;
    number: number;
    durationSeconds: number | null;
    rawText: string;
    shotSize?: string;
    camera?: string;
    movementType?: string;
    movement?: string;
    sound?: string;
  }[];
  allocatedDurations?: readonly number[];
  includeSegmentDuration: boolean;
  styleLimit: string;
  tailOverride?: string;
  soundConstraints: SoundSubtitleConstraints;
}): {
  leadBinding: string;
  overviewTask: string;
  renderedSegments: Step5SegmentLine[];
  tailStyle: string;
  assembledPrompt: string;
  isFrames2Video: boolean;
  frames2VideoNotice: string | null;
  soundConflicts: string[];
  strippedImageFlags: string[];
  warnings: string[];
} {
  const normalizedMode = normalizeVideoModeType(input.modeType) ?? "mixed2video";
  const isFrames2Video = normalizedMode === "frames2video";
  const autoLead = buildStep5Lead({ modeType: normalizedMode, refs: input.refs, upstreamBefore: input.upstreamBefore });

  const leadRaw = input.leadBindingOverride !== undefined ? input.leadBindingOverride.trim() : autoLead.leadBinding;
  const overviewRaw = input.overviewTask.trim();
  const renderedSegments: Step5SegmentLine[] = input.segmentLines.map((seg, idx) => {
    const effectiveSegSec = input.allocatedDurations?.[idx] ?? seg.durationSeconds;
    return {
      storyboardId: seg.storyboardId,
      number: seg.number,
      durationSeconds: effectiveSegSec,
      rawText: seg.rawText,
      renderedText: formatSegmentWithOptionalDuration(seg.rawText, effectiveSegSec, input.includeSegmentDuration),
      ...(seg.shotSize ? { shotSize: seg.shotSize } : {}),
      ...(seg.camera ? { camera: seg.camera } : {}),
      ...(seg.movementType ? { movementType: seg.movementType } : {}),
      ...(seg.movement ? { movement: seg.movement } : {}),
      ...(seg.sound ? { sound: seg.sound } : {}),
    };
  });
  const segmentBlock = renderedSegments.map((s) => s.renderedText).filter(Boolean).join("\n");
  const tailStyleRaw = input.tailOverride !== undefined ? input.tailOverride.trim() : buildStep5Tail(input.styleLimit, input.soundConstraints);

  const bodyBeforeTail = [leadRaw, overviewRaw, segmentBlock].filter(Boolean).join("\n\n");
  const soundConflicts = detectSoundSubtitleConflicts(bodyBeforeTail, input.soundConstraints);

  const combinedRaw = [leadRaw, overviewRaw, segmentBlock, tailStyleRaw].filter(Boolean).join("\n\n");
  const { cleaned: assembledPrompt, stripped: strippedImageFlags } = stripAccidentalImageFlags(combinedRaw);

  const warnings: string[] = [...soundConflicts];
  if (strippedImageFlags.length > 0) {
    warnings.push(`已自动剥离混入的图片参数标记（${strippedImageFlags.join("、")}），避免影响视频平台解析。`);
  }
  if (assembledPrompt.length > 1500) {
    warnings.push(`当前视频提示词共 ${assembledPrompt.length} 字符，超过 1500 字红线，请精简分镜动作描述。`);
  } else if (assembledPrompt.length > 800) {
    warnings.push(`当前视频提示词共 ${assembledPrompt.length} 字符，超过 800 字黄灯提醒线。`);
  }

  return {
    leadBinding: stripAccidentalImageFlags(leadRaw).cleaned,
    overviewTask: stripAccidentalImageFlags(overviewRaw).cleaned,
    renderedSegments,
    tailStyle: stripAccidentalImageFlags(tailStyleRaw).cleaned,
    assembledPrompt,
    isFrames2Video,
    frames2VideoNotice: autoLead.notice,
    soundConflicts,
    strippedImageFlags,
    warnings,
  };
}

interface VerifiedCandidateDiskState {
  currentSha256: string | undefined;
  relativePath: string;
}

type VerifiedCandidateDiskMap = WeakMap<MediaCandidateRecord, VerifiedCandidateDiskState>;

interface ShotDirLookupEntry {
  sceneDirectory: string;
  groupDirectory: string;
  shotDirectory: string;
}

async function tryVerifyCandidateRelPath(
  projectRoot: string,
  realRoot: string,
  candidateRel: string,
): Promise<VerifiedCandidateDiskState | null> {
  const safeAbs = resolveSafeProjectRelativePath(projectRoot, candidateRel);
  if (safeAbs === null) return null;
  try {
    const resolvedReal = await realpath(safeAbs);
    const rel = path.relative(realRoot, resolvedReal);
    if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
    const fileStat = await lstat(safeAbs).catch(() => null);
    if (!fileStat || fileStat.isSymbolicLink() || !fileStat.isFile() || fileStat.size <= 0) return null;
    const described = await describeMediaFile(resolvedReal).catch(() => undefined);
    if (described === undefined || described.bytes <= 0) return null;
    return {
      currentSha256: described.sha256,
      relativePath: toPosix(path.relative(realRoot, resolvedReal)),
    };
  } catch {
    return null;
  }
}

async function resolveVerifiedCandidateDiskState(
  projectRoot: string,
  realRoot: string,
  record: MediaRecord,
  candidate: MediaCandidateRecord,
  shotDirs?: ReadonlyMap<string, ShotDirLookupEntry>,
): Promise<VerifiedCandidateDiskState> {
  const fallbackDir = toPosix(
    candidate.mediaDir ?? record.identity.mediaDir ?? mediaOutputDirectory(record.identity),
  );
  const fallbackRel = toPosix(path.posix.join(fallbackDir, candidate.fileName));
  const hasExplicitRel = typeof candidate.relativePath === "string" && candidate.relativePath.trim().length > 0;
  if (hasExplicitRel) {
    const rawExplicit = candidate.relativePath!.trim();
    const hit = await tryVerifyCandidateRelPath(projectRoot, realRoot, rawExplicit);
    if (hit !== null) return hit;
    // 显式相对路径缺失或不可读时绝不回退默认路径或轻信历史 sha256
    return {
      currentSha256: undefined,
      relativePath: toPosix(rawExplicit),
    };
  }

  if (candidate.mediaDir) {
    const hit = await tryVerifyCandidateRelPath(
      projectRoot,
      realRoot,
      toPosix(path.posix.join(candidate.mediaDir, candidate.fileName)),
    );
    if (hit !== null) return hit;
  }

  if (record.identity.mediaDir) {
    const hit = await tryVerifyCandidateRelPath(
      projectRoot,
      realRoot,
      toPosix(path.posix.join(record.identity.mediaDir, candidate.fileName)),
    );
    if (hit !== null) return hit;
  }

  if (record.identity.category === "keyframe" || record.identity.category === "video") {
    const shotEntry = shotDirs?.get(canonicalMediaObjectId(record.identity.objectId));
    if (shotEntry !== undefined) {
      const derivedDir = deriveProcessMediaDirectory({
        category: record.identity.category,
        sceneDirectory: shotEntry.sceneDirectory,
        groupDirectory: shotEntry.groupDirectory,
        shotDirectory: shotEntry.shotDirectory,
      });
      const hit = await tryVerifyCandidateRelPath(
        projectRoot,
        realRoot,
        toPosix(path.posix.join(derivedDir, candidate.fileName)),
      );
      if (hit !== null) return hit;
    }
  }

  const info = await candidateFileInfo(projectRoot, record, candidate);
  if (info.sha256 !== undefined && info.absolutePath !== undefined) {
    const fileStat = await lstat(info.absolutePath).catch(() => null);
    if (fileStat && fileStat.isFile() && !fileStat.isSymbolicLink() && fileStat.size > 0) {
      return {
        currentSha256: info.sha256,
        relativePath: toPosix(path.relative(realRoot, info.absolutePath)),
      };
    }
  }

  return { currentSha256: undefined, relativePath: fallbackRel };
}

function collectCandidateViews(
  _projectRoot: string,
  _index: MaterialIndex,
  review: MediaReviewRead,
  record: MediaRecord | undefined,
  verifiedCandidates?: VerifiedCandidateDiskMap,
  structurePending?: StructurePendingMap,
): PromptCandidateAssetView[] {
  if (record === undefined) return [];
  const dir = toPosix(mediaOutputDirectory(record.identity));
  return record.candidates
    .slice()
    .sort((a, b) => (b.version - a.version) || (b.candidate - a.candidate))
    .map((candidate) => {
      const diskState = verifiedCandidates?.get(candidate);
      const currentSha256 = diskState?.currentSha256;
      const needsStructure = structurePending
        ? candidateNeedsStructureRecheck(structurePending, record, candidate)
        : false;
      const view = mediaAssetViewOf(record, candidate, currentSha256, review, needsStructure);
      const relativePath =
        diskState?.relativePath ??
        (candidate.relativePath?.trim() ? toPosix(candidate.relativePath.trim()) : `${dir}/${candidate.fileName}`);
      return { ...view, relativePath };
    });
}

function formatShotNumberLabel(shotId: string): string {
  const matched = shotId.match(/(\d+)([a-z])?$/iu);
  if (!matched?.[1]) return shotId;
  const num = Number.parseInt(matched[1], 10);
  const padded = String(Number.isFinite(num) ? num : matched[1]).padStart(2, "0");
  return `${padded}${(matched[2] ?? "").toLowerCase()}`;
}

function resolveModelMaxShotSeconds(config: ProjectConfig | null): number {
  const model = config?.libtv?.video_model ?? DEFAULT_VIDEO_MODEL;
  const capability = videoDurationCapability(model);
  const capabilityMax =
    capability.kind === "range"
      ? capability.max
      : capability.kind === "discrete" && capability.values.length > 0
        ? Math.max(...capability.values)
        : null;
  const explicitMax = config?.platforms?.video?.max_shot_seconds;
  if (explicitMax !== undefined) {
    const raw = effectiveMaxShotSeconds(config);
    // 历史模板默认写入的 15s 不应死锁高上限模型（如 Seedance 2.5 的 30s）；显式自定义上限仍生效
    if (explicitMax === DEFAULT_MAX_SHOT_SECONDS && capabilityMax !== null && capabilityMax > DEFAULT_MAX_SHOT_SECONDS) {
      return capabilityMax;
    }
    return Math.max(1, capabilityMax !== null ? Math.min(capabilityMax, raw) : raw);
  }
  return capabilityMax ?? effectiveMaxShotSeconds(config);
}

function formatVideoModelPlatformDisplay(config: ProjectConfig | null, fallbackName: string): string {
  const rawModel = config?.platforms?.video?.model?.trim();
  const maxShotSeconds = resolveModelMaxShotSeconds(config);
  if (rawModel) {
    if (/seedance[-_\s]*2\.?5/iu.test(rawModel)) {
      return "Seedance 2.5";
    }
    return rawModel;
  }
  if (config?.platforms?.video?.default === "seedance" && maxShotSeconds >= 30) {
    return "Seedance 2.5";
  }
  return fallbackName;
}

function buildStep4CardAndNegatives(input: {
  shot: ContentTreeShot;
  index: MaterialIndex;
  platform: "gpt-image-2" | "midjourney";
  modelKey: string;
  ratioStr: string;
  refs: readonly PromptReferenceSlot[];
  avoidTerms: readonly string[];
  avoidTail: string;
  effectiveText: string;
}): {
  canvasCardText: string;
  negativeConstraints: string[];
  negativeConstraintsText: string;
  copyablePromptSection: string;
} {
  const copyablePromptSection = input.effectiveText.trim();

  const shotNeg = collectShotNegativeConstraints(input.shot, input.index);
  const negativeConstraints: string[] = [];
  const pushNeg = (value: string): void => {
    const cleaned = value.trim();
    if (cleaned && !negativeConstraints.includes(cleaned)) negativeConstraints.push(cleaned);
  };
  if (input.avoidTail.trim()) pushNeg(input.avoidTail.trim());
  for (const term of input.avoidTerms) {
    if (term.trim()) pushNeg(`避免：${term.trim()}`);
  }
  for (const merged of shotNeg.merged) pushNeg(merged);

  const negativeConstraintsText = negativeConstraints.map((item) => `- ${item}`).join("\n");

  const slotLines =
    input.refs.length > 0
      ? input.refs.map((slot, idx) => `- {{Image ${idx + 1}}}：${slot.title}（${slot.path}）`)
      : ["- 本关键帧无额外上传参考图，可直接按提示词生图。"];
  const modelDisplay = findModelByKey(input.modelKey)?.name ?? input.modelKey;
  const canvasCardText = [
    `- 生图平台 / 模型：${input.platform === "midjourney" ? "Midjourney" : "LibTV / GPT Image 2"}（${modelDisplay}）`,
    `- 画幅比例：${input.ratioStr}`,
    "- 参考图上传顺序：",
    ...slotLines,
  ].join("\n");

  return {
    canvasCardText,
    negativeConstraints,
    negativeConstraintsText,
    copyablePromptSection,
  };
}

function buildStep5CardAndNegatives(input: {
  shot: ContentTreeShot;
  index: MaterialIndex;
  modelDisplay: string;
  targetDurationSeconds: number | null;
  aspectRatio: string;
  soundConstraints: SoundSubtitleConstraints;
  effectiveText: string;
}): {
  canvasCardText: string;
  negativeConstraints: string[];
  negativeConstraintsText: string;
  copyablePromptSection: string;
} {
  const copyablePromptSection = input.effectiveText.trim();

  const shotNeg = collectShotNegativeConstraints(input.shot, input.index);
  const negativeConstraints: string[] = [];
  const pushNeg = (value: string): void => {
    const cleaned = value.trim();
    if (cleaned && !negativeConstraints.includes(cleaned)) negativeConstraints.push(cleaned);
  };
  if (input.soundConstraints.noMusic || input.soundConstraints.noSubtitle) {
    const parts = [
      input.soundConstraints.noMusic ? "无配乐" : "",
      input.soundConstraints.noSubtitle ? "无字幕" : "",
    ].filter(Boolean);
    if (parts.length > 0) pushNeg(`${parts.join("、")}。`);
  }
  pushNeg("画面里不要出现文字、字幕条、水印或平台角标。");
  if (input.targetDurationSeconds !== null) {
    pushNeg(`不得超过 ${input.targetDurationSeconds} 秒。`);
  }
  for (const merged of shotNeg.merged) pushNeg(merged);

  const negativeConstraintsText = negativeConstraints.map((item) => `- ${item}`).join("\n");

  const card = buildCanvasExecutionCard(input.shot, input.index);
  const slotLines =
    card.uploadSlots.length > 0
      ? card.uploadSlots.map(
          (slot) =>
            `- 上传顺序 ${slot.index}（${slot.mixedPlaceholder}）：${slot.token}${slot.filePath ? `（${slot.filePath}）` : slot.pendingNote ? `（预留槽位：${slot.pendingNote}）` : ""}`,
        )
      : ["- 本镜无需上传额外参考图，可直接按文字提示词生视频。"];
  const canvasCardText = [
    `- 执行模型 / 规格：${input.modelDisplay} · ${input.aspectRatio}${input.targetDurationSeconds !== null ? ` · 目标 ${input.targetDurationSeconds} 秒` : ""}`,
    ...slotLines,
    `- 画布对话自生关键帧：${card.selfGenKeyframeNotes.length > 0 ? card.selfGenKeyframeNotes.join("；") : "无"}`,
    ...(card.negativeConstraints.length > 0 ? [`- 专属负面约束：${card.negativeConstraints.join("；")}`] : []),
  ].join("\n");

  return {
    canvasCardText,
    negativeConstraints,
    negativeConstraintsText,
    copyablePromptSection,
  };
}

async function scanStep5TransitionFrames(
  projectRoot: string,
  tree: ContentTree,
): Promise<Step5TransitionFrameView[]> {
  const dirAbs = path.join(projectRoot, ...TRANSITION_FRAMES_DIR.split("/"));
  const entries = await readdir(dirAbs, { withFileTypes: true }).catch(() => []);
  const imageFiles = entries
    .filter((entry) => entry.isFile() && /\.(?:png|jpe?g|webp|gif|bmp)$/iu.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, "zh-CN"));
  if (imageFiles.length === 0) return [];

  const shotTokensMap = new Map<string, Set<string>>();
  for (const shot of tree.shots) {
    const tokens = new Set<string>(shotReferenceAssets(shot).map((item) => item.token));
    for (const sb of shot.storyboards) {
      for (const token of extractBoundReferenceAssets(sb.document.bodySection, { step: 5, excludeSections: false })) {
        tokens.add(token.token);
      }
    }
    shotTokensMap.set(shot.shotId, tokens);
  }

  return imageFiles.map((fileName) => {
    const relPath = toPosix(path.posix.join(TRANSITION_FRAMES_DIR, fileName));
    const stem = path.posix.basename(fileName, path.posix.extname(fileName));
    const token = stem.endsWith("衔接帧") || stem.endsWith("参考图") ? `@${stem}` : `@${stem}衔接帧`;
    const matchedShotIds: string[] = [];
    const numKeys = new Set<string>();
    for (const numMatch of stem.matchAll(/(?:镜头|shot)[-_]?0*(\d+(?:[a-z](?![a-z0-9]))?)/giu)) {
      if (numMatch[1]) {
        numKeys.add(numMatch[1].toLowerCase());
      }
    }
    for (const shot of tree.shots) {
      const tokens = shotTokensMap.get(shot.shotId);
      const tokenMatch = tokens
        ? tokens.has(token) ||
          tokens.has(`@${stem}`) ||
          [...tokens].some((t) => {
            const bare = t.replace(/^@/u, "");
            if (!bare) return false;
            if (bare === stem) return true;
            if (t.includes(stem)) return true;
            const escapedBare = bare.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
            return new RegExp(`(?:^|[^a-zA-Z0-9])${escapedBare}(?![a-zA-Z0-9])`, "u").test(stem);
          })
        : false;
      const shotNumBare = shot.shotId.replace(/^shot-0*/iu, "").toLowerCase();
      const nameMatch = numKeys.has(shotNumBare);
      if (tokenMatch || nameMatch) {
        matchedShotIds.push(shot.shotId);
      }
    }
    return {
      fileName,
      relPath,
      token,
      matchedShotIds,
    };
  });
}

function resolveSyncedKeyframeList(
  shot: ContentTreeShot,
  shotOverride: ShotPromptOverrideEntry | undefined,
  keyframeMode: KeyframeMode = "all",
): Array<{
  id: string;
  no: string;
  segmentNumber: number;
  moment: string;
  storyboardRelPath: string;
  prompt: string;
  copyablePrompt: string;
  isCustomAdded: boolean;
}> {
  const fromTree: Array<{
    id: string;
    no: string;
    segmentNumber: number;
    moment: string;
    storyboardRelPath: string;
    prompt: string;
    copyablePrompt: string;
    isCustomAdded: boolean;
  }> = [];
  const deletedIds = new Set(shotOverride?.deletedKeyframeIds ?? []);
  const seen = new Set<string>();
  for (const sb of shot.storyboards) {
    for (const kf of sb.document.keyframes) {
      if (deletedIds.has(kf.id) || seen.has(kf.id)) continue;
      seen.add(kf.id);
      const no = kf.id.replace(/^keyframe-/u, "").padStart(2, "0");
      fromTree.push({
        id: kf.id,
        no,
        segmentNumber: kf.mappedSegment ?? sb.document.storyboardNumber,
        moment: kf.moment ?? "",
        storyboardRelPath: sb.relPath,
        prompt: kf.prompt ?? "",
        copyablePrompt: kf.copyablePrompt ?? kf.prompt ?? "",
        isCustomAdded: false,
      });
    }
  }
  for (const custom of shotOverride?.keyframes ?? []) {
    if (seen.has(custom.id)) continue;
    seen.add(custom.id);
    const fallbackSb =
      shot.storyboards.find((s) => s.document.storyboardNumber === custom.segmentNumber) ?? shot.storyboards[0];
    fromTree.push({
      id: custom.id,
      no: custom.no,
      segmentNumber: custom.segmentNumber,
      moment: custom.moment,
      storyboardRelPath: fallbackSb?.relPath ?? "",
      prompt: "",
      copyablePrompt: "",
      isCustomAdded: true,
    });
  }
  const explicitlyCleared =
    shotOverride?.skipKeyframes === true
    || (Array.isArray(shotOverride?.keyframes) && shotOverride.keyframes.length === 0);
  if (fromTree.length === 0 && keyframeMode === "all" && !explicitlyCleared) {
    const firstSb = shot.storyboards[0];
    fromTree.push({
      id: "keyframe-01",
      no: "01",
      segmentNumber: firstSb?.document.storyboardNumber ?? 1,
      moment: "",
      storyboardRelPath: firstSb?.relPath ?? "",
      prompt: "",
      copyablePrompt: "",
      isCustomAdded: true,
    });
  }
  fromTree.sort((a, b) => a.no.localeCompare(b.no));
  return fromTree.slice(0, MAX_KEYFRAMES);
}

function resolve3StateFromOverride(input: {
  override?: {
    syncMode?: PromptSyncMode;
    manualPrompt?: string;
    storedBaseSha256?: string;
    promptSha256?: string;
  };
  upstreamCanonical: string;
  upstreamCopyable: string;
  currentAssembledPrompt: string;
}): {
  syncState: PromptSyncState;
  autoUpdatedFromUpstream: boolean;
  fileSha256: string | null;
  storedBaseSha256: string | null;
  upstreamBaseSha256: string;
  upstreamText: string;
  manualText: string;
  effectiveCopyable: string;
} {
  const upstreamBaseSha256 = sha256(normalizePromptText(input.upstreamCanonical));
  const ov = input.override;
  const isManualLocked =
    ov !== undefined &&
    ov.syncMode !== "auto" &&
    (ov.syncMode === "manual-locked" || ov.manualPrompt !== undefined);
  if (!isManualLocked) {
    const storedBase = ov?.storedBaseSha256 ?? null;
    const effectiveCopyable = input.currentAssembledPrompt;
    return {
      syncState: "auto",
      autoUpdatedFromUpstream: storedBase !== null && storedBase !== upstreamBaseSha256,
      fileSha256: effectiveCopyable.length > 0 ? sha256(normalizePromptText(effectiveCopyable)) : null,
      storedBaseSha256: storedBase,
      upstreamBaseSha256,
      upstreamText: input.upstreamCopyable,
      manualText: effectiveCopyable,
      effectiveCopyable,
    };
  }
  const effectiveBase = ov.storedBaseSha256 ?? upstreamBaseSha256;
  const upstreamChanged = effectiveBase !== upstreamBaseSha256;
  const manualText = ov.manualPrompt ?? input.currentAssembledPrompt;
  return {
    syncState: upstreamChanged ? "manual-upstream-changed" : "manual-locked",
    autoUpdatedFromUpstream: false,
    fileSha256: ov.promptSha256 ?? sha256(normalizePromptText(manualText)),
    storedBaseSha256: effectiveBase,
    upstreamBaseSha256,
    upstreamText: input.upstreamCopyable,
    manualText,
    effectiveCopyable: manualText,
  };
}

function shallowParamsEqual(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keysA = Object.keys(a).filter((k) => a[k] !== undefined);
  const keysB = Object.keys(b).filter((k) => b[k] !== undefined);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (String(a[key]) !== String(b[key])) return false;
  }
  return true;
}

function cleanUserParams(raw: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!raw) return {};
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key.startsWith("__") || key === "constructor" || key === "prototype" || value === undefined) continue;
    cleaned[key] = value;
  }
  return cleaned;
}

function mergeNormalizedModelParams(
  model: CatalogModel | undefined,
  modeType: string,
  configDefaults: Record<string, unknown>,
  rawOverride: Record<string, unknown> | undefined,
  projDefaults: NormalizedProjectModelDefaults,
  aspectRatio: string,
): Record<string, unknown> {
  const cleanedOverride = cleanUserParams(rawOverride);
  if (!model) {
    const out: Record<string, unknown> = { ...configDefaults, ...cleanedOverride };
    if (out.ratio === undefined) out.ratio = aspectRatio;
    if (out.count === undefined) out.count = 1;
    return out;
  }
  const merged: Record<string, unknown> = { ...configDefaults, ...cleanedOverride };
  if (merged.ratio !== undefined) {
    if (model.properties?.ratio_t2v && merged.ratio_t2v === undefined) merged.ratio_t2v = merged.ratio;
    if (model.properties?.ratio_auto && merged.ratio_auto === undefined) merged.ratio_auto = merged.ratio;
  } else if (model.properties?.ratio_auto && merged.ratio_auto === undefined) {
    const autoEnum = model.properties.ratio_auto.enum;
    if (autoEnum?.some((o) => String(o.value) === aspectRatio)) merged.ratio_auto = aspectRatio;
  }
  if (merged.resolution !== undefined && model.properties?.resolution_txt && merged.resolution_txt === undefined) {
    merged.resolution_txt = merged.resolution;
  }
  if (merged.duration !== undefined && model.properties?.duration_10 && merged.duration_10 === undefined) {
    merged.duration_10 = merged.duration;
  }
  if (merged.duration !== undefined && model.properties?.duration_auto && merged.duration_auto === undefined) {
    merged.duration_auto = merged.duration;
  }
  const validCounts = Array.isArray(model.counts) && model.counts.length > 0 ? model.counts : [1];
  if (merged.count === undefined) {
    merged.count = validCounts[0] ?? 1;
  }
  const normalized = buildNormalizedParams(model, modeType, merged, projDefaults, { hasVideoRef: false });
  if (model.modality === "video") {
    const spec = getVideoDurationSpec(model, modeType, normalized, { hasVideoRef: false });
    const durKey = getPrimaryDurationPropKey(model, modeType);
    if (durKey && normalized[durKey] === undefined && spec.kind !== "none" && spec.kind !== "auto") {
      normalized[durKey] = spec.kind === "discrete" ? (spec.allowed[0] ?? spec.defaultVal ?? 5) : (spec.min ?? spec.defaultVal ?? 5);
    }
  }
  return normalized;
}

function readNumericDurationFromParams(
  model: VideoCatalogModel | undefined,
  modeType: string,
  params: Record<string, unknown>,
): number | null {
  const candidates = [params.duration, params.duration_10, params.duration_auto];
  for (const val of candidates) {
    if (typeof val === "number" && Number.isFinite(val) && val > 0) return Math.round(val);
    if (typeof val === "string" && /^\d+(?:\.\d+)?$/u.test(val.trim())) {
      const num = Number.parseFloat(val.trim());
      if (Number.isFinite(num) && num > 0) return Math.round(num);
    }
  }
  if (model) {
    const spec = getVideoDurationSpec(model, modeType, params, { hasVideoRef: false });
    if (spec.kind === "discrete") return spec.allowed[0] ?? (spec.defaultVal > 0 ? spec.defaultVal : null);
    if (spec.kind === "range") return spec.defaultVal > 0 ? spec.defaultVal : (spec.min ?? null);
  }
  return null;
}

function assertKnownModelIfSpecified(
  modelKey: string | undefined,
  expectedModality: "image" | "video",
  platform?: "gpt-image-2" | "midjourney",
): void {
  if (!modelKey) return;
  if (expectedModality === "image" && (platform === "midjourney" || isMidjourneyPlatformOrModel(platform, modelKey))) {
    return;
  }
  const resolvedKey = expectedModality === "video" ? resolveLegacyVideoModelKey(modelKey) : modelKey;
  const found = findModelByKey(resolvedKey);
  if (!found || found.modality !== expectedModality) {
    throw new PromptWorkspaceError(
      "invalid-model",
      `未收录的${expectedModality === "image" ? "生图" : "视频"}模型：${modelKey}（请从 65 模型目录中选择）。`,
      400,
    );
  }
}

async function loadWorkspaceContext(
  projectRoot: string,
  extraSlots: readonly PromptReferenceSlot[] = [],
  recheckScope: "step4" | "step5" | "all" = "all",
  strictOverrides = false,
): Promise<{
  tree: ContentTree;
  config: ProjectConfig | null;
  index: MaterialIndex;
  review: MediaReviewRead;
  overrides: ShotOverridesStore;
  libraryItems: ReferenceViewItem[];
  verifiedFileHashes: Map<string, string>;
  verifiedCandidates: VerifiedCandidateDiskMap;
  structurePending: StructurePendingMap;
  recheckByShot: Map<string, RecheckReason[]>;
}> {
  const [tree, cfgRes, index, review, overrides, libraryMod, filteredRecheck] = await Promise.all([
    buildContentTree(projectRoot),
    readProjectConfig(projectRoot),
    loadMaterialIndex(projectRoot),
    readMediaReviewStore(projectRoot),
    strictOverrides ? readShotOverridesStrict(projectRoot) : readShotOverrides(projectRoot),
    listReferences(projectRoot),
    buildFilteredRecheckMap(projectRoot, { scope: recheckScope }),
  ]);
  const structurePending = await pendingStructureRechecks(projectRoot, index).catch((): StructurePendingMap => new Map());

  const candidatePaths = new Set<string>();
  for (const item of libraryMod.items) {
    if (!item.missingOnDisk) candidatePaths.add(item.relativePath);
  }
  for (const entry of Object.values(overrides.shots)) {
    for (const kf of entry.keyframes ?? []) {
      for (const slot of kf.referenceOrder ?? []) candidatePaths.add(slot.path);
    }
    for (const slot of entry.video?.referenceOrder ?? []) candidatePaths.add(slot.path);
  }
  for (const slot of extraSlots) candidatePaths.add(slot.path);

  const verifiedFileHashes = new Map<string, string>();
  const verifiedCandidates: VerifiedCandidateDiskMap = new WeakMap();
  const realRoot = await realpath(projectRoot).catch(() => path.resolve(projectRoot));

  const shotDirs = new Map<string, ShotDirLookupEntry>();
  for (const shot of tree.shots) {
    shotDirs.set(canonicalMediaObjectId(shot.shotId), {
      sceneDirectory: shot.sceneDirectoryName ?? sceneDirectoryName(shot.sceneId),
      groupDirectory: shot.groupDirectoryName ?? shotGroupDirectoryName(shot.groupId),
      shotDirectory: shot.directoryName ?? shotDirectoryName(shot.shotId),
    });
  }

  const mediaVerifyTasks: Array<Promise<void>> = [];
  const seenRecords = new Set<MediaRecord>([...index.canonicalRecords.values(), ...index.records.values()]);
  for (const record of seenRecords) {
    for (const candidate of record.candidates) {
      mediaVerifyTasks.push(
        resolveVerifiedCandidateDiskState(projectRoot, realRoot, record, candidate, shotDirs).then((state) => {
          verifiedCandidates.set(candidate, state);
        }),
      );
    }
  }

  await Promise.all([
    ...Array.from(candidatePaths).map(async (relPath) => {
      const check = await isSafeProjectFilePresent(projectRoot, relPath);
      if (!check.present || check.absolutePath === undefined) return;
      try {
        const bytes = await readFile(check.absolutePath);
        if (bytes.length === 0) return;
        verifiedFileHashes.set(relPath, createHash("sha256").update(bytes).digest("hex"));
      } catch {
        // 不可读真文件一律忽略，绝不合成无文件替身
      }
    }),
    ...mediaVerifyTasks,
  ]);

  const recheckByShot = new Map<string, RecheckReason[]>();
  for (const [shotId, entry] of filteredRecheck) {
    recheckByShot.set(shotId, entry.reasons);
  }

  return {
    tree,
    config: cfgRes.config,
    index,
    review,
    overrides,
    libraryItems: libraryMod.items,
    verifiedFileHashes,
    verifiedCandidates,
    structurePending,
    recheckByShot,
  };
}

async function readTreeHierarchyNames(
  projectRoot: string,
  tree: ContentTree,
): Promise<{ sceneNames: Map<string, string>; groupNames: Map<string, string> }> {
  const sceneNames = new Map<string, string>();
  const groupNames = new Map<string, string>();
  const parseHeading = (raw: string | null): string | undefined => {
    if (!raw) return undefined;
    const h = raw.match(/^#\s+(.+?)\s*$/mu)?.[1];
    if (!h) return undefined;
    const colon = h.search(/[：:]/u);
    const tail = colon >= 0 ? h.slice(colon + 1).trim() : h.trim();
    if (!tail || /^(?:场|镜头组)[-\s]*\d*(?:\s*(?:场|镜头组)?总览)?$/u.test(tail) || /总览$/u.test(tail)) {
      return undefined;
    }
    return tail;
  };
  await Promise.all(
    tree.scenes.map(async (scene) => {
      const sName = parseHeading(await readTextIfPresent(path.join(projectRoot, scene.overviewRelPath)));
      if (sName) sceneNames.set(scene.sceneId, sName);
      await Promise.all(
        scene.groups.map(async (group) => {
          const gName = parseHeading(await readTextIfPresent(path.join(projectRoot, group.overviewRelPath)));
          if (gName) groupNames.set(group.groupId, gName);
        }),
      );
    }),
  );
  return { sceneNames, groupNames };
}

function buildStep4KeyframeViewSync(input: {
  projectRoot: string;
  shot: ContentTreeShot;
  kfSeed: ReturnType<typeof resolveSyncedKeyframeList>[number];
  kfOverride: Step4KeyframeOverride | undefined;
  sheetExists: boolean;
  config: ProjectConfig | null;
  index: MaterialIndex;
  review: MediaReviewRead;
  libraryItems: readonly ReferenceViewItem[];
  verifiedFileHashes: ReadonlyMap<string, string>;
  verifiedCandidates?: VerifiedCandidateDiskMap;
  structurePending?: StructurePendingMap;
  recheckReasons?: RecheckReason[];
  overrideDraft?: z.infer<typeof step4PreviewInputSchema>;
}): Step4KeyframeView {
  const cfg = readExtendedConfigDefaults(input.config);
  const aspectRatio = cfg.aspectRatio;
  const projectDefaultAvoid = cfg.avoidTerms;
  const defaultModelKey = cfg.defaultImageModelKey;
  const defaultPlatform: "gpt-image-2" | "midjourney" =
    input.config?.platforms?.image?.default === "midjourney" ? "midjourney" : "gpt-image-2";

  if (input.overrideDraft?.modelKey) {
    assertKnownModelIfSpecified(input.overrideDraft.modelKey, "image", input.overrideDraft.platform);
  }

  const modelKey = input.overrideDraft?.modelKey ?? input.kfOverride?.model ?? defaultModelKey;
  const catalogModel = findModelByKey(modelKey);
  const imageModel = catalogModel?.modality === "image" ? catalogModel : undefined;
  const platform: "gpt-image-2" | "midjourney" =
    input.overrideDraft?.platform ??
    input.kfOverride?.platform ??
    (isMidjourneyPlatformOrModel(defaultPlatform, modelKey) ? "midjourney" : "gpt-image-2");

  const seeded = collectSeedReferencesAndUnlinked(input.shot, input.libraryItems, input.verifiedFileHashes, cfg.styleMode);
  const draftSlots = filterVerifiedSlotsSync(input.overrideDraft?.referenceOrder, input.verifiedFileHashes);
  const overrideSlots = filterVerifiedSlotsSync(input.kfOverride?.referenceOrder, input.verifiedFileHashes);
  const refs = draftSlots ?? overrideSlots ?? seeded.slots;

  const modeType = getImageModeType(imageModel, refs.length);
  const params = mergeNormalizedModelParams(
    imageModel,
    modeType,
    cfg.imageSettings,
    input.overrideDraft?.params ?? input.kfOverride?.params,
    cfg.projDefaults,
    aspectRatio,
  );
  const defaultCatalogModel = findModelByKey(defaultModelKey);
  const defaultImageModel = defaultCatalogModel?.modality === "image" ? defaultCatalogModel : undefined;
  const defaultParams = mergeNormalizedModelParams(
    defaultImageModel,
    getImageModeType(defaultImageModel, refs.length),
    cfg.imageSettings,
    undefined,
    cfg.projDefaults,
    aspectRatio,
  );

  const avoidMode: PromptOverrideMode = input.overrideDraft?.avoidMode ?? input.kfOverride?.avoidMode ?? "inherit";
  const avoidTerms =
    avoidMode === "override"
      ? (input.overrideDraft?.avoidTerms ?? input.kfOverride?.avoidTerms ?? projectDefaultAvoid)
      : projectDefaultAvoid;
  const defaultEn = sanitizeEnglishTerms(projectDefaultAvoid).clean;
  const avoidTermsEn = input.overrideDraft?.avoidTermsEn ?? input.kfOverride?.avoidTermsEn ?? (defaultEn.length > 0 ? defaultEn : ["watermark", "text", "blurry"]);

  const ruleEval = imageModel
    ? evaluateSettingsRules(imageModel, modeType, params, { hasVideoRef: false })
    : { disabledValues: {}, overrides: {}, notices: [] };
  const modelValidation: ModelValidationSummary = imageModel
    ? validateModelSettings(imageModel.key, modeType, params, { imageCount: refs.length, videoCount: 0, audioCount: 0 })
    : { valid: true };
  const validCounts = imageModel?.counts?.length ? [...imageModel.counts] : [1, 2, 4];

  const defaultPlatForShot: "gpt-image-2" | "midjourney" = isMidjourneyPlatformOrModel(defaultPlatform, defaultModelKey)
    ? "midjourney"
    : "gpt-image-2";
  const isOverridden =
    modelKey !== defaultModelKey
    || platform !== defaultPlatForShot
    || avoidMode === "override"
    || !shallowParamsEqual(params, defaultParams);

  // 纯上游自动拼装版本（不受人工 override 草稿污染，用于精确比对上游变更）
  const upstreamAssembled = assembleStep4PromptParts({
    platform: defaultPlatform,
    slots: seeded.slots,
    visualBody: input.kfSeed.copyablePrompt || input.kfSeed.prompt,
    avoidTerms: projectDefaultAvoid,
    avoidTermsEn: defaultEn.length > 0 ? defaultEn : ["watermark", "text", "blurry"],
    aspectRatio,
    stylize: 200,
  });

  // 当前预览拼装版本（响应 UI 参数、参考顺序、规避词等实时编辑）
  const stylizeNum = typeof params.stylize === "number" ? params.stylize : 200;
  const ratioStr =
    typeof params.ratio === "string" && params.ratio !== "auto"
      ? params.ratio
      : typeof params.ratio_auto === "string" && params.ratio_auto !== "auto"
        ? params.ratio_auto
        : aspectRatio;
  const effectiveLeadText = input.overrideDraft?.leadText ?? input.kfOverride?.leadText;
  const effectiveVisualBody =
    input.overrideDraft?.visualBody ?? input.kfOverride?.visualBody ?? (input.kfSeed.copyablePrompt || input.kfSeed.prompt);
  const currentAssembled = assembleStep4PromptParts({
    platform,
    slots: refs,
    ...(effectiveLeadText !== undefined ? { leadText: effectiveLeadText } : {}),
    visualBody: effectiveVisualBody,
    avoidTerms,
    avoidTermsEn,
    aspectRatio: ratioStr,
    stylize: stylizeNum,
  });

  const upstreamCanonical = JSON.stringify({
    kind: "step4",
    segmentNumber: input.kfSeed.segmentNumber,
    moment: normalizePromptText(input.kfSeed.moment),
    prompt: normalizePromptText(upstreamAssembled.assembledPrompt),
  });
  const state = resolve3StateFromOverride({
    override: input.kfOverride,
    upstreamCanonical,
    upstreamCopyable: upstreamAssembled.assembledPrompt,
    currentAssembledPrompt: currentAssembled.assembledPrompt,
  });

  // 若显式 manualEdit=true 或处于手工锁定/冲突态且无结构性文案草稿改动，绝不悄然用自动重拼覆写手工正文
  const hasStep4StructureDraft =
    input.overrideDraft !== undefined &&
    (input.overrideDraft.leadText !== undefined ||
      input.overrideDraft.visualBody !== undefined ||
      input.overrideDraft.avoidMode !== undefined ||
      input.overrideDraft.avoidTerms !== undefined ||
      input.overrideDraft.avoidTermsEn !== undefined ||
      input.overrideDraft.referenceOrder !== undefined ||
      input.overrideDraft.platform !== undefined);
  const effectiveText =
    input.overrideDraft?.assembledPrompt !== undefined
      ? input.overrideDraft.assembledPrompt
      : input.overrideDraft?.manualEdit === true
        ? state.manualText
        : hasStep4StructureDraft
          ? currentAssembled.assembledPrompt
          : state.syncState !== "auto"
            ? state.manualText
            : currentAssembled.assembledPrompt;

  const warnings = [...currentAssembled.warnings];
  for (const notice of ruleEval.notices) {
    if (!warnings.includes(notice)) warnings.push(notice);
  }
  if (!modelValidation.valid && modelValidation.reason && !warnings.includes(modelValidation.reason)) {
    warnings.push(modelValidation.reason);
  }
  const recordKey = mediaIdentityCanonicalKey({ category: "keyframe", objectId: input.shot.shotId, purpose: input.kfSeed.id });
  const candidates = collectCandidateViews(
    input.projectRoot,
    input.index,
    input.review,
    input.index.canonicalRecords.get(recordKey),
    input.verifiedCandidates,
    input.structurePending,
  );
  const segDoc = input.shot.storyboards.find((s) => s.document.storyboardNumber === input.kfSeed.segmentNumber)?.document
    ?? input.shot.storyboards[0]?.document;
  const shotSize = segDoc?.segmentFields.shotSize?.trim() || undefined;
  const camera = segDoc?.segmentFields.camera?.trim() || undefined;

  const cardAndNeg = buildStep4CardAndNegatives({
    shot: input.shot,
    index: input.index,
    platform,
    modelKey,
    ratioStr,
    refs,
    avoidTerms,
    avoidTail: currentAssembled.avoidTail,
    effectiveText,
  });

  return {
    id: input.kfSeed.id,
    no: input.kfSeed.no,
    segmentNumber: input.kfSeed.segmentNumber,
    moment: input.kfSeed.moment,
    relPath: STEP4_PROMPT_SHEET_REL_PATH,
    mediaDirRelPath: shotMediaDirRelPath(input.shot, "keyframe"),
    fileExists: input.sheetExists,
    isCustomAdded: input.kfSeed.isCustomAdded,
    syncState: state.syncState,
    autoUpdatedFromUpstream: state.autoUpdatedFromUpstream,
    fileSha256: state.fileSha256,
    storedBaseSha256: state.storedBaseSha256,
    upstreamBaseSha256: state.upstreamBaseSha256,
    modelKey,
    modeType,
    platform,
    params,
    validCounts,
    ruleNotices: ruleEval.notices,
    modelValidation,
    isOverridden,
    recheckReasons: input.recheckReasons ?? [],
    avoidMode,
    avoidTerms,
    avoidTermsEn,
    projectDefaultAvoidTerms: projectDefaultAvoid,
    turnaroundKeepWhiteBg: cfg.turnaroundKeepWhiteBg,
    referenceOrder: refs,
    unlinkedRefs: seeded.unlinkedRefs,
    leadText: currentAssembled.leadText,
    visualBody: currentAssembled.visualBody,
    avoidTail: currentAssembled.avoidTail,
    assembledPrompt: effectiveText,
    upstreamText: upstreamAssembled.assembledPrompt,
    manualText: state.manualText,
    wordCount: effectiveText.length,
    warnings,
    ...(shotSize ? { shotSize } : {}),
    ...(camera ? { camera } : {}),
    canvasCardText: cardAndNeg.canvasCardText,
    negativeConstraints: cardAndNeg.negativeConstraints,
    negativeConstraintsText: cardAndNeg.negativeConstraintsText,
    copyablePromptSection: cardAndNeg.copyablePromptSection,
    candidates,
  };
}

export async function readStep4Workspace(projectRoot: string): Promise<Step4WorkspaceView> {
  const { tree, config, index, review, overrides, libraryItems, verifiedFileHashes, verifiedCandidates, structurePending, recheckByShot } = await loadWorkspaceContext(
    projectRoot,
    [],
    "step4",
  );
  const { sceneNames, groupNames } = await readTreeHierarchyNames(projectRoot, tree);
  const cfg = readExtendedConfigDefaults(config);
  const workflowProfile = effectiveWorkflowProfile(config);
  const keyframeMode = effectiveKeyframeMode(config);
  const maxShotSeconds = resolveModelMaxShotSeconds(config);
  const defaultImagePlatform: "gpt-image-2" | "midjourney" =
    config?.platforms?.image?.default === "midjourney" ? "midjourney" : "gpt-image-2";

  const sheetExists = await checkPromptSheetExists(projectRoot, STEP4_PROMPT_SHEET_REL_PATH);
  const shots: Step4ShotWorkspaceView[] = [];
  const sortedShots = [...tree.shots].sort((a, b) => shotSortKey(a.shotId) - shotSortKey(b.shotId));
  for (const shot of sortedShots) {
    const shotOverride = overrides.shots[shot.shotId];
    const seeds = resolveSyncedKeyframeList(shot, shotOverride, keyframeMode);
    const shotRechecks = recheckByShot.get(shot.shotId) ?? [];
    const keyframes: Step4KeyframeView[] = [];
    for (const seed of seeds) {
      const kfOverride = shotOverride?.keyframes?.find((k) => k.id === seed.id);
      keyframes.push(
        buildStep4KeyframeViewSync({
          projectRoot,
          shot,
          kfSeed: seed,
          kfOverride,
          sheetExists,
          config,
          index,
          review,
          libraryItems,
          verifiedFileHashes,
          verifiedCandidates,
          structurePending,
          recheckReasons: shotRechecks,
        }),
      );
    }
    const activeKeyframeId =
      shotOverride?.activeKeyframeId && keyframes.some((k) => k.id === shotOverride.activeKeyframeId)
        ? shotOverride.activeKeyframeId
        : (keyframes[0]?.id ?? "keyframe-01");
    const sceneName = sceneNames.get(shot.sceneId);
    const groupName = groupNames.get(shot.groupId);
    shots.push({
      shotId: shot.shotId,
      shotNumberLabel: formatShotNumberLabel(shot.shotId),
      sceneId: shot.sceneId,
      groupId: shot.groupId,
      ...(sceneName ? { sceneName } : {}),
      ...(groupName ? { groupName } : {}),
      displayName: shot.document.displayName?.trim() || shot.shotId,
      activeKeyframeId,
      keyframeSkipped: keyframes.length === 0,
      isOverridden: keyframes.some((k) => k.isOverridden),
      recheckReasons: shotRechecks,
      keyframes,
    });
  }

  return {
    projectRoot,
    projectName: path.basename(projectRoot),
    aspectRatio: cfg.aspectRatio,
    styleMode: cfg.styleMode,
    styleModeNotice: cfg.styleModeNotice,
    turnaroundKeepWhiteBg: cfg.turnaroundKeepWhiteBg,
    projectDefaultAvoidTerms: cfg.avoidTerms,
    defaultImageModelKey: cfg.defaultImageModelKey,
    defaultImagePlatform,
    defaultImageSettings: cfg.imageSettings,
    pricingUpdatedAt: MODEL_PRICING_UPDATED_AT,
    workflowProfile,
    keyframeMode,
    maxShotSeconds,
    libraryItems,
    shots,
  };
}

export async function previewStep4Prompt(
  projectRoot: string,
  input: z.infer<typeof step4PreviewInputSchema>,
): Promise<Step4KeyframeView> {
  const { tree, config, index, review, overrides, libraryItems, verifiedFileHashes, verifiedCandidates, structurePending, recheckByShot } = await loadWorkspaceContext(
    projectRoot,
    input.referenceOrder,
    "step4",
  );
  const shot = tree.shots.find((s) => s.shotId === input.shotId);
  if (!shot) {
    throw new PromptWorkspaceError("shot-not-found", `找不到镜头 ${input.shotId}`);
  }
  const keyframeMode = effectiveKeyframeMode(config);
  const shotOverride = overrides.shots[shot.shotId];
  const seeds = resolveSyncedKeyframeList(shot, shotOverride, keyframeMode);
  const seed = seeds.find((k) => k.id === input.keyframeId);
  if (!seed) {
    throw new PromptWorkspaceError("keyframe-not-found", `镜头 ${input.shotId} 不存在关键帧 ${input.keyframeId}`);
  }
  const sheetExists = await checkPromptSheetExists(projectRoot, STEP4_PROMPT_SHEET_REL_PATH);
  const kfOverride = shotOverride?.keyframes?.find((k) => k.id === seed.id);
  return buildStep4KeyframeViewSync({
    projectRoot,
    shot,
    kfSeed: seed,
    kfOverride,
    sheetExists,
    config,
    index,
    review,
    libraryItems,
    verifiedFileHashes,
    verifiedCandidates,
    structurePending,
    recheckReasons: recheckByShot.get(shot.shotId) ?? [],
    overrideDraft: input,
  });
}

export async function saveStep4Prompt(
  projectRoot: string,
  input: z.infer<typeof step4SaveInputSchema>,
): Promise<{ keyframe: Step4KeyframeView; snapshotRelPath: string; summaryWarnings?: string[] }> {
  return withProjectWriteLock(projectRoot, async () => {
    const { tree, config, index, review, overrides, libraryItems, verifiedFileHashes, verifiedCandidates, structurePending, recheckByShot } = await loadWorkspaceContext(
      projectRoot,
      input.referenceOrder,
      "step4",
      true,
    );
    const shot = tree.shots.find((s) => s.shotId === input.shotId);
    if (!shot) {
      throw new PromptWorkspaceError("shot-not-found", `找不到镜头 ${input.shotId}`);
    }
    const keyframeMode = effectiveKeyframeMode(config);
    const shotOverride = overrides.shots[shot.shotId] ?? {};
    const seeds = resolveSyncedKeyframeList(shot, shotOverride, keyframeMode);
    const seed = seeds.find((k) => k.id === input.keyframeId);
    if (!seed) {
      throw new PromptWorkspaceError("keyframe-not-found", `镜头 ${input.shotId} 不存在关键帧 ${input.keyframeId}`);
    }

    const sheetExistsBefore = await checkPromptSheetExists(projectRoot, STEP4_PROMPT_SHEET_REL_PATH);
    const kfOverride = shotOverride.keyframes?.find((k) => k.id === seed.id);

    const previewed = buildStep4KeyframeViewSync({
      projectRoot,
      shot,
      kfSeed: seed,
      kfOverride,
      sheetExists: sheetExistsBefore,
      config,
      index,
      review,
      libraryItems,
      verifiedFileHashes,
      verifiedCandidates,
      structurePending,
      recheckReasons: recheckByShot.get(shot.shotId) ?? [],
      overrideDraft: input,
    });

    const step4Cfg = readExtendedConfigDefaults(config);
    const step4RatioStr =
      typeof previewed.params.ratio === "string" && previewed.params.ratio !== "auto"
        ? previewed.params.ratio
        : typeof previewed.params.ratio_auto === "string" && previewed.params.ratio_auto !== "auto"
          ? previewed.params.ratio_auto
          : step4Cfg.aspectRatio;
    const step4StylizeNum = typeof previewed.params.stylize === "number" ? previewed.params.stylize : 200;
    const structuredAutoStep4 = assembleStep4PromptParts({
      platform: previewed.platform,
      slots: previewed.referenceOrder,
      visualBody: seed.copyablePrompt || seed.prompt,
      avoidTerms: previewed.avoidTerms,
      avoidTermsEn: previewed.avoidTermsEn,
      aspectRatio: step4RatioStr,
      stylize: step4StylizeNum,
    }).assembledPrompt;

    const finalCopyable = (input.assembledPrompt ?? previewed.assembledPrompt).trim();
    const isManual =
      input.manualEdit === true ||
      previewed.syncState === "manual-locked" ||
      previewed.syncState === "manual-upstream-changed" ||
      normalizePromptText(finalCopyable) !== normalizePromptText(structuredAutoStep4);

    // 处于冲突态或既定锁定态的普通保存绝不悄悄刷新 storedBaseSha256；auto 态基于最新上游首次手改时记录最新 upstreamBaseSha256
    const alreadyManual =
      previewed.syncState === "manual-locked" || previewed.syncState === "manual-upstream-changed";
    const preservedBaseSha =
      isManual && alreadyManual && previewed.storedBaseSha256 !== null
        ? previewed.storedBaseSha256
        : previewed.upstreamBaseSha256;

    const entryBefore = overrides.shots[shot.shotId] ? structuredClone(overrides.shots[shot.shotId]!) : null;
    const snapshotRelPath = await savePromptSnapshotUnlocked({
      projectRoot,
      step: "step4",
      shotId: shot.shotId,
      keyframeId: seed.id,
      entryBefore,
    });

    // 保存覆盖项与三态指纹到 .cranefilm/shot-overrides.json，绝不写回独立单帧 .md 或 Step 3 源文件；
    // 持久化手工修改过的 leadText / visualBody / manualPrompt，彻底杜绝保存后刷新表单回弹旧值（D1-01）。
    const defaultLeadText = buildStep4Lead(previewed.referenceOrder, previewed.platform).trim();
    const defaultVisualBody = stripCopyableAvoidTail(stripEntityRefSyntax(seed.copyablePrompt || seed.prompt));
    const candidateLeadText = input.leadText !== undefined ? previewed.leadText : kfOverride?.leadText;
    const candidateVisualBody = input.visualBody !== undefined ? previewed.visualBody : kfOverride?.visualBody;
    const persistedLeadText =
      isManual && candidateLeadText !== undefined && candidateLeadText !== defaultLeadText
        ? candidateLeadText
        : undefined;
    const persistedVisualBody =
      isManual && candidateVisualBody !== undefined && candidateVisualBody !== defaultVisualBody
        ? candidateVisualBody
        : undefined;
    const seededStep4 = collectSeedReferencesAndUnlinked(shot, libraryItems, verifiedFileHashes, step4Cfg.styleMode);
    const persistedStep4RefOrder =
      input.referenceOrder !== undefined
        ? (sameReferenceOrder(previewed.referenceOrder, seededStep4.slots) ? undefined : previewed.referenceOrder)
        : kfOverride?.referenceOrder;
    const nowIso = new Date().toISOString();
    const existingList = (shotOverride.keyframes ?? []).filter((item) => item.id !== seed.id);
    const nextKfOverride: Step4KeyframeOverride = {
      id: seed.id,
      no: seed.no,
      segmentNumber: seed.segmentNumber,
      moment: seed.moment,
      ...(previewed.isOverridden
        ? {
            model: previewed.modelKey,
            platform: previewed.platform,
            params: previewed.params,
            avoidMode: previewed.avoidMode,
            ...(previewed.avoidMode === "override"
              ? { avoidTerms: previewed.avoidTerms, avoidTermsEn: previewed.avoidTermsEn }
              : {}),
          }
        : {}),
      ...(persistedLeadText !== undefined ? { leadText: persistedLeadText } : {}),
      ...(persistedVisualBody !== undefined ? { visualBody: persistedVisualBody } : {}),
      ...(persistedStep4RefOrder !== undefined ? { referenceOrder: persistedStep4RefOrder } : {}),
      syncMode: isManual ? "manual-locked" : "auto",
      storedBaseSha256: preservedBaseSha,
      ...(isManual
        ? {
            manualPrompt: finalCopyable,
            promptSha256: sha256(normalizePromptText(finalCopyable)),
            manualUpdatedAt: nowIso,
          }
        : {}),
    };
    const nextStore: ShotOverridesStore = {
      version: 1,
      updatedAt: nowIso,
      shots: {
        ...overrides.shots,
        [shot.shotId]: {
          ...shotOverride,
          activeKeyframeId: seed.id,
          keyframes: [...existingList, nextKfOverride].sort((a, b) => a.no.localeCompare(b.no)),
        },
      },
    };
    await writeShotOverridesUnlocked(projectRoot, nextStore);
    const { summaryWarnings } = await refreshSummarySheetsAndBaselineUnlocked(projectRoot);
    const sheetExistsAfter = await checkPromptSheetExists(projectRoot, STEP4_PROMPT_SHEET_REL_PATH);

    const updatedView = buildStep4KeyframeViewSync({
      projectRoot,
      shot,
      kfSeed: seed,
      kfOverride: nextKfOverride,
      sheetExists: sheetExistsAfter,
      config,
      index,
      review,
      libraryItems,
      verifiedFileHashes,
      verifiedCandidates,
      structurePending,
      recheckReasons: recheckByShot.get(shot.shotId) ?? [],
    });
    return {
      keyframe: updatedView,
      snapshotRelPath,
      ...(summaryWarnings.length > 0 ? { summaryWarnings } : {}),
    };
  });
}

async function addStep4KeyframeUnlocked(
  projectRoot: string,
  input: z.infer<typeof step4KeyframeAddInputSchema>,
): Promise<Step4ShotWorkspaceView> {
  const { tree, config, overrides } = await loadWorkspaceContext(projectRoot, [], "step4", true);
  const shot = tree.shots.find((s) => s.shotId === input.shotId);
  if (!shot) {
    throw new PromptWorkspaceError("shot-not-found", `找不到镜头 ${input.shotId}`);
  }
  const targetSb =
    shot.storyboards.find((sb) => sb.document.storyboardNumber === input.segmentNumber) ?? shot.storyboards[0];
  if (!targetSb) {
    throw new PromptWorkspaceError("storyboard-not-found", `镜头 ${input.shotId} 还没有分镜，无法补写关键帧。`);
  }
  const keyframeMode = effectiveKeyframeMode(config);
  const shotOverride = overrides.shots[shot.shotId] ?? {};
  const existingSeeds = resolveSyncedKeyframeList(shot, shotOverride, keyframeMode);
  if (existingSeeds.length >= MAX_KEYFRAMES) {
    throw new PromptWorkspaceError("keyframe-limit-reached", `单镜最多支持 ${MAX_KEYFRAMES} 张关键帧。`);
  }
  const usedIds = new Set(existingSeeds.map((item) => item.id));
  let nextNum = 1;
  while (nextNum <= MAX_KEYFRAMES && usedIds.has(`keyframe-0${nextNum}`)) nextNum += 1;
  const no = `0${nextNum}`;
  const id = `keyframe-${no}`;
  const moment = input.moment.trim() || `新增关键帧 ${no}`;

  const rollbackSnapshot = await captureSourceMutationRollbackSnapshot(projectRoot, shot);
  await savePromptSnapshotUnlocked({
    projectRoot,
    step: "step4",
    shotId: shot.shotId,
    keyframeId: id,
    entryBefore: overrides.shots[shot.shotId] ? structuredClone(overrides.shots[shot.shotId]!) : null,
  });

  const nextEntry: ShotPromptOverrideEntry = {
    ...shotOverride,
    activeKeyframeId: id,
  };
  delete nextEntry.skipKeyframes;
  const nextDeleted = (shotOverride.deletedKeyframeIds ?? []).filter((d) => d !== id);
  if (nextDeleted.length > 0) {
    nextEntry.deletedKeyframeIds = nextDeleted;
  } else {
    delete nextEntry.deletedKeyframeIds;
  }
  if (Array.isArray(nextEntry.keyframes) && nextEntry.keyframes.length === 0) {
    delete nextEntry.keyframes;
  }
  const summaryWarnings: string[] = [];
  // 先落盘 shot-overrides.json，再调用源分镜写回与 assembleContentTree，确保总单读取最新状态
  await writeShotOverridesUnlocked(projectRoot, {
    version: 1,
    updatedAt: new Date().toISOString(),
    shots: {
      ...overrides.shots,
      [shot.shotId]: nextEntry,
    },
  });
  try {
    const syncRes = await addKeyframeToSourceUnlocked({
      projectRoot,
      shot,
      storyboard: targetSb,
      keyframeNo: no,
      segmentNumber: targetSb.document.storyboardNumber,
      moment,
    });
    for (const failure of syncRes.writeFailures ?? []) {
      summaryWarnings.push(`汇总单写入失败（${failure.relPath}）：${failure.message}`);
    }
  } catch (error) {
    await restoreSourceMutationRollbackSnapshot(projectRoot, rollbackSnapshot);
    throw error;
  }
  const ws = await readStep4Workspace(projectRoot);
  const updatedShot = ws.shots.find((s) => s.shotId === input.shotId);
  if (!updatedShot) throw new PromptWorkspaceError("shot-not-found", `找不到镜头 ${input.shotId}`);
  return summaryWarnings.length > 0 ? { ...updatedShot, summaryWarnings } : updatedShot;
}

export async function addStep4Keyframe(
  projectRoot: string,
  input: z.infer<typeof step4KeyframeAddInputSchema>,
): Promise<Step4ShotWorkspaceView> {
  return withProjectWriteLock(projectRoot, () => addStep4KeyframeUnlocked(projectRoot, input));
}

export async function deleteStep4Keyframe(
  projectRoot: string,
  input: z.infer<typeof step4KeyframeDeleteInputSchema>,
): Promise<Step4ShotWorkspaceView> {
  return withProjectWriteLock(projectRoot, async () => {
    const { tree, config, overrides } = await loadWorkspaceContext(projectRoot, [], "step4", true);
    const shot = tree.shots.find((s) => s.shotId === input.shotId);
    if (!shot) {
      throw new PromptWorkspaceError("shot-not-found", `找不到镜头 ${input.shotId}`);
    }
    const keyframeMode = effectiveKeyframeMode(config);
    const shotOverride = overrides.shots[shot.shotId] ?? {};
    const existingSeeds = resolveSyncedKeyframeList(shot, shotOverride, keyframeMode);
    const target = existingSeeds.find((item) => item.id === input.keyframeId);
    if (!target) {
      throw new PromptWorkspaceError("keyframe-not-found", `镜头 ${input.shotId} 不存在关键帧 ${input.keyframeId}`);
    }

    const rollbackSnapshot = await captureSourceMutationRollbackSnapshot(projectRoot, shot);
    await savePromptSnapshotUnlocked({
      projectRoot,
      step: "step4",
      shotId: shot.shotId,
      keyframeId: input.keyframeId,
      entryBefore: overrides.shots[shot.shotId] ? structuredClone(overrides.shots[shot.shotId]!) : null,
    });

    const nextList = (shotOverride.keyframes ?? []).filter((k) => k.id !== input.keyframeId);
    const nextDeleted = (shotOverride.deletedKeyframeIds ?? []).filter((d) => d !== input.keyframeId);
    const remaining = existingSeeds.filter((k) => k.id !== input.keyframeId);
    const nextEntry: ShotPromptOverrideEntry = {
      ...shotOverride,
      activeKeyframeId: remaining[0]?.id ?? "keyframe-01",
      keyframes: remaining.length === 0 ? [] : nextList,
    };
    if (remaining.length === 0) {
      nextEntry.skipKeyframes = true;
    } else {
      delete nextEntry.skipKeyframes;
    }
    if (nextDeleted.length > 0) {
      nextEntry.deletedKeyframeIds = nextDeleted;
    } else {
      delete nextEntry.deletedKeyframeIds;
    }

    const summaryWarnings: string[] = [];
    // 先落盘 shot-overrides.json，再执行源分镜删帧与 assembleContentTree，确保总单读取最新状态
    await writeShotOverridesUnlocked(projectRoot, {
      version: 1,
      updatedAt: new Date().toISOString(),
      shots: {
        ...overrides.shots,
        [shot.shotId]: nextEntry,
      },
    });
    try {
      const syncRes = await removeKeyframesFromSourceUnlocked({
        projectRoot,
        shot,
        keyframeIds: [input.keyframeId],
      });
      for (const failure of syncRes.writeFailures ?? []) {
        summaryWarnings.push(`汇总单写入失败（${failure.relPath}）：${failure.message}`);
      }
    } catch (error) {
      await restoreSourceMutationRollbackSnapshot(projectRoot, rollbackSnapshot);
      throw error;
    }
    const ws = await readStep4Workspace(projectRoot);
    const updatedShot = ws.shots.find((s) => s.shotId === input.shotId);
    if (!updatedShot) throw new PromptWorkspaceError("shot-not-found", `找不到镜头 ${input.shotId}`);
    return summaryWarnings.length > 0 ? { ...updatedShot, summaryWarnings } : updatedShot;
  });
}

export async function toggleShotKeyframes(
  projectRoot: string,
  input: z.infer<typeof step4ToggleShotKeyframesInputSchema>,
): Promise<Step4ShotWorkspaceView> {
  return withProjectWriteLock(projectRoot, async () => {
    const { tree, config, overrides } = await loadWorkspaceContext(projectRoot, [], "step4", true);
    const shot = tree.shots.find((s) => s.shotId === input.shotId);
    if (!shot) {
      throw new PromptWorkspaceError("shot-not-found", `找不到镜头 ${input.shotId}`);
    }
    const keyframeMode = effectiveKeyframeMode(config);
    const shotOverride = overrides.shots[shot.shotId] ?? {};
    const existingSeeds = resolveSyncedKeyframeList(shot, shotOverride, keyframeMode);

    if (input.action === "skip") {
      const allKeyframeIds = [...new Set([
        ...shot.storyboards.flatMap((sb) => sb.document.keyframes.map((kf) => kf.id)),
        ...existingSeeds.map((item) => item.id),
      ])];
      const rollbackSnapshot = await captureSourceMutationRollbackSnapshot(projectRoot, shot);
      await savePromptSnapshotUnlocked({
        projectRoot,
        step: "step4",
        shotId: shot.shotId,
        entryBefore: overrides.shots[shot.shotId] ? structuredClone(overrides.shots[shot.shotId]!) : null,
      });
      const nextEntry: ShotPromptOverrideEntry = {
        ...shotOverride,
        activeKeyframeId: "keyframe-01",
        skipKeyframes: true,
        keyframes: [],
      };
      delete nextEntry.deletedKeyframeIds;
      const summaryWarnings: string[] = [];
      // 先落盘 shot-overrides.json，再执行源分镜删帧与 assembleContentTree
      await writeShotOverridesUnlocked(projectRoot, {
        version: 1,
        updatedAt: new Date().toISOString(),
        shots: {
          ...overrides.shots,
          [shot.shotId]: nextEntry,
        },
      });
      try {
        if (allKeyframeIds.length > 0) {
          const syncRes = await removeKeyframesFromSourceUnlocked({
            projectRoot,
            shot,
            keyframeIds: allKeyframeIds,
          });
          for (const failure of syncRes.writeFailures ?? []) {
            summaryWarnings.push(`汇总单写入失败（${failure.relPath}）：${failure.message}`);
          }
        } else {
          const refreshed = await refreshSummarySheetsAndBaselineUnlocked(projectRoot);
          summaryWarnings.push(...refreshed.summaryWarnings);
        }
      } catch (error) {
        await restoreSourceMutationRollbackSnapshot(projectRoot, rollbackSnapshot);
        throw error;
      }
      const ws = await readStep4Workspace(projectRoot);
      const updatedShot = ws.shots.find((s) => s.shotId === input.shotId);
      if (!updatedShot) throw new PromptWorkspaceError("shot-not-found", `找不到镜头 ${input.shotId}`);
      return summaryWarnings.length > 0 ? { ...updatedShot, summaryWarnings } : updatedShot;
    }

    // action === "enable"
    const sourceHasKeyframes = shot.storyboards.some((sb) => sb.document.keyframes.length > 0);
    if (!sourceHasKeyframes && existingSeeds.length === 0) {
      const firstSegNo = input.segmentNumber ?? shot.storyboards[0]?.document.storyboardNumber ?? 1;
      return addStep4KeyframeUnlocked(projectRoot, {
        shotId: input.shotId,
        segmentNumber: firstSegNo,
        moment: input.moment ?? "",
      });
    }

    const nextEntry: ShotPromptOverrideEntry = { ...shotOverride };
    delete nextEntry.skipKeyframes;
    if (Array.isArray(nextEntry.keyframes) && nextEntry.keyframes.length === 0) {
      delete nextEntry.keyframes;
    }
    await writeShotOverridesUnlocked(projectRoot, {
      version: 1,
      updatedAt: new Date().toISOString(),
      shots: {
        ...overrides.shots,
        [shot.shotId]: nextEntry,
      },
    });
    const { summaryWarnings } = await refreshSummarySheetsAndBaselineUnlocked(projectRoot);
    const ws = await readStep4Workspace(projectRoot);
    const updatedShot = ws.shots.find((s) => s.shotId === input.shotId);
    if (!updatedShot) throw new PromptWorkspaceError("shot-not-found", `找不到镜头 ${input.shotId}`);
    return summaryWarnings.length > 0 ? { ...updatedShot, summaryWarnings } : updatedShot;
  });
}

function computeStep4KeyframeGateForShot(
  shot: ContentTreeShot,
  keyframesCountIds: string[] | undefined,
  index: MaterialIndex,
  review: MediaReviewRead,
  verifiedCandidates?: VerifiedCandidateDiskMap,
  structurePending?: StructurePendingMap,
): Step5KeyframeGateSummary {
  const ids = keyframesCountIds !== undefined ? keyframesCountIds : shotKeyframeIds(shot);
  if (ids.length === 0) {
    return { passed: true, total: 0, accepted: 0, unreviewedKeyframeIds: [], message: "本镜头无关键帧门槛。" };
  }
  const unreviewed: string[] = [];
  for (const id of ids) {
    const key = mediaIdentityCanonicalKey({ category: "keyframe", objectId: shot.shotId, purpose: id });
    const record = index.canonicalRecords.get(key);
    const selected = record ? primaryMediaCandidate(record) : undefined;
    if (!record || !selected) {
      unreviewed.push(id);
      continue;
    }
    const diskSha256 = verifiedCandidates?.get(selected)?.currentSha256;
    const needsStructure = structurePending
      ? candidateNeedsStructureRecheck(structurePending, record, selected)
      : false;
    const view = mediaAssetViewOf(record, selected, diskSha256, review, needsStructure);
    if (view.humanState !== "accepted") {
      unreviewed.push(id);
    }
  }
  const accepted = ids.length - unreviewed.length;
  return {
    passed: unreviewed.length === 0,
    total: ids.length,
    accepted,
    unreviewedKeyframeIds: unreviewed,
    message:
      unreviewed.length === 0
        ? `第 4 步共 ${ids.length} 张关键帧已全部审定通过。`
        : `第 4 步尚有 ${unreviewed.length} 张关键帧未审完（${unreviewed.join("、")}），建议确认后再提交生成；勾选确认后仍可继续。`,
  };
}

function buildStep5ShotViewSync(input: {
  projectRoot: string;
  shot: ContentTreeShot;
  shotOverride: ShotPromptOverrideEntry | undefined;
  sheetExists: boolean;
  config: ProjectConfig | null;
  index: MaterialIndex;
  review: MediaReviewRead;
  libraryItems: readonly ReferenceViewItem[];
  verifiedFileHashes: ReadonlyMap<string, string>;
  verifiedCandidates?: VerifiedCandidateDiskMap;
  structurePending?: StructurePendingMap;
  recheckReasons?: RecheckReason[];
  overrideDraft?: z.infer<typeof step5PreviewInputSchema>;
}): Step5ShotWorkspaceView {
  const cfg = readExtendedConfigDefaults(input.config);
  const aspectRatio = cfg.aspectRatio;
  const projectDefaultStyleLimit = cfg.videoStyleLimit;
  const defaultModelKey = cfg.defaultVideoModelKey;

  if (input.overrideDraft?.modelKey) {
    assertKnownModelIfSpecified(input.overrideDraft.modelKey, "video");
  }

  const rawModelKey = input.overrideDraft?.modelKey ?? input.shotOverride?.video?.model ?? defaultModelKey;
  const modelKey = resolveLegacyVideoModelKey(rawModelKey);
  const catalogModel = findModelByKey(modelKey);
  const videoModel = catalogModel?.modality === "video" ? catalogModel : undefined;

  const rawModeType = input.overrideDraft?.modeType ?? input.shotOverride?.video?.modeType;
  const normalizedMode = normalizeVideoModeType(rawModeType) ?? (videoModel ? getDefaultVideoMode(videoModel, "mixed2video") : "mixed2video");
  const params = mergeNormalizedModelParams(
    videoModel,
    normalizedMode,
    cfg.videoSettings,
    input.overrideDraft?.params ?? input.shotOverride?.video?.params,
    cfg.projDefaults,
    aspectRatio,
  );

  const defaultCatalogModel = findModelByKey(defaultModelKey);
  const defaultVideoModel = defaultCatalogModel?.modality === "video" ? defaultCatalogModel : undefined;
  const defaultShotMode = defaultVideoModel ? getDefaultVideoMode(defaultVideoModel, "mixed2video") : "mixed2video";
  const defaultParams = mergeNormalizedModelParams(
    defaultVideoModel,
    defaultShotMode,
    cfg.videoSettings,
    undefined,
    cfg.projDefaults,
    aspectRatio,
  );

  const defaultIncludeSegDuration = cfg.videoIncludeSegDuration;
  const includeSegmentDuration =
    input.overrideDraft?.includeSegmentDuration
    ?? input.shotOverride?.video?.includeSegmentDuration
    ?? defaultIncludeSegDuration;
  const styleLimitMode: PromptOverrideMode = input.overrideDraft?.styleLimitMode ?? input.shotOverride?.video?.styleLimitMode ?? "inherit";
  const styleLimit =
    styleLimitMode === "override"
      ? (input.overrideDraft?.styleLimit ?? input.shotOverride?.video?.styleLimit ?? projectDefaultStyleLimit)
      : projectDefaultStyleLimit;

  const defaultSound: SoundSubtitleConstraints = {
    keepAmbient: cfg.videoKeepAmbient,
    noMusic: cfg.videoNoMusic,
    noSubtitle: cfg.videoNoSubtitle,
  };
  const soundConstraints: SoundSubtitleConstraints =
    input.overrideDraft?.soundConstraints
    ?? input.shotOverride?.video?.soundConstraints
    ?? defaultSound;

  const seeded = collectSeedReferencesAndUnlinked(input.shot, input.libraryItems, input.verifiedFileHashes, cfg.styleMode);
  const draftSlots = filterVerifiedSlotsSync(input.overrideDraft?.referenceOrder, input.verifiedFileHashes);
  const overrideSlots = filterVerifiedSlotsSync(input.shotOverride?.video?.referenceOrder, input.verifiedFileHashes);
  const refs = draftSlots ?? overrideSlots ?? seeded.slots;

  const upstreamBefore = stripEntityRefSyntax(input.shot.document.promptBefore ?? "");
  const upstreamOverview = stripEntityRefSyntax(input.shot.document.introduction ?? "");
  const orderedStoryboards = [...input.shot.storyboards].sort((a, b) => a.document.storyboardNumber - b.document.storyboardNumber);
  const persistedVideoOverride = input.shotOverride?.video;
  const baseSegments = input.shot.assembly.segments.map((seg, idx) => {
    const sb = orderedStoryboards.find((s) => s.document.storyboardId === seg.storyboardId);
    const customText = input.overrideDraft?.segmentLines?.[idx] ?? persistedVideoOverride?.segmentLines?.[idx];
    const f = sb?.document.segmentFields;
    return {
      storyboardId: seg.storyboardId,
      number: seg.number,
      durationSeconds: f?.durationSeconds ?? null,
      rawText: customText ?? seg.text,
      ...(f?.shotSize ? { shotSize: f.shotSize } : {}),
      ...(f?.camera ? { camera: f.camera } : {}),
      ...(f?.movementType ? { movementType: f.movementType } : {}),
      ...(f?.movement ? { movement: f.movement } : {}),
      ...(f?.sound ? { sound: f.sound } : {}),
    };
  });

  const effectiveGenDurationSeconds = readNumericDurationFromParams(videoModel, normalizedMode, params);
  const creative = shotCreativeDuration(
    input.shot.document,
    orderedStoryboards.map((s) => s.document),
  );
  const targetDurationSeconds = creative.seconds;
  const durationDeltaSeconds =
    targetDurationSeconds !== null && effectiveGenDurationSeconds !== null
      ? effectiveGenDurationSeconds - targetDurationSeconds
      : null;

  let proportionalDurations: number[] = [];
  let durationAllocationError: string | null = null;
  if (baseSegments.length > 0 && effectiveGenDurationSeconds !== null && effectiveGenDurationSeconds > 0) {
    const weights = baseSegments.map((seg) => (seg.durationSeconds !== null && seg.durationSeconds > 0 ? seg.durationSeconds : 1));
    const alloc = tryAllocateProportionalDurations(weights, effectiveGenDurationSeconds);
    if (alloc.ok) {
      proportionalDurations = alloc.durations;
    } else {
      durationAllocationError = alloc.message;
    }
  }

  const upstreamAssembled = assembleShotVideoPrompt(input.shot.document, orderedStoryboards.map((s) => s.document));
  const upstreamModular = assembleStep5PromptParts({
    modeType: defaultShotMode,
    refs: seeded.slots,
    upstreamBefore,
    overviewTask: upstreamOverview,
    segmentLines: input.shot.assembly.segments.map((seg) => {
      const sb = orderedStoryboards.find((s) => s.document.storyboardId === seg.storyboardId);
      return {
        storyboardId: seg.storyboardId,
        number: seg.number,
        durationSeconds: sb?.document.segmentFields.durationSeconds ?? null,
        rawText: seg.text,
      };
    }),
    includeSegmentDuration: defaultIncludeSegDuration,
    styleLimit: projectDefaultStyleLimit,
    soundConstraints: defaultSound,
  });

  const upstreamCopyable = upstreamModular.assembledPrompt || (upstreamAssembled.text ?? "");

  const effectiveLeadBinding = input.overrideDraft?.leadBinding ?? persistedVideoOverride?.leadBinding;
  const effectiveOverviewTask = input.overrideDraft?.overviewTask ?? persistedVideoOverride?.overviewTask ?? upstreamOverview;
  const shouldRecomputeTailStyle =
    input.overrideDraft !== undefined
    && input.overrideDraft.tailStyle === undefined
    && (
      input.overrideDraft.styleLimit !== undefined
      || input.overrideDraft.styleLimitMode !== undefined
      || input.overrideDraft.soundConstraints !== undefined
    );
  const effectiveTailStyle =
    input.overrideDraft?.tailStyle !== undefined
      ? input.overrideDraft.tailStyle
      : shouldRecomputeTailStyle
        ? undefined
        : persistedVideoOverride?.tailStyle;
  const currentAssembled = assembleStep5PromptParts({
    modeType: normalizedMode,
    refs,
    upstreamBefore,
    ...(effectiveLeadBinding !== undefined ? { leadBindingOverride: effectiveLeadBinding } : {}),
    overviewTask: effectiveOverviewTask,
    segmentLines: baseSegments,
    ...(proportionalDurations.length === baseSegments.length ? { allocatedDurations: proportionalDurations } : {}),
    includeSegmentDuration,
    styleLimit,
    ...(effectiveTailStyle !== undefined ? { tailOverride: effectiveTailStyle } : {}),
    soundConstraints,
  });

  const upstreamCanonical = JSON.stringify({
    kind: "step5",
    prompt: normalizePromptText(upstreamCopyable),
  });
  const state = resolve3StateFromOverride({
    override: persistedVideoOverride,
    upstreamCanonical,
    upstreamCopyable,
    currentAssembledPrompt: currentAssembled.assembledPrompt,
  });

  const modelMaxShotSeconds = resolveModelMaxShotSeconds(input.config);
  let durationWarning: string | null = null;
  if (videoModel && targetDurationSeconds !== null) {
    const spec = getVideoDurationSpec(videoModel, normalizedMode, params, { hasVideoRef: false });
    if (spec.kind === "discrete" && !spec.allowed.includes(targetDurationSeconds)) {
      durationWarning = `当前镜头预计 ${targetDurationSeconds} 秒，所选模型仅支持离散时长 ${spec.allowed.join("/")} 秒。`;
    } else if (spec.kind === "range") {
      const effectiveRangeMax = spec.max ?? modelMaxShotSeconds;
      if ((spec.min !== undefined && targetDurationSeconds < spec.min) || targetDurationSeconds > effectiveRangeMax) {
        durationWarning = `当前镜头预计 ${targetDurationSeconds} 秒，超出所选模型范围（${spec.min ?? 1}-${effectiveRangeMax} 秒）。`;
      }
    }
  }
  if (durationWarning === null && targetDurationSeconds !== null && targetDurationSeconds > modelMaxShotSeconds) {
    durationWarning = `当前镜头预计 ${targetDurationSeconds} 秒，超出项目当前单镜上限（${modelMaxShotSeconds} 秒）。`;
  }

  const ruleEval = videoModel
    ? evaluateSettingsRules(videoModel, normalizedMode, params, { hasVideoRef: false })
    : { disabledValues: {}, overrides: {}, notices: [] };
  const modelValidation: ModelValidationSummary = videoModel
    ? validateModelSettings(videoModel.key, normalizedMode, params, { imageCount: refs.length, videoCount: 0, audioCount: 0 })
    : { valid: true };
  const validCounts = videoModel?.counts?.length ? [...videoModel.counts] : [1];
  const isOverridden =
    modelKey !== defaultModelKey
    || normalizedMode !== defaultShotMode
    || styleLimitMode === "override"
    || includeSegmentDuration !== defaultIncludeSegDuration
    || soundConstraints.keepAmbient !== defaultSound.keepAmbient
    || soundConstraints.noMusic !== defaultSound.noMusic
    || soundConstraints.noSubtitle !== defaultSound.noSubtitle
    || !shallowParamsEqual(params, defaultParams);

  const hasStep5StructureDraft =
    input.overrideDraft !== undefined &&
    (input.overrideDraft.includeSegmentDuration !== undefined ||
      input.overrideDraft.styleLimitMode !== undefined ||
      input.overrideDraft.styleLimit !== undefined ||
      input.overrideDraft.soundConstraints !== undefined ||
      input.overrideDraft.leadBinding !== undefined ||
      input.overrideDraft.overviewTask !== undefined ||
      input.overrideDraft.segmentLines !== undefined ||
      input.overrideDraft.tailStyle !== undefined ||
      input.overrideDraft.referenceOrder !== undefined);
  const effectiveText =
    input.overrideDraft?.assembledPrompt !== undefined
      ? stripAccidentalImageFlags(input.overrideDraft.assembledPrompt).cleaned
      : input.overrideDraft?.manualEdit === true
        ? state.manualText
        : hasStep5StructureDraft
          ? currentAssembled.assembledPrompt
          : state.syncState !== "auto"
            ? state.manualText
            : currentAssembled.assembledPrompt;

  const warnings = [...currentAssembled.warnings];
  if (durationWarning) warnings.push(durationWarning);
  if (durationAllocationError && !warnings.includes(durationAllocationError)) {
    warnings.push(durationAllocationError);
  }
  for (const notice of ruleEval.notices) {
    if (!warnings.includes(notice)) warnings.push(notice);
  }
  if (!modelValidation.valid && modelValidation.reason && !warnings.includes(modelValidation.reason)) {
    warnings.push(modelValidation.reason);
  }
  const textForConflictCheck = soundConstraints.keepAmbient
    ? effectiveText.replace(/保留环境声|无配乐|无字幕/gu, "")
    : effectiveText.replace(/无配乐|无字幕/gu, "");
  const effectiveConflicts = detectSoundSubtitleConflicts(textForConflictCheck, soundConstraints);
  for (const conflict of effectiveConflicts) {
    if (!warnings.includes(conflict)) warnings.push(conflict);
  }

  const keyframeMode = effectiveKeyframeMode(input.config);
  const keyframeSeeds = resolveSyncedKeyframeList(input.shot, input.shotOverride, keyframeMode);
  const explicitlyClearedKeyframes =
    keyframeSeeds.length === 0
    && (
      input.shotOverride?.skipKeyframes === true
      || (Array.isArray(input.shotOverride?.keyframes) && input.shotOverride.keyframes.length === 0)
    );
  const gateKeyframeIds = explicitlyClearedKeyframes ? [] : keyframeSeeds.map((k) => k.id);
  const keyframeSkipped = keyframeSeeds.length === 0;
  const keyframeGate = computeStep4KeyframeGateForShot(
    input.shot,
    gateKeyframeIds,
    input.index,
    input.review,
    input.verifiedCandidates,
    input.structurePending,
  );

  const videoKey = mediaIdentityCanonicalKey({ category: "video", objectId: input.shot.shotId, purpose: videoPurpose });
  const candidates = collectCandidateViews(
    input.projectRoot,
    input.index,
    input.review,
    input.index.canonicalRecords.get(videoKey),
    input.verifiedCandidates,
    input.structurePending,
  );
  const modelDisplay = formatVideoModelPlatformDisplay(input.config, videoModel?.name ?? modelKey);
  const step5CardAndNeg = buildStep5CardAndNegatives({
    shot: input.shot,
    index: input.index,
    modelDisplay,
    targetDurationSeconds,
    aspectRatio,
    soundConstraints,
    effectiveText,
  });

  return {
    shotId: input.shot.shotId,
    shotNumberLabel: formatShotNumberLabel(input.shot.shotId),
    sceneId: input.shot.sceneId,
    groupId: input.shot.groupId,
    displayName: input.shot.document.displayName?.trim() || input.shot.shotId,
    relPath: STEP5_PROMPT_SHEET_REL_PATH,
    mediaDirRelPath: shotMediaDirRelPath(input.shot, "video"),
    fileExists: input.sheetExists,
    syncState: state.syncState,
    autoUpdatedFromUpstream: state.autoUpdatedFromUpstream,
    fileSha256: state.fileSha256,
    storedBaseSha256: state.storedBaseSha256,
    upstreamBaseSha256: state.upstreamBaseSha256,
    modelKey,
    modeType: normalizedMode,
    isFrames2Video: currentAssembled.isFrames2Video,
    frames2VideoNotice: currentAssembled.frames2VideoNotice,
    params,
    validCounts,
    ruleNotices: ruleEval.notices,
    modelValidation,
    isOverridden,
    recheckReasons: input.recheckReasons ?? [],
    targetDurationSeconds,
    effectiveGenDurationSeconds,
    durationDeltaSeconds,
    proportionalDurations,
    durationAllocationError,
    durationWarning,
    includeSegmentDuration,
    styleLimitMode,
    styleLimit,
    projectDefaultStyleLimit,
    soundConstraints,
    soundConflicts: effectiveConflicts,
    strippedImageFlags: currentAssembled.strippedImageFlags,
    referenceOrder: refs,
    unlinkedRefs: seeded.unlinkedRefs,
    leadBinding: currentAssembled.leadBinding,
    overviewTask: currentAssembled.overviewTask,
    segments: currentAssembled.renderedSegments,
    tailStyle: currentAssembled.tailStyle,
    assembledPrompt: effectiveText,
    upstreamText: upstreamCopyable,
    manualText: state.manualText,
    wordCount: effectiveText.length,
    warnings,
    keyframeSkipped,
    keyframeGate,
    canvasCardText: step5CardAndNeg.canvasCardText,
    negativeConstraints: step5CardAndNeg.negativeConstraints,
    negativeConstraintsText: step5CardAndNeg.negativeConstraintsText,
    copyablePromptSection: step5CardAndNeg.copyablePromptSection,
    candidates,
  };
}

export async function readStep5Workspace(projectRoot: string): Promise<Step5WorkspaceView> {
  const { tree, config, index, review, overrides, libraryItems, verifiedFileHashes, verifiedCandidates, structurePending, recheckByShot } = await loadWorkspaceContext(
    projectRoot,
    [],
    "step5",
  );
  const [{ sceneNames, groupNames }, allTransitionFrames] = await Promise.all([
    readTreeHierarchyNames(projectRoot, tree),
    scanStep5TransitionFrames(projectRoot, tree),
  ]);
  const cfg = readExtendedConfigDefaults(config);
  const workflowProfile = effectiveWorkflowProfile(config);
  const keyframeMode = effectiveKeyframeMode(config);
  const maxShotSeconds = resolveModelMaxShotSeconds(config);
  const fallbackModelName = findModelByKey(cfg.defaultVideoModelKey)?.name ?? cfg.defaultVideoModelKey;
  const videoModelDisplayName = formatVideoModelPlatformDisplay(config, fallbackModelName);

  const sheetExists = await checkPromptSheetExists(projectRoot, STEP5_PROMPT_SHEET_REL_PATH);
  const shots: Step5ShotWorkspaceView[] = [];
  const sortedShots = [...tree.shots].sort((a, b) => shotSortKey(a.shotId) - shotSortKey(b.shotId));
  for (const shot of sortedShots) {
    const built = buildStep5ShotViewSync({
      projectRoot,
      shot,
      shotOverride: overrides.shots[shot.shotId],
      sheetExists,
      config,
      index,
      review,
      libraryItems,
      verifiedFileHashes,
      verifiedCandidates,
      structurePending,
      recheckReasons: recheckByShot.get(shot.shotId) ?? [],
    });
    const sceneName = sceneNames.get(shot.sceneId);
    const groupName = groupNames.get(shot.groupId);
    const shotTransitionFrames = allTransitionFrames
      .filter((tf) => tf.matchedShotIds.includes(shot.shotId))
      .map((tf) => ({ ...tf, boundToCurrentShot: true }));
    shots.push({
      ...built,
      ...(sceneName ? { sceneName } : {}),
      ...(groupName ? { groupName } : {}),
      transitionFrames: shotTransitionFrames,
    });
  }

  return {
    projectRoot,
    projectName: path.basename(projectRoot),
    aspectRatio: cfg.aspectRatio,
    styleMode: cfg.styleMode,
    styleModeNotice: cfg.styleModeNotice,
    projectDefaultStyleLimit: cfg.videoStyleLimit,
    projectDefaultSoundConstraints: {
      keepAmbient: cfg.videoKeepAmbient,
      noMusic: cfg.videoNoMusic,
      noSubtitle: cfg.videoNoSubtitle,
    },
    projectDefaultIncludeSegmentDuration: cfg.videoIncludeSegDuration,
    defaultVideoModelKey: cfg.defaultVideoModelKey,
    defaultVideoSettings: cfg.videoSettings,
    pricingUpdatedAt: MODEL_PRICING_UPDATED_AT,
    workflowProfile,
    keyframeMode,
    maxShotSeconds,
    videoModelDisplayName,
    transitionFrames: allTransitionFrames,
    libraryItems,
    shots,
  };
}

export async function previewStep5Prompt(
  projectRoot: string,
  input: z.infer<typeof step5PreviewInputSchema>,
): Promise<Step5ShotWorkspaceView> {
  const { tree, config, index, review, overrides, libraryItems, verifiedFileHashes, verifiedCandidates, structurePending, recheckByShot } = await loadWorkspaceContext(
    projectRoot,
    input.referenceOrder,
    "step5",
  );
  const shot = tree.shots.find((s) => s.shotId === input.shotId);
  if (!shot) {
    throw new PromptWorkspaceError("shot-not-found", `找不到镜头 ${input.shotId}`);
  }
  const sheetExists = await checkPromptSheetExists(projectRoot, STEP5_PROMPT_SHEET_REL_PATH);
  return buildStep5ShotViewSync({
    projectRoot,
    shot,
    shotOverride: overrides.shots[shot.shotId],
    sheetExists,
    config,
    index,
    review,
    libraryItems,
    verifiedFileHashes,
    verifiedCandidates,
    structurePending,
    recheckReasons: recheckByShot.get(shot.shotId) ?? [],
    overrideDraft: input,
  });
}

export async function saveStep5Prompt(
  projectRoot: string,
  input: z.infer<typeof step5SaveInputSchema>,
): Promise<{ shot: Step5ShotWorkspaceView; snapshotRelPath: string; summaryWarnings?: string[] }> {
  return withProjectWriteLock(projectRoot, async () => {
    const { tree, config, index, review, overrides, libraryItems, verifiedFileHashes, verifiedCandidates, structurePending, recheckByShot } = await loadWorkspaceContext(
      projectRoot,
      input.referenceOrder,
      "step5",
      true,
    );
    const shot = tree.shots.find((s) => s.shotId === input.shotId);
    if (!shot) {
      throw new PromptWorkspaceError("shot-not-found", `找不到镜头 ${input.shotId}`);
    }
    const sheetExistsBefore = await checkPromptSheetExists(projectRoot, STEP5_PROMPT_SHEET_REL_PATH);
    const shotOverride = overrides.shots[shot.shotId] ?? {};

    const previewed = buildStep5ShotViewSync({
      projectRoot,
      shot,
      shotOverride,
      sheetExists: sheetExistsBefore,
      config,
      index,
      review,
      libraryItems,
      verifiedFileHashes,
      verifiedCandidates,
      structurePending,
      recheckReasons: recheckByShot.get(shot.shotId) ?? [],
      overrideDraft: input,
    });

    const orderedStoryboardsForAuto = [...shot.storyboards].sort(
      (a, b) => a.document.storyboardNumber - b.document.storyboardNumber,
    );
    const structuredAutoStep5 = assembleStep5PromptParts({
      modeType: previewed.modeType,
      refs: previewed.referenceOrder,
      upstreamBefore: stripEntityRefSyntax(shot.document.promptBefore ?? ""),
      overviewTask: stripEntityRefSyntax(shot.document.introduction ?? ""),
      segmentLines: shot.assembly.segments.map((seg) => {
        const sb = orderedStoryboardsForAuto.find((s) => s.document.storyboardId === seg.storyboardId);
        return {
          storyboardId: seg.storyboardId,
          number: seg.number,
          durationSeconds: sb?.document.segmentFields.durationSeconds ?? null,
          rawText: seg.text,
        };
      }),
      ...(previewed.proportionalDurations.length === shot.assembly.segments.length
        ? { allocatedDurations: previewed.proportionalDurations }
        : {}),
      includeSegmentDuration: previewed.includeSegmentDuration,
      styleLimit: previewed.styleLimit,
      soundConstraints: previewed.soundConstraints,
    }).assembledPrompt;

    const finalCopyable = stripAccidentalImageFlags(input.assembledPrompt ?? previewed.assembledPrompt).cleaned;
    const isManual =
      input.manualEdit === true ||
      previewed.syncState === "manual-locked" ||
      previewed.syncState === "manual-upstream-changed" ||
      normalizePromptText(finalCopyable) !== normalizePromptText(structuredAutoStep5);

    // 处于冲突态或既定锁定态的普通保存绝不悄悄刷新 storedBaseSha256；auto 态基于最新上游首次手改时记录最新 upstreamBaseSha256
    const alreadyManual =
      previewed.syncState === "manual-locked" || previewed.syncState === "manual-upstream-changed";
    const preservedBaseSha =
      isManual && alreadyManual && previewed.storedBaseSha256 !== null
        ? previewed.storedBaseSha256
        : previewed.upstreamBaseSha256;

    const entryBefore = overrides.shots[shot.shotId] ? structuredClone(overrides.shots[shot.shotId]!) : null;
    const snapshotRelPath = await savePromptSnapshotUnlocked({
      projectRoot,
      step: "step5",
      shotId: shot.shotId,
      entryBefore,
    });

    const defaultLeadBinding = stripAccidentalImageFlags(
      buildStep5Lead({
        modeType: previewed.modeType,
        refs: previewed.referenceOrder,
        upstreamBefore: stripEntityRefSyntax(shot.document.promptBefore ?? ""),
      }).leadBinding,
    ).cleaned;
    const defaultOverviewTask = stripAccidentalImageFlags(
      stripEntityRefSyntax(shot.document.introduction ?? "").trim(),
    ).cleaned;
    const defaultSegmentLines = shot.assembly.segments.map((seg) => seg.text);
    const defaultTailStyle = stripAccidentalImageFlags(
      buildStep5Tail(previewed.styleLimit, previewed.soundConstraints),
    ).cleaned;
    const candidateLeadBinding = input.leadBinding !== undefined ? previewed.leadBinding : shotOverride.video?.leadBinding;
    const candidateOverviewTask = input.overviewTask !== undefined ? previewed.overviewTask : shotOverride.video?.overviewTask;
    const candidateSegmentLines =
      input.segmentLines !== undefined ? previewed.segments.map((seg) => seg.rawText) : shotOverride.video?.segmentLines;
    const shouldRecomputeTailStyle =
      input.tailStyle === undefined
      && (
        input.styleLimit !== undefined
        || input.styleLimitMode !== undefined
        || input.soundConstraints !== undefined
      );
    const candidateTailStyle =
      input.tailStyle !== undefined
        ? previewed.tailStyle
        : shouldRecomputeTailStyle
          ? undefined
          : shotOverride.video?.tailStyle;
    const persistedLeadBinding =
      isManual && candidateLeadBinding !== undefined && candidateLeadBinding !== defaultLeadBinding
        ? candidateLeadBinding
        : undefined;
    const persistedOverviewTask =
      isManual && candidateOverviewTask !== undefined && candidateOverviewTask !== defaultOverviewTask
        ? candidateOverviewTask
        : undefined;
    const persistedSegmentLines =
      isManual
      && candidateSegmentLines !== undefined
      && (candidateSegmentLines.length !== defaultSegmentLines.length
        || candidateSegmentLines.some((line, idx) => line !== defaultSegmentLines[idx]))
        ? candidateSegmentLines
        : undefined;
    const persistedTailStyle =
      isManual && candidateTailStyle !== undefined && candidateTailStyle !== defaultTailStyle
        ? candidateTailStyle
        : undefined;

    const step5Cfg = readExtendedConfigDefaults(config);
    const seededStep5 = collectSeedReferencesAndUnlinked(shot, libraryItems, verifiedFileHashes, step5Cfg.styleMode);
    const persistedStep5RefOrder =
      input.referenceOrder !== undefined
        ? (sameReferenceOrder(previewed.referenceOrder, seededStep5.slots) ? undefined : previewed.referenceOrder)
        : shotOverride.video?.referenceOrder;

    const nowIso = new Date().toISOString();
    const nextVideoOverride: Step5VideoOverride = {
      ...(previewed.isOverridden
        ? {
            model: previewed.modelKey,
            modeType: previewed.modeType,
            params: previewed.params,
            includeSegmentDuration: previewed.includeSegmentDuration,
            styleLimitMode: previewed.styleLimitMode,
            ...(previewed.styleLimitMode === "override" ? { styleLimit: previewed.styleLimit } : {}),
            soundConstraints: previewed.soundConstraints,
          }
        : {}),
      ...(persistedLeadBinding !== undefined ? { leadBinding: persistedLeadBinding } : {}),
      ...(persistedOverviewTask !== undefined ? { overviewTask: persistedOverviewTask } : {}),
      ...(persistedSegmentLines !== undefined ? { segmentLines: persistedSegmentLines } : {}),
      ...(persistedTailStyle !== undefined ? { tailStyle: persistedTailStyle } : {}),
      ...(persistedStep5RefOrder !== undefined ? { referenceOrder: persistedStep5RefOrder } : {}),
      syncMode: isManual ? "manual-locked" : "auto",
      storedBaseSha256: preservedBaseSha,
      ...(isManual
        ? {
            manualPrompt: finalCopyable,
            promptSha256: sha256(normalizePromptText(finalCopyable)),
            manualUpdatedAt: nowIso,
          }
        : {}),
    };
    await writeShotOverridesUnlocked(projectRoot, {
      version: 1,
      updatedAt: nowIso,
      shots: {
        ...overrides.shots,
        [shot.shotId]: {
          ...shotOverride,
          video: nextVideoOverride,
        },
      },
    });
    const { summaryWarnings } = await refreshSummarySheetsAndBaselineUnlocked(projectRoot);
    const sheetExistsAfter = await checkPromptSheetExists(projectRoot, STEP5_PROMPT_SHEET_REL_PATH);

    const updatedShot = buildStep5ShotViewSync({
      projectRoot,
      shot,
      shotOverride: { ...shotOverride, video: nextVideoOverride },
      sheetExists: sheetExistsAfter,
      config,
      index,
      review,
      libraryItems,
      verifiedFileHashes,
      verifiedCandidates,
      structurePending,
      recheckReasons: recheckByShot.get(shot.shotId) ?? [],
    });
    return {
      shot: updatedShot,
      snapshotRelPath,
      ...(summaryWarnings.length > 0 ? { summaryWarnings } : {}),
    };
  });
}

export async function resolveStep4Conflict(
  projectRoot: string,
  input: z.infer<typeof promptConflictResolveInputSchema>,
): Promise<{ keyframe: Step4KeyframeView; snapshotRelPath: string; summaryWarnings?: string[] }> {
  return withProjectWriteLock(projectRoot, async () => {
    const { tree, config, index, review, overrides, libraryItems, verifiedFileHashes, verifiedCandidates, structurePending, recheckByShot } = await loadWorkspaceContext(
      projectRoot,
      [],
      "step4",
      true,
    );
    const shot = tree.shots.find((s) => s.shotId === input.shotId);
    if (!shot) throw new PromptWorkspaceError("shot-not-found", `找不到镜头 ${input.shotId}`);
    const keyframeId = input.keyframeId ?? "keyframe-01";
    const keyframeMode = effectiveKeyframeMode(config);
    const shotOverride = overrides.shots[shot.shotId] ?? {};
    const seeds = resolveSyncedKeyframeList(shot, shotOverride, keyframeMode);
    const seed = seeds.find((k) => k.id === keyframeId);
    if (!seed) throw new PromptWorkspaceError("keyframe-not-found", `找不到关键帧 ${keyframeId}`);

    const sheetExistsBefore = await checkPromptSheetExists(projectRoot, STEP4_PROMPT_SHEET_REL_PATH);
    const kfOverride = shotOverride.keyframes?.find((k) => k.id === seed.id);
    const currentView = buildStep4KeyframeViewSync({
      projectRoot,
      shot,
      kfSeed: seed,
      kfOverride,
      sheetExists: sheetExistsBefore,
      config,
      index,
      review,
      libraryItems,
      verifiedFileHashes,
      verifiedCandidates,
      structurePending,
    });

    if (input.action === "merge") {
      const mergedCheck = (input.mergedPrompt ?? currentView.manualText).trim();
      if (mergedCheck.length === 0) {
        throw new PromptWorkspaceError("invalid-prompt", "合并后的关键帧提示词不能为空。", 400);
      }
    }

    const entryBefore = overrides.shots[shot.shotId] ? structuredClone(overrides.shots[shot.shotId]!) : null;
    const snapshotRelPath = await savePromptSnapshotUnlocked({
      projectRoot,
      step: "step4",
      shotId: shot.shotId,
      keyframeId: seed.id,
      entryBefore,
    });

    const nowIso = new Date().toISOString();
    const baseKf: Step4KeyframeOverride = kfOverride
      ? { ...kfOverride }
      : {
          id: seed.id,
          no: seed.no,
          segmentNumber: seed.segmentNumber,
          moment: seed.moment,
        };
    let nextKfOverride: Step4KeyframeOverride;
    if (input.action === "reset-to-upstream") {
      nextKfOverride = { ...baseKf, syncMode: "auto", storedBaseSha256: currentView.upstreamBaseSha256 };
      delete nextKfOverride.model;
      delete nextKfOverride.platform;
      delete nextKfOverride.params;
      delete nextKfOverride.avoidMode;
      delete nextKfOverride.avoidTerms;
      delete nextKfOverride.avoidTermsEn;
      delete nextKfOverride.manualPrompt;
      delete nextKfOverride.promptSha256;
      delete nextKfOverride.manualUpdatedAt;
      delete nextKfOverride.leadText;
      delete nextKfOverride.visualBody;
    } else if (input.action === "acknowledge-upstream") {
      const keptPrompt = kfOverride?.manualPrompt ?? currentView.manualText;
      nextKfOverride = {
        ...baseKf,
        syncMode: "manual-locked",
        manualPrompt: keptPrompt,
        storedBaseSha256: currentView.upstreamBaseSha256,
        promptSha256: sha256(normalizePromptText(keptPrompt)),
        manualUpdatedAt: nowIso,
      };
    } else {
      const merged = (input.mergedPrompt ?? currentView.manualText).trim();
      nextKfOverride = {
        ...baseKf,
        syncMode: "manual-locked",
        manualPrompt: merged,
        storedBaseSha256: currentView.upstreamBaseSha256,
        promptSha256: sha256(normalizePromptText(merged)),
        manualUpdatedAt: nowIso,
      };
      delete nextKfOverride.leadText;
      delete nextKfOverride.visualBody;
    }

    const existingList = (shotOverride.keyframes ?? []).filter((item) => item.id !== seed.id);
    await writeShotOverridesUnlocked(projectRoot, {
      version: 1,
      updatedAt: nowIso,
      shots: {
        ...overrides.shots,
        [shot.shotId]: {
          ...shotOverride,
          keyframes: [...existingList, nextKfOverride].sort((a, b) => a.no.localeCompare(b.no)),
        },
      },
    });
    const { summaryWarnings } = await refreshSummarySheetsAndBaselineUnlocked(projectRoot);
    const sheetExistsAfter = await checkPromptSheetExists(projectRoot, STEP4_PROMPT_SHEET_REL_PATH);
    const nextKfView = buildStep4KeyframeViewSync({
      projectRoot,
      shot,
      kfSeed: seed,
      kfOverride: nextKfOverride,
      sheetExists: sheetExistsAfter,
      config,
      index,
      review,
      libraryItems,
      verifiedFileHashes,
      verifiedCandidates,
      structurePending,
      recheckReasons: recheckByShot.get(shot.shotId) ?? [],
    });
    return {
      keyframe: nextKfView,
      snapshotRelPath,
      ...(summaryWarnings.length > 0 ? { summaryWarnings } : {}),
    };
  });
}

export async function resolveStep5Conflict(
  projectRoot: string,
  input: z.infer<typeof promptConflictResolveInputSchema>,
): Promise<{ shot: Step5ShotWorkspaceView; snapshotRelPath: string; summaryWarnings?: string[] }> {
  return withProjectWriteLock(projectRoot, async () => {
    const { tree, config, index, review, overrides, libraryItems, verifiedFileHashes, verifiedCandidates, structurePending, recheckByShot } = await loadWorkspaceContext(
      projectRoot,
      [],
      "step5",
      true,
    );
    const shot = tree.shots.find((s) => s.shotId === input.shotId);
    if (!shot) throw new PromptWorkspaceError("shot-not-found", `找不到镜头 ${input.shotId}`);

    const sheetExistsBefore = await checkPromptSheetExists(projectRoot, STEP5_PROMPT_SHEET_REL_PATH);
    const shotOverride = overrides.shots[shot.shotId] ?? {};
    const currentView = buildStep5ShotViewSync({
      projectRoot,
      shot,
      shotOverride,
      sheetExists: sheetExistsBefore,
      config,
      index,
      review,
      libraryItems,
      verifiedFileHashes,
      verifiedCandidates,
      structurePending,
    });

    if (input.action === "merge") {
      const mergedCheck = stripAccidentalImageFlags(input.mergedPrompt ?? currentView.manualText).cleaned.trim();
      if (mergedCheck.length === 0) {
        throw new PromptWorkspaceError("invalid-prompt", "合并后的视频提示词不能为空。", 400);
      }
    }

    const entryBefore = overrides.shots[shot.shotId] ? structuredClone(overrides.shots[shot.shotId]!) : null;
    const snapshotRelPath = await savePromptSnapshotUnlocked({
      projectRoot,
      step: "step5",
      shotId: shot.shotId,
      entryBefore,
    });

    const nowIso = new Date().toISOString();
    const baseVideo: Step5VideoOverride = shotOverride.video ? { ...shotOverride.video } : {};
    let nextVideo: Step5VideoOverride;
    if (input.action === "reset-to-upstream") {
      nextVideo = { ...baseVideo, syncMode: "auto", storedBaseSha256: currentView.upstreamBaseSha256 };
      delete nextVideo.manualPrompt;
      delete nextVideo.promptSha256;
      delete nextVideo.manualUpdatedAt;
      delete nextVideo.leadBinding;
      delete nextVideo.overviewTask;
      delete nextVideo.segmentLines;
      delete nextVideo.tailStyle;
    } else if (input.action === "acknowledge-upstream") {
      const keptPrompt = shotOverride.video?.manualPrompt ?? currentView.manualText;
      nextVideo = {
        ...baseVideo,
        syncMode: "manual-locked",
        manualPrompt: keptPrompt,
        storedBaseSha256: currentView.upstreamBaseSha256,
        promptSha256: sha256(normalizePromptText(keptPrompt)),
        manualUpdatedAt: nowIso,
      };
    } else {
      const merged = stripAccidentalImageFlags(input.mergedPrompt ?? currentView.manualText).cleaned.trim();
      nextVideo = {
        ...baseVideo,
        syncMode: "manual-locked",
        manualPrompt: merged,
        storedBaseSha256: currentView.upstreamBaseSha256,
        promptSha256: sha256(normalizePromptText(merged)),
        manualUpdatedAt: nowIso,
      };
      delete nextVideo.leadBinding;
      delete nextVideo.overviewTask;
      delete nextVideo.segmentLines;
      delete nextVideo.tailStyle;
    }

    const nextShotOverride: ShotPromptOverrideEntry = { ...shotOverride, video: nextVideo };
    await writeShotOverridesUnlocked(projectRoot, {
      version: 1,
      updatedAt: nowIso,
      shots: {
        ...overrides.shots,
        [shot.shotId]: nextShotOverride,
      },
    });
    const { summaryWarnings } = await refreshSummarySheetsAndBaselineUnlocked(projectRoot);
    const sheetExistsAfter = await checkPromptSheetExists(projectRoot, STEP5_PROMPT_SHEET_REL_PATH);
    const nextView = buildStep5ShotViewSync({
      projectRoot,
      shot,
      shotOverride: nextShotOverride,
      sheetExists: sheetExistsAfter,
      config,
      index,
      review,
      libraryItems,
      verifiedFileHashes,
      verifiedCandidates,
      structurePending,
      recheckReasons: recheckByShot.get(shot.shotId) ?? [],
    });
    return {
      shot: nextView,
      snapshotRelPath,
      ...(summaryWarnings.length > 0 ? { summaryWarnings } : {}),
    };
  });
}

export async function syncAutoPromptFiles(
  projectRoot: string,
  step: "step4" | "step5",
  shotId?: string,
): Promise<{ updatedRelPaths: string[]; summaryWarnings?: string[] }> {
  return withProjectWriteLock(projectRoot, async () => {
    const { tree, config, index, review, overrides, libraryItems, verifiedFileHashes, verifiedCandidates, structurePending } = await loadWorkspaceContext(
      projectRoot,
      [],
      step,
      true,
    );
    const targets = shotId ? tree.shots.filter((s) => s.shotId === shotId) : tree.shots;
    const keyframeMode = effectiveKeyframeMode(config);
    const sheetExists = await checkPromptSheetExists(
      projectRoot,
      step === "step4" ? STEP4_PROMPT_SHEET_REL_PATH : STEP5_PROMPT_SHEET_REL_PATH,
    );

    let overridesDirty = false;
    const nextShotsOverrides: Record<string, ShotPromptOverrideEntry> = { ...overrides.shots };

    if (step === "step4") {
      for (const shot of targets) {
        const shotOverride = nextShotsOverrides[shot.shotId];
        const seeds = resolveSyncedKeyframeList(shot, shotOverride, keyframeMode);
        let shotSnapshotted = false;
        for (const seed of seeds) {
          const currentShotEntry = nextShotsOverrides[shot.shotId] ?? {};
          const kfOverride = currentShotEntry.keyframes?.find((k) => k.id === seed.id);
          const view = buildStep4KeyframeViewSync({
            projectRoot,
            shot,
            kfSeed: seed,
            kfOverride,
            sheetExists,
            config,
            index,
            review,
            libraryItems,
            verifiedFileHashes,
            verifiedCandidates,
            structurePending,
          });
          if (view.syncState !== "auto") continue;
          const needsBaseUpdate = kfOverride?.storedBaseSha256 !== view.upstreamBaseSha256 || kfOverride?.syncMode !== "auto";
          const needsStructClear = kfOverride !== undefined && (kfOverride.leadText !== undefined || kfOverride.visualBody !== undefined);
          if (!needsBaseUpdate && !needsStructClear) continue;

          if (!shotSnapshotted) {
            await savePromptSnapshotUnlocked({
              projectRoot,
              step: "step4",
              shotId: shot.shotId,
              keyframeId: seed.id,
              entryBefore: overrides.shots[shot.shotId] ? structuredClone(overrides.shots[shot.shotId]!) : null,
            });
            shotSnapshotted = true;
          }

          const updatedKf: Step4KeyframeOverride = kfOverride
            ? { ...kfOverride }
            : {
                id: seed.id,
                no: seed.no,
                segmentNumber: seed.segmentNumber,
                moment: seed.moment,
              };
          delete updatedKf.leadText;
          delete updatedKf.visualBody;
          delete updatedKf.manualPrompt;
          delete updatedKf.promptSha256;
          delete updatedKf.manualUpdatedAt;
          updatedKf.syncMode = "auto";
          updatedKf.storedBaseSha256 = view.upstreamBaseSha256;

          const others = (currentShotEntry.keyframes ?? []).filter((item) => item.id !== seed.id);
          nextShotsOverrides[shot.shotId] = {
            ...currentShotEntry,
            keyframes: [...others, updatedKf].sort((a, b) => a.no.localeCompare(b.no)),
          };
          overridesDirty = true;
        }
      }
      if (overridesDirty) {
        await writeShotOverridesUnlocked(projectRoot, {
          version: 1,
          updatedAt: new Date().toISOString(),
          shots: nextShotsOverrides,
        });
      }
      const { touchedRelPaths: updatedRelPaths, summaryWarnings } = await refreshSummarySheetsAndBaselineUnlocked(projectRoot);
      return {
        updatedRelPaths,
        ...(summaryWarnings.length > 0 ? { summaryWarnings } : {}),
      };
    }

    for (const shot of targets) {
      const currentEntry = nextShotsOverrides[shot.shotId];
      const view = buildStep5ShotViewSync({
        projectRoot,
        shot,
        shotOverride: currentEntry,
        sheetExists,
        config,
        index,
        review,
        libraryItems,
        verifiedFileHashes,
        verifiedCandidates,
        structurePending,
      });
      if (view.syncState !== "auto") continue;
      const vid = currentEntry?.video;
      const needsBaseUpdate = vid?.storedBaseSha256 !== view.upstreamBaseSha256 || vid?.syncMode !== "auto";
      const needsStructClear =
        vid !== undefined
        && (vid.leadBinding !== undefined
          || vid.overviewTask !== undefined
          || vid.segmentLines !== undefined
          || vid.tailStyle !== undefined);
      if (!needsBaseUpdate && !needsStructClear) continue;

      await savePromptSnapshotUnlocked({
        projectRoot,
        step: "step5",
        shotId: shot.shotId,
        entryBefore: overrides.shots[shot.shotId] ? structuredClone(overrides.shots[shot.shotId]!) : null,
      });

      const updatedVideo: Step5VideoOverride = vid ? { ...vid } : {};
      delete updatedVideo.leadBinding;
      delete updatedVideo.overviewTask;
      delete updatedVideo.segmentLines;
      delete updatedVideo.tailStyle;
      delete updatedVideo.manualPrompt;
      delete updatedVideo.promptSha256;
      delete updatedVideo.manualUpdatedAt;
      updatedVideo.syncMode = "auto";
      updatedVideo.storedBaseSha256 = view.upstreamBaseSha256;

      nextShotsOverrides[shot.shotId] = {
        ...(currentEntry ?? {}),
        video: updatedVideo,
      };
      overridesDirty = true;
    }
    if (overridesDirty) {
      await writeShotOverridesUnlocked(projectRoot, {
        version: 1,
        updatedAt: new Date().toISOString(),
        shots: nextShotsOverrides,
      });
    }
    const { touchedRelPaths: updatedRelPaths, summaryWarnings } = await refreshSummarySheetsAndBaselineUnlocked(projectRoot);
    return {
      updatedRelPaths,
      ...(summaryWarnings.length > 0 ? { summaryWarnings } : {}),
    };
  });
}

export async function promoteCandidateAsset(
  projectRoot: string,
  input: z.infer<typeof promptPromoteCandidateInputSchema>,
): Promise<{ deduplicated: boolean; item: ReferenceViewItem; slot: PromptReferenceSlot }> {
  const parsedIdentity = parseMediaIdentityKey(input.identityKey);
  if (parsedIdentity === undefined) {
    throw new PromptWorkspaceError("invalid-identity", `identityKey 无法解析：${input.identityKey}`, 400);
  }
  const canonicalKey = mediaIdentityCanonicalKey(parsedIdentity);
  const index = await loadMaterialIndex(projectRoot);
  const record = index.canonicalRecords.get(canonicalKey);
  if (!record) {
    throw new PromptWorkspaceError("record-not-found", `素材记录不存在：${input.identityKey}`);
  }
  if (canonicalMediaObjectId(record.identity.objectId) !== canonicalMediaObjectId(input.shotId)) {
    throw new PromptWorkspaceError(
      "identity-shot-mismatch",
      `候选素材 ${input.identityKey} 不属于镜头 ${input.shotId}（实际属于 ${record.identity.objectId}）。`,
    );
  }
  const candidate = record.candidates.find((c) => c.version === input.version && c.candidate === input.candidate);
  if (!candidate) {
    throw new PromptWorkspaceError("candidate-not-found", `候选版本不存在：v${input.version}c${input.candidate}`);
  }
  let relFile: string;
  if (candidate.relativePath?.trim()) {
    relFile = candidate.relativePath.trim();
  } else {
    const probes: string[] = [];
    if (candidate.mediaDir) {
      probes.push(toPosix(path.posix.join(candidate.mediaDir, candidate.fileName)));
    }
    if (record.identity.mediaDir) {
      probes.push(toPosix(path.posix.join(record.identity.mediaDir, candidate.fileName)));
    }
    if (record.identity.category === "keyframe" || record.identity.category === "video") {
      const tree = await buildContentTree(projectRoot).catch(() => null);
      const shot = tree?.shots.find(
        (item) => canonicalMediaObjectId(item.shotId) === canonicalMediaObjectId(record.identity.objectId),
      );
      if (shot !== undefined) {
        probes.push(toPosix(path.posix.join(shotMediaDirRelPath(shot, record.identity.category), candidate.fileName)));
      }
    }
    probes.push(toPosix(path.posix.join(mediaOutputDirectory(record.identity), candidate.fileName)));
    let resolvedCandidate = probes[probes.length - 1]!;
    for (const probe of probes) {
      const check = await isSafeProjectFilePresent(projectRoot, probe);
      if (check.present) {
        resolvedCandidate = probe;
        break;
      }
    }
    relFile = resolvedCandidate;
  }
  const safeCheck = await isSafeProjectFilePresent(projectRoot, relFile);
  if (!safeCheck.present || safeCheck.absolutePath === undefined) {
    throw new PromptWorkspaceError("candidate-path-invalid", `候选素材路径缺失或越界：${relFile}`);
  }
  const realRoot = await realpath(projectRoot).catch(() => path.resolve(projectRoot));
  const realFile = await realpath(safeCheck.absolutePath);
  const relVerified = path.relative(realRoot, realFile);
  if (relVerified === ".." || relVerified.startsWith(`..${path.sep}`) || path.isAbsolute(relVerified)) {
    throw new PromptWorkspaceError("candidate-path-invalid", "候选素材真实路径超出项目目录边界。");
  }
  const stat = await lstat(realFile).catch(() => null);
  if (!stat || !stat.isFile() || stat.isSymbolicLink()) {
    throw new PromptWorkspaceError("media-file-missing", `找不到候选文件：${relFile}`);
  }

  const imported = await importReferenceAsset(projectRoot, {
    sourceFilePath: realFile,
    fileName: candidate.fileName,
    origin: "promoted_candidate",
    sourceNote: input.sourceNote ?? `${input.shotId} ${record.identity.purpose} 候选晋升`,
    intent: input.intent ?? (record.identity.category === "video" ? "composition" : "scene_mood"),
    strength: input.strength ?? "balanced",
    allowVideo: record.identity.category === "video",
  });
  if (!imported.ok) {
    throw new PromptWorkspaceError(imported.code, imported.message);
  }
  const slot: PromptReferenceSlot = {
    id: imported.item.id,
    referenceId: imported.item.id,
    path: imported.item.relativePath,
    sha256: imported.item.sha256,
    title: imported.item.creatorView.title || imported.item.fileName,
    intent: imported.item.intent ?? input.intent ?? "scene_mood",
    ...(imported.item.characterSubtype ? { characterSubtype: imported.item.characterSubtype } : {}),
    strength: imported.item.strength ?? input.strength ?? "balanced",
    ...(imported.item.realisticFaceNotice ? { realisticFaceNotice: true } : {}),
  };
  return { deduplicated: imported.deduplicated, item: imported.item, slot };
}

export interface ModelCatalogEntryView {
  key: string;
  name: string;
  vendor: string;
  modality: "image" | "video";
  labels: string[];
  featured: boolean;
  counts: number[];
  fixedCount?: boolean;
  ratioDefault?: string;
  ratios?: string[];
  resolutionDefault?: string;
  resolutions?: string[];
  supportedModes?: string[];
  settings: unknown;
  advancedSettings: unknown;
  modelSettings: unknown;
  properties: Record<string, unknown>;
  settingsRules: unknown[];
  imageRefMin?: number;
  imageRefMax?: number;
  videoRefMax?: number;
  audioRefMax?: number;
  description: string;
  pricing?: ModelPricingEntry;
}

export interface ModelCatalogPayload {
  imageModels: ModelCatalogEntryView[];
  videoModels: ModelCatalogEntryView[];
  totalCount: number;
  modeTypeLabels: Record<string, string>;
  pricingUpdatedAt: string;
  defaultImageModelKey: string;
  defaultVideoModelKey: string;
}

function serializeCatalogModel(model: CatalogModel): ModelCatalogEntryView {
  const pricing = getModelPricing(model.key);
  const raw = model as unknown as Record<string, unknown>;
  return {
    key: model.key,
    name: model.name,
    vendor: model.vendor,
    modality: model.modality,
    labels: [...(model.labels ?? [])],
    featured: Boolean(raw.featured),
    counts: [...(model.counts ?? [1])],
    ...(model.fixedCount !== undefined ? { fixedCount: model.fixedCount } : {}),
    ...(model.ratioDefault !== undefined ? { ratioDefault: model.ratioDefault } : {}),
    ...(model.ratios !== undefined ? { ratios: [...model.ratios] } : {}),
    ...(model.resolutionDefault !== undefined ? { resolutionDefault: model.resolutionDefault } : {}),
    ...(Array.isArray(model.resolution) ? { resolutions: [...model.resolution] } : {}),
    ...(model.supportedModes !== undefined ? { supportedModes: [...model.supportedModes] } : {}),
    settings: model.settings,
    advancedSettings: model.advancedSettings ?? [],
    modelSettings: model.modelSettings ?? [],
    properties: (model.properties ?? {}) as Record<string, unknown>,
    settingsRules: [...(model.settingsRules ?? [])],
    ...(model.modality === "image" ? { imageRefMin: model.imageRefMin, imageRefMax: model.imageRefMax } : {}),
    ...(typeof raw.videoRefMax === "number" ? { videoRefMax: raw.videoRefMax } : {}),
    ...(typeof raw.audioRefMax === "number" ? { audioRefMax: raw.audioRefMax } : {}),
    description:
      model.modality === "image"
        ? describeImageModel(model as ImageCatalogModel)
        : describeVideoModel(model as VideoCatalogModel),
    ...(pricing ? { pricing } : {}),
  };
}

export function getModelCatalogPayload(): ModelCatalogPayload {
  const imageModels = LIBTV_IMAGE_MODELS.map((m) => serializeCatalogModel(m));
  const videoModels = LIBTV_VIDEO_MODELS.map((m) => serializeCatalogModel(m));
  return {
    imageModels,
    videoModels,
    totalCount: imageModels.length + videoModels.length,
    modeTypeLabels: { ...MODE_TYPE_LABELS },
    pricingUpdatedAt: MODEL_PRICING_UPDATED_AT,
    defaultImageModelKey: DEFAULT_IMAGE_MODEL_KEY,
    defaultVideoModelKey: DEFAULT_VIDEO_MODEL_KEY,
  };
}

export async function resetShotPromptOverride(
  projectRoot: string,
  input: z.input<typeof resetShotOverrideInputSchema>,
): Promise<{
  shotId: string;
  step: "step4" | "step5" | "all";
  step4Shot?: Step4ShotWorkspaceView;
  step5Shot?: Step5ShotWorkspaceView;
  summaryWarnings?: string[];
}> {
  const parsed = resetShotOverrideInputSchema.parse(input);
  return withProjectWriteLock(projectRoot, async () => {
    const tree = await buildContentTree(projectRoot);
    const shot = tree.shots.find((item) => item.shotId === parsed.shotId);
    if (!shot) {
      throw new PromptWorkspaceError("shot-not-found", `找不到镜头 ${parsed.shotId}`, 404);
    }
    const store = await readShotOverridesStrict(projectRoot);
    const current = store.shots[parsed.shotId];
    let summaryWarnings: string[] = [];

    if (current) {
      await savePromptSnapshotUnlocked({
        projectRoot,
        step: parsed.step === "step5" ? "step5" : "step4",
        shotId: parsed.shotId,
        ...(parsed.keyframeId !== undefined ? { keyframeId: parsed.keyframeId } : {}),
        entryBefore: structuredClone(current),
      });

      const nextEntry: ShotPromptOverrideEntry = { ...current };
      if (parsed.step === "step4" || parsed.step === "all") {
        if (Array.isArray(nextEntry.keyframes)) {
          const cleanedKfs: Step4KeyframeOverride[] = [];
          for (const kf of nextEntry.keyframes) {
            if (parsed.keyframeId && kf.id !== parsed.keyframeId) {
              cleanedKfs.push(kf);
              continue;
            }
            const preserved: Step4KeyframeOverride = {
              id: kf.id,
              no: kf.no,
              segmentNumber: kf.segmentNumber,
              moment: kf.moment,
              syncMode: "auto",
            };
            cleanedKfs.push(preserved);
          }
          nextEntry.keyframes = cleanedKfs;
        }
      }
      if (parsed.step === "step5" || parsed.step === "all") {
        if (nextEntry.video !== undefined) {
          delete nextEntry.video;
        }
      }

      const nextShots = { ...store.shots };
      const hasMeaningfulEntry =
        Boolean(nextEntry.activeKeyframeId)
        || nextEntry.skipKeyframes === true
        || Boolean(nextEntry.deletedKeyframeIds?.length)
        || Boolean(nextEntry.keyframes?.length)
        || nextEntry.video !== undefined;
      if (hasMeaningfulEntry) {
        nextShots[parsed.shotId] = nextEntry;
      } else {
        delete nextShots[parsed.shotId];
      }

      await writeShotOverridesUnlocked(projectRoot, {
        version: 1,
        updatedAt: new Date().toISOString(),
        shots: nextShots,
      });
      const refreshed = await refreshSummarySheetsAndBaselineUnlocked(projectRoot);
      summaryWarnings = refreshed.summaryWarnings;
    }

    const [step4Ws, step5Ws] = await Promise.all([
      parsed.step === "step4" || parsed.step === "all" ? readStep4Workspace(projectRoot) : Promise.resolve(null),
      parsed.step === "step5" || parsed.step === "all" ? readStep5Workspace(projectRoot) : Promise.resolve(null),
    ]);
    const step4Shot = step4Ws?.shots.find((s) => s.shotId === parsed.shotId);
    const step5Shot = step5Ws?.shots.find((s) => s.shotId === parsed.shotId);
    return {
      shotId: parsed.shotId,
      step: parsed.step,
      ...(step4Shot ? { step4Shot } : {}),
      ...(step5Shot ? { step5Shot } : {}),
      ...(summaryWarnings.length > 0 ? { summaryWarnings } : {}),
    };
  });
}
