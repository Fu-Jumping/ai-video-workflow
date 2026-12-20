import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { realpathSync } from "node:fs";

// 同进程、同项目的持久化读改写串行（基于 AsyncLocalStorage 支持同调用链重入，防锁内调用存储层自死锁）；锁内必须重新读取。
const tails = new Map<string, Promise<unknown>>();
const activeLocks = new AsyncLocalStorage<ReadonlySet<string>>();

export function withProjectWriteLock<T>(projectRoot: string, operation: () => Promise<T>): Promise<T> {
  let canonicalRoot: string;
  try { canonicalRoot = realpathSync(projectRoot); } catch { canonicalRoot = path.resolve(projectRoot); }
  const key = process.platform === "win32" ? canonicalRoot.toLowerCase() : canonicalRoot;
  const held = activeLocks.getStore();
  if (held?.has(key)) {
    return operation();
  }
  const runWithKey = (): Promise<T> => {
    const nextHeld = new Set(held ?? []);
    nextHeld.add(key);
    return activeLocks.run(nextHeld, operation);
  };
  const next = (tails.get(key) ?? Promise.resolve()).then(runWithKey, runWithKey);
  const settled = next.catch(() => undefined);
  tails.set(key, settled);
  void settled.finally(() => { if (tails.get(key) === settled) tails.delete(key); });
  return next;
}
