// 四级联动评估、视频分段等比分配与 Step 4 ↔ Step 5 参考图双向同步引擎。
// - 0 级静默改动零写入零暂停；1–2 级局部标记受影响镜头并自动暂停待发单任务；3 级全局大改标出全片波及面；
// - allocateProportionalDurations 严格保证每段 >= 1s 且总和精确等于目标模型时长，退化场景显式校验报错；
// - syncShotReferenceOrder 受 withProjectWriteLock + atomicWriteFile 保护，双向同步 .cranefilm/shot-overrides.json，绝不覆盖手工锁定提示词。
import { createHash, randomUUID } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

import { buildContentTree } from "cranefilm/lib/content-tree";
import { assembleContentTree } from "cranefilm/lib/content-assemble";
import { resolveSafeProjectRelativePath } from "cranefilm/lib/media-records";
import { listStep2SettingDocuments } from "cranefilm/lib/setting-models";

import { resolveAvwSafePath } from "../persist/avw-paths.js";
import { isSafeProjectFilePresent } from "../references/library.js";
import type { ReferenceAdherenceStrength, ReferenceIntentTag } from "../references/types.js";
import { atomicWriteFile } from "./atomic-write.js";
import { syncBaselineAfterDesktopWrite } from "./external-review-service.js";
import { filterAssembledTouchedPaths } from "./keyframe-source-sync.js";
import { withProjectWriteLock } from "./project-write-lock.js";

const MAX_KEYFRAMES = 4;
const SHOT_OVERRIDES_FILE_NAME = "shot-overrides.json";
const CASCADE_IMPACTS_FILE_NAME = "cascade-impacts.json";

export type PromptOverrideMode = "inherit" | "override";

export interface PromptReferenceSlot {
  id: string;
  referenceId?: string;
  cropId?: string;
  path: string;
  sha256: string;
  title: string;
  intent: ReferenceIntentTag;
  characterSubtype?: "face_only" | "full_outfit";
  strength: ReferenceAdherenceStrength;
  realisticFaceNotice?: boolean;
}

export type PromptSyncMode = "auto" | "manual-locked";

export interface Step4KeyframeOverride {
  id: string;
  no: string;
  segmentNumber: number;
  moment: string;
  model?: string;
  platform?: "gpt-image-2" | "midjourney";
  params?: Record<string, unknown>;
  avoidMode?: PromptOverrideMode;
  avoidTerms?: string[];
  avoidTermsEn?: string[];
  leadText?: string;
  visualBody?: string;
  referenceOrder?: PromptReferenceSlot[];
  syncMode?: PromptSyncMode;
  manualPrompt?: string;
  storedBaseSha256?: string;
  promptSha256?: string;
  manualUpdatedAt?: string;
}

export interface SoundSubtitleConstraints {
  keepAmbient: boolean;
  noMusic: boolean;
  noSubtitle: boolean;
}

export interface Step5VideoOverride {
  model?: string;
  modeType?: string;
  params?: Record<string, unknown>;
  includeSegmentDuration?: boolean;
  styleLimitMode?: PromptOverrideMode;
  styleLimit?: string;
  soundConstraints?: SoundSubtitleConstraints;
  leadBinding?: string;
  overviewTask?: string;
  segmentLines?: string[];
  tailStyle?: string;
  referenceOrder?: PromptReferenceSlot[];
  syncMode?: PromptSyncMode;
  manualPrompt?: string;
  storedBaseSha256?: string;
  promptSha256?: string;
  manualUpdatedAt?: string;
}

export interface ShotPromptOverrideEntry {
  activeKeyframeId?: string;
  skipKeyframes?: boolean;
  deletedKeyframeIds?: string[];
  keyframes?: Step4KeyframeOverride[];
  video?: Step5VideoOverride;
}

export interface ShotOverridesStore {
  version: 1;
  updatedAt: string;
  shots: Record<string, ShotPromptOverrideEntry>;
}

export const referenceSlotSchema: z.ZodType<PromptReferenceSlot> = z
  .object({
    id: z.string().min(1).max(120),
    referenceId: z.string().min(1).max(120).optional(),
    cropId: z.string().min(1).max(120).optional(),
    path: z.string().min(1).max(500),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u),
    title: z.string().min(1).max(160),
    intent: z.enum(["character", "outfit", "scene_mood", "object_shape", "composition", "color_style"]),
    characterSubtype: z.enum(["face_only", "full_outfit"]).optional(),
    strength: z.enum(["light", "balanced", "strict"]),
    realisticFaceNotice: z.boolean().optional(),
  })
  .strict();

