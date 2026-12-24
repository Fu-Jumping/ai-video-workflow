import type { AudioTrackKind, SequenceClipType, SequenceFitMode } from "../project/sequence-store.js";

export type ExportRouteId = "cross-platform" | "ffmpeg-mp4" | "jianying-draft";
export type MissingClipStrategy = "still-placeholder" | "skip-missing";

export interface ExportPreflightIssue {
  id: string;
  level: "blocker" | "warning";
  code: string;
  message: string;
  usageId?: string;
  shotId?: string;
  audioTrackId?: string;
  audioKind?: AudioTrackKind;
  actionHint?: string;
}

export interface ExportPreflightAudioSummary {
  total: number;
  active: number;
  muted: number;
  missing: number;
  unreadable: number;
  byKind: {
    dubbing: number;
    bgm: number;
    sfx: number;
  };
}

export interface ExportPreflightReport {
  canProceed: boolean;
  sequenceFingerprint: string | null;
  totalUsages: number;
  missingCount: number;
  unreviewedCount: number;
  needsRecheckCount: number;
  placeholderStillCount: number;
  intentionalStillCount: number;
  /** 仅当确实存在缺视频段（missingCount > 0）时为 true；纯未审/待重看时不冗余展示缺片处理选择。 */
  needsMissingStrategyChoice: boolean;
  blockers: ExportPreflightIssue[];
  warnings: ExportPreflightIssue[];
  /** 可选非阻断音频预检警告（缺音频、不可读、0 时长等），供预检面板独立分栏或汇总展示。 */
  audioWarnings?: ExportPreflightIssue[];
  /** 缺失或不可读音轨的 ID 清单。 */
  missingAudioTrackIds?: string[];
  /** 可选音轨预检数量汇总。 */
  audioSummary?: ExportPreflightAudioSummary;
  summary: {
    readyVideoCount: number;
    stillCount: number;
    totalDurationSeconds: number | null;
    aspectRatio: string;
    fps: number;
    activeAudioClipCount?: number;
  };
}

export type ExportPreflight = ExportPreflightReport;

/** 供 FFmpeg filter_complex、OTIO、FCP7 XML 与剪映草稿统一消费的导出音轨片段计划项。 */
export interface ExportPlanAudioClip {
  id: string;
  kind: AudioTrackKind;
  label: string;
  /** 项目内 POSIX 相对路径（如 assets/library/audio/bgm_a1b2c3d4.mp3）。 */
  relativePath: string;
  /** 经符号链接 containment 校验后的物理绝对路径。 */
  absolutePath: string;
  /** 小写含点扩展名（如 .mp3 / .wav）。 */
  extension: string;
  /** 展示与清单用基础文件名。 */
  fileName: string;
  /** 在成片时间线上的起点（秒，>= 0）。 */
  startSeconds: number;
  /** 在成片时间线上的终点（秒，>= startSeconds）。 */
  endSeconds: number;
  /** 在成片时间线上的有效播放时长（秒，endSeconds - startSeconds）。 */
  effectiveSeconds: number;
  /** 音频源内裁切入点（秒，>= 0）。 */
  trimStartSeconds: number;
  /** 源音频物理总时长（秒）；无法探测时为 null。 */
  sourceDurationSeconds: number | null;
  /** 线性音量倍率（0..2，1 为原音量）。 */
  volume: number;
  /** 是否静音。 */
  muted: boolean;
  /** 淡入时长（秒，0..30）。 */
  fadeInSeconds: number;
  /** 淡出时长（秒，0..30）。 */
  fadeOutSeconds: number;
  /** 是否在区间内循环铺满（主要用于背景音乐 BGM）。 */
  loop: boolean;
  /** 路线 1 暂存复制到 `<staging>/音频素材/...` 后的绝对路径（未暂存时可省略或为 null）。 */
  stagedMediaAbsolutePath?: string | null;
  /** 相对于交付包根目录的 POSIX 路径（如 `./音频素材/bgm_a1b2c3d4.mp3`）。 */
  packageMediaRelativePath?: string | null;
}

export interface ExportAudioTrackWarning {
  trackId: string;
  kind: AudioTrackKind;
  label: string;
  relativePath?: string | null;
  reason: string;
}

/** 导出回执中多轨音频混音/交付统计（由 export.ts 填充，delivery-export-receipt.tsx 展示）。 */
export interface ExportAudioTracksSummary {
  total: number;
  active: number;
  muted: number;
  skipped: number;
  byKind: {
    dubbing: number;
    bgm: number;
    sfx: number;
  };
  mixedIntoMp4?: boolean;
  stagedDirRelPath?: string | null;
  warnings?: ExportAudioTrackWarning[];
}

export interface ExportSummaryAudioExtension {
  audioTracks?: ExportAudioTracksSummary;
}

export interface ExportPlanClip {
  order: number;
  usageId: string;
  shotId: string;
  shotKey: string;
  storyboardNames: string[];
  clipType: SequenceClipType;
  fitMode: SequenceFitMode;
  /** 片段目录名，如 01_镜头-001 或 01_镜头-001_2 */
  segmentDirName: string;
  /** 唯一时间线片段标识，防止达芬奇将同源闪回复用片段错误合并。 */
  timelineClipName: string;
  /** 源物理总时长（秒）；静图或未知为 null。 */
  sourceDurationSeconds: number | null;
  trimStartSeconds: number;
  trimEndSeconds: number | null;
  effectiveSeconds: number;
  startSeconds: number;
  endSeconds: number;
  /** 复制进暂存包的绝对路径（视频或静图），缺失时为 null。 */
  stagedMediaAbsolutePath: string | null;
  /** 相对于交付包根目录的 POSIX 路径（如 ./01_镜头-001/镜头-001_v001_c01.mp4）。 */
  packageMediaRelativePath: string | null;
  fileName: string | null;
  audioEnabled: boolean;
  audioVolume: number;
  hasAudioStream?: boolean;
  missing: boolean;
  missingReason?: string;
}

export interface ExportSubtitleCue {
  id: string;
  anchorUsageId: string;
  speaker: string;
  primaryText: string;
  secondaryText: string;
  startSeconds: number;
  endSeconds: number;
}

/** 将 Node/Windows 文件系统常见错误转译为大白话中文提示。 */
export function translateExportFsError(error: unknown, targetPath?: string): { code: string; message: string } {
  const errCode = typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code ?? "")
    : "";
  const rawMessage = error instanceof Error ? error.message : String(error);
  const hintPath = targetPath ? `（目标位置：${targetPath}）` : "";

  if (errCode === "ENOSPC") {
    return {
      code: "export-disk-full",
      message: `磁盘空间不足，无法写入导出文件${hintPath}。请清理该磁盘可用空间后重试。`,
    };
  }
  if (errCode === "EPERM" || errCode === "EACCES") {
    return {
      code: "export-permission-denied",
      message: `没有目标目录写入权限或被安全软件拦住${hintPath}。请检查文件夹权限或关闭占用后再试。`,
    };
  }
  if (errCode === "EBUSY") {
    return {
      code: "export-file-busy",
      message: `导出目标文件或播放器正在占用资源${hintPath}。请先关闭正在播放或打开该目录的程序后再试。`,
    };
  }
  if (errCode === "ENOENT") {
    return {
      code: "export-source-missing",
      message: `找不到源素材或目标目录已移动${hintPath}。请刷新顺序表核对素材状态后重试。`,
    };
  }
  return {
    code: "export-failed",
    message: `导出执行失败：${rawMessage}`,
  };
}
