// E6 —— 「需要重看」口径的唯一实现：文字已改、画面待重看。
// 铁律：没有新媒体生成就不标画面已通过。D26 统一读取真实哈希与独立人工重看事实：
// - 媒体维度：逐候选复用 deriveMediaReviewState（哈希漂移或审核事实坏文件 → needs-recheck），
//   收集落镜头，供待重看清单的 media-changed 条目；
// - 文字维度：写入回执 impact 记录受影响镜头写入当时的媒体现状指纹（scopedMediaFingerprints）；
//   当前指纹 == 写入时指纹 → 新媒体尚未生成，文字条目在列（画面仍待重看）；
//   指纹漂移 → 新媒体已生成，文字条目让位给媒体维度（新画面走 waiting/needs-recheck 审阅流）。
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";

import {
  canonicalMediaObjectId,
  mediaCategoryLabels,
  mediaIdentityCanonicalKey,
  type MediaCandidateRecord,
  type MediaRecord,
  type MediaReviewStatus,
} from "cranefilm/lib/media-records";
import { primaryMediaCandidate } from "cranefilm/lib/media-human-state";
import { loadMaterialIndex } from "cranefilm/lib/content-assemble";

import { resolveAvwSafePath } from "../persist/avw-paths.js";
import { createFileProposalStore, type ProposalRecord, type ProposalWriteResult } from "../persist/proposal-store.js";
import { atomicWriteFile } from "./atomic-write.js";
import {
  computeShotUpstreamSourceHash,
  readCascadeImpacts,
  type CascadeImpactEntry,
} from "./cascade-engine.js";
import { candidateSha256 } from "./read-model.js";
import { deriveMediaReviewState } from "./media-review-state.js";
import { readMediaReviewStore } from "../persist/media-review-store.js";
import { withProjectWriteLock } from "./project-write-lock.js";
import type { StructureReceipt } from "../persist/structure-edit-store.js";
import { loadPendingStructureRechecksSafe } from "./structure-recheck.js";

/** 镜头作用域的媒体类别：关键帧与视频（与 read-model 的 relatedShotId 口径一致）。 */
function isShotScoped(record: MediaRecord): boolean {
  return record.identity.category === "keyframe" || record.identity.category === "video";
}

/** 镜头作用域候选的现状条目（指纹与 needs-recheck 共用同一遍扫描）。 */
interface ScopedMediaEntry {
  /** 稳定排序键：身份键 + 候选版本号 + 文件名。 */
  sortKey: string;
  identityKey: string;
  fileName: string;
  /** 类别中文名（关键帧/视频）。 */
  categoryLabel: string;
  /** 存储层审核三态（未审/已审可用/已审不可用）：人工标记维度按它收集（E9）。 */
  reviewStatus: MediaReviewStatus;
  /** 是否选用中的候选：media-marked 只看选用候选（历史落选候选的否定不阻塞镜头）。 */
  selected: boolean;
  /** 当前文件哈希；文件读不到为 null（参与指纹：文件消失也算媒体现状变化）。 */
  currentSha256: string | null;
  humanState: ReturnType<typeof deriveMediaReviewState>["humanState"];
  markedNeedsRecheck: boolean;
}

/** 扫描一次素材索引，返回 镜头 id → 作用域候选现状条目（只含指定镜头）。 */
async function scanScopedMedia(
  projectRoot: string,
  shotIds: ReadonlySet<string>,
): Promise<Map<string, ScopedMediaEntry[]>> {
  const index = await loadMaterialIndex(projectRoot);
  const review = await readMediaReviewStore(projectRoot);
  const byShot = new Map<string, ScopedMediaEntry[]>();
  for (const record of index.records.values()) {
    if (isShotScoped(record) === false) continue;
    const shotId = canonicalMediaObjectId(record.identity.objectId);
    if (shotIds.has(shotId) === false) continue;
    const bucket = byShot.get(shotId) ?? [];
    const primary = primaryMediaCandidate(record);
    for (const candidate of record.candidates) {
      const currentSha256 = await candidateSha256(projectRoot, record, candidate);
      const state = deriveMediaReviewState({ record, candidate, currentSha256, review });
      bucket.push({
        sortKey: `${mediaIdentitySortKey(record, candidate)}#${candidate.version}.${candidate.candidate}:${candidate.fileName}`,
        identityKey: mediaIdentityKeyOf(record),
        fileName: candidate.fileName,
        categoryLabel: mediaCategoryLabels[record.identity.category],
        reviewStatus: candidate.reviewStatus,
        selected: primary === candidate,
        currentSha256: currentSha256 ?? null,
        humanState: state.humanState,
        markedNeedsRecheck: state.markedNeedsRecheck,
      });
    }
    byShot.set(shotId, bucket);
  }
  return byShot;
}

