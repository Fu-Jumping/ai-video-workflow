import path from "node:path";

/** 创作项目根目录下唯一的桌面运行期隐藏目录名。 */
export const AVW_DIR_NAME = ".cranefilm";

export const PROJECT_LOCK_FILE_NAME = "project.lock";
export const SEQUENCE_FILE_NAME = "sequence.json";
export const MEDIA_REVIEW_FILE_NAME = "media-review.json";
export const TASKS_JSONL_FILE_NAME = "tasks.jsonl";
export const TASKS_MD_FILE_NAME = "tasks.md";
export const GENERATION_BATCHES_FILE_NAME = "generation-batches.jsonl";
export const GENERATION_LEDGER_JSONL_FILE_NAME = "generation-ledger.jsonl";
export const GENERATION_LEDGER_MD_FILE_NAME = "generation-ledger.md";
export const TASK_HISTORY_HIDDEN_FILE_NAME = "task-history-hidden.jsonl";
export const SESSION_EVENTS_FILE_NAME = "session-events.jsonl";

export const CONVERSATIONS_DIR_NAME = "conversations";
export const CONVERSATION_CATALOG_FILE_NAME = "catalog.json";

export const PROPOSALS_DIR_NAME = "proposals";
export const PROPOSALS_PENDING_DIR_NAME = "pending";
export const PROPOSALS_HANDLED_DIR_NAME = "handled";

export const SNAPSHOTS_DIR_NAME = "snapshots";
export const STRUCTURE_SNAPSHOTS_DIR_NAME = "structure";
export const STRUCTURE_EDITS_DIR_NAME = "structure-edits";
export const STRUCTURE_EDITS_BACKUPS_DIR_NAME = "backups";
export const STRUCTURE_DRAFT_FILE_NAME = "structure-draft.json";
export const HOT_EXIT_DIR_NAME = "hot-exit";

export const MEMORY_DIR_NAME = "memory";
export const MEMORY_PATH = [AVW_DIR_NAME, MEMORY_DIR_NAME] as const;

/** 第 2 波预留子目录常量（B1-B 先立常量与安全路径解析，不在本阶段写入业务文件）。 */
export const LIBTV_DIR_NAME = "libtv";
export const LIBTV_ASSET_CACHE_FILE_NAME = "asset-cache.json";
export const LIBTV_ORDER_CONTRACTS_FILE_NAME = "order-contracts.json";
export const LIBTV_STATE_FILE_NAME = "state.json";
export const REFERENCES_INDEX_FILE_NAME = "references.json";
export const BATCH_CONTINUATIONS_FILE_NAME = "batch-continuations.json";
export const TRASH_DIR_NAME = "trash";
export const CACHE_DIR_NAME = "cache";
export const CACHE_ATTACHMENTS_DIR_NAME = "attachments";
export const CACHE_THUMBNAILS_DIR_NAME = "thumbnails";
export const CACHE_CROPS_DIR_NAME = "crops";

/** 相对项目根的固定 posix 路径（供文档展示、写保护与人类交付投影使用）。 */
export const AVW_TASKS_MD_REL_PATH = `${AVW_DIR_NAME}/${TASKS_MD_FILE_NAME}`;
export const AVW_GENERATION_LEDGER_MD_REL_PATH = `${AVW_DIR_NAME}/${GENERATION_LEDGER_MD_FILE_NAME}`;
export const AVW_PROPOSALS_REL_DIR = `${AVW_DIR_NAME}/${PROPOSALS_DIR_NAME}`;
export const AVW_PROPOSALS_PENDING_REL_DIR = `${AVW_PROPOSALS_REL_DIR}/${PROPOSALS_PENDING_DIR_NAME}`;
export const AVW_PROPOSALS_HANDLED_REL_DIR = `${AVW_PROPOSALS_REL_DIR}/${PROPOSALS_HANDLED_DIR_NAME}`;
export const AVW_STRUCTURE_EDITS_REL_DIR = `${AVW_DIR_NAME}/${SNAPSHOTS_DIR_NAME}/${STRUCTURE_EDITS_DIR_NAME}`;
export const AVW_STRUCTURE_EDITS_BACKUPS_REL_DIR = `${AVW_STRUCTURE_EDITS_REL_DIR}/${STRUCTURE_EDITS_BACKUPS_DIR_NAME}`;
export const AVW_STRUCTURE_DRAFT_REL_PATH = `${AVW_DIR_NAME}/${SNAPSHOTS_DIR_NAME}/${STRUCTURE_DRAFT_FILE_NAME}`;