export const step4KeyframeOverrideSchema = z
  .object({
    id: z.string().regex(/^keyframe-0[1-4]$/u),
    no: z.string().regex(/^0[1-4]$/u),
    segmentNumber: z.number().int().min(1).max(6),
    moment: z.string().max(500),
    model: z.string().min(1).max(120).optional(),
    platform: z.enum(["gpt-image-2", "midjourney"]).optional(),
    params: z.record(z.string(), z.unknown()).optional(),
    avoidMode: z.enum(["inherit", "override"]).optional(),
    avoidTerms: z.array(z.string().max(120)).max(40).optional(),
    avoidTermsEn: z.array(z.string().max(120)).max(40).optional(),
    leadText: z.string().max(2_000).optional(),
    visualBody: z.string().max(12_000).optional(),
    referenceOrder: z.array(referenceSlotSchema).max(20).optional(),
    syncMode: z.enum(["auto", "manual-locked"]).optional(),
    manualPrompt: z.string().max(20_000).optional(),
    storedBaseSha256: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
    promptSha256: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
    manualUpdatedAt: z.string().max(64).optional(),
  })
  .strict();

export const step5VideoOverrideSchema = z
  .object({
    model: z.string().min(1).max(120).optional(),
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
    leadBinding: z.string().max(4_000).optional(),
    overviewTask: z.string().max(4_000).optional(),
    segmentLines: z.array(z.string().max(4_000)).max(6).optional(),
    tailStyle: z.string().max(4_000).optional(),
    referenceOrder: z.array(referenceSlotSchema).max(20).optional(),
    syncMode: z.enum(["auto", "manual-locked"]).optional(),
    manualPrompt: z.string().max(20_000).optional(),
    storedBaseSha256: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
    promptSha256: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
    manualUpdatedAt: z.string().max(64).optional(),
  })
  .strict();

export const shotOverridesFileSchema = z
  .object({
    version: z.literal(1),
    updatedAt: z.string(),
    shots: z.record(
      z.string(),
      z
        .object({
          activeKeyframeId: z.string().optional(),
          skipKeyframes: z.boolean().optional(),
          deletedKeyframeIds: z.array(z.string().regex(/^keyframe-0[1-4]$/u)).max(MAX_KEYFRAMES).optional(),
          keyframes: z.array(step4KeyframeOverrideSchema).max(MAX_KEYFRAMES).optional(),
          video: step5VideoOverrideSchema.optional(),
        })
        .strict(),
    ),
  })
  .strict();

export class CascadeEngineError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly httpStatus = 200,
  ) {
    super(message);
    this.name = "CascadeEngineError";
  }
}

export class DurationAllocationError extends Error {
  constructor(
    readonly code:
      | "empty-segments"
      | "invalid-segment-duration"
      | "invalid-target-duration"
      | "target-shorter-than-segments",
    message: string,
  ) {
    super(message);
    this.name = "DurationAllocationError";
  }
}

async function readTextIfPresent(absPath: string): Promise<string | null> {
  try {
    const info = await lstat(absPath);
    if (info.isSymbolicLink() || !info.isFile()) return null;
    return await readFile(absPath, "utf8");
  } catch (error: unknown) {
    if ((error as { code?: string }).code === "ENOENT") return null;
    throw error;
  }
}

function stripAutoPreviewBlocks(content: string): string {
  return content.replace(
    /<!--\s*avw:auto:start\s+name=完整视频提示词预览\s*-->[\s\S]*?<!--\s*avw:auto:end\s+name=完整视频提示词预览\s*-->/gu,
    "",
  );
}

function compareCodePoint(a: string, b: string): number {
  return a === b ? 0 : a < b ? -1 : 1;
}