function mediaIdentityKeyOf(record: MediaRecord): string {
  return mediaIdentityCanonicalKey(record.identity);
}

function mediaIdentitySortKey(record: MediaRecord, candidate: MediaCandidateRecord): string {
  return `${mediaIdentityKeyOf(record)}#${candidate.version}.${candidate.candidate}`;
}

/**
 * 逐镜头媒体现状指纹：该镜头作用域全部候选的「身份+版本+文件名+当前哈希」清单的 sha256。
 * 同一请求内确定性（排序后摘要）；无作用域媒体的镜头为空集清单的固定指纹。
 * 媒体现状任何变化（再生成/新增/删除文件）都会改变指纹。
 */
export async function scopedMediaFingerprints(
  projectRoot: string,
  shotIds: readonly string[],
): Promise<Map<string, string>> {
  const byShot = await scanScopedMedia(projectRoot, new Set(shotIds));
  const fingerprints = new Map<string, string>();
  for (const shotId of shotIds) {
    const entries = (byShot.get(shotId) ?? []).sort((left, right) => left.sortKey.localeCompare(right.sortKey));
    const digest = JSON.stringify(
      entries.map((entry) => ({
        identityKey: entry.identityKey,
        fileName: entry.fileName,
        currentSha256: entry.currentSha256,
      })),
    );
    fingerprints.set(shotId, createHash("sha256").update(digest, "utf8").digest("hex"));
  }
  return fingerprints;
}

/** 媒体维度的一条 needs-recheck 事实：哪个候选「已接受但文件已变」。 */
export interface MediaRecheckItem {
  identityKey: string;
  fileName: string;
  categoryLabel: string;
}

/**
 * 媒体维度的 needs-recheck 收集：镜头 id → 已接受但文件哈希漂移的候选清单。
 * waiting（新媒体等你看）不在此列——那走 media-status 的既有 pending 通道，不属于「重看」。
 */
export async function collectMediaNeedsRecheck(
  projectRoot: string,
): Promise<Map<string, MediaRecheckItem[]>> {
  const index = await loadMaterialIndex(projectRoot);
  const allShotIds = new Set<string>();
  for (const record of index.records.values()) {
    if (isShotScoped(record)) allShotIds.add(canonicalMediaObjectId(record.identity.objectId));
  }
  const byShot = await scanScopedMedia(projectRoot, allShotIds);
  const result = new Map<string, MediaRecheckItem[]>();
  for (const [shotId, entries] of byShot) {
    const items = entries
      .filter((entry) => entry.selected && entry.humanState === "needs-recheck" && !entry.markedNeedsRecheck)
      .map((entry) => ({
        identityKey: entry.identityKey,
        fileName: entry.fileName,
        categoryLabel: entry.categoryLabel,
      }));
    if (items.length > 0) result.set(shotId, items);
  }
  return result;
}

/**
 * D26 人工重看维度：读取独立 marker，保留原选用作对照。
 * 历史落选候选不阻塞镜头；rejected 优先于清标记失败留下的 marker。
 */
export async function collectMediaMarkedNeedsRecheck(
  projectRoot: string,
): Promise<Map<string, MediaRecheckItem[]>> {
  const index = await loadMaterialIndex(projectRoot);
  const allShotIds = new Set<string>();
  for (const record of index.records.values()) {
    if (isShotScoped(record)) allShotIds.add(canonicalMediaObjectId(record.identity.objectId));
  }
  const byShot = await scanScopedMedia(projectRoot, allShotIds);
  const result = new Map<string, MediaRecheckItem[]>();
  for (const [shotId, entries] of byShot) {
    const items = entries
      .filter((entry) => entry.reviewStatus !== "rejected" && entry.markedNeedsRecheck && entry.selected)
      .map((entry) => ({
        identityKey: entry.identityKey,
        fileName: entry.fileName,
        categoryLabel: entry.categoryLabel,
      }));
    if (items.length > 0) result.set(shotId, items);
  }
  return result;
}

