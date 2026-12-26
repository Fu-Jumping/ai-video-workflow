import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rmdir } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

import {
  buildContentTree,
  findContentBlock,
  getContentBlockBody,
  parseContentBlocks,
  parseShotDocument,
  parseSingleFileShot,
  parseStoryboardDocument,
  renderManualBlock,
  replaceContentBlockBody,
  type ContentTreeShot,
  type StoryboardDocument,
} from "cranefilm/lib/content-tree";
import { assembleContentTree, readGeneratedFileHash } from "cranefilm/lib/content-assemble";
import { SCENE_OVERVIEW_FILE, SHOT_GROUP_OVERVIEW_FILE } from "cranefilm/lib/constants";
import { AVW_STRUCTURE_EDITS_BACKUPS_REL_DIR, resolveAvwSafePath, SNAPSHOTS_DIR_NAME } from "../persist/avw-paths.js";
import { saveStoryboardReceipt, type StoryboardReceipt } from "../persist/storyboard-edit-store.js";
import { structureStorePath } from "../persist/structure-edit-store.js";
import { atomicWriteFile } from "./atomic-write.js";
import { unlinkWithTransientRetry } from "./fs-transient-retry.js";
import { syncBaselineAfterDesktopWrite } from "./external-review-service.js";
import { autoZoneRanges } from "./diff-engine.js";
import { filterAssembledTouchedPaths } from "./keyframe-source-sync.js";
import { withProjectWriteLock } from "./project-write-lock.js";
import { readCreativeDurationLimit, readStoryboardReview, SCENE_GROUP_NAME_LIMIT, STORYBOARD_DURATION_LIMIT, type StoryboardBaseline, type StoryboardReviewView, type StoryboardShotView } from "./storyboard-review.js";
import type { ProjectSnapshot } from "./read-model.js";
import { createStep2SettingEntryUnlocked, scanStep2SettingsCatalog, type TopLevelSettingCategory } from "./setting-rename.js";
import { structureHash } from "./structure-model.js";
import { applyCascadeImpactUnlocked } from "./cascade-engine.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const textValue = z.string().max(4_000);
const singleLine = z.string().max(240);

export const storyboardSaveInputSchema = z.object({
  shotId: z.string().min(1).max(120),
  baseline: z.object({
    summarySha256: digest,
    segments: z.array(z.object({ relPath: z.string().min(1), sha256: digest }).strict()).max(6),
  }).strict(),
  shot: z.object({
    name: singleLine.optional(),
    introduction: textValue.optional(),
  }).strict().default({}),
  segments: z.array(z.object({
    relPath: z.string().min(1),
    storyboardId: z.string().min(1).optional(),
    storyboardNumber: z.number().int().positive().optional(),
    fields: z.object({
      shotSize: singleLine.optional(),
      camera: singleLine.optional(),
      action: textValue.optional(),
      movementType: singleLine.optional(),
      movement: singleLine.optional(),
      sound: singleLine.optional(),
      durationSeconds: z.number().int().min(1).max(300).nullable().optional(),
    }).strict(),
  }).strict()).max(6).default([]),
  /** 文档视图：直接提交当前正式 Markdown 原文；受保护区块与结构标识另行校验。 */
  documentEdit: z.object({
    relPath: z.string().min(1),
    sha256: digest,
    content: z.string().max(200_000),
  }).strict().optional(),
  /** 仅重试自动区块整理与自检：当上一次保存部分写盘但自检失败时恢复，不要求再次改文件。 */
  retrySelfCheck: z.boolean().optional(),
}).strict();
export type StoryboardSaveInput = z.infer<typeof storyboardSaveInputSchema>;
export type StoryboardSaveRequest = z.input<typeof storyboardSaveInputSchema>;

export interface StoryboardFileChange {
  relPath: string;
  before: string;
  after: string;
  kind: "shot" | "segment";
}

export interface StoryboardSavePlan {
  changes: StoryboardFileChange[];
  summary: ContentTreeShot;
  notes: string[];
  durationSeconds: number | null;
}

export class StoryboardEditError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

/** 可读命名项规范名与读取兼容写法（同 CLI 解析口径）。 */
const FIELD_DEFS = [
  { key: "shotSize", label: "景别", labels: ["景别", "景别与视角", "景别与拍法"] },
  { key: "camera", label: "机位与角度", labels: ["机位与角度", "机位", "视角"] },
  { key: "action", label: "画面与动作", labels: ["画面与动作", "本段画面与动作", "动作起止", "人物与位置"] },
  { key: "movementType", label: "运镜类型", labels: ["运镜类型", "拍法"] },
  { key: "movement", label: "运镜描述", labels: ["运镜描述", "运镜"] },
  { key: "sound", label: "声音", labels: ["声音", "声音提示"] },
] as const;

function plainText(value: string, label: string): string {
  const normalized = value.replace(/\r\n?/gu, "\n").trim();
  if (/<!--|-->/u.test(normalized)) throw new StoryboardEditError("storyboard-format", `${label}不能包含 HTML 注释标记。`);
  if (label === "整镜介绍" && normalized.includes("```")) throw new StoryboardEditError("storyboard-format", "整镜介绍不能包含三个连续反引号；请改用普通文字。");
  return normalized;
}

function renderItem(label: string, value: string): string {
  const lines = value.split("\n");
  return [`- ${label}：${lines[0] ?? ""}`, ...lines.slice(1).map((line) => (line.length > 0 ? `  ${line}` : ""))].join("\n");
}

/**
 * 运镜描述写回视频提示词片段：只有旧描述在该片段里恰好出现一次时才替换。
 * 找不到或出现多次时保留原文，并把实际结果写进回执说明，交由用户核对。
 */
