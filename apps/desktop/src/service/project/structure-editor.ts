import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { assembleContentTree } from "cranefilm/lib/content-assemble";
import { readStructureDraft, readStructureReceipt, saveStructureDraft, saveStructureReceipt, structureStorePath, type StructureReceipt } from "../persist/structure-edit-store.js";
import { AVW_STRUCTURE_DRAFT_REL_PATH, AVW_STRUCTURE_EDITS_BACKUPS_REL_DIR } from "../persist/avw-paths.js";
import { atomicWriteFile } from "./atomic-write.js";
import { unlinkWithTransientRetry } from "./fs-transient-retry.js";
import { syncBaselineAfterDesktopWrite } from "./external-review-service.js";
import { buildStructureFilePlan, type StructureFileChange } from "./structure-file-plan.js";
import { previewStructureEdit, relatedDraftIds, structureOperationsSchema, type StructureOperation, type StructurePreview } from "./structure-impact.js";
import { readStructureSnapshot, structureHash } from "./structure-model.js";
import { withProjectWriteLock } from "./project-write-lock.js";
import { projectStructureFiles } from "./structure-projection.js";

export interface PreparedStructurePreview extends StructurePreview { id: string }
export const structureApplyInputSchema = z.object({
  previewId: z.string().uuid(), fingerprint: z.string().regex(/^[0-9a-f]{64}$/u),
  confirmationScope: z.array(z.string()).max(2_000),
}).strict();
export type StructureApplyInput = z.infer<typeof structureApplyInputSchema>;

export interface StructureEditorHooks {
  beforeBackup?: (relPath: string) => Promise<void>;
  beforeWrite?: (relPath: string) => Promise<void>;
  afterWrite?: (relPath: string) => Promise<void>;
  beforeRestoreWrite?: (relPath: string) => Promise<void>;
}

interface PendingEdit {
  preview: PreparedStructurePreview;
  plan: StructureFileChange[];
}

