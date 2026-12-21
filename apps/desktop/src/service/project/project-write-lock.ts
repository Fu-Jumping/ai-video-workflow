import { AsyncLocalStorage } from "node:async_hooks";
import { realpathSync } from "node:fs";
import path from "node:path";

import { withProjectFileLock } from "ai-video-workflow/lib/project-file-lock";

export const DEFAULT_INTERNAL_WRITE_GRACE_MS = 300;

// 同进程、同项目的持久化读改写串行（基于 AsyncLocalStorage 支持同调用链重入，防锁内调用存储层自死锁）；
// 保持进程内 FIFO 排队的前提下，内层接入跨进程 Level 1 写锁（.avw/.write.lock），
// 并同步维护自写抑制计数与释放后 300ms 宽限期，通知文件监听模块忽略桌面端自己触发的变更事件。
const tails = new Map<string, Promise<unknown>>();
const activeLocks = new AsyncLocalStorage<ReadonlySet<string>>();
const activeInternalWrites = new Map<string, number>();
const internalWriteSuppressUntil = new Map<string, number>();

function canonicalProjectLockKey(projectRoot: string): { canonicalRoot: string; key: string } {
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(projectRoot);
  } catch {
    canonicalRoot = path.resolve(projectRoot);
  }
  const key = process.platform === "win32" ? canonicalRoot.toLowerCase() : canonicalRoot;
  return { canonicalRoot, key };
}

/** 判定当前是否处于桌面端自写锁期间或锁释放后 300ms 宽限期（供 project-watcher 抑制自写回环）。 */
export function isInternalProjectWriteActive(projectRoot: string, nowMs = Date.now()): boolean {
  const { key } = canonicalProjectLockKey(projectRoot);
  if ((activeInternalWrites.get(key) ?? 0) > 0) {
    return true;
  }
  const until = internalWriteSuppressUntil.get(key);
  if (until === undefined) return false;
  if (nowMs < until) return true;
  internalWriteSuppressUntil.delete(key);
  return false;
}

/** 查询当前项目活跃的内部写锁计数（诊断与测试用）。 */
export function getActiveInternalWriteCount(projectRoot: string): number {
  const { key } = canonicalProjectLockKey(projectRoot);
  return activeInternalWrites.get(key) ?? 0;
}

/** 测试或清理用：重置指定项目的自写抑制宽限期（仅影响抑制窗口，不影响锁状态）。 */
export function clearInternalWriteSuppressionGrace(projectRoot: string): void {
  const { key } = canonicalProjectLockKey(projectRoot);
  internalWriteSuppressUntil.delete(key);
}

function beginInternalWrite(key: string): void {
  activeInternalWrites.set(key, (activeInternalWrites.get(key) ?? 0) + 1);
}

function endInternalWrite(key: string, graceMs = DEFAULT_INTERNAL_WRITE_GRACE_MS): void {
  const nextCount = (activeInternalWrites.get(key) ?? 1) - 1;
  if (nextCount <= 0) {
    activeInternalWrites.delete(key);
    if (graceMs > 0) {
      internalWriteSuppressUntil.set(key, Date.now() + graceMs);
    }
  } else {
    activeInternalWrites.set(key, nextCount);
  }
}

export function withProjectWriteLock<T>(projectRoot: string, operation: () => Promise<T>): Promise<T> {
  const { canonicalRoot, key } = canonicalProjectLockKey(projectRoot);
  const held = activeLocks.getStore();
  if (held?.has(key)) {
    return operation();
  }
  const runWithKey = (): Promise<T> => {
    const nextHeld = new Set(held ?? []);
    nextHeld.add(key);
    return withProjectFileLock(canonicalRoot, "project-write", async () => {
      beginInternalWrite(key);
      try {
        return await activeLocks.run(nextHeld, operation);
      } finally {
        endInternalWrite(key);
      }
    });
  };
  const next = (tails.get(key) ?? Promise.resolve()).then(runWithKey, runWithKey);
  const settled = next.catch(() => undefined);
  tails.set(key, settled);
  void settled.finally(() => {
    if (tails.get(key) === settled) tails.delete(key);
  });
  return next;
}
