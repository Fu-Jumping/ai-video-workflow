// 走法 2（先做前 2 条 -> .cranefilm/batch-continuations.json 跨重启待续做清单）持久化管理。
// - 全部生成（走法 1）上限 50 项；
// - 先做前 2 条（走法 2）先把前 2 条入队，其余暂存待续做清单，重启后照样可「续做 2 条」/「其余全做」或改词刷新；
// - 若前序已触发项存在失败或被标重看，自动标暂停并阻断继续续做，避免盲目继续烧额度。
import { readFile } from "node:fs/promises";
import { batchContinuationsPath } from "../persist/avw-paths.js";
import { atomicWriteFile } from "../project/atomic-write.js";
import { withProjectWriteLock } from "../project/project-write-lock.js";
import type { BatchItem } from "./batch-authorization.js";
import type { TaskInitiator } from "./types.js";

export type ContinuationStatus = "active" | "paused" | "completed" | "cancelled";

export interface ContinuationBatchRecord {
  batchId: string;
  mode: "all" | "first-two";
  status: ContinuationStatus;
  pausedReason?: string;
  authorizedBy: string;
  initiator: TaskInitiator;
  conversationId?: string;
  totalCount: number;
  enqueuedTaskIds: string[];
  remainingItems: BatchItem[];
  concurrencyLimit: number;
  pricingUpdatedAt?: string;
  sourceFingerprint?: string;
  skipKeyframeGate?: boolean;
  skipKeyframeGateReason?: string;
  createdAt: string;
  updatedAt: string;
}

interface ContinuationsStoreFile {
  version: 1;
  batches: ContinuationBatchRecord[];
  updatedAt: string;
}

interface ReadStoreResult {
  store: ContinuationsStoreFile;
  corrupt: boolean;
  rawBytes?: Buffer;
  readError?: unknown;
}

async function readStoreUnsafe(projectRoot: string): Promise<ReadStoreResult> {
  const filePath = batchContinuationsPath(projectRoot);
  let rawBytes: Buffer;
  try {
    rawBytes = await readFile(filePath);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { store: { version: 1, batches: [], updatedAt: new Date().toISOString() }, corrupt: false };
    }
    console.warn("[batch-continuations] 读取失败，已阻止静默覆盖。", error);
    return {
      store: { version: 1, batches: [], updatedAt: new Date().toISOString() },
      corrupt: true,
      readError: error,
    };
  }
  try {
    const parsed = JSON.parse(rawBytes.toString("utf8")) as Partial<ContinuationsStoreFile>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(parsed.batches)) {
      console.warn("[batch-continuations] 文件结构不合法，已回退为空列表。");
      return {
        store: { version: 1, batches: [], updatedAt: new Date().toISOString() },
        corrupt: true,
        rawBytes,
      };
    }
    const validStatuses = new Set<string>(["active", "paused", "completed", "cancelled"]);
    const validBatches = parsed.batches.filter(
      (item): item is ContinuationBatchRecord =>
        item !== null
        && typeof item === "object"
        && typeof item.batchId === "string"
        && item.batchId.length > 0
        && Array.isArray(item.enqueuedTaskIds)
        && Array.isArray(item.remainingItems)
        && validStatuses.has(item.status),
    );
    const hadInvalidEntries = validBatches.length !== parsed.batches.length;
    if (hadInvalidEntries) {
      console.warn(`[batch-continuations] 检测到 ${parsed.batches.length - validBatches.length} 条非法记录，将在下次写入前备份原文件。`);
    }
    return {
      store: {
        version: 1,
        batches: validBatches,
        updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
      },
      corrupt: hadInvalidEntries,
      ...(hadInvalidEntries ? { rawBytes } : {}),
    };
  } catch (error: unknown) {
    console.warn("[batch-continuations] 解析失败，已回退为空列表。", error);
    return {
      store: { version: 1, batches: [], updatedAt: new Date().toISOString() },
      corrupt: true,
      rawBytes,
    };
  }
}

async function writeStoreUnsafe(projectRoot: string, batches: ContinuationBatchRecord[]): Promise<void> {
  const payload: ContinuationsStoreFile = {
    version: 1,
    batches,
    updatedAt: new Date().toISOString(),
  };
  await atomicWriteFile(batchContinuationsPath(projectRoot), `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: "utf8",
    allowedRoot: projectRoot,
  });
}

export async function listContinuationBatches(projectRoot: string): Promise<ContinuationBatchRecord[]> {
  const { store } = await readStoreUnsafe(projectRoot);
  return structuredClone(store.batches);
}

export async function getContinuationBatch(projectRoot: string, batchId: string): Promise<ContinuationBatchRecord | null> {
  const { store } = await readStoreUnsafe(projectRoot);
  const found = store.batches.find((entry) => entry.batchId === batchId);
  return found === undefined ? null : structuredClone(found);
}

async function backupCorruptStoreIfNeeded(
  projectRoot: string,
  corrupt: boolean,
  rawBytes: Buffer | undefined,
): Promise<void> {
  if (!corrupt || rawBytes === undefined) return;
  const filePath = batchContinuationsPath(projectRoot);
  const backupPath = `${filePath}.corrupt-${Date.now()}.bak`;
  await atomicWriteFile(backupPath, rawBytes, { allowedRoot: projectRoot });
}

export async function upsertContinuationBatch(
  projectRoot: string,
  record: ContinuationBatchRecord,
  options?: { createOnly?: boolean },
): Promise<ContinuationBatchRecord> {
  return withProjectWriteLock(projectRoot, async () => {
    const { store, corrupt, rawBytes, readError } = await readStoreUnsafe(projectRoot);
    if (readError !== undefined) {
      throw readError;
    }
    if (options?.createOnly === true && store.batches.some((entry) => entry.batchId === record.batchId)) {
      throw new Error(`续做批次记录已存在（${record.batchId}），禁止覆盖。`);
    }
    await backupCorruptStoreIfNeeded(projectRoot, corrupt, rawBytes);
    const next = store.batches.filter((entry) => entry.batchId !== record.batchId);
    next.push(structuredClone(record));
    await writeStoreUnsafe(projectRoot, next);
    return structuredClone(record);
  });
}

export async function mutateContinuationBatch(
  projectRoot: string,
  batchId: string,
  updater: (current: ContinuationBatchRecord) => ContinuationBatchRecord,
): Promise<ContinuationBatchRecord | null> {
  return withProjectWriteLock(projectRoot, async () => {
    const { store, corrupt, rawBytes, readError } = await readStoreUnsafe(projectRoot);
    if (readError !== undefined) {
      throw readError;
    }
    const index = store.batches.findIndex((entry) => entry.batchId === batchId);
    if (index < 0) return null;
    await backupCorruptStoreIfNeeded(projectRoot, corrupt, rawBytes);
    const updated = updater(structuredClone(store.batches[index]!));
    updated.updatedAt = new Date().toISOString();
    const next = store.batches.slice();
    next[index] = updated;
    await writeStoreUnsafe(projectRoot, next);
    return structuredClone(updated);
  });
}
