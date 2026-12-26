// 参考图跨步直派：
// - 设为定妆（Step 2）：0 额度免二审直接写入 accepted+selected（锁定 sha256 与 POSIX 相对路径）；
// - 设为关键帧（Step 4）：0 额度直接写入关键帧 MediaRecord accepted+selected；
// - 挂载到镜头参考槽位（Step 5 / 自由创作台）：绑定 mountedSha256 快照隔离。
import { lstat, readFile, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { buildContentTree } from "cranefilm/lib/content-tree";
import {
  canonicalMediaObjectId,
  deriveProcessMediaDirectory,
  describeMediaFile,
  formatMediaCandidate,
  formatMediaVersion,
  mediaRecordPath,
  readMediaRecord,
  writeMediaRecord,
  type MediaCandidateRecord,
  type MediaIdentity,
  type MediaRecord,
} from "cranefilm/lib/media-records";

import { atomicWriteFile } from "../project/atomic-write.js";
import { syncBaselineAfterDesktopWrite } from "../project/external-review-service.js";
import { withProjectWriteLock } from "../project/project-write-lock.js";
import { adoptReferenceAsSetting, type SettingMediaKind } from "../project/setting-media.js";
import { detectImageContainer } from "./dedupe.js";
import { bindReferenceUsage, isSafeProjectFilePresent, readReferencesIndex, toReferenceViewItem } from "./library.js";
import { isDocumentReferenceRecord, type ReferenceViewItem } from "./types.js";

export type AssignReferenceInput =
  | {
      referenceId: string;
      cropId?: string;
      targetType: "setting";
      kind: SettingMediaKind;
      stableId: string;
      note?: string;
    }
  | {
      referenceId: string;
      cropId?: string;
      targetType: "keyframe";
      shotId: string;
      purpose?: string;
      note?: string;
    }
  | {
      referenceId: string;
      cropId?: string;
      targetType: "shot" | "video" | "freeform";
      targetId: string;
      slotIndex?: number;
    };

export type AssignReferenceResult =
  | {
      ok: true;
      targetType: AssignReferenceInput["targetType"];
      mountedSha256: string;
      relativePath: string;
      creditsUsed: 0;
      item: ReferenceViewItem;
      extra?: Record<string, unknown>;
    }
  | { ok: false; code: string; message: string };

function isSafeKeyframeSegment(segment: string): boolean {
  if (!segment || segment === "." || segment === ".." || segment.includes("..")) return false;
  if (/[\\/<>:"|?*\u0000-\u001f\u007f]/u.test(segment)) return false;
  if (segment.endsWith(".") || segment.endsWith(" ")) return false;
  return true;
}

export async function assignReferenceToTarget(
  projectRoot: string,
  input: AssignReferenceInput,
): Promise<AssignReferenceResult> {
  return withProjectWriteLock(projectRoot, async () => {
    const index = await readReferencesIndex(projectRoot);
    const refItem = index.items.find((entry) => entry.id === input.referenceId);
    if (refItem === undefined) {
      return { ok: false, code: "reference-not-found", message: `未找到参考图：${input.referenceId}` };
    }
    if (isDocumentReferenceRecord(refItem)) {
      return {
        ok: false,
        code: "assign-unsupported-media",
        message: "参考文档不支持直接指派为定妆、关键帧或镜头视觉参考。",
      };
    }

    let sourceRelPath = refItem.relativePath;
    let mountedSha256 = refItem.sha256;
    if (input.cropId) {
      const crop = refItem.crops.find((c) => c.id === input.cropId);
      if (crop === undefined) {
        return { ok: false, code: "crop-not-found", message: `未找到指定局部裁切记录：${input.cropId}` };
      }
      sourceRelPath = crop.relativePath;
      mountedSha256 = crop.sha256;
    }

    const present = await isSafeProjectFilePresent(projectRoot, sourceRelPath);
    if (!present.present || present.absolutePath === undefined) {
      return { ok: false, code: "reference-file-missing", message: "所选参考图文件当前在磁盘缺失，请先重连原图。" };
    }
    const actualDesc = await describeMediaFile(present.absolutePath);
    if (actualDesc !== undefined) {
      mountedSha256 = actualDesc.sha256;
    }

    if (input.targetType === "setting") {
      const adopted = await adoptReferenceAsSetting(projectRoot, {
        kind: input.kind,
        stableId: input.stableId,
        sourceRelativePath: sourceRelPath,
        note: input.note ?? refItem.sourceNote,
      });
      if (!adopted.ok) return adopted;
      const updatedItem = await bindReferenceUsage(projectRoot, refItem.id, {
        targetType: "setting",
        targetId: `${input.kind}:${input.stableId}`,
        kind: input.kind,
        mountedSha256: adopted.sha256,
        ...(input.cropId === undefined ? {} : { cropId: input.cropId }),
        boundAt: new Date().toISOString(),
      });
      return {
        ok: true,
        targetType: "setting",
        mountedSha256: adopted.sha256,
        relativePath: adopted.adoptedRelativePath,
        creditsUsed: 0,
        item: await toReferenceViewItem(projectRoot, updatedItem ?? refItem),
        extra: { brief: adopted.brief },
      };
    }

    if (input.targetType === "keyframe") {
      const info = await lstat(present.absolutePath).catch(() => null);
      if (!info || !info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > 32 * 1024 * 1024) {
        return { ok: false, code: "reference-too-large", message: "所选参考图为空、不是常规文件或超过 32MB 上限。" };
      }
      const imageBytes = await readFile(present.absolutePath);
      if (imageBytes.length <= 0 || imageBytes.length > 32 * 1024 * 1024) {
        return { ok: false, code: "reference-too-large", message: "所选参考图为空或超过 32MB 上限。" };
      }
      const format = detectImageContainer(imageBytes);
      if (format === null) {
        return { ok: false, code: "invalid-media-format", message: "关键帧参考必须是合法的 PNG、JPEG 或 WEBP 图片。" };
      }
      const ext = format === "jpeg" ? ".jpg" : `.${format}`;
      const rawShotId = input.shotId.trim();
      const purpose = input.purpose?.trim() || "关键帧-01";
      const canonicalShot = canonicalMediaObjectId(rawShotId);
      if (!isSafeKeyframeSegment(rawShotId) || !isSafeKeyframeSegment(canonicalShot) || !isSafeKeyframeSegment(purpose)) {
        return { ok: false, code: "invalid-keyframe-target", message: "镜头编号或关键帧用途包含非法路径字符，已拒绝写入。" };
      }
      const identity: MediaIdentity = { category: "keyframe", objectId: canonicalShot, purpose };

      const canonicalRoot = await realpath(projectRoot).catch(() => path.resolve(projectRoot));
      const previous = await readMediaRecord(canonicalRoot, identity);
      const tree = await buildContentTree(projectRoot).catch((error: unknown) => {
        console.warn("[assign] buildContentTree failed:", error);
        return null;
      });
      if (tree === null) {
        return {
          ok: false,
          code: "content-tree-unavailable",
          message: "无法解析项目分镜目录树，已阻止写入关键帧。",
        };
      }
      const shot = tree.shots.find((entry) => canonicalMediaObjectId(entry.shotId) === canonicalShot);
      if (!shot || !shot.sceneDirectoryName || !shot.groupDirectoryName || !shot.directoryName) {
        return {
          ok: false,
          code: "shot-not-found",
          message: `未在当前项目分镜目录中找到镜头 ${canonicalShot}，无法设为关键帧。`,
        };
      }

      const targetDirRel = deriveProcessMediaDirectory({
        category: "keyframe",
        sceneDirectory: shot.sceneDirectoryName,
        groupDirectory: shot.groupDirectoryName,
        shotDirectory: shot.directoryName,
      }).replaceAll("\\", "/");
      const maxVersion = (previous?.candidates ?? []).reduce((m, c) => Math.max(m, c.version), 0);
      const version = maxVersion + 1;
      const candidateNumber = 1;
      const fileName = `${canonicalShot}_${purpose}_${formatMediaVersion(version)}_${formatMediaCandidate(candidateNumber)}${ext}`;
      const relPosix = `${targetDirRel}/${fileName}`.replaceAll("\\", "/");
      const targetDirAbs = path.resolve(projectRoot, ...targetDirRel.split("/"));
      const targetAbs = path.resolve(targetDirAbs, fileName);
      const relInsideDir = path.relative(targetDirAbs, targetAbs);
      if (relInsideDir === "" || relInsideDir === ".." || relInsideDir.startsWith(`..${path.sep}`) || path.isAbsolute(relInsideDir)) {
        throw new Error("直设关键帧目标路径越界，已拒绝写入。");
      }

      let wroteTargetFile = false;
      await atomicWriteFile(targetAbs, imageBytes, { mediaKind: format, allowedRoot: projectRoot });
      wroteTargetFile = true;
      let adoptedInfo: { relPosix: string; sha256: string; version: number; candidate: number };
      try {
        const described = await describeMediaFile(targetAbs);
        if (described === undefined || described.bytes <= 0) {
          throw new Error("直设关键帧文件落盘后校验失败。");
        }
        const now = new Date().toISOString();
        const candidates: MediaCandidateRecord[] = [
          ...(previous?.candidates ?? []).map((item) => ({ ...item, selected: false })),
          {
            version,
            candidate: candidateNumber,
            fileName,
            mediaDir: targetDirRel,
            relativePath: relPosix,
            platformStatus: "completed",
            downloadStatus: "downloaded",
            reviewStatus: "accepted",
            selected: true,
            bytes: described.bytes,
            sha256: described.sha256,
            note: input.note?.trim() || "自带参考图设为关键帧（0 额度免二审）",
          },
        ];
        const record: MediaRecord = {
          identity: {
            ...(previous?.identity ?? identity),
            mediaDir: targetDirRel,
          },
          displayName: previous?.displayName ?? `${canonicalShot}·${purpose}`,
          source: previous?.source ?? "imported",
          currentSelection: fileName,
          candidates,
          ...(previous?.active_variants !== undefined ? { active_variants: previous.active_variants } : {}),
          ...(previous?.totalCredits !== undefined ? { totalCredits: previous.totalCredits } : {}),
          ...(previous?.notes !== undefined ? { notes: previous.notes } : {}),
          createdAt: previous?.createdAt ?? now,
          updatedAt: now,
        };
        await writeMediaRecord(canonicalRoot, record);
        await syncBaselineAfterDesktopWrite(projectRoot, [mediaRecordPath(record.identity)]).catch(() => undefined);
        adoptedInfo = { relPosix, sha256: described.sha256, version, candidate: candidateNumber };
      } catch (error: unknown) {
        if (wroteTargetFile) {
          await rm(targetAbs, { force: true }).catch(() => undefined);
        }
        throw error;
      }

      const updatedItem = await bindReferenceUsage(projectRoot, refItem.id, {
        targetType: "keyframe",
        targetId: canonicalShot,
        purpose,
        mountedSha256: adoptedInfo.sha256,
        ...(input.cropId === undefined ? {} : { cropId: input.cropId }),
        boundAt: new Date().toISOString(),
      });
      return {
        ok: true,
        targetType: "keyframe",
        mountedSha256: adoptedInfo.sha256,
        relativePath: adoptedInfo.relPosix,
        creditsUsed: 0,
        item: await toReferenceViewItem(projectRoot, updatedItem ?? refItem),
        extra: { version: adoptedInfo.version, candidate: adoptedInfo.candidate },
      };
    }

    const targetId = typeof input.targetId === "string" ? input.targetId.trim() : "";
    if (!targetId) {
      return { ok: false, code: "invalid-assign-target", message: "挂载目标编号不能为空。" };
    }
    if (
      input.slotIndex !== undefined
      && (typeof input.slotIndex !== "number" || !Number.isInteger(input.slotIndex) || input.slotIndex < 1)
    ) {
      return { ok: false, code: "invalid-slot-index", message: "参考槽位编号必须为大于等于 1 的整数。" };
    }

    const updatedItem = await bindReferenceUsage(projectRoot, refItem.id, {
      targetType: input.targetType,
      targetId,
      ...(input.slotIndex === undefined ? {} : { slotIndex: input.slotIndex }),
      mountedSha256,
      ...(input.cropId === undefined ? {} : { cropId: input.cropId }),
      boundAt: new Date().toISOString(),
    });
    return {
      ok: true,
      targetType: input.targetType,
      mountedSha256,
      relativePath: sourceRelPath.replaceAll("\\", "/"),
      creditsUsed: 0,
      item: await toReferenceViewItem(projectRoot, updatedItem ?? refItem),
    };
  });
}
