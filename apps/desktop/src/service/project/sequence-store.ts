// Step 6 顺序表 v2：.cranefilm/sequence.json（纯 schemaVersion: 2）+ 整表校验 + 双向时长重算 + 字幕防飘防叠。
// 口径（D18 拍板一 & v3 B3-C）：
// - 应用内部数据落点 <创作项目根>/.cranefilm/sequence.json，不读写 CLI 的 06_执行计划/00_粗剪顺序表.md；
// - 读取零写入纪律：打开项目 / GET / buildStaticPreview 绝不写盘或创建 .cranefilm/；
// - usages[] 以 usageId 标识实例（支持同镜闪回复用），支持 clipType（video / placeholder_still / intentional_still / missing_placeholder）
//   与 assets/library/drafts/ 自由视频引用；
// - subtitles[] 强制 absStart: null / absEnd: null，严格锚定 usageId 并夹紧 [0, dur]，彻底杜绝 0 秒飘字与尾部 0.2s 叠字；
// - availableDurationSnapshot 与物理视频时长双向比对：变长保留手动出点并提示，轻微变短夹紧并收紧字幕，严重变短红灯阻断而不静默归零。
import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import {
  buildContentTree,
  resolveContentMode,
  type ContentTree,
  type ContentTreeShot,
} from "cranefilm/lib/content-tree";
import { mediaDurationSeconds } from "cranefilm/lib/media-duration";
import { primaryMediaCandidate } from "cranefilm/lib/media-human-state";
import {
  assetLibraryDraftsDirectory,
  canonicalMediaObjectId,
  describeMediaFile,
  listMediaRecords,
  mediaIdentityCanonicalKey,
  videoPurpose,
  type MediaIdentity,
  type MediaRecord,
} from "cranefilm/lib/media-records";
import { readProjectConfig } from "cranefilm/lib/project-config";
import { roughCutShotKey } from "cranefilm/lib/roughcut";

import { SEQUENCE_FILE_NAME as AVW_SEQUENCE_FILE_NAME, avwDirPath, sequencePath } from "../persist/avw-paths.js";
import { SUPPORTED_AUDIO_EXTENSIONS, probeAudioFile } from "../export/audio-probe.js";
import { verifyNoSymlinkInsideRoot } from "../references/safe-media-ref.js";
import { atomicWriteFile } from "./atomic-write.js";
import { pathExists } from "./open-project.js";
import { withProjectWriteLock } from "./project-write-lock.js";
import { candidateFileInfo } from "./read-model.js";
import { deriveMediaReviewState, type MediaReviewReason } from "./media-review-state.js";
import { candidateNeedsStructureRecheck, loadPendingStructureRechecks, type StructurePendingMap } from "./structure-recheck.js";
import { readMediaReviewStore, type MediaReviewRead } from "../persist/media-review-store.js";

/** 顺序表文件名（与 tasks.jsonl、session-events.jsonl 同住 .cranefilm/ 目录）。 */
export const SEQUENCE_FILE_NAME = AVW_SEQUENCE_FILE_NAME;

export const DEFAULT_SEQUENCE_FPS = 24;
export const DEFAULT_ASPECT_RATIO = "16:9";
export const MIN_CLIP_DURATION_SECONDS = 0.2;
export const DEFAULT_STILL_DURATION_SECONDS = 3;
export const MAX_AUDIO_SECONDS = 86_400;

/** 顺序表文件在创作项目内的绝对路径。 */
export function sequenceFilePath(projectRoot: string): string {
  return sequencePath(projectRoot);
}

export type SequenceClipType = "video" | "placeholder_still" | "intentional_still" | "missing_placeholder";
export type SequenceFitMode = "contain" | "cover";
export type SubtitleObsoleteReason = "deleted-clip" | "trimmed-too-short" | "split-orphaned" | "manual";

export interface SequenceUsageStored {
  order: number;
  usageId: string;
  shotId: string;
  storyboardIds: string[];
  clipType: SequenceClipType;
  /** assets/library/drafts/... 安全 POSIX 相对路径（自由台视频/备用成片）。 */
  draftRelativePath?: string;
  /** 裁切入点（秒，按项目 fps 量化）；缺省视为 0（从头）。 */
  trimStartSeconds?: number;
  /** 裁切出点（秒，按项目 fps 量化）；缺省视为到片尾或静图默认时长。 */
  trimEndSeconds?: number;
  /** 上次保存时物理视频总时长快照（秒），用于换片后双向重算检测。 */
  availableDurationSnapshot?: number | null;
  audioEnabled?: boolean;
  audioVolume?: number;
  fitModeOverride?: SequenceFitMode;
  note?: string;
}

export interface SequenceSubtitleStored {
  id: string;
  primaryText: string;
  secondaryText: string;
  speaker: string;
  anchorUsageId: string | null;
  offsetStart: number;
  offsetEnd: number;
  /** 彻底根治 0 秒飘字：持久化恒为 null，显示与导出绝对时间一律从 anchorUsageId 实时推导。 */
  absStart: null;
  absEnd: null;
  staleScript?: boolean;
  obsoleteReason?: SubtitleObsoleteReason;
}

export type AudioTrackKind = "dubbing" | "bgm" | "sfx";

export interface AudioTrackExtensionItemStored {
  id: string;
  kind: AudioTrackKind;
  relativePath?: string;
  startSeconds: number;
  endSeconds?: number;
  trimStartSeconds?: number;
  sourceDurationSeconds?: number;
  volume?: number;
  muted?: boolean;
  fadeInSeconds?: number;
  fadeOutSeconds?: number;
  loop?: boolean;
  label?: string;
}

export interface AudioTracksExtensionStored {
  tracks: AudioTrackExtensionItemStored[];
}

/** 落盘的顺序表 v2 整体形状（纯 schemaVersion: 2）。 */
export interface SequenceTableStored {
  schemaVersion: 2;
  updatedAt: string;
  usages: SequenceUsageStored[];
  subtitles: SequenceSubtitleStored[];
  audioTracksExtension: AudioTracksExtensionStored;
}

/** 将秒数按项目帧率量化到整数帧。 */
export function quantizeSecondsToFps(seconds: number, fps = DEFAULT_SEQUENCE_FPS): number {
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : DEFAULT_SEQUENCE_FPS;
  return Number((Math.round(seconds * safeFps) / safeFps).toFixed(6));
}

/** 校验自由视频相对路径必须安全落在 assets/library/drafts/ 下且无越界成分。 */
export function isSafeDraftRelativePath(relPath: string): boolean {
  if (typeof relPath !== "string" || relPath.length === 0 || relPath.includes("\\") || relPath.includes("\0")) return false;
  if (relPath.startsWith("/") || /^[A-Za-z]:/u.test(relPath)) return false;
  const segments = relPath.split("/");
  if (segments.some((seg) => seg.length === 0 || seg === "." || seg === "..")) return false;
  const prefix = assetLibraryDraftsDirectory.replace(/\\/gu, "/");
  return relPath.startsWith(`${prefix}/`) && segments.length >= 4;
}

const AUDIO_PATH_CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;

/**
 * 校验音轨引用相对路径（POSIX 相对路径）：
 * - 拒绝 `..`、`.`、反斜杠 `\`、空字节、控制字符、盘符、冒号、前导/尾随 `/`、隐藏段（以 `.` 开头）与尾部空格/点；
 * - 强制受支持的音频扩展名白名单（.mp3 / .wav / .m4a / .aac / .ogg / .flac）。
 */
export function isSafeAudioRelativePath(relPath: string): boolean {
  if (typeof relPath !== "string" || relPath.length === 0 || relPath.length > 400) return false;
  if (AUDIO_PATH_CONTROL_CHAR_PATTERN.test(relPath) || relPath.includes("\\") || relPath.includes("\0")) return false;
  if (relPath.startsWith("/") || relPath.endsWith("/") || /^[A-Za-z]:/u.test(relPath)) return false;
  const segments = relPath.split("/");
  if (segments.length < 1) return false;
  for (const seg of segments) {
    if (
      seg.length === 0 ||
      seg === "." ||
      seg === ".." ||
      seg.startsWith(".") ||
      seg.includes(":") ||
      /[ .]$/u.test(seg)
    ) {
      return false;
    }
  }
  const ext = path.posix.extname(segments[segments.length - 1]!).toLowerCase();
  return SUPPORTED_AUDIO_EXTENSIONS.has(ext);
}

export function isFreeDraftShotId(shotId: string): boolean {
  return shotId === "__draft__" || shotId.startsWith("draft:");
}

/**
 * D1-03: 统一将顺序表中的中文人读镜头编号（如 `镜头-001` / `镜头-1` / `镜头 001a`）与短写英文编号
 * 规范化为内容树内部编号（如 `shot-001` / `shot-001a`）；自由素材草稿 ID 原样保留。
 */
export function normalizeSequenceShotId(rawShotId: string): string {
  const trimmed = rawShotId.trim();
  if (isFreeDraftShotId(trimmed)) return trimmed;
  const cnMatched = trimmed.match(/^镜头[-\s_]*(\d+)([a-z]?)$/iu);
  if (cnMatched) {
    return `shot-${cnMatched[1]!.padStart(3, "0")}${(cnMatched[2] ?? "").toLowerCase()}`;
  }
  const enMatched = trimmed.match(/^shot[-\s_]*(\d+)([a-z]?)$/iu);
  if (enMatched) {
    return `shot-${enMatched[1]!.padStart(3, "0")}${(enMatched[2] ?? "").toLowerCase()}`;
  }
  return canonicalMediaObjectId(trimmed);
}

