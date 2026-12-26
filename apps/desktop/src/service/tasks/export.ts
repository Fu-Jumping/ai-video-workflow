// Step 6 导出执行体（v3 三路线 + 同卷暂存原子提交 + 严禁画面转场）：
// 路线 1：跨平台交付包（编号片段 + 00_素材包清单.md + 01_粗剪顺序说明.md + 顺序表快照.json + .otio + .fcpxml + .srt + .ass）
// 路线 2：FFmpeg 两阶段零转场直出 MP4（h264_mf 首选 / libopenh264 兜底，含 .ass 烧录与 faststart）
// 路线 3：Windows 剪映原生草稿（严格排在路线 1/2 原子落盘之后顺序执行；不可用降级不算任务失败）
// 原子性纪律：先写 <项目根>/导出/.tmp-export-<id>/，逐项核验完整性后再原子 rename 到 <项目根>/导出/成片交付-<时间戳>/；
// 取消或报错时净删临时目录，绝不留下半成品或覆盖历史导出目录。
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { copyFile, lstat, mkdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";
import { mediaDurationSeconds, mp4VideoTrackSize } from "cranefilm/lib/media-duration";
import { describeMediaFile } from "cranefilm/lib/media-records";
import type { DraftSegment } from "cranefilm/lib/jianying-draft";
import { mediaPackSegmentDirectoryName, type RoughCutRow } from "cranefilm/lib/roughcut";

import { TaskCancelledError, type StageUpdateHandler } from "./health-check.js";
import type { StageStatus, TaskResult, TaskStage } from "./types.js";
import {
  buildSequenceTableView,
  isSafeAudioRelativePath,
  readSequenceTable,
  sequenceFingerprintOf,
  type AudioTrackKind,
  type SequenceAudioTrackView,
  type SequenceTableView,
  type SequenceSegmentView,
  type SequenceSelectionInfo,
} from "../project/sequence-store.js";
import { atomicWriteFile } from "../project/atomic-write.js";
import { withProjectWriteLock } from "../project/project-write-lock.js";
import { verifyNoSymlinkInsideRoot } from "../references/safe-media-ref.js";
import { probeAudioFile, SUPPORTED_AUDIO_EXTENSIONS } from "../export/audio-probe.js";
import { buildExportSubtitleCues, normalizeAspectRatio, renderAss, renderSrt } from "../export/subtitles.js";
import { renderOtioTimeline } from "../export/otio.js";
import { renderFcp7Xml } from "../export/fcp7xml.js";
import { probeMediaHasAudioStream, resolveBundledFontsDir, resolveFfmpegExecutable, runFfmpegMp4Pipeline, validateFfmpegExecutablePathSyntax, type FfmpegExecutor } from "../export/ffmpeg-runner.js";
import {
  translateExportFsError,
  type ExportAudioTracksSummary,
  type ExportAudioTrackWarning,
  type ExportPlanAudioClip,
  type ExportPlanClip,
  type ExportRouteId,
  type ExportSubtitleCue,
  type ExportSummaryAudioExtension,
  type MissingClipStrategy,
} from "../export/types.js";

/** 导出任务步骤清单（三阶段：顺序快照 → 暂存包与可选MP4原子落盘 → 剪映草稿/收口）。 */
export const EXPORT_STAGE_NAMES = ["sequence-snapshot", "media-pack", "jianying-draft"] as const;

export function initialExportStages(): TaskStage[] {
  return EXPORT_STAGE_NAMES.map((name) => ({ name, status: "pending" as StageStatus }));
}

const aspectRatioInputSchema = z
  .string()
  .trim()
  .regex(/^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/u)
  .refine((val) => {
    const [w, h] = val.split(":").map(Number);
    return Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0;
  }, "画幅比例必须为正数比值，例如 16:9、21:9 或 9:16");

export const exportInputSchema = z
  .object({
    sequenceFingerprint: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
    routes: z.array(z.enum(["cross-platform", "ffmpeg-mp4", "jianying-draft"])).min(1).max(3).optional(),
    missingStrategy: z.enum(["still-placeholder", "skip-missing"]).optional(),
    burnSubtitles: z.boolean().optional(),
    aspectRatio: aspectRatioInputSchema.optional(),
    ffmpegPath: z
      .string()
      .min(1)
      .max(500)
      .superRefine((value, ctx) => {
        const checked = validateFfmpegExecutablePathSyntax(value);
        if (!checked.ok) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: checked.message ?? "外部 FFmpeg 路径不合法",
          });
        }
      })
      .optional(),
  })
  .strict();

export type ExportInput = z.infer<typeof exportInputSchema>;

export async function validateExportBinding(
  projectRoot: string,
  input: ExportInput,
): Promise<{ ok: true; data: SequenceTableView } | { ok: false; error: { code: string; message: string } }> {
  return withProjectWriteLock(projectRoot, async () => {
    if (input.sequenceFingerprint === undefined) {
      return {
        ok: false,
        error: { code: "export-sequence-version-required", message: "导出必须携带已确认顺序表版本。请重新读取并保存后再导出。" },
      };
    }
    const formal = await readSequenceTable(projectRoot);
    if (formal.status === "invalid") {
      return { ok: false, error: { code: "export-sequence-error", message: "正式顺序表损坏，不能导出。" } };
    }
    if (sequenceFingerprintOf(formal.table) !== input.sequenceFingerprint) {
      return {
        ok: false,
        error: { code: "export-sequence-version-conflict", message: "正式顺序表确认版本已变化。本次未导出，请重新读取并确认。" },
      };
    }
    const sequence = await buildSequenceTableView(projectRoot, formal.table);
    if (!sequence.ok) return sequence;
    return { ok: true, data: sequence.view };
  });
}

export interface ExportSegmentRow {
  view: SequenceSegmentView;
  effectiveSeconds: number | null;
  startSeconds: number | null;
  endSeconds: number | null;
  skippedReason: string | undefined;
}

export interface ExportDraftSegment {
  segment: DraftSegment;
  trimStartMicros: number;
  sourceDurationMicros?: number;
}

export interface ExportDraftRequest {
  projectRoot: string;
  draftName: string;
  aspectRatio?: string;
  segments: ExportDraftSegment[];
  subtitles?: ExportSubtitleCue[];
  audioClips?: ExportPlanAudioClip[];
  /** D3-07: 非视频片段被剪映草稿跳过时，对被省略的锚定字幕给出说明。 */
  skippedSubtitleNotes?: string[];
  skipped: { shotKey: string; reason: string }[];
  signal?: AbortSignal;
}

export interface ExportDraftSuccess {
  generated: true;
  draftDir: string;
  draftName: string;
  draftId: string;
  timelineId: string;
  warnings?: string[];
}

export interface ExportDraftDegraded {
  generated: false;
  degraded: boolean;
  reason: string;
}

export type ExportDraftOutcome = ExportDraftSuccess | ExportDraftDegraded;

export type ExportDraftGenerator = (request: ExportDraftRequest) => Promise<ExportDraftOutcome>;

export interface ExportSummary extends ExportSummaryAudioExtension {
  exportedAt: string;
  sequenceFingerprint: string;
  sequenceUpdatedAt: string;
  exportDir: string;
  exportRelPath: string;
  manifestPath: string;
  instructionsPath: string;
  routes: ExportRouteId[];
  otioPath?: string;
  fcp7XmlPath?: string;
  srtPath?: string;
  assPath?: string;
  mp4Path?: string;
  missingReportPath?: string;
  segments: {
    total: number;
    copied: number;
    missing: number;
    unreviewed: number;
  };
  totalDurationSeconds: number;
  jianying: ExportDraftSuccess | ExportDraftDegraded;
  audioTracks?: ExportAudioTracksSummary;
}

function failure(code: string, message: string): TaskResult<ExportSummary> {
  return { ok: false, error: { code, message } };
}

async function enterStage(
  stages: TaskStage[],
  index: number,
  hint: string,
  onStageUpdate: StageUpdateHandler,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) throw new TaskCancelledError();
  stages[index] = { name: stages[index]!.name, status: "running" as StageStatus };
  await onStageUpdate(stages, hint);
}

function completeStage(stages: TaskStage[], index: number): void {
  stages[index] = { name: stages[index]!.name, status: "done" as StageStatus };
}

