import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { CliUserError } from "./cli-errors.js";

export type ProjectFileLockKind = "project-write" | "review-queue";
export type ProjectFileLockLevel = 1 | 2;

export const PROJECT_WRITE_LOCK_REL_PATH = ".cranefilm/.write.lock";
export const PROJECT_REVIEW_LOCK_REL_PATH = ".cranefilm/.review.lock";

export const PROJECT_FILE_LOCK_LEVEL: Readonly<Record<ProjectFileLockKind, ProjectFileLockLevel>> = {
  "project-write": 1,
  "review-queue": 2
};

const LOCK_FILE_NAME_BY_KIND: Readonly<Record<ProjectFileLockKind, string>> = {
  "project-write": ".write.lock",
  "review-queue": ".review.lock"
};

const LOCK_REL_PATH_BY_KIND: Readonly<Record<ProjectFileLockKind, string>> = {
  "project-write": PROJECT_WRITE_LOCK_REL_PATH,
  "review-queue": PROJECT_REVIEW_LOCK_REL_PATH
};

export const DEFAULT_PROJECT_LOCK_TIMEOUT_MS = 10_000;
export const DEFAULT_PROJECT_LOCK_STALE_MS = 30_000;
export const DEFAULT_PROJECT_LOCK_HEARTBEAT_MS = 5_000;
export const DEFAULT_PROJECT_LOCK_LIVE_PID_STALE_MS = 10 * 60_000;
export const DEFAULT_PROJECT_LOCK_RECOVER_STALE_MS = 5_000;
export const DEFAULT_PROJECT_LOCK_POLL_MS = 25;

export interface ProjectFileLockOptions {
  /** 若 `.cranefilm/` 尚不存在，是否临时创建并在释放后为空时清理（默认 true；纯只读/零写入场景可传 false）。 */
  createAvwIfMissing?: boolean;
  /** 获取锁最长等待时间（毫秒，默认 10_000）。 */
  timeoutMs?: number;
  /** 陈旧锁过期阈值（毫秒，默认 30_000）。 */
  staleMs?: number;
  /** 锁持有期间心跳刷新 mtime 周期（毫秒，默认 5_000；<= 0 时关闭）。 */
  heartbeatMs?: number;
  /** 不带 heartbeatMs 的旧格式活 PID 锁最长容忍陈旧时长（毫秒，默认 10 分钟；用于防止 PID 复用永久死锁同时兼容长耗时旧锁）。 */
  livePidStaleMs?: number;
  /** 争锁轮询间隔（毫秒，默认 25）。 */
  pollMs?: number;
  /** 测试注入用进程存活探测函数。 */
  isPidAlive?: (pid: number) => boolean;
}

export class LockOrderViolationError extends Error {
  readonly code = "lock-order-violation";
  readonly projectRoot: string;
  readonly heldLevels: readonly ProjectFileLockLevel[];
  readonly requestedKind: ProjectFileLockKind;
  readonly requestedLevel: ProjectFileLockLevel;

  constructor(
    projectRoot: string,
    heldLevels: readonly ProjectFileLockLevel[],
    requestedKind: ProjectFileLockKind,
    requestedLevel: ProjectFileLockLevel
  ) {
    super(
      `锁顺序违例：已在项目「${projectRoot}」持有锁级 [${heldLevels.join(", ")}]，禁止反向请求更低层级锁 ${requestedKind}（Level ${requestedLevel}）。请先获取 Level 1 (project-write) 再获取 Level 2 (review-queue)。`
    );
    this.name = "LockOrderViolationError";
    this.projectRoot = projectRoot;
    this.heldLevels = [...heldLevels];
    this.requestedKind = requestedKind;
    this.requestedLevel = requestedLevel;
  }
}

interface ProjectFileLockLease {
  active: boolean;
}

const heldLocksStorage = new AsyncLocalStorage<Map<string, Map<ProjectFileLockLevel, ProjectFileLockLease>>>();
const inProcessQueues = new Map<string, Promise<void>>();

const LOCK_CLEANUP_RETRY_DELAYS_MS = [15, 30, 60, 120, 250] as const;

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isTransientFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EPERM" || code === "EBUSY" || code === "EACCES";
}

