import { loadMaterialIndex, type MaterialIndex } from "cranefilm/lib/content-assemble";
import { primaryMediaCandidate } from "cranefilm/lib/media-human-state";
import { canonicalMediaObjectId, mediaIdentityCanonicalKey, type MediaCandidateRecord, type MediaRecord } from "cranefilm/lib/media-records";
import {
  listStructureReceipts,
  listStructureReceiptsSafe,
  saveStructureReceipt,
  type CorruptStructureReceiptInfo,
  type StructureReceipt,
} from "../persist/structure-edit-store.js";

export type StructurePendingMap = Map<string, StructureReceipt[]>;

export interface StructurePendingSafeResult {
  pending: StructurePendingMap;
  corruptFiles: CorruptStructureReceiptInfo[];
}

function reviewKey(record: MediaRecord, candidate: MediaCandidateRecord): string {
  return JSON.stringify([mediaIdentityCanonicalKey(record.identity), candidate.version, candidate.candidate, candidate.fileName]);
}

function selectedKeys(index: MaterialIndex, shotId: string): string[] {
  const keys: string[] = [];
  for (const record of index.records.values()) {
    if (record.identity.category !== "keyframe" && record.identity.category !== "video") continue;
    if (canonicalMediaObjectId(record.identity.objectId) !== shotId) continue;
    const candidate = primaryMediaCandidate(record);
    if (candidate !== undefined && candidate !== null) keys.push(reviewKey(record, candidate));
  }
  return keys;
}

function buildPendingStructureMap(receipts: readonly StructureReceipt[], index: MaterialIndex): StructurePendingMap {
  const pending = new Map<string, StructureReceipt[]>();
  for (const receipt of receipts) {
    if (!(["success", "partial", "self-check-failed"] as string[]).includes(receipt.status)) continue;
    if (!receipt.files.some((file) => file.status === "written")) continue;
    for (const shotId of new Set((receipt.impact.shots ?? []).map((shot) => shot.shotId))) {
      const keys = selectedKeys(index, shotId);
      if (keys.length > 0 && keys.every((key) => receipt.reviewedCandidates?.includes(key))) continue;
      pending.set(shotId, [...(pending.get(shotId) ?? []), receipt]);
    }
  }
  return pending;
}

/** 结构回执是机器记录；只有变更后的显式人工审核才能解除对应候选的待重看。 */
export async function pendingStructureRechecks(projectRoot: string, index: MaterialIndex): Promise<Map<string, StructureReceipt[]>> {
  const receipts = await listStructureReceipts(projectRoot);
  return buildPendingStructureMap(receipts, index);
}

/** 容错版待重看映射（供打开项目、审核队列、顺序表、静态预览与待重看汇总使用，跳过损坏回执并上报文件名）。 */
export async function pendingStructureRechecksSafe(
  projectRoot: string,
  index: MaterialIndex,
): Promise<StructurePendingSafeResult> {
  const { receipts, corruptFiles } = await listStructureReceiptsSafe(projectRoot);
  return {
    pending: buildPendingStructureMap(receipts, index),
    corruptFiles,
  };
}

export function candidateNeedsStructureRecheck(pending: Map<string, StructureReceipt[]>, record: MediaRecord, candidate: MediaCandidateRecord): boolean {
  const shotId = canonicalMediaObjectId(record.identity.objectId);
  const key = reviewKey(record, candidate);
  return (pending.get(shotId) ?? []).some((receipt) => !receipt.reviewedCandidates?.includes(key));
}

/** 调用方持有项目写入锁；在素材记录显式接受成功后登记解除，不触碰人工审核事实。 */
export async function acknowledgeStructureReview(projectRoot: string, shotId: string, record: MediaRecord, candidate: MediaCandidateRecord): Promise<void> {
  const key = reviewKey(record, candidate);
  const { receipts } = await listStructureReceiptsSafe(projectRoot);
  for (const receipt of receipts) {
    if (!(["success", "partial", "self-check-failed"] as string[]).includes(receipt.status)) continue;
    if (!receipt.impact.shots?.some((shot) => shot.shotId === shotId) || receipt.reviewedCandidates?.includes(key)) continue;
    receipt.reviewedCandidates = [...(receipt.reviewedCandidates ?? []), key];
    await saveStructureReceipt(projectRoot, receipt);
  }
}

export async function loadPendingStructureRechecks(projectRoot: string): Promise<Map<string, StructureReceipt[]>> {
  return pendingStructureRechecks(projectRoot, await loadMaterialIndex(projectRoot));
}

export async function loadPendingStructureRechecksSafe(projectRoot: string): Promise<StructurePendingSafeResult> {
  return pendingStructureRechecksSafe(projectRoot, await loadMaterialIndex(projectRoot));
}