function failStage(stages: TaskStage[], index: number): void {
  stages[index] = { name: stages[index]!.name, status: "failed" as StageStatus };
}

function exportStamp(at: Date): string {
  const pad = (value: number, width = 2) => String(value).padStart(width, "0");
  return (
    `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}` +
    `-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}-${pad(at.getMilliseconds(), 3)}`
  );
}

function toRow(view: SequenceSegmentView): ExportSegmentRow {
  const selection = view.selection;
  let effective: number | null = null;
  let skippedReason: string | undefined;

  if (!view.shotExists) {
    skippedReason = "镜头已不在当前内容树（顺序表引用过期）";
  } else if (view.recalculationBlocked) {
    skippedReason = view.recalculation?.message ?? "换片后有效时长不足 0.2s，已被红灯阻断";
  } else if (view.clipType === "intentional_still") {
    if (view.stillImage.status !== "available" || view.stillImage.absolutePath === null) {
      skippedReason = "刻意静图段缺少有效关键帧/参考图";
    } else {
      effective = view.selection.effectiveSeconds ?? 3;
    }
  } else if (view.clipType === "placeholder_still") {
    effective =
      view.selection.effectiveSeconds ??
      (view.trimEndSeconds !== null ? Math.max(0.2, view.trimEndSeconds - view.trimStartSeconds) : 3);
    skippedReason =
      view.stillImage.status === "available" && view.stillImage.absolutePath !== null
        ? "静图暂代视频（非成片视频）"
        : "静图暂代视频（无关键帧图，以黑卡占位）";
  } else if (view.clipType === "missing_placeholder" || selection.status === "missing" || selection.fileName === null) {
    skippedReason = "缺素材（当前选用不是已审可用/未审计用的视频）";
  } else if (!selection.fileExists) {
    skippedReason = `选用文件在项目里不存在（${selection.fileName}）`;
  } else if (selection.effectiveSeconds === null) {
    skippedReason = "视频时长探测失败（无法确定裁切后时长）";
  } else if (selection.effectiveSeconds <= 0) {
    skippedReason = "裁切范围超出源视频长度";
  } else {
    effective = selection.effectiveSeconds;
  }

  return { view, effectiveSeconds: effective, startSeconds: null, endSeconds: null, skippedReason };
}

function segmentDirectoryName(row: ExportSegmentRow): string {
  const view = row.view;
  const roughRow: RoughCutRow = {
    cutOrder: view.order,
    watchOrder: view.order,
    shotKey: view.shotKey ?? view.shotId,
    storyboardNames: view.storyboardNames,
    videoFile: view.selection.fileName ?? view.stillImage.fileName,
    videoIdentity:
      view.selection.identity === null
        ? null
        : { category: "video", objectId: view.selection.identity.objectId, purpose: view.selection.identity.purpose },
    availability: view.clipType === "intentional_still" ? "accepted" : view.selection.status,
    durationSeconds: row.effectiveSeconds ?? undefined,
    startSeconds: row.startSeconds ?? undefined,
    endSeconds: row.endSeconds ?? undefined,
  };
  return mediaPackSegmentDirectoryName(roughRow);
}

function formatClock(totalSeconds: number): string {
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds - minutes * 60;
  return String(minutes).padStart(2, "0") + ":" + seconds.toFixed(1).padStart(4, "0");
}

function trimText(view: SequenceSegmentView, durationSeconds: number | null): string {
  const start = view.trimStartSeconds > 0 ? view.trimStartSeconds.toFixed(1) + "s" : "0s";
  const end = view.trimEndSeconds === null ? "片尾" : view.trimEndSeconds.toFixed(1) + "s";
  if (view.trimStartSeconds === 0 && view.trimEndSeconds === null) return "不裁切";
  return `${start}–${end}${durationSeconds === null ? "" : `（源 ${durationSeconds.toFixed(1)}s）`}`;
}

function selectionStatusText(row: ExportSegmentRow): string {
  const { view } = row;
  if (view.clipType === "intentional_still") return "🖼️ 刻意定格静图";
  if (view.clipType === "placeholder_still") return "⏳ 静图暂代";
  const selection: SequenceSelectionInfo = view.selection;
  const status = selection.status === "accepted" ? "✅ 已审可用" : selection.status === "unreviewed" ? "⚠️ 未审试用" : "❌ 缺素材";
  return status + (selection.reviewReason === undefined ? "" : `（${selection.reviewReason}）`);
}

const AUDIO_KIND_DISPLAY: Readonly<Record<AudioTrackKind, string>> = {
  dubbing: "配音",
  bgm: "配乐",
  sfx: "音效",
};

function sanitizeMarkdownCell(text: string): string {
  return text.replace(/\|/gu, "｜").replace(/\r?\n/gu, " ");
}

function appendAudioManifestSection(
  lines: string[],
  audioInfo: {
    clips: ExportPlanAudioClip[];
    warnings: ExportAudioTrackWarning[];
    mutedCount: number;
  },
): void {
  if (audioInfo.clips.length === 0 && audioInfo.warnings.length === 0 && audioInfo.mutedCount === 0) {
    return;
  }
  lines.push("");
  lines.push("## 多轨音频清单");
  lines.push("");
  if (audioInfo.clips.length > 0) {
    lines.push("| 轨道 | 名称 | 素材文件 | 入点 | 成片起止 | 有效时长 | 音量 | 淡入/淡出 | 循环 |");
    lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
    for (const clip of audioInfo.clips) {
      const fileCell = clip.packageMediaRelativePath ?? clip.relativePath;
      const trimCell = clip.trimStartSeconds > 0 ? `${clip.trimStartSeconds.toFixed(1)}s` : "0s";
      const timelineCell = `${formatClock(clip.startSeconds)} – ${formatClock(clip.endSeconds)}`;
      const fadeCell = `${clip.fadeInSeconds.toFixed(1)}s / ${clip.fadeOutSeconds.toFixed(1)}s`;
      lines.push(
        "| " +
          [
            AUDIO_KIND_DISPLAY[clip.kind],
            sanitizeMarkdownCell(clip.label || clip.id),
            sanitizeMarkdownCell(fileCell),
            trimCell,
            timelineCell,
            `${clip.effectiveSeconds.toFixed(1)} 秒`,
            `${Math.round(clip.volume * 100)}%`,
            fadeCell,
            clip.loop ? "循环" : "否",
          ].join(" | ") +
          " |",
      );
    }
  } else {
    lines.push("本次导出无活跃多轨音频片段。");
  }
  if (audioInfo.mutedCount > 0) {
    lines.push("");
    lines.push(`- 静音跳过：共 ${audioInfo.mutedCount} 条音轨处于静音状态，未纳入导出。`);
  }
  if (audioInfo.warnings.length > 0) {
    lines.push("");
    lines.push("### 音频缺失与跳过提示");
    lines.push("");
    for (const warn of audioInfo.warnings) {
      const pathPart = warn.relativePath ? `（${warn.relativePath}）` : "";
      lines.push(`- ${AUDIO_KIND_DISPLAY[warn.kind]}「${warn.label}」${pathPart}：${warn.reason}`);
    }
  }
}