async function readFileUtf8WithTransientRetry(filePath: string): Promise<string> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fsp.readFile(filePath, "utf8");
    } catch (error: unknown) {
      if (!isTransientFsError(error) || attempt >= LOCK_CLEANUP_RETRY_DELAYS_MS.length) {
        throw error;
      }
      await delayMs(LOCK_CLEANUP_RETRY_DELAYS_MS[attempt]!);
    }
  }
}

async function unlinkWithTransientRetry(filePath: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fsp.unlink(filePath);
      return;
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") {
        return;
      }
      if (!isTransientFsError(error) || attempt >= LOCK_CLEANUP_RETRY_DELAYS_MS.length) {
        throw error;
      }
      await delayMs(LOCK_CLEANUP_RETRY_DELAYS_MS[attempt]!);
    }
  }
}

function canonicalizeProjectRoot(projectRoot: string): { resolvedRoot: string; key: string } {
  const resolved = path.resolve(projectRoot);
  let canonical = resolved;
  try {
    canonical = realpathSync(resolved);
  } catch {
    canonical = resolved;
  }
  const key = process.platform === "win32" ? canonical.toLowerCase() : canonical;
  return { resolvedRoot: canonical, key };
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

function activeLevelsForProject(
  store: Map<string, Map<ProjectFileLockLevel, ProjectFileLockLease>> | undefined,
  key: string
): ProjectFileLockLevel[] {
  const held = store?.get(key);
  if (!held || held.size === 0) return [];
  const levels: ProjectFileLockLevel[] = [];
  for (const [level, lease] of held.entries()) {
    if (lease.active) {
      levels.push(level);
    }
  }
  return levels.sort((a, b) => a - b);
}

/** 供诊断与测试查询当前异步调用链在指定项目上已持有的锁级列表。 */
export function getHeldProjectFileLockLevels(projectRoot: string): ProjectFileLockLevel[] {
  const { key } = canonicalizeProjectRoot(projectRoot);
  return activeLevelsForProject(heldLocksStorage.getStore(), key);
}

async function withInProcessLevelQueue<T>(
  queueKey: string,
  fn: () => Promise<T>
): Promise<T> {
  const prev = inProcessQueues.get(queueKey) ?? Promise.resolve();
  let releaseCurrent!: () => void;
  const current = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });
  const chained = prev.then(
    () => current,
    () => current
  );
  inProcessQueues.set(queueKey, chained);
  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    releaseCurrent();
    if (inProcessQueues.get(queueKey) === chained) {
      inProcessQueues.delete(queueKey);
    }
  }
}

async function ensureSafeAvwDir(
  resolvedRoot: string,
  createIfMissing: boolean
): Promise<{ exists: boolean; created: boolean; avwDir: string }> {
  const avwDir = path.join(resolvedRoot, ".cranefilm");
  try {
    const stat = await fsp.lstat(avwDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`.cranefilm 必须是普通目录（发现符号链接或非目录：${avwDir}）。`);
    }
    return { exists: true, created: false, avwDir };
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
      throw error;
    }
    if (!createIfMissing) {
      return { exists: false, created: false, avwDir };
    }
    try {
      await fsp.mkdir(avwDir);
      return { exists: true, created: true, avwDir };
    } catch (mkdirError: unknown) {
      const code = (mkdirError as NodeJS.ErrnoException | undefined)?.code;
      if (code === "EEXIST") {
        const stat = await fsp.lstat(avwDir);
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          throw new Error(`.cranefilm 必须是普通目录（发现符号链接或非目录：${avwDir}）。`);
        }
        return { exists: true, created: false, avwDir };
      }
      if (code === "ENOENT") {
        // 项目根目录本身尚不存在，不代为创建项目根目录
        return { exists: false, created: false, avwDir };
      }
      throw mkdirError;
    }
  }
}