async function collectMarkdownRelPathsRecursive(
  projectRoot: string,
  baseRelDir: string,
  out: string[],
): Promise<void> {
  const absDir = resolveSafeProjectRelativePath(projectRoot, baseRelDir);
  if (absDir === null) return;
  const dirInfo = await lstat(absDir).catch(() => null);
  if (!dirInfo || dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return;
  const entries = await readdir(absDir, { withFileTypes: true }).catch(() => []);
  entries.sort((a, b) => compareCodePoint(a.name, b.name));
  for (const entry of entries) {
    const relChild = path.posix.join(baseRelDir.replace(/\\/gu, "/"), entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      await collectMarkdownRelPathsRecursive(projectRoot, relChild, out);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      out.push(relChild);
    }
  }
}

export async function readShotOverrides(projectRoot: string): Promise<ShotOverridesStore> {
  const target = resolveAvwSafePath(projectRoot, SHOT_OVERRIDES_FILE_NAME);
  const raw = await readTextIfPresent(target);
  if (raw === null) {
    return { version: 1, updatedAt: new Date(0).toISOString(), shots: {} };
  }
  try {
    const parsed = shotOverridesFileSchema.safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
  } catch {
    // 损坏时回退为空结构，不阻断只读展示
  }
  return { version: 1, updatedAt: new Date(0).toISOString(), shots: {} };
}

export async function readShotOverridesStrict(projectRoot: string): Promise<ShotOverridesStore> {
  const target = resolveAvwSafePath(projectRoot, SHOT_OVERRIDES_FILE_NAME);
  const raw = await readTextIfPresent(target);
  if (raw === null) {
    return { version: 1, updatedAt: new Date(0).toISOString(), shots: {} };
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (error: unknown) {
    throw new CascadeEngineError(
      "shot-overrides-corrupt",
      `镜头覆盖配置文件损坏，已停止写入以防丢失其他镜头设置：${error instanceof Error ? error.message : String(error)}`,
      409,
    );
  }
  const parsed = shotOverridesFileSchema.safeParse(json);
  if (!parsed.success) {
    throw new CascadeEngineError(
      "shot-overrides-corrupt",
      "镜头覆盖配置文件结构不合法，已停止写入以防丢失其他镜头设置。",
      409,
    );
  }
  return parsed.data;
}

export async function writeShotOverridesUnlocked(projectRoot: string, store: ShotOverridesStore): Promise<void> {
  const target = resolveAvwSafePath(projectRoot, SHOT_OVERRIDES_FILE_NAME);
  const next: ShotOverridesStore = {
    version: 1,
    updatedAt: new Date().toISOString(),
    shots: store.shots,
  };
  await atomicWriteFile(target, `${JSON.stringify(next, null, 2)}\n`, { allowedRoot: projectRoot });
}

/* ------------------------------ 分镜各段时长等比分配 ------------------------------ */

/**
 * 按分镜各段创意秒数等比分配到目标视频模型生成时长（最大余数法）：
 * - 返回全正整数数组，每段严格 >= 1s；
 * - 总和严格等于 targetModelDuration；
 * - 当 targetModelDuration < segmentDurations.length 等退化场景显式抛出 DurationAllocationError。
 */
export function allocateProportionalDurations(
  segmentDurations: readonly number[],
  targetModelDuration: number,
): number[] {
  if (!Array.isArray(segmentDurations) || segmentDurations.length === 0) {
    throw new DurationAllocationError("empty-segments", "分镜段数不能为空，无法按段等比分配视频时长。");
  }
  if (!Number.isFinite(targetModelDuration) || !Number.isInteger(targetModelDuration) || targetModelDuration <= 0) {
    throw new DurationAllocationError(
      "invalid-target-duration",
      `目标模型生成时长必须为正整数秒，当前为 ${String(targetModelDuration)}。`,
    );
  }
  for (let index = 0; index < segmentDurations.length; index += 1) {
    const value = segmentDurations[index]!;
    if (!Number.isFinite(value) || value <= 0) {
      throw new DurationAllocationError(
        "invalid-segment-duration",
        `第 ${index + 1} 段分镜创意时长必须为正数秒，当前为 ${String(value)}。`,
      );
    }
  }
  if (targetModelDuration < segmentDurations.length) {
    throw new DurationAllocationError(
      "target-shorter-than-segments",
      `目标模型生成时长（${targetModelDuration} 秒）小于分镜段数（${segmentDurations.length} 段，每段至少 1 秒），请调高模型时长或精简合并分镜段。`,
    );
  }

  const count = segmentDurations.length;
  if (count === 1) {
    return [targetModelDuration];
  }

  const totalWeight = segmentDurations.reduce((sum, item) => sum + item, 0);
  const exact = segmentDurations.map((item) => (item / totalWeight) * targetModelDuration);
  const allocated = exact.map((val) => Math.max(1, Math.floor(val)));
  let diff = targetModelDuration - allocated.reduce((sum, val) => sum + val, 0);

  if (diff > 0) {
    const order = exact
      .map((val, idx) => ({ idx, frac: val - allocated[idx]! }))
      .sort((a, b) => (b.frac === a.frac ? a.idx - b.idx : b.frac - a.frac));
    for (let i = 0; i < diff; i += 1) {
      const targetIdx = order[i % order.length]!.idx;
      allocated[targetIdx] = allocated[targetIdx]! + 1;
    }
  } else if (diff < 0) {
    // 若干极短段被兜底到 1 秒导致总和超出时，按最小舍入亏损（分配值 - 理论值最大）回扣 1 秒，严守每段 >= 1
    let excess = -diff;
    while (excess > 0) {
      const candidate = exact
        .map((val, idx) => ({ idx, over: allocated[idx]! - val, current: allocated[idx]! }))
        .filter((item) => item.current > 1)
        .sort((a, b) => (b.over === a.over ? b.idx - a.idx : b.over - a.over))[0];
      if (!candidate) break;
      allocated[candidate.idx] = allocated[candidate.idx]! - 1;
      excess -= 1;
    }
  }

  return allocated;
}

export function tryAllocateProportionalDurations(
  segmentDurations: readonly number[],
  targetModelDuration: number,
):
  | { ok: true; durations: number[] }
  | { ok: false; code: DurationAllocationError["code"]; message: string } {
  try {
    return { ok: true, durations: allocateProportionalDurations(segmentDurations, targetModelDuration) };
  } catch (error: unknown) {
    if (error instanceof DurationAllocationError) {
      return { ok: false, code: error.code, message: error.message };
    }
    return {
      ok: false,
      code: "invalid-segment-duration",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

/* ------------------------------ 4 级变动分级与下游联动标记 ------------------------------ */

export type CascadeLevel = 0 | 1 | 2 | 3;

export type CascadeChangeKind =
  | "cosmetic-note"
  | "shot-detail"
  | "shot-duration"
  | "shot-keyframe"
  | "setting-entity"
  | "storyboard-structure"
  | "global-config"
  | "global-script-rebuild";

export interface CascadeEvaluationInput {
  changeKind: CascadeChangeKind;
  targetShotIds?: readonly string[];
  allShotIds?: readonly string[];
  affectedFields?: readonly string[];
  reason?: string;
  scope?: "step4" | "step5" | "all";
}

export interface CascadeImpactPlan {
  level: CascadeLevel;
  label: string;
  requiresRecheck: boolean;
  shouldPauseQueuedTasks: boolean;
  protectManualPrompts: boolean;
  impactedShotIds: string[];
  affectedScopeSummary: string;
  reason: string;
  scope: "step4" | "step5" | "all";
}

export interface CascadeImpactEntry {
  cascadeId: string;
  level: 1 | 2 | 3;
  changeKind: CascadeChangeKind;
  shotId: string;
  scope: "step4" | "step5" | "all";
  label: string;
  affectedScopeSummary: string;
  sourceFingerprint: string;
  recordedAt: string;
  proposalId?: string;
}

const cascadeImpactEntrySchema: z.ZodType<CascadeImpactEntry> = z
  .object({
    cascadeId: z.string().min(1).max(120),
    level: z.union([z.literal(1), z.literal(2), z.literal(3)]),
    changeKind: z.enum([
      "cosmetic-note",
      "shot-detail",
      "shot-duration",
      "shot-keyframe",
      "setting-entity",
      "storyboard-structure",
      "global-config",
      "global-script-rebuild",
    ]),
    shotId: z.string().min(1).max(120),
    scope: z.enum(["step4", "step5", "all"]),
    label: z.string().min(1).max(500),
    affectedScopeSummary: z.string().min(1).max(500),
    sourceFingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
    recordedAt: z.string().min(1),
    proposalId: z.string().min(1).max(120).optional(),
  })
  .strict();

const cascadeImpactsFileSchema = z
  .object({
    version: z.literal(1),
    updatedAt: z.string(),
    entries: z.array(cascadeImpactEntrySchema),
  })
  .strict();

function uniqueIds(ids: readonly string[] | undefined): string[] {
  if (!ids) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    const clean = id.trim();
    if (clean.length > 0 && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

export function evaluateCascadeImpact(input: CascadeEvaluationInput): CascadeImpactPlan {
  const scope = input.scope ?? "all";
  const targets = uniqueIds(input.targetShotIds);
  const allShots = uniqueIds(input.allShotIds);

  if (input.changeKind === "cosmetic-note") {
    return {
      level: 0,
      label: "0 级（零影响静默保存）",
      requiresRecheck: false,
      shouldPauseQueuedTasks: false,
      protectManualPrompts: true,
      impactedShotIds: [],
      affectedScopeSummary: input.reason?.trim() || "仅修改备注、错别字或排版，未改变画面与动作语义，下游无需重看。",
      reason: input.reason?.trim() || "0 级零影响改动",
      scope,
    };
  }

  if (input.changeKind === "global-config" || input.changeKind === "global-script-rebuild") {
    const impacted = allShots.length > 0 ? allShots : targets;
    const scopeHint = impacted.length > 0 ? `波及全片 ${impacted.length} 个镜头` : "波及全片下游步骤";
    const reasonText = input.reason?.trim() || (input.changeKind === "global-config" ? "全片默认配置已更新" : "全局剧本/分镜大改");
    return {
      level: 3,
      label: "3 级（全局大改）",
      requiresRecheck: true,
      shouldPauseQueuedTasks: true,
      protectManualPrompts: true,
      impactedShotIds: impacted,
      affectedScopeSummary: `${reasonText}：${scopeHint}；手工锁定提示词保留防覆盖，待发单任务已暂停等待确认。`,
      reason: reasonText,
      scope,
    };
  }

  const isSettingOrStructure = input.changeKind === "setting-entity" || input.changeKind === "storyboard-structure";
  if (isSettingOrStructure && allShots.length >= 3 && targets.length >= allShots.length) {
    const reasonText = input.reason?.trim() || "设定或结构大范围调整";
    return {
      level: 3,
      label: "3 级（全局大改）",
      requiresRecheck: true,
      shouldPauseQueuedTasks: true,
      protectManualPrompts: true,
      impactedShotIds: targets,
      affectedScopeSummary: `${reasonText}：波及全片 ${targets.length} 个镜头，建议停步核对下游提示词与待生成队列。`,
      reason: reasonText,
      scope,
    };
  }

  const level: 1 | 2 = !isSettingOrStructure && targets.length <= 1 ? 1 : 2;
  const reasonText =
    input.reason?.trim()
    || (input.changeKind === "setting-entity"
      ? "世界设定变更，局部波及相关镜头"
      : input.changeKind === "storyboard-structure"
        ? "分镜结构增删或重组，局部波及受影响镜头"
        : input.changeKind === "shot-duration"
          ? "单镜分镜时长变更"
          : input.changeKind === "shot-keyframe"
            ? "关键帧描述或视觉设定变更"
            : "单镜分镜动作或画面细节变更");
  const shotHint = targets.length > 0 ? targets.join("、") : "对应镜头";
  return {
    level,
    label: level === 1 ? "1 级（单镜微调联动）" : "2 级（局部多镜联动）",
    requiresRecheck: true,
    shouldPauseQueuedTasks: true,
    protectManualPrompts: true,
    impactedShotIds: targets,
    affectedScopeSummary: `${reasonText}：局部标记 ${shotHint} 待重看并暂停待发单任务（手工锁定提示词不受覆盖）。`,
    reason: reasonText,
    scope,
  };
}

/** 计算单镜上游分镜文档与全局配置的实时内容指纹，任何上游手改或提案改动都会立即引发漂移。 */
export async function computeShotUpstreamSourceHash(projectRoot: string, shotId: string): Promise<string> {
  const hash = createHash("sha256");
  hash.update(`shot:${shotId}\n`, "utf8");

  const configAbs = resolveSafeProjectRelativePath(projectRoot, "project.config.yaml");
  if (configAbs !== null) {
    const cfgRaw = await readTextIfPresent(configAbs);
    if (cfgRaw !== null) {
      hash.update(`config:${createHash("sha256").update(cfgRaw, "utf8").digest("hex")}\n`, "utf8");
    }
  }

  const conceptFiles: string[] = [];
  await collectMarkdownRelPathsRecursive(projectRoot, "01_概念策划", conceptFiles);
  for (const relFile of conceptFiles.sort(compareCodePoint)) {
    const absFile = resolveSafeProjectRelativePath(projectRoot, relFile);
    if (absFile === null) continue;
    const content = await readTextIfPresent(absFile);
    if (content === null) continue;
    hash.update(`upstream:${relFile}:${createHash("sha256").update(content, "utf8").digest("hex")}\n`, "utf8");
  }

  const settingDocs = (await listStep2SettingDocuments(projectRoot).catch(() => []))
    .slice()
    .sort((a, b) => compareCodePoint(a.relPath, b.relPath));
  for (const doc of settingDocs) {
    const relFile = doc.relPath.replace(/\\/gu, "/");
    hash.update(`upstream:${relFile}:${createHash("sha256").update(doc.content, "utf8").digest("hex")}\n`, "utf8");
  }

  try {
    const tree = await buildContentTree(projectRoot);
    const shot = tree.shots.find((item) => item.shotId === shotId);
    if (shot) {
      const shotDirPosix = shot.directoryRelPath.replace(/\\/gu, "/");
      const shotRelPosix = shot.relPath.replace(/\\/gu, "/");
      const isFlatSingleFile = shot.document.isSingleFile === true && path.posix.dirname(shotRelPosix) === shotDirPosix;
      const shotFiles: string[] = [];
      if (isFlatSingleFile) {
        shotFiles.push(shotRelPosix);
      } else {
        await collectMarkdownRelPathsRecursive(projectRoot, shot.directoryRelPath, shotFiles);
      }
      for (const relFile of shotFiles.sort(compareCodePoint)) {
        const absFile = resolveSafeProjectRelativePath(projectRoot, relFile);
        if (absFile === null) continue;
        const content = await readTextIfPresent(absFile);
        if (content === null) continue;
        const normalizedContent = stripAutoPreviewBlocks(content);
        hash.update(`file:${relFile}:${createHash("sha256").update(normalizedContent, "utf8").digest("hex")}\n`, "utf8");
      }
    }
  } catch (error: unknown) {
    console.warn(
      `[cascade-engine] computeShotUpstreamSourceHash buildContentTree failed for ${projectRoot} (${shotId}): ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  return hash.digest("hex");
}

export async function readCascadeImpacts(projectRoot: string): Promise<Map<string, CascadeImpactEntry[]>> {
  const target = resolveAvwSafePath(projectRoot, CASCADE_IMPACTS_FILE_NAME);
  const raw = await readTextIfPresent(target);
  const byShot = new Map<string, CascadeImpactEntry[]>();
  if (raw === null) return byShot;
  try {
    const parsed = cascadeImpactsFileSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return byShot;
    for (const entry of parsed.data.entries) {
      const bucket = byShot.get(entry.shotId) ?? [];
      bucket.push(entry);
      byShot.set(entry.shotId, bucket);
    }
  } catch {
    // 忽略损坏文件，保持只读安全
  }
  return byShot;
}

export interface ApplyCascadeImpactInput extends CascadeEvaluationInput {
  proposalId?: string;
  pauseQueuedTasks?: (reason: string, impactedShotIds: readonly string[]) => Promise<number>;
}

export interface ApplyCascadeImpactResult {
  plan: CascadeImpactPlan;
  writtenEntries: CascadeImpactEntry[];
  pausedTaskCount: number;
}

/** 根据 Step 2 设定编号或显示名查找引用该设定的所有镜头 ID（用于 1-2 级精准联动标记）。 */
export async function findShotsReferencingEntity(
  projectRoot: string,
  entityIds: readonly string[],
  entityName?: string,
): Promise<string[]> {
  const cleanIds = entityIds.map((id) => id.trim()).filter(Boolean);
  const cleanName = entityName?.trim() ?? "";
  if (cleanIds.length === 0 && cleanName.length === 0) return [];
  const escapedName = cleanName.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const nameRefRe =
    cleanName.length > 0
      ? new RegExp(
          `@${escapedName}(?:(?:_[^@\\s，。、；;：:（）()【】\\[\\]<>《》"'\`]+)?(?:三视图|场景图|道具图|参考图|风格图|衔接帧))?(?=$|[\\s，。、；;：:（）()【】\\[\\]<>《》"'\`.,!?！？])`,
          "u",
        )
      : null;
  try {
    const tree = await buildContentTree(projectRoot);
    const matchedShotIds: string[] = [];
    for (const shot of tree.shots) {
      const candidateFiles = [shot.relPath, ...shot.storyboards.map((sb) => sb.relPath)];
      let hit = false;
      for (const rel of candidateFiles) {
        const abs = resolveSafeProjectRelativePath(projectRoot, rel);
        if (abs === null) continue;
        const text = await readTextIfPresent(abs);
        if (text === null) continue;
        if (cleanIds.some((id) => text.includes(`ref:${id}`))) {
          hit = true;
          break;
        }
        if (nameRefRe !== null && nameRefRe.test(text)) {
          hit = true;
          break;
        }
      }
      if (hit) matchedShotIds.push(shot.shotId);
    }
    return matchedShotIds;
  } catch (error: unknown) {
    console.warn(
      `[cascade-engine] findShotsReferencingEntity buildContentTree failed for ${projectRoot}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return [];
  }
}

/** 已持有项目写锁时的内部联动落盘入口（避免同进程非重入写锁死锁）。 */
export async function applyCascadeImpactUnlocked(
  projectRoot: string,
  input: ApplyCascadeImpactInput,
): Promise<ApplyCascadeImpactResult> {
  const initialPlan = evaluateCascadeImpact(input);
  if (initialPlan.level === 0) {
    return { plan: initialPlan, writtenEntries: [], pausedTaskCount: 0 };
  }

  let resolvedShotIds = initialPlan.impactedShotIds;
  if (resolvedShotIds.length === 0 && initialPlan.level === 3) {
    try {
      const tree = await buildContentTree(projectRoot);
      resolvedShotIds = tree.shots.map((shot) => shot.shotId);
    } catch (error: unknown) {
      console.warn(
        `[cascade-engine] applyCascadeImpactUnlocked buildContentTree failed for ${projectRoot}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      resolvedShotIds = [];
    }
  }
  const finalPlan =
    resolvedShotIds.length !== initialPlan.impactedShotIds.length
      ? evaluateCascadeImpact({ ...input, targetShotIds: resolvedShotIds, allShotIds: resolvedShotIds })
      : initialPlan;

  const target = resolveAvwSafePath(projectRoot, CASCADE_IMPACTS_FILE_NAME);
  const writtenEntries: CascadeImpactEntry[] = [];

  if (finalPlan.impactedShotIds.length > 0) {
    const raw = await readTextIfPresent(target);
    let existingEntries: CascadeImpactEntry[] = [];
    if (raw !== null) {
      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch (error: unknown) {
        throw new CascadeEngineError(
          "cascade-impacts-corrupt",
          `联动记录文件损坏，已停止写入以防丢失历史标记：${error instanceof Error ? error.message : String(error)}`,
          409,
        );
      }
      const parsed = cascadeImpactsFileSchema.safeParse(json);
      if (!parsed.success) {
        throw new CascadeEngineError(
          "cascade-impacts-corrupt",
          "联动记录文件结构不合法，已停止写入以防丢失历史标记。",
          409,
        );
      }
      existingEntries = parsed.data.entries;
    }

    const now = new Date().toISOString();
    const impactedSet = new Set(finalPlan.impactedShotIds);
    // 同一镜头同一变动类型与作用范围合并为最新一条记录，新 sourceFingerprint / cascadeId 驱动旧确认自动失效重亮
    const retained = existingEntries.filter(
      (entry) => !(impactedSet.has(entry.shotId) && entry.changeKind === input.changeKind && entry.scope === finalPlan.scope),
    );

    for (const shotId of finalPlan.impactedShotIds) {
      const sourceFingerprint = await computeShotUpstreamSourceHash(projectRoot, shotId);
      const created: CascadeImpactEntry = {
        cascadeId: `cas-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`,
        level: finalPlan.level as 1 | 2 | 3,
        changeKind: input.changeKind,
        shotId,
        scope: finalPlan.scope,
        label: finalPlan.affectedScopeSummary,
        affectedScopeSummary: finalPlan.affectedScopeSummary,
        sourceFingerprint,
        recordedAt: now,
        ...(input.proposalId !== undefined ? { proposalId: input.proposalId } : {}),
      };
      writtenEntries.push(created);
      retained.push(created);
    }

    await atomicWriteFile(
      target,
      `${JSON.stringify({ version: 1, updatedAt: now, entries: retained }, null, 2)}\n`,
      { allowedRoot: projectRoot },
    );
  }

  const pausedTaskCount =
    finalPlan.shouldPauseQueuedTasks && input.pauseQueuedTasks && finalPlan.impactedShotIds.length > 0
      ? await input.pauseQueuedTasks(finalPlan.affectedScopeSummary, finalPlan.impactedShotIds)
      : 0;

  return { plan: finalPlan, writtenEntries, pausedTaskCount };
}

/** 回滚 AI 提案写入时移除同提案 ID 写出的联动记录（在写锁内调用）。 */
export async function removeCascadeImpactsByProposalUnlocked(
  projectRoot: string,
  proposalId: string,
): Promise<void> {
  const target = resolveAvwSafePath(projectRoot, CASCADE_IMPACTS_FILE_NAME);
  const raw = await readTextIfPresent(target);
  if (raw === null) return;
  try {
    const parsed = cascadeImpactsFileSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return;
    const retained = parsed.data.entries.filter((entry) => entry.proposalId !== proposalId);
    if (retained.length === parsed.data.entries.length) return;
    await atomicWriteFile(
      target,
      `${JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), entries: retained }, null, 2)}\n`,
      { allowedRoot: projectRoot },
    );
  } catch {
    // 忽略损坏文件
  }
}

export async function applyCascadeImpact(
  projectRoot: string,
  input: ApplyCascadeImpactInput,
): Promise<ApplyCascadeImpactResult> {
  const initialPlan = evaluateCascadeImpact(input);
  if (initialPlan.level === 0) {
    return { plan: initialPlan, writtenEntries: [], pausedTaskCount: 0 };
  }
  const locked = await withProjectWriteLock(projectRoot, () =>
    applyCascadeImpactUnlocked(projectRoot, {
      ...input,
      pauseQueuedTasks: undefined,
    }),
  );
  const pausedTaskCount =
    locked.plan.shouldPauseQueuedTasks && input.pauseQueuedTasks && locked.plan.impactedShotIds.length > 0
      ? await input.pauseQueuedTasks(locked.plan.affectedScopeSummary, locked.plan.impactedShotIds)
      : 0;
  return {
    plan: locked.plan,
    writtenEntries: locked.writtenEntries,
    pausedTaskCount,
  };
}

/* ------------------------------ Step 4 ↔ Step 5 参考图顺序双向同步 ------------------------------ */

export interface SyncReferenceOrderResult {
  shotId: string;
  sourceStep: "step4" | "step5";
  keyframeId: string;
  referenceOrder: PromptReferenceSlot[];
  syncedSteps: Array<"step4" | "step5">;
  equalVisualReferenceOrder: boolean;
  preservedManualLocks: { step4: boolean; step5: boolean };
  summaryWarnings?: string[];
}

/**
 * 将参考图顺序双向同步更新到 .cranefilm/shot-overrides.json（Step 4 ↔ Step 5）：
 * - 受 withProjectWriteLock + atomicWriteFile 保护；
 * - 绝不修改任何手工锁定（mode=manual-locked）的提示词文件；
 * - 仅写入平等视觉参考序列，不写入首尾帧互斥角色（非 frames2video 模式保持平等视觉参考排序）。
 */
export async function syncShotReferenceOrder(
  projectRoot: string,
  shotId: string,
  sourceStep: "step4" | "step5",
  referenceOrder: readonly PromptReferenceSlot[],
  keyframeId?: string,
): Promise<SyncReferenceOrderResult> {
  const parsedSlotsResult = z.array(referenceSlotSchema).max(20).safeParse(referenceOrder);
  if (!parsedSlotsResult.success) {
    throw new CascadeEngineError("invalid-reference-order", "参考图槽位顺序格式无效。", 400);
  }

  return withProjectWriteLock(projectRoot, async () => {
    const tree = await buildContentTree(projectRoot);
    const shot = tree.shots.find((item) => item.shotId === shotId);
    if (!shot) {
      throw new CascadeEngineError("shot-not-found", `找不到镜头 ${shotId}`, 404);
    }

    // 校验所有参考图文件安全留在项目根目录内且读取最新 SHA256
    const normalizedSlots: PromptReferenceSlot[] = [];
    for (const slot of parsedSlotsResult.data) {
      const check = await isSafeProjectFilePresent(projectRoot, slot.path);
      if (!check.present || check.absolutePath === undefined) {
        throw new CascadeEngineError(
          "invalid-reference-slot",
          `参考资产文件不存在或不在项目目录内：${slot.path}`,
          400,
        );
      }
      const bytes = await readFile(check.absolutePath);
      const realSha = createHash("sha256").update(bytes).digest("hex");
      normalizedSlots.push({
        id: slot.id,
        ...(slot.referenceId !== undefined ? { referenceId: slot.referenceId } : {}),
        ...(slot.cropId !== undefined ? { cropId: slot.cropId } : {}),
        path: slot.path,
        sha256: realSha,
        title: slot.title,
        intent: slot.intent,
        ...(slot.characterSubtype !== undefined ? { characterSubtype: slot.characterSubtype } : {}),
        strength: slot.strength,
        ...(slot.realisticFaceNotice !== undefined ? { realisticFaceNotice: slot.realisticFaceNotice } : {}),
      });
    }

    const overrides = await readShotOverridesStrict(projectRoot);
    const existingShot = overrides.shots[shotId] ?? {};

    // 定位目标关键帧元数据（Step 3 优先，其次已有 override，最后兜底 keyframe-01）
    const deletedIds = new Set(existingShot.deletedKeyframeIds ?? []);
    const treeKeyframes: Array<{ id: string; no: string; segmentNumber: number; moment: string }> = [];
    for (const sb of shot.storyboards) {
      for (const kf of sb.document.keyframes) {
        if (deletedIds.has(kf.id) || treeKeyframes.some((item) => item.id === kf.id)) continue;
        treeKeyframes.push({
          id: kf.id,
          no: kf.id.replace(/^keyframe-/u, "") || "01",
          segmentNumber: sb.document.storyboardNumber,
          moment: kf.moment ?? "",
        });
      }
    }
    const targetKeyframeId =
      keyframeId
      ?? existingShot.activeKeyframeId
      ?? existingShot.keyframes?.[0]?.id
      ?? treeKeyframes[0]?.id
      ?? "keyframe-01";
    if (!/^keyframe-0[1-4]$/u.test(targetKeyframeId)) {
      throw new CascadeEngineError("invalid-keyframe-id", `关键帧编号无效：${targetKeyframeId}`, 400);
    }

    const isFrames2Video = existingShot.video?.modeType === "frames2video";
    const skipStep4KfWrite = (existingShot.skipKeyframes === true && keyframeId === undefined) || (sourceStep === "step5" && isFrames2Video);
    const skipStep5VideoWrite = sourceStep === "step4" && isFrames2Video;

    const existingKfList = existingShot.keyframes ?? [];
    const existingKf = existingKfList.find((item) => item.id === targetKeyframeId);
    const seedMeta = treeKeyframes.find((item) => item.id === targetKeyframeId);
    const kfNo = existingKf?.no ?? seedMeta?.no ?? targetKeyframeId.replace(/^keyframe-/u, "");
    const kfSegmentNumber = Math.min(6, Math.max(1, existingKf?.segmentNumber ?? seedMeta?.segmentNumber ?? 1));
    const kfMoment = existingKf?.moment ?? seedMeta?.moment ?? "";

    const updatedShotEntry: ShotPromptOverrideEntry = { ...existingShot };
    if (!skipStep4KfWrite) {
      const updatedKf: Step4KeyframeOverride = {
        ...(existingKf ?? {}),
        id: targetKeyframeId,
        no: /^0[1-4]$/u.test(kfNo) ? kfNo : "01",
        segmentNumber: kfSegmentNumber,
        moment: kfMoment,
        referenceOrder: normalizedSlots.map((slot) => ({ ...slot })),
      };
      const nextKfList = [
        ...existingKfList.filter((item) => item.id !== targetKeyframeId),
        updatedKf,
      ].sort((a, b) => compareCodePoint(a.no, b.no));
      updatedShotEntry.activeKeyframeId = existingShot.activeKeyframeId ?? targetKeyframeId;
      updatedShotEntry.keyframes = nextKfList;
    }

    const nextVideoOverride: Step5VideoOverride = skipStep5VideoWrite
      ? (existingShot.video ?? {})
      : {
          ...(existingShot.video ?? {}),
          referenceOrder: normalizedSlots.map((slot) => ({ ...slot })),
        };
    if (!skipStep5VideoWrite) {
      updatedShotEntry.video = nextVideoOverride;
    }

    await writeShotOverridesUnlocked(projectRoot, {
      version: 1,
      updatedAt: new Date().toISOString(),
      shots: {
        ...overrides.shots,
        [shotId]: updatedShotEntry,
      },
    });

    const step4ManualLocked = existingKf?.syncMode === "manual-locked";
    const step5ManualLocked = existingShot.video?.syncMode === "manual-locked";

    const summaryWarnings: string[] = [];
    try {
      const assembleResult = await assembleContentTree(projectRoot, { force: false });
      const filtered = filterAssembledTouchedPaths({
        modifiedSourceRelPaths: [],
        deletedDerivedRelPaths: [],
        assembleResult,
      });
      for (const failure of filtered.writeFailures) {
        summaryWarnings.push(`汇总单写入失败（${failure.relPath}）：${failure.message}`);
      }
      if (filtered.touchedRelPaths.length > 0) {
        await syncBaselineAfterDesktopWrite(projectRoot, filtered.touchedRelPaths);
      }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      summaryWarnings.push(`自动汇总总单刷新失败：${msg}`);
      console.warn(`[cascade-engine] syncShotReferenceOrder assembleContentTree failed for ${projectRoot}: ${msg}`);
    }

    const syncedSteps: Array<"step4" | "step5"> = [
      ...(skipStep4KfWrite ? [] : (["step4"] as const)),
      ...(skipStep5VideoWrite ? [] : (["step5"] as const)),
    ];
    const equalVisualReferenceOrder = !isFrames2Video && !skipStep4KfWrite && !skipStep5VideoWrite;
    return {
      shotId,
      sourceStep,
      keyframeId: targetKeyframeId,
      referenceOrder: normalizedSlots,
      syncedSteps,
      equalVisualReferenceOrder,
      preservedManualLocks: {
        step4: step4ManualLocked,
        step5: step5ManualLocked,
      },
      ...(summaryWarnings.length > 0 ? { summaryWarnings } : {}),
    };
  });
}