/**
 * D1-03: 统一将顺序表中的中文人读分镜编号（如 `分镜-01` / `分镜-1` / `分镜 01`）规范化为 `storyboard-01`。
 */
export function normalizeSequenceStoryboardId(rawStoryboardId: string): string {
  const trimmed = rawStoryboardId.trim();
  const matched = trimmed.match(/^(?:分镜|storyboard)[-\s_]*(\d+)([a-z]?)$/iu);
  if (matched) {
    return `storyboard-${matched[1]!.padStart(2, "0")}${(matched[2] ?? "").toLowerCase()}`;
  }
  return trimmed;
}

function normalizeStoredUsageIds(usage: SequenceUsageStored): SequenceUsageStored {
  const normalizedShotId = normalizeSequenceShotId(usage.shotId);
  const normalizedStoryboards = usage.storyboardIds.map(normalizeSequenceStoryboardId);
  if (
    normalizedShotId === usage.shotId
    && normalizedStoryboards.every((id, idx) => id === usage.storyboardIds[idx])
  ) {
    return usage;
  }
  return {
    ...usage,
    shotId: normalizedShotId,
    storyboardIds: normalizedStoryboards,
  };
}

/**
 * 规范化正式顺序表内容，排除 updatedAt、实时素材联动与 availableDurationSnapshot，
 * 只保留影响粗剪版本语义的确认事实。
 */
export function sequenceFingerprintOf(table: SequenceTableStored | null): string | null {
  if (table === null) return null;
  const canonical = {
    schemaVersion: table.schemaVersion,
    usages: table.usages.map((usage, index) => ({
      order: index + 1,
      usageId: usage.usageId,
      shotId: normalizeSequenceShotId(usage.shotId),
      storyboardIds: usage.storyboardIds.map(normalizeSequenceStoryboardId),
      clipType: usage.clipType,
      draftRelativePath: usage.draftRelativePath ?? null,
      trimStartSeconds: usage.trimStartSeconds ?? 0,
      trimEndSeconds: usage.trimEndSeconds ?? null,
      audioEnabled: usage.audioEnabled ?? true,
      audioVolume: usage.audioVolume ?? 1,
      fitModeOverride: usage.fitModeOverride ?? null,
      note: usage.note ?? null,
    })),
    subtitles: table.subtitles.map((sub) => ({
      id: sub.id,
      primaryText: sub.primaryText,
      secondaryText: sub.secondaryText,
      speaker: sub.speaker,
      anchorUsageId: sub.anchorUsageId,
      offsetStart: sub.offsetStart,
      offsetEnd: sub.offsetEnd,
      absStart: null,
      absEnd: null,
      staleScript: sub.staleScript ?? false,
      obsoleteReason: sub.obsoleteReason ?? null,
    })),
    audioTracksExtension: {
      tracks: table.audioTracksExtension.tracks.map((track) => ({
        id: track.id,
        kind: track.kind,
        relativePath: track.relativePath ?? null,
        startSeconds: track.startSeconds,
        endSeconds: track.endSeconds ?? null,
        trimStartSeconds: track.trimStartSeconds ?? 0,
        volume: track.volume ?? 1,
        muted: track.muted ?? false,
        fadeInSeconds: track.fadeInSeconds ?? 0,
        fadeOutSeconds: track.fadeOutSeconds ?? 0,
        loop: track.loop ?? false,
        label: track.label ?? null,
      })),
    },
  };
  return createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex");
}

const clipTypeSchema = z.enum(["video", "placeholder_still", "intentional_still", "missing_placeholder"]);
const fitModeSchema = z.enum(["contain", "cover"]);
const obsoleteReasonSchema = z.enum(["deleted-clip", "trimmed-too-short", "split-orphaned", "manual"]);

/** 片段实例编号（usageId）严格字符白名单：仅允许 1–120 位 ASCII 字母、数字、下划线与连字符，杜绝路径穿越与 FFmpeg concat 注入。 */
export const USAGE_ID_PATTERN = /^[a-zA-Z0-9_-]{1,120}$/u;

export function isSafeUsageId(value: string): boolean {
  return USAGE_ID_PATTERN.test(value);
}

export const sequenceUsageInputSchema = z
  .object({
    usageId: z
      .string()
      .min(1, "usageId 不能为空")
      .max(120, "usageId 长度不能超过 120")
      .regex(USAGE_ID_PATTERN, "usageId 仅允许英文字母、数字、下划线与连字符")
      .optional(),
    shotId: z.string().min(1, "shotId 不能为空"),
    storyboardIds: z.array(z.string().min(1, "storyboardIds 内不能有空元素")).max(50),
    clipType: clipTypeSchema.optional(),
    draftRelativePath: z.string().min(1).max(400).optional(),
    trimStartSeconds: z.number().min(0, "trimStartSeconds 不能为负").optional(),
    trimEndSeconds: z.number().min(0, "trimEndSeconds 不能为负").optional(),
    availableDurationSnapshot: z.number().positive().nullable().optional(),
    audioEnabled: z.boolean().optional(),
    audioVolume: z.number().min(0).max(2).optional(),
    fitModeOverride: fitModeSchema.optional(),
    note: z.string().max(1000).optional(),
  })
  .strict();

export const sequenceSubtitleInputSchema = z
  .object({
    id: z.string().min(1, "字幕 id 不能为空").max(120),
    primaryText: z.string().max(1000),
    secondaryText: z.string().max(1000).default(""),
    speaker: z.string().max(120).default(""),
    anchorUsageId: z
      .string()
      .min(1, "anchorUsageId 不能为空")
      .max(120, "anchorUsageId 长度不能超过 120")
      .regex(USAGE_ID_PATTERN, "anchorUsageId 仅允许英文字母、数字、下划线与连字符")
      .nullable(),
    offsetStart: z.number().min(0),
    offsetEnd: z.number().min(0),
    absStart: z.null().optional(),
    absEnd: z.null().optional(),
    staleScript: z.boolean().optional(),
    obsoleteReason: obsoleteReasonSchema.optional(),
  })
  .strict();

export const audioTrackExtensionItemSchema = z
  .object({
    id: z
      .string()
      .min(1, "音频片段 id 不能为空")
      .max(120, "音频片段 id 长度不能超过 120")
      .regex(USAGE_ID_PATTERN, "音频片段 id 仅允许英文字母、数字、下划线与连字符"),
    kind: z.enum(["dubbing", "bgm", "sfx"]),
    relativePath: z
      .string()
      .min(1)
      .max(400)
      .refine(isSafeAudioRelativePath, "音频相对路径不合法，禁止路径穿越、绝对路径或非受支持音频格式")
      .optional(),
    startSeconds: z.number().finite().min(0, "startSeconds 不能为负").max(MAX_AUDIO_SECONDS, `startSeconds 不能超过 ${MAX_AUDIO_SECONDS} 秒`),
    endSeconds: z.number().finite().min(0, "endSeconds 不能为负").max(MAX_AUDIO_SECONDS, `endSeconds 不能超过 ${MAX_AUDIO_SECONDS} 秒`).optional(),
    trimStartSeconds: z.number().finite().min(0, "trimStartSeconds 不能为负").max(MAX_AUDIO_SECONDS, `trimStartSeconds 不能超过 ${MAX_AUDIO_SECONDS} 秒`).optional(),
    sourceDurationSeconds: z.number().finite().positive("sourceDurationSeconds 必须大于 0").max(MAX_AUDIO_SECONDS, `sourceDurationSeconds 不能超过 ${MAX_AUDIO_SECONDS} 秒`).optional(),
    volume: z.number().finite().min(0).max(2).optional(),
    muted: z.boolean().optional(),
    fadeInSeconds: z.number().finite().min(0).max(30).optional(),
    fadeOutSeconds: z.number().finite().min(0).max(30).optional(),
    loop: z.boolean().optional(),
    label: z.string().max(200).optional(),
  })
  .strict()
  .refine(
    (track) => track.endSeconds === undefined || track.endSeconds >= track.startSeconds,
    { message: "音频片段 endSeconds 不能早于 startSeconds" },
  );

export const audioTracksExtensionSchema = z
  .object({
    tracks: z.array(audioTrackExtensionItemSchema).max(100),
  })
  .strict();

const legacySegmentInputSchema = z
  .object({
    shotId: z.string().min(1, "shotId 不能为空"),
    storyboardIds: z.array(z.string().min(1, "storyboardIds 内不能有空元素")).max(50),
    trimStartSeconds: z.number().min(0, "trimStartSeconds 不能为负").optional(),
    trimEndSeconds: z.number().min(0, "trimEndSeconds 不能为负").optional(),
  })
  .strict();

const v2PutInputSchema = z
  .object({
    schemaVersion: z.literal(2).optional(),
    usages: z.array(sequenceUsageInputSchema).max(500),
    subtitles: z.array(sequenceSubtitleInputSchema).max(2000).optional(),
    audioTracksExtension: audioTracksExtensionSchema.optional(),
  })
  .strict();

const legacyPutInputSchema = z
  .object({
    segments: z.array(legacySegmentInputSchema).max(500),
  })
  .strict();

/** PUT /api/sequence 的入参 schema（支持纯 v2 usages/subtitles，同时向内兼容既有 tests 的 segments 简写）。 */
export const sequencePutInputSchema = z.union([v2PutInputSchema, legacyPutInputSchema]);

export type SequenceUsageInput = z.infer<typeof sequenceUsageInputSchema>;
export type SequenceSubtitleInput = z.infer<typeof sequenceSubtitleInputSchema>;
export type SequencePutInput = z.infer<typeof sequencePutInputSchema>;