async function inspectLockStale(
  lockPath: string,
  staleMs: number,
  heartbeatMs: number,
  livePidStaleMs: number,
  isPidAlive: (pid: number) => boolean
): Promise<"missing" | "alive" | "stale"> {
  let stat;
  try {
    stat = await fsp.lstat(lockPath);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return "missing";
    }
    return "alive";
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`项目文件锁路径异常（符号链接或非文件）：${lockPath}`);
  }
  let raw: string;
  try {
    raw = await fsp.readFile(lockPath, "utf8");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return "missing";
    }
    return "alive";
  }
  const ageMs = Date.now() - stat.mtimeMs;
  try {
    const parsed = JSON.parse(raw) as {
      pid?: unknown;
      host?: unknown;
      hostname?: unknown;
      heartbeatMs?: unknown;
      createdAt?: unknown;
    };
    const holderHost =
      typeof parsed.host === "string"
        ? parsed.host
        : typeof parsed.hostname === "string"
          ? parsed.hostname
          : undefined;
    const sameHost = holderHost === undefined || holderHost === os.hostname();
    if (typeof parsed.pid === "number" && sameHost) {
      if (!isPidAlive(parsed.pid)) {
        return "stale";
      }
      // 带 heartbeatMs 的新锁由持锁进程定时刷新 mtime：若远超心跳周期与 staleMs 仍未刷新，说明原进程已崩溃且 PID 被系统复用。
      if (typeof parsed.heartbeatMs === "number" && parsed.heartbeatMs > 0) {
        const heartbeatStaleCap = Math.max(staleMs, parsed.heartbeatMs * 6);
        if (ageMs > heartbeatStaleCap) {
          return "stale";
        }
        return "alive";
      }
      // 不含 heartbeatMs 的旧格式活 PID 锁（守护 A1-07 120s 活锁不被误抢）：仅在超过 livePidStaleMs（默认 10 分钟）后才回收，杜绝永久死锁。
      if (livePidStaleMs > 0 && ageMs > livePidStaleMs) {
        return "stale";
      }
      return "alive";
    }
    if (ageMs > staleMs) {
      return "stale";
    }
    if (typeof parsed.createdAt === "string") {
      const createdMs = Date.parse(parsed.createdAt);
      const heartbeatGrace = heartbeatMs > 0 ? heartbeatMs * 2 : staleMs;
      if (Number.isFinite(createdMs) && Date.now() - createdMs > staleMs && ageMs > heartbeatGrace) {
        return "stale";
      }
    }
    return "alive";
  } catch {
    return ageMs > 1_000 ? "stale" : "alive";
  }
}

