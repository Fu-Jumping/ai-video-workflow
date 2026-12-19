import path from "node:path";
import { realpathSync } from "node:fs";

// 同进程、同项目的持久化读改写串行；锁内必须重新读取，不持有锁外记录作写入依据。
const tails = new Map<string, Promise<unknown>>();
export function withProjectWriteLock<T>(projectRoot: string, operation: () => Promise<T>): Promise<T> {
  let canonicalRoot: string;
  try { canonicalRoot = realpathSync(projectRoot); } catch { canonicalRoot = path.resolve(projectRoot); }
  const key = process.platform === "win32" ? canonicalRoot.toLowerCase() : canonicalRoot;
  const next = (tails.get(key) ?? Promise.resolve()).then(operation, operation);
  const settled = next.catch(() => undefined);
  tails.set(key, settled);
  void settled.finally(() => { if (tails.get(key) === settled) tails.delete(key); });
  return next;
}