/** 单个片段当前选用视频的实时派生状态（不落盘）。 */
export interface SequenceSelectionInfo {
  /** accepted=已审可用；unreviewed=未审试用（不改审核状态）；missing=缺素材（无记录/无选中/已审不可用/文件缺失）。 */
  status: "accepted" | "unreviewed" | "missing";
  identity: { category: "video"; objectId: string; purpose: string } | null;
  fileName: string | null;
  version: number | null;
  candidate: number | null;
  reviewStatus: string | null;
  fileExists: boolean;
  /** 源物理视频总时长（秒）；文件缺失或探测失败为 null。 */
  durationSeconds: number | null;
  /** 源文件的项目内绝对路径；无文件为 null。 */
  absolutePath: string | null;
  /** 裁切后有效时长（秒）；不可计算或严重过短阻断为 null。 */
  effectiveSeconds: number | null;
  currentSha256?: string;
  reviewReason?: MediaReviewReason;
  isDraftAsset?: boolean;
}

export interface SequenceStillImageInfo {
  status: "available" | "missing";
  fileName: string | null;
  absolutePath: string | null;
  selectionStatus: "accepted" | "unreviewed" | "missing";
}

export interface SequenceRecalculationAlert {
  usageId: string;
  shotId: string;
  kind: "lengthened" | "slightly-shortened" | "shortened-within-trim" | "severely-shortened";
  severity: "info" | "warning" | "error";
  oldDuration: number;
  newDuration: number;
  effectiveTrimStart: number;
  effectiveTrimEnd: number | null;
  preservedManualOutPoint: boolean;
  clampedSubtitlesCount: number;
  message: string;
}

/** 片段视图行：同时兼容既有的 SequenceSegmentView 字段与 v2 usages 扩展字段。 */
export interface SequenceSegmentView {
  order: number;
  usageId: string;
  shotId: string;
  shotKey: string | null;
  sceneId: string | null;
  groupId: string | null;
  shotExists: boolean;
  storyboardIds: string[];
  storyboardNames: string[];
  clipType: SequenceClipType;
  draftRelativePath: string | null;
  trimStartSeconds: number;
  trimEndSeconds: number | null;
  availableDurationSnapshot: number | null;
  audioEnabled: boolean;
  audioVolume: number;
  fitModeOverride: SequenceFitMode | null;
  note: string | null;
  stillImage: SequenceStillImageInfo;
  selection: SequenceSelectionInfo;
  recalculation: SequenceRecalculationAlert | null;
  recalculationBlocked: boolean;
}

export interface SequenceSubtitleView extends SequenceSubtitleStored {
  /** 实时派生在全局成片时间线上的起点（秒）；被标废或当前未锚定在可用片段上时恒为 null，绝不退化成 0。 */
  resolvedAbsStart: number | null;
  /** 实时派生在全局成片时间线上的终点（秒）；严禁超过锚定片段终点或叠出 0.2s。 */
  resolvedAbsEnd: number | null;
  clampedByRecalc?: boolean;
}

export type SequenceAudioTrackAvailability = "ready" | "missing" | "unreadable" | "unbound";

export interface SequenceAudioTrackView {
  id: string;
  kind: AudioTrackKind;
  label: string;
  relativePath: string | null;
  /** 项目内经符号链接校验的真实绝对路径；不存在或越界时为 null。 */
  absolutePath: string | null;
  extension: string | null;
  availability: SequenceAudioTrackAvailability;
  fileExists: boolean;
  startSeconds: number;
  /** 时间线结束点（显式设置或按源时长推导）；无法确定时为 null。 */
  endSeconds: number | null;
  hasExplicitEnd: boolean;
  trimStartSeconds: number;
  sourceDurationSeconds: number | null;
  effectiveDurationSeconds: number | null;
  volume: number;
  muted: boolean;
  fadeInSeconds: number;
  fadeOutSeconds: number;
  loop: boolean;
  issueMessage: string | null;
}

export interface SequenceTableView {
  fileExists: boolean;
  /** 保持现有外壳与 TaskManager 接口的类型兼容值。 */
  version: 1;
  schemaVersion: 2;
  fps: number;
  aspectRatio: string;
  sequenceFingerprint: string | null;
  warnings?: string[];
  updatedAt: string | null;
  /** 与 usages 等价，兼容既有片段视图读写方。 */
  segments: SequenceSegmentView[];
  usages: SequenceSegmentView[];
  subtitles: SequenceSubtitleView[];
  obsoleteSubtitles: SequenceSubtitleView[];
  audioTracksExtension: AudioTracksExtensionStored;
  /** 各音轨实时解析视图（文件存在性、探测时长与有效区间，只读派生不落盘）。 */
  audioTracks?: SequenceAudioTrackView[];
  recalculationAlerts: SequenceRecalculationAlert[];
}

export type SequenceStoreError = { code: string; message: string };
export type SequenceStoreResult =
  | { ok: true; view: SequenceTableView; beforeRaw?: string | null; afterRaw?: string; existedBefore?: boolean }
  | { ok: false; error: SequenceStoreError };

const storedTableV2Schema = z
  .object({
    schemaVersion: z.literal(2),
    updatedAt: z.string(),
    usages: z.array(
      z
        .object({
          order: z.number(),
          usageId: z.string().regex(USAGE_ID_PATTERN),
          shotId: z.string().min(1),
          storyboardIds: z.array(z.string()),
          clipType: clipTypeSchema,
          draftRelativePath: z.string().optional(),
          trimStartSeconds: z.number().min(0).optional(),
          trimEndSeconds: z.number().min(0).optional(),
          availableDurationSnapshot: z.number().nullable().optional(),
          audioEnabled: z.boolean().optional(),
          audioVolume: z.number().min(0).max(2).optional(),
          fitModeOverride: fitModeSchema.optional(),
          note: z.string().optional(),
        })
        .strict(),
    ),
    subtitles: z.array(
      z
        .object({
          id: z.string().min(1),
          primaryText: z.string(),
          secondaryText: z.string(),
          speaker: z.string(),
          anchorUsageId: z.string().regex(USAGE_ID_PATTERN).nullable(),
          offsetStart: z.number().min(0),
          offsetEnd: z.number().min(0),
          absStart: z.null(),
          absEnd: z.null(),
          staleScript: z.boolean().optional(),
          obsoleteReason: obsoleteReasonSchema.optional(),
        })
        .strict(),
    ),
    audioTracksExtension: audioTracksExtensionSchema,
  })
  .strict();

/** 读取顺序表 v2 文件；不存在视为空表（零写入纪律：读取绝不创建文件）。 */
export async function readSequenceTable(
  projectRoot: string,
): Promise<{ status: "missing" | "ok" | "invalid"; table: SequenceTableStored | null }> {
  const filePath = sequenceFilePath(projectRoot);
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return { status: "missing", table: null };
    }
    return { status: "invalid", table: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: "invalid", table: null };
  }
  const guarded = storedTableV2Schema.safeParse(parsed);
  if (!guarded.success) return { status: "invalid", table: null };
  return {
    status: "ok",
    table: {
      ...guarded.data,
      usages: guarded.data.usages.map(normalizeStoredUsageIds),
    },
  };
}

function normalizeProjectAspectRatio(raw: unknown): string {
  if (typeof raw !== "string") return DEFAULT_ASPECT_RATIO;
  const trimmed = raw.trim();
  const matched = trimmed.match(/^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/u);
  if (!matched) return DEFAULT_ASPECT_RATIO;
  const w = Number(matched[1]);
  const h = Number(matched[2]);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return DEFAULT_ASPECT_RATIO;
  return `${matched[1]}:${matched[2]}`;
}

async function resolveProjectFpsAndAspect(projectRoot: string): Promise<{ fps: number; aspectRatio: string }> {
  try {
    const configResult = await readProjectConfig(projectRoot);
    const fps = configResult.config?.fps ?? DEFAULT_SEQUENCE_FPS;
    const aspectRatio = normalizeProjectAspectRatio(configResult.config?.aspect_ratio);
    return {
      fps: Number.isFinite(fps) && fps > 0 ? fps : DEFAULT_SEQUENCE_FPS,
      aspectRatio,
    };
  } catch {
    return { fps: DEFAULT_SEQUENCE_FPS, aspectRatio: DEFAULT_ASPECT_RATIO };
  }
}

async function insideProjectDir(allowedBase: string, targetFile: string): Promise<string | null> {
  try {
    const base = await realpath(allowedBase);
    const actual = await realpath(targetFile);
    const relative = path.relative(base, actual);
    return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ? null : actual;
  } catch {
    return null;
  }
}

