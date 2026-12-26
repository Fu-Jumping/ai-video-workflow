import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { buildContentTree, type ContentTreeShot } from "cranefilm/lib/content-tree";
import { primaryMediaCandidate } from "cranefilm/lib/media-human-state";
import { listMediaRecords, mediaIdentityCanonicalKey, type MediaRecord } from "cranefilm/lib/media-records";
import { readMediaReviewStore } from "../persist/media-review-store.js";
import {
  buildSequenceTableView,
  readSequenceTable,
  sequenceFingerprintOf,
  type SequenceClipType,
  type SequenceFitMode,
  type SequenceRecalculationAlert,
  type SequenceSubtitleView,
} from "./sequence-store.js";
import { candidateFileInfo } from "./read-model.js";
import { deriveMediaReviewState } from "./media-review-state.js";
import { loadPendingStructureRechecksSafe, candidateNeedsStructureRecheck } from "./structure-recheck.js";
import type { StaticPreviewImage, StaticPreviewSource, StaticPreviewView } from "../../ui/lib/static-preview-contracts.js";

async function insideProject(projectRoot: string, file: string): Promise<string | null> {
  try {
    const root = await realpath(projectRoot);
    const actual = await realpath(file);
    const relative = path.relative(root, actual);
    return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ? null : actual;
  } catch {
    return null;
  }
}

async function formalText(projectRoot: string, relative: string): Promise<string | null> {
  const file = await insideProject(projectRoot, path.join(projectRoot, relative));
  if (file === null) return null;
  try {
    return await readFile(file, "utf8");
  } catch {
    return null;
  }
}