async function tryRecoverStaleLock(
  lockPath: string,
  staleMs: number,
  heartbeatMs: number,
  livePidStaleMs: number,
  isPidAlive: (pid: number) => boolean
): Promise<boolean> {
  const initialState = await inspectLockStale(lockPath, staleMs, heartbeatMs, livePidStaleMs, isPidAlive);
  if (initialState === "missing") {
    return true;
  }
  if (initialState !== "stale") {
    return false;
  }

  // 通过独立恢复子锁串行化陈旧锁回收，并在持子锁后二次核验，杜绝 TOCTOU 误删新活锁
  const recoverLockPath = `${lockPath}.recover`;
  const recoverToken = randomUUID();
  let recoverHandle: fsp.FileHandle | null = null;
  let recoverOpened = false;
  try {
    recoverHandle = await fsp.open(recoverLockPath, "wx", 0o666);
    recoverOpened = true;
    await recoverHandle.writeFile(
      JSON.stringify({ pid: process.pid, host: os.hostname(), token: recoverToken, createdAt: new Date().toISOString() }),
      "utf8"
    );
    await recoverHandle.close();
    recoverHandle = null;
  } catch (error: unknown) {
    if (recoverHandle !== null) {
      await recoverHandle.close().catch(() => undefined);
      recoverHandle = null;
    }
    if (recoverOpened) {
      await unlinkWithTransientRetry(recoverLockPath).catch(() => undefined);
    }
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    const isWinTransient =
      process.platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "EACCES");
    if (code === "EEXIST" || isWinTransient) {
      const recStat = await fsp.lstat(recoverLockPath).catch(() => null);
      if (recStat && (recStat.isSymbolicLink() || !recStat.isFile())) {
        throw new Error(`项目文件恢复锁路径异常（符号链接或非文件）：${recoverLockPath}`);
      }
      if (
        recStat &&
        recStat.isFile() &&
        !recStat.isSymbolicLink() &&
        Date.now() - recStat.mtimeMs > DEFAULT_PROJECT_LOCK_RECOVER_STALE_MS
      ) {
        const parseRecoverMeta = (raw: string | null) => {
          if (raw === null) return null;
          try {
            return JSON.parse(raw) as { pid?: unknown; host?: unknown; token?: unknown; createdAt?: unknown };
          } catch {
            return null;
          }
        };
        const isRecoverMetaActive = (
          meta: { pid?: unknown; host?: unknown; token?: unknown; createdAt?: unknown } | null
        ): boolean => {
          const createdMs = typeof meta?.createdAt === "string" ? Date.parse(meta.createdAt) : Number.NaN;
          if (Number.isFinite(createdMs) && Date.now() - createdMs <= DEFAULT_PROJECT_LOCK_RECOVER_STALE_MS) {
            return true;
          }
          return (
            meta !== null &&
            typeof meta.pid === "number" &&
            meta.pid > 0 &&
            typeof meta.host === "string" &&
            meta.host === os.hostname() &&
            isPidAlive(meta.pid)
          );
        };
        const recParsed = parseRecoverMeta(await readFileUtf8WithTransientRetry(recoverLockPath).catch(() => null));
        if (isRecoverMetaActive(recParsed)) {
          return false;
        }
        // 先改名到唯一墓碑再二次核验 mtime / createdAt / token / 存活状态；
        // 若恢复失败（并发 EEXIST 或文件系统不支持硬链接），绝不静默丢弃仍有效的墓碑。
        const recoverTombstone = `${recoverLockPath}.stale.${process.pid}.${randomUUID()}`;
        try {
          await fsp.rename(recoverLockPath, recoverTombstone);
        } catch {
          return false;
        }
        const tombStat = await fsp.lstat(recoverTombstone).catch(() => null);
        const tombParsed = parseRecoverMeta(await readFileUtf8WithTransientRetry(recoverTombstone).catch(() => null));
        const tombTokenChanged =
          typeof recParsed?.token === "string" &&
          recParsed.token.length > 0 &&
          tombParsed?.token !== recParsed.token;
        const tombFresh =
          tombTokenChanged ||
          isRecoverMetaActive(tombParsed) ||
          (tombStat !== null &&
            tombStat.isFile() &&
            !tombStat.isSymbolicLink() &&
            Date.now() - tombStat.mtimeMs <= DEFAULT_PROJECT_LOCK_RECOVER_STALE_MS);
        if (tombFresh) {
          try {
            await fsp.link(recoverTombstone, recoverLockPath);
          } catch (linkError: unknown) {
            const linkCode = (linkError as NodeJS.ErrnoException | undefined)?.code;
            if (
              linkCode === "ENOTSUP" ||
              linkCode === "EPERM" ||
              linkCode === "EXDEV" ||
              linkCode === "ENOSYS" ||
              linkCode === "EMLINK"
            ) {
              const occupied = await fsp.lstat(recoverLockPath).catch((err: unknown) => {
                if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
                return "error" as const;
              });
              if (occupied === null) {
                try {
                  await fsp.rename(recoverTombstone, recoverLockPath);
                } catch {
                  // 放回失败则保留墓碑，避免抹除有效持有者的锁记录
                }
              }
            }
            return false;
          }
          await unlinkWithTransientRetry(recoverTombstone).catch(() => undefined);
          return false;
        }
        await unlinkWithTransientRetry(recoverTombstone).catch(() => undefined);
      }
      return false;
    }
    throw error;
  }

  try {
    const confirmedState = await inspectLockStale(lockPath, staleMs, heartbeatMs, livePidStaleMs, isPidAlive);
    if (confirmedState === "missing") {
      return true;
    }
    if (confirmedState !== "stale") {
      return false;
    }
    const tombstone = `${lockPath}.stale.${process.pid}.${randomUUID()}`;
    try {
      await fsp.rename(lockPath, tombstone);
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") {
        return true;
      }
      if (code === "EPERM" || code === "EBUSY" || code === "EACCES") {
        return false;
      }
      throw error;
    }
    await unlinkWithTransientRetry(tombstone).catch(() => undefined);
    return true;
  } finally {
    try {
      const raw = await readFileUtf8WithTransientRetry(recoverLockPath);
      const parsed = JSON.parse(raw) as { token?: unknown };
      if (parsed.token === recoverToken) {
        await unlinkWithTransientRetry(recoverLockPath).catch(() => undefined);
      }
    } catch {
      // 子锁已清理或不可读
    }
  }
}