async function stillImageOfShot(
  records: Map<string, MediaRecord>,
  shot: ContentTreeShot | undefined,
  storyboardIds: string[],
  projectRoot: string,
  review: MediaReviewRead,
  structurePending: StructurePendingMap,
): Promise<SequenceStillImageInfo> {
  const fallbackMissing: SequenceStillImageInfo = {
    status: "missing",
    fileName: null,
    absolutePath: null,
    selectionStatus: "missing",
  };
  if (shot === undefined) return fallbackMissing;
  const normalizedStoryboardIds = storyboardIds.map(normalizeSequenceStoryboardId);
  const targetBoards = shot.storyboards.filter(
    (item) =>
      normalizedStoryboardIds.length === 0
      || normalizedStoryboardIds.includes(normalizeSequenceStoryboardId(item.document.storyboardId)),
  );
  const keyframeIds = [...new Set(targetBoards.flatMap((item) => item.document.keyframes.map((k) => k.id)))];
  if (keyframeIds.length === 0) keyframeIds.push("keyframe-01");
  for (const keyframe of keyframeIds) {
    const identityKey = mediaIdentityCanonicalKey({
      category: "keyframe",
      objectId: shot.shotId,
      purpose: keyframe.replace(/^keyframe-/u, "关键帧-"),
    });
    const record = records.get(identityKey);
    const candidate = record === undefined ? undefined : primaryMediaCandidate(record);
    if (record === undefined || candidate === undefined || candidate.reviewStatus === "rejected") continue;
    const info = await candidateFileInfo(projectRoot, record, candidate);
    if (info.absolutePath === undefined) continue;
    const verified = await insideProjectDir(projectRoot, info.absolutePath);
    if (verified === null) continue;
    const state = deriveMediaReviewState({
      record,
      candidate,
      currentSha256: info.sha256,
      review,
      structurePending: candidateNeedsStructureRecheck(structurePending, record, candidate),
    });
    return {
      status: "available",
      fileName: candidate.fileName,
      absolutePath: verified,
      selectionStatus: state.humanState === "accepted" ? "accepted" : "unreviewed",
    };
  }
  return fallbackMissing;
}

/** 读时或保存前对单个 usage 的视频来源、时长变化重算做出只读计算。 */
async function evaluateUsageSelection(
  usage: SequenceUsageStored,
  records: Map<string, MediaRecord>,
  projectRoot: string,
  review: MediaReviewRead,
  structurePending: StructurePendingMap,
  fps: number,
): Promise<{ selection: SequenceSelectionInfo; effectiveTrimEnd: number | null; alert: SequenceRecalculationAlert | null; blocked: boolean }> {
  const trimStart = usage.trimStartSeconds ?? 0;
  const trimEnd = usage.trimEndSeconds ?? null;

  if (usage.clipType === "placeholder_still" || usage.clipType === "intentional_still") {
    const explicit = trimEnd !== null ? Math.max(0, trimEnd - trimStart) : DEFAULT_STILL_DURATION_SECONDS;
    return {
      selection: {
        status: "missing",
        identity: null,
        fileName: null,
        version: null,
        candidate: null,
        reviewStatus: null,
        fileExists: false,
        durationSeconds: null,
        absolutePath: null,
        effectiveSeconds: explicit >= MIN_CLIP_DURATION_SECONDS ? quantizeSecondsToFps(explicit, fps) : null,
      },
      effectiveTrimEnd: trimEnd ?? quantizeSecondsToFps(trimStart + DEFAULT_STILL_DURATION_SECONDS, fps),
      alert: null,
      blocked: false,
    };
  }

  if (usage.clipType === "missing_placeholder") {
    const explicit = trimEnd !== null ? Math.max(0, trimEnd - trimStart) : 2;
    return {
      selection: {
        status: "missing",
        identity: null,
        fileName: null,
        version: null,
        candidate: null,
        reviewStatus: null,
        fileExists: false,
        durationSeconds: null,
        absolutePath: null,
        effectiveSeconds: explicit >= MIN_CLIP_DURATION_SECONDS ? quantizeSecondsToFps(explicit, fps) : null,
      },
      effectiveTrimEnd: trimEnd,
      alert: null,
      blocked: false,
    };
  }

  const missingBase: SequenceSelectionInfo = {
    status: "missing",
    identity: null,
    fileName: null,
    version: null,
    candidate: null,
    reviewStatus: null,
    fileExists: false,
    durationSeconds: null,
    absolutePath: null,
    effectiveSeconds: null,
  };

  let absolutePath: string | null = null;
  let fileName: string | null = null;
  let version: number | null = null;
  let candidateNo: number | null = null;
  let reviewStatus: string | null = null;
  let selectionStatus: "accepted" | "unreviewed" | "missing" = "missing";
  let identityOut: { category: "video"; objectId: string; purpose: string } | null = null;
  let sha256: string | undefined;
  let reviewReason: MediaReviewReason | undefined;
  let isDraftAsset = false;

  if (usage.draftRelativePath !== undefined && isSafeDraftRelativePath(usage.draftRelativePath)) {
    isDraftAsset = true;
    const candidatePath = path.resolve(projectRoot, usage.draftRelativePath);
    const verified = await insideProjectDir(path.join(projectRoot, assetLibraryDraftsDirectory), candidatePath);
    if (verified !== null) {
      absolutePath = verified;
      fileName = path.posix.basename(usage.draftRelativePath);
      const described = await describeMediaFile(verified).catch(() => null);
      sha256 = described?.sha256;
      selectionStatus = "accepted";
      reviewStatus = "accepted";
    }
  } else {
    const record = records.get(mediaIdentityCanonicalKey({ category: "video", objectId: usage.shotId, purpose: videoPurpose }));
    if (record === undefined) return { selection: missingBase, effectiveTrimEnd: trimEnd, alert: null, blocked: false };
    const candidate = primaryMediaCandidate(record);
    if (candidate === undefined || candidate.reviewStatus === "rejected") {
      return { selection: missingBase, effectiveTrimEnd: trimEnd, alert: null, blocked: false };
    }
    const identity: MediaIdentity = record.identity;
    const info = await candidateFileInfo(projectRoot, record, candidate);
    const state = deriveMediaReviewState({
      record,
      candidate,
      currentSha256: info.sha256,
      review,
      structurePending: candidateNeedsStructureRecheck(structurePending, record, candidate),
    });
    fileName = candidate.fileName;
    version = candidate.version;
    candidateNo = candidate.candidate;
    reviewStatus = candidate.reviewStatus;
    identityOut = { category: "video", objectId: identity.objectId, purpose: identity.purpose };
    sha256 = info.sha256;
    reviewReason = state.reviewReason;
    if (info.absolutePath !== undefined) {
      absolutePath = info.absolutePath;
      selectionStatus = state.humanState === "accepted" ? "accepted" : "unreviewed";
    }
  }

  const fileExists = absolutePath !== null;
  const duration = fileExists ? (mediaDurationSeconds(absolutePath!) ?? null) : null;

  let alert: SequenceRecalculationAlert | null = null;
  let blocked = false;
  let resolvedEnd = trimEnd;

  const snap = usage.availableDurationSnapshot ?? null;
  if (duration !== null) {
    const remaining = duration - trimStart;
    if (remaining + 1e-6 < MIN_CLIP_DURATION_SECONDS) {
      // 严重变短：绝不静默归零，红灯阻断等待人工处置。
      blocked = true;
      alert = {
        usageId: usage.usageId,
        shotId: usage.shotId,
        kind: "severely-shortened",
        severity: "error",
        oldDuration: snap ?? trimEnd ?? trimStart,
        newDuration: duration,
        effectiveTrimStart: trimStart,
        effectiveTrimEnd: trimEnd,
        preservedManualOutPoint: false,
        clampedSubtitlesCount: 0,
        message: `素材有效长度不足（可用 ${duration.toFixed(2)}s ≤ 入点 ${trimStart.toFixed(2)}s + 0.2s），原裁切窗口无法容纳；请调整入出点或更换素材。`,
      };
    } else if (snap !== null && duration > snap + 0.04) {
      alert = {
        usageId: usage.usageId,
        shotId: usage.shotId,
        kind: "lengthened",
        severity: "info",
        oldDuration: snap,
        newDuration: duration,
        effectiveTrimStart: trimStart,
        effectiveTrimEnd: trimEnd,
        preservedManualOutPoint: trimEnd !== null,
        clampedSubtitlesCount: 0,
        message: trimEnd !== null
          ? `素材变长（${snap.toFixed(2)}s → ${duration.toFixed(2)}s），已保留手动出点 ${trimEnd.toFixed(2)}s；如需延长可拖动出点。`
          : `素材变长（${snap.toFixed(2)}s → ${duration.toFixed(2)}s），未设手动出点，已延展至新片尾。`,
      };
    } else if ((snap !== null && duration < snap - 0.04) || (trimEnd !== null && trimEnd > duration + 0.04)) {
      const targetOut = trimEnd ?? snap ?? duration;
      if (targetOut > duration) {
        resolvedEnd = quantizeSecondsToFps(duration, fps);
        alert = {
          usageId: usage.usageId,
          shotId: usage.shotId,
          kind: "slightly-shortened",
          severity: "warning",
          oldDuration: snap ?? targetOut,
          newDuration: duration,
          effectiveTrimStart: trimStart,
          effectiveTrimEnd: resolvedEnd,
          preservedManualOutPoint: false,
          clampedSubtitlesCount: 0,
          message: `素材略微变短（${(snap ?? targetOut).toFixed(2)}s → ${duration.toFixed(2)}s），出点已夹紧至 ${resolvedEnd.toFixed(2)}s 并同步收紧字幕。`,
        };
      } else if (snap !== null) {
        alert = {
          usageId: usage.usageId,
          shotId: usage.shotId,
          kind: "shortened-within-trim",
          severity: "info",
          oldDuration: snap,
          newDuration: duration,
          effectiveTrimStart: trimStart,
          effectiveTrimEnd: trimEnd,
          preservedManualOutPoint: true,
          clampedSubtitlesCount: 0,
          message: `素材缩短（${snap.toFixed(2)}s → ${duration.toFixed(2)}s），但仍在手动出点 ${trimEnd?.toFixed(2)}s 之外，无需裁剪。`,
        };
      }
    }
  }

  let effectiveSeconds: number | null = null;
  if (!blocked && duration !== null) {
    const end = resolvedEnd ?? duration;
    const diff = quantizeSecondsToFps(Math.max(0, Math.min(end, duration) - trimStart), fps);
    effectiveSeconds = diff + 1e-6 >= MIN_CLIP_DURATION_SECONDS ? diff : null;
  }

  return {
    selection: {
      status: !fileExists ? "missing" : selectionStatus,
      identity: identityOut,
      fileName,
      version,
      candidate: candidateNo,
      reviewStatus,
      fileExists,
      durationSeconds: duration,
      absolutePath,
      effectiveSeconds,
      ...(sha256 === undefined ? {} : { currentSha256: sha256 }),
      ...(reviewReason === undefined ? {} : { reviewReason }),
      ...(isDraftAsset ? { isDraftAsset: true } : {}),
    },
    effectiveTrimEnd: resolvedEnd,
    alert,
    blocked,
  };
}