function patchVideoPromptMovement(raw: string, document: StoryboardDocument, oldMovement: string | null, newMovement: string, notes: string[]): string {
  if (oldMovement === null || oldMovement.length === 0) {
    if (newMovement.length > 0) notes.push(`${document.relPath} 的旧视频提示词没有可唯一定位的运镜描述；已保留原片段，请核对后手动更新。`);
    return raw;
  }
  if (oldMovement === newMovement) return raw;
  const heading = raw.match(/^##\s+[^\r\n]*视频提示词[^\r\n]*$/mu);
  if (heading === null) {
    notes.push(`${document.relPath} 找不到视频提示词小节；运镜描述只写入字段，原片段未改。`);
    return raw;
  }
  const headingEnd = (heading.index ?? 0) + heading[0].length;
  const fenceStart = raw.indexOf("```", headingEnd);
  if (fenceStart < 0) {
    notes.push(`${document.relPath} 的视频提示词小节没有代码块；运镜描述只写入字段，原片段未改。`);
    return raw;
  }
  const contentStart = raw.indexOf("\n", fenceStart);
  const fenceEnd = contentStart < 0 ? -1 : raw.indexOf("```", contentStart + 1);
  if (contentStart < 0 || fenceEnd < 0) {
    notes.push(`${document.relPath} 的视频提示词代码块不完整；运镜描述只写入字段，原片段未改。`);
    return raw;
  }
  const segment = raw.slice(contentStart + 1, fenceEnd);
  const occurrences = segment.split(oldMovement).length - 1;
  if (occurrences !== 1) {
    notes.push(occurrences === 0
      ? `${document.relPath} 的视频提示词里找不到旧运镜描述「${oldMovement}」；已保留原片段，请核对后手动更新。`
      : `${document.relPath} 的视频提示词里旧运镜描述「${oldMovement}」出现 ${occurrences} 次，无法唯一定位；已保留原片段。`);
    return raw;
  }
  const nextSegment = segment.replace(oldMovement, () => newMovement);
  notes.push(`${document.relPath} 的运镜描述已同步到本段视频提示词片段。`);
  return raw.slice(0, contentStart + 1) + nextSegment + raw.slice(fenceEnd);
}

function itemForField(document: StoryboardDocument, labels: readonly string[]): { item: StoryboardDocument["segmentItems"][number] | null; ambiguous: string | null } {
  for (const label of labels) {
    const matched = document.segmentItems.filter((item) => item.label === label);
    if (matched.length > 1) return { item: null, ambiguous: label };
    if (matched.length === 1) return { item: matched[0]!, ambiguous: null };
  }
  return { item: null, ambiguous: null };
}

function replaceShotName(raw: string, name: string): string {
  const matched = raw.match(/^#\s+(.+?)\s*$/mu);
  if (!matched) throw new StoryboardEditError("storyboard-format", "镜头汇总缺少一级标题，无法写回镜头名。");
  const heading = matched[0];
  const plain = matched[1]!;
  const colon = plain.search(/[：:]/u);
  const identity = colon < 0 ? plain : plain.slice(0, colon);
  return raw.replace(heading, () => `# ${identity}：${name}`);
}

function renderIntroduction(value: string): string {
  return renderManualBlock("整镜介绍", ["```text", value, "```"].join("\n"));
}

function patchIntroduction(raw: string, value: string, notes: string[]): string {
  const normalized = plainText(value, "整镜介绍");
  const existing = findContentBlock(raw, "整镜介绍");
  if (normalized.length === 0) {
    if (existing !== null) {
      const cleared = replaceContentBlockBody(raw, "整镜介绍", "");
      if (cleared !== null) return cleared;
    }
    notes.push("整镜介绍为空，本次没有写入内容；原文件保持原样。");
    return raw;
  }
  if (existing !== null) {
    const replaced = replaceContentBlockBody(raw, "整镜介绍", ["```text", normalized, "```"].join("\n"));
    if (replaced === null) throw new StoryboardEditError("storyboard-format", "整镜介绍区块无法定位，未写入。");
    return replaced;
  }
  let text = raw;
  const beforeBlock = findContentBlock(text, "视频提示词前段");
  if (beforeBlock !== null) {
    return text.slice(0, beforeBlock.start) + renderIntroduction(normalized) + "\n\n" + text.slice(beforeBlock.start);
  }
  const section = text.match(/^##\s+三[、.]?\s*完整视频提示词\s*$/mu);
  if (section) {
    const at = (section.index ?? 0) + section[0].length;
    return text.slice(0, at) + "\n\n" + renderIntroduction(normalized) + text.slice(at);
  }
  if (!text.endsWith("\n")) text += "\n";
  return text + "\n" + renderIntroduction(normalized) + "\n";
}

export function patchStoryboardText(
  raw: string,
  document: StoryboardDocument,
  fields: Record<string, string | number | null | undefined>,
  notes: string[],
  durationLimit = STORYBOARD_DURATION_LIMIT,
): string {
  if (document.segmentBodyRange === null) throw new StoryboardEditError("storyboard-format", `${document.relPath} 缺少「本段正文」小节，未写入。`);
  const edits: Array<{ start: number; end: number; text: string }> = [];
  const appends: string[] = [];
  for (const definition of FIELD_DEFS) {
    const value = fields[definition.key];
    if (value === undefined) continue;
    const text = plainText(String(value), definition.label);
    const found = itemForField(document, definition.labels);
    if (found.ambiguous !== null) throw new StoryboardEditError("storyboard-ambiguous", `${document.relPath} 的「${found.ambiguous}」出现多次，无法确定要改哪一项；请先合并重复项。`);
    if (found.item === null) {
      appends.push(renderItem(definition.label, text));
      notes.push(`${document.relPath} 新增「${definition.label}」命名项。`);
    } else {
      edits.push({ start: found.item.start, end: found.item.end, text: `${renderItem(definition.label, text)}\n` });
      if (found.item.label !== definition.label) notes.push(`${document.relPath} 的「${found.item.label}」已按规范名「${definition.label}」维护。`);
    }
  }
  const duration = fields.durationSeconds;
  if (duration !== undefined && duration !== null) {
    const seconds = Number(duration);
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > durationLimit) {
      throw new StoryboardEditError("storyboard-duration", `分镜时长必须是 1—${durationLimit} 的整数秒。`);
    }
    const found = itemForField(document, ["分镜时长", "本段时长", "时长"]);
    if (found.ambiguous !== null) throw new StoryboardEditError("storyboard-ambiguous", `${document.relPath} 的「${found.ambiguous}」出现多次，无法确定分镜时长。`);
    const text = renderItem("分镜时长", `${seconds} 秒`);
    if (found.item === null) appends.push(text);
    else edits.push({ start: found.item.start, end: found.item.end, text: `${text}\n` });
  }
  let text = raw;
  for (const edit of edits.sort((left, right) => right.start - left.start)) {
    text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
  }
  if (appends.length > 0) {
    // 追加发生在逐项替换之后：先重解析拿到新的正文范围，避免两套字符偏移互相覆盖。
    const refreshed = parseStoryboardDocument(document.relPath, text);
    if (refreshed.segmentBodyRange === null) throw new StoryboardEditError("storyboard-format", `${document.relPath} 写回后找不到本段正文，未继续追加字段。`);
    const range = refreshed.segmentBodyRange;
    text = text.slice(0, range.end) + appends.join("\n") + "\n" + text.slice(range.end);
  }
  if (fields.movement !== undefined) {
    text = patchVideoPromptMovement(text, document, document.segmentFields.movement, plainText(String(fields.movement), "运镜描述"), notes);
  }
  const parsed = parseStoryboardDocument(document.relPath, text);
  if (parsed.issues.length > 0) {
    throw new StoryboardEditError("storyboard-format", `写回后的分镜文件不合法：${parsed.issues.map((issue) => issue.message).join("；")}`);
  }
  return text;
}

function readOptional(root: string, relPath: string): Promise<string | null> {
  return readFile(path.join(root, relPath), "utf8").catch((error: { code?: string }) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

async function findShot(root: string, shotId: string): Promise<{ tree: Awaited<ReturnType<typeof buildContentTree>>; shot: ContentTreeShot }> {
  const tree = await buildContentTree(root);
  const shot = tree.shots.find((entry) => entry.shotId === shotId);
  if (shot === undefined) throw new StoryboardEditError("storyboard-shot-missing", `当前内容树里找不到镜头 ${shotId}。`);
  return { tree, shot };
}

function assertDurationLimit(durations: Array<number | null>, durationLimit = STORYBOARD_DURATION_LIMIT): number | null {
  const known = durations.filter((value): value is number => value !== null);
  const singleOver = known.find((value) => value > durationLimit);
  if (singleOver !== undefined) {
    throw new StoryboardEditError("storyboard-duration-over-limit", `单个分镜时长 ${singleOver} 秒，超过 ${durationLimit} 秒上限；请调回 ${durationLimit} 秒以内。`);
  }
  const total = known.reduce((sum, value) => sum + value, 0);
  if (total > durationLimit) {
    throw new StoryboardEditError("storyboard-duration-over-limit", `整镜合计 ${total} 秒，超过 ${durationLimit} 秒上限；请先调整同镜其他段的分镜时长。`);
  }
  return durations.every((value) => value !== null) ? total : null;
}

function headingIdentity(title: string | null): string {
  const plain = title ?? "";
  const colon = plain.search(/[：:]/u);
  return (colon < 0 ? plain : plain.slice(0, colon)).trim();
}

function patchSingleFileSegmentText(
  raw: string,
  relPath: string,
  shotId: string,
  segmentNumber: number,
  fields: Record<string, string | number | null | undefined>,
  notes: string[],
  durationLimit = STORYBOARD_DURATION_LIMIT,
): string {
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.replace(/\r\n?/gu, "\n").split("\n");
  const targetSegRe = new RegExp(`^(#{2,3})\\s+分镜[-_\\s]*0*${segmentNumber}(?:[：:_\\s-].*)?$`, "u");
  const keyframeHeadingRe = /^(#{2,6})\s+.*关键帧/u;
  const videoLeadRe = /^(?:[-*>]|\*\*)?\s*(?:本段)?视频提示词/u;
  const avwBlockStartRe = /^\s*<!--\s*avw:(?:auto|manual):start\b/u;
  const fenceStartRe = /^\s*(`{3,}|~{3,})/u;

  let outerInFence = false;
  let outerFenceChar = "";
  let outerFenceLen = 0;
  let segStart = -1;
  let segLevel = 0;
  let segEnd = lines.length;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const fenceMatch = line.match(fenceStartRe);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!outerInFence) {
        outerInFence = true;
        outerFenceChar = marker[0]!;
        outerFenceLen = marker.length;
      } else if (marker[0] === outerFenceChar && marker.length >= outerFenceLen && line.slice(fenceMatch[0].length).trim() === "") {
        outerInFence = false;
      }
      continue;
    }
    if (outerInFence) continue;
    if (segStart < 0) {
      const segMatch = line.match(targetSegRe);
      if (segMatch) {
        segStart = i;
        segLevel = segMatch[1]!.length;
      }
      continue;
    }
    if (avwBlockStartRe.test(line)) {
      segEnd = i;
      break;
    }
    const anyHeading = line.match(/^(#{1,6})\s+/u);
    if (anyHeading && anyHeading[1]!.length <= segLevel && !keyframeHeadingRe.test(line)) {
      segEnd = i;
      break;
    }
  }
  if (segStart < 0) {
    throw new StoryboardEditError("storyboard-format", `${relPath} 找不到「分镜 ${segmentNumber}」段落，未写入。`);
  }

  const parsedBefore = parseSingleFileShot(relPath, raw, shotId);
  const segDocBefore = parsedBefore.storyboards.find((sb) => sb.document.storyboardNumber === segmentNumber)?.document;
  if (segDocBefore === undefined) {
    throw new StoryboardEditError("storyboard-format", `${relPath} 解析不到「分镜 ${segmentNumber}」，未写入。`);
  }

  const segLines = lines.slice(segStart + 1, segEnd);
  const proseLineIndices: number[] = [];
  let inKeyframe = false;
  let keyframeLevel = 0;
  let keyframeFenceCount = 0;
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let videoFenceOpenIdx = -1;
  let videoFenceCloseIdx = -1;
  let firstKeyframeIdx = -1;
  let bodyHeadingIdx = -1;

  for (let i = 0; i < segLines.length; i += 1) {
    const line = segLines[i]!;
    const fenceMatch = line.match(fenceStartRe);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!inFence) {
        if (inKeyframe && keyframeFenceCount >= 1) {
          let peekIdx = i + 1;
          while (peekIdx < segLines.length && segLines[peekIdx]!.trim().length === 0) peekIdx += 1;
          if (peekIdx < segLines.length && /^镜头\s*\d+\s*[：:]/u.test(segLines[peekIdx]!.trim())) {
            inKeyframe = false;
          }
        }
        inFence = true;
        fenceChar = marker[0]!;
        fenceLen = marker.length;
        if (!inKeyframe && videoFenceOpenIdx < 0) videoFenceOpenIdx = i;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && line.slice(fenceMatch[0].length).trim() === "") {
        inFence = false;
        if (inKeyframe) keyframeFenceCount += 1;
        else if (videoFenceOpenIdx >= 0 && videoFenceCloseIdx < 0) videoFenceCloseIdx = i;
      }
      continue;
    }
    if (inFence) continue;
    const kfMatch = line.match(keyframeHeadingRe);
    if (kfMatch) {
      if (firstKeyframeIdx < 0) firstKeyframeIdx = i;
      inKeyframe = true;
      keyframeLevel = kfMatch[1]!.length;
      keyframeFenceCount = 0;
      continue;
    }
    if (inKeyframe) {
      const anyHeading = line.match(/^(#{1,6})\s+/u);
      if ((anyHeading && anyHeading[1]!.length <= keyframeLevel) || videoLeadRe.test(line) || avwBlockStartRe.test(line)) {
        inKeyframe = false;
      }
    }
    if (!inKeyframe) {
      proseLineIndices.push(i);
      if (bodyHeadingIdx < 0 && /^#{3,6}\s+.*本段.*(?:正文|画面)/u.test(line)) {
        bodyHeadingIdx = i;
      }
    }
  }

  const escapeLabel = (label: string): string => label.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const findFieldSpan = (labels: readonly string[]): { start: number; end: number; label: string } | { ambiguous: string } | null => {
    for (const label of labels) {
      const re = new RegExp(`^\\s*[-*]\\s*${escapeLabel(label)}\\s*[：:]`, "u");
      const hits = proseLineIndices.filter((idx) => re.test(segLines[idx]!));
      if (hits.length > 1) return { ambiguous: label };
      if (hits.length === 1) {
        const start = hits[0]!;
        let end = start + 1;
        while (end < segLines.length && proseLineIndices.includes(end)) {
          const nextLine = segLines[end]!;
          if (nextLine.trim().length === 0) break;
          if (/^\s*[-*]\s+/u.test(nextLine) && !/^\s{2,}/u.test(nextLine)) break;
          if (/^\s*#{1,6}\s+/u.test(nextLine)) break;
          if (/^\s+[^-\s]/u.test(nextLine) || /^\s{2,}[-*]\s+/u.test(nextLine)) {
            end += 1;
            continue;
          }
          break;
        }
        return { start, end, label };
      }
    }
    return null;
  };

  const replacements = new Map<number, string[]>();
  const skipIndices = new Set<number>();
  const appends: string[] = [];
  let lastFieldEndIdx = -1;

  for (const definition of FIELD_DEFS) {
    const value = fields[definition.key];
    if (value === undefined) continue;
    const text = plainText(String(value), definition.label);
    const found = findFieldSpan(definition.labels);
    if (found !== null && "ambiguous" in found) {
      throw new StoryboardEditError("storyboard-ambiguous", `${relPath} 分镜 ${segmentNumber} 的「${found.ambiguous}」出现多次，无法确定要改哪一项；请先合并重复项。`);
    }
    if (found === null) {
      appends.push(renderItem(definition.label, text));
      notes.push(`${relPath} 分镜 ${segmentNumber} 新增「${definition.label}」命名项。`);
    } else {
      replacements.set(found.start, renderItem(definition.label, text).split("\n"));
      for (let idx = found.start + 1; idx < found.end; idx += 1) skipIndices.add(idx);
      lastFieldEndIdx = Math.max(lastFieldEndIdx, found.end - 1);
      if (found.label !== definition.label) {
        notes.push(`${relPath} 分镜 ${segmentNumber} 的「${found.label}」已按规范名「${definition.label}」维护。`);
      }
    }
  }

  const duration = fields.durationSeconds;
  if (duration !== undefined && duration !== null) {
    const seconds = Number(duration);
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > durationLimit) {
      throw new StoryboardEditError("storyboard-duration", `分镜时长必须是 1—${durationLimit} 的整数秒。`);
    }
    const found = findFieldSpan(["分镜时长", "本段时长", "时长"]);
    if (found !== null && "ambiguous" in found) {
      throw new StoryboardEditError("storyboard-ambiguous", `${relPath} 分镜 ${segmentNumber} 的「${found.ambiguous}」出现多次，无法确定分镜时长。`);
    }
    const rendered = renderItem("分镜时长", `${seconds} 秒`);
    if (found === null) appends.push(rendered);
    else {
      replacements.set(found.start, rendered.split("\n"));
      for (let idx = found.start + 1; idx < found.end; idx += 1) skipIndices.add(idx);
      lastFieldEndIdx = Math.max(lastFieldEndIdx, found.end - 1);
    }
  }

  const appendLines = appends.flatMap((entry) => entry.split("\n"));
  let insertAfterIdx = lastFieldEndIdx;
  let insertBeforeIdx = -1;
  if (insertAfterIdx < 0 && appendLines.length > 0) {
    if (bodyHeadingIdx >= 0) {
      insertAfterIdx = bodyHeadingIdx;
    } else {
      const candidates = [firstKeyframeIdx, videoFenceOpenIdx].filter((idx) => idx >= 0);
      insertBeforeIdx = candidates.length > 0 ? Math.min(...candidates) : segLines.length;
    }
  }

  const nextSegLines: string[] = [];
  for (let i = 0; i < segLines.length; i += 1) {
    if (i === insertBeforeIdx && appendLines.length > 0) {
      nextSegLines.push(...appendLines);
    }
    if (skipIndices.has(i)) continue;
    const replaced = replacements.get(i);
    if (replaced !== undefined) {
      nextSegLines.push(...replaced);
    } else {
      nextSegLines.push(segLines[i]!);
    }
    if (i === insertAfterIdx && appendLines.length > 0) {
      nextSegLines.push(...appendLines);
    }
  }
  if (insertBeforeIdx === segLines.length && appendLines.length > 0) {
    nextSegLines.push(...appendLines);
  }

  if (fields.movement !== undefined) {
    const oldMovement = segDocBefore.segmentFields.movement;
    const newMovement = plainText(String(fields.movement), "运镜描述");
    if (oldMovement !== null && oldMovement.length > 0 && oldMovement !== newMovement) {
      // 在更新后的段内重新定位非关键帧视频提示词代码块，避免前面插入字段导致行号偏移。
      let vfOpen = -1;
      let vfClose = -1;
      let scanKf = false;
      let scanKfLevel = 0;
      let scanKfFences = 0;
      let scanInFence = false;
      let scanFenceChar = "";
      let scanFenceLen = 0;
      for (let i = 0; i < nextSegLines.length; i += 1) {
        const line = nextSegLines[i]!;
        const fm = line.match(fenceStartRe);
        if (fm) {
          const marker = fm[1]!;
          if (!scanInFence) {
            if (scanKf && scanKfFences >= 1) {
              let peek = i + 1;
              while (peek < nextSegLines.length && nextSegLines[peek]!.trim().length === 0) peek += 1;
              if (peek < nextSegLines.length && /^镜头\s*\d+\s*[：:]/u.test(nextSegLines[peek]!.trim())) scanKf = false;
            }
            scanInFence = true;
            scanFenceChar = marker[0]!;
            scanFenceLen = marker.length;
            if (!scanKf && vfOpen < 0) vfOpen = i;
          } else if (marker[0] === scanFenceChar && marker.length >= scanFenceLen && line.slice(fm[0].length).trim() === "") {
            scanInFence = false;
            if (scanKf) scanKfFences += 1;
            else if (vfOpen >= 0 && vfClose < 0) { vfClose = i; break; }
          }
          continue;
        }
        if (scanInFence) continue;
        const km = line.match(keyframeHeadingRe);
        if (km) { scanKf = true; scanKfLevel = km[1]!.length; scanKfFences = 0; continue; }
        if (scanKf) {
          const hm = line.match(/^(#{1,6})\s+/u);
          if ((hm && hm[1]!.length <= scanKfLevel) || videoLeadRe.test(line) || avwBlockStartRe.test(line)) scanKf = false;
        }
      }
      if (vfOpen >= 0 && vfClose > vfOpen) {
        const body = nextSegLines.slice(vfOpen + 1, vfClose).join("\n");
        const occurrences = body.split(oldMovement).length - 1;
        if (occurrences === 1) {
          const replacedBody = body.replace(oldMovement, () => newMovement).split("\n");
          nextSegLines.splice(vfOpen + 1, vfClose - vfOpen - 1, ...replacedBody);
          notes.push(`${relPath} 分镜 ${segmentNumber} 的运镜描述已同步到本段视频提示词片段。`);
        } else {
          notes.push(occurrences === 0
            ? `${relPath} 分镜 ${segmentNumber} 的视频提示词里找不到旧运镜描述「${oldMovement}」；已保留原片段，请核对后手动更新。`
            : `${relPath} 分镜 ${segmentNumber} 的视频提示词里旧运镜描述「${oldMovement}」出现 ${occurrences} 次，无法唯一定位；已保留原片段。`);
        }
      } else {
        notes.push(`${relPath} 分镜 ${segmentNumber} 找不到视频提示词代码块；运镜描述只写入字段，原片段未改。`);
      }
    } else if ((oldMovement === null || oldMovement.length === 0) && newMovement.length > 0) {
      notes.push(`${relPath} 分镜 ${segmentNumber} 的旧视频提示词没有可唯一定位的运镜描述；已保留原片段，请核对后手动更新。`);
    }
  }

  const nextRaw = [...lines.slice(0, segStart + 1), ...nextSegLines, ...lines.slice(segEnd)].join(eol);
  const parsedAfter = parseSingleFileShot(relPath, nextRaw, shotId);
  const segDocAfter = parsedAfter.storyboards.find((sb) => sb.document.storyboardNumber === segmentNumber)?.document;
  if (segDocAfter === undefined || segDocAfter.issues.length > 0) {
    throw new StoryboardEditError(
      "storyboard-format",
      `写回后的单文件分镜不合法：${segDocAfter?.issues.map((issue) => issue.message).join("；") ?? "找不到对应分镜段落"}`,
    );
  }
  return nextRaw;
}

const AUTO_BLOCK_NAMES = ["分镜速览", "图片提示词", "镜头段拼装", "完整视频提示词预览"] as const;

function validateAutoBlockIntegrity(relPath: string, before: string, after: string, label: string): void {
  const beforeHash = readGeneratedFileHash(before);
  const afterHash = readGeneratedFileHash(after);
  if (beforeHash !== afterHash) {
    throw new StoryboardEditError("storyboard-protected", "文件级哈希标记由整理流程维护，不能在文档视图直接改动。");
  }
  const beforeAutoBlocks = parseContentBlocks(before, relPath).blocks.filter((block) => block.kind === "auto");
  const afterAutoBlocks = parseContentBlocks(after, relPath).blocks.filter((block) => block.kind === "auto");
  if (
    beforeAutoBlocks.length !== afterAutoBlocks.length
    || beforeAutoBlocks.some((block, index) => afterAutoBlocks[index]?.name !== block.name)
  ) {
    throw new StoryboardEditError("storyboard-protected", `${label}自动区块标记数量或名称不能增删或改动；只改人工内容区。`);
  }
  for (const block of beforeAutoBlocks) {
    if (getContentBlockBody(before, block.name) !== getContentBlockBody(after, block.name)) {
      throw new StoryboardEditError("storyboard-protected", `自动区块「${block.name}」由工具维护，不能在文档视图直接改；请只改人工正文。`);
    }
  }
  const markerCount = (text: string): number => [...text.matchAll(/<!--\s*avw:(?:auto|manual):(?:start|end|hash)\b/gu)].length;
  if (markerCount(before) !== markerCount(after)) {
    throw new StoryboardEditError("storyboard-protected", "文档编辑不能增删或伪造 avw 区块标记。");
  }
}

/** 文档视图改镜头汇总：只允许改 H1 展示名与人工区块；自动区块、编号和映射保持原样。 */
function validateSummaryDocumentEdit(relPath: string, before: string, after: string): void {
  validateAutoBlockIntegrity(relPath, before, after, "镜头汇总");
  const beforeDoc = parseShotDocument(relPath, before);
  const afterDoc = parseShotDocument(relPath, after);
  if (afterDoc.issues.length > 0) throw new StoryboardEditError("storyboard-format", `写回后的镜头汇总不合法：${afterDoc.issues.map((issue) => issue.message).join("；")}`);
  if (headingIdentity(beforeDoc.title) !== headingIdentity(afterDoc.title)) {
    throw new StoryboardEditError("storyboard-protected", "镜头编号与所属身份不能通过文档编辑修改；只改冒号后的镜头名。");
  }
  for (const name of AUTO_BLOCK_NAMES) {
    if (getContentBlockBody(before, name) !== getContentBlockBody(after, name)) {
      throw new StoryboardEditError("storyboard-protected", `自动区块「${name}」由工具维护，不能在文档视图直接改；请改对应分镜或人工区块。`);
    }
  }
}

/** 文档视图改分镜：三段结构、分镜编号、关键帧映射、自动区块与稳定身份受保护。 */
function validateSegmentDocumentEdit(relPath: string, before: string, after: string): void {
  validateAutoBlockIntegrity(relPath, before, after, "分镜");

  const beforeDoc = parseStoryboardDocument(relPath, before);
  const afterDoc = parseStoryboardDocument(relPath, after);
  if (afterDoc.issues.length > 0) throw new StoryboardEditError("storyboard-format", `写回后的分镜文件不合法：${afterDoc.issues.map((issue) => issue.message).join("；")}`);
  if (beforeDoc.storyboardId !== afterDoc.storyboardId || beforeDoc.storyboardNumber !== afterDoc.storyboardNumber) {
    throw new StoryboardEditError("storyboard-protected", "分镜编号属于稳定身份，不能在文档视图直接改；请用结构编辑调整顺序。");
  }
  const titleIdentity = (title: string | null): string => (title ?? "").split(/[：:]/u)[0]!.trim();
  if (titleIdentity(beforeDoc.title) !== titleIdentity(afterDoc.title)) {
    throw new StoryboardEditError("storyboard-protected", "分镜标题的编号不能通过文档编辑修改；只改冒号后的名称。");
  }
  const keyframes = (doc: typeof beforeDoc): string => doc.keyframes.map((keyframe) => `${keyframe.id}:${keyframe.mappedSegment ?? "?"}`).join("|");
  if (keyframes(beforeDoc) !== keyframes(afterDoc)) {
    throw new StoryboardEditError("storyboard-protected", "关键帧编号与对应分镜映射由结构维护，不能在文档视图直接改；请用结构编辑或素材入口处理。");
  }
  const structureIdOf = (text: string): string | undefined => text.match(/<!--\s*avw:desktop:structure-id=([0-9a-f-]{36})\s*-->/u)?.[1];
  if (structureIdOf(before) !== structureIdOf(after)) {
    throw new StoryboardEditError("storyboard-protected", "分镜稳定身份标记不能修改。");
  }
}

/** 文档视图改场/组总览：自动表与编号受保护，人工说明可改。 */
function validateOverviewDocumentEdit(relPath: string, before: string, after: string, autoBlockName: string): void {
  if (getContentBlockBody(before, autoBlockName) !== getContentBlockBody(after, autoBlockName)) {
    throw new StoryboardEditError("storyboard-protected", `自动区块「${autoBlockName}」由工具维护，不能在文档视图直接改；请用结构编辑或重新整理。`);
  }
  const first = before.match(/^#\s+(.+?)\s*$/mu)?.[1] ?? "";
  const next = after.match(/^#\s+(.+?)\s*$/mu)?.[1] ?? "";
  const identity = (heading: string): string => heading.split(/[：:]/u)[0]!.trim();
  if (identity(first) !== identity(next)) {
    throw new StoryboardEditError("storyboard-protected", `${relPath} 的编号身份不能通过文档编辑修改；只改冒号后的名称。`);
  }
  if ((first.match(/[：:]/u) !== null) !== (next.match(/[：:]/u) !== null)) {
    throw new StoryboardEditError("storyboard-protected", `${relPath} 的标题结构不能通过文档编辑改动。`);
  }
  const displayName = (heading: string): string => {
    const colon = heading.search(/[：:]/u);
    return (colon < 0 ? heading : heading.slice(colon + 1)).trim();
  };
  const beforeName = displayName(first);
  const afterName = displayName(next);
  if (beforeName !== afterName && Array.from(afterName).length > SCENE_GROUP_NAME_LIMIT) {
    throw new StoryboardEditError("storyboard-name-limit", `场名和组名最多 ${SCENE_GROUP_NAME_LIMIT} 个可见字符；本次文档改名未写入，已有长名仍可读取。`);
  }
}

/** 文档视图改单文件镜头：除镜头汇总约束外，写前额外校验分镜段结构、段号集合与关键帧映射不变式。 */
function validateSingleFileShotDocumentEdit(relPath: string, before: string, after: string, shotId: string): void {
  validateSummaryDocumentEdit(relPath, before, after);
  const beforeParsed = parseSingleFileShot(relPath, before, shotId);
  const afterParsed = parseSingleFileShot(relPath, after, shotId);
  if (afterParsed.document.issues.length > 0) {
    throw new StoryboardEditError(
      "storyboard-format",
      `写回后的单文件镜头不合法：${afterParsed.document.issues.map((issue) => issue.message).join("；")}`,
    );
  }
  const segIssues = afterParsed.storyboards.flatMap((entry) => entry.document.issues);
  if (segIssues.length > 0) {
    throw new StoryboardEditError(
      "storyboard-format",
      `写回后的单文件分镜段不合法：${segIssues.map((issue) => issue.message).join("；")}`,
    );
  }
  const segIdentity = (parsed: typeof beforeParsed): string =>
    parsed.storyboards.map((entry) => `${entry.document.storyboardNumber}:${entry.document.storyboardId}`).join("|");
  if (segIdentity(beforeParsed) !== segIdentity(afterParsed)) {
    throw new StoryboardEditError(
      "storyboard-protected",
      "单文件镜头中的分镜段数量与编号属于结构身份，不能在文档视图增删或重编号；请使用结构编辑。",
    );
  }
  const kfSignature = (parsed: typeof beforeParsed): string =>
    parsed.storyboards
      .map((entry) =>
        `${entry.document.storyboardId}[${entry.document.keyframes.map((kf) => `${kf.id}:${kf.mappedSegment ?? "?"}`).join(",")}]`,
      )
      .join("|");
  if (kfSignature(beforeParsed) !== kfSignature(afterParsed)) {
    throw new StoryboardEditError(
      "storyboard-protected",
      "关键帧编号与对应分镜映射由结构维护，不能在文档视图直接改；请用结构编辑或素材入口处理。",
    );
  }
}

export async function planStoryboardSave(root: string, input: StoryboardSaveRequest): Promise<StoryboardSavePlan> {
  const parsed = storyboardSaveInputSchema.parse(input);
  const { tree, shot } = await findShot(root, parsed.shotId);
  const summaryText = await readOptional(root, shot.relPath);
  if (summaryText === null) throw new StoryboardEditError("storyboard-stale", "镜头汇总文件当前读不到，未写入。");
  if (structureHash(summaryText) !== parsed.baseline.summarySha256) {
    throw new StoryboardEditError("storyboard-stale", "镜头汇总已被外部修改，请重新读取后再保存；当前草稿未写入。");
  }
  const notes: string[] = [];
  const changes: StoryboardFileChange[] = [];
  const isSingleFile = shot.document.isSingleFile === true;
  const baselineByPath = new Map(parsed.baseline.segments.map((entry) => [entry.relPath, entry.sha256]));
  const durationLimit = await readCreativeDurationLimit(root);

  if (parsed.documentEdit !== undefined) {
    if (parsed.shot.name !== undefined || parsed.shot.introduction !== undefined || parsed.segments.length > 0) {
      throw new StoryboardEditError("storyboard-format", "文档视图保存不能同时提交结构化字段；请分开保存。");
    }
    const edit = parsed.documentEdit;
    const ownerScene = tree.scenes.find((scene) => scene.sceneId === shot.sceneId);
    const ownerGroup = ownerScene?.groups.find((group) => group.groupId === shot.groupId);
    const sceneOverviewRelPath =
      ownerScene?.overviewRelPath
      ?? path.posix.join(
        isSingleFile
          ? path.posix.dirname(shot.directoryRelPath)
          : path.posix.dirname(path.posix.dirname(shot.directoryRelPath)),
        SCENE_OVERVIEW_FILE,
      );
    const groupOverviewRelPath =
      ownerGroup?.overviewRelPath
      ?? path.posix.join(
        isSingleFile ? shot.directoryRelPath : path.posix.dirname(shot.directoryRelPath),
        SHOT_GROUP_OVERVIEW_FILE,
      );
    const isSummary = edit.relPath === shot.relPath;
    const isSceneOverview = edit.relPath === sceneOverviewRelPath;
    const isGroupOverview = edit.relPath === groupOverviewRelPath;
    const storyboard = shot.storyboards.find((entry) => entry.relPath === edit.relPath);
    if (!isSummary && !isSceneOverview && !isGroupOverview && storyboard === undefined) throw new StoryboardEditError("storyboard-stale", `文档不属于当前镜头：${edit.relPath}`);
    const before = await readOptional(root, edit.relPath);
    if (before === null) throw new StoryboardEditError("storyboard-stale", `${edit.relPath} 当前读不到，未写入。`);
    const sceneHash = isSceneOverview ? structureHash(await readOptional(root, sceneOverviewRelPath) ?? "") : "";
    const groupHash = isGroupOverview ? structureHash(await readOptional(root, groupOverviewRelPath) ?? "") : "";
    const expected = isSummary ? parsed.baseline.summarySha256 : isSceneOverview ? sceneHash : isGroupOverview ? groupHash : baselineByPath.get(edit.relPath);
    if (structureHash(before) !== expected || structureHash(before) !== edit.sha256) {
      throw new StoryboardEditError("storyboard-stale", `${edit.relPath} 已被外部修改，请重新读取后再保存；当前草稿未写入。`);
    }
    if (isSummary) {
      if (isSingleFile) validateSingleFileShotDocumentEdit(edit.relPath, before, edit.content, shot.shotId);
      else validateSummaryDocumentEdit(edit.relPath, before, edit.content);
    }
    else if (isSceneOverview) validateOverviewDocumentEdit(edit.relPath, before, edit.content, "场镜头组表");
    else if (isGroupOverview) validateOverviewDocumentEdit(edit.relPath, before, edit.content, "组镜头表");
    else validateSegmentDocumentEdit(edit.relPath, before, edit.content);
    if (edit.content !== before) changes.push({ relPath: edit.relPath, before, after: edit.content, kind: isSummary || isSceneOverview || isGroupOverview ? "shot" : "segment" });
    const durations = isSingleFile && isSummary
      ? parseSingleFileShot(edit.relPath, edit.content, shot.shotId).storyboards.map((entry) => entry.document.segmentFields.durationSeconds)
      : shot.storyboards.map((entry) => entry.relPath === edit.relPath
          ? parseStoryboardDocument(entry.relPath, edit.content).segmentFields.durationSeconds
          : entry.document.segmentFields.durationSeconds);
    const durationSeconds = assertDurationLimit(durations, durationLimit);
    if (changes.length === 0) notes.push("没有检测到需要写入的变化。");
    return { changes, summary: shot, notes, durationSeconds };
  }

  const known = new Set(shot.storyboards.map((entry) => entry.relPath));
  if (baselineByPath.size !== known.size || (!isSingleFile && parsed.baseline.segments.length !== shot.storyboards.length)) {
    throw new StoryboardEditError("storyboard-stale", "分镜清单已变化（数量不一致），请重新读取后再保存。");
  }
  for (const entry of parsed.baseline.segments) {
    if (baselineByPath.get(entry.relPath) !== entry.sha256) {
      throw new StoryboardEditError("storyboard-stale", `分镜基线存在冲突：${entry.relPath}。`);
    }
  }
  for (const relPath of baselineByPath.keys()) if (!known.has(relPath)) throw new StoryboardEditError("storyboard-stale", `分镜清单已变化：${relPath} 不在当前镜头里。`);
  for (const relPath of known) {
    const current = await readOptional(root, relPath);
    if (current === null || structureHash(current) !== baselineByPath.get(relPath)) {
      throw new StoryboardEditError("storyboard-stale", `${relPath} 已被外部修改，请重新读取后再保存；当前草稿未写入。`);
    }
  }

  let summaryAfter = summaryText;
  if (parsed.shot.name !== undefined) {
    const name = plainText(parsed.shot.name, "镜头名");
    if (name.length === 0) throw new StoryboardEditError("storyboard-format", "镜头名不能为空。");
    if (/[\r\n]/u.test(name)) throw new StoryboardEditError("storyboard-format", "镜头名只能写一行。");
    summaryAfter = replaceShotName(summaryAfter, name);
  }
  if (parsed.shot.introduction !== undefined) summaryAfter = patchIntroduction(summaryAfter, parsed.shot.introduction, notes);
  const shotMetaChanged = summaryAfter !== summaryText;

  const durationInput = new Map<string, number | null>();
  if (isSingleFile) {
    let workingText = summaryAfter;
    let singleFileCursor = 0;
    let sawExplicitId = false;
    let sawPositional = false;
    const matchedIds = new Set<string>();
    for (const segment of parsed.segments) {
      if (segment.relPath !== shot.relPath) {
        throw new StoryboardEditError("storyboard-stale", `分镜清单已变化：${segment.relPath}。`);
      }
      const hasExplicitId = segment.storyboardId !== undefined || segment.storyboardNumber !== undefined;
      let storyboard: ContentTreeShot["storyboards"][number] | undefined;
      if (hasExplicitId) {
        if (sawPositional) {
          throw new StoryboardEditError("storyboard-invalid", "单文件镜头保存请求不能混用显式分镜标识与按顺序匹配，已拒绝写入。");
        }
        sawExplicitId = true;
        const byId = segment.storyboardId !== undefined
          ? shot.storyboards.find((entry) => entry.document.storyboardId === segment.storyboardId)
          : undefined;
        const byNumber = segment.storyboardNumber !== undefined
          ? shot.storyboards.find((entry) => entry.document.storyboardNumber === segment.storyboardNumber)
          : undefined;
        if (
          segment.storyboardId !== undefined
          && segment.storyboardNumber !== undefined
          && (byId === undefined || byNumber === undefined || byId.document.storyboardId !== byNumber.document.storyboardId)
        ) {
          throw new StoryboardEditError("storyboard-invalid", "单文件镜头保存请求中的分镜标识与分镜编号不一致，已拒绝写入。");
        }
        storyboard = byId ?? byNumber;
        if (storyboard === undefined) {
          throw new StoryboardEditError("storyboard-stale", `分镜清单已变化：${segment.relPath} 中找不到对应的分镜。`);
        }
      } else {
        if (sawExplicitId || parsed.segments.length !== shot.storyboards.length) {
          throw new StoryboardEditError("storyboard-invalid", "单文件镜头部分保存时缺少分镜标识，无法确定目标分镜，已拒绝写入。");
        }
        sawPositional = true;
        storyboard = shot.storyboards[singleFileCursor];
        singleFileCursor += 1;
        if (storyboard === undefined) {
          throw new StoryboardEditError("storyboard-stale", `分镜清单已变化：${segment.relPath} 数量超出当前镜头。`);
        }
      }
      if (matchedIds.has(storyboard.document.storyboardId)) {
        throw new StoryboardEditError("storyboard-invalid", "单文件镜头保存请求包含重复的目标分镜，已拒绝写入。");
      }
      matchedIds.add(storyboard.document.storyboardId);
      if (segment.fields.durationSeconds !== undefined) {
        durationInput.set(storyboard.document.storyboardId, segment.fields.durationSeconds);
      }
      workingText = patchSingleFileSegmentText(
        workingText,
        shot.relPath,
        shot.shotId,
        storyboard.document.storyboardNumber,
        segment.fields,
        notes,
        durationLimit,
      );
    }
    if (workingText !== summaryText) {
      changes.push({ relPath: shot.relPath, before: summaryText, after: workingText, kind: shotMetaChanged ? "shot" : "segment" });
    }
  } else {
    if (shotMetaChanged) changes.push({ relPath: shot.relPath, before: summaryText, after: summaryAfter, kind: "shot" });
    for (const segment of parsed.segments) {
      const storyboard = shot.storyboards.find((entry) => entry.relPath === segment.relPath);
      if (storyboard === undefined) throw new StoryboardEditError("storyboard-stale", `分镜清单已变化：${segment.relPath}。`);
      if (
        (segment.storyboardId !== undefined && storyboard.document.storyboardId !== segment.storyboardId)
        || (segment.storyboardNumber !== undefined && storyboard.document.storyboardNumber !== segment.storyboardNumber)
      ) {
        throw new StoryboardEditError("storyboard-invalid", `分镜清单已变化：${segment.relPath} 的分镜标识与当前文件不一致。`);
      }
      const before = await readOptional(root, segment.relPath);
      if (before === null) throw new StoryboardEditError("storyboard-stale", `${segment.relPath} 当前读不到，未写入。`);
      if (structureHash(before) !== baselineByPath.get(segment.relPath)) throw new StoryboardEditError("storyboard-stale", `${segment.relPath} 已被外部修改，请重新读取后再保存；当前草稿未写入。`);
      const document = parseStoryboardDocument(segment.relPath, before);
      if (segment.fields.durationSeconds !== undefined) durationInput.set(storyboard.document.storyboardId, segment.fields.durationSeconds);
      const after = patchStoryboardText(before, document, segment.fields, notes, durationLimit);
      if (after !== before) changes.push({ relPath: segment.relPath, before, after, kind: "segment" });
    }
  }

  const durations = shot.storyboards.map((storyboard) =>
    durationInput.has(storyboard.document.storyboardId)
      ? durationInput.get(storyboard.document.storyboardId)!
      : storyboard.document.segmentFields.durationSeconds,
  );
  const durationSeconds = assertDurationLimit(durations, durationLimit);
  if (changes.length === 0) notes.push("没有检测到需要写入的变化。");
  return { changes, summary: shot, notes, durationSeconds };
}

export interface StoryboardSaveResult {
  receipt: StoryboardReceipt;
  shot: StoryboardShotView | null;
  baseline: StoryboardBaseline;
  notes: string[];
}

async function baselineOf(root: string, shot: ContentTreeShot): Promise<StoryboardBaseline> {
  const summary = (await readOptional(root, shot.relPath)) ?? "";
  const segments: StoryboardBaseline["segments"] = [];
  for (const storyboard of shot.storyboards) {
    segments.push({ relPath: storyboard.relPath, sha256: structureHash((await readOptional(root, storyboard.relPath)) ?? "") });
  }
  return { summarySha256: structureHash(summary), segments };
}

export async function saveStoryboard(projectRoot: string, snapshot: ProjectSnapshot, input: StoryboardSaveRequest): Promise<StoryboardSaveResult> {
  const root = path.resolve(projectRoot);
  return withProjectWriteLock(root, async () => {
    const normalized = storyboardSaveInputSchema.parse(input);
    const plan = await planStoryboardSave(root, normalized);
    const now = new Date().toISOString();
    const receipt: StoryboardReceipt = {
      schemaVersion: 1,
      id: randomUUID(),
      createdAt: now,
      updatedAt: now,
      operation: "save",
      shotId: normalized.shotId,
      fingerprint: structureHash(JSON.stringify([normalized.baseline, normalized.shot, normalized.segments, normalized.documentEdit ?? null, plan.changes.map((change) => [change.relPath, structureHash(change.before), structureHash(change.after)])])),
      backupDirectory: plan.changes.length === 0 ? null : `${AVW_STRUCTURE_EDITS_BACKUPS_REL_DIR}/${randomUUID()}`,
      status: "applying",
      files: plan.changes.map((change) => ({
        relPath: change.relPath,
        action: change.before.length === 0 ? "create" : "update",
        beforeSha256: structureHash(change.before),
        afterSha256: structureHash(change.after),
        status: "pending",
      })),
      notes: [...plan.notes],
    };
    const save = async (): Promise<void> => {
      receipt.updatedAt = new Date().toISOString();
      await saveStoryboardReceipt(root, receipt);
    };
    if (plan.changes.length === 0 && !normalized.retrySelfCheck) {
      receipt.status = "success";
      await save();
      const view = await readStoryboardReview(root, snapshot);
      return { receipt, shot: findShotView(view, normalized.shotId), baseline: await baselineOf(root, plan.summary), notes: receipt.notes };
    }
    if (plan.changes.length > 0) {
      const baseline = await assembleContentTree(root, { dryRun: true });
      const blocking = baseline.issues.filter((issue) => issue.code !== "content-tree-pending");
      if (blocking.length > 0) {
        receipt.status = "write-failed";
        receipt.error = `当前内容树或生成投影未处于干净一致状态，未写入手工字段：${blocking.map((issue) => issue.message).join("；")}`;
        await save();
        throw new StoryboardEditError("storyboard-projection-dirty", receipt.error);
      }
      const realRoot = await realpath(root);
      try {
        await save();
        const backupDirectory = receipt.backupDirectory!;
        for (const change of plan.changes) {
          const backupRel = `${backupDirectory}/${change.relPath}`;
          const backupAbs = await structureStorePath(root, backupRel);
          await mkdir(path.dirname(backupAbs), { recursive: true });
          await atomicWriteFile(backupAbs, change.before, { allowedRoot: realRoot });
          if (structureHash(await readFile(backupAbs, "utf8")) !== structureHash(change.before)) throw new Error(`备份校验失败：${change.relPath}`);
        }
      } catch (error: unknown) {
        receipt.status = "write-failed";
        receipt.error = `备份失败，未写入手工字段：${error instanceof Error ? error.message : String(error)}`;
        await save();
        throw new StoryboardEditError("storyboard-backup-failed", receipt.error);
      }
      const hasShotMetaChange = normalized.shot.name !== undefined || normalized.shot.introduction !== undefined || normalized.documentEdit !== undefined;
      const hasNonDurationSegChange = normalized.segments.some((seg) =>
        Object.entries(seg.fields ?? {}).some(([k, v]) => k !== "durationSeconds" && v !== undefined),
      );
      const onlyDurationChanged = !hasShotMetaChange && !hasNonDurationSegChange && normalized.segments.some((seg) => seg.fields?.durationSeconds !== undefined);
      const recordWrittenCascade = async (reasonPrefix: string): Promise<void> => {
        await applyCascadeImpactUnlocked(root, {
          changeKind: onlyDurationChanged ? "shot-duration" : "shot-detail",
          targetShotIds: [normalized.shotId],
          scope: onlyDurationChanged ? "step5" : "all",
          reason: onlyDurationChanged ? `${reasonPrefix}分镜时长已修改` : `${reasonPrefix}分镜画面或动作内容已修改`,
        });
      };
      for (const [index, change] of plan.changes.entries()) {
        const file = receipt.files[index]!;
        try {
          const destination = await structureStorePath(root, change.relPath);
          // 备份完成后仍可能被外部编辑器改写：真正落盘前再核一次当前版本，
          // 基线不一致就保留外部内容，不能把本次草稿覆盖上去。
          const current = await readFile(destination, "utf8");
          if (structureHash(current) !== file.beforeSha256) {
            throw new StoryboardEditError("storyboard-stale", `${change.relPath} 在备份后被外部修改；已保留外部内容，本次未写入这个文件。`);
          }
          await atomicWriteFile(destination, change.after, { allowedRoot: realRoot });
          if (structureHash(await readFile(destination, "utf8")) !== file.afterSha256) throw new Error("写后文件校验不一致。");
          file.status = "written";
          await save();
        } catch (error: unknown) {
          file.status = "failed";
          file.reason = error instanceof Error ? error.message : String(error);
          for (const rest of receipt.files.slice(index + 1)) rest.status = "skipped";
          receipt.status = receipt.files.some((entry) => entry.status === "written") ? "partial" : "write-failed";
          receipt.error = file.reason;
          await save();
          const partialWritten = receipt.files.filter((entry) => entry.status === "written").map((entry) => entry.relPath);
          if (partialWritten.length > 0) {
            await syncBaselineAfterDesktopWrite(root, partialWritten);
            await recordWrittenCascade("第 3 步（部分写入）");
          }
          const { shot: freshShot } = await findShot(root, normalized.shotId).catch(() => ({ shot: plan.summary }));
          const view = await readStoryboardReview(root, snapshot).catch(() => null);
          return {
            receipt,
            shot: view === null ? null : findShotView(view, normalized.shotId),
            baseline: await baselineOf(root, freshShot),
            notes: receipt.notes,
          };
        }
      }
    } else {
      await save();
    }
    const hasShotMetaChange = normalized.shot.name !== undefined || normalized.shot.introduction !== undefined || normalized.documentEdit !== undefined;
    const hasNonDurationSegChange = normalized.segments.some((seg) =>
      Object.entries(seg.fields ?? {}).some(([k, v]) => k !== "durationSeconds" && v !== undefined),
    );
    const onlyDurationChanged = !hasShotMetaChange && !hasNonDurationSegChange && normalized.segments.some((seg) => seg.fields?.durationSeconds !== undefined);
    try {
      const assembled = await assembleContentTree(root);
      if (!assembled.ok || assembled.writeFailures.length > 0 || assembled.issues.some((issue) => issue.code !== "content-tree-pending")) {
        throw new Error(`自动区块或执行文件没有全部整理成功：${[
          ...assembled.issues.filter((issue) => issue.code !== "content-tree-pending").map((issue) => issue.message),
          ...assembled.writeFailures.map((failure) => `${failure.relPath}：${failure.message}`),
        ].join("；")}`);
      }
      receipt.status = "success";
      await save();
      const writtenRelPaths = receipt.files.filter((file) => file.status === "written").map((file) => file.relPath);
      const assembledRelPaths = assembled.changes
        .filter((change) => change.kind !== "unchanged")
        .map((change) => change.relPath);
      await syncBaselineAfterDesktopWrite(root, [...writtenRelPaths, ...assembledRelPaths]);
      if (writtenRelPaths.length > 0) {
        await applyCascadeImpactUnlocked(root, {
          changeKind: onlyDurationChanged ? "shot-duration" : "shot-detail",
          targetShotIds: [normalized.shotId],
          scope: onlyDurationChanged ? "step5" : "all",
          reason: onlyDurationChanged ? "第 3 步分镜时长已修改" : "第 3 步分镜画面或动作内容已修改",
        });
      }
    } catch (error: unknown) {
      receipt.status = "self-check-failed";
      receipt.error = error instanceof Error ? error.message : String(error);
      receipt.notes.push("手工字段已写入；自动区块与 Step 4/5 执行文件需重新整理后才能视为当前提示词。");
      await save();
      const writtenRelPaths = receipt.files.filter((file) => file.status === "written").map((file) => file.relPath);
      if (writtenRelPaths.length > 0) {
        await syncBaselineAfterDesktopWrite(root, writtenRelPaths);
        await applyCascadeImpactUnlocked(root, {
          changeKind: onlyDurationChanged ? "shot-duration" : "shot-detail",
          targetShotIds: [normalized.shotId],
          scope: onlyDurationChanged ? "step5" : "all",
          reason: onlyDurationChanged ? "第 3 步分镜时长已修改（自动整理待补）" : "第 3 步分镜画面或动作内容已修改（自动整理待补）",
        });
      }
    }
    const { shot: freshShot } = await findShot(root, normalized.shotId).catch(() => ({ shot: plan.summary }));
    const view = await readStoryboardReview(root, snapshot).catch(() => null);
    return { receipt, shot: view === null ? null : findShotView(view, normalized.shotId), baseline: await baselineOf(root, freshShot), notes: receipt.notes };
  });
}

function findShotView(view: Awaited<ReturnType<typeof readStoryboardReview>>, shotId: string): StoryboardShotView | null {
  for (const scene of view.scenes) for (const group of scene.groups) {
    const shot = group.shots.find((entry) => entry.shotId === shotId);
    if (shot !== undefined) return shot;
  }
  return null;
}

export interface StoryboardRefWriteOptions {
  beforeWriteFile?: (relPath: string, index: number) => void | Promise<void>;
}

function normalizeRelPathKey(relPath: string): string {
  return relPath.replace(/\\/gu, "/").replace(/^\.\/+/u, "");
}

function assertExpectedFileSha256(
  fileTexts: ReadonlyArray<{ relPath: string; before: string }>,
  expectedFileSha256: Readonly<Record<string, string>> | undefined,
): void {
  if (expectedFileSha256 === undefined) return;
  const actualByPath = new Map<string, string>();
  for (const entry of fileTexts) {
    actualByPath.set(normalizeRelPathKey(entry.relPath), structureHash(entry.before));
  }
  for (const [rawRelPath, expectedHash] of Object.entries(expectedFileSha256)) {
    const relPath = normalizeRelPathKey(rawRelPath);
    const actualHash = actualByPath.get(relPath);
    if (actualHash === undefined || actualHash !== expectedHash) {
      throw new StoryboardEditError(
        "storyboard-conflict",
        `${relPath} 已被外部修改，请重新读取后再保存；当前草稿未写入。`,
      );
    }
  }
}

async function cleanupCreatedSettingIfAny(realRoot: string, createdSettingRelPath: string | null): Promise<void> {
  if (createdSettingRelPath === null) return;
  const createdAbs = await structureStorePath(realRoot, createdSettingRelPath).catch(() => null);
  if (createdAbs === null) return;
  await unlinkWithTransientRetry(createdAbs, { ignoreEnoent: true }).catch(() => undefined);
  const parentDir = path.dirname(createdAbs);
  if (parentDir !== realRoot) {
    await rmdir(parentDir).catch(() => undefined);
  }
}

export const storyboardResolveDanglingInputSchema = z.object({
  shotId: z.string().min(1).max(120),
  danglingRef: z.string().min(1).max(240),
  displayName: z.string().trim().min(1).max(120).optional(),
  action: z.enum(["rebind", "create-setting", "strip-ref"]),
  targetEntityId: z.string().regex(/^(?:chr|scn|sta|ang|prop|sty)-[0-9a-f]{24}$/u).optional(),
  createCategory: z.enum(["character", "scene", "prop", "style"]).optional(),
  createName: z.string().trim().min(1).max(120).optional(),
  expectedFileSha256: z.record(z.string().min(1).max(300), digest).optional(),
}).strict();

export type StoryboardResolveDanglingInput = z.infer<typeof storyboardResolveDanglingInputSchema>;

export interface StoryboardResolveDanglingResult {
  action: StoryboardResolveDanglingInput["action"];
  snapshotRelPath: string;
  resolvedEntityId: string | null;
  resolvedName: string;
  updatedFiles: Array<{ relPath: string; replacementCount: number }>;
  view: StoryboardReviewView;
  shot: StoryboardShotView | null;
}

function inferTopLevelCategoryFromDangling(ref: string): TopLevelSettingCategory {
  if (ref.startsWith("scn-") || ref.startsWith("ang-") || ref.endsWith("场景图")) return "scene";
  if (ref.startsWith("prop-") || ref.endsWith("道具图")) return "prop";
  if (ref.startsWith("sty-") || ref.endsWith("风格图")) return "style";
  return "character";
}

function stripLegacyOrDisplayName(danglingRef: string, explicitName?: string): string {
  if (explicitName && explicitName.trim().length > 0) {
    return explicitName.trim().replace(/^@/u, "").replace(/(?:三视图|场景图|道具图|风格图|参考图)$/u, "").trim() || explicitName.trim();
  }
  return danglingRef.replace(/^@/u, "").replace(/(?:三视图|场景图|道具图|风格图|参考图)$/u, "").trim() || danglingRef;
}

function allowedLegacySuffixesForRef(danglingRef: string): readonly string[] | undefined {
  if (danglingRef.startsWith("chr-") || danglingRef.startsWith("sta-")) return ["三视图", "参考图"];
  if (danglingRef.startsWith("scn-") || danglingRef.startsWith("ang-")) return ["场景图", "参考图"];
  if (danglingRef.startsWith("prop-")) return ["道具图", "参考图"];
  if (danglingRef.startsWith("sty-")) return ["风格图", "参考图"];
  return undefined;
}

export function patchDanglingOccurrencesOutsideAuto(
  content: string,
  relPath: string,
  danglingRef: string,
  replacementText: (matchedDisplayName: string) => string,
  options?: { fallbackLegacyNames?: readonly string[] },
): { after: string; count: number } {
  const autoZones = autoZoneRanges(content, relPath);
  const inAuto = (start: number, end: number): boolean => autoZones.some((zone) => start < zone.end && end > zone.start);
  const replacements: Array<{ start: number; end: number; next: string }> = [];
  const protectedEntityRefRanges: Array<{ start: number; end: number }> = [];
  const overlapsExisting = (start: number, end: number): boolean =>
    replacements.some((item) => start < item.end && end > item.start);
  const inProtectedEntityRef = (start: number, end: number): boolean =>
    protectedEntityRefRanges.some((zone) => start < zone.end && end > zone.start);

  for (const match of content.matchAll(/\[@([^\]\r\n]+?)\]\(ref:([A-Za-z0-9_-]+)\)/gu)) {
    const idx = match.index;
    if (idx === undefined) continue;
    const raw = match[0];
    const end = idx + raw.length;
    // 记录正文里全部既有实体引用区间（含与当前 danglingRef 无关的合法引用），防止第二遍传统 @ 扫描误伤并破坏成 [[@...]]。
    protectedEntityRefRanges.push({ start: idx, end });
    const displayName = (match[1] ?? "").replace(/^@/u, "");
    const refId = match[2] ?? "";
    if (refId !== danglingRef && raw !== danglingRef) continue;
    if (inAuto(idx, end)) continue;
    replacements.push({ start: idx, end, next: replacementText(displayName) });
  }

  // U2-13：同时覆盖传统 `@名称三视图 / @名称场景图 / @名称道具图 / @名称风格图 / @名称参考图`
  // 以及旧调用方传入实体 ID + displayName 的歧义传统引用，避免 0 替换却误报「已修复」。
  const normalizedFallbackNames = new Set(
    (options?.fallbackLegacyNames ?? [])
      .map((name) => stripLegacyOrDisplayName(name))
      .filter((name) => name.length > 0),
  );
  const allowedSuffixes = allowedLegacySuffixesForRef(danglingRef);
  const shouldMatchLegacyByToken = danglingRef.startsWith("@");
  const shouldMatchLegacyByFallbackName = normalizedFallbackNames.size > 0;

  if (shouldMatchLegacyByToken || shouldMatchLegacyByFallbackName) {
    const tokenPattern = /(?<!\[)@([^@\s，。、；;：:（）()【】\[\]<>《》"'`]+?)(三视图|场景图|道具图|风格图|参考图)/gu;
    for (const match of content.matchAll(tokenPattern)) {
      const idx = match.index;
      if (idx === undefined) continue;
      const rawToken = match[0];
      const matchedName = match[1] ?? "";
      const matchedSuffix = match[2] ?? "";
      const exactMatch = shouldMatchLegacyByToken && rawToken === danglingRef;
      const fallbackMatch =
        !exactMatch &&
        shouldMatchLegacyByFallbackName &&
        normalizedFallbackNames.has(matchedName) &&
        (allowedSuffixes === undefined || allowedSuffixes.includes(matchedSuffix));
      if (!exactMatch && !fallbackMatch) continue;
      const end = idx + rawToken.length;
      if (inAuto(idx, end) || overlapsExisting(idx, end) || inProtectedEntityRef(idx, end)) continue;
      replacements.push({ start: idx, end, next: replacementText(matchedName) });
    }
  }

  if (replacements.length === 0) return { after: content, count: 0 };
  replacements.sort((a, b) => a.start - b.start);
  let rebuilt = content;
  for (let i = replacements.length - 1; i >= 0; i -= 1) {
    const item = replacements[i]!;
    rebuilt = `${rebuilt.slice(0, item.start)}${item.next}${rebuilt.slice(item.end)}`;
  }
  return { after: rebuilt, count: replacements.length };
}

export async function resolveDanglingSettingRef(
  projectRoot: string,
  snapshot: ProjectSnapshot,
  rawInput: unknown,
  options?: StoryboardRefWriteOptions,
): Promise<StoryboardResolveDanglingResult> {
  const parsed = storyboardResolveDanglingInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new StoryboardEditError("storyboard-format", `悬空引用修复参数非法：${parsed.error.issues.map((issue) => issue.message).join("；")}`);
  }
  const input = parsed.data;
  const root = path.resolve(projectRoot);

  return withProjectWriteLock(root, async () => {
    const { shot } = await findShot(root, input.shotId);
    const catalogBefore = await scanStep2SettingsCatalog(root);
    let resolvedEntityId: string | null = null;
    let resolvedName = stripLegacyOrDisplayName(input.danglingRef, input.displayName);
    let createdSettingRelPath: string | null = null;

    const fallbackLegacyNames: string[] = [];
    if (input.displayName?.trim()) fallbackLegacyNames.push(input.displayName.trim());
    const catalogMatchForDangling = catalogBefore.byId.get(input.danglingRef);
    if (catalogMatchForDangling?.name) fallbackLegacyNames.push(catalogMatchForDangling.name);

    const fileRelPaths = [...new Set([shot.relPath, ...shot.storyboards.map((entry) => entry.relPath)])];
    const fileTexts: Array<{ relPath: string; before: string }> = [];
    for (const relPath of fileRelPaths) {
      const before = await readOptional(root, relPath);
      if (before !== null) fileTexts.push({ relPath, before });
    }
    assertExpectedFileSha256(fileTexts, input.expectedFileSha256);

    if (input.action === "rebind") {
      if (!input.targetEntityId) {
        throw new StoryboardEditError("storyboard-format", "改绑已有设定必须指定目标设定编号。");
      }
      const target = catalogBefore.byId.get(input.targetEntityId);
      if (target === undefined) {
        throw new StoryboardEditError("storyboard-setting-missing", `第 2 步设定库里找不到目标设定 ${input.targetEntityId}。`);
      }
      resolvedEntityId = target.entityId;
      resolvedName = target.name;
    } else if (input.action === "create-setting") {
      let matchedCount = 0;
      for (const { relPath, before } of fileTexts) {
        const probe = patchDanglingOccurrencesOutsideAuto(
          before,
          relPath,
          input.danglingRef,
          (matchedDisplayName) => matchedDisplayName || resolvedName,
          { fallbackLegacyNames },
        );
        matchedCount += probe.count;
      }
      if (matchedCount === 0) {
        throw new StoryboardEditError(
          "storyboard-dangling-missing",
          `镜头 ${input.shotId} 的人工正文中未找到悬空引用「${input.danglingRef}」，未新建第 2 步设定。`,
        );
      }
      const category = input.createCategory ?? inferTopLevelCategoryFromDangling(input.danglingRef);
      const createName = input.createName?.trim() || resolvedName;
      const created = await createStep2SettingEntryUnlocked(root, {
        category,
        name: createName,
        skipAssemble: true,
        skipCascade: true,
      });
      resolvedEntityId = created.entity.entityId;
      resolvedName = created.entity.name;
      createdSettingRelPath = created.relPath;
    }

    const pendingWrites: Array<{ relPath: string; before: string; after: string; replacementCount: number }> = [];

    for (const { relPath, before } of fileTexts) {
      const patched = patchDanglingOccurrencesOutsideAuto(
        before,
        relPath,
        input.danglingRef,
        (matchedDisplayName) => {
          if (input.action === "strip-ref") {
            return matchedDisplayName || resolvedName;
          }
          return `[@${resolvedName}](ref:${resolvedEntityId!})`;
        },
        { fallbackLegacyNames },
      );
      if (patched.after !== before && patched.count > 0) {
        pendingWrites.push({ relPath, before, after: patched.after, replacementCount: patched.count });
      }
    }

    const realRoot = await realpath(root);
    const writtenFiles: Array<{ dest: string; relPath: string; before: string }> = [];
    let snapshotRelPath = "";
    try {
      const snapshotId = `dangling-${Date.now()}-${randomUUID().slice(0, 8)}`;
      const snapshotAbs = resolveAvwSafePath(realRoot, SNAPSHOTS_DIR_NAME, "dangling-resolve", `${snapshotId}.json`);
      snapshotRelPath = path.relative(realRoot, snapshotAbs).replace(/\\/gu, "/");
      await mkdir(path.dirname(snapshotAbs), { recursive: true });
      await atomicWriteFile(
        snapshotAbs,
        `${JSON.stringify({
          schemaVersion: 1,
          snapshotId,
          createdAt: new Date().toISOString(),
          shotId: input.shotId,
          action: input.action,
          danglingRef: input.danglingRef,
          resolvedEntityId,
          resolvedName,
          files: pendingWrites.map((item) => ({
            relPath: item.relPath,
            beforeSha256: structureHash(item.before),
            afterSha256: structureHash(item.after),
            contentBefore: item.before,
          })),
        }, null, 2)}\n`,
        { allowedRoot: realRoot },
      );

      for (const [index, item] of pendingWrites.entries()) {
        const dest = await structureStorePath(root, item.relPath);
        await options?.beforeWriteFile?.(item.relPath, index);
        await atomicWriteFile(dest, item.after, { allowedRoot: realRoot });
        writtenFiles.push({ dest, relPath: item.relPath, before: item.before });
      }
    } catch (error: unknown) {
      for (let i = writtenFiles.length - 1; i >= 0; i -= 1) {
        const entry = writtenFiles[i]!;
        await atomicWriteFile(entry.dest, entry.before, { allowedRoot: realRoot }).catch(() => undefined);
      }
      await cleanupCreatedSettingIfAny(realRoot, createdSettingRelPath);
      if (error instanceof StoryboardEditError) {
        throw error;
      }
      const msg = error instanceof Error ? error.message : String(error);
      throw new StoryboardEditError("storyboard-write-failed", `写入失败，已撤销本次变更：${msg}`);
    }

    if (pendingWrites.length > 0 || input.action === "create-setting") {
      const assembled = await assembleContentTree(root);
      const filtered = filterAssembledTouchedPaths({
        modifiedSourceRelPaths: [
          ...pendingWrites.map((item) => item.relPath),
          ...(createdSettingRelPath !== null ? [createdSettingRelPath] : []),
        ],
        deletedDerivedRelPaths: [],
        assembleResult: assembled,
      });
      for (const failure of filtered.writeFailures) {
        console.warn(`[storyboard-write] summary write failure (${failure.relPath}): ${failure.message}`);
      }
      if (filtered.touchedRelPaths.length > 0) {
        await syncBaselineAfterDesktopWrite(root, filtered.touchedRelPaths);
      }
      await applyCascadeImpactUnlocked(root, {
        changeKind: "shot-detail",
        targetShotIds: [input.shotId],
        scope: "all",
        reason: "分镜悬空设定引用已解析",
      });
    }

    const view = await readStoryboardReview(root, snapshot);
    return {
      action: input.action,
      snapshotRelPath,
      resolvedEntityId,
      resolvedName,
      updatedFiles: pendingWrites.map((item) => ({ relPath: item.relPath, replacementCount: item.replacementCount })),
      view,
      shot: findShotView(view, input.shotId),
    };
  });
}

export const storyboardSettingRefInputSchema = z.object({
  shotId: z.string().min(1).max(120),
  action: z.enum(["bind", "unbind"]),
  entityId: z.string().regex(/^(?:chr|scn|sta|ang|prop|sty)-[0-9a-f]{24}$/u, "设定编号格式不合法。"),
  segmentRelPath: z.string().min(1).max(300).optional(),
  storyboardNumber: z.number().int().positive().max(6).optional(),
  storyboardId: z.string().min(1).max(80).optional(),
  expectedFileSha256: z.record(z.string().min(1).max(300), digest).optional(),
}).strict();

export type StoryboardSettingRefInput = z.infer<typeof storyboardSettingRefInputSchema>;

export interface StoryboardSettingRefResult {
  action: "bind" | "unbind";
  entityId: string;
  entityName: string;
  snapshotRelPath: string | null;
  updatedFiles: Array<{ relPath: string; changeCount: number }>;
  view: StoryboardReviewView;
  shot: StoryboardShotView | null;
}

function escapeRegExpForRef(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function stripSettingRefOutsideAuto(
  content: string,
  relPath: string,
  entityId: string,
  entityName: string | null,
): { after: string; count: number } {
  const autoZones = autoZoneRanges(content, relPath);
  const inAuto = (start: number, end: number): boolean => autoZones.some((zone) => start < zone.end && end > zone.start);
  const removals: Array<{ start: number; end: number }> = [];
  const protectedEntityRefRanges: Array<{ start: number; end: number }> = [];
  const inProtectedEntityRef = (start: number, end: number): boolean =>
    protectedEntityRefRanges.some((zone) => start < zone.end && end > zone.start);

  for (const match of content.matchAll(/\[@[^\]\r\n]+?\]\(ref:([A-Za-z0-9_-]+)\)/gu)) {
    const idx = match.index;
    if (idx === undefined) continue;
    const end = idx + match[0].length;
    // D3-02: 记录正文全部既有实体引用区间（含同名但不同 entityId 的引用），防止第二遍传统 @ 扫描误伤并破坏 Markdown。
    protectedEntityRefRanges.push({ start: idx, end });
    if ((match[1] ?? "") !== entityId) continue;
    if (inAuto(idx, end)) continue;
    removals.push({ start: idx, end });
  }

  if (entityName !== null && entityName.trim().length > 0) {
    const legacyPattern = new RegExp(
      `(?<!\\[)@${escapeRegExpForRef(entityName.trim())}(?:三视图|场景图|道具图|风格图|参考图)`,
      "gu",
    );
    for (const match of content.matchAll(legacyPattern)) {
      const idx = match.index;
      if (idx === undefined) continue;
      const end = idx + match[0].length;
      if (inAuto(idx, end) || inProtectedEntityRef(idx, end)) continue;
      if (removals.some((existing) => idx < existing.end && end > existing.start)) continue;
      removals.push({ start: idx, end });
    }
  }

  if (removals.length === 0) return { after: content, count: 0 };
  removals.sort((a, b) => a.start - b.start);
  let rebuilt = content;
  for (let i = removals.length - 1; i >= 0; i -= 1) {
    const item = removals[i]!;
    let start = item.start;
    let end = item.end;
    const prevChar = start > 0 ? rebuilt[start - 1] : "";
    const nextChar = end < rebuilt.length ? rebuilt[end] : "";
    if ((prevChar === " " || prevChar === "\t") && (nextChar === " " || nextChar === "\t" || nextChar === "\n" || nextChar === "\r" || nextChar === "")) {
      start -= 1;
    } else if (nextChar === " " && (prevChar === "" || prevChar === "\n" || prevChar === "：")) {
      end += 1;
    }
    rebuilt = `${rebuilt.slice(0, start)}${rebuilt.slice(end)}`;
  }
  return { after: rebuilt, count: removals.length };
}

function hasSettingRefInContent(
  content: string,
  relPath: string,
  entityId: string,
  entityName: string | null,
): boolean {
  const autoZones = autoZoneRanges(content, relPath);
  const inAuto = (start: number, end: number): boolean => autoZones.some((zone) => start < zone.end && end > zone.start);
  const protectedEntityRefRanges: Array<{ start: number; end: number }> = [];
  const inProtectedEntityRef = (start: number, end: number): boolean =>
    protectedEntityRefRanges.some((zone) => start < zone.end && end > zone.start);

  for (const match of content.matchAll(/\[@[^\]\r\n]+?\]\(ref:([A-Za-z0-9_-]+)\)/gu)) {
    const idx = match.index;
    if (idx === undefined) continue;
    const end = idx + match[0].length;
    protectedEntityRefRanges.push({ start: idx, end });
    if ((match[1] ?? "") === entityId && !inAuto(idx, end)) {
      return true;
    }
  }
  if (entityName !== null && entityName.trim().length > 0) {
    const legacyPattern = new RegExp(
      `(?<!\\[)@${escapeRegExpForRef(entityName.trim())}(?:三视图|场景图|道具图|风格图|参考图)`,
      "gu",
    );
    for (const match of content.matchAll(legacyPattern)) {
      const idx = match.index;
      if (idx === undefined) continue;
      const end = idx + match[0].length;
      if (!inAuto(idx, end) && !inProtectedEntityRef(idx, end)) {
        return true;
      }
    }
  }
  return false;
}

export async function updateShotSettingRef(
  projectRoot: string,
  snapshot: ProjectSnapshot,
  rawInput: unknown,
  options?: StoryboardRefWriteOptions,
): Promise<StoryboardSettingRefResult> {
  const parsed = storyboardSettingRefInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new StoryboardEditError("storyboard-format", `分镜设定引用参数不合法：${parsed.error.issues.map((issue) => issue.message).join("；")}`);
  }
  const input = parsed.data;
  const root = path.resolve(projectRoot);

  return withProjectWriteLock(root, async () => {
    const { shot } = await findShot(root, input.shotId);
    const catalog = await scanStep2SettingsCatalog(root);
    const entity = catalog.byId.get(input.entityId);

    if (input.action === "bind" && entity === undefined) {
      throw new StoryboardEditError("storyboard-setting-missing", "第 2 步设定库里找不到要绑定的世界设定。");
    }

    if (input.expectedFileSha256 !== undefined) {
      const fileRelPaths = [...new Set([shot.relPath, ...shot.storyboards.map((entry) => entry.relPath)])];
      const fileTexts: Array<{ relPath: string; before: string }> = [];
      for (const relPath of fileRelPaths) {
        const before = await readOptional(root, relPath);
        if (before !== null) fileTexts.push({ relPath, before });
      }
      assertExpectedFileSha256(fileTexts, input.expectedFileSha256);
    }

    const pendingWrites: Array<{ relPath: string; before: string; after: string; changeCount: number }> = [];

    if (input.action === "bind") {
      const entityName = entity!.name;
      const refToken = `[@${entityName}](ref:${input.entityId})`;
      const isSingleFile = shot.document.isSingleFile === true;
      const targetsSpecificSegment =
        input.segmentRelPath !== undefined
        || input.storyboardNumber !== undefined
        || input.storyboardId !== undefined;
      const targetSegment = targetsSpecificSegment
        ? shot.storyboards.find((entry) => {
            if (input.segmentRelPath !== undefined && entry.relPath !== input.segmentRelPath) return false;
            if (input.storyboardNumber !== undefined && entry.document.storyboardNumber !== input.storyboardNumber) return false;
            if (input.storyboardId !== undefined && entry.document.storyboardId !== input.storyboardId) return false;
            return true;
          })
        : undefined;
      if (targetsSpecificSegment && targetSegment === undefined) {
        throw new StoryboardEditError("storyboard-format", "指定的分镜段不属于当前镜头。");
      }

      let alreadyBound = false;
      if (isSingleFile && targetSegment !== undefined) {
        alreadyBound = hasSettingRefInContent(targetSegment.document.raw, targetSegment.relPath, input.entityId, entityName);
      } else {
        const fileRelPaths = [...new Set([shot.relPath, ...shot.storyboards.map((entry) => entry.relPath)])];
        for (const relPath of fileRelPaths) {
          const text = await readOptional(root, relPath);
          if (text !== null && hasSettingRefInContent(text, relPath, input.entityId, entityName)) {
            alreadyBound = true;
            break;
          }
        }
      }

      if (!alreadyBound) {
        if (targetSegment !== undefined) {
          const before = await readOptional(root, targetSegment.relPath);
          if (before === null) {
            throw new StoryboardEditError("storyboard-format", `找不到分镜文件 ${targetSegment.relPath}。`);
          }
          let after: string;
          if (isSingleFile) {
            const durationLimit = await readCreativeDurationLimit(root);
            const currentAction = targetSegment.document.segmentFields.action ?? "";
            const nextAction = currentAction.trim().length > 0 ? `${currentAction.trim()} ${refToken}` : refToken;
            after = patchSingleFileSegmentText(
              before,
              targetSegment.relPath,
              shot.shotId,
              targetSegment.document.storyboardNumber,
              { action: nextAction },
              [],
              durationLimit,
            );
          } else {
            const segDoc = parseStoryboardDocument(targetSegment.relPath, before);
            const currentAction = segDoc.segmentFields.action ?? "";
            const nextAction = currentAction.trim().length > 0 ? `${currentAction.trim()} ${refToken}` : refToken;
            after = patchStoryboardText(before, segDoc, { action: nextAction }, []);
          }
          if (after !== before) {
            pendingWrites.push({ relPath: targetSegment.relPath, before, after, changeCount: 1 });
          }
        } else {
          const before = await readOptional(root, shot.relPath);
          if (before === null) {
            throw new StoryboardEditError("storyboard-format", `找不到镜头汇总文件 ${shot.relPath}。`);
          }
          const shotDoc = parseShotDocument(shot.relPath, before);
          const introText = (shotDoc.introduction ?? "").trim();
          const nextIntro = introText.length > 0 ? `${introText} ${refToken}` : refToken;
          const after = patchIntroduction(before, nextIntro, []);
          if (after !== before) {
            pendingWrites.push({ relPath: shot.relPath, before, after, changeCount: 1 });
          }
        }
      }
    } else {
      const fileRelPaths = [...new Set([shot.relPath, ...shot.storyboards.map((entry) => entry.relPath)])];
      const entityName = entity?.name ?? null;
      for (const relPath of fileRelPaths) {
        const before = await readOptional(root, relPath);
        if (before === null) continue;
        const stripped = stripSettingRefOutsideAuto(before, relPath, input.entityId, entityName);
        if (stripped.after !== before && stripped.count > 0) {
          pendingWrites.push({ relPath, before, after: stripped.after, changeCount: stripped.count });
        }
      }
    }

    let snapshotRelPath: string | null = null;
    if (pendingWrites.length > 0) {
      const realRoot = await realpath(root);
      const writtenFiles: Array<{ dest: string; relPath: string; before: string }> = [];
      try {
        const snapshotId = `setting-ref-${Date.now()}-${randomUUID().slice(0, 8)}`;
        const snapshotAbs = resolveAvwSafePath(realRoot, SNAPSHOTS_DIR_NAME, "storyboard-refs", `${snapshotId}.json`);
        snapshotRelPath = path.relative(realRoot, snapshotAbs).replace(/\\/gu, "/");
        await mkdir(path.dirname(snapshotAbs), { recursive: true });
        await atomicWriteFile(
          snapshotAbs,
          `${JSON.stringify({
            schemaVersion: 1,
            snapshotId,
            createdAt: new Date().toISOString(),
            shotId: input.shotId,
            action: input.action,
            entityId: input.entityId,
            entityName: entity?.name ?? "",
            files: pendingWrites.map((item) => ({
              relPath: item.relPath,
              beforeSha256: structureHash(item.before),
              afterSha256: structureHash(item.after),
              contentBefore: item.before,
            })),
          }, null, 2)}\n`,
          { allowedRoot: realRoot },
        );

        for (const [index, item] of pendingWrites.entries()) {
          const dest = await structureStorePath(root, item.relPath);
          await options?.beforeWriteFile?.(item.relPath, index);
          await atomicWriteFile(dest, item.after, { allowedRoot: realRoot });
          writtenFiles.push({ dest, relPath: item.relPath, before: item.before });
        }
      } catch (error: unknown) {
        for (let i = writtenFiles.length - 1; i >= 0; i -= 1) {
          const entry = writtenFiles[i]!;
          await atomicWriteFile(entry.dest, entry.before, { allowedRoot: realRoot }).catch(() => undefined);
        }
        if (error instanceof StoryboardEditError) {
          throw error;
        }
        const msg = error instanceof Error ? error.message : String(error);
        throw new StoryboardEditError("storyboard-write-failed", `写入失败，已撤销本次变更：${msg}`);
      }
      const assembled = await assembleContentTree(root);
      const filtered = filterAssembledTouchedPaths({
        modifiedSourceRelPaths: pendingWrites.map((item) => item.relPath),
        deletedDerivedRelPaths: [],
        assembleResult: assembled,
      });
      for (const failure of filtered.writeFailures) {
        console.warn(`[storyboard-write] summary write failure (${failure.relPath}): ${failure.message}`);
      }
      if (filtered.touchedRelPaths.length > 0) {
        await syncBaselineAfterDesktopWrite(root, filtered.touchedRelPaths);
      }
      await applyCascadeImpactUnlocked(root, {
        changeKind: "shot-detail",
        targetShotIds: [input.shotId],
        scope: "all",
        reason: "分镜世界设定引用已更新",
      });
    }

    const view = await readStoryboardReview(root, snapshot);
    return {
      action: input.action,
      entityId: input.entityId,
      entityName: entity?.name ?? "",
      snapshotRelPath,
      updatedFiles: pendingWrites.map((item) => ({ relPath: item.relPath, changeCount: item.changeCount })),
      view,
      shot: findShotView(view, input.shotId),
    };
  });
}