async function readOptional(root: string, relPath: string): Promise<string | null> {
  const candidate = await structureStorePath(root, relPath);
  try {
    const info = await lstat(candidate);
    if (!info.isFile()) throw new Error(`结构目标不是普通文件：${relPath}`);
    return await readFile(candidate, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return null;
    throw error;
  }
}

function sameScope(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

export function createStructureEditor(root: string, hooks: StructureEditorHooks = {}) {
  const pending = new Map<string, PendingEdit>();

  async function prepare(operationsInput: StructureOperation[]): Promise<PreparedStructurePreview> {
    const operations = structureOperationsSchema.parse(operationsInput);
    return withProjectWriteLock(root, async () => {
      const preview = await previewStructureEdit(root, operations);
      const primary = await buildStructureFilePlan(root, preview, operations, new Map());
      const plan = await projectStructureFiles(root, primary);
      if (plan.length === 0) throw new Error("没有结构变更，无需确认写入。");
      const invalidatedPaths = preview.oldSnapshot.nodes.filter((node) => node.kind === "storyboard" &&
        preview.newSnapshot.nodes.find((current) => current.id === node.id)?.relPath !== node.relPath).map((node) => node.relPath);
      const invalidatedDraftIds = await relatedDraftIds(root, new Set(invalidatedPaths));
      const confirmationScope = plan.map((item) => item.relPath).sort();
      const fingerprint = structureHash(JSON.stringify([preview.oldSnapshot.fingerprint, operations,
        plan.map((item) => [item.relPath, item.before === null ? null : structureHash(item.before), item.after === null ? null : structureHash(item.after)])]));
      const prepared: PreparedStructurePreview = {
        ...preview, id: randomUUID(), confirmationScope, backupPaths: plan.filter((item) => item.before !== null).map((item) => item.relPath), fingerprint,
        impact: { ...preview.impact, invalidatedDraftIds, formalMaterials: [...new Set([...preview.impact.formalMaterials, ...confirmationScope])].sort() },
        deletion: preview.deletion === null ? null : {
          ...preview.deletion, formalMaterials: confirmationScope, confirmationScope,
          backupPaths: plan.filter((item) => item.before !== null).map((item) => item.relPath),
        },
      };
      await saveStructureDraft(root, preview.oldSnapshot.fingerprint, operations);
      pending.clear();
      pending.set(prepared.id, { preview: prepared, plan });
      return prepared;
    });
  }

  async function apply(input: StructureApplyInput): Promise<StructureReceipt> {
    const requested = structureApplyInputSchema.parse(input);
    const item = pending.get(requested.previewId);
    if (item === undefined) throw new Error("预览已经失效；请重新读取、预览并确认。");
    if (item.preview.fingerprint !== requested.fingerprint || !sameScope(item.preview.confirmationScope, requested.confirmationScope)) {
      throw new Error("确认范围或指纹与预览不一致，未执行写入。");
    }
    pending.delete(requested.previewId);
    return withProjectWriteLock(root, async () => {
      const { preview, plan } = item;
      const now = new Date().toISOString();
      const backupDirectory = `${AVW_STRUCTURE_EDITS_BACKUPS_REL_DIR}/${randomUUID()}`;
      const receipt: StructureReceipt = {
        schemaVersion: 1, id: randomUUID(), createdAt: now, updatedAt: now,
        fingerprint: preview.fingerprint, confirmationScope: preview.confirmationScope, backupDirectory,
        status: "applying", files: plan.map((change) => ({
          relPath: change.relPath, action: change.before === null ? "create" : change.after === null ? "delete" : "update",
          beforeSha256: change.before === null ? null : structureHash(change.before),
          afterSha256: change.after === null ? null : structureHash(change.after), status: "pending",
        })),
        impact: {
          affectedNodes: preview.impact.directNodes, needsRecheck: preview.impact.needsRecheck,
          invalidatedDraftIds: preview.impact.invalidatedDraftIds ?? [],
          shots: (() => {
            const seen = new Set<string>();
            const entries: Array<{ shotId: string; nodeId: string; reason: string }> = [];
            const collectFrom = (nodes: typeof preview.newSnapshot.nodes, nodeId: string, reason: string): void => {
              const node = nodes.find((candidate) => candidate.id === nodeId);
              if (node === undefined) return;
              const shot = nodes.find((candidate) => candidate.id === (node.kind === "shot" ? node.id : node.parentId));
              if (shot?.kind !== "shot") return;
              const shotId = shot.id.split("/").at(-1)!;
              const dedupeKey = `${shotId}|${nodeId}|${reason}`;
              if (seen.has(dedupeKey)) return;
              seen.add(dedupeKey);
              entries.push({ shotId, nodeId, reason });
            };
            for (const { nodeId, reason } of preview.impact.needsRecheck) {
              // 跨镜移动分镜时同时登记目标镜头（newSnapshot）与原父镜头（oldSnapshot），防止源镜头漏报待重看。
              collectFrom(preview.newSnapshot.nodes, nodeId, reason);
              collectFrom(preview.oldSnapshot.nodes, nodeId, reason);
            }
            return entries;
          })(),
        },
      };
      async function save(): Promise<void> { receipt.updatedAt = new Date().toISOString(); await saveStructureReceipt(root, receipt); }
      await save();
      try {
        const current = await readStructureSnapshot(root);
        if (current.fingerprint !== preview.oldSnapshot.fingerprint) throw new Error("内容树在预览后被外部修改，请重新预览。");
        for (const change of plan) if (await readOptional(root, change.relPath) !== change.before) throw new Error(`文件在预览后被外部修改：${change.relPath}`);
        const baseline = await assembleContentTree(root, { dryRun: true });
        if (!baseline.ok || baseline.issues.some((issue) => issue.code !== "content-tree-pending") || baseline.changes.some((change) => change.kind !== "unchanged")) {
          throw new Error("预览后的内容树或生成投影发生外部变化，请重新整理并预览。");
        }
      } catch (error) {
        receipt.status = "conflict";
        receipt.error = error instanceof Error ? error.message : String(error);
        await save();
        return receipt;
      }
      try {
        for (const change of plan) {
          if (change.before === null) continue;
          await hooks.beforeBackup?.(change.relPath);
          const backupRelPath = `${backupDirectory}/${change.relPath}`;
          const backup = await structureStorePath(root, backupRelPath);
          await mkdir(path.dirname(backup), { recursive: true });
          await writeFile(backup, change.before, { encoding: "utf8", flag: "wx" });
          if (structureHash(await readFile(backup, "utf8")) !== structureHash(change.before)) throw new Error(`备份校验失败：${change.relPath}`);
        }
      } catch (error) {
        receipt.status = "backup-failed";
        receipt.error = error instanceof Error ? error.message : String(error);
        await save();
        return receipt;
      }
      const realRoot = await realpath(root);
      const expected = new Map(plan.map((change) => [change.relPath, change.before]));
      for (const [index, change] of plan.entries()) {
        const file = receipt.files[index]!;
        try {
          if (await readOptional(root, change.relPath) !== expected.get(change.relPath)) throw new Error("写入前文件指纹漂移，拒绝覆盖。");
          await hooks.beforeWrite?.(change.relPath);
          const destination = await structureStorePath(root, change.relPath);
          if (change.after === null) await unlinkWithTransientRetry(destination);
          else await atomicWriteFile(destination, change.after, { allowedRoot: realRoot });
          await hooks.afterWrite?.(change.relPath);
          if (await readOptional(root, change.relPath) !== change.after) throw new Error("写后文件校验不一致。");
          expected.set(change.relPath, change.after);
          file.status = "written";
          await save();
        } catch (error) {
          file.status = "failed";
          file.reason = error instanceof Error ? error.message : String(error);
          for (const rest of receipt.files.slice(index + 1)) rest.status = "skipped";
          receipt.status = receipt.files.some((result) => result.status === "written") ? "partial" : "write-failed";
          receipt.error = file.reason;
          await save();
          const partialWritten = receipt.files.filter((result) => result.status === "written").map((result) => result.relPath);
          if (partialWritten.length > 0) {
            await syncBaselineAfterDesktopWrite(root, partialWritten);
          }
          return receipt;
        }
      }
      try {
        const actual = await readStructureSnapshot(root);
        const mismatch = preview.newSnapshot.nodes.find((node) => {
          const found = actual.nodes.find((candidate) =>
            candidate.relPath === node.relPath
            && candidate.kind === node.kind
            && (node.kind !== "storyboard" || candidate.position === node.position),
          );
          return found === undefined || found.position !== node.position || found.name !== node.name || found.context !== node.context ||
            JSON.stringify(found.settingRefs) !== JSON.stringify(node.settingRefs) ||
            JSON.stringify(found.inheritedSettings) !== JSON.stringify(node.inheritedSettings);
        });
        if (actual.nodes.length !== preview.newSnapshot.nodes.length || mismatch !== undefined) {
          const found = mismatch === undefined
            ? undefined
            : actual.nodes.find((candidate) =>
                candidate.relPath === mismatch.relPath
                && candidate.kind === mismatch.kind
                && (mismatch.kind !== "storyboard" || candidate.position === mismatch.position),
              );
          throw new Error(`写后结构与确认快照不一致：${mismatch?.relPath ?? "节点数量"}；预期 ${JSON.stringify(mismatch)}；实际 ${JSON.stringify(found)}。`);
        }
        const assembly = await assembleContentTree(root, { dryRun: true });
        if (!assembly.ok || assembly.writeFailures.length > 0 || assembly.issues.some((issue) => issue.code !== "content-tree-pending") || assembly.changes.some((change) => change.kind !== "unchanged")) {
          throw new Error(`写后内容树或生成文件没有对齐预览投影：${[
            ...assembly.issues.filter((issue) => issue.code !== "content-tree-pending").map((issue) => issue.message),
            ...assembly.writeFailures.map((failure) => `${failure.relPath}：${failure.message}`),
            ...assembly.changes.filter((change) => change.kind !== "unchanged").map((change) => `${change.relPath}：${change.kind}`),
          ].join("；")}`);
        }
        receipt.status = "success";
        await save();
        const draft = await readStructureDraft(root);
        if (draft?.baselineFingerprint === preview.oldSnapshot.fingerprint) {
          await unlinkWithTransientRetry(await structureStorePath(root, AVW_STRUCTURE_DRAFT_REL_PATH), { ignoreEnoent: true });
        }
      } catch (error) {
        if (receipt.status !== "success") {
          receipt.status = "self-check-failed";
          receipt.error = error instanceof Error ? error.message : String(error);
          await save();
        }
      }
      const writtenRelPaths = receipt.files.filter((result) => result.status === "written").map((result) => result.relPath);
      if (writtenRelPaths.length > 0) {
        await syncBaselineAfterDesktopWrite(root, writtenRelPaths);
      }
      return receipt;
    });
  }

  async function restore(input: { receiptId: string; fingerprint: string; confirmationScope: string[] }): Promise<StructureReceipt> {
    const requested = z.object({ receiptId: z.string().uuid(), fingerprint: z.string().regex(/^[0-9a-f]{64}$/u),
      confirmationScope: z.array(z.string()).max(2_000) }).strict().parse(input);
    return withProjectWriteLock(root, async () => {
      const receipt = await readStructureReceipt(root, requested.receiptId);
      if (!sameScope(receipt.confirmationScope, requested.confirmationScope) || receipt.fingerprint !== requested.fingerprint ||
        !sameScope(receipt.confirmationScope, receipt.files.map((file) => file.relPath).sort())) {
        throw new Error("恢复确认范围或指纹与原回执不一致，未执行。 ");
      }
      if (!["success", "partial", "write-failed", "self-check-failed"].includes(receipt.status) ||
        receipt.restore?.status === "success") {
        throw new Error("该回执不能再次恢复；请核对当前状态。 ");
      }
      if (!/^\.cranefilm\/snapshots\/structure-edits\/backups\/[0-9a-f-]{36}$/u.test(receipt.backupDirectory ?? "")) {
        throw new Error("备份位置不合法，拒绝恢复。 ");
      }
      const records = [...receipt.files].reverse();
      const steps = records.map((file) => ({ relPath: file.relPath, status: "skipped" as "restored" | "unchanged" | "failed" | "skipped", reason: undefined as string | undefined }));
      const backups = new Map<string, string>();
      const ready: string[] = [];
      try {
        for (const file of records) {
          const current = await readOptional(root, file.relPath);
          const currentHash = current === null ? null : structureHash(current);
          if (currentHash !== file.afterSha256 && currentHash !== file.beforeSha256) throw new Error(`恢复前文件已被外部修改：${file.relPath}`);
          if (currentHash === file.beforeSha256) continue;
          if (file.beforeSha256 !== null) {
            const backup = await readFile(await structureStorePath(root, `${receipt.backupDirectory}/${file.relPath}`), "utf8");
            if (structureHash(backup) !== file.beforeSha256) throw new Error(`恢复备份指纹不一致：${file.relPath}`);
            backups.set(file.relPath, backup);
          }
          ready.push(file.relPath);
        }
      } catch (error) {
        receipt.restore = { at: new Date().toISOString(), status: "conflict", files: steps,
          error: error instanceof Error ? error.message : String(error) };
        await saveStructureReceipt(root, receipt);
        return receipt;
      }
      const realRoot = await realpath(root);
      for (const [index, file] of records.entries()) {
        const step = steps[index]!;
        if (!ready.includes(file.relPath)) { step.status = "unchanged"; continue; }
        try {
          await hooks.beforeRestoreWrite?.(file.relPath);
          const destination = await structureStorePath(root, file.relPath);
          const before = backups.get(file.relPath);
          if (before === undefined) await unlinkWithTransientRetry(destination);
          else await atomicWriteFile(destination, before, { allowedRoot: realRoot });
          const actual = await readOptional(root, file.relPath);
          if ((actual === null ? null : structureHash(actual)) !== file.beforeSha256) throw new Error("恢复后文件指纹不一致。 ");
          step.status = "restored";
        } catch (error) {
          step.status = "failed";
          step.reason = error instanceof Error ? error.message : String(error);
          receipt.status = "partial";
          receipt.restore = { at: new Date().toISOString(), status: "partial", files: steps, error: step.reason };
          await saveStructureReceipt(root, receipt);
          const partialRestored = steps.filter((item) => item.status === "restored").map((item) => item.relPath);
          if (partialRestored.length > 0) {
            await syncBaselineAfterDesktopWrite(root, partialRestored).catch(() => undefined);
          }
          return receipt;
        }
      }
      try {
        await readStructureSnapshot(root);
        const assembly = await assembleContentTree(root, { dryRun: true });
        if (!assembly.ok || assembly.issues.some((issue) => issue.code !== "content-tree-pending") || assembly.changes.some((change) => change.kind !== "unchanged")) {
          throw new Error("恢复后的内容树或生成投影不一致。 ");
        }
        receipt.status = "rolled-back";
        receipt.restore = { at: new Date().toISOString(), status: "success", files: steps };
      } catch (error) {
        receipt.status = "partial";
        receipt.restore = { at: new Date().toISOString(), status: "self-check-failed", files: steps,
          error: error instanceof Error ? error.message : String(error) };
      }
      await saveStructureReceipt(root, receipt);
      const restoredRelPaths = steps.filter((step) => step.status === "restored").map((step) => step.relPath);
      if (restoredRelPaths.length > 0) {
        await syncBaselineAfterDesktopWrite(root, restoredRelPaths);
      }
      return receipt;
    });
  }

  return {
    prepare, apply, restore,
    preview: (id: string) => pending.get(id)?.preview ?? null,
    draft: () => readStructureDraft(root),
    receipt: (id: string) => readStructureReceipt(root, id),
  };
}

export type StructureEditor = ReturnType<typeof createStructureEditor>;