/** 根据有效片段视图实时派生每条字幕的全局时间（绝不允许 0 秒飘字与尾部 0.2s 叠字）。 */
export function resolveTimelineSubtitles(
  usages: SequenceSegmentView[],
  subtitles: SequenceSubtitleStored[],
): { active: SequenceSubtitleView[]; obsolete: SequenceSubtitleView[]; clampedCountByUsage: Map<string, number> } {
  const usageTimeWindow = new Map<string, { start: number; end: number; dur: number }>();
  let cursor = 0;
  for (const usage of usages) {
    const dur = usage.selection.effectiveSeconds
      ?? ((usage.clipType === "placeholder_still" || usage.clipType === "intentional_still" || usage.clipType === "missing_placeholder")
        ? (usage.trimEndSeconds !== null ? Math.max(0, usage.trimEndSeconds - usage.trimStartSeconds) : (usage.clipType === "missing_placeholder" ? 2 : DEFAULT_STILL_DURATION_SECONDS))
        : null);
    if (dur !== null && dur > 0 && !usage.recalculationBlocked) {
      usageTimeWindow.set(usage.usageId, { start: cursor, end: cursor + dur, dur });
      cursor += dur;
    } else if (usage.recalculationBlocked) {
      cursor += 0.5;
    } else if (usage.clipType === "video") {
      // 缺素材视频在时间线与占位导出中同样占占位时长，游标同步前进以保持后续片段字幕绝对时间对齐；
      // 但不写入 usageTimeWindow，使锚定在该缺素材段上的字幕进入待处置区，避免 0s 飘字。
      const placeholderDur = usage.trimEndSeconds !== null
        ? Math.max(MIN_CLIP_DURATION_SECONDS, usage.trimEndSeconds - usage.trimStartSeconds)
        : DEFAULT_STILL_DURATION_SECONDS;
      cursor += placeholderDur;
    }
  }

  const active: SequenceSubtitleView[] = [];
  const obsolete: SequenceSubtitleView[] = [];
  const clampedCountByUsage = new Map<string, number>();

  for (const sub of subtitles) {
    if (sub.anchorUsageId === null || sub.obsoleteReason !== undefined) {
      obsolete.push({
        ...sub,
        absStart: null,
        absEnd: null,
        resolvedAbsStart: null,
        resolvedAbsEnd: null,
      });
      continue;
    }
    const window = usageTimeWindow.get(sub.anchorUsageId);
    if (window === undefined) {
      // 被引用片段缺失时长 / 删镜 / 红灯阻断：彻底杜绝 0 秒飘字，转入待处置清单。
      obsolete.push({
        ...sub,
        absStart: null,
        absEnd: null,
        resolvedAbsStart: null,
        resolvedAbsEnd: null,
        obsoleteReason: "deleted-clip",
      });
      continue;
    }
    const clampedStart = Math.max(0, sub.offsetStart);
    const clampedEnd = Math.min(window.dur, sub.offsetEnd);
    const clamped = clampedEnd < sub.offsetEnd - 1e-6 || clampedStart > sub.offsetStart + 1e-6;
    if (clamped) {
      clampedCountByUsage.set(sub.anchorUsageId, (clampedCountByUsage.get(sub.anchorUsageId) ?? 0) + 1);
    }
    if (clampedEnd - clampedStart + 1e-6 < MIN_CLIP_DURATION_SECONDS) {
      obsolete.push({
        ...sub,
        offsetStart: clampedStart,
        offsetEnd: clampedEnd,
        absStart: null,
        absEnd: null,
        resolvedAbsStart: null,
        resolvedAbsEnd: null,
        obsoleteReason: "trimmed-too-short",
        clampedByRecalc: clamped,
      });
      continue;
    }
    const resolvedAbsStart = Number((window.start + clampedStart).toFixed(6));
    const resolvedAbsEnd = Number(Math.min(window.end, window.start + clampedEnd).toFixed(6));
    active.push({
      ...sub,
      offsetStart: clampedStart,
      offsetEnd: clampedEnd,
      absStart: null,
      absEnd: null,
      resolvedAbsStart,
      resolvedAbsEnd,
      clampedByRecalc: clamped,
    });
  }
  return { active, obsolete, clampedCountByUsage };
}

/** 整表视图：.cranefilm/sequence.json v2 + 内容树 + 素材记录实时派生 + 双向重算与字幕解析。 */
export async function buildSequenceTableView(projectRoot: string, snapshot?: SequenceTableStored | null): Promise<SequenceStoreResult> {
  const mode = await resolveContentMode(projectRoot);
  if (!mode.supported || mode.mode !== "content-tree" || !mode.contentRootExists) {
    return {
      ok: false,
      error: {
        code: "sequence-not-available",
        message: "顺序表只支持完整的内容树项目，请先确认项目配置与「03_分镜与镜头/」目录有效。",
      },
    };
  }
  const read = snapshot === undefined ? await readSequenceTable(projectRoot) : { status: snapshot === null ? "missing" : "ok", table: snapshot };
  if (read.status === "invalid") {
    return {
      ok: false,
      error: {
        code: "sequence-file-invalid",
        message: `顺序表文件不是合法的 v2 结构（${sequenceFilePath(projectRoot)}）；请整表重写修复。`,
      },
    };
  }

  const { fps, aspectRatio } = await resolveProjectFpsAndAspect(projectRoot);
  const tree: ContentTree = await buildContentTree(projectRoot);
  const review = await readMediaReviewStore(projectRoot);
  const structurePending = await loadPendingStructureRechecks(projectRoot);
  const shotById = new Map<string, ContentTreeShot>(
    tree.shots.map((shot) => [normalizeSequenceShotId(shot.shotId), shot]),
  );
  const records = new Map<string, MediaRecord>();
  for (const record of await listMediaRecords(projectRoot)) {
    records.set(mediaIdentityCanonicalKey(record.identity), record);
  }

  const storedUsages = (read.table?.usages ?? []).map(normalizeStoredUsageIds);
  const usages: SequenceSegmentView[] = [];
  const rawAlerts: SequenceRecalculationAlert[] = [];

  for (const [index, usage] of storedUsages.entries()) {
    const isDraft = isFreeDraftShotId(usage.shotId) && usage.draftRelativePath !== undefined;
    const shot = isDraft ? undefined : shotById.get(usage.shotId);
    const storyboardNames = (shot?.storyboards ?? [])
      .filter((storyboard) => usage.storyboardIds.includes(normalizeSequenceStoryboardId(storyboard.document.storyboardId)))
      .map((storyboard) => storyboard.document.displayName ?? normalizeSequenceStoryboardId(storyboard.document.storyboardId).replace(/^storyboard-/u, "分镜-"));

    const trimStart = usage.trimStartSeconds ?? 0;
    const evaluated = await evaluateUsageSelection(usage, records, projectRoot, review, structurePending, fps);
    const stillImage = await stillImageOfShot(records, shot, usage.storyboardIds, projectRoot, review, structurePending);

    if (evaluated.alert !== null) rawAlerts.push(evaluated.alert);
    usages.push({
      order: index + 1,
      usageId: usage.usageId,
      shotId: usage.shotId,
      shotKey: isDraft
        ? `自由素材/${path.posix.basename(usage.draftRelativePath!)}`
        : (shot === undefined ? null : roughCutShotKey(shot)),
      sceneId: shot?.sceneId ?? null,
      groupId: shot?.groupId ?? null,
      shotExists: isDraft ? isSafeDraftRelativePath(usage.draftRelativePath!) : shot !== undefined,
      storyboardIds: [...usage.storyboardIds],
      storyboardNames,
      clipType: usage.clipType,
      draftRelativePath: usage.draftRelativePath ?? null,
      trimStartSeconds: trimStart,
      trimEndSeconds: evaluated.effectiveTrimEnd,
      availableDurationSnapshot: usage.availableDurationSnapshot ?? null,
      audioEnabled: usage.audioEnabled ?? true,
      audioVolume: usage.audioVolume ?? 1,
      fitModeOverride: usage.fitModeOverride ?? null,
      note: usage.note ?? null,
      stillImage,
      selection: evaluated.selection,
      recalculation: evaluated.alert,
      recalculationBlocked: evaluated.blocked,
    });
  }

  const resolvedSubs = resolveTimelineSubtitles(usages, read.table?.subtitles ?? []);
  const alertsWithSubCount = rawAlerts.map((alert) => {
    const count = resolvedSubs.clampedCountByUsage.get(alert.usageId) ?? 0;
    return count === 0 ? alert : { ...alert, clampedSubtitlesCount: count };
  });
  for (const row of usages) {
    if (row.recalculation !== null) {
      const updated = alertsWithSubCount.find((a) => a.usageId === row.usageId);
      if (updated) row.recalculation = updated;
    }
  }

  const audioTracksExtension: AudioTracksExtensionStored = read.table?.audioTracksExtension ?? { tracks: [] };
  const audioTracks = await Promise.all(
    audioTracksExtension.tracks.map((track) => resolveAudioTrackView(projectRoot, track)),
  );

  return {
    ok: true,
    view: {
      fileExists: read.status === "ok",
      version: 1,
      schemaVersion: 2,
      fps,
      aspectRatio,
      sequenceFingerprint: sequenceFingerprintOf(read.table),
      updatedAt: read.table?.updatedAt ?? null,
      segments: usages,
      usages,
      subtitles: resolvedSubs.active,
      obsoleteSubtitles: resolvedSubs.obsolete,
      audioTracksExtension,
      audioTracks,
      recalculationAlerts: alertsWithSubCount,
      ...(review.status === "invalid" ? { warnings: [review.warning] } : {}),
    },
  };
}

