import { AsyncLocalStorage } from "node:async_hooks";
import { realpathSync } from "node:fs";
import path from "node:path";

import { withProjectFileLock } from "cranefilm/lib/project-file-lock";

export const DEFAULT_INTERNAL_WRITE_GRACE_MS = 300;

export interface ProjectWriteLockOptions {
  /**
   * 可选的路径/目录前缀抑制范围（相对项目根 POSIX 路径，如 `[".cranefilm/proposals/"]`）。
   * 指定后仅抑制对应路径及原子写盘精确记录的目标文件，不吞掉无关文件的并发外部修改。
   */
  scopePrefixes?: readonly string[];
}

interface ProjectWriteLockLease {
  active: boolean;
}

const CASE_INSENSITIVE_FS = process.platform === "win32" || process.platform === "darwin";
const REVIEW_QUEUE_DIR = ".cranefilm/review-queue";
const REVIEW_QUEUE_PREFIX = `${REVIEW_QUEUE_DIR}/`;

// 同进程、同项目的持久化读改写串行（基于 AsyncLocalStorage + 可撤销租约支持同调用链重入，防锁内调用存储层自死锁，
// 且逃逸定时器/未 await 异步回调在锁释放后绝不复用失效租约）；
// 保持进程内 FIFO 排队的前提下，内层接入跨进程 Level 1 写锁（.cranefilm/.write.lock），
// 并维护混合按路径/前缀粒度的自写抑制计数与释放后 300ms 宽限期，通知文件监听模块忽略桌面端自写回声。
const tails = new Map<string, Promise<unknown>>();
const activeLocks = new AsyncLocalStorage<ReadonlyMap<string, ProjectWriteLockLease>>();
const activeInternalWrites = new Map<string, number>();
const unscopedInternalWriteCounts = new Map<string, number>();
const unscopedSuppressUntil = new Map<string, number>();
const scopedInternalWriteCounts = new Map<string, Map<string, number>>();
const scopedSuppressUntil = new Map<string, Map<string, number>>();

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

function normalizeScopeRelPath(canonicalRoot: string, rawRoot: string, relOrAbsPath: string): string | null {
  const trimmed = relOrAbsPath.trim();
  if (trimmed.length === 0 || trimmed.includes("\0")) return null;

  let rel: string;
  if (path.isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/u.test(trimmed)) {
    const resolvedTarget = path.resolve(trimmed);
    const fromCanonical = path.relative(canonicalRoot, resolvedTarget);
    if (
      fromCanonical.length > 0 &&
      fromCanonical !== ".." &&
      !fromCanonical.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(fromCanonical)
    ) {
      rel = fromCanonical;
    } else {
      const resolvedRawRoot = path.resolve(rawRoot);
      const fromRaw = path.relative(resolvedRawRoot, resolvedTarget);
      if (
        fromRaw.length > 0 &&
        fromRaw !== ".." &&
        !fromRaw.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(fromRaw)
      ) {
        rel = fromRaw;
      } else {
        return null;
      }
    }
  } else {
    rel = trimmed;
  }

  const trailingSlash = rel.endsWith("/") || rel.endsWith("\\");
  const normalized = rel
    .replace(/\\/gu, "/")
    .replace(/^\.\/+/u, "")
    .replace(/\/+/gu, "/")
    .replace(/\/+$/u, "");
  if (normalized.length === 0) return null;
  const segments = normalized.split("/");
  if (segments.some((seg) => seg.length === 0 || seg === "." || seg === "..")) {
    return null;
  }
  const withTrailing = trailingSlash ? `${normalized}/` : normalized;
  return CASE_INSENSITIVE_FS ? withTrailing.toLowerCase() : withTrailing;
}

function scopeEntryMatches(scope: string, normalizedRelPath: string): boolean {
  if (scope.endsWith("/")) {
    return normalizedRelPath.startsWith(scope);
  }
  return normalizedRelPath === scope || normalizedRelPath.startsWith(`${scope}/`);
}

function normalizeScopeList(
  canonicalRoot: string,
  rawRoot: string,
  scopePrefixes?: readonly string[],
): string[] {
  if (!scopePrefixes || scopePrefixes.length === 0) return [];
  const unique = new Set<string>();
  for (const prefix of scopePrefixes) {
    const normalized = normalizeScopeRelPath(canonicalRoot, rawRoot, prefix);
    if (normalized !== null) {
      unique.add(normalized);
    }
  }
  return [...unique];
}

