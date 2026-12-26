import { lstat, readFile, readdir, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { resolveAvwSafePath, SNAPSHOTS_DIR_NAME } from "../persist/avw-paths.js";
import { atomicWriteFile } from "./atomic-write.js";
import { withProjectWriteLock } from "./project-write-lock.js";
import { sha256Of } from "./diff-engine.js";

const DIRECT_EDITS_SUBDIR = "direct-edits";

export interface DirectEditTargetSnapshot {
  relPath: string;
  existedBefore: boolean;
  sha256Before: string | null;
  contentBefore: string | null;
  sha256After: string;
  contentAfter: string;
}

export interface DirectEditSnapshotRecord {
  schemaVersion: 1;
  directEditId: string;
  conversationId: string;
  turnId: string;
  title: string;
  summary: string;
  createdAt: string;
  rolledBackAt: string | null;
  boundMemoryIds: string[];
  targets: DirectEditTargetSnapshot[];
}

const targetSchema = z
  .object({
    relPath: z.string().min(1),
    existedBefore: z.boolean(),
    sha256Before: z.string().nullable(),
    contentBefore: z.string().nullable(),
    sha256After: z.string().min(1),
    contentAfter: z.string(),
  })
  .superRefine((target, ctx) => {
    if (target.existedBefore) {
      if (target.contentBefore === null) {
        ctx.addIssue({
          code: "custom",
          path: ["contentBefore"],
          message: "existedBefore 为 true 时 contentBefore 不能为 null。",
        });
      }
      if (target.sha256Before === null) {
        ctx.addIssue({
          code: "custom",
          path: ["sha256Before"],
          message: "existedBefore 为 true 时 sha256Before 不能为 null。",
        });
      }
    } else if (target.contentBefore !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["contentBefore"],
        message: "existedBefore 为 false 时 contentBefore 必须为 null。",
      });
    }
  });

const snapshotSchema = z.object({
  schemaVersion: z.literal(1),
  directEditId: z.string().min(1),
  conversationId: z.string().min(1),
  turnId: z.string().min(1),
  title: z.string().min(1),
  summary: z.string(),
  createdAt: z.string().min(1),
  rolledBackAt: z.string().nullable(),
  boundMemoryIds: z.array(z.string()),
  targets: z.array(targetSchema).min(1),
});

export class DirectEditSnapshotError extends Error {
  constructor(
    readonly code: "direct-edit-not-found" | "direct-edit-already-rolled-back" | "direct-edit-conflict" | "direct-edit-path-invalid",
    message: string,
  ) {
    super(message);
    this.name = "DirectEditSnapshotError";
  }
}

function directEditsDir(projectRoot: string): string {
  return resolveAvwSafePath(projectRoot, SNAPSHOTS_DIR_NAME, DIRECT_EDITS_SUBDIR);
}

function directEditFile(projectRoot: string, directEditId: string): string {
  if (!/^[A-Za-z0-9_-]{3,80}$/u.test(directEditId)) {
    throw new DirectEditSnapshotError("direct-edit-path-invalid", "直写快照标识格式非法。");
  }
  return resolveAvwSafePath(projectRoot, SNAPSHOTS_DIR_NAME, DIRECT_EDITS_SUBDIR, `${directEditId}.json`);
}

function resolveProjectFileSafe(projectRoot: string, relPath: string): string {
  const normalized = relPath.replace(/\\/gu, "/").trim();
  if (
    !normalized ||
    path.isAbsolute(normalized) ||
    /^[A-Za-z]:/u.test(normalized) ||
    normalized.startsWith("//") ||
    normalized.split("/").some((seg) => seg === "..")
  ) {
    throw new DirectEditSnapshotError("direct-edit-path-invalid", `非法目标路径：${relPath}`);
  }
  const absRoot = path.resolve(projectRoot);
  const absTarget = path.resolve(absRoot, normalized);
  const cmpRoot = process.platform === "win32" ? absRoot.toLowerCase() : absRoot;
  const cmpTarget = process.platform === "win32" ? absTarget.toLowerCase() : absTarget;
  const rootWithSep = cmpRoot.endsWith(path.sep) ? cmpRoot : cmpRoot + path.sep;
  if (cmpTarget === cmpRoot || !cmpTarget.startsWith(rootWithSep)) {
    throw new DirectEditSnapshotError("direct-edit-path-invalid", `越界路径：${relPath}`);
  }
  return absTarget;
}