/** 只读解析单条音轨的文件可用性与有效时长（绝不写盘、绝不触发外部子进程）。 */
async function resolveAudioTrackView(
  projectRoot: string,
  track: AudioTrackExtensionItemStored,
): Promise<SequenceAudioTrackView> {
  const trimStartSeconds = track.trimStartSeconds ?? 0;
  const volume = track.volume ?? 1;
  const muted = track.muted ?? false;
  const fadeInSeconds = track.fadeInSeconds ?? 0;
  const fadeOutSeconds = track.fadeOutSeconds ?? 0;
  const loop = track.loop ?? false;
  const hasExplicitEnd = track.endSeconds !== undefined;
  const defaultLabel =
    track.label?.trim() ||
    (track.relativePath ? path.posix.basename(track.relativePath) : track.id);

  const deriveWindow = (
    sourceDurationSeconds: number | null,
  ): { endSeconds: number | null; effectiveDurationSeconds: number | null } => {
    if (track.endSeconds !== undefined) {
      let effective = Math.max(0, track.endSeconds - track.startSeconds);
      if (!loop && sourceDurationSeconds !== null && sourceDurationSeconds > 0) {
        const playable = Math.max(0, sourceDurationSeconds - trimStartSeconds);
        effective = Math.min(effective, playable);
      }
      effective = Number(effective.toFixed(6));
      const endSeconds = !loop && sourceDurationSeconds !== null && sourceDurationSeconds > 0
        ? Number((track.startSeconds + effective).toFixed(6))
        : track.endSeconds;
      return { endSeconds, effectiveDurationSeconds: effective };
    }
    if (sourceDurationSeconds !== null && sourceDurationSeconds > 0) {
      const remaining = Math.max(0, Number((sourceDurationSeconds - trimStartSeconds).toFixed(6)));
      return {
        endSeconds: Number((track.startSeconds + remaining).toFixed(6)),
        effectiveDurationSeconds: remaining,
      };
    }
    return { endSeconds: null, effectiveDurationSeconds: null };
  };

  if (track.relativePath === undefined) {
    const srcDur = track.sourceDurationSeconds ?? null;
    const win = deriveWindow(srcDur);
    return {
      id: track.id,
      kind: track.kind,
      label: defaultLabel,
      relativePath: null,
      absolutePath: null,
      extension: null,
      availability: "unbound",
      fileExists: false,
      startSeconds: track.startSeconds,
      endSeconds: win.endSeconds,
      hasExplicitEnd,
      trimStartSeconds,
      sourceDurationSeconds: srcDur,
      effectiveDurationSeconds: win.effectiveDurationSeconds,
      volume,
      muted,
      fadeInSeconds,
      fadeOutSeconds,
      loop,
      issueMessage: null,
    };
  }

  const ext = path.posix.extname(track.relativePath).toLowerCase() || null;
  if (!isSafeAudioRelativePath(track.relativePath)) {
    const srcDur = track.sourceDurationSeconds ?? null;
    const win = deriveWindow(srcDur);
    return {
      id: track.id,
      kind: track.kind,
      label: defaultLabel,
      relativePath: track.relativePath,
      absolutePath: null,
      extension: ext,
      availability: "unreadable",
      fileExists: false,
      startSeconds: track.startSeconds,
      endSeconds: win.endSeconds,
      hasExplicitEnd,
      trimStartSeconds,
      sourceDurationSeconds: srcDur,
      effectiveDurationSeconds: win.effectiveDurationSeconds,
      volume,
      muted,
      fadeInSeconds,
      fadeOutSeconds,
      loop,
      issueMessage: "音频路径不合法或越界。",
    };
  }

  const candidateAbs = path.resolve(projectRoot, track.relativePath);
  const check = await verifyNoSymlinkInsideRoot(projectRoot, candidateAbs, { expect: "file" });
  if (!check.ok || check.realPath === undefined) {
    const isMissing = !check.ok && check.reason === "missing";
    const srcDur = track.sourceDurationSeconds ?? null;
    const win = deriveWindow(srcDur);
    return {
      id: track.id,
      kind: track.kind,
      label: defaultLabel,
      relativePath: track.relativePath,
      absolutePath: null,
      extension: ext,
      availability: isMissing ? "missing" : "unreadable",
      fileExists: false,
      startSeconds: track.startSeconds,
      endSeconds: win.endSeconds,
      hasExplicitEnd,
      trimStartSeconds,
      sourceDurationSeconds: srcDur,
      effectiveDurationSeconds: win.effectiveDurationSeconds,
      volume,
      muted,
      fadeInSeconds,
      fadeOutSeconds,
      loop,
      issueMessage: isMissing ? "音频文件不存在，可能已被移动或删除。" : "音频文件包含不安全符号链接或不可读取。",
    };
  }

  const probe = await probeAudioFile(check.realPath, { allowFfmpegFallback: false });
  if (!probe.valid) {
    const srcDur = track.sourceDurationSeconds ?? null;
    const win = deriveWindow(srcDur);
    return {
      id: track.id,
      kind: track.kind,
      label: defaultLabel,
      relativePath: track.relativePath,
      absolutePath: null,
      extension: ext,
      availability: "unreadable",
      fileExists: true,
      startSeconds: track.startSeconds,
      endSeconds: win.endSeconds,
      hasExplicitEnd,
      trimStartSeconds,
      sourceDurationSeconds: srcDur,
      effectiveDurationSeconds: win.effectiveDurationSeconds,
      volume,
      muted,
      fadeInSeconds,
      fadeOutSeconds,
      loop,
      issueMessage: "音频文件头无效或已损坏。",
    };
  }

  const sourceDurationSeconds = probe.durationSeconds ?? track.sourceDurationSeconds ?? null;
  const win = deriveWindow(sourceDurationSeconds);
  const zeroDurNote =
    win.effectiveDurationSeconds !== null && win.effectiveDurationSeconds <= 0
      ? "音频有效播放时长为 0 秒，请调整起止时间或入点。"
      : null;

  return {
    id: track.id,
    kind: track.kind,
    label: defaultLabel,
    relativePath: track.relativePath,
    absolutePath: check.realPath,
    extension: ext,
    availability: "ready",
    fileExists: true,
    startSeconds: track.startSeconds,
    endSeconds: win.endSeconds,
    hasExplicitEnd,
    trimStartSeconds,
    sourceDurationSeconds,
    effectiveDurationSeconds: win.effectiveDurationSeconds,
    volume,
    muted,
    fadeInSeconds,
    fadeOutSeconds,
    loop,
    issueMessage: zeroDurNote,
  };
}

interface NormalizedPutPayload {
  isLegacySegmentsInput: boolean;
  usages: SequenceUsageInput[];
  subtitles: SequenceSubtitleInput[];
  audioTracksExtension: AudioTracksExtensionStored;
}

function normalizePutInput(input: SequencePutInput): NormalizedPutPayload {
  if ("segments" in input) {
    return {
      isLegacySegmentsInput: true,
      usages: input.segments.map((seg, index) => ({
        usageId: `usage-${String(index + 1).padStart(3, "0")}`,
        shotId: normalizeSequenceShotId(seg.shotId),
        storyboardIds: seg.storyboardIds.map(normalizeSequenceStoryboardId),
        clipType: "video",
        ...(seg.trimStartSeconds === undefined ? {} : { trimStartSeconds: seg.trimStartSeconds }),
        ...(seg.trimEndSeconds === undefined ? {} : { trimEndSeconds: seg.trimEndSeconds }),
      })),
      subtitles: [],
      audioTracksExtension: { tracks: [] },
    };
  }
  return {
    isLegacySegmentsInput: false,
    usages: input.usages.map((usage, index) => ({
      ...usage,
      usageId: usage.usageId ?? `usage-${String(index + 1).padStart(3, "0")}`,
      shotId: normalizeSequenceShotId(usage.shotId),
      storyboardIds: usage.storyboardIds.map(normalizeSequenceStoryboardId),
      clipType: usage.clipType ?? "video",
    })),
    subtitles: input.subtitles ?? [],
    audioTracksExtension: input.audioTracksExtension ?? { tracks: [] },
  };
}

/** 语义校验（对当前内容树）：镜头存在、分镜归属、自由路径安全、usageId 唯一、裁切 >= 0.2s 自洽。 */
export async function validateAgainstTree(
  projectRoot: string,
  input: SequencePutInput,
): Promise<
  | { ok: true; shotById: Map<string, ContentTreeShot>; fps: number; normalized: NormalizedPutPayload }
  | { ok: false; error: SequenceStoreError }