function renderManifest(
  rows: ExportSegmentRow[],
  cues: ExportSubtitleCue[],
  exportedAt: string,
  exportRelPath: string,
  audioInfo?: {
    clips: ExportPlanAudioClip[];
    warnings: ExportAudioTrackWarning[];
    mutedCount: number;
  },
): string {
  const lines: string[] = [
    "# 素材包清单",
    "",
    "> 本包是粗剪顺序定稿那一刻的只读快照（" + exportedAt + "）：只装当时的当前选用版本；之后顺序表再改、",
    "> 素材记录再换选用，本包不自动更新、也不标记过期（拍板口径：独立快照、不追踪、不标过期）。",
    "> 本包由桌面导出（" + exportRelPath + "），与命令行工作流的素材包互不读写。",
    "> 原始素材仍按稳定镜头编号保存在项目里；本包内的片段只按成片顺序编号。如实标注对白/字幕记录。",
    "",
    "| 片段 | 来源镜头 | 分镜 | 文件版本 | 对白/字幕 | 裁切 | 时长与成片起止 | 状态 | 检查状态 |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const row of rows) {
    const view = row.view;
    const selection = view.selection;
    const directoryName = segmentDirectoryName(row);
    const status = selectionStatusText(row);
    const check =
      view.clipType === "intentional_still"
        ? "刻意定格通过"
        : selection.status === "accepted"
          ? row.skippedReason === undefined
            ? "通过"
            : `已按缺项标注（${row.skippedReason}）`
          : `已按占位/试用标注（${row.skippedReason ?? selection.reviewReason ?? "未审试用"}）`;
    const timeline =
      row.startSeconds !== null && row.endSeconds !== null
        ? row.effectiveSeconds!.toFixed(1) + " 秒（" + formatClock(row.startSeconds) + " – " + formatClock(row.endSeconds) + "）"
        : "—";
    const usageCues = cues.filter((c) => c.anchorUsageId === view.usageId);
    const subtitleSummary = usageCues.length > 0
      ? usageCues.map((c) => c.primaryText).join(" / ")
      : "无记录";
    const fileLabel = selection.fileName ?? (view.clipType === "intentional_still" || view.clipType === "placeholder_still" ? view.stillImage.fileName : null) ?? "—（缺项）";
    lines.push(
      "| " +
        [
          directoryName + "/",
          view.shotKey ?? view.shotId,
          view.storyboardNames.join("、") || "—",
          fileLabel,
          subtitleSummary,
          trimText(view, selection.durationSeconds),
          timeline,
          status,
          check,
        ].join(" | ") +
        " |",
    );
  }
  if (audioInfo !== undefined) {
    appendAudioManifestSection(lines, audioInfo);
  }
  lines.push("");
  return lines.join("\n");
}

function renderInstructions(
  rows: ExportSegmentRow[],
  jianying: ExportDraftSuccess | ExportDraftDegraded,
  extraInfo: {
    hasOtio: boolean;
    hasMp4: boolean;
    missingSkipped: boolean;
    audioClips?: ExportPlanAudioClip[];
    audioWarnings?: ExportAudioTrackWarning[];
    audioMutedCount?: number;
    audioStagedDirRelPath?: string | null;
    audioMixedIntoMp4?: boolean;
  },
): string {
  const lines: string[] = [
    "# 粗剪顺序说明",
    "",
    "> 这份说明配合本成片交付包使用：可直接在达芬奇/PR 导入 `成片时间线.otio` 或 `成片时间线.fcpxml`（零转场硬切，含 `.srt`/`.ass` 字幕）。",
    "> 本产物是未定稿的粗剪材料：缺素材段用占位并保留标记，不要把粗剪当定稿使用或宣传。",
    "",
  ];
  if (jianying.generated) {
    lines.push("> 剪映草稿已由程序生成：「" + jianying.draftName + "」（" + jianying.draftDir + "）；本说明作对照备查。");
    lines.push("> 必做核对：打开剪映确认草稿存在并核对顺序、时长与素材；人工确认前产物按未验证对待。");
  } else if (jianying.degraded) {
    lines.push("> ⚠️ 剪映草稿未生成，本包已降级为「跨平台交付包 + 本顺序说明」：请按下面步骤导入或手工搭建。");
    lines.push("> 降级原因：" + jianying.reason);
  } else {
    lines.push("> 剪映草稿：" + jianying.reason);
  }
  if (extraInfo.hasMp4) {
    lines.push(
      extraInfo.audioMixedIntoMp4
        ? "> 直出成片 MP4：`成片粗剪.mp4` 已完成拼接、多轨混音与快启优化。"
        : "> 直出成片 MP4：`成片粗剪.mp4` 已完成拼接与快启优化。",
    );
  }
  if (extraInfo.hasOtio) lines.push("> 跨平台工程：`成片时间线.otio` / `成片时间线.fcpxml` / `双语字幕.srt` / `双语字幕.ass`。");
  if (extraInfo.audioStagedDirRelPath) {
    lines.push(`> 多轨音频素材：已打包至 \`${extraInfo.audioStagedDirRelPath}/\` 并写入 \`.otio\` 与 \`.fcpxml\` 音频轨。`);
  }
  if (extraInfo.missingSkipped) lines.push("> 缺口策略：已按选择跳过缺素材段，详细缺口请查看 `02_缺口清单.md`。");

  lines.push("");
  lines.push("## 搭建步骤");
  lines.push("");
  lines.push("1. 新建草稿或在剪辑软件导入 `成片时间线.otio` / `成片时间线.fcpxml`。");
  lines.push("2. 按下表的顺序将各片段文件夹内的文件依次拖上时间轴（坚持零画面转场硬切）。");
  lines.push("3. 按下表「裁切」列的入出点修剪各段（「不裁切」表示用原片全长）。");
  lines.push("4. 「❌ 缺素材」的片段可在对应位置放置黑色场或颜色卡占位，并保留「缺素材说明.md」。");
  lines.push("5. 可导入随包双语字幕 `双语字幕.srt` 或 `双语字幕.ass`。");
  if (Boolean(extraInfo.audioStagedDirRelPath)) {
    lines.push("6. 如需手工摆放音轨，可从 `音频素材/` 目录按下方「多轨音频清单」对齐配音、配乐与音效。");
  }
  lines.push("");
  lines.push("## 顺序与时长");
  lines.push("");
  lines.push("| 顺序 | 片段文件夹 | 镜头 | 文件 | 裁切 | 有效时长 | 成片起止 | 状态 |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const row of rows) {
    const view = row.view;
    const timeline =
      row.startSeconds !== null && row.endSeconds !== null
        ? formatClock(row.startSeconds) + " – " + formatClock(row.endSeconds)
        : "—";
    lines.push(
      "| " +
        [
          String(view.order),
          segmentDirectoryName(row) + "/",
          view.shotKey ?? view.shotId,
          view.selection.fileName ?? view.stillImage.fileName ?? "（缺素材，用占位）",
          trimText(view, view.selection.durationSeconds),
          row.effectiveSeconds !== null ? row.effectiveSeconds.toFixed(1) + " 秒" : "—",
          timeline,
          selectionStatusText(row),
        ].join(" | ") +
        " |",
    );
  }
  const total = rows.reduce((sum, row) => sum + (row.effectiveSeconds ?? 0), 0);
  const hasPlaceholderIncluded = rows.some(
    (r) =>
      (r.view.clipType === "missing_placeholder" || (r.view.clipType === "video" && r.skippedReason !== undefined)) &&
      r.effectiveSeconds !== null,
  );
  lines.push("");
  lines.push(
    "全部时间线片段合计约 " +
      total.toFixed(1) +
      " 秒" +
      (hasPlaceholderIncluded ? "（含缺素材占位时长）。" : extraInfo.missingSkipped ? "（已跳过缺素材段）。" : "。"),
  );
  if (
    (extraInfo.audioClips && extraInfo.audioClips.length > 0)
    || (extraInfo.audioWarnings && extraInfo.audioWarnings.length > 0)
    || (extraInfo.audioMutedCount && extraInfo.audioMutedCount > 0)
  ) {
    appendAudioManifestSection(lines, {
      clips: extraInfo.audioClips ?? [],
      warnings: extraInfo.audioWarnings ?? [],
      mutedCount: extraInfo.audioMutedCount ?? 0,
    });
  }
  lines.push("");
  return lines.join("\n");
}

function renderMissingNote(row: ExportSegmentRow): string {
  const view = row.view;
  return [
    "# 缺素材说明",
    "",
    "- 镜头：" + (view.shotKey ?? view.shotId),
    "- 分镜：" + (view.storyboardNames.join("、") || "—"),
    "- 状态：" + (row.skippedReason ?? "缺素材") + "。",
    "- 处理：本片段在交付包与草稿中占位；不偷偷换用其他版本，补齐素材并刷新选用后请重新导出。",
    "",
  ].join("\n");
}

function renderMissingGapReport(skippedRows: ExportSegmentRow[]): string {
  const lines = [
    "# 缺口清单（跳过缺片模式）",
    "",
    "以下片段在本次「跳过缺片仅拼已有视频」导出中被跳出成片流：",
    "",
  ];
  for (const row of skippedRows) {
    lines.push(`- 第 ${row.view.order} 段｜${row.view.shotKey ?? row.view.shotId}｜${row.skippedReason ?? "缺少可用视频"}`);
  }
  lines.push("");
  return lines.join("\n");
}

