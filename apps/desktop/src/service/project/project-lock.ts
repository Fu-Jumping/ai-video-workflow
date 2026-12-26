import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { open, readdir, readFile, rename, rm, rmdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { z } from "zod";

import { avwDirPath, projectLockPath } from "../persist/avw-paths.js";
import { atomicWriteFile } from "./atomic-write.js";

export const DEFAULT_PROJECT_LOCK_HEARTBEAT_MS = 10_000;
export const DEFAULT_PROJECT_LOCK_STALE_MS = 30_000;

export const projectLockRecordSchema = z
  .object({
    schemaVersion: z.literal(1),
    pid: z.number().int().positive(),
    hostname: z.string().min(1),
    instanceId: z.string().min(1),
    startedAt: z.string().min(1),
    heartbeatAt: z.string().min(1),
  })
  .strict();

export type ProjectLockRecord = z.infer<typeof projectLockRecordSchema>;

export interface AcquireProjectLockOptions {
  takeoverStaleLock?: boolean;
  heartbeatMs?: number;
  staleMs?: number;
  isPidAlive?: (pid: number) => boolean;
  now?: () => number;
  pid?: number;
  hostname?: string;
  instanceId?: string;
  /** 当心跳或唤醒检测发现锁文件已被外部删除或被其他窗口接管时触发一次。 */
  onLockLost?: (holder: ProjectLockRecord | null) => void;
}

export interface ProjectLockHandle {
  readonly lockPath: string;
  readonly record: ProjectLockRecord;
  /** 锁是否已被检测到丢失（被删除或被其他窗口接管）。 */
  readonly lost: boolean;
  /** 测试与调试辅助：立即续写一次心跳（仅当锁仍属自己；发现丢锁时置 lost=true 并触发 onLockLost）。 */
  refreshHeartbeat(): Promise<void>;
  /** 仅当锁仍属于自己 instanceId 时移除；若 .cranefilm 目录变空则一并清理。 */
  release(): Promise<void>;
}

export type AcquireProjectLockResult =
  | { ok: true; handle: ProjectLockHandle }
  | { ok: false; status: "active-lock" | "stale-lock"; holder: ProjectLockRecord | null };

const processQueues = new Map<string, Promise<unknown>>();

function withProcessQueue<T>(projectRoot: string, task: () => Promise<T>): Promise<T> {
  let key: string;
  try {
    key = realpathSync(projectRoot);
  } catch {
    key = path.resolve(projectRoot);
  }
  const norm = process.platform === "win32" ? key.toLowerCase() : key;
  const prev = processQueues.get(norm) ?? Promise.resolve();
  const next = prev.then(task, task);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  processQueues.set(norm, settled);
  return next.finally(() => {
    if (processQueues.get(norm) === settled) {
      processQueues.delete(norm);
    }
  });
}

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

const TRANSIENT_LOCK_RETRY_DELAYS_MS = [15, 30, 60, 120, 250] as const;

function isTransientFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EPERM" || code === "EBUSY" || code === "EACCES";
}

async function renameWithTransientRetry(source: string, target: string): Promise<boolean> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(source, target);
      return true;
    } catch (error: unknown) {
      if (!isTransientFsError(error) || attempt >= TRANSIENT_LOCK_RETRY_DELAYS_MS.length) {
        return false;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, TRANSIENT_LOCK_RETRY_DELAYS_MS[attempt]!));
    }
  }
}

async function readFileWithTransientRetry(lockFilePath: string): Promise<string | null> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await readFile(lockFilePath, "utf8");
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        return null;
      }
      if (!isTransientFsError(error) || attempt >= TRANSIENT_LOCK_RETRY_DELAYS_MS.length) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, TRANSIENT_LOCK_RETRY_DELAYS_MS[attempt]!));
    }
  }
}