> {
  const mode = await resolveContentMode(projectRoot);
  if (!mode.supported || mode.mode !== "content-tree" || !mode.contentRootExists) {
    return {
      ok: false,
      error: {
        code: "sequence-not-available",
        message: "顺序表只支持完整的内容树项目，请先确认项目配置与「03_分镜与镜头/」目录有效。",
      },
    };
  }
  const { fps } = await resolveProjectFpsAndAspect(projectRoot);
  const tree = await buildContentTree(projectRoot);
  const shotById = new Map<string, ContentTreeShot>(
    tree.shots.map((shot) => [normalizeSequenceShotId(shot.shotId), shot]),
  );
  const normalized = normalizePutInput(input);
  const seenUsageIds = new Set<string>();
  const seenShotIdsForLegacy = new Set<string>();

  for (const [index, usage] of normalized.usages.entries()) {
    const at = `第 ${index + 1} 个片段`;
    const usageId = usage.usageId!;
    if (!isSafeUsageId(usageId)) {
      return {
        ok: false,
        error: {
          code: "sequence-invalid-usage-id",
          message: `${at}的实例编号「${usageId}」不合法；usageId 仅允许 1–120 位英文字母、数字、下划线与连字符。`,
        },
      };
    }
    if (seenUsageIds.has(usageId)) {
      return {
        ok: false,
        error: { code: "sequence-duplicate-usage", message: `${at}的实例编号「${usageId}」重复；每个片段实例必须唯一。` },
      };
    }
    seenUsageIds.add(usageId);

    if (usage.draftRelativePath !== undefined && !isSafeDraftRelativePath(usage.draftRelativePath)) {
      return {
        ok: false,
        error: {
          code: "sequence-invalid-draft-path",
          message: `${at}引用的自由素材路径必须位于 assets/library/drafts/ 下且不能包含上级路径。`,
        },
      };
    }

    const isFreeDraft = isFreeDraftShotId(usage.shotId);
    if (isFreeDraft) {
      if (usage.draftRelativePath === undefined) {
        return {
          ok: false,
          error: { code: "sequence-invalid-draft-path", message: `${at}未绑定正式镜头时必须提供自由视频相对路径。` },
        };
      }
    } else {
      if (!shotById.has(usage.shotId)) {
        return {
          ok: false,
          error: { code: "sequence-unknown-shot", message: `${at}引用的镜头「${usage.shotId}」不在当前内容树中。` },
        };
      }
      if (normalized.isLegacySegmentsInput) {
        if (seenShotIdsForLegacy.has(usage.shotId)) {
          return {
            ok: false,
            error: { code: "sequence-duplicate-shot", message: `${at}重复引用镜头「${usage.shotId}」；旧格式简化写入中每个镜头只占一席（闪回复用请传 usages[]）。` },
          };
        }
        seenShotIdsForLegacy.add(usage.shotId);
      }
      const known = new Set(
        shotById.get(usage.shotId)!.storyboards.map((item) => normalizeSequenceStoryboardId(item.document.storyboardId)),
      );
      const unknownStoryboard = usage.storyboardIds.find((id) => !known.has(id));
      if (unknownStoryboard !== undefined) {
        return {
          ok: false,
          error: {
            code: "sequence-unknown-storyboard",
            message: `${at}引用的分镜「${unknownStoryboard}」不属于镜头「${usage.shotId}」。`,
          },
        };
      }
    }

    const start = usage.trimStartSeconds === undefined ? undefined : quantizeSecondsToFps(usage.trimStartSeconds, fps);
    const end = usage.trimEndSeconds === undefined ? undefined : quantizeSecondsToFps(usage.trimEndSeconds, fps);
    if (end !== undefined) {
      const effectiveStart = start ?? 0;
      if (effectiveStart >= end) {
        return {
          ok: false,
          error: { code: "sequence-invalid-trim", message: `${at}的裁切入点必须早于出点（${effectiveStart}s ≥ ${end}s）。` },
        };
      }
      if (end - effectiveStart + 1e-6 < MIN_CLIP_DURATION_SECONDS) {
        return {
          ok: false,
          error: {
            code: "sequence-invalid-trim",
            message: `${at}的有效裁切时长不能少于 ${MIN_CLIP_DURATION_SECONDS} 秒（当前 ${(end - effectiveStart).toFixed(3)}s）。`,
          },
        };
      }
    }
  }

  const seenSubIds = new Set<string>();
  for (const [index, sub] of normalized.subtitles.entries()) {
    if (seenSubIds.has(sub.id)) {
      return {
        ok: false,
        error: { code: "sequence-duplicate-subtitle", message: `第 ${index + 1} 条字幕的 id「${sub.id}」重复。` },
      };
    }
    seenSubIds.add(sub.id);
    if (sub.anchorUsageId !== null && !isSafeUsageId(sub.anchorUsageId)) {
      return {
        ok: false,
        error: { code: "sequence-invalid-subtitle", message: `第 ${index + 1} 条字幕锚定的实例编号不合法。` },
      };
    }
    if (sub.offsetEnd < sub.offsetStart) {
      return {
        ok: false,
        error: { code: "sequence-invalid-subtitle", message: `第 ${index + 1} 条字幕结束时间不能早于开始时间。` },
      };
    }
  }

  const seenAudioIds = new Set<string>();
  for (const [index, track] of normalized.audioTracksExtension.tracks.entries()) {
    const at = `第 ${index + 1} 条音频片段`;
    if (!isSafeUsageId(track.id)) {
      return {
        ok: false,
        error: {
          code: "sequence-invalid-audio-id",
          message: `${at}的编号「${track.id}」不合法；仅允许 1–120 位英文字母、数字、下划线与连字符。`,
        },
      };
    }
    if (seenAudioIds.has(track.id)) {
      return {
        ok: false,
        error: { code: "sequence-duplicate-audio-track", message: `${at}的编号「${track.id}」重复。` },
      };
    }
    seenAudioIds.add(track.id);
    if (track.relativePath !== undefined && !isSafeAudioRelativePath(track.relativePath)) {
      return {
        ok: false,
        error: {
          code: "sequence-invalid-audio-path",
          message: `${at}引用的音频路径不合法，仅允许项目内安全 POSIX 相对路径与受支持音频扩展名。`,
        },
      };
    }
    if (!Number.isFinite(track.startSeconds) || track.startSeconds < 0 || track.startSeconds > MAX_AUDIO_SECONDS) {
      return {
        ok: false,
        error: { code: "sequence-invalid-audio-range", message: `${at}的开始时间必须为 0 至 ${MAX_AUDIO_SECONDS} 秒之间的数值。` },
      };
    }
    if (track.endSeconds !== undefined && (!Number.isFinite(track.endSeconds) || track.endSeconds < track.startSeconds || track.endSeconds > MAX_AUDIO_SECONDS)) {
      return {
        ok: false,
        error: { code: "sequence-invalid-audio-range", message: `${at}的结束时间不能早于开始时间且不能超过 ${MAX_AUDIO_SECONDS} 秒。` },
      };
    }
    if (track.trimStartSeconds !== undefined && (!Number.isFinite(track.trimStartSeconds) || track.trimStartSeconds < 0 || track.trimStartSeconds > MAX_AUDIO_SECONDS)) {
      return {
        ok: false,
        error: { code: "sequence-invalid-audio-range", message: `${at}的音频入点（trimStartSeconds）必须为 0 至 ${MAX_AUDIO_SECONDS} 秒之间。` },
      };
    }
    if (track.sourceDurationSeconds !== undefined && (!Number.isFinite(track.sourceDurationSeconds) || track.sourceDurationSeconds <= 0 || track.sourceDurationSeconds > MAX_AUDIO_SECONDS)) {
      return {
        ok: false,
        error: { code: "sequence-invalid-audio-range", message: `${at}的源时长快照必须大于 0 且不超过 ${MAX_AUDIO_SECONDS} 秒。` },
      };
    }
    if (track.volume !== undefined && (!Number.isFinite(track.volume) || track.volume < 0 || track.volume > 2)) {
      return {
        ok: false,
        error: { code: "sequence-invalid-audio-value", message: `${at}的音量倍率必须在 0 到 2 之间。` },
      };
    }
    if (
      (track.fadeInSeconds !== undefined && (!Number.isFinite(track.fadeInSeconds) || track.fadeInSeconds < 0 || track.fadeInSeconds > 30)) ||
      (track.fadeOutSeconds !== undefined && (!Number.isFinite(track.fadeOutSeconds) || track.fadeOutSeconds < 0 || track.fadeOutSeconds > 30))
    ) {
      return {
        ok: false,
        error: { code: "sequence-invalid-audio-value", message: `${at}的淡入/淡出时长必须在 0 到 30 秒之间。` },
      };
    }
  }

  return { ok: true, shotById, fps, normalized };
}

async function probeCurrentPhysicalDuration(
  projectRoot: string,
  usage: SequenceUsageInput,
  records: Map<string, MediaRecord>,
): Promise<number | null> {
  if (usage.clipType !== undefined && usage.clipType !== "video") return null;
  if (usage.draftRelativePath !== undefined && isSafeDraftRelativePath(usage.draftRelativePath)) {
    const abs = await insideProjectDir(path.join(projectRoot, assetLibraryDraftsDirectory), path.resolve(projectRoot, usage.draftRelativePath));
    return abs === null ? null : (mediaDurationSeconds(abs) ?? null);
  }
  const record = records.get(mediaIdentityCanonicalKey({ category: "video", objectId: usage.shotId, purpose: videoPurpose }));
  if (record === undefined) return null;
  const candidate = primaryMediaCandidate(record);
  if (candidate === undefined || candidate.reviewStatus === "rejected") return null;
  const info = await candidateFileInfo(projectRoot, record, candidate);
  return info.absolutePath === undefined ? null : (mediaDurationSeconds(info.absolutePath) ?? null);
}