/** 校验单个相对路径段不包含路径穿越、分隔符或空值。 */
export function assertSafeAvwSegment(segment: string, label = "路径段"): string {
  if (
    segment.length === 0 ||
    segment === "." ||
    segment === ".." ||
    segment.includes("/") ||
    segment.includes("\\") ||
    segment.includes("\0") ||
    segment.includes(":") ||
    /[ .]$/u.test(segment) ||
    /^[a-zA-Z]:/u.test(segment)
  ) {
    throw new Error(`非法的 ${label}：${segment}`);
  }
  return segment;
}

/** 获取 `<projectRoot>/.cranefilm` 绝对路径。 */
export function avwDirPath(projectRoot: string): string {
  return path.join(projectRoot, AVW_DIR_NAME);
}

/**
 * 在 `<projectRoot>/.cranefilm` 内按安全段名拼接绝对路径；任何越界或非法段直接抛错。
 */
export function resolveAvwSafePath(projectRoot: string, ...segments: string[]): string {
  const root = path.resolve(avwDirPath(projectRoot));
  const safeSegments = segments.map((segment) => assertSafeAvwSegment(segment));
  const resolved = path.resolve(root, ...safeSegments);
  const relative = path.relative(root, resolved);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`路径超出 ${AVW_DIR_NAME} 运行目录边界`);
  }
  return resolved;
}

export function projectLockPath(projectRoot: string): string {
  return resolveAvwSafePath(projectRoot, PROJECT_LOCK_FILE_NAME);
}

export function sequencePath(projectRoot: string): string {
  return resolveAvwSafePath(projectRoot, SEQUENCE_FILE_NAME);
}

export function mediaReviewPath(projectRoot: string): string {
  return resolveAvwSafePath(projectRoot, MEDIA_REVIEW_FILE_NAME);
}

export function tasksJsonlPath(projectRoot: string): string {
  return resolveAvwSafePath(projectRoot, TASKS_JSONL_FILE_NAME);
}

export function tasksMdPath(projectRoot: string): string {
  return resolveAvwSafePath(projectRoot, TASKS_MD_FILE_NAME);
}

export function generationBatchesPath(projectRoot: string): string {
  return resolveAvwSafePath(projectRoot, GENERATION_BATCHES_FILE_NAME);
}

export function generationLedgerJsonlPath(projectRoot: string): string {
  return resolveAvwSafePath(projectRoot, GENERATION_LEDGER_JSONL_FILE_NAME);
}

export function generationLedgerMdPath(projectRoot: string): string {
  return resolveAvwSafePath(projectRoot, GENERATION_LEDGER_MD_FILE_NAME);
}

export function taskHistoryHiddenPath(projectRoot: string): string {
  return resolveAvwSafePath(projectRoot, TASK_HISTORY_HIDDEN_FILE_NAME);
}

export function sessionEventsPath(projectRoot: string): string {
  return resolveAvwSafePath(projectRoot, SESSION_EVENTS_FILE_NAME);
}

export function conversationsDirPath(projectRoot: string): string {
  return resolveAvwSafePath(projectRoot, CONVERSATIONS_DIR_NAME);
}

export function conversationCatalogPath(projectRoot: string): string {
  return resolveAvwSafePath(projectRoot, CONVERSATIONS_DIR_NAME, CONVERSATION_CATALOG_FILE_NAME);
}

export function conversationFilePath(projectRoot: string, conversationId: string): string {
  const safeId = assertSafeAvwSegment(conversationId, "会话编号");
  return resolveAvwSafePath(projectRoot, CONVERSATIONS_DIR_NAME, `${safeId}.json`);
}

export function proposalsDirPath(projectRoot: string): string {
  return resolveAvwSafePath(projectRoot, PROPOSALS_DIR_NAME);
}

