// D26 人工选择同一次写入选用、已审和真实哈希；自动生成的预选仍保持未审。
import { realpathSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

import {
  canonicalMediaObjectId,
  mediaIdentityCanonicalKey,
  mediaRecordPath,
  parseMediaIdentityKey,
  writeMediaRecord,
  type MediaCandidateRecord,
} from "cranefilm/lib/media-records";
import { assembleContentTree, loadMaterialIndex } from "cranefilm/lib/content-assemble";

import { syncBaselineAfterDesktopWrite } from "./external-review-service.js";
import { filterAssembledTouchedPaths } from "./keyframe-source-sync.js";
import { withReviewLock } from "./media-review.js";
import { candidateFileInfo, mediaAssetViewOf, type MediaAssetView } from "./read-model.js";
import { assertMediaReviewWritable, clearMediaNeedsRecheck, readMediaReviewStore, MediaReviewStoreError } from "../persist/media-review-store.js";
import { withProjectWriteLock } from "./project-write-lock.js";
import { acknowledgeStructureReview } from "./structure-recheck.js";

/** POST /api/media/select 的入参（zod strict）：镜头 + 媒体候选标识（形状对齐读侧视图）。 */
export const mediaSelectInputSchema = z
  .object({
    shotId: z.string().min(1, "shotId 不能为空").optional(),
    /** 设定对象稳定 ID；与 shotId 二选一，用于基底/状态/角度素材选用。 */
    settingId: z.string().min(1).optional(),
    /** 规范身份键，形状与 GET /api/media/assets 的资产视图一致（如 video:shot-001/视频）。 */
    identityKey: z.string().min(1, "identityKey 不能为空"),
    version: z.number().int().positive("version 必须是正整数"),
    candidate: z.number().int().positive("candidate 必须是正整数"),
  })
  .strict()
  .refine((value) => (value.shotId === undefined) !== (value.settingId === undefined), { message: "shotId 与 settingId 必须且只能提供一个" });

export type MediaSelectInput = z.infer<typeof mediaSelectInputSchema>;

/** 选定成功的返回：更新后的候选视图（选定态已生效）。 */
export interface MediaSelectSummary {
  candidate: MediaAssetView;
}

/** 选定失败的结构化错误码（会话层折返回 {ok:false,error:{code,message}}）。 */
export type MediaSelectFailure =
  | { ok: false; code: "invalid-identity"; message: string }
  | { ok: false; code: "record-not-found"; message: string }
  | { ok: false; code: "identity-shot-mismatch"; message: string }
  | { ok: false; code: "identity-object-mismatch"; message: string }
  | { ok: false; code: "candidate-not-found"; message: string }
  | { ok: false; code: "media-file-missing"; message: string }
  | { ok: false; code: "media-review-file-invalid"; message: string }
  | { ok: false; code: "media-select-failed"; message: string };

/** 执行一次「选为选用版本」：按 CLI 文件合同改候选选用态并落盘（同记录互斥，校验链与 e3-mark 同构）。 */
export async function applyMediaSelection(
  projectRoot: string,
  input: MediaSelectInput,
): Promise<{ ok: true; data: MediaAssetView } | MediaSelectFailure> {
  const parsedIdentity = parseMediaIdentityKey(input.identityKey);
  if (parsedIdentity === undefined) {
    return {
      ok: false,
      code: "invalid-identity",
      message: `identityKey 无法解析（应为 类别:对象编号/用途，如 video:shot-001/视频）：${input.identityKey}`,
    };
  }
  const canonicalKey = mediaIdentityCanonicalKey(parsedIdentity);
  const canonicalRoot = (() => {
    try {
      return realpathSync(projectRoot);
    } catch {
      return path.resolve(projectRoot);
    }
  })();
  const lockRootKey = process.platform === "win32" ? canonicalRoot.toLowerCase() : canonicalRoot;
  try {
    return await withProjectWriteLock(projectRoot, () => withReviewLock(`${lockRootKey}#${canonicalKey}`, async () => {
    const index = await loadMaterialIndex(projectRoot);
    const record = index.canonicalRecords.get(canonicalKey);
    if (record === undefined) {
      return { ok: false as const, code: "record-not-found" as const, message: `素材记录不存在：${input.identityKey}` };
    }
    if (input.settingId !== undefined) {
      if (!/^(foundation|state|angle|scene-foundation|prop|style|character-triview|scene-image|prop-image|transition-frame|三视图|场景图|道具图|衔接帧)$/u.test(parsedIdentity.purpose)) {
        return { ok: false as const, code: "invalid-identity" as const, message: `设定素材用途不合法：${parsedIdentity.purpose}` };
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
    const fileInfo = await candidateFileInfo(projectRoot, record, target);
    if (fileInfo.absolutePath === undefined || fileInfo.sha256 === undefined) {
      return {
        ok: false as const,
        code: "media-file-missing" as const,
        message: `候选文件读取不到，不能定为选用版本：${target.fileName}。`,
      };
    }
    const candidates = record.candidates.map((candidate, position) => ({
      ...candidate,
      selected: position === indexInRecord,
      ...(position === indexInRecord ? { reviewStatus: "accepted" as const, sha256: fileInfo.sha256 } : {}),
    }));
    let nextActiveVariants = record.active_variants?.map((variant) => {
      if (variant.fileName === target.fileName) {
        return {
          ...variant,
          enabled: true,
          status: "accepted" as const,
          ...(target.subtag ? { subtag: target.subtag } : {}),
          ...(target.known_defects && target.known_defects.length > 0 ? { known_defects: [...target.known_defects] } : {}),
        };
      }
      const matched = candidates.find((c) => c.fileName === variant.fileName);
      if (matched?.reviewStatus === "rejected") {
        return { ...variant, enabled: false, status: "rejected" as const };
      }
      return variant;
    });
    if (nextActiveVariants !== undefined && !nextActiveVariants.some((v) => v.fileName === target.fileName)) {
      nextActiveVariants = [
        ...nextActiveVariants,
        {
          fileName: target.fileName,
          ...(target.subtag ? { subtag: target.subtag } : {}),
          enabled: true,
          status: "accepted" as const,
          ...(target.known_defects && target.known_defects.length > 0 ? { known_defects: [...target.known_defects] } : {}),
        },
      ];
    }
    const updatedRecord = {
      ...record,
      candidates,
      ...(nextActiveVariants !== undefined ? { active_variants: nextActiveVariants } : {}),
      currentSelection: target.fileName,
      updatedAt: new Date().toISOString(),
    };
    let mediaWritten = false;
    try {
      await assertMediaReviewWritable(projectRoot);
      await writeMediaRecord(canonicalRoot, updatedRecord);
      mediaWritten = true;
      await clearMediaNeedsRecheck(projectRoot, {
        identityKey: canonicalKey, version: target.version, candidate: target.candidate, fileName: target.fileName,
      });
      if (input.settingId === undefined) {
        await acknowledgeStructureReview(projectRoot, canonicalMediaObjectId(input.shotId ?? ""), updatedRecord, candidates[indexInRecord]!);
      }
    } catch (error: unknown) {
      const latest = await loadMaterialIndex(projectRoot);
      const review = await readMediaReviewStore(projectRoot);
      return {
        ok: false as const,
        code: error instanceof MediaReviewStoreError ? "media-review-file-invalid" as const : "media-select-failed" as const,
        message: `${mediaWritten ? "选用写入部分完成，重看事实未清除，仍按待审处理" : "素材记录写回失败"}：${error instanceof Error ? error.message : String(error)}。` +
          `已重读：当前选用${latest.canonicalRecords.get(canonicalKey)?.currentSelection ?? "无"}，审核文件${review.status}。`,
      };
    }
    const assembled = await assembleContentTree(projectRoot, { skipBackup: true }).catch(() => null);
    const filtered = assembled
      ? filterAssembledTouchedPaths({
          modifiedSourceRelPaths: [],
          deletedDerivedRelPaths: [],
          assembleResult: assembled,
        })
      : null;
    await syncBaselineAfterDesktopWrite(projectRoot, [
      mediaRecordPath(updatedRecord.identity),
      ...(filtered?.touchedRelPaths ?? []),
    ]);
    const updated = candidates[indexInRecord] as MediaCandidateRecord;
    return { ok: true as const, data: mediaAssetViewOf(updatedRecord, updated, (await candidateFileInfo(projectRoot, updatedRecord, updated)).sha256, await readMediaReviewStore(projectRoot)) };
    }));
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    const isAvwInvalid = error instanceof MediaReviewStoreError || message.includes(".cranefilm");
    return {
      ok: false,
      code: isAvwInvalid ? "media-review-file-invalid" : "media-select-failed",
      message: `素材记录写回失败：${message}`,
    };
  }
}
