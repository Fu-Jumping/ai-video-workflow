// D26 人工审核：CLI 三态保持；人工重看另存最小事实，与素材写入按项目锁串行。
import { realpathSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

import {
  canonicalMediaObjectId,
  mediaIdentityCanonicalKey,
  parseMediaIdentityKey,
  writeMediaRecord,
  type MediaCandidateRecord,
  type MediaRecord,
  type MediaVariantEntry,
} from "cranefilm/lib/media-records";
import { assembleContentTree, loadMaterialIndex } from "cranefilm/lib/content-assemble";

import { syncBaselineAfterDesktopWrite } from "./external-review-service.js";
import { filterAssembledTouchedPaths } from "./keyframe-source-sync.js";
import { candidateSha256, mediaAssetViewOf, type MediaAssetView, type MediaStatusSummary } from "./read-model.js";
import {
  assertMediaReviewWritable, clearMediaNeedsRecheck, markMediaNeedsRecheck, readMediaReviewStore, MediaReviewStoreError,
} from "../persist/media-review-store.js";
import { withProjectWriteLock } from "./project-write-lock.js";
import { acknowledgeStructureReview } from "./structure-recheck.js";

/** POST /api/media/review 的入参（zod strict）：镜头或设定对象 + 媒体候选标识（形状对齐读侧视图）+ 决定 + 可选备注。 */
export const mediaReviewInputSchema = z
  .object({
    shotId: z.string().min(1, "shotId 不能为空").optional(),
    /** 设定对象稳定 ID；与 shotId 二选一，用于基底/状态/角度/道具/风格设定素材四态审核。 */
    settingId: z.string().min(1, "settingId 不能为空").optional(),
    /** 规范身份键，形状与 GET /api/media/assets 的资产视图一致（如 keyframe:shot-001/keyframe-01）。 */
    identityKey: z.string().min(1, "identityKey 不能为空"),
    version: z.number().int().positive("version 必须是正整数"),
    candidate: z.number().int().positive("candidate 必须是正整数"),
    decision: z.enum(["accepted", "needs-recheck", "rejected"]),
    note: z.string().min(1, "note 不能为空字符串").optional(),
  })
  .strict()
  .refine((value) => (value.shotId === undefined) !== (value.settingId === undefined), {
    message: "shotId 与 settingId 必须且只能提供一个",
  })
  .transform((value) => ({
    ...value,
    // 兼容 session.ts 中 canonicalMediaObjectId(input.shotId) 读取，不触碰禁改区 session.ts
    shotId: value.shotId ?? value.settingId!,
  }));

export type MediaReviewInput = z.output<typeof mediaReviewInputSchema>;
export type MediaReviewRawInput = z.input<typeof mediaReviewInputSchema>;

/** 标记成功的返回：更新后的候选视图 + 该镜头刷新后的媒体汇总（快照已重建，可直接上屏）。 */
export interface MediaReviewSummary {
  candidate: MediaAssetView;
  media: MediaStatusSummary;
}

/** 标记失败的结构化错误码（会话层折返回 {ok:false,error:{code,message}}）。 */
export type MediaReviewFailure =
  | { ok: false; code: "invalid-identity"; message: string }
  | { ok: false; code: "record-not-found"; message: string }
  | { ok: false; code: "identity-shot-mismatch"; message: string }
  | { ok: false; code: "identity-object-mismatch"; message: string }
  | { ok: false; code: "candidate-not-found"; message: string }
  | { ok: false; code: "media-file-missing"; message: string }
  | { ok: false; code: "media-review-file-invalid"; message: string }
  | { ok: false; code: "media-review-failed"; message: string };

/* ------------------------------ 同记录写互斥 ------------------------------ */

/** 同一素材记录的读-改-写互斥（进程内串行化；与 CLI media-records 的 withMediaLock 同思路）。
 *  V1 审核屏的「选为选用版本」通道（media-select.ts）共用同一把锁：两通道并发不互相踩。 */
function canonicalMediaRoot(projectRoot: string): { canonicalRoot: string; lockKey: string } {
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(projectRoot);
  } catch {
    canonicalRoot = path.resolve(projectRoot);
  }
  return {
    canonicalRoot,
    lockKey: process.platform === "win32" ? canonicalRoot.toLowerCase() : canonicalRoot,
  };
}

