import { buildSequenceTableView, MIN_CLIP_DURATION_SECONDS } from "../project/sequence-store.js";
import { resolveFfmpegExecutable } from "./ffmpeg-runner.js";
import type { ExportPreflightIssue, ExportPreflightReport, ExportRouteId } from "./types.js";

export interface ExportPreflightOptions {
  routes?: ExportRouteId[];
  ffmpegPath?: string | null;
  skipFfmpegBinaryCheck?: boolean;
}

/**
 * 导出前预检：分级返回红灯阻断（必须先修）与黄灯确认（可勾选策略继续）。
 * 规则：仅当存在缺视频片段（missingCount > 0）时才置 needsMissingStrategyChoice=true；
 * 若无缺片仅未审/待重看/暂代静图，绝不冗余要求选择缺片处理策略。
 */
export async function runExportPreflight(
  projectRoot: string,
  options: ExportPreflightOptions = {},
): Promise<ExportPreflightReport> {
  const routes = options.routes ?? ["cross-platform", "jianying-draft"];
  const seq = await buildSequenceTableView(projectRoot);
  if (!seq.ok) {
    return {
      canProceed: false,
      sequenceFingerprint: null,
      totalUsages: 0,
      missingCount: 0,
      unreviewedCount: 0,
      needsRecheckCount: 0,
      placeholderStillCount: 0,
      intentionalStillCount: 0,
      needsMissingStrategyChoice: false,
      blockers: [{ id: "seq-unavailable", level: "blocker", code: seq.error.code, message: seq.error.message }],
      warnings: [],
      summary: { readyVideoCount: 0, stillCount: 0, totalDurationSeconds: null, aspectRatio: "16:9", fps: 24 },
    };
  }

  const view = seq.view;
  const blockers: ExportPreflightIssue[] = [];
  const warnings: ExportPreflightIssue[] = [];

  if (view.usages.length === 0) {
    blockers.push({
      id: "empty-sequence",
      level: "blocker",
      code: "export-empty-sequence",
      message: "时间线目前没有任何片段，请先从镜头树或自由素材区加入片段。",
    });
  }

  let missingCount = 0;
  let unreviewedCount = 0;
  let needsRecheckCount = 0;
  let placeholderStillCount = 0;
  let intentionalStillCount = 0;
  let readyVideoCount = 0;
  let totalDuration = 0;
  let allDurationsKnown = true;

  for (const usage of view.usages) {
    if (!usage.shotExists) {
      blockers.push({
        id: `missing-shot-${usage.usageId}`,
        level: "blocker",
        code: "export-unknown-shot",
        usageId: usage.usageId,
        shotId: usage.shotId,
        message: `第 ${usage.order} 段引用的镜头「${usage.shotKey ?? usage.shotId}」已不在当前内容树中或自由路径无效。`,
        actionHint: "请在时间线上删除该失效片段或重新绑定镜头。",
      });
      allDurationsKnown = false;
      continue;
    }

    if (usage.recalculationBlocked) {
      blockers.push({
        id: `recalc-blocked-${usage.usageId}`,
        level: "blocker",
        code: "export-recalculation-blocked",
        usageId: usage.usageId,
        shotId: usage.shotId,
        message: usage.recalculation?.message ?? `第 ${usage.order} 段换片后长度不足，原裁切窗口失效。`,
        actionHint: "请拖动该片段入出点或换回更长的视频版本。",
      });
      allDurationsKnown = false;
      continue;
    }

    if (usage.clipType === "intentional_still") {
      intentionalStillCount += 1;
      if (usage.stillImage.status !== "available") {
        blockers.push({
          id: `still-missing-${usage.usageId}`,
          level: "blocker",
          code: "export-intentional-still-missing",
          usageId: usage.usageId,
          shotId: usage.shotId,
          message: `第 ${usage.order} 段为刻意定格静图，但当前关键帧/参考图缺失或被拒绝。`,
          actionHint: "请先为该镜头补齐并选用静态图。",
        });
        allDurationsKnown = false;
      } else {
        const dur = usage.selection.effectiveSeconds ?? 3;
        totalDuration += dur;
      }
      continue;
    }

    if (usage.clipType === "placeholder_still") {
      placeholderStillCount += 1;
      warnings.push({
        id: `placeholder-still-${usage.usageId}`,
        level: "warning",
        code: "preflight-placeholder-stills",
        usageId: usage.usageId,
        shotId: usage.shotId,
        message: `第 ${usage.order} 段目前使用关键帧静图暂代视频。`,
        actionHint: "导出可继续，或先补视频后再定版。",
      });
      const dur = usage.selection.effectiveSeconds ?? 3;
      totalDuration += dur;
      continue;
    }

    if (usage.clipType === "missing_placeholder" || usage.selection.status === "missing") {
      missingCount += 1;
      warnings.push({
        id: `missing-video-${usage.usageId}`,
        level: "warning",
        code: "preflight-missing-videos",
        usageId: usage.usageId,
        shotId: usage.shotId,
        message: `第 ${usage.order} 段「${usage.shotKey ?? usage.shotId}」当前缺少可用视频，请在下一步选择「静图/黑卡顶位」或「跳过缺片并生成缺口清单」。`,
        actionHint: "可选择缺片处理策略继续导出。",
      });
      const fallbackDur = usage.selection.effectiveSeconds ?? (usage.trimEndSeconds !== null ? usage.trimEndSeconds - usage.trimStartSeconds : null);
      if (fallbackDur !== null && fallbackDur > 0) totalDuration += fallbackDur;
      else allDurationsKnown = false;
      continue;
    }

    // 普通 video 片段
    if (usage.selection.effectiveSeconds === null || usage.selection.effectiveSeconds + 1e-6 < MIN_CLIP_DURATION_SECONDS) {
      blockers.push({
        id: `short-video-${usage.usageId}`,
        level: "blocker",
        code: "export-invalid-usage-duration",
        usageId: usage.usageId,
        shotId: usage.shotId,
        message: `第 ${usage.order} 段有效裁切时长不足 0.2 秒或源时长无法探测。`,
      });
      allDurationsKnown = false;
      continue;
    }

    totalDuration += usage.selection.effectiveSeconds;
    readyVideoCount += 1;

    if (
      usage.selection.reviewReason === "需要重看" ||
      usage.selection.reviewReason === "结构变化，需要重看" ||
      usage.selection.reviewReason === "媒体审核文件异常，需要重看"
    ) {
      needsRecheckCount += 1;
      warnings.push({
        id: `recheck-${usage.usageId}`,
        level: "warning",
        code: "preflight-recheck-needed",
        usageId: usage.usageId,
        shotId: usage.shotId,
        message: `第 ${usage.order} 段素材待重看（${usage.selection.reviewReason}）。`,
      });
    } else if (usage.selection.status === "unreviewed") {
      unreviewedCount += 1;
      warnings.push({
        id: `unreviewed-${usage.usageId}`,
        level: "warning",
        code: "preflight-unreviewed-clips",
        usageId: usage.usageId,
        shotId: usage.shotId,
        message: `第 ${usage.order} 段当前选用的是未审试用视频。`,
      });
    }

    if (usage.recalculation && usage.recalculation.severity === "warning") {
      warnings.push({
        id: `recalc-warn-${usage.usageId}`,
        level: "warning",
        code: "preflight-recalculation-clamped",
        usageId: usage.usageId,
        shotId: usage.shotId,
        message: usage.recalculation.message,
      });
    }
  }

  if (routes.includes("ffmpeg-mp4") && !options.skipFfmpegBinaryCheck) {
    const ffmpeg = resolveFfmpegExecutable({ configuredPath: options.ffmpegPath });
    if (!ffmpeg.found) {
      blockers.push({
        id: "ffmpeg-missing",
        level: "blocker",
        code: "export-ffmpeg-missing",
        message: ffmpeg.message,
        actionHint: "请在设置里指认外部 ffmpeg.exe 路径，或取消勾选直出 MP4 仅导出跨平台包/剪映草稿。",
      });
    }
  }

  return {
    canProceed: blockers.length === 0,
    sequenceFingerprint: view.sequenceFingerprint,
    totalUsages: view.usages.length,
    missingCount,
    unreviewedCount,
    needsRecheckCount,
    placeholderStillCount,
    intentionalStillCount,
    needsMissingStrategyChoice: missingCount > 0,
    blockers,
    warnings,
    summary: {
      readyVideoCount,
      stillCount: placeholderStillCount + intentionalStillCount,
      totalDurationSeconds: allDurationsKnown ? Number(totalDuration.toFixed(3)) : null,
      aspectRatio: view.aspectRatio,
      fps: view.fps,
    },
  };
}