async function readExistingLock(lockFilePath: string): Promise<{
  exists: boolean;
  record: ProjectLockRecord | null;
}> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const raw = await readFileWithTransientRetry(lockFilePath);
    if (raw === null) {
      return { exists: false, record: null };
    }
    if (raw.trim().length > 0) {
      try {
        const parsed = projectLockRecordSchema.safeParse(JSON.parse(raw));
        return { exists: true, record: parsed.success ? parsed.data : null };
      } catch {
        // 可能并发刚写一半，短等一次再判定坏文件
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  return { exists: true, record: null };
}

function isLockActive(
  holder: ProjectLockRecord | null,
  currentHost: string,
  nowMs: number,
  staleMs: number,
  isPidAlive: (pid: number) => boolean,
): boolean {
  if (holder === null) return false;
  const heartbeatTime = Date.parse(holder.heartbeatAt);
  if (!Number.isFinite(heartbeatTime)) return false;
  const ageMs = nowMs - heartbeatTime;
  if (ageMs > staleMs) return false;
  if (holder.hostname === currentHost && !isPidAlive(holder.pid)) {
    return false;
  }
  return true;
}

async function writeExclusiveNewLock(lockFilePath: string, payload: ProjectLockRecord): Promise<boolean> {
  const { mkdir } = await import("node:fs/promises");
  await mkdir(path.dirname(lockFilePath), { recursive: true });
  let handle = null;
  let created = false;
  try {
    handle = await open(lockFilePath, "wx", 0o666);
    created = true;
    const buffer = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, "utf8");
    let offset = 0;
    while (offset < buffer.length) {
      const res = await handle.write(buffer, offset, buffer.length - offset);
      offset += res.bytesWritten;
    }
    await handle.sync();
    await handle.close();
    handle = null;
    return true;
  } catch (error: unknown) {
    if (handle !== null) {
      await handle.close().catch(() => undefined);
    }
    if (created) {
      await rm(lockFilePath, { force: true }).catch(() => undefined);
    }
    if ((error as NodeJS.ErrnoException | undefined)?.code === "EEXIST") {
      return false;
    }
    throw error;
  }
}

async function cleanupAvwDirIfEmpty(avwDir: string): Promise<void> {
  try {
    const entries = await readdir(avwDir);
    if (entries.length === 0) {
      await rmdir(avwDir).catch(() => undefined);
    }
  } catch {
    // 忽略目录不存在或非空情况
  }
}

/**
 * 尝试获取项目级互斥锁 `<projectRoot>/.cranefilm/project.lock`。
 * 仅应在 `openProject` 只读校验通过后调用，失败分支或释放后保持目录干净。
 */