export interface ExportRunContext {
  projectRoot: string;
  input?: ExportInput;
  signal: AbortSignal;
  onStageUpdate: StageUpdateHandler;
  draftGenerator: ExportDraftGenerator;
  ffmpegExecutor?: FfmpegExecutor;
  skipFfmpegBinaryCheck?: boolean;
  /** 可选钩子：同卷暂存完成后、原子改名前执行核验或故障注入。 */
  beforeAtomicCommit?: (stagingDir: string) => Promise<void>;
}

/**
 * 执行导出本体：
 * 1. 顺序表版本校验与快照；
 * 2. 同卷暂存 <projectRoot>/导出/.tmp-export-<id>/ 写入路线 1/2 文件，逐项核验后原子 rename 为 <projectRoot>/导出/成片交付-<stamp>/；
 * 3. 严格排在原子改名之后按需顺序执行路线 3 剪映草稿（支持仅勾路线 3 时直接读取并 SHA-256 核验项目源）。
 */
export function validateExportMediaFileName(
  fileName: string,
  segmentDir: string,
  label: string,
): { ok: true; destPath: string } | { ok: false; message: string } {
  if (
    !fileName
    || path.basename(fileName) !== fileName
    || fileName.includes("\0")
    || fileName.includes("/")
    || fileName.includes("\\")
    || fileName.includes(":")
    || /[ .]$/u.test(fileName)
    || fileName === "."
    || fileName === ".."
  ) {
    return { ok: false, message: `${label}包含非法路径字符：${fileName}` };
  }
  const destPath = path.resolve(segmentDir, fileName);
  const rel = path.relative(path.resolve(segmentDir), destPath);
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return { ok: false, message: `${label}目标路径越界：${fileName}` };
  }
  return { ok: true, destPath };
}