export function dialogueFromDocument(content: string): string | null {
  const lines = content.replace(/\r\n/gu, "\n").split("\n");
  const dialogue: string[] = [];
  let sectionLevel = 0;
  let inField = false;
  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/u.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const heading = line.match(/^(#{1,6})\s+(.+)$/u);
    if (heading !== null) {
      inField = false;
      if (sectionLevel > 0 && heading[1]!.length <= sectionLevel) sectionLevel = 0;
      if (/^(?:[一二三四五六七八九十\d]+[、.．]\s*)?(?:台词|对白|对白\/字幕|对白与字幕|台词与字幕)$/u.test(heading[2]!.trim())) {
        sectionLevel = heading[1]!.length;
      }
      continue;
    }
    if (/^\s*(?:[-*]\s*)?(?:\*\*)?(?:导演|内部|心理|内心|画面|动作|提示词|备注|创作说明|镜头说明)[^：:\n]{0,10}(?:\*\*)?\s*[:：]/u.test(line)) {
      inField = false;
      sectionLevel = 0;
      continue;
    }
    const field = line.match(/^\s*(?:[-*]\s*)?(?:\*\*)?(?:台词|对白|对白\/字幕|对白与字幕)(?:\*\*)?\s*[:：]\s*(.*)$/u);
    if (field !== null) {
      if (field[1]!.trim()) dialogue.push(field[1]!.trim());
      inField = true;
    } else if (sectionLevel > 0) {
      if (line.trim()) dialogue.push(line.replace(/^\s*[-*]\s+/u, "").trim());
    } else if (inField && /^\s{2,}\S/u.test(line) && !/^\s*[-*]\s/u.test(line)) {
      dialogue.push(line.trim());
    } else {
      inField = false;
    }
  }
  const text = dialogue.join("\n").trim();
  return text.length === 0 || /^(?:无|无对白|无台词|无字幕|无对白[，,、/]无字幕|none)$/iu.test(text) ? null : text;
}

async function readableName(projectRoot: string, relative: string, fallback: string): Promise<string> {
  const text = await formalText(projectRoot, relative);
  const heading = text === null ? null : text.match(/^#\s+(.+)$/mu)?.[1];
  return heading?.split(/[:：]/u).slice(1).join("：").trim() || heading?.trim() || fallback;
}

function missingImage(reason: string): StaticPreviewImage {
  return {
    status: "missing",
    fileName: null,
    absolutePath: null,
    identityKey: null,
    selectionStatus: "missing",
    humanState: "not-ready",
    reviewStatus: null,
    reviewReason: null,
    missingReason: reason,
  };
}

export interface StaticPreviewSegmentV2Extra {
  usageId: string;
  clipType: SequenceClipType;
  draftRelativePath: string | null;
  video: {
    status: "accepted" | "unreviewed" | "missing";
    fileName: string | null;
    absolutePath: string | null;
    durationSeconds: number | null;
    isDraftAsset: boolean;
  };
  audioEnabled: boolean;
  audioVolume: number;
  fitModeOverride: SequenceFitMode | null;
  recalculation: SequenceRecalculationAlert | null;
  recalculationBlocked: boolean;
  anchoredSubtitles: SequenceSubtitleView[];
}

export interface StaticPreviewViewV2 extends StaticPreviewView {
  fps: number;
  aspectRatio: string;
  bilingualSubtitles: SequenceSubtitleView[];
  obsoleteSubtitles: SequenceSubtitleView[];
  recalculationAlerts: SequenceRecalculationAlert[];
}

export async function buildStaticPreview(projectRoot: string, source: StaticPreviewSource = "confirmed"): Promise<
  { ok: true; data: StaticPreviewViewV2 } | { ok: false; error: { code: string; message: string } }
> {
  const formal = await readSequenceTable(projectRoot);
  if (formal.status === "invalid") return { ok: false, error: { code: "sequence-file-invalid", message: "正式顺序表损坏，已保留原文件。" } };
  const table = formal.table;
  const sequence = await buildSequenceTableView(projectRoot, table);
  if (!sequence.ok) return sequence;
  const tree = await buildContentTree(projectRoot);
  const shots = new Map<string, ContentTreeShot>(tree.shots.map((shot) => [shot.shotId, shot]));
  const records = new Map<string, MediaRecord>((await listMediaRecords(projectRoot)).map((record) => [mediaIdentityCanonicalKey(record.identity), record]));
  const review = await readMediaReviewStore(projectRoot);
  const { pending } = await loadPendingStructureRechecksSafe(projectRoot);
  const segments: Array<StaticPreviewView["segments"][number] & StaticPreviewSegmentV2Extra> = [];

  for (const [index, segment] of sequence.view.usages.entries()) {
    const shot = shots.get(segment.shotId);
    const storyboards = shot?.storyboards.filter((item) => segment.storyboardIds.length === 0 || segment.storyboardIds.includes(item.document.storyboardId)) ?? [];
    let image = missingImage(
      segment.draftRelativePath !== null
        ? "自由素材视频未绑定分镜关键帧。"
        : (shot === undefined ? "镜头已不在当前内容树中。" : "关联关键帧没有当前选用的静态图。未自动选择其他候选。"),
    );
    const rawKeyframes = [...new Set(storyboards.flatMap((item) => item.document.keyframes.map((keyframe) => keyframe.id)))];
    const keyframes = rawKeyframes.length > 0 ? rawKeyframes : (segment.draftRelativePath === null ? ["keyframe-01"] : []);
    let fallbackImage: StaticPreviewImage | null = null;
    for (const keyframe of keyframes) {
      const identityKey = mediaIdentityCanonicalKey({ category: "keyframe", objectId: segment.shotId, purpose: keyframe.replace("keyframe-", "关键帧-") });
      const record = records.get(identityKey);
      const candidate = record === undefined ? undefined : primaryMediaCandidate(record);
      if (record === undefined || candidate === undefined) continue;
      const info = await candidateFileInfo(projectRoot, record, candidate);
      const actual = info.absolutePath === undefined ? null : await insideProject(projectRoot, info.absolutePath);
      const state = deriveMediaReviewState({
        record,
        candidate,
        currentSha256: actual === null ? undefined : info.sha256,
        review,
        structurePending: candidateNeedsStructureRecheck(pending, record, candidate),
      });
      const available = actual !== null && /\.(?:png|jpe?g|webp|gif|avif)$/iu.test(candidate.fileName) && candidate.reviewStatus !== "rejected";
      const candidateImage: StaticPreviewImage = {
        status: available ? "available" : "missing",
        fileName: candidate.fileName,
        absolutePath: available ? actual : null,
        identityKey,
        selectionStatus: !available ? "missing" : state.humanState === "accepted" ? "accepted" : "unreviewed",
        humanState: state.humanState,
        reviewStatus: candidate.reviewStatus,
        reviewReason: state.reviewReason ?? null,
        missingReason: available
          ? null
          : candidate.reviewStatus === "rejected"
            ? "当前选用静态图已被拒绝。"
            : actual === null
              ? "当前选用静态图文件缺失或不在项目内。"
              : "当前选用文件不是支持的静态图。",
      };
      if (available) {
        image = candidateImage;
        break;
      }
      if (fallbackImage === null) {
        fallbackImage = candidateImage;
      }
    }
    if (image.status !== "available" && fallbackImage !== null) {
      image = fallbackImage;
    }

    const dialogue: string[] = [];
    for (const storyboard of storyboards) {
      const content = shot?.document.isSingleFile
        ? storyboard.document.raw
        : await formalText(projectRoot, storyboard.relPath);
      const text = content === null ? null : dialogueFromDocument(content);
      if (text !== null) dialogue.push(text);
    }

    const anchoredSubtitles = sequence.view.subtitles.filter((sub) => sub.anchorUsageId === segment.usageId);
    const mediaDuration = segment.selection.effectiveSeconds;
    const explicitDuration = segment.trimEndSeconds === null ? null : segment.trimEndSeconds - segment.trimStartSeconds;
    const duration = segment.recalculationBlocked ? null : (mediaDuration ?? explicitDuration);
    const validDuration = !segment.recalculationBlocked && duration !== null && Number.isFinite(duration) && duration > 0;
    const invalidDuration = segment.recalculationBlocked || (duration !== null && !validDuration);

    const scene = tree.scenes.find((item) => item.sceneId === segment.sceneId);
    const group = tree.groups.find((item) => item.sceneId === segment.sceneId && item.groupId === segment.groupId);
    const fallbackShotName = segment.draftRelativePath !== null
      ? path.posix.basename(segment.draftRelativePath)
      : segment.shotId.replace("shot-", "镜头-");

    segments.push({
      id: `${index}:${segment.shotId}`,
      usageId: segment.usageId,
      order: index + 1,
      shotId: segment.shotId,
      shotName: shot?.document.displayName ?? fallbackShotName,
      sceneId: segment.sceneId,
      sceneName: scene === undefined ? null : await readableName(projectRoot, scene.overviewRelPath, scene.sceneId.replace("scene-", "场-")),
      groupId: segment.groupId,
      groupName: group === undefined ? null : await readableName(projectRoot, group.overviewRelPath, group.groupId.replace("group-", "镜头组-")),
      storyboardIds: [...segment.storyboardIds],
      storyboardNames: storyboards.map((item) => item.document.displayName ?? item.document.storyboardId.replace("storyboard-", "分镜-")),
      clipType: segment.clipType,
      draftRelativePath: segment.draftRelativePath,
      image,
      video: {
        status: segment.selection.status,
        fileName: segment.selection.fileName,
        absolutePath: segment.selection.absolutePath,
        durationSeconds: segment.selection.durationSeconds,
        isDraftAsset: segment.selection.isDraftAsset ?? false,
      },
      audioEnabled: segment.audioEnabled,
      audioVolume: segment.audioVolume,
      fitModeOverride: segment.fitModeOverride,
      recalculation: segment.recalculation,
      recalculationBlocked: segment.recalculationBlocked,
      anchoredSubtitles,
      subtitle: dialogue.length === 0 ? null : dialogue.join("\n"),
      missingSubtitleReason: dialogue.length === 0 ? "正式分镜未提供明确台词或对白；不从画面、导演说明或提示词推测字幕。" : null,
      plannedDurationSeconds: validDuration ? duration : null,
      durationKnown: validDuration,
      durationBasis: mediaDuration !== null ? "selected-media" : validDuration ? "explicit-trim" : "unknown",
      durationReason: validDuration
        ? null
        : segment.recalculationBlocked
          ? (segment.recalculation?.message ?? "素材缩短导致裁切窗口无效。")
          : invalidDuration
            ? "有效裁切时长不大于零。"
            : "素材有效时长未知，且顺序表没有明确裁切出点。",
      effectiveTrim: { startSeconds: segment.trimStartSeconds, endSeconds: validDuration ? segment.trimStartSeconds + duration! : null },
      canPlay: !invalidDuration,
      unavailableReason: segment.recalculationBlocked ? (segment.recalculation?.message ?? "裁切范围因素材变短阻断。") : (invalidDuration ? "裁切范围不可播放。" : null),
      isUnsavedDraft: false,
    });
  }

  return {
    ok: true,
    data: {
      source,
      fps: sequence.view.fps,
      aspectRatio: sequence.view.aspectRatio,
      sequenceFingerprint: sequenceFingerprintOf(formal.table),
      sequenceUpdatedAt: formal.table?.updatedAt ?? null,
      previewFingerprint: sequenceFingerprintOf(table),
      segments,
      totalDurationSeconds: segments.every((segment) => segment.durationKnown) ? segments.reduce((sum, segment) => sum + segment.plannedDurationSeconds!, 0) : null,
      canPlay: segments.length > 0 && segments.some((segment) => segment.canPlay),
      bilingualSubtitles: sequence.view.subtitles,
      obsoleteSubtitles: sequence.view.obsoleteSubtitles,
      recalculationAlerts: sequence.view.recalculationAlerts,
    },
  };
}