export function pendingProposalsDirPath(projectRoot: string): string {
  return resolveAvwSafePath(projectRoot, PROPOSALS_DIR_NAME, PROPOSALS_PENDING_DIR_NAME);
}

export function handledProposalsDirPath(projectRoot: string): string {
  return resolveAvwSafePath(projectRoot, PROPOSALS_DIR_NAME, PROPOSALS_HANDLED_DIR_NAME);
}

export function snapshotsDirPath(projectRoot: string): string {
  return resolveAvwSafePath(projectRoot, SNAPSHOTS_DIR_NAME);
}

export function structureSnapshotsDirPath(projectRoot: string): string {
  return resolveAvwSafePath(projectRoot, SNAPSHOTS_DIR_NAME, STRUCTURE_SNAPSHOTS_DIR_NAME);
}

export function structureSnapshotDirPath(projectRoot: string, snapshotId: string): string {
  const safeId = assertSafeAvwSegment(snapshotId, "结构快照编号");
  return resolveAvwSafePath(projectRoot, SNAPSHOTS_DIR_NAME, STRUCTURE_SNAPSHOTS_DIR_NAME, safeId);
}

export function structureEditsDirPath(projectRoot: string): string {
  return resolveAvwSafePath(projectRoot, SNAPSHOTS_DIR_NAME, STRUCTURE_EDITS_DIR_NAME);
}

export function structureEditsBackupsDirPath(projectRoot: string): string {
  return resolveAvwSafePath(projectRoot, SNAPSHOTS_DIR_NAME, STRUCTURE_EDITS_DIR_NAME, STRUCTURE_EDITS_BACKUPS_DIR_NAME);
}

export function structureDraftPath(projectRoot: string): string {
  return resolveAvwSafePath(projectRoot, SNAPSHOTS_DIR_NAME, STRUCTURE_DRAFT_FILE_NAME);
}

export function hotExitDirPath(projectRoot: string): string {
  return resolveAvwSafePath(projectRoot, SNAPSHOTS_DIR_NAME, HOT_EXIT_DIR_NAME);
}

export function memoryDirPath(projectRoot: string): string {
  return resolveAvwSafePath(projectRoot, MEMORY_DIR_NAME);
}

export function libtvDirPath(projectRoot: string, ...segments: string[]): string {
  return resolveAvwSafePath(projectRoot, LIBTV_DIR_NAME, ...segments);
}

export function referencesIndexPath(projectRoot: string): string {
  return resolveAvwSafePath(projectRoot, REFERENCES_INDEX_FILE_NAME);
}

export function batchContinuationsPath(projectRoot: string): string {
  return resolveAvwSafePath(projectRoot, BATCH_CONTINUATIONS_FILE_NAME);
}

export function libtvAssetCachePath(projectRoot: string): string {
  return libtvDirPath(projectRoot, LIBTV_ASSET_CACHE_FILE_NAME);
}

export function libtvOrderContractsPath(projectRoot: string): string {
  return libtvDirPath(projectRoot, LIBTV_ORDER_CONTRACTS_FILE_NAME);
}

export function libtvStatePath(projectRoot: string): string {
  return libtvDirPath(projectRoot, LIBTV_STATE_FILE_NAME);
}

export function trashDirPath(projectRoot: string, ...segments: string[]): string {
  return resolveAvwSafePath(projectRoot, TRASH_DIR_NAME, ...segments);
}

export function cacheDirPath(projectRoot: string): string {
  return resolveAvwSafePath(projectRoot, CACHE_DIR_NAME);
}

export function cacheAttachmentsDirPath(projectRoot: string, ...segments: string[]): string {
  return resolveAvwSafePath(projectRoot, CACHE_DIR_NAME, CACHE_ATTACHMENTS_DIR_NAME, ...segments);
}

export function cacheThumbnailsDirPath(projectRoot: string, ...segments: string[]): string {
  return resolveAvwSafePath(projectRoot, CACHE_DIR_NAME, CACHE_THUMBNAILS_DIR_NAME, ...segments);
}

export function cacheCropsDirPath(projectRoot: string, ...segments: string[]): string {
  return resolveAvwSafePath(projectRoot, CACHE_DIR_NAME, CACHE_CROPS_DIR_NAME, ...segments);
}