export async function acquireProjectLock(
  projectRoot: string,
  options?: AcquireProjectLockOptions,
): Promise<AcquireProjectLockResult> {
  return await withProcessQueue(projectRoot, async () => {
    const lockFilePath = projectLockPath(projectRoot);
    const avwDir = avwDirPath(projectRoot);
    const heartbeatMs = options?.heartbeatMs ?? DEFAULT_PROJECT_LOCK_HEARTBEAT_MS;
    const staleMs = options?.staleMs ?? DEFAULT_PROJECT_LOCK_STALE_MS;
    const isPidAlive = options?.isPidAlive ?? defaultIsPidAlive;
    const now = options?.now ?? (() => Date.now());
    const pid = options?.pid ?? process.pid;
    const hostname = options?.hostname ?? os.hostname();
    const instanceId = options?.instanceId ?? randomUUID();

    const makeRecord = (): ProjectLockRecord => {
      const iso = new Date(now()).toISOString();
      return {
        schemaVersion: 1,
        pid,
        hostname,
        instanceId,
        startedAt: iso,
        heartbeatAt: iso,
      };
    };

    let currentRecord = makeRecord();
    let created = await writeExclusiveNewLock(lockFilePath, currentRecord);

    if (!created) {
      const existing = await readExistingLock(lockFilePath);
      if (!existing.exists) {
        currentRecord = makeRecord();
        created = await writeExclusiveNewLock(lockFilePath, currentRecord);
      } else {
        const active = isLockActive(existing.record, hostname, now(), staleMs, isPidAlive);
        if (active) {
          return { ok: false, status: "active-lock", holder: existing.record };
        }
        if (options?.takeoverStaleLock !== true) {
          return { ok: false, status: "stale-lock", holder: existing.record };
        }
        // 接管失效锁：使用独占抢占文件（wx）+ 唯一改名核验，避免并发接管者误删他人活跃 claim 或锁。
        const takeoverClaimPath = `${lockFilePath}.takeover`;
        const claimRecord = makeRecord();
        let ownsClaim = await writeExclusiveNewLock(takeoverClaimPath, claimRecord);
        if (!ownsClaim) {
          const claimExisting = await readExistingLock(takeoverClaimPath);
          const claimActive = isLockActive(claimExisting.record, hostname, now(), staleMs, isPidAlive);
          if (claimActive) {
            return { ok: false, status: "active-lock", holder: claimExisting.record };
          }
          const quarantinedClaim = `${takeoverClaimPath}.stale-${claimRecord.instanceId}`;
          const movedClaim = await renameWithTransientRetry(takeoverClaimPath, quarantinedClaim);
          if (movedClaim) {
            const movedRecord = await readExistingLock(quarantinedClaim);
            const activeClaim = movedRecord.exists && isLockActive(movedRecord.record, hostname, now(), staleMs, isPidAlive);
            if (activeClaim && movedRecord.record) {
              // 抢到的是竞争者刚写入的活跃 claim，无覆写（wx）归还并清理临时隔离文件。
              await writeExclusiveNewLock(takeoverClaimPath, movedRecord.record).catch(() => undefined);
              await rm(quarantinedClaim, { force: true }).catch(() => undefined);
              return { ok: false, status: "active-lock", holder: movedRecord.record };
            }
            await rm(quarantinedClaim, { force: true }).catch(() => undefined);
          }
          ownsClaim = await writeExclusiveNewLock(takeoverClaimPath, claimRecord);
          if (!ownsClaim) {
            return { ok: false, status: "active-lock", holder: existing.record };
          }
        }
        try {
          const latest = await readExistingLock(lockFilePath);
          if (latest.exists && isLockActive(latest.record, hostname, now(), staleMs, isPidAlive)) {
            return { ok: false, status: "active-lock", holder: latest.record };
          }
          if (latest.exists) {
            if (latest.record?.instanceId !== existing.record?.instanceId) {
              return { ok: false, status: "active-lock", holder: latest.record };
            }
            const quarantinedLock = `${lockFilePath}.expired-${claimRecord.instanceId}`;
            const movedLock = await renameWithTransientRetry(lockFilePath, quarantinedLock);
            if (movedLock) {
              const movedLockRecord = await readExistingLock(quarantinedLock);
              const activeMoved = movedLockRecord.exists && isLockActive(movedLockRecord.record, hostname, now(), staleMs, isPidAlive);
              if (activeMoved && movedLockRecord.record) {
                await writeExclusiveNewLock(lockFilePath, movedLockRecord.record).catch(() => undefined);
                await rm(quarantinedLock, { force: true }).catch(() => undefined);
                return { ok: false, status: "active-lock", holder: movedLockRecord.record };
              }
              await rm(quarantinedLock, { force: true }).catch(() => undefined);
            }
          }
          currentRecord = makeRecord();
          created = await writeExclusiveNewLock(lockFilePath, currentRecord);
          if (!created) {
            const winner = await readExistingLock(lockFilePath);
            const winnerActive = isLockActive(winner.record, hostname, now(), staleMs, isPidAlive);
            return { ok: false, status: winnerActive ? "active-lock" : "stale-lock", holder: winner.record };
          }
        } finally {
          const claimNow = await readExistingLock(takeoverClaimPath).catch(() => ({
            exists: false,
            record: null,
          }));
          if (claimNow.exists && claimNow.record?.instanceId === claimRecord.instanceId) {
            await rm(takeoverClaimPath, { force: true }).catch(() => undefined);
          }
        }
      }
    }

    if (!created) {
      const reread = await readExistingLock(lockFilePath);
      const active = isLockActive(reread.record, hostname, now(), staleMs, isPidAlive);
      return { ok: false, status: active ? "active-lock" : "stale-lock", holder: reread.record };
    }

    let released = false;
    let lost = false;
    let renewing: Promise<boolean> | null = null;
    let timer: ReturnType<typeof setInterval> | null = null;

    const markLost = (holder: ProjectLockRecord | null): void => {
      if (lost) return;
      lost = true;
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      try {
        options?.onLockLost?.(holder);
      } catch {
        // 丢锁通知异常绝不阻断锁清理
      }
    };

    const refreshHeartbeat = async (): Promise<boolean> => {
      if (released || lost) return false;
      if (renewing !== null) {
        return renewing;
      }
      const task = (async (): Promise<boolean> => {
        if (released || lost) return false;
        const takeoverClaimPath = `${lockFilePath}.takeover`;
        const refreshed: ProjectLockRecord = {
          ...currentRecord,
          heartbeatAt: new Date(now()).toISOString(),
        };
        // 与失效锁接管共用同一 .takeover 独占抢占文件（wx），彻底消除心跳读-写窗口覆盖他人刚接管活锁的 TOCTOU。
        let ownsClaim = false;
        try {
          ownsClaim = await writeExclusiveNewLock(takeoverClaimPath, refreshed);
          if (!ownsClaim) {
            const claimExisting = await readExistingLock(takeoverClaimPath);
            const claimActive = claimExisting.exists && isLockActive(claimExisting.record, hostname, now(), staleMs, isPidAlive);
            if (claimActive) {
              const current = await readExistingLock(lockFilePath).catch(() => ({ exists: false, record: null }));
              if (!current.exists || current.record?.instanceId !== instanceId) {
                markLost(current.record);
                return false;
              }
              // 竞争者正持有活跃抢占声明，本拍不写锁文件，避免覆盖正在进行的合法接管。
              return true;
            }
            const quarantinedClaim = `${takeoverClaimPath}.stale-hb-${instanceId}`;
            const movedClaim = await renameWithTransientRetry(takeoverClaimPath, quarantinedClaim);
            if (movedClaim) {
              const movedRecord = await readExistingLock(quarantinedClaim);
              if (movedRecord.exists && isLockActive(movedRecord.record, hostname, now(), staleMs, isPidAlive) && movedRecord.record) {
                await writeExclusiveNewLock(takeoverClaimPath, movedRecord.record).catch(() => undefined);
                await rm(quarantinedClaim, { force: true }).catch(() => undefined);
                return true;
              }
              await rm(quarantinedClaim, { force: true }).catch(() => undefined);
            }
            ownsClaim = await writeExclusiveNewLock(takeoverClaimPath, refreshed);
            if (!ownsClaim) {
              const current = await readExistingLock(lockFilePath).catch(() => ({ exists: false, record: null }));
              if (!current.exists || current.record?.instanceId !== instanceId) {
                markLost(current.record);
                return false;
              }
              return true;
            }
          }
          if (released || lost) return false;
          const current = await readExistingLock(lockFilePath).catch(() => ({ exists: false, record: null }));
          if (released) return false;
          if (!current.exists || current.record?.instanceId !== instanceId) {
            markLost(current.record);
            return false;
          }
          try {
            await atomicWriteFile(lockFilePath, `${JSON.stringify(refreshed, null, 2)}\n`, {
              allowedRoot: projectRoot,
            });
            currentRecord = refreshed;
          } catch {
            // 续写失败时保留上次已落盘的心跳时间戳，避免内存与磁盘不一致。
          }
          return true;
        } catch {
          // 无法创建 .takeover 声明时（如目录被删或暂态权限异常）：核验主锁是否仍属自己，防止盲目覆盖。
          const current = await readExistingLock(lockFilePath).catch(() => ({ exists: false, record: null }));
          if (!current.exists || current.record?.instanceId !== instanceId) {
            markLost(current.record);
            return false;
          }
          return true;
        } finally {
          if (ownsClaim) {
            const claimNow = await readExistingLock(takeoverClaimPath).catch(() => ({
              exists: false,
              record: null,
            }));
            if (claimNow.exists && claimNow.record?.instanceId === instanceId) {
              await rm(takeoverClaimPath, { force: true }).catch(() => undefined);
            }
          }
        }
      })();
      renewing = task.finally(() => {
        if (renewing === task) renewing = null;
      });
      return renewing;
    };

    timer =
      heartbeatMs > 0
        ? setInterval(() => {
            void refreshHeartbeat();
          }, heartbeatMs)
        : null;
    timer?.unref();

    const handle: ProjectLockHandle = {
      lockPath: lockFilePath,
      get record() {
        return currentRecord;
      },
      get lost() {
        return lost;
      },
      async refreshHeartbeat(): Promise<void> {
        await refreshHeartbeat();
      },
      async release(): Promise<void> {
        if (released) return;
        released = true;
        if (timer !== null) {
          clearInterval(timer);
          timer = null;
        }
        if (renewing !== null) {
          await renewing.catch(() => undefined);
        }
        await withProcessQueue(projectRoot, async () => {
          const current = await readExistingLock(lockFilePath).catch(() => ({ exists: false, record: null }));
          if (current.exists && current.record?.instanceId === instanceId) {
            await rm(lockFilePath, { force: true }).catch(() => undefined);
            await cleanupAvwDirIfEmpty(avwDir);
          }
        });
      },
    };

    return { ok: true, handle };
  });
}