function buildNextHeldMap(
  currentMap: Map<string, Map<ProjectFileLockLevel, ProjectFileLockLease>> | undefined,
  key: string,
  level: ProjectFileLockLevel,
  lease: ProjectFileLockLease
): Map<string, Map<ProjectFileLockLevel, ProjectFileLockLease>> {
  const nextMap = new Map<string, Map<ProjectFileLockLevel, ProjectFileLockLease>>();
  if (currentMap) {
    for (const [entryKey, levels] of currentMap.entries()) {
      const activeEntries = new Map<ProjectFileLockLevel, ProjectFileLockLease>();
      for (const [heldLevel, heldLease] of levels.entries()) {
        if (heldLease.active) {
          activeEntries.set(heldLevel, heldLease);
        }
      }
      if (activeEntries.size > 0) {
        nextMap.set(entryKey, activeEntries);
      }
    }
  }
  const existingForProject = nextMap.get(key) ?? new Map<ProjectFileLockLevel, ProjectFileLockLease>();
  existingForProject.set(level, lease);
  nextMap.set(key, existingForProject);
  return nextMap;
}

/**
 * 跨进程两级全序项目文件锁：
 * - Level 1 (`"project-write"`): `<projectRoot>/.cranefilm/.write.lock`
 * - Level 2 (`"review-queue"`):  `<projectRoot>/.cranefilm/.review.lock`
 *
 * 规则：
 * 1. 同一异步调用链在同项目已持有同级锁 → 直接重入；
 * 2. 已持有 Level 2（且未持有 Level 1）却请求 Level 1 → 立即抛出 `LockOrderViolationError`；
 * 3. 允许 Level 1 → Level 2 嵌套获取，彻底根治 CLI 与桌面端的 AB-BA 死锁；
 * 4. 不对锁文件附加多余 `fsync`，支持 Windows `EPERM`/`EEXIST` 短退避与 30 秒陈旧锁回收；
 * 5. `finally` 必关闭句柄并 `unlink` 锁文件；若 `.cranefilm/` 由本次临时创建且释放后为空则清理空目录。
 */