/* ------------------------------ 待重看清单形状（GET /api/project/recheck 的合同） ------------------------------ */

/** 待重看清单的一条原因：文字已改、结构变更、四级联动、媒体已改或人工标记要重看（E9）。 */
export type RecheckReason =
  | { kind: "text-applied"; proposalId: string; writtenAt: string; label: string }
  | { kind: "structure-changed"; editId: string; writtenAt: string; nodeIds: string[]; label: string }
  | { kind: "media-changed"; label: string; candidates: MediaRecheckItem[] }
  | { kind: "media-marked"; label: string; candidates: MediaRecheckItem[] }
  | {
      kind: "cascade-impact";
      cascadeId: string;
      level: 1 | 2 | 3;
      changeKind: string;
      writtenAt: string;
      scope: "step4" | "step5" | "all";
      label: string;
    };

export type RecheckAckScope = "step4" | "step5" | "all";
export type RecheckReasonKind = RecheckReason["kind"];

/** 待重看清单的单镜头条目。 */
export interface RecheckShotEntry {
  shotId: string;
  /** 镜头展示名（快照里有才带；缺省界面回退 shotId）。 */
  displayName?: string;
  reasons: RecheckReason[];
}

/** GET /api/project/recheck 的返回：合并后且过滤已确认未漂移条目的待重看清单（纯只读派生，零写入）。 */
export interface RecheckList {
  derivedAt: string;
  shots: RecheckShotEntry[];
}

const RECHECK_ACKS_FILE_NAME = "recheck-acks.json";

export interface RecheckAckRecord {
  acknowledgedAt: string;
  mediaFingerprint: string;
  upstreamFingerprint: string;
  upstreamSourceHash: string;
  reasonFingerprints: Record<string, string>;
  reasonKinds?: RecheckReasonKind[];
}

export interface RecheckAcksStore {
  version: 1;
  updatedAt: string;
  shots: Record<
    string,
    {
      all?: RecheckAckRecord;
      step4?: RecheckAckRecord;
      step5?: RecheckAckRecord;
    }
  >;
}

const RECHECK_REASON_KINDS = [
  "text-applied",
  "structure-changed",
  "media-changed",
  "media-marked",
  "cascade-impact",
] as const;

const recheckAckRecordSchema: z.ZodType<RecheckAckRecord> = z
  .object({
    acknowledgedAt: z.string().min(1),
    mediaFingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
    upstreamFingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
    upstreamSourceHash: z.string().regex(/^[a-f0-9]{64}$/u),
    reasonFingerprints: z.record(z.string(), z.string()),
    reasonKinds: z.array(z.enum(RECHECK_REASON_KINDS)).min(1).optional(),
  })
  .strict();

const recheckAcksFileSchema: z.ZodType<RecheckAcksStore> = z
  .object({
    version: z.literal(1),
    updatedAt: z.string(),
    shots: z.record(
      z.string(),
      z
        .object({
          all: recheckAckRecordSchema.optional(),
          step4: recheckAckRecordSchema.optional(),
          step5: recheckAckRecordSchema.optional(),
        })
        .strict(),
    ),
  })
  .strict();

export const acknowledgeRecheckInputSchema = z
  .object({
    shotId: z.string().min(1).max(120),
    scope: z.enum(["step4", "step5", "all"]).default("all"),
    reasonKinds: z.array(z.enum(RECHECK_REASON_KINDS)).min(1).optional(),
  })
  .strict();

export type AcknowledgeRecheckInput = z.input<typeof acknowledgeRecheckInputSchema>;

export interface AcknowledgeRecheckResult {
  shotId: string;
  scope: RecheckAckScope;
  acknowledgedAt: string;
  mediaFingerprint: string;
  upstreamFingerprint: string;
  upstreamSourceHash: string;
  clearedReasonKeys: string[];
}