function stampScopedGrace(key: string, scope: string, graceMs: number): void {
  if (graceMs <= 0) return;
  let perProject = scopedSuppressUntil.get(key);
  if (perProject === undefined) {
    perProject = new Map<string, number>();
    scopedSuppressUntil.set(key, perProject);
  }
  const nowMs = Date.now();
  const nextUntil = nowMs + graceMs;
  const prevUntil = perProject.get(scope) ?? 0;
  perProject.set(scope, Math.max(prevUntil, nextUntil));
  if (perProject.size > 64) {
    for (const [entryScope, until] of perProject.entries()) {
      if (until <= nowMs) {
        perProject.delete(entryScope);
      }
    }
  }
}

/**
 * 记录一次桌面端原子写入的目标路径，使文件监听在宽限期内仅抑制该路径的自写回声。
 */
export function recordInternalProjectWritePath(
  projectRoot: string,
  relOrAbsPath: string,
  graceMs = DEFAULT_INTERNAL_WRITE_GRACE_MS,
): void {
  if (graceMs <= 0) return;
  const { canonicalRoot, key } = canonicalProjectLockKey(projectRoot);
  const scope = normalizeScopeRelPath(canonicalRoot, projectRoot, relOrAbsPath);
  if (scope === null) return;
  stampScopedGrace(key, scope, graceMs);
}

/**
 * 判定指定项目相对路径当前是否处于桌面端自写抑制窗口内（供 project-watcher 按路径过滤自写回环）。
 * - 命中活跃按路径/前缀写锁或路径级宽限期时返回 true；
 * - 未命中显式路径范围时，绝不因无关的全项目写锁吞掉外部推送的 `.cranefilm/review-queue/` 事件；
 * - 其他路径在调用方未提供 `scopePrefixes` 时回退到全项目写锁及宽限期判定，保持兼容。
 */
export function isInternalProjectWriteSuppressed(
  projectRoot: string,
  relPath: string,
  nowMs = Date.now(),
): boolean {
  const { canonicalRoot, key } = canonicalProjectLockKey(projectRoot);
  const normalizedRel = normalizeScopeRelPath(canonicalRoot, projectRoot, relPath);
  if (normalizedRel === null) return false;

  const activeScoped = scopedInternalWriteCounts.get(key);
  if (activeScoped !== undefined) {
    for (const [scope, count] of activeScoped.entries()) {
      if (count > 0 && scopeEntryMatches(scope, normalizedRel)) {
        return true;
      }
    }
  }

  const graceScoped = scopedSuppressUntil.get(key);
  if (graceScoped !== undefined) {
    let matched = false;
    for (const [scope, until] of graceScoped.entries()) {
      if (nowMs >= until) {
        graceScoped.delete(scope);
      } else if (scopeEntryMatches(scope, normalizedRel)) {
        matched = true;
      }
    }
    if (graceScoped.size === 0) {
      scopedSuppressUntil.delete(key);
    }
    if (matched) return true;
  }

  if (normalizedRel === REVIEW_QUEUE_DIR || normalizedRel.startsWith(REVIEW_QUEUE_PREFIX)) {
    return false;
  }

  if ((unscopedInternalWriteCounts.get(key) ?? 0) > 0) {
    return true;
  }
  const unscopedUntil = unscopedSuppressUntil.get(key);
  if (unscopedUntil === undefined) return false;
  if (nowMs < unscopedUntil) return true;
  unscopedSuppressUntil.delete(key);
  return false;
}

/** 判定当前是否处于桌面端自写锁期间或锁释放后 300ms 宽限期（诊断与兼容判定）。 */
export function isInternalProjectWriteActive(projectRoot: string, nowMs = Date.now()): boolean {
  const { key } = canonicalProjectLockKey(projectRoot);
  if ((activeInternalWrites.get(key) ?? 0) > 0) {
    return true;
  }
  const until = unscopedSuppressUntil.get(key);
  if (until !== undefined) {
    if (nowMs < until) return true;
    unscopedSuppressUntil.delete(key);
  }
  const graceScoped = scopedSuppressUntil.get(key);
  if (graceScoped !== undefined) {
    let hasActiveGrace = false;
    for (const [scope, entryUntil] of graceScoped.entries()) {
      if (nowMs >= entryUntil) {
        graceScoped.delete(scope);
      } else {
        hasActiveGrace = true;
      }
    }
    if (graceScoped.size === 0) {
      scopedSuppressUntil.delete(key);
    }
    if (hasActiveGrace) return true;
  }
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
  unscopedSuppressUntil.delete(key);
  scopedSuppressUntil.delete(key);
}