export const reviewLocks = new Map<string, Promise<unknown>>();

export async function withReviewLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = reviewLocks.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  reviewLocks.set(key, settled);
  void settled.finally(() => { if (reviewLocks.get(key) === settled) reviewLocks.delete(key); });
  return run;
}

/**
 * 执行一次人工审核标记：按 CLI 文件合同改候选的审核态并落盘。
 * 校验链：身份键可解析 → 素材记录存在 → 身份归属该镜头 → 版本+候选存在 → 文件可读到
 * （读不到一律结构化拒绝：「无新媒体不标画面已通过」的机械化）。
 */
export async function applyMediaReview(
  projectRoot: string,
  input: MediaReviewInput | MediaReviewRawInput,
): Promise<{ ok: true; data: MediaAssetView } | MediaReviewFailure> {
  const parsedIdentity = parseMediaIdentityKey(input.identityKey);
  if (parsedIdentity === undefined) {
    return {
      ok: false,
      code: "invalid-identity",
      message: `identityKey 无法解析（应为 类别:对象编号/用途，如 keyframe:shot-001/keyframe-01）：${input.identityKey}`,
    };
  }
  // 身份键统一规范化后再查索引：人读编号（镜头-001）与内部编号（shot-001）落到同一条记录。
  const canonicalKey = mediaIdentityCanonicalKey(parsedIdentity);
  const { canonicalRoot, lockKey } = canonicalMediaRoot(projectRoot);
  try {
    return await withProjectWriteLock(projectRoot, () => withReviewLock(`${lockKey}#${canonicalKey}`, async () => {
    const index = await loadMaterialIndex(projectRoot);
    const record = index.canonicalRecords.get(canonicalKey);
    if (record === undefined) {
      return { ok: false as const, code: "record-not-found" as const, message: `素材记录不存在：${input.identityKey}` };
    }
    if (input.settingId !== undefined) {
      if (!/^(foundation|state|angle|scene-foundation|prop|style|character-triview|scene-image|prop-image|transition-frame|三视图|场景图|道具图|衔接帧)$/u.test(parsedIdentity.purpose)) {
        return {
          ok: false as const,
          code: "invalid-identity" as const,
          message: `设定素材用途不合法：${parsedIdentity.purpose}`,
        };
      }
      if (canonicalMediaObjectId(record.identity.objectId) !== canonicalMediaObjectId(input.settingId)) {
        return {
          ok: false as const,
          code: "identity-object-mismatch" as const,
          message: `候选 ${canonicalKey} 不属于设定对象 ${input.settingId}（记录对象编号：${record.identity.objectId}）。`,
        };
      }
    } else if (canonicalMediaObjectId(record.identity.objectId) !== canonicalMediaObjectId(input.shotId ?? "")) {
      return {
        ok: false as const,
        code: "identity-shot-mismatch" as const,
        message: `候选 ${canonicalKey} 不属于镜头 ${input.shotId}（记录对象编号：${record.identity.objectId}）。`,
      };
    }
    const indexInRecord = record.candidates.findIndex(
      (candidate) => candidate.version === input.version && candidate.candidate === input.candidate,
    );
    if (indexInRecord < 0) {
      return {
        ok: false as const,
        code: "candidate-not-found" as const,
        message: `素材记录里没有这个候选：${canonicalKey} v${input.version} c${input.candidate}。`,
      };
    }
    const target = record.candidates[indexInRecord] as MediaCandidateRecord;
    const currentSha256 = await candidateSha256(projectRoot, record, target);
    if (currentSha256 === undefined && input.decision !== "rejected") {
      return {
        ok: false as const,
        code: "media-file-missing" as const,
        message: `候选文件读取不到，不能打审核标记：${target.fileName}（无新媒体不标画面已通过）。`,
      };
    }
    const nextReviewStatus: "unreviewed" | "accepted" | "rejected" =
      input.decision === "needs-recheck" ? "unreviewed" : input.decision;
    const updated: MediaCandidateRecord = {
      ...target,
      reviewStatus: nextReviewStatus,
      ...(input.decision === "accepted" ? { sha256: currentSha256 } : {}),
      ...(input.decision === "rejected" ? { selected: false } : {}),
      ...(input.note === undefined ? {} : { note: input.note }),
    };
    const candidates = record.candidates.slice();
    candidates[indexInRecord] = updated;
    const nextActiveVariants = record.active_variants?.map((variant) => {
      if (variant.fileName !== target.fileName) return variant;
      if (input.decision === "rejected") {
        return { ...variant, enabled: false, status: "rejected" as const };
      }
      return { ...variant, status: nextReviewStatus };
    });
    const marker = { identityKey: canonicalKey, version: target.version, candidate: target.candidate, fileName: target.fileName };
    const updatedRecord: MediaRecord = {
      ...record,
      candidates,
      ...(nextActiveVariants !== undefined ? { active_variants: nextActiveVariants } : {}),
      updatedAt: new Date().toISOString(),
    };
    if (input.decision === "rejected" && updatedRecord.currentSelection === target.fileName) delete updatedRecord.currentSelection;
    let markerWritten = false;
    let mediaWritten = false;
    try {
      await assertMediaReviewWritable(projectRoot);
      if (input.decision === "needs-recheck") {
        await markMediaNeedsRecheck(projectRoot, { ...marker, at: new Date().toISOString() });
        markerWritten = true;
      }
      await writeMediaRecord(canonicalRoot, updatedRecord);
      mediaWritten = true;
      if (input.decision !== "needs-recheck") await clearMediaNeedsRecheck(projectRoot, marker);
      if (input.decision === "accepted" && input.settingId === undefined) {
        await acknowledgeStructureReview(projectRoot, canonicalMediaObjectId(input.shotId ?? ""), updatedRecord, updated);
      }
      if (nextActiveVariants !== undefined) {
        const assembled = await assembleContentTree(projectRoot, { skipBackup: true }).catch(() => null);
        const filtered = assembled
          ? filterAssembledTouchedPaths({
              modifiedSourceRelPaths: [],
              deletedDerivedRelPaths: [],
              assembleResult: assembled,
            })
          : null;
        if (filtered && filtered.touchedRelPaths.length > 0) {
          await syncBaselineAfterDesktopWrite(projectRoot, filtered.touchedRelPaths);
        }
      }
    } catch (error: unknown) {
      // 不伪造跨文件事务：重读现场，让请求回执如实说明部分事实；读面始终保守派生。
      const latest = await loadMaterialIndex(projectRoot);
      const review = await readMediaReviewStore(projectRoot);
      const actual = latest.canonicalRecords.get(canonicalKey)?.candidates.find((item) => item.version === target.version && item.candidate === target.candidate);
      return {
        ok: false as const,
        code: error instanceof MediaReviewStoreError ? "media-review-file-invalid" as const : "media-review-failed" as const,
        message: `${markerWritten || mediaWritten ? "审核写入部分完成" : "审核写入失败"}：${error instanceof Error ? error.message : String(error)}。` +
          `已重读：素材${actual === undefined ? "读取不到" : actual.reviewStatus}，重看事实${review.status === "invalid" ? "文件异常" : review.needsRecheck.some((item) => item.identityKey === canonicalKey && item.version === target.version && item.candidate === target.candidate && item.fileName === target.fileName) ? "仍保留，按待重看处理" : "无标记"}。`,
      };
    }
    return { ok: true as const, data: mediaAssetViewOf(updatedRecord, updated, await candidateSha256(projectRoot, updatedRecord, updated), await readMediaReviewStore(projectRoot)) };
    }));
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    const isAvwInvalid = error instanceof MediaReviewStoreError || message.includes(".cranefilm");
    return {
      ok: false,
      code: isAvwInvalid ? "media-review-file-invalid" : "media-review-failed",
      message: `审核写入失败：${message}`,
    };
  }
}