export async function readRecheckAcks(projectRoot: string): Promise<RecheckAcksStore> {
  const target = resolveAvwSafePath(projectRoot, RECHECK_ACKS_FILE_NAME);
  let raw: string;
  try {
    raw = await readFile(target, "utf8");
  } catch (error: unknown) {
    if ((error as { code?: string }).code === "ENOENT") {
      return { version: 1, updatedAt: new Date(0).toISOString(), shots: {} };
    }
    throw error;
  }
  try {
    const parsed = recheckAcksFileSchema.safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
  } catch {
    // 损坏时安全回退为空记录，重新亮出待重看提示
  }
  return { version: 1, updatedAt: new Date(0).toISOString(), shots: {} };
}

async function readRecheckAcksStrict(projectRoot: string): Promise<RecheckAcksStore> {
  const target = resolveAvwSafePath(projectRoot, RECHECK_ACKS_FILE_NAME);
  let raw: string;
  try {
    raw = await readFile(target, "utf8");
  } catch (error: unknown) {
    if ((error as { code?: string }).code === "ENOENT") {
      return { version: 1, updatedAt: new Date(0).toISOString(), shots: {} };
    }
    throw error;
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (error: unknown) {
    throw new Error(`待重看确认记录文件已损坏，已拒绝覆盖：${error instanceof Error ? error.message : String(error)}`);
  }
  const parsed = recheckAcksFileSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error("待重看确认记录文件结构不合法，已拒绝覆盖。");
  }
  return parsed.data;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function recheckReasonKey(reason: RecheckReason): string {
  switch (reason.kind) {
    case "text-applied":
      return `text-applied:${reason.proposalId}`;
    case "structure-changed":
      return `structure-changed:${reason.editId}`;
    case "cascade-impact":
      return `cascade-impact:${reason.cascadeId}`;
    case "media-changed":
      return "media-changed";
    case "media-marked":
      return "media-marked";
  }
}

function computeMediaReasonDigest(
  baseMediaFingerprint: string,
  mediaNeedsItems: readonly MediaRecheckItem[],
  mediaMarkedItems: readonly MediaRecheckItem[],
): string {
  return sha256Hex(
    JSON.stringify({
      baseMediaFingerprint,
      mediaNeeds: mediaNeedsItems,
      mediaMarked: mediaMarkedItems,
    }),
  );
}

function computeReasonFingerprint(
  reason: RecheckReason,
  liveMediaDigest: string,
  liveUpstreamSourceHash: string,
): string {
  switch (reason.kind) {
    case "text-applied":
      return sha256Hex(`text:${reason.proposalId}:${reason.writtenAt}:${liveUpstreamSourceHash}`);
    case "structure-changed":
      return sha256Hex(`structure:${reason.editId}:${reason.writtenAt}:${reason.nodeIds.join(",")}:${liveUpstreamSourceHash}`);
    case "cascade-impact":
      return sha256Hex(`cascade:${reason.cascadeId}:${reason.level}:${reason.changeKind}:${reason.writtenAt}:${liveUpstreamSourceHash}`);
    case "media-changed":
      return sha256Hex(`media-changed:${liveMediaDigest}:${JSON.stringify(reason.candidates)}`);
    case "media-marked":
      return sha256Hex(`media-marked:${liveMediaDigest}:${JSON.stringify(reason.candidates)}`);
  }
}

interface RawShotRecheckDigest {
  reasons: RecheckReason[];
  mediaFingerprint: string;
  upstreamSourceHash: string;
  upstreamFingerprint: string;
  reasonFingerprints: Record<string, string>;
}

async function computeRawShotRecheckState(
  projectRoot: string,
  options?: {
    handledProposals?: readonly ProposalRecord[];
    displayNameByShot?: ReadonlyMap<string, string>;
    onlyShotIds?: ReadonlySet<string>;
  },
): Promise<Map<string, RawShotRecheckDigest & { displayName?: string }>> {
  const [mediaNeeds, mediaMarked, structurePendingResult, cascadeImpacts, handled] = await Promise.all([
    collectMediaNeedsRecheck(projectRoot),
    collectMediaMarkedNeedsRecheck(projectRoot),
    loadPendingStructureRechecksSafe(projectRoot),
    readCascadeImpacts(projectRoot),
    options?.handledProposals !== undefined
      ? Promise.resolve(options.handledProposals)
      : createFileProposalStore(projectRoot).listHandled(),
  ]);
  const structurePending = structurePendingResult.pending;

  type TextApplyFact = { proposalId: string; writtenAt: string };
  const impacts: Array<{ proposalId: string; at: string; impact: NonNullable<ProposalWriteResult["impact"]> }> = [];
  const wantedShotIds = new Set<string>([
    ...mediaNeeds.keys(),
    ...mediaMarked.keys(),
    ...structurePending.keys(),
    ...cascadeImpacts.keys(),
    ...(options?.onlyShotIds ?? []),
  ]);
  for (const record of handled) {
    const writeResult = record.writeResult;
    if (writeResult === null || writeResult.status !== "written") continue;
    if (writeResult.rolledBack !== undefined && writeResult.rolledBack !== null) continue;
    if (writeResult.impact === undefined) continue;
    impacts.push({ proposalId: record.id, at: writeResult.at, impact: writeResult.impact });
    for (const shotId of writeResult.impact.affectedShotIds) wantedShotIds.add(shotId);
  }

  const targetShotIds = options?.onlyShotIds
    ? [...options.onlyShotIds]
    : [...wantedShotIds].sort();
  const baseFingerprints = await scopedMediaFingerprints(projectRoot, targetShotIds);

  const textByShot = new Map<string, TextApplyFact[]>();
  for (const { proposalId, at, impact } of impacts) {
    for (const shotId of impact.affectedShotIds) {
      if (options?.onlyShotIds && !options.onlyShotIds.has(shotId)) continue;
      const recorded = impact.shots.find((shot) => shot.shotId === shotId)?.mediaFingerprint;
      if (recorded !== undefined && baseFingerprints.get(shotId) !== recorded) continue;
      const bucket = textByShot.get(shotId) ?? [];
      bucket.push({ proposalId, writtenAt: at });
      textByShot.set(shotId, bucket);
    }
  }

  const result = new Map<string, RawShotRecheckDigest & { displayName?: string }>();
  for (const shotId of targetShotIds) {
    const structList: StructureReceipt[] = structurePending.get(shotId) ?? [];
    const textList = textByShot.get(shotId) ?? [];
    const cascadeList: CascadeImpactEntry[] = cascadeImpacts.get(shotId) ?? [];
    const mediaItems = mediaNeeds.get(shotId) ?? [];
    const markedItems = mediaMarked.get(shotId) ?? [];

    const reasons: RecheckReason[] = [];
    for (const receipt of structList) {
      const shotImpacts = receipt.impact.shots?.filter((item) => item.shotId === shotId) ?? [];
      reasons.push({
        kind: "structure-changed",
        editId: receipt.id,
        writtenAt: receipt.updatedAt,
        nodeIds: shotImpacts.map((item) => item.nodeId),
        label: `结构变化待重看（${[...new Set(shotImpacts.map((item) => item.reason))].join("、")}）；原版保留供对照。`,
      });
    }
    for (const fact of textList) {
      reasons.push({
        kind: "text-applied",
        proposalId: fact.proposalId,
        writtenAt: fact.writtenAt,
        label: `正文已改写（提案 ${fact.proposalId}），画面待重看。`,
      });
    }
    const activeProposalIds = new Set(textList.map((item) => item.proposalId));
    for (const entry of cascadeList) {
      // 由已写入提案直接带出 text-applied / media-changed 的同源联动去重，避免重复叠加导致误警
      if (entry.proposalId !== undefined && (activeProposalIds.has(entry.proposalId) || mediaItems.length > 0)) {
        continue;
      }
      reasons.push({
        kind: "cascade-impact",
        cascadeId: entry.cascadeId,
        level: entry.level,
        changeKind: entry.changeKind,
        writtenAt: entry.recordedAt,
        scope: entry.scope,
        label: entry.label,
      });
    }
    if (mediaItems.length > 0) {
      reasons.push({
        kind: "media-changed",
        label: `改过了需要重看：${mediaItems.length} 个候选的文件与接受时不一致。`,
        candidates: mediaItems,
      });
    }
    if (markedItems.length > 0) {
      reasons.push({
        kind: "media-marked",
        label: `人工标记要重看：${markedItems.length} 个选用中的候选被标为不可用。`,
        candidates: markedItems,
      });
    }

    if (reasons.length === 0 && !options?.onlyShotIds?.has(shotId)) {
      continue;
    }

    const baseMediaFp = baseFingerprints.get(shotId) ?? sha256Hex("[]");
    const mediaDigest = computeMediaReasonDigest(baseMediaFp, mediaItems, markedItems);
    const upstreamSourceHash = await computeShotUpstreamSourceHash(projectRoot, shotId);
    const reasonFingerprints: Record<string, string> = {};
    for (const reason of reasons) {
      reasonFingerprints[recheckReasonKey(reason)] = computeReasonFingerprint(reason, mediaDigest, upstreamSourceHash);
    }
    const upstreamFingerprint = sha256Hex(
      JSON.stringify({
        upstreamSourceHash,
        text: textList.map((item) => `${item.proposalId}@${item.writtenAt}`),
        structure: structList.map((item) => `${item.id}@${item.updatedAt}`),
        cascade: cascadeList.map((item) => `${item.cascadeId}@${item.sourceFingerprint}`),
      }),
    );
    const displayName = options?.displayNameByShot?.get(shotId);
    result.set(shotId, {
      ...(displayName === undefined ? {} : { displayName }),
      reasons,
      mediaFingerprint: mediaDigest,
      upstreamSourceHash,
      upstreamFingerprint,
      reasonFingerprints,
    });
  }

  return result;
}

function isAckRecordValid(
  ack: RecheckAckRecord | undefined,
  digest: RawShotRecheckDigest,
): ack is RecheckAckRecord {
  if (!ack) return false;
  if (ack.mediaFingerprint !== digest.mediaFingerprint) return false;
  if (ack.upstreamSourceHash !== digest.upstreamSourceHash) return false;
  if (ack.upstreamFingerprint !== digest.upstreamFingerprint) return false;
  return true;
}

function ackCoversReason(ack: RecheckAckRecord, reason: RecheckReason, digest: RawShotRecheckDigest): boolean {
  if (Array.isArray(ack.reasonKinds) && !ack.reasonKinds.includes(reason.kind)) {
    return false;
  }
  const key = recheckReasonKey(reason);
  const currentFp = digest.reasonFingerprints[key];
  const recordedFp = ack.reasonFingerprints[key];
  return typeof currentFp === "string" && typeof recordedFp === "string" && currentFp === recordedFp;
}

function candidateBelongsToStep(reason: RecheckReason, step: "step4" | "step5"): boolean {
  if (reason.kind !== "media-changed" && reason.kind !== "media-marked") return false;
  if (reason.candidates.length === 0) return false;
  const expectedPrefix = step === "step4" ? "keyframe:" : "video:";
  return reason.candidates.every((c) => c.identityKey.startsWith(expectedPrefix));
}

function reasonTargetStep(reason: RecheckReason): "step4" | "step5" | "both" {
  if (reason.kind === "cascade-impact") {
    if (reason.scope === "step4") return "step4";
    if (reason.scope === "step5") return "step5";
    return "both";
  }
  if (candidateBelongsToStep(reason, "step4")) return "step4";
  if (candidateBelongsToStep(reason, "step5")) return "step5";
  return "both";
}

export function filterShotReasonsByAck(
  shotAcks: RecheckAcksStore["shots"][string] | undefined,
  digest: RawShotRecheckDigest,
  scope: RecheckAckScope,
): RecheckReason[] {
  const validAll = isAckRecordValid(shotAcks?.all, digest) ? shotAcks?.all : undefined;
  const validStep4 = isAckRecordValid(shotAcks?.step4, digest) ? shotAcks?.step4 : undefined;
  const validStep5 = isAckRecordValid(shotAcks?.step5, digest) ? shotAcks?.step5 : undefined;

  return digest.reasons.filter((reason) => {
    // 作用域与当前工作台不匹配的 cascade-impact 不在跨步骤重复告警
    if (reason.kind === "cascade-impact" && scope !== "all" && reason.scope !== "all" && reason.scope !== scope) {
      return false;
    }

    if (scope === "step4") {
      if (validAll && ackCoversReason(validAll, reason, digest)) return false;
      if (validStep4 && ackCoversReason(validStep4, reason, digest)) return false;
      return true;
    }
    if (scope === "step5") {
      if (validAll && ackCoversReason(validAll, reason, digest)) return false;
      if (validStep5 && ackCoversReason(validStep5, reason, digest)) return false;
      return true;
    }

    // 全局清单（scope === "all"）：按每条原因自身归属步骤比对已确认记录，单步骤范围确认即可消去对应条目
    if (validAll && ackCoversReason(validAll, reason, digest)) return false;
    const targetStep = reasonTargetStep(reason);
    if (targetStep === "step4") {
      return !(validStep4 && ackCoversReason(validStep4, reason, digest));
    }
    if (targetStep === "step5") {
      return !(validStep5 && ackCoversReason(validStep5, reason, digest));
    }
    return !(
      validStep4
      && validStep5
      && ackCoversReason(validStep4, reason, digest)
      && ackCoversReason(validStep5, reason, digest)
    );
  });
}

/**
 * 通用「确认仍用」消标：
 * - 将当前镜头的媒体指纹、上游文字/结构指纹与逐条原因指纹落盘至 .cranefilm/recheck-acks.json；
 * - 后续上游或媒体一旦再改导致指纹漂移，filterShotReasonsByAck 会自动重新亮起待重看标。
 */
export async function acknowledgeRecheck(
  projectRoot: string,
  input: AcknowledgeRecheckInput,
): Promise<AcknowledgeRecheckResult> {
  const parsed = acknowledgeRecheckInputSchema.parse(input);
  const normalizedShotId = canonicalMediaObjectId(parsed.shotId);
  return withProjectWriteLock(projectRoot, async () => {
    const rawMap = await computeRawShotRecheckState(projectRoot, {
      onlyShotIds: new Set([parsed.shotId, normalizedShotId]),
    });
    const fallbackUpstreamSourceHash = await computeShotUpstreamSourceHash(projectRoot, parsed.shotId);
    const digest = rawMap.get(parsed.shotId) ?? rawMap.get(normalizedShotId) ?? {
      reasons: [],
      mediaFingerprint: computeMediaReasonDigest(sha256Hex("[]"), [], []),
      upstreamSourceHash: fallbackUpstreamSourceHash,
      upstreamFingerprint: sha256Hex(
        JSON.stringify({
          upstreamSourceHash: fallbackUpstreamSourceHash,
          text: [],
          structure: [],
          cascade: [],
        }),
      ),
      reasonFingerprints: {},
    };

    const ackedReasonFingerprints: Record<string, string> = {};
    for (const reason of digest.reasons) {
      if (parsed.reasonKinds && !parsed.reasonKinds.includes(reason.kind)) continue;
      if (
        parsed.scope !== "all"
        && reason.kind === "cascade-impact"
        && reason.scope !== "all"
        && reason.scope !== parsed.scope
      ) {
        continue;
      }
      const key = recheckReasonKey(reason);
      const fp = digest.reasonFingerprints[key];
      if (fp) ackedReasonFingerprints[key] = fp;
    }

    const store = await readRecheckAcksStrict(projectRoot);
    // 保留调用方原始 shotId 作为持久化键（兼容已有中文镜头号合同），同时读取并清理同镜旧别名键以免读路径被陈旧记录遮蔽。
    const prevAliasKey = store.shots[parsed.shotId] !== undefined
      ? parsed.shotId
      : Object.keys(store.shots).find((key) => canonicalMediaObjectId(key) === normalizedShotId);
    const prevShot = prevAliasKey !== undefined ? store.shots[prevAliasKey]! : {};
    const prevScopeAck = prevShot[parsed.scope];
    const canMergePrev = isAckRecordValid(prevScopeAck, digest);
    const mergedReasonFingerprints = canMergePrev
      ? { ...prevScopeAck.reasonFingerprints, ...ackedReasonFingerprints }
      : ackedReasonFingerprints;
    const mergedReasonKinds = (() => {
      if (!parsed.reasonKinds) return undefined;
      if (canMergePrev) {
        if (!Array.isArray(prevScopeAck.reasonKinds)) return undefined;
        return [...new Set([...prevScopeAck.reasonKinds, ...parsed.reasonKinds])];
      }
      return parsed.reasonKinds;
    })();
    const now = new Date().toISOString();
    const record: RecheckAckRecord = {
      acknowledgedAt: now,
      mediaFingerprint: digest.mediaFingerprint,
      upstreamFingerprint: digest.upstreamFingerprint,
      upstreamSourceHash: digest.upstreamSourceHash,
      reasonFingerprints: mergedReasonFingerprints,
      ...(mergedReasonKinds ? { reasonKinds: mergedReasonKinds } : {}),
    };
    const nextShot = {
      ...prevShot,
      [parsed.scope]: record,
    };
    const nextShots: RecheckAcksStore["shots"] = {};
    for (const [key, value] of Object.entries(store.shots)) {
      if (key !== parsed.shotId && canonicalMediaObjectId(key) === normalizedShotId) continue;
      nextShots[key] = value;
    }
    nextShots[parsed.shotId] = nextShot;
    const nextStore: RecheckAcksStore = {
      version: 1,
      updatedAt: now,
      shots: nextShots,
    };
    const target = resolveAvwSafePath(projectRoot, RECHECK_ACKS_FILE_NAME);
    await atomicWriteFile(target, `${JSON.stringify(nextStore, null, 2)}\n`, { allowedRoot: projectRoot });

    return {
      shotId: parsed.shotId,
      scope: parsed.scope,
      acknowledgedAt: now,
      mediaFingerprint: digest.mediaFingerprint,
      upstreamFingerprint: digest.upstreamFingerprint,
      upstreamSourceHash: digest.upstreamSourceHash,
      clearedReasonKeys: Object.keys(ackedReasonFingerprints),
    };
  });
}

/** 汇总全项目待重看清单（供 session.recheckList 与 Step 4/Step 5 工作台共用，自动过滤未漂移的确认仍用条目）。 */
export async function buildFilteredRecheckMap(
  projectRoot: string,
  options?: {
    scope?: RecheckAckScope;
    handledProposals?: readonly ProposalRecord[];
    displayNameByShot?: ReadonlyMap<string, string>;
  },
): Promise<Map<string, RecheckShotEntry>> {
  const scope = options?.scope ?? "all";
  const [rawMap, acksStore] = await Promise.all([
    computeRawShotRecheckState(projectRoot, {
      ...(options?.handledProposals ? { handledProposals: options.handledProposals } : {}),
      ...(options?.displayNameByShot ? { displayNameByShot: options.displayNameByShot } : {}),
    }),
    readRecheckAcks(projectRoot),
  ]);

  const acksByCanonical = new Map<string, RecheckAcksStore["shots"][string]>();
  for (const [ackKey, ackValue] of Object.entries(acksStore.shots)) {
    acksByCanonical.set(canonicalMediaObjectId(ackKey), ackValue);
  }
  const out = new Map<string, RecheckShotEntry>();
  for (const [shotId, digest] of rawMap) {
    const shotAcks = acksStore.shots[shotId] ?? acksByCanonical.get(canonicalMediaObjectId(shotId));
    const filtered = filterShotReasonsByAck(shotAcks, digest, scope);
    if (filtered.length === 0) continue;
    out.set(shotId, {
      shotId,
      ...(digest.displayName === undefined ? {} : { displayName: digest.displayName }),
      reasons: filtered,
    });
  }
  return out;
}

export async function collectProjectRecheckList(
  projectRoot: string,
  options?: {
    handledProposals?: readonly ProposalRecord[];
    displayNameByShot?: ReadonlyMap<string, string>;
  },
): Promise<RecheckList> {
  const filteredMap = await buildFilteredRecheckMap(projectRoot, {
    scope: "all",
    ...(options?.handledProposals ? { handledProposals: options.handledProposals } : {}),
    ...(options?.displayNameByShot ? { displayNameByShot: options.displayNameByShot } : {}),
  });
  return {
    derivedAt: new Date().toISOString(),
    shots: [...filteredMap.values()].sort((a, b) => a.shotId.localeCompare(b.shotId)),
  };
}