/**
 * 整表写：加项目写锁 → 语义校验 → 帧率量化与字幕净裁 → 实时刷新物理时长快照 → 落盘纯 schemaVersion: 2 → 回读整表视图。
 * 纪律：调用方禁止在已持有 withProjectWriteLock 时嵌套调用本函数。
 */
export async function writeSequenceTable(
  projectRoot: string,
  input: SequencePutInput,
  guard?: { expectedFingerprint?: string | null; resetCorrupt?: boolean },
): Promise<SequenceStoreResult> {
  return withProjectWriteLock(projectRoot, async () => {
    const filePath = sequenceFilePath(projectRoot);
    const current = await readSequenceTable(projectRoot);
    if (current.status === "invalid") {
      if (guard?.resetCorrupt !== true) {
        return {
          ok: false,
          error: {
            code: "sequence-file-invalid",
            message: "顺序表文件（.cranefilm/sequence.json）已损坏或结构非法，已阻止静默覆盖；请先确认重置（将自动备份原文件）后再写入。",
          },
        };
      }
      const corruptBytes = await readFile(filePath).catch(() => null);
      if (corruptBytes !== null) {
        const backupPath = `${filePath}.corrupt-${Date.now()}.bak`;
        await atomicWriteFile(backupPath, corruptBytes, { allowedRoot: avwDirPath(projectRoot) });
      }
    } else if (guard !== undefined && guard.expectedFingerprint !== undefined) {
      if (sequenceFingerprintOf(current.table) !== guard.expectedFingerprint) {
        return { ok: false, error: { code: "sequence-draft-conflict", message: "正式顺序表在确认期间变化，本次未写入。" } };
      }
    }

    const validated = await validateAgainstTree(projectRoot, input);
    if (validated.ok === false) return { ok: false, error: validated.error };

    const { fps, normalized } = validated;
    const records = new Map<string, MediaRecord>();
    for (const record of await listMediaRecords(projectRoot)) {
      records.set(mediaIdentityCanonicalKey(record.identity), record);
    }

    const now = new Date().toISOString();
    const storedUsages: SequenceUsageStored[] = [];
    const effectiveDurationByUsageId = new Map<string, number>();

    for (const [index, usage] of normalized.usages.entries()) {
      const usageId = usage.usageId!;
      const clipType: SequenceClipType = usage.clipType ?? "video";
      const start = usage.trimStartSeconds === undefined ? undefined : quantizeSecondsToFps(usage.trimStartSeconds, fps);
      const end = usage.trimEndSeconds === undefined ? undefined : quantizeSecondsToFps(usage.trimEndSeconds, fps);
      // I-2：保存时始终按当前磁盘选用视频重新探测物理时长写入快照，确保换片后提示即时消退。
      const probedDur = await probeCurrentPhysicalDuration(projectRoot, usage, records);
      const physicalDur = probedDur ?? usage.availableDurationSnapshot ?? null;

      const startVal = start ?? 0;
      const knownDur =
        clipType === "video"
          ? (physicalDur !== null ? Math.max(0, Math.min(end ?? physicalDur, physicalDur) - startVal) : (end !== undefined ? end - startVal : null))
          : (end !== undefined ? end - startVal : (clipType === "missing_placeholder" ? 2 : DEFAULT_STILL_DURATION_SECONDS));
      if (knownDur !== null && knownDur > 0) {
        effectiveDurationByUsageId.set(usageId, knownDur);
      }

      storedUsages.push({
        order: index + 1,
        usageId,
        shotId: usage.shotId,
        storyboardIds: [...usage.storyboardIds],
        clipType,
        ...(usage.draftRelativePath === undefined ? {} : { draftRelativePath: usage.draftRelativePath }),
        ...(start === undefined ? {} : { trimStartSeconds: start }),
        ...(end === undefined ? {} : { trimEndSeconds: end }),
        ...(physicalDur === null ? {} : { availableDurationSnapshot: physicalDur }),
        ...(usage.audioEnabled === undefined ? {} : { audioEnabled: usage.audioEnabled }),
        ...(usage.audioVolume === undefined ? {} : { audioVolume: usage.audioVolume }),
        ...(usage.fitModeOverride === undefined ? {} : { fitModeOverride: usage.fitModeOverride }),
        ...(usage.note === undefined ? {} : { note: usage.note }),
      });
    }

    const activeUsageIds = new Set(storedUsages.map((u) => u.usageId));
    const storedSubtitles: SequenceSubtitleStored[] = normalized.subtitles.map((sub) => {
      if (sub.anchorUsageId === null || !activeUsageIds.has(sub.anchorUsageId)) {
        return {
          id: sub.id,
          primaryText: sub.primaryText,
          secondaryText: sub.secondaryText,
          speaker: sub.speaker,
          anchorUsageId: null,
          offsetStart: sub.offsetStart,
          offsetEnd: sub.offsetEnd,
          absStart: null,
          absEnd: null,
          ...(sub.staleScript === undefined ? {} : { staleScript: sub.staleScript }),
          obsoleteReason: sub.obsoleteReason ?? "deleted-clip",
        };
      }
      const maxDur = effectiveDurationByUsageId.get(sub.anchorUsageId);
      const offsetStart = Math.max(0, sub.offsetStart);
      const offsetEnd = maxDur === undefined ? sub.offsetEnd : Math.min(maxDur, sub.offsetEnd);
      const tooShort = offsetEnd - offsetStart + 1e-6 < MIN_CLIP_DURATION_SECONDS;
      return {
        id: sub.id,
        primaryText: sub.primaryText,
        secondaryText: sub.secondaryText,
        speaker: sub.speaker,
        anchorUsageId: sub.anchorUsageId,
        offsetStart,
        offsetEnd: Math.max(offsetStart, offsetEnd),
        absStart: null,
        absEnd: null,
        ...(sub.staleScript === undefined ? {} : { staleScript: sub.staleScript }),
        ...(tooShort ? { obsoleteReason: sub.obsoleteReason ?? "trimmed-too-short" } : (sub.obsoleteReason === undefined ? {} : { obsoleteReason: sub.obsoleteReason })),
      };
    });

    const priorAudioTracks = new Map<string, AudioTrackExtensionItemStored>(
      (current.status === "ok" && current.table !== null ? current.table.audioTracksExtension.tracks : []).map((t) => [t.id, t]),
    );
    const storedAudioTracks: AudioTrackExtensionItemStored[] = [];
    for (const track of normalized.audioTracksExtension.tracks) {
      let sourceDurationSeconds: number | undefined;
      if (track.relativePath !== undefined && isSafeAudioRelativePath(track.relativePath)) {
        const candidateAbs = path.resolve(projectRoot, track.relativePath);
        const check = await verifyNoSymlinkInsideRoot(projectRoot, candidateAbs, { expect: "file" });
        if (check.ok && check.realPath !== undefined) {
          const probed = await probeAudioFile(check.realPath, { allowFfmpegFallback: false });
          if (probed.valid && probed.durationSeconds !== null && probed.durationSeconds > 0) {
            sourceDurationSeconds = probed.durationSeconds;
          }
        }
        if (sourceDurationSeconds === undefined) {
          const prior = priorAudioTracks.get(track.id);
          if (prior?.relativePath === track.relativePath && prior.sourceDurationSeconds !== undefined) {
            sourceDurationSeconds = prior.sourceDurationSeconds;
          }
        }
      } else {
        sourceDurationSeconds = track.sourceDurationSeconds;
      }
      storedAudioTracks.push({
        id: track.id,
        kind: track.kind,
        ...(track.relativePath === undefined ? {} : { relativePath: track.relativePath }),
        startSeconds: track.startSeconds,
        ...(track.endSeconds === undefined ? {} : { endSeconds: track.endSeconds }),
        ...(track.trimStartSeconds === undefined ? {} : { trimStartSeconds: track.trimStartSeconds }),
        ...(sourceDurationSeconds === undefined ? {} : { sourceDurationSeconds }),
        ...(track.volume === undefined ? {} : { volume: track.volume }),
        ...(track.muted === undefined ? {} : { muted: track.muted }),
        ...(track.fadeInSeconds === undefined ? {} : { fadeInSeconds: track.fadeInSeconds }),
        ...(track.fadeOutSeconds === undefined ? {} : { fadeOutSeconds: track.fadeOutSeconds }),
        ...(track.loop === undefined ? {} : { loop: track.loop }),
        ...(track.label === undefined ? {} : { label: track.label }),
      });
    }

    const table: SequenceTableStored = {
      schemaVersion: 2,
      updatedAt: now,
      usages: storedUsages,
      subtitles: storedSubtitles,
      audioTracksExtension: { tracks: storedAudioTracks },
    };

    const beforeRaw = await readFile(filePath, "utf8").catch(() => null);
    const existedBefore = beforeRaw !== null;
    const afterRaw = `${JSON.stringify(table, null, 2)}\n`;
    await atomicWriteFile(filePath, afterRaw, {
      allowedRoot: avwDirPath(projectRoot),
    });
    const built = await buildSequenceTableView(projectRoot, table);
    if (!built.ok) return built;
    return {
      ok: true,
      view: built.view,
      beforeRaw,
      afterRaw,
      existedBefore,
    };
  });
}