function beginScopeSuppression(key: string, scopes: readonly string[]): void {
  if (scopes.length === 0) {
    unscopedInternalWriteCounts.set(key, (unscopedInternalWriteCounts.get(key) ?? 0) + 1);
    return;
  }
  let perProject = scopedInternalWriteCounts.get(key);
  if (perProject === undefined) {
    perProject = new Map<string, number>();
    scopedInternalWriteCounts.set(key, perProject);
  }
  for (const scope of scopes) {
    perProject.set(scope, (perProject.get(scope) ?? 0) + 1);
  }
}

function endScopeSuppression(
  key: string,
  scopes: readonly string[],
  graceMs = DEFAULT_INTERNAL_WRITE_GRACE_MS,
): void {
  if (scopes.length === 0) {
    const nextUnscoped = (unscopedInternalWriteCounts.get(key) ?? 1) - 1;
    if (nextUnscoped <= 0) {
      unscopedInternalWriteCounts.delete(key);
      if (graceMs > 0) {
        unscopedSuppressUntil.set(key, Math.max(unscopedSuppressUntil.get(key) ?? 0, Date.now() + graceMs));
      }
    } else {
      unscopedInternalWriteCounts.set(key, nextUnscoped);
    }
    return;
  }
  const perProject = scopedInternalWriteCounts.get(key);
  for (const scope of scopes) {
    if (perProject !== undefined) {
      const nextCount = (perProject.get(scope) ?? 1) - 1;
      if (nextCount <= 0) {
        perProject.delete(scope);
      } else {
        perProject.set(scope, nextCount);
      }
    }
    stampScopedGrace(key, scope, graceMs);
  }
  if (perProject !== undefined && perProject.size === 0) {
    scopedInternalWriteCounts.delete(key);
  }
}

function beginInternalWrite(key: string, scopes: readonly string[]): void {
  activeInternalWrites.set(key, (activeInternalWrites.get(key) ?? 0) + 1);
  beginScopeSuppression(key, scopes);
}

function endInternalWrite(
  key: string,
  scopes: readonly string[],
  graceMs = DEFAULT_INTERNAL_WRITE_GRACE_MS,
): void {
  const nextCount = (activeInternalWrites.get(key) ?? 1) - 1;
  if (nextCount <= 0) {
    activeInternalWrites.delete(key);
  } else {
    activeInternalWrites.set(key, nextCount);
  }
  endScopeSuppression(key, scopes, graceMs);
}

export function withProjectWriteLock<T>(
  projectRoot: string,
  operation: () => Promise<T>,
  options?: ProjectWriteLockOptions,
): Promise<T> {
  const { canonicalRoot, key } = canonicalProjectLockKey(projectRoot);
  const scopes = normalizeScopeList(canonicalRoot, projectRoot, options?.scopePrefixes);
  const held = activeLocks.getStore();
  if (held?.get(key)?.active === true) {
    if (scopes.length > 0 || (unscopedInternalWriteCounts.get(key) ?? 0) === 0) {
      beginScopeSuppression(key, scopes);
      return Promise.resolve()
        .then(operation)
        .finally(() => {
          endScopeSuppression(key, scopes);
        });
    }
    return operation();
  }
  const runWithKey = (): Promise<T> => {
    const lease: ProjectWriteLockLease = { active: true };
    const nextHeld = new Map<string, ProjectWriteLockLease>();
    if (held !== undefined) {
      for (const [heldKey, heldLease] of held.entries()) {
        if (heldLease.active) {
          nextHeld.set(heldKey, heldLease);
        }
      }
    }
    nextHeld.set(key, lease);
    return withProjectFileLock(canonicalRoot, "project-write", async () => {
      beginInternalWrite(key, scopes);
      try {
        return await activeLocks.run(nextHeld, operation);
      } finally {
        lease.active = false;
        endInternalWrite(key, scopes);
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
