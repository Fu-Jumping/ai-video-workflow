import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

import {
  buildContentTree,
  findContentBlock,
  getContentBlockBody,
  parseContentBlocks,
  parseShotDocument,
  parseStoryboardDocument,
  renderManualBlock,
  replaceContentBlockBody,
  type ContentTreeShot,
  type StoryboardDocument,
} from "ai-video-workflow/lib/content-tree";
import { assembleContentTree, readGeneratedFileHash } from "ai-video-workflow/lib/content-assemble";
import { SCENE_OVERVIEW_FILE, SHOT_GROUP_OVERVIEW_FILE } from "ai-video-workflow/lib/constants";
import { AVW_STRUCTURE_EDITS_BACKUPS_REL_DIR, resolveAvwSafePath, SNAPSHOTS_DIR_NAME } from "../persist/avw-paths.js";
import { saveStoryboardReceipt, type StoryboardReceipt } from "../persist/storyboard-edit-store.js";
import { structureStorePath } from "../persist/structure-edit-store.js";
import { atomicWriteFile } from "./atomic-write.js";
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

const AUTO_BLOCK_NAMES = ["分镜速览", "图片提示词", "镜头段拼装"] as const;

/** 文档视图改镜头汇总：只允许改 H1 展示名与人工区块；自动区块、编号和映射保持原样。 */
function validateSummaryDocumentEdit(relPath: string, before: string, after: string): void {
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
  const beforeHash = readGeneratedFileHash(before);
  const afterHash = readGeneratedFileHash(after);
  if (beforeHash !== afterHash) {
    throw new StoryboardEditError("storyboard-protected", "文件级哈希标记由整理流程维护，不能在文档视图直接改动。");
  }
  const beforeAutoBlocks = parseContentBlocks(before, relPath).blocks.filter((block) => block.kind === "auto");
  const afterAutoBlocks = parseContentBlocks(after, relPath).blocks.filter((block) => block.kind === "auto");
  if (beforeAutoBlocks.length !== afterAutoBlocks.length) {
    throw new StoryboardEditError("storyboard-protected", "分镜自动区块标记数量不能增删或改动；只改人工内容区。");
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

export async function planStoryboardSave(root: string, input: StoryboardSaveRequest): Promise<StoryboardSavePlan> {
  const parsed = storyboardSaveInputSchema.parse(input);
  const { shot } = await findShot(root, parsed.shotId);
  const summaryText = await readOptional(root, shot.relPath);
  if (summaryText === null) throw new StoryboardEditError("storyboard-stale", "镜头汇总文件当前读不到，未写入。");
  if (structureHash(summaryText) !== parsed.baseline.summarySha256) {
    throw new StoryboardEditError("storyboard-stale", "镜头汇总已被外部修改，请重新读取后再保存；当前草稿未写入。");
  }
  const notes: string[] = [];
  const changes: StoryboardFileChange[] = [];
  const baselineByPath = new Map(parsed.baseline.segments.map((entry) => [entry.relPath, entry.sha256]));
  const durationLimit = await readCreativeDurationLimit(root);

  if (parsed.documentEdit !== undefined) {
    if (parsed.shot.name !== undefined || parsed.shot.introduction !== undefined || parsed.segments.length > 0) {
      throw new StoryboardEditError("storyboard-format", "文档视图保存不能同时提交结构化字段；请分开保存。");
    }
    const edit = parsed.documentEdit;
    const sceneOverviewRelPath = path.posix.join(path.posix.dirname(path.posix.dirname(shot.directoryRelPath)), SCENE_OVERVIEW_FILE);
    const groupOverviewRelPath = path.posix.join(path.posix.dirname(shot.directoryRelPath), SHOT_GROUP_OVERVIEW_FILE);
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
    if (isSummary) validateSummaryDocumentEdit(edit.relPath, before, edit.content);
    else if (isSceneOverview) validateOverviewDocumentEdit(edit.relPath, before, edit.content, "场镜头组表");
    else if (isGroupOverview) validateOverviewDocumentEdit(edit.relPath, before, edit.content, "组镜头表");
    else validateSegmentDocumentEdit(edit.relPath, before, edit.content);
    if (edit.content !== before) changes.push({ relPath: edit.relPath, before, after: edit.content, kind: isSummary || isSceneOverview || isGroupOverview ? "shot" : "segment" });
    const durations = shot.storyboards.map((entry) => entry.relPath === edit.relPath
      ? parseStoryboardDocument(entry.relPath, edit.content).segmentFields.durationSeconds
      : entry.document.segmentFields.durationSeconds);
    const durationSeconds = assertDurationLimit(durations, durationLimit);
    if (changes.length === 0) notes.push("没有检测到需要写入的变化。");
    return { changes, summary: shot, notes, durationSeconds };
  }

  const known = new Set(shot.storyboards.map((entry) => entry.relPath));
  if (baselineByPath.size !== shot.storyboards.length) throw new StoryboardEditError("storyboard-stale", "分镜清单已变化（数量不一致），请重新读取后再保存。");
  for (const relPath of baselineByPath.keys()) if (!known.has(relPath)) throw new StoryboardEditError("storyboard-stale", `分镜清单已变化：${relPath} 不在当前镜头里。`);
  for (const storyboard of shot.storyboards) {
    const current = await readOptional(root, storyboard.relPath);
    if (current === null || structureHash(current) !== baselineByPath.get(storyboard.relPath)) {
      throw new StoryboardEditError("storyboard-stale", `${storyboard.relPath} 已被外部修改，请重新读取后再保存；当前草稿未写入。`);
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
  if (summaryAfter !== summaryText) changes.push({ relPath: shot.relPath, before: summaryText, after: summaryAfter, kind: "shot" });

  const durationInput = new Map<string, number | null>();
  for (const segment of parsed.segments) {
    const storyboard = shot.storyboards.find((entry) => entry.relPath === segment.relPath);
    if (storyboard === undefined) throw new StoryboardEditError("storyboard-stale", `分镜清单已变化：${segment.relPath}。`);
    const before = await readOptional(root, segment.relPath);
    if (before === null) throw new StoryboardEditError("storyboard-stale", `${segment.relPath} 当前读不到，未写入。`);
    if (structureHash(before) !== baselineByPath.get(segment.relPath)) throw new StoryboardEditError("storyboard-stale", `${segment.relPath} 已被外部修改，请重新读取后再保存；当前草稿未写入。`);
    const document = parseStoryboardDocument(segment.relPath, before);
    if (segment.fields.durationSeconds !== undefined) durationInput.set(segment.relPath, segment.fields.durationSeconds);
    const after = patchStoryboardText(before, document, segment.fields, notes, durationLimit);
    if (after !== before) changes.push({ relPath: segment.relPath, before, after, kind: "segment" });
  }

  const durations = shot.storyboards.map((storyboard) => durationInput.get(storyboard.relPath) ?? storyboard.document.segmentFields.durationSeconds);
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
        const hasShotMetaChange = normalized.shot.name !== undefined || normalized.shot.introduction !== undefined || normalized.documentEdit !== undefined;
        const hasNonDurationSegChange = normalized.segments.some((seg) =>
          Object.entries(seg.fields ?? {}).some(([k, v]) => k !== "durationSeconds" && v !== undefined),
        );
        const onlyDurationChanged = !hasShotMetaChange && !hasNonDurationSegChange && normalized.segments.some((seg) => seg.fields?.durationSeconds !== undefined);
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

export const storyboardResolveDanglingInputSchema = z.object({
  shotId: z.string().min(1).max(120),
  danglingRef: z.string().min(1).max(240),
  displayName: z.string().trim().min(1).max(120).optional(),
  action: z.enum(["rebind", "create-setting", "strip-ref"]),
  targetEntityId: z.string().regex(/^(?:chr|scn|sta|ang|prop|sty)-[0-9a-f]{24}$/u).optional(),
  createCategory: z.enum(["character", "scene", "prop", "style"]).optional(),
  createName: z.string().trim().min(1).max(120).optional(),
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
      const category = input.createCategory ?? inferTopLevelCategoryFromDangling(input.danglingRef);
      const createName = input.createName?.trim() || resolvedName;
      const created = await createStep2SettingEntryUnlocked(root, { category, name: createName });
      resolvedEntityId = created.entity.entityId;
      resolvedName = created.entity.name;
    }

    const fallbackLegacyNames: string[] = [];
    if (input.displayName?.trim()) fallbackLegacyNames.push(input.displayName.trim());
    const catalogMatchForDangling = catalogBefore.byId.get(input.danglingRef);
    if (catalogMatchForDangling?.name) fallbackLegacyNames.push(catalogMatchForDangling.name);

    const fileRelPaths = [shot.relPath, ...shot.storyboards.map((entry) => entry.relPath)];
    const pendingWrites: Array<{ relPath: string; before: string; after: string; replacementCount: number }> = [];

    for (const relPath of fileRelPaths) {
      const before = await readOptional(root, relPath);
      if (before === null) continue;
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
    const snapshotId = `dangling-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const snapshotAbs = resolveAvwSafePath(realRoot, SNAPSHOTS_DIR_NAME, "dangling-resolve", `${snapshotId}.json`);
    const snapshotRelPath = path.relative(realRoot, snapshotAbs).replace(/\\/gu, "/");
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

    for (const item of pendingWrites) {
      const dest = await structureStorePath(root, item.relPath);
      await atomicWriteFile(dest, item.after, { allowedRoot: realRoot });
    }

    if (pendingWrites.length > 0 || input.action === "create-setting") {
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

    const pendingWrites: Array<{ relPath: string; before: string; after: string; changeCount: number }> = [];

    if (input.action === "bind") {
      const entityName = entity!.name;
      const refToken = `[@${entityName}](ref:${input.entityId})`;
      const fileRelPaths = [shot.relPath, ...shot.storyboards.map((entry) => entry.relPath)];
      let alreadyBound = false;
      for (const relPath of fileRelPaths) {
        const text = await readOptional(root, relPath);
        if (text !== null && hasSettingRefInContent(text, relPath, input.entityId, entityName)) {
          alreadyBound = true;
          break;
        }
      }

      if (!alreadyBound) {
        if (input.segmentRelPath !== undefined) {
          const targetSegment = shot.storyboards.find((entry) => entry.relPath === input.segmentRelPath);
          if (targetSegment === undefined) {
            throw new StoryboardEditError("storyboard-format", "指定的分镜段不属于当前镜头。");
          }
          const before = await readOptional(root, targetSegment.relPath);
          if (before === null) {
            throw new StoryboardEditError("storyboard-format", `找不到分镜文件 ${targetSegment.relPath}。`);
          }
          const segDoc = parseStoryboardDocument(targetSegment.relPath, before);
          const currentAction = segDoc.segmentFields.action ?? "";
          const nextAction = currentAction.trim().length > 0 ? `${currentAction.trim()} ${refToken}` : refToken;
          const after = patchStoryboardText(before, segDoc, { action: nextAction }, []);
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
      const fileRelPaths = [shot.relPath, ...shot.storyboards.map((entry) => entry.relPath)];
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

      for (const item of pendingWrites) {
        const dest = await structureStorePath(root, item.relPath);
        await atomicWriteFile(dest, item.after, { allowedRoot: realRoot });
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