export async function withProjectFileLock<T>(
  projectRoot: string,
  kind: ProjectFileLockKind,
  fn: () => Promise<T>,
  options: ProjectFileLockOptions = {}
): Promise<T> {
  const resolvedInputRoot = path.resolve(projectRoot);
  const inputRootStat = await fsp.lstat(resolvedInputRoot).catch((error: unknown) => {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      return null;
    }
    throw error;
  });
  if (inputRootStat !== null) {
    if (inputRootStat.isSymbolicLink()) {
      throw new CliUserError(`Project root must be a non-symlink directory: ${resolvedInputRoot}`);
    }
    if (!inputRootStat.isDirectory()) {
      throw new CliUserError(`Project root must be a directory: ${resolvedInputRoot}`);
    }
  }

  const level = PROJECT_FILE_LOCK_LEVEL[kind];
  const { resolvedRoot, key } = canonicalizeProjectRoot(resolvedInputRoot);
  const currentMap = heldLocksStorage.getStore();
  const heldLevels = activeLevelsForProject(currentMap, key);

  if (heldLevels.includes(level)) {
    return fn();
  }
  if (level === 1 && heldLevels.includes(2)) {
    throw new LockOrderViolationError(resolvedRoot, heldLevels, kind, level);
  }

  const createAvwIfMissing = options.createAvwIfMissing ?? true;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROJECT_LOCK_TIMEOUT_MS;
  const staleMs = options.staleMs ?? DEFAULT_PROJECT_LOCK_STALE_MS;
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_PROJECT_LOCK_HEARTBEAT_MS;
  const livePidStaleMs = options.livePidStaleMs ?? DEFAULT_PROJECT_LOCK_LIVE_PID_STALE_MS;
  const pollMs = options.pollMs ?? DEFAULT_PROJECT_LOCK_POLL_MS;
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const queueKey = `${key}#L${level}`;

  return withInProcessLevelQueue(queueKey, async () => {
    const runWithActiveLease = async (): Promise<T> => {
      const lease: ProjectFileLockLease = { active: true };
      const nextMap = buildNextHeldMap(currentMap, key, level, lease);
      try {
        return await heldLocksStorage.run(nextMap, fn);
      } finally {
        lease.active = false;
      }
    };
    const avwState = await ensureSafeAvwDir(resolvedRoot, createAvwIfMissing);
    if (!avwState.exists) {
      return await runWithActiveLease();
    }

    const lockPath = path.join(avwState.avwDir, LOCK_FILE_NAME_BY_KIND[kind]);
    const lockRelPath = LOCK_REL_PATH_BY_KIND[kind];
    const token = randomUUID();
    const deadline = Date.now() + timeoutMs;
    let createdAvwDir = avwState.created;
    let acquired = false;

    const cleanupEmptyAvwIfCreated = async (): Promise<void> => {
      if (!createdAvwDir) return;
      try {
        const remaining = await fsp.readdir(avwState.avwDir);
        if (remaining.length === 0) {
          await fsp.rmdir(avwState.avwDir).catch(() => undefined);
        }
      } catch {
        // 忽略目录已被清理或非空情况
      }
    };

    try {
      while (!acquired) {
        let handle: fsp.FileHandle | null = null;
        let opened = false;
        try {
          handle = await fsp.open(lockPath, "wx", 0o666);
          opened = true;
          const host = os.hostname();
          const payload = JSON.stringify({
            pid: process.pid,
            host,
            hostname: host,
            token,
            level,
            kind,
            heartbeatMs,
            createdAt: new Date().toISOString()
          });
          await handle.writeFile(payload, "utf8");
          await handle.close();
          handle = null;
          acquired = true;
        } catch (error: unknown) {
          if (handle !== null) {
            await handle.close().catch(() => undefined);
            handle = null;
          }
          if (opened) {
            await unlinkWithTransientRetry(lockPath).catch(() => undefined);
          }
          const code = (error as NodeJS.ErrnoException | undefined)?.code;
          if (code === "ENOENT" && createAvwIfMissing) {
            const retried = await ensureSafeAvwDir(resolvedRoot, true);
            if (retried.exists) {
              createdAvwDir = createdAvwDir || retried.created;
              continue;
            }
            return await runWithActiveLease();
          } else if (code === "ENOENT" && !createAvwIfMissing) {
            const rechecked = await ensureSafeAvwDir(resolvedRoot, false);
            if (!rechecked.exists) {
              return await runWithActiveLease();
            }
            if (Date.now() >= deadline) {
              throw error;
            }
            await delayMs(pollMs);
            continue;
          }
          const isWinTransient =
            process.platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "EACCES");
          if (code !== "EEXIST" && !isWinTransient) {
            throw error;
          }
          if (code === "EEXIST") {
            const recovered = await tryRecoverStaleLock(lockPath, staleMs, heartbeatMs, livePidStaleMs, isPidAlive);
            if (recovered) {
              continue;
            }
          }
          if (Date.now() >= deadline) {
            throw new Error(`等待跨进程项目文件锁超时（${lockRelPath}），请确认没有其他进程占用后重试。`);
          }
          await delayMs(pollMs);
        }
      }

      let released = false;
      let heartbeatPromise: Promise<void> | null = null;
      const runHeartbeatTick = async (): Promise<void> => {
        try {
          const raw = await fsp.readFile(lockPath, "utf8");
          const parsed = JSON.parse(raw) as { token?: unknown };
          if (parsed.token === token && !released) {
            const now = new Date();
            await fsp.utimes(lockPath, now, now);
          }
        } catch {
          // 心跳刷新失败不影响主流程
        }
      };
      const heartbeatTimer =
        heartbeatMs > 0
          ? setInterval(() => {
              if (released || heartbeatPromise !== null) return;
              const currentTick = runHeartbeatTick().finally(() => {
                if (heartbeatPromise === currentTick) {
                  heartbeatPromise = null;
                }
              });
              heartbeatPromise = currentTick;
            }, heartbeatMs)
          : null;
      heartbeatTimer?.unref?.();

      try {
        return await runWithActiveLease();
      } finally {
        released = true;
        if (heartbeatTimer !== null) {
          clearInterval(heartbeatTimer);
        }
        const pendingHeartbeat = heartbeatPromise as Promise<void> | null;
        if (pendingHeartbeat !== null) {
          await pendingHeartbeat.catch(() => undefined);
        }
        try {
          const raw = await readFileUtf8WithTransientRetry(lockPath);
          const parsed = JSON.parse(raw) as { token?: unknown };
          if (parsed.token === token) {
            await unlinkWithTransientRetry(lockPath).catch(() => undefined);
          }
        } catch {
          // 若锁文件已被外部清理或不可读，不二次覆盖
        }
      }
    } finally {
      await cleanupEmptyAvwIfCreated();
    }
  });
}