export const mediaVariantToggleSchema = z
  .object({
    identityKey: z.string().min(1, "identityKey 不能为空"),
    fileName: z.string().min(1, "fileName 不能为空").max(260),
    enabled: z.boolean(),
    subtag: z.string().min(1).max(120).optional(),
  })
  .strict();

export type MediaVariantToggleInput = z.infer<typeof mediaVariantToggleSchema>;

export async function toggleMediaVariant(
  projectRoot: string,
  input: MediaVariantToggleInput,
): Promise<
  | { ok: true; data: { identityKey: string; activeVariants: MediaVariantEntry[] } }
  | { ok: false; code: string; message: string }
> {
  const parsedIdentity = parseMediaIdentityKey(input.identityKey);
  if (parsedIdentity === undefined) {
    return { ok: false, code: "invalid-identity", message: `identityKey 无法解析：${input.identityKey}` };
  }
  const canonicalKey = mediaIdentityCanonicalKey(parsedIdentity);
  const { canonicalRoot, lockKey } = canonicalMediaRoot(projectRoot);
  return withProjectWriteLock(projectRoot, () =>
    withReviewLock(`${lockKey}#${canonicalKey}`, async () => {
      const index = await loadMaterialIndex(projectRoot);
      const record = index.canonicalRecords.get(canonicalKey);
      if (record === undefined) {
        return { ok: false as const, code: "record-not-found", message: `素材记录不存在：${input.identityKey}` };
      }
      const candIndex = record.candidates.findIndex((c) => c.fileName === input.fileName);
      if (candIndex < 0) {
        return {
          ok: false as const,
          code: "candidate-not-found",
          message: `素材记录里没有候选文件：${input.fileName}`,
        };
      }
      const targetCand = record.candidates[candIndex]!;
      if (input.enabled) {
        if (targetCand.reviewStatus === "rejected") {
          return {
            ok: false as const,
            code: "candidate-rejected",
            message: `候选已标不采用，不能直接启用：${targetCand.fileName}。`,
          };
        }
        const diskSha = await candidateSha256(projectRoot, record, targetCand);
        if (diskSha === undefined) {
          return {
            ok: false as const,
            code: "media-file-missing",
            message: `候选文件在磁盘缺失或不可读，不能启用：${targetCand.fileName}。`,
          };
        }
      }
      const variants: MediaVariantEntry[] = record.active_variants
        ? record.active_variants.map((v) => ({ ...v }))
        : record.candidates
            .filter((c) => Boolean(c.subtag) || c.fileName === input.fileName)
            .map((c) => ({
              fileName: c.fileName,
              ...(c.subtag ? { subtag: c.subtag } : {}),
              enabled: c.selected,
              status: c.reviewStatus,
              ...(c.known_defects && c.known_defects.length > 0 ? { known_defects: [...c.known_defects] } : {}),
            }));

      const nextSubtag = input.subtag?.trim() || targetCand.subtag;
      const existingVariantIdx = variants.findIndex((v) => v.fileName === input.fileName);
      if (existingVariantIdx >= 0) {
        const cur = variants[existingVariantIdx]!;
        variants[existingVariantIdx] = {
          ...cur,
          enabled: input.enabled,
          status: targetCand.reviewStatus,
          ...(nextSubtag ? { subtag: nextSubtag } : {}),
          ...(targetCand.known_defects && targetCand.known_defects.length > 0
            ? { known_defects: [...targetCand.known_defects] }
            : {}),
        };
      } else {
        variants.push({
          fileName: targetCand.fileName,
          ...(nextSubtag ? { subtag: nextSubtag } : {}),
          enabled: input.enabled,
          status: targetCand.reviewStatus,
          ...(targetCand.known_defects && targetCand.known_defects.length > 0
            ? { known_defects: [...targetCand.known_defects] }
            : {}),
        });
      }

      const nextCandidates = record.candidates.map((cand, idx) =>
        idx === candIndex && nextSubtag ? { ...cand, subtag: nextSubtag } : cand,
      );

      const updatedRecord: MediaRecord = {
        ...record,
        candidates: nextCandidates,
        active_variants: variants,
        updatedAt: new Date().toISOString(),
      };
      await writeMediaRecord(canonicalRoot, updatedRecord);
      const assembled = await assembleContentTree(projectRoot, { skipBackup: true }).catch(() => null);
      const filtered = assembled
        ? filterAssembledTouchedPaths({
            modifiedSourceRelPaths: [],
            deletedDerivedRelPaths: [],
            assembleResult: assembled,
          })
        : null;
      if (filtered && filtered.touchedRelPaths.length > 0) {
        await syncBaselineAfterDesktopWrite(projectRoot, filtered.touchedRelPaths);
      }
      return {
        ok: true as const,
        data: {
          identityKey: canonicalKey,
          activeVariants: variants,
        },
      };
    }),
  );
}