async function safeRemoveNonSymlinkProjectFile(projectRoot: string, absTarget: string, relPath: string): Promise<void> {
  let targetStat: Awaited<ReturnType<typeof lstat>>;
  try {
    targetStat = await lstat(absTarget);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
      return;
    }
    throw error;
  }
  if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
    throw new DirectEditSnapshotError(
      "direct-edit-path-invalid",
      `拒绝删除符号链接或非普通文件：${relPath}`,
    );
  }
  const [realRoot, realParent] = await Promise.all([
    realpath(path.resolve(projectRoot)),
    realpath(path.dirname(absTarget)),
  ]);
  const cmpRoot = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
  const cmpParent = process.platform === "win32" ? realParent.toLowerCase() : realParent;
  const rootWithSep = cmpRoot.endsWith(path.sep) ? cmpRoot : cmpRoot + path.sep;
  if (cmpParent !== cmpRoot && !cmpParent.startsWith(rootWithSep)) {
    throw new DirectEditSnapshotError(
      "direct-edit-path-invalid",
      `父目录经符号链接逃逸出项目根，已拒绝删除：${relPath}`,
    );
  }
  await rm(absTarget, { force: true });
}

export async function saveDirectEditSnapshotUnlocked(input: {
  projectRoot: string;
  directEditId?: string;
  conversationId: string;
  turnId: string;
  title: string;
  summary: string;
  boundMemoryIds?: string[];
  targets: DirectEditTargetSnapshot[];
}): Promise<DirectEditSnapshotRecord> {
  const directEditId = input.directEditId ?? `de-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
  const record: DirectEditSnapshotRecord = {
    schemaVersion: 1,
    directEditId,
    conversationId: input.conversationId,
    turnId: input.turnId,
    title: input.title,
    summary: input.summary,
    createdAt: new Date().toISOString(),
    rolledBackAt: null,
    boundMemoryIds: [...(input.boundMemoryIds ?? [])],
    targets: input.targets,
  };
  const filePath = directEditFile(input.projectRoot, directEditId);
  await atomicWriteFile(filePath, JSON.stringify(record, null, 2), { allowedRoot: input.projectRoot });
  return record;
}

export async function saveDirectEditSnapshot(input: {
  projectRoot: string;
  directEditId?: string;
  conversationId: string;
  turnId: string;
  title: string;
  summary: string;
  boundMemoryIds?: string[];
  targets: DirectEditTargetSnapshot[];
}): Promise<DirectEditSnapshotRecord> {
  return withProjectWriteLock(input.projectRoot, () => saveDirectEditSnapshotUnlocked(input));
}

export async function deleteDirectEditSnapshotUnlocked(projectRoot: string, directEditId: string): Promise<void> {
  const filePath = directEditFile(projectRoot, directEditId);
  await rm(filePath, { force: true });
}

export async function readDirectEditSnapshot(
  projectRoot: string,
  directEditId: string,
): Promise<DirectEditSnapshotRecord | null> {
  const filePath = directEditFile(projectRoot, directEditId);
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = snapshotSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function listDirectEditSnapshots(
  projectRoot: string,
  conversationId?: string,
): Promise<DirectEditSnapshotRecord[]> {
  const dir = directEditsDir(projectRoot);
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const results: DirectEditSnapshotRecord[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const raw = await readFile(path.join(dir, entry.name), "utf8").catch(() => null);
    if (!raw) continue;
    try {
      const parsed = snapshotSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) continue;
      if (conversationId !== undefined && parsed.data.conversationId !== conversationId) continue;
      results.push(parsed.data);
    } catch {
      // 跳过单条损坏快照，不影响其它记录
    }
  }
  return results.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function bindMemoryToDirectEditSnapshot(
  projectRoot: string,
  directEditId: string,
  memoryId: string,
): Promise<void> {
  await withProjectWriteLock(projectRoot, async () => {
    const record = await readDirectEditSnapshot(projectRoot, directEditId);
    if (!record || record.boundMemoryIds.includes(memoryId)) return;
    const updated: DirectEditSnapshotRecord = {
      ...record,
      boundMemoryIds: [...record.boundMemoryIds, memoryId],
    };
    const filePath = directEditFile(projectRoot, directEditId);
    await atomicWriteFile(filePath, JSON.stringify(updated, null, 2), { allowedRoot: projectRoot });
  });
}

export interface DirectEditRollbackResult {
  directEditId: string;
  restoredFiles: Array<{ relPath: string; action: "restored" | "removed" }>;
  rolledBackAt: string;
  boundMemoryIds: string[];
}

export async function rollbackDirectEditSnapshotUnlocked(input: {
  projectRoot: string;
  directEditId: string;
  force?: boolean;
}): Promise<DirectEditRollbackResult> {
  const record = await readDirectEditSnapshot(input.projectRoot, input.directEditId);
  if (!record) {
    throw new DirectEditSnapshotError("direct-edit-not-found", "未找到对应的直写恢复快照。");
  }
  if (record.rolledBackAt !== null) {
    throw new DirectEditSnapshotError("direct-edit-already-rolled-back", "该次直写已经撤回过，不能重复恢复。");
  }

  // 写前预检并缓存当前磁盘内容，以便多文件回滚中途失败时逆序补偿，避免重试撞 direct-edit-conflict 锁死。
  const resolvedTargets: Array<{ target: DirectEditTargetSnapshot; absTarget: string; currentContent: string | null }> = [];
  for (const target of record.targets) {
    const absTarget = resolveProjectFileSafe(input.projectRoot, target.relPath);
    if (target.existedBefore && target.contentBefore === null) {
      throw new DirectEditSnapshotError(
        "direct-edit-conflict",
        `快照「${input.directEditId}」中文件「${target.relPath}」缺少修改前原文，已拒绝用空内容覆盖。`,
      );
    }
    const current = await readFile(absTarget, "utf8").catch(() => null);
    if (!input.force) {
      if (current === null) {
        throw new DirectEditSnapshotError("direct-edit-conflict", `文件「${target.relPath}」已不存在，无法直接恢复旧内容。`);
      }
      if (sha256Of(current) !== target.sha256After) {
        throw new DirectEditSnapshotError("direct-edit-conflict", `文件「${target.relPath}」在直写后又被修改过，撤回可能会覆盖较新的内容。`);
      }
    }
    resolvedTargets.push({ target, absTarget, currentContent: current });
  }

  const restoredFiles: Array<{ relPath: string; action: "restored" | "removed" }> = [];
  const appliedEntries: Array<{ absTarget: string; relPath: string; previousContent: string | null }> = [];
  try {
    for (const { target, absTarget, currentContent } of resolvedTargets) {
      if (!target.existedBefore) {
        await safeRemoveNonSymlinkProjectFile(input.projectRoot, absTarget, target.relPath);
        appliedEntries.push({ absTarget, relPath: target.relPath, previousContent: currentContent });
        restoredFiles.push({ relPath: target.relPath, action: "removed" });
        continue;
      }
      await atomicWriteFile(absTarget, target.contentBefore!, { allowedRoot: input.projectRoot });
      appliedEntries.push({ absTarget, relPath: target.relPath, previousContent: currentContent });
      restoredFiles.push({ relPath: target.relPath, action: "restored" });
    }
  } catch (error: unknown) {
    // 多文件撤回中途失败：逆序补偿恢复为撤回前磁盘快照，防止后续重试被判为外部修改冲突而锁死。
    for (let idx = appliedEntries.length - 1; idx >= 0; idx -= 1) {
      const entry = appliedEntries[idx]!;
      try {
        if (entry.previousContent === null) {
          await safeRemoveNonSymlinkProjectFile(input.projectRoot, entry.absTarget, entry.relPath);
        } else {
          await atomicWriteFile(entry.absTarget, entry.previousContent, { allowedRoot: input.projectRoot });
        }
      } catch {
        // 尽力补偿，不掩盖原始失败错误
      }
    }
    throw error;
  }

  const rolledBackAt = new Date().toISOString();
  const next: DirectEditSnapshotRecord = {
    ...record,
    rolledBackAt,
  };
  const filePath = directEditFile(input.projectRoot, input.directEditId);
  await atomicWriteFile(filePath, JSON.stringify(next, null, 2), { allowedRoot: input.projectRoot });

  return {
    directEditId: record.directEditId,
    restoredFiles,
    rolledBackAt,
    boundMemoryIds: [...record.boundMemoryIds],
  };
}

export async function rollbackDirectEditSnapshot(input: {
  projectRoot: string;
  directEditId: string;
  force?: boolean;
}): Promise<DirectEditRollbackResult> {
  return withProjectWriteLock(input.projectRoot, () => rollbackDirectEditSnapshotUnlocked(input));
}
