import type { SequenceClipType, SequenceFitMode } from "../project/sequence-store.js";

export type ExportRouteId = "cross-platform" | "ffmpeg-mp4" | "jianying-draft";
export type MissingClipStrategy = "still-placeholder" | "skip-missing";

export interface ExportPreflightIssue {
  id: string;
  level: "blocker" | "warning";
  code: string;
  message: string;
  usageId?: string;
  shotId?: string;
  actionHint?: string;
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
  summary: {
    readyVideoCount: number;
    stillCount: number;
    totalDurationSeconds: number | null;
    aspectRatio: string;
    fps: number;
  };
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