export const mediaDefectsUpdateSchema = z
  .object({
    identityKey: z.string().min(1, "identityKey 不能为空"),
    version: z.number().int().positive("version 必须是正整数"),
    candidate: z.number().int().positive("candidate 必须是正整数"),
    knownDefects: z.array(z.string().max(120)).max(30),
  })
  .strict();

export type MediaDefectsUpdateInput = z.infer<typeof mediaDefectsUpdateSchema>;

export async function updateCandidateDefects(
  projectRoot: string,
  input: MediaDefectsUpdateInput,
): Promise<
  | { ok: true; data: { identityKey: string; version: number; candidate: number; fileName: string; knownDefects: string[] } }
  | { ok: false; code: string; message: string }
> {
  const parsedIdentity = parseMediaIdentityKey(input.identityKey);
  if (parsedIdentity === undefined) {
    return { ok: false, code: "invalid-identity", message: `identityKey 无法解析：${input.identityKey}` };
  }
  const canonicalKey = mediaIdentityCanonicalKey(parsedIdentity);
  const cleanedDefects: string[] = [];
  const seen = new Set<string>();
  for (const raw of input.knownDefects) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    cleanedDefects.push(trimmed);
  }

  const { canonicalRoot, lockKey } = canonicalMediaRoot(projectRoot);
  return withProjectWriteLock(projectRoot, () =>
    withReviewLock(`${lockKey}#${canonicalKey}`, async () => {
      const index = await loadMaterialIndex(projectRoot);
      const record = index.canonicalRecords.get(canonicalKey);
      if (record === undefined) {
        return { ok: false as const, code: "record-not-found", message: `素材记录不存在：${input.identityKey}` };
      }
      const candIndex = record.candidates.findIndex(
        (c) => c.version === input.version && c.candidate === input.candidate,
      );
      if (candIndex < 0) {
        return {
          ok: false as const,
          code: "candidate-not-found",
          message: `素材记录里没有这个候选：${canonicalKey} v${input.version} c${input.candidate}。`,
        };
      }
      const targetCand = record.candidates[candIndex]!;
      const updatedCand: MediaCandidateRecord = { ...targetCand };
      if (cleanedDefects.length > 0) {
        updatedCand.known_defects = cleanedDefects;
      } else {
        delete updatedCand.known_defects;
      }
      const nextCandidates = record.candidates.slice();
      nextCandidates[candIndex] = updatedCand;

      const nextVariants = record.active_variants?.map((variant) => {
        if (variant.fileName !== targetCand.fileName) return variant;
        const copy: MediaVariantEntry = { ...variant };
        if (cleanedDefects.length > 0) copy.known_defects = cleanedDefects;
        else delete copy.known_defects;
        return copy;
      });

      const updatedRecord: MediaRecord = {
        ...record,
        candidates: nextCandidates,
        ...(nextVariants ? { active_variants: nextVariants } : {}),
        updatedAt: new Date().toISOString(),
      };
      await writeMediaRecord(canonicalRoot, updatedRecord);
      const assembled = await assembleContentTree(projectRoot, { skipBackup: true }).catch(() => null);
      const filtered = assembled
        ? filterAssembledTouchedPaths({
            modifiedSourceRelPaths: [],
            deletedDerivedRelPaths: [],
            assembleResult: assembled,
          })
        : null;
      if (filtered && filtered.touchedRelPaths.length > 0) {
        await syncBaselineAfterDesktopWrite(projectRoot, filtered.touchedRelPaths);
      }
      return {
        ok: true as const,
        data: {
          identityKey: canonicalKey,
          version: targetCand.version,
          candidate: targetCand.candidate,
          fileName: targetCand.fileName,
          knownDefects: cleanedDefects,
        },
      };
    }),
  );
}