export async function runExport(ctx: ExportRunContext): Promise<TaskResult<ExportSummary>> {
  const stages = initialExportStages();
  const { projectRoot, signal, onStageUpdate, draftGenerator } = ctx;
  const exportDirName = "导出";
  const routes: ExportRouteId[] = ctx.input?.routes ?? ["cross-platform", "jianying-draft"];
  const missingStrategy: MissingClipStrategy = ctx.input?.missingStrategy ?? "still-placeholder";
  const burnSubtitles = ctx.input?.burnSubtitles ?? true;
  const wantCrossPlatform = routes.includes("cross-platform");
  const wantMp4 = routes.includes("ffmpeg-mp4");
  const wantJianying = routes.includes("jianying-draft");

  let stagingDir: string | null = null;
  let committedDir: string | null = null;

  try {
    /* -------- 阶段 1：顺序快照 -------- */
    await enterStage(stages, 0, "正在读取顺序表并快照当前选用版本", onStageUpdate, signal);
    const binding = await validateExportBinding(projectRoot, ctx.input ?? {});
    const sequence = binding.ok ? { ok: true as const, view: binding.data } : binding;
    if (!sequence.ok) {
      failStage(stages, 0);
      await onStageUpdate(stages, "顺序表读取失败");
      return failure(sequence.error.code, sequence.error.message);
    }
    if (sequence.view.usages.length === 0) {
      failStage(stages, 0);
      await onStageUpdate(stages, "顺序表为空");
      return failure("export-empty-sequence", "顺序表为空：请先经 PUT /api/sequence 写入片段（整表写）再导出。");
    }

    const blockedUsage = sequence.view.usages.find((u) => u.recalculationBlocked);
    if (blockedUsage !== undefined) {
      failStage(stages, 0);
      await onStageUpdate(stages, "存在换片长度不足红灯阻断");
      return failure(
        "export-recalculation-blocked",
        blockedUsage.recalculation?.message ?? `片段 ${blockedUsage.order} 换片后过短阻断，请先修正入出点后再导出。`,
      );
    }

    const aspectRatio = normalizeAspectRatio(ctx.input?.aspectRatio ?? sequence.view.aspectRatio, "16:9");
    const fps = sequence.view.fps ?? 24;
    const rows = sequence.view.usages.map(toRow);
    completeStage(stages, 0);

    /* -------- 阶段 2：同卷暂存 → 完整性核验 → 原子落盘 -------- */
    await enterStage(stages, 1, "正在同卷暂存并构建成片交付文件", onStageUpdate, signal);
    const exportedAt = new Date().toISOString();
    const stamp = exportStamp(new Date());
    const realProjectRoot = await realpath(projectRoot);
    const exportRoot = path.join(realProjectRoot, exportDirName);
    let existingExportRootStat: Awaited<ReturnType<typeof lstat>> | null = null;
    try {
      existingExportRootStat = await lstat(exportRoot);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw error;
      }
    }
    if (existingExportRootStat !== null) {
      if (existingExportRootStat.isSymbolicLink() || !existingExportRootStat.isDirectory()) {
        failStage(stages, 1);
        const msg = "导出目录是符号链接或非目录，已阻止导出以防越界写入。";
        await onStageUpdate(stages, msg);
        return failure("export-path-unsafe", msg);
      }
      const realExportRoot = await realpath(exportRoot);
      const normCompare = (value: string): string =>
        process.platform === "win32" ? value.toLowerCase() : value;
      const relExportRoot = path.relative(normCompare(realProjectRoot), normCompare(realExportRoot));
      if (
        relExportRoot.length === 0
        || relExportRoot === "."
        || relExportRoot === ".."
        || relExportRoot.startsWith(`..${path.sep}`)
        || path.isAbsolute(relExportRoot)
      ) {
        failStage(stages, 1);
        const msg = "导出目录解析后越出项目根目录，已阻止导出。";
        await onStageUpdate(stages, msg);
        return failure("export-path-unsafe", msg);
      }
    }
    await mkdir(exportRoot, { recursive: true });
    stagingDir = path.join(exportRoot, `.tmp-export-${stamp}-${randomUUID().slice(0, 8)}`);
    const finalDir = path.join(exportRoot, `成片交付-${stamp}`);
    if (existsSync(finalDir)) {
      failStage(stages, 1);
      await onStageUpdate(stages, "导出目录已存在，为避免覆盖已停止");
      return failure("export-conflict", "导出目录已存在：" + finalDir + "；为不覆盖已有交付物，请稍后重试。");
    }
    await mkdir(stagingDir, { recursive: true });

    let copied = 0;
    let missing = 0;
    let unreviewed = 0;
    const stagedMediaPaths = new Map<string, { abs: string; rel: string; fileName: string; dur: number | null }>();

    for (const row of rows) {
      if (signal.aborted) {
        await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
        throw new TaskCancelledError();
      }
      const dirName = segmentDirectoryName(row);
      const segmentDir = path.resolve(stagingDir, dirName);
      const relCheck = path.relative(path.resolve(stagingDir), segmentDir);
      if (relCheck === "" || relCheck === ".." || relCheck.startsWith(`..${path.sep}`) || path.isAbsolute(relCheck)) {
        await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
        failStage(stages, 1);
        const msg = `片段目录名非法越界（${dirName}），已阻止导出。`;
        await onStageUpdate(stages, msg);
        return failure("export-invalid-segment-dir", msg);
      }
      if (wantCrossPlatform || wantMp4) {
        await mkdir(segmentDir, { recursive: true });
      }

      const view = row.view;
      const selection = view.selection;

      if (view.clipType === "video" && row.skippedReason === undefined && selection.absolutePath !== null) {
        if (wantCrossPlatform || wantMp4) {
          const safeFileName = selection.fileName!;
          const checkedVideo = validateExportMediaFileName(safeFileName, segmentDir, "素材文件名");
          if (!checkedVideo.ok) {
            await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
            failStage(stages, 1);
            await onStageUpdate(stages, checkedVideo.message);
            return failure("export-invalid-filename", checkedVideo.message);
          }
          const copiedPath = checkedVideo.destPath;
          await copyFile(selection.absolutePath, copiedPath);
          const copiedInfo = await describeMediaFile(copiedPath);
          if (selection.currentSha256 === undefined || copiedInfo?.sha256 !== selection.currentSha256) {
            await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
            failStage(stages, 1);
            const msg = `素材 ${selection.fileName} 在快照后发生变化，本次导出未完成；请重新核对素材后导出。`;
            await onStageUpdate(stages, msg);
            return failure("export-source-changed", msg);
          }
          const duration = mediaDurationSeconds(copiedPath);
          const end = view.trimEndSeconds ?? duration;
          Object.assign(
            row,
            toRow({
              ...view,
              selection: {
                ...selection,
                absolutePath: copiedPath,
                durationSeconds: duration ?? null,
                effectiveSeconds: duration === undefined || end === undefined
                  ? null
                  : Math.max(0, Math.min(end, duration) - view.trimStartSeconds),
              },
            }),
          );
          stagedMediaPaths.set(view.usageId, {
            abs: copiedPath,
            rel: `./${dirName}/${selection.fileName!}`,
            fileName: selection.fileName!,
            dur: duration ?? null,
          });
        } else {
          // 仅导出剪映草稿（未勾跨平台包）：现场核验项目内文件 SHA-256。
          const liveInfo = await describeMediaFile(selection.absolutePath);
          if (selection.currentSha256 === undefined || liveInfo?.sha256 !== selection.currentSha256) {
            await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
            failStage(stages, 1);
            const msg = `素材 ${selection.fileName} 在快照后发生变化，本次导出未完成；请重新核对素材后导出。`;
            await onStageUpdate(stages, msg);
            return failure("export-source-changed", msg);
          }
        }
        copied += 1;
        if (selection.status === "unreviewed") unreviewed += 1;
      } else if ((view.clipType === "intentional_still" || view.clipType === "placeholder_still") && view.stillImage.absolutePath !== null && view.stillImage.fileName !== null) {
        if (wantCrossPlatform || wantMp4) {
          const safeStillName = view.stillImage.fileName;
          const checkedStill = validateExportMediaFileName(safeStillName, segmentDir, "静帧文件名");
          if (!checkedStill.ok) {
            await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
            failStage(stages, 1);
            await onStageUpdate(stages, checkedStill.message);
            return failure("export-invalid-filename", checkedStill.message);
          }
          const copiedImg = checkedStill.destPath;
          await copyFile(view.stillImage.absolutePath, copiedImg);
          stagedMediaPaths.set(view.usageId, {
            abs: copiedImg,
            rel: `./${dirName}/${safeStillName}`,
            fileName: safeStillName,
            dur: row.effectiveSeconds,
          });
        }
        if (view.clipType === "intentional_still") copied += 1;
        else missing += 1;
      } else {
        missing += 1;
        if (wantCrossPlatform || wantMp4) {
          await writeFile(path.join(segmentDir, "缺素材说明.md"), renderMissingNote(row), "utf8");
          if (missingStrategy === "still-placeholder" && view.stillImage.absolutePath !== null && view.stillImage.fileName !== null) {
            const safeFallbackName = view.stillImage.fileName;
            const checkedFallback = validateExportMediaFileName(safeFallbackName, segmentDir, "占位静帧文件名");
            if (!checkedFallback.ok) {
              await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
              failStage(stages, 1);
              await onStageUpdate(stages, checkedFallback.message);
              return failure("export-invalid-filename", checkedFallback.message);
            }
            const copiedFallback = checkedFallback.destPath;
            await copyFile(view.stillImage.absolutePath, copiedFallback);
            stagedMediaPaths.set(view.usageId, {
              abs: copiedFallback,
              rel: `./${dirName}/${safeFallbackName}`,
              fileName: safeFallbackName,
              dur: view.trimEndSeconds !== null ? Math.max(0.2, view.trimEndSeconds - view.trimStartSeconds) : 3,
            });
          }
        }
      }
    }

    // 计算成片时间线坐标与构造 ExportPlanClip（用于字幕、OTIO、FCP7XML 与 FFmpeg）。
    let timelineCursor = 0;
    const planClips: ExportPlanClip[] = [];
    const skippedGapRows: ExportSegmentRow[] = [];
    for (const row of rows) {
      const view = row.view;
      const staged = stagedMediaPaths.get(view.usageId);
      const isVideoMissing = view.clipType === "video" && row.skippedReason !== undefined;
      const isPlaceholderStill = view.clipType === "placeholder_still";
      const isMissingPlaceholder = view.clipType === "missing_placeholder" || isVideoMissing;

      if (isMissingPlaceholder && missingStrategy === "skip-missing") {
        row.effectiveSeconds = null;
        row.startSeconds = null;
        row.endSeconds = null;
        skippedGapRows.push(row);
        continue;
      }

      let dur = row.effectiveSeconds;
      if (dur === null || dur <= 0) {
        if (!isMissingPlaceholder && !isPlaceholderStill) continue;
        dur = view.trimEndSeconds !== null
          ? Math.max(0.2, view.trimEndSeconds - view.trimStartSeconds)
          : (view.clipType === "missing_placeholder" ? 2 : 3);
      }

      const startSeconds = Number(timelineCursor.toFixed(6));
      const endSeconds = Number((timelineCursor + dur).toFixed(6));
      row.effectiveSeconds = dur;
      row.startSeconds = startSeconds;
      row.endSeconds = endSeconds;
      timelineCursor = endSeconds;

      const dirName = segmentDirectoryName(row);
      const safeLabel = (view.shotKey ?? view.shotId).replace(/[^\p{L}\p{N}_-]+/gu, "_");
      const resolvedClipType = isMissingPlaceholder || isPlaceholderStill
        ? (staged ? "placeholder_still" : "missing_placeholder")
        : view.clipType;
      const hasAudioStream = view.clipType === "video" && staged !== undefined
        ? probeMediaHasAudioStream(staged.abs)
        : false;
      planClips.push({
        order: view.order,
        usageId: view.usageId,
        shotId: view.shotId,
        shotKey: view.shotKey ?? view.shotId,
        storyboardNames: view.storyboardNames,
        clipType: resolvedClipType,
        fitMode: view.fitModeOverride ?? "contain",
        segmentDirName: dirName,
        timelineClipName: `#${String(view.order).padStart(2, "0")}_${safeLabel}_${view.usageId}`,
        sourceDurationSeconds: view.selection.durationSeconds ?? staged?.dur ?? dur,
        trimStartSeconds: view.trimStartSeconds,
        trimEndSeconds: view.trimEndSeconds,
        effectiveSeconds: dur,
        startSeconds,
        endSeconds,
        stagedMediaAbsolutePath: staged?.abs ?? null,
        packageMediaRelativePath: staged?.rel ?? null,
        fileName: staged?.fileName ?? null,
        audioEnabled: view.audioEnabled,
        audioVolume: view.audioVolume,
        hasAudioStream,
        missing: isMissingPlaceholder,
        missingReason: row.skippedReason,
      });
    }

    // 解析多轨音频片段（非静音、可读、有效时长 > 0），对缺失/不可读/未绑定/0 时长项仅记录警告而不阻断视频导出。
    const resolvedAudioViews: SequenceAudioTrackView[] = sequence.view.audioTracks ?? [];
    const planAudioClips: ExportPlanAudioClip[] = [];
    const audioWarnings: ExportAudioTrackWarning[] = [];
    const audioByKind = { dubbing: 0, bgm: 0, sfx: 0 };
    let audioMutedCount = 0;
    let audioSkippedCount = 0;

    for (const track of resolvedAudioViews) {
      if (signal.aborted) {
        await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
        throw new TaskCancelledError();
      }
      if (track.muted) {
        audioMutedCount += 1;
        continue;
      }
      if (track.availability === "unbound" || track.relativePath === null) {
        audioSkippedCount += 1;
        audioWarnings.push({
          trackId: track.id,
          kind: track.kind,
          label: track.label || track.id,
          relativePath: null,
          reason: "未绑定音频文件，已跳过",
        });
        continue;
      }
      if (track.availability !== "ready" || track.absolutePath === null || !isSafeAudioRelativePath(track.relativePath)) {
        audioSkippedCount += 1;
        audioWarnings.push({
          trackId: track.id,
          kind: track.kind,
          label: track.label || track.id,
          relativePath: track.relativePath,
          reason: track.issueMessage ?? (track.availability === "missing" ? "音频文件缺失，已跳过" : "音频文件不可读，已跳过"),
        });
        continue;
      }
      const audioCheck = await verifyNoSymlinkInsideRoot(projectRoot, path.resolve(projectRoot, track.relativePath), { expect: "file" });
      if (!audioCheck.ok || audioCheck.realPath === undefined) {
        audioSkippedCount += 1;
        audioWarnings.push({
          trackId: track.id,
          kind: track.kind,
          label: track.label || track.id,
          relativePath: track.relativePath,
          reason: "音频文件在导出时不可读或存在不安全符号链接，已跳过",
        });
        continue;
      }
      const ext = (track.extension ?? path.posix.extname(track.relativePath)).toLowerCase();
      if (!SUPPORTED_AUDIO_EXTENSIONS.has(ext)) {
        audioSkippedCount += 1;
        audioWarnings.push({
          trackId: track.id,
          kind: track.kind,
          label: track.label || track.id,
          relativePath: track.relativePath,
          reason: `不支持的音频扩展名（${ext || "无"}），已跳过`,
        });
        continue;
      }

      let sourceDur = track.sourceDurationSeconds;
      if (sourceDur === null && track.effectiveDurationSeconds === null && !ctx.skipFfmpegBinaryCheck) {
        const probed = await probeAudioFile(audioCheck.realPath, {
          ffmpegPath: ctx.input?.ffmpegPath,
          allowFfmpegFallback: true,
        });
        if (probed.valid && probed.durationSeconds !== null && probed.durationSeconds > 0) {
          sourceDur = probed.durationSeconds;
        }
      }

      let endSeconds = track.endSeconds;
      let effectiveSeconds = track.effectiveDurationSeconds;
      if (track.hasExplicitEnd && endSeconds !== null) {
        effectiveSeconds = Math.max(0, endSeconds - track.startSeconds);
        if (!track.loop && sourceDur !== null && sourceDur > 0) {
          const playable = Math.max(0, sourceDur - track.trimStartSeconds);
          effectiveSeconds = Math.min(effectiveSeconds, playable);
          endSeconds = Number((track.startSeconds + effectiveSeconds).toFixed(6));
        }
        effectiveSeconds = Number(effectiveSeconds.toFixed(6));
      } else if (sourceDur !== null && sourceDur > 0) {
        effectiveSeconds = Number(Math.max(0, sourceDur - track.trimStartSeconds).toFixed(6));
        endSeconds = Number((track.startSeconds + effectiveSeconds).toFixed(6));
      }

      if (endSeconds === null || effectiveSeconds === null || !Number.isFinite(effectiveSeconds) || effectiveSeconds <= 0) {
        audioSkippedCount += 1;
        audioWarnings.push({
          trackId: track.id,
          kind: track.kind,
          label: track.label || track.id,
          relativePath: track.relativePath,
          reason: track.issueMessage ?? "音频有效播放时长为 0 秒或无法探测时长，已跳过",
        });
        continue;
      }

      planAudioClips.push({
        id: track.id,
        kind: track.kind,
        label: track.label || track.id,
        relativePath: track.relativePath,
        absolutePath: audioCheck.realPath,
        extension: ext,
        fileName: path.posix.basename(track.relativePath),
        startSeconds: track.startSeconds,
        endSeconds,
        effectiveSeconds,
        trimStartSeconds: track.trimStartSeconds,
        sourceDurationSeconds: sourceDur,
        volume: track.volume,
        muted: false,
        fadeInSeconds: track.fadeInSeconds,
        fadeOutSeconds: track.fadeOutSeconds,
        loop: track.loop,
        stagedMediaAbsolutePath: null,
        packageMediaRelativePath: null,
      });
      audioByKind[track.kind] += 1;
    }

    // 路线 1：将活跃音频素材去重暂存复制到 <staging>/音频素材/（安全唯一文件名）。
    let stagedAudioDirRelPath: string | null = null;
    const stagedAudioRelFilesToVerify: string[] = [];
    if (wantCrossPlatform && planAudioClips.length > 0) {
      const audioDirName = "音频素材";
      const audioStagingDir = path.join(stagingDir, audioDirName);
      await mkdir(audioStagingDir, { recursive: true });
      const stagedBySource = new Map<string, { fileName: string; absPath: string }>();
      const usedAudioNames = new Set<string>();
      const normKey = (value: string): string => (process.platform === "win32" ? value.toLowerCase() : value);

      for (const audioClip of planAudioClips) {
        if (signal.aborted) {
          await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
          throw new TaskCancelledError();
        }
        const sourceKey = normKey(audioClip.absolutePath);
        const existing = stagedBySource.get(sourceKey);
        if (existing !== undefined) {
          audioClip.fileName = existing.fileName;
          audioClip.stagedMediaAbsolutePath = existing.absPath;
          audioClip.packageMediaRelativePath = `./${audioDirName}/${existing.fileName}`;
          continue;
        }
        const baseName = audioClip.fileName;
        const ext = path.extname(baseName);
        const stem = baseName.slice(0, baseName.length - ext.length) || "audio";
        let candidateName = baseName;
        let suffix = 2;
        while (usedAudioNames.has(normKey(candidateName))) {
          candidateName = `${stem}_${suffix}${ext}`;
          suffix += 1;
        }
        const checkedAudio = validateExportMediaFileName(candidateName, audioStagingDir, "音频素材文件名");
        if (!checkedAudio.ok) {
          await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
          failStage(stages, 1);
          await onStageUpdate(stages, checkedAudio.message);
          return failure("export-invalid-filename", checkedAudio.message);
        }
        await copyFile(audioClip.absolutePath, checkedAudio.destPath);
        usedAudioNames.add(normKey(candidateName));
        stagedBySource.set(sourceKey, { fileName: candidateName, absPath: checkedAudio.destPath });
        stagedAudioRelFilesToVerify.push(path.join(audioDirName, candidateName));
        audioClip.fileName = candidateName;
        audioClip.stagedMediaAbsolutePath = checkedAudio.destPath;
        audioClip.packageMediaRelativePath = `./${audioDirName}/${candidateName}`;
      }
      stagedAudioDirRelPath = audioDirName;
    }

    // 同步重新推导基于时间线起止的双语字幕队列（杜绝 0s 飘字与 0.2s 叠字）。
    const exportSubtitles = buildExportSubtitleCues(planClips, sequence.view.subtitles);

    const exportRelPath = path.posix.join(exportDirName, path.basename(finalDir));
    const versionNotice = `确认顺序表版本：${sequence.view.sequenceFingerprint}\n确认版本更新时间：${sequence.view.updatedAt}\n\n`;
    const sequenceSnapshot = {
      schemaVersion: 2,
      sequenceFingerprint: sequence.view.sequenceFingerprint,
      sequenceUpdatedAt: sequence.view.updatedAt,
      fps,
      aspectRatio,
      usages: sequence.view.usages.map(({ order, usageId, shotId, storyboardIds, clipType, draftRelativePath, trimStartSeconds, trimEndSeconds, audioEnabled, audioVolume, fitModeOverride, note }) => ({
        order,
        usageId,
        shotId,
        storyboardIds: [...storyboardIds],
        clipType,
        ...(draftRelativePath === null ? {} : { draftRelativePath }),
        ...(trimStartSeconds === 0 ? {} : { trimStartSeconds }),
        ...(trimEndSeconds === null ? {} : { trimEndSeconds }),
        audioEnabled,
        audioVolume,
        ...(fitModeOverride === null ? {} : { fitModeOverride }),
        ...(note === null ? {} : { note }),
      })),
      subtitles: sequence.view.subtitles,
      audioTracksExtension: sequence.view.audioTracksExtension,
    };

    await writeFile(path.join(stagingDir, "顺序表快照.json"), `${JSON.stringify(sequenceSnapshot, null, 2)}\n`, "utf8");
    const stagedManifestPath = path.join(stagingDir, "00_素材包清单.md");
    await writeFile(
      stagedManifestPath,
      versionNotice + renderManifest(rows, exportSubtitles, exportedAt, exportRelPath, {
        clips: planAudioClips,
        warnings: audioWarnings,
        mutedCount: audioMutedCount,
      }),
      "utf8",
    );

    let otioRel: string | undefined;
    let fcp7Rel: string | undefined;
    let srtRel: string | undefined;
    let assRel: string | undefined;
    let mp4Rel: string | undefined;
    let missingReportRel: string | undefined;

    if (wantCrossPlatform) {
      const otioName = "成片时间线.otio";
      const fcp7Name = "成片时间线.fcpxml";
      const srtName = "双语字幕.srt";
      const assName = "双语字幕.ass";
      await writeFile(
        path.join(stagingDir, otioName),
        renderOtioTimeline({
          name: `成片交付-${stamp}`,
          fps,
          aspectRatio,
          clips: planClips,
          subtitles: exportSubtitles,
          audioClips: planAudioClips,
        }),
        "utf8",
      );
      await writeFile(
        path.join(stagingDir, fcp7Name),
        renderFcp7Xml({
          name: `成片交付-${stamp}`,
          fps,
          aspectRatio,
          clips: planClips,
          audioClips: planAudioClips,
        }),
        "utf8",
      );
      await writeFile(path.join(stagingDir, srtName), renderSrt(exportSubtitles, aspectRatio), "utf8");
      await writeFile(path.join(stagingDir, assName), renderAss(exportSubtitles, aspectRatio), "utf8");
      otioRel = otioName;
      fcp7Rel = fcp7Name;
      srtRel = srtName;
      assRel = assName;
    }

    if (missingStrategy === "skip-missing" && skippedGapRows.length > 0) {
      missingReportRel = "02_缺口清单.md";
      await writeFile(path.join(stagingDir, missingReportRel), renderMissingGapReport(skippedGapRows), "utf8");
    }

    if (wantMp4) {
      let resolvedPath = ctx.input?.ffmpegPath ?? null;
      if (!ctx.skipFfmpegBinaryCheck) {
        const res = resolveFfmpegExecutable({ configuredPath: ctx.input?.ffmpegPath });
        if (!res.found || res.path === null) {
          await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
          failStage(stages, 1);
          await onStageUpdate(stages, res.message);
          return failure("export-ffmpeg-missing", res.message);
        }
        resolvedPath = res.path;
      }
      const assForBurn = burnSubtitles && exportSubtitles.length > 0
        ? (assRel ? path.join(stagingDir, assRel) : path.join(stagingDir, ".burn-subtitles.ass"))
        : null;
      if (assForBurn !== null && !assRel) {
        await writeFile(assForBurn, renderAss(exportSubtitles, aspectRatio), "utf8");
      }
      const mp4Res = await runFfmpegMp4Pipeline({
        ffmpegPath: resolvedPath ?? "ffmpeg-stub",
        stagingDir,
        clips: planClips,
        audioClips: planAudioClips,
        aspectRatio,
        fps,
        assPath: assForBurn,
        fontsDir: assForBurn !== null ? resolveBundledFontsDir() : null,
        signal,
        executor: ctx.ffmpegExecutor,
      });
      // D3-06: 先判断取消信号再判失败，确保取消导出稳定落入 cancelled 而非误报 export-ffmpeg-failed。
      if (signal.aborted) {
        await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
        throw new TaskCancelledError();
      }
      if (!mp4Res.ok || mp4Res.outputMp4Path === null) {
        await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
        failStage(stages, 1);
        const msg = mp4Res.errorMessage ?? "FFmpeg 直出 MP4 失败。";
        await onStageUpdate(stages, msg);
        return failure("export-ffmpeg-failed", msg);
      }
      // I-3：Phase 2 落盘验真后，在原子改名前清除 .ffmpeg-parts/ 与临时 .burn-subtitles.ass，不残留巨大碎片。
      await rm(path.join(stagingDir, ".ffmpeg-parts"), { recursive: true, force: true }).catch(() => undefined);
      if (assForBurn !== null && !assRel) {
        await rm(assForBurn, { force: true }).catch(() => undefined);
      }
      mp4Rel = path.basename(mp4Res.outputMp4Path);
    }

    const audioMixedIntoMp4 = mp4Rel !== undefined && planAudioClips.length > 0;

    // 落盘前预写 01_粗剪顺序说明.md 初稿并核验关键交付物完整性。
    await writeFile(
      path.join(stagingDir, "01_粗剪顺序说明.md"),
      versionNotice + renderInstructions(rows, { generated: false, degraded: true, reason: "待路线 3 确认" }, {
        hasOtio: otioRel !== undefined,
        hasMp4: mp4Rel !== undefined,
        missingSkipped: missingReportRel !== undefined,
        audioClips: planAudioClips,
        audioWarnings,
        audioMutedCount,
        audioStagedDirRelPath: stagedAudioDirRelPath,
        audioMixedIntoMp4,
      }),
      "utf8",
    );

    if (ctx.beforeAtomicCommit !== undefined) {
      await ctx.beforeAtomicCommit(stagingDir);
    }
    if (signal.aborted) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      throw new TaskCancelledError();
    }

    const requiredFiles = ["顺序表快照.json", "00_素材包清单.md", "01_粗剪顺序说明.md", ...stagedAudioRelFilesToVerify];
    if (otioRel) requiredFiles.push(otioRel, fcp7Rel!, srtRel!, assRel!);
    if (mp4Rel) requiredFiles.push(mp4Rel);
    for (const fileName of requiredFiles) {
      const full = path.join(stagingDir, fileName);
      const minSize = fileName === srtRel && exportSubtitles.length === 0 ? 0 : 1;
      if (!existsSync(full) || statSync(full).size < minSize) {
        await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
        failStage(stages, 1);
        const msg = `暂存交付核验失败，缺少产物：${fileName}`;
        await onStageUpdate(stages, msg);
        return failure("export-staging-incomplete", msg);
      }
    }

    // 同卷原子改名正式提交：.tmp-export-<id> → 成片交付-<stamp>
    const previousStagingDir = stagingDir;
    await rename(previousStagingDir, finalDir);
    stagingDir = null;
    committedDir = finalDir;
    const remapCommittedPath = (candidate: string): string =>
      candidate === previousStagingDir
        ? finalDir
        : candidate.startsWith(previousStagingDir + path.sep)
          ? path.join(finalDir, candidate.slice(previousStagingDir.length + 1))
          : candidate;
    for (const row of rows) {
      if (row.view.selection.absolutePath !== null) {
        row.view.selection.absolutePath = remapCommittedPath(row.view.selection.absolutePath);
      }
      if (row.view.stillImage.absolutePath !== null) {
        row.view.stillImage.absolutePath = remapCommittedPath(row.view.stillImage.absolutePath);
      }
    }
    for (const audioClip of planAudioClips) {
      if (audioClip.stagedMediaAbsolutePath) {
        audioClip.stagedMediaAbsolutePath = remapCommittedPath(audioClip.stagedMediaAbsolutePath);
      }
    }
    completeStage(stages, 1);
    await onStageUpdate(stages, `交付包已原子落盘（${copied} 段复制、${missing} 段占位/跳过）：${finalDir}`);

    /* -------- 阶段 3：可选剪映草稿（严格排在路线 1/2 原子改名之后顺序执行） -------- */
    await enterStage(stages, 2, wantJianying ? "正在顺序生成剪映草稿" : "正在核对最终交付说明", onStageUpdate, signal);
    const manifestPath = path.join(committedDir, "00_素材包清单.md");
    const instructionsPath = path.join(committedDir, "01_粗剪顺序说明.md");
    let jianying: ExportDraftSuccess | ExportDraftDegraded;

    if (!wantJianying) {
      jianying = { generated: false, degraded: false, reason: "本次未勾选 Windows 剪映草稿导出路线。" };
    } else {
      const skipped = [
        ...rows
          .filter((row) => row.skippedReason !== undefined)
          .map((row) => ({ shotKey: row.view.shotKey ?? row.view.shotId, reason: row.skippedReason! })),
        ...rows
          .filter((row) => row.skippedReason === undefined && row.view.clipType !== "video")
          .map((row) => ({
            shotKey: row.view.shotKey ?? row.view.shotId,
            reason: "非视频静图片段（剪映草稿当前仅导入视频片段）",
          })),
      ];
      const draftable = rows.filter((row) => row.skippedReason === undefined && row.view.clipType === "video");
      if (draftable.length === 0) {
        jianying = {
          generated: false,
          degraded: true,
          reason: "没有任何可进剪映草稿的视频段（全部镜头缺素材、不可用或仅为静图）；跨平台交付包仍完整保留。",
        };
      } else {
        const planClipByUsageId = new Map<string, ExportPlanClip>(planClips.map((clip) => [clip.usageId, clip]));
        let draftCursor = 0;
        const draftClipsForSubtitles: ExportPlanClip[] = [];
        const segments: ExportDraftSegment[] = draftable.map((row) => {
          const durationMicros = Math.round(row.effectiveSeconds! * 1_000_000);
          const draftStartSeconds = Number((draftCursor / 1_000_000).toFixed(6));
          const draftEndSeconds = Number(((draftCursor + durationMicros) / 1_000_000).toFixed(6));
          const draftDurationSeconds = Number((durationMicros / 1_000_000).toFixed(6));
          const sourceDurationMicros = row.view.selection.durationSeconds !== null
            ? Math.round(row.view.selection.durationSeconds * 1_000_000)
            : durationMicros;
          const segment: DraftSegment = {
            row: {
              cutOrder: row.view.order,
              watchOrder: row.view.order,
              shotKey: row.view.shotKey ?? row.view.shotId,
              storyboardNames: row.view.storyboardNames,
              videoFile: row.view.selection.fileName!,
              videoIdentity:
                row.view.selection.identity === null
                  ? null
                  : {
                      category: "video",
                      objectId: row.view.selection.identity.objectId,
                      purpose: row.view.selection.identity.purpose,
                    },
              availability: row.view.selection.status,
              durationSeconds: draftDurationSeconds,
              startSeconds: draftStartSeconds,
              endSeconds: draftEndSeconds,
            },
            sourceAbsolutePath: row.view.selection.absolutePath!,
            durationMicros,
            targetStartMicros: draftCursor,
            videoSize: mp4VideoTrackSize(row.view.selection.absolutePath!),
          };
          const baseClip = planClipByUsageId.get(row.view.usageId);
          draftClipsForSubtitles.push(
            baseClip !== undefined
              ? {
                  ...baseClip,
                  effectiveSeconds: draftDurationSeconds,
                  startSeconds: draftStartSeconds,
                  endSeconds: draftEndSeconds,
                }
              : {
                  order: row.view.order,
                  usageId: row.view.usageId,
                  shotId: row.view.shotId,
                  shotKey: row.view.shotKey ?? row.view.shotId,
                  storyboardNames: row.view.storyboardNames,
                  clipType: "video",
                  fitMode: row.view.fitModeOverride ?? "contain",
                  segmentDirName: segmentDirectoryName(row),
                  timelineClipName: row.view.usageId,
                  sourceDurationSeconds: row.view.selection.durationSeconds ?? draftDurationSeconds,
                  trimStartSeconds: row.view.trimStartSeconds,
                  trimEndSeconds: row.view.trimEndSeconds,
                  effectiveSeconds: draftDurationSeconds,
                  startSeconds: draftStartSeconds,
                  endSeconds: draftEndSeconds,
                  stagedMediaAbsolutePath: row.view.selection.absolutePath,
                  packageMediaRelativePath: null,
                  fileName: row.view.selection.fileName,
                  audioEnabled: row.view.audioEnabled,
                  audioVolume: row.view.audioVolume,
                  hasAudioStream: false,
                  missing: false,
                  missingReason: undefined,
                },
          );
          draftCursor += durationMicros;
          return {
            segment,
            trimStartMicros: Math.round(row.view.trimStartSeconds * 1_000_000),
            sourceDurationMicros,
          };
        });
        // D3-07: 按仅含视频片段的剪映新时间轴重新投影字幕，彻底消除前置静图导致的字幕整体错位。
        const draftSubtitles = buildExportSubtitleCues(draftClipsForSubtitles, sequence.view.subtitles);
        const draftUsageIds = new Set(draftable.map((row) => row.view.usageId));
        const skippedSubtitleCues = exportSubtitles.filter((cue) => !draftUsageIds.has(cue.anchorUsageId));
        const skippedSubtitleNotes =
          skippedSubtitleCues.length > 0
            ? [
                `已跳过 ${skippedSubtitleCues.length} 条锚定在非视频/静图片段上的字幕（剪映草稿仅导入视频片段，其余视频字幕已按新时间轴重新对齐）。`,
              ]
            : [];
        const draftName = "cranefilm-desktop-" + exportStamp(new Date());
        jianying = await draftGenerator({
          projectRoot,
          draftName,
          aspectRatio,
          segments,
          subtitles: draftSubtitles,
          ...(planAudioClips.length > 0 ? { audioClips: planAudioClips } : {}),
          ...(skippedSubtitleNotes.length > 0 ? { skippedSubtitleNotes } : {}),
          skipped,
          signal,
        });
        if (jianying.generated && skippedSubtitleNotes.length > 0) {
          const mergedWarnings = [...(jianying.warnings ?? [])];
          for (const note of skippedSubtitleNotes) {
            if (!mergedWarnings.includes(note)) mergedWarnings.push(note);
          }
          jianying = { ...jianying, warnings: mergedWarnings };
        }
      }
    }

    await atomicWriteFile(
      instructionsPath,
      versionNotice + renderInstructions(rows, jianying, {
        hasOtio: otioRel !== undefined,
        hasMp4: mp4Rel !== undefined,
        missingSkipped: missingReportRel !== undefined,
        audioClips: planAudioClips,
        audioWarnings,
        audioMutedCount,
        audioStagedDirRelPath: stagedAudioDirRelPath,
        audioMixedIntoMp4,
      }),
      { encoding: "utf8", allowedRoot: committedDir },
    );
    completeStage(stages, 2);
    await onStageUpdate(
      stages,
      jianying.generated
        ? `剪映草稿已生成：${jianying.draftName}（请在真实剪映打开核对；人工确认前按未验证对待）`
        : `导出已完成：${jianying.reason}`,
    );

    const audioTracksSummary: ExportAudioTracksSummary = {
      total: resolvedAudioViews.length,
      active: planAudioClips.length,
      muted: audioMutedCount,
      skipped: audioSkippedCount,
      byKind: { ...audioByKind },
      mixedIntoMp4: audioMixedIntoMp4,
      stagedDirRelPath: stagedAudioDirRelPath,
      ...(audioWarnings.length > 0 ? { warnings: audioWarnings } : {}),
    };

    const summary: ExportSummary = {
      exportedAt,
      sequenceFingerprint: sequence.view.sequenceFingerprint!,
      sequenceUpdatedAt: sequence.view.updatedAt!,
      exportDir: committedDir,
      exportRelPath,
      manifestPath,
      instructionsPath,
      routes,
      ...(otioRel === undefined ? {} : { otioPath: path.join(committedDir, otioRel) }),
      ...(fcp7Rel === undefined ? {} : { fcp7XmlPath: path.join(committedDir, fcp7Rel) }),
      ...(srtRel === undefined ? {} : { srtPath: path.join(committedDir, srtRel) }),
      ...(assRel === undefined ? {} : { assPath: path.join(committedDir, assRel) }),
      ...(mp4Rel === undefined ? {} : { mp4Path: path.join(committedDir, mp4Rel) }),
      ...(missingReportRel === undefined ? {} : { missingReportPath: path.join(committedDir, missingReportRel) }),
      segments: { total: rows.length, copied, missing, unreviewed },
      totalDurationSeconds: planClips.reduce((sum, clip) => sum + clip.effectiveSeconds, 0),
      jianying,
      audioTracks: audioTracksSummary,
    };
    return { ok: true, data: summary };
  } catch (error: unknown) {
    if (stagingDir !== null) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    }
    if (error instanceof TaskCancelledError) {
      throw error;
    }
    const mapped = translateExportFsError(error, stagingDir ?? committedDir ?? projectRoot);
    const runningIdx = stages.findIndex((s) => s.status === "running");
    if (runningIdx >= 0) {
      failStage(stages, runningIdx);
      try {
        await onStageUpdate(stages, mapped.message);
      } catch {
        // 忽略错误回写阶段状态时的回调异常，保留真实失败原因。
      }
    }
    return failure(mapped.code, mapped.message);
  }
}
