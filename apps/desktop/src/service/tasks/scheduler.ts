// 三通道任务调度器：
// 1) serial-local（体检/导出串行队）
// 2) network-parallel（新建生成提交槽：1..6 可调，移除同平台不同批次间 Math.min 互拖，支持 429/503/1303 退避冷却与休眠唤醒恢复）
// 3) lightweight-poll（已受理查进度与补下载轻量通道：独立 6 并发，不被提交队列或限流冷却阻塞）
// 所有执行槽均在 finally 内保底释放，绝不产生僵尸 running 占位。
import { createConcurrencyPolicy, LIGHTWEIGHT_POLL_CONCURRENCY, type ConcurrencyPolicy } from "./concurrency-policy.js";

export type TaskLane = "serial-local" | "network-parallel" | "lightweight-poll";
export type TaskRunner = (signal: AbortSignal) => Promise<void>;

interface QueueEntry {
  id: string;
  run: TaskRunner;
  controller: AbortController;
  onDrop?: () => void;
}

interface NetworkEntry extends QueueEntry {
  platformId: string;
  userLimit?: number;
  batchId?: string;
}

export type CancelOutcome = "queued" | "running" | "unknown";

export interface SchedulerOptions {
  policy?: ConcurrencyPolicy;
  resampleIntervalMs?: number;
  now?: () => number;
  sleepJumpThresholdMs?: number;
}

export interface TaskScheduler {
  submit(
    id: string,
    lane: TaskLane,
    run: TaskRunner,
    options?: { platformId?: string; userLimit?: number; batchId?: string; onDrop?: () => void },
  ): void;
  requestCancel(id: string): CancelOutcome;
  isPending(id: string): boolean;
  /** 对指定平台施加限流/繁忙冷却窗（429/503/1303），冷却期内只暂停该平台新提交。 */
  notePlatformCooldown(platformId: string, cooldownMs: number): void;
  clearPlatformCooldown(platformId: string): void;
  getPlatformCooldownUntil(platformId: string): number;
  /** 检测休眠跳变并重置冷却与连续失败基线。 */
  noteClockHeartbeat(): boolean;
  /** 休眠唤醒后刷新冷却定时器并重新拉动各通道队列。 */
  refreshTimersOnResume(): void;
  /** 立即中止全部排队与运行中的任务并清理调度定时器。 */
  abortAll(): void;
  /** 关闭调度器：中止所有在途任务并等待全部执行槽彻底收尾。 */
  close(): Promise<void>;
  /** 诊断当前活跃计数（用于验证无僵尸 running 槽位）。 */
  getStats(): { serialActive: boolean; networkActive: number; lightweightActive: number; runningIds: string[] };
  whenSettled(): Promise<void>;
}

export function createTaskScheduler(options: SchedulerOptions = {}): TaskScheduler {
  const now = options.now ?? (() => Date.now());
  const sleepJumpThresholdMs = options.sleepJumpThresholdMs ?? 60_000;
  const serialQueue: QueueEntry[] = [];
  const networkQueue: NetworkEntry[] = [];
  const lightweightQueue: QueueEntry[] = [];
  const running = new Map<string, QueueEntry>();
  const runningLanes = new Map<string, TaskLane>();
  const platformCooldownUntil = new Map<string, number>();
  const cooldownTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const policy = options.policy ?? createConcurrencyPolicy({ now });
  let networkTimer: ReturnType<typeof setTimeout> | undefined;
  let serialOccupied = false;
  let settledResolvers: Array<() => void> = [];
  let lastHeartbeat = now();
  let closed = false;

  function checkWakeupJump(): boolean {
    const current = now();
    const gap = current - lastHeartbeat;
    lastHeartbeat = current;
    if (gap > sleepJumpThresholdMs) {
      for (const [platform, until] of platformCooldownUntil) {
        if (until <= current) {
          platformCooldownUntil.delete(platform);
          const timer = cooldownTimers.get(platform);
          if (timer !== undefined) {
            clearTimeout(timer);
            cooldownTimers.delete(platform);
          }
        }
      }
      return true;
    }
    return false;
  }

  function isPlatformCoolingDown(platformId: string): boolean {
    const until = platformCooldownUntil.get(platformId);
    if (until === undefined) return false;
    if (now() >= until) {
      platformCooldownUntil.delete(platformId);
      const timer = cooldownTimers.get(platformId);
      if (timer !== undefined) {
        clearTimeout(timer);
        cooldownTimers.delete(platformId);
      }
      return false;
    }
    return true;
  }

  function armCooldownWake(platformId: string, until: number): void {
    if (closed) return;
    const waitMs = Math.max(10, until - now());
    const prev = cooldownTimers.get(platformId);
    if (prev !== undefined) clearTimeout(prev);
    const timer = setTimeout(() => {
      cooldownTimers.delete(platformId);
      if (!closed) pumpNetwork();
    }, waitMs);
    cooldownTimers.set(platformId, timer);
  }

  function notifyIfSettled(): void {
    if (serialQueue.length === 0 && networkQueue.length === 0 && lightweightQueue.length === 0 && running.size === 0) {
      const resolvers = settledResolvers;
      settledResolvers = [];
      for (const resolve of resolvers) resolve();
    }
  }

  function resample(): void {
    if (networkTimer !== undefined) clearTimeout(networkTimer);
    networkTimer = undefined;
    if (!closed && networkQueue.length > 0) {
      networkTimer = setTimeout(() => {
        networkTimer = undefined;
        if (!closed) pumpNetwork();
      }, Math.max(10, options.resampleIntervalMs ?? 250));
    }
  }

  function invokeRunner(entry: QueueEntry): Promise<void> {
    try {
      return Promise.resolve(entry.run(entry.controller.signal));
    } catch (error: unknown) {
      return Promise.reject(error);
    }
  }

  function pumpAllPending(): void {
    pumpSerial();
    pumpNetwork();
    pumpLightweight();
    notifyIfSettled();
  }

  function pumpSerial(): void {
    if (closed) {
      notifyIfSettled();
      return;
    }
    if (serialOccupied) return;
    const nextIdx = serialQueue.findIndex((item) => !running.has(item.id));
    if (nextIdx < 0) {
      notifyIfSettled();
      return;
    }
    const [next] = serialQueue.splice(nextIdx, 1);
    if (next === undefined) {
      notifyIfSettled();
      return;
    }
    serialOccupied = true;
    running.set(next.id, next);
    runningLanes.set(next.id, "serial-local");
    void invokeRunner(next)
      .catch(() => undefined)
      .finally(() => {
        if (running.get(next.id) === next) {
          running.delete(next.id);
          runningLanes.delete(next.id);
        }
        serialOccupied = false;
        pumpAllPending();
      });
  }

  function launchParallel(entry: NetworkEntry): void {
    running.set(entry.id, entry);
    runningLanes.set(entry.id, "network-parallel");
    void invokeRunner(entry)
      .catch(() => undefined)
      .finally(() => {
        if (running.get(entry.id) === entry) {
          running.delete(entry.id);
          runningLanes.delete(entry.id);
        }
        pumpAllPending();
      });
  }

  function pumpLightweight(): void {
    if (closed) {
      notifyIfSettled();
      return;
    }
    let activeLightweight = [...runningLanes.values()].filter((lane) => lane === "lightweight-poll").length;
    while (activeLightweight < LIGHTWEIGHT_POLL_CONCURRENCY && lightweightQueue.length > 0) {
      const nextIdx = lightweightQueue.findIndex((item) => !running.has(item.id));
      if (nextIdx < 0) break;
      const [next] = lightweightQueue.splice(nextIdx, 1);
      if (next === undefined) break;
      running.set(next.id, next);
      runningLanes.set(next.id, "lightweight-poll");
      activeLightweight += 1;
      void invokeRunner(next)
        .catch(() => undefined)
        .finally(() => {
          if (running.get(next.id) === next) {
            running.delete(next.id);
            runningLanes.delete(next.id);
          }
          pumpAllPending();
        });
    }
    notifyIfSettled();
  }

  function pumpNetwork(): void {
    if (closed) {
      resample();
      notifyIfSettled();
      return;
    }
    checkWakeupJump();
    if (networkQueue.length === 0) {
      resample();
      notifyIfSettled();
      return;
    }
    const activeNetwork: NetworkEntry[] = [];
    for (const [id, entry] of running.entries()) {
      if (runningLanes.get(id) === "network-parallel") {
        activeNetwork.push(entry as NetworkEntry);
      }
    }

    const machineLimit = [...networkQueue, ...activeNetwork].reduce(
      (min, entry) => Math.min(min, policy.decide(entry.platformId, entry.userLimit).machineLimit),
      Number.POSITIVE_INFINITY,
    );
    let totalActive = activeNetwork.length;
    const platforms = new Set(networkQueue.map((entry) => entry.platformId));

    for (const platformId of platforms) {
      if (isPlatformCoolingDown(platformId)) {
        continue;
      }
      // 平台全局上限不受其他低并发批次的 Math.min 拖累；仅按设置与平台/本机能力封顶。
      const platformDecision = policy.decide(platformId);
      const platformCap = platformDecision.limit;
      let platformActive = activeNetwork.filter((entry) => entry.platformId === platformId).length;

      const waiting = networkQueue.filter((entry) => entry.platformId === platformId);
      for (const candidate of waiting) {
        if (running.has(candidate.id)) continue;
        if (platformActive >= platformCap || totalActive >= machineLimit) break;
        const entryLimit = policy.decide(platformId, candidate.userLimit).limit;
        if (candidate.batchId !== undefined) {
          const runningInBatch = activeNetwork.filter(
            (entry) => entry.platformId === platformId && entry.batchId === candidate.batchId,
          ).length;
          if (runningInBatch >= entryLimit) continue;
        } else {
          // 未传 batchId 的旧调用按自身 userLimit 与无批次在跑数约束，互不牵连显式批次。
          const runningSameOrUnbatched = activeNetwork.filter(
            (entry) => entry.platformId === platformId && entry.batchId === undefined,
          ).length;
          if (runningSameOrUnbatched >= entryLimit) continue;
        }
        const position = networkQueue.indexOf(candidate);
        if (position >= 0) {
          networkQueue.splice(position, 1);
          activeNetwork.push(candidate);
          launchParallel(candidate);
          platformActive += 1;
          totalActive += 1;
        }
      }
    }
    resample();
  }

  function abortAll(): void {
    if (networkTimer !== undefined) {
      clearTimeout(networkTimer);
      networkTimer = undefined;
    }
    for (const timer of cooldownTimers.values()) {
      clearTimeout(timer);
    }
    cooldownTimers.clear();
    for (const entry of serialQueue.splice(0)) {
      entry.controller.abort();
      try {
        entry.onDrop?.();
      } catch {
        // 忽略 onDrop 异常以免阻断其余排队项清理
      }
    }
    for (const entry of networkQueue.splice(0)) {
      entry.controller.abort();
      try {
        entry.onDrop?.();
      } catch {
        // 忽略 onDrop 异常以免阻断其余排队项清理
      }
    }
    for (const entry of lightweightQueue.splice(0)) {
      entry.controller.abort();
      try {
        entry.onDrop?.();
      } catch {
        // 忽略 onDrop 异常以免阻断其余排队项清理
      }
    }
    for (const entry of running.values()) entry.controller.abort();
    notifyIfSettled();
  }

  function whenSettled(): Promise<void> {
    if (serialQueue.length === 0 && networkQueue.length === 0 && lightweightQueue.length === 0 && running.size === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      settledResolvers.push(resolve);
    });
  }

  return {
    submit(id, lane, run, opts = {}) {
      if (closed) {
        try {
          opts.onDrop?.();
        } catch {
          // 忽略关闭后 onDrop 异常
        }
        notifyIfSettled();
        return;
      }
      const entry: QueueEntry = {
        id,
        run,
        controller: new AbortController(),
        ...(opts.onDrop === undefined ? {} : { onDrop: opts.onDrop }),
      };
      if (lane === "lightweight-poll") {
        lightweightQueue.push(entry);
        pumpLightweight();
        return;
      }
      if (lane === "network-parallel") {
        const networkEntry: NetworkEntry = Object.assign(entry, {
          platformId: opts.platformId ?? "mock",
          ...(opts.userLimit === undefined ? {} : { userLimit: opts.userLimit }),
          ...(opts.batchId === undefined ? {} : { batchId: opts.batchId }),
        });
        networkQueue.push(networkEntry);
        pumpNetwork();
        return;
      }
      serialQueue.push(entry);
      pumpSerial();
    },
    requestCancel(id): CancelOutcome {
      const invokeDrop = (entry: QueueEntry | undefined): void => {
        try {
          entry?.onDrop?.();
        } catch {
          // 忽略 onDrop 异常以免阻断取消流程
        }
      };
      let removedQueued = false;
      let removedNetwork = false;
      const drainQueue = (queue: QueueEntry[], isNetwork = false): void => {
        let idx = queue.findIndex((entry) => entry.id === id);
        while (idx >= 0) {
          const [entry] = queue.splice(idx, 1);
          entry?.controller.abort();
          invokeDrop(entry);
          removedQueued = true;
          if (isNetwork) removedNetwork = true;
          idx = queue.findIndex((entry) => entry.id === id);
        }
      };
      drainQueue(serialQueue);
      drainQueue(networkQueue, true);
      drainQueue(lightweightQueue);

      const active = running.get(id);
      if (active !== undefined) {
        active.controller.abort();
      }
      if (removedNetwork && !closed) {
        pumpNetwork();
      }
      if (removedQueued) {
        notifyIfSettled();
      }
      if (active !== undefined) {
        return "running";
      }
      if (removedQueued) {
        return "queued";
      }
      return "unknown";
    },
    isPending(id) {
      return (
        running.has(id)
        || serialQueue.some((entry) => entry.id === id)
        || networkQueue.some((entry) => entry.id === id)
        || lightweightQueue.some((entry) => entry.id === id)
      );
    },
    notePlatformCooldown(platformId, cooldownMs) {
      if (closed) return;
      const until = now() + Math.max(10, cooldownMs);
      const prev = platformCooldownUntil.get(platformId) ?? 0;
      if (until > prev) {
        platformCooldownUntil.set(platformId, until);
        armCooldownWake(platformId, until);
      }
    },
    clearPlatformCooldown(platformId) {
      platformCooldownUntil.delete(platformId);
      const timer = cooldownTimers.get(platformId);
      if (timer !== undefined) {
        clearTimeout(timer);
        cooldownTimers.delete(platformId);
      }
      if (!closed) pumpNetwork();
    },
    getPlatformCooldownUntil(platformId) {
      return platformCooldownUntil.get(platformId) ?? 0;
    },
    noteClockHeartbeat() {
      return checkWakeupJump();
    },
    refreshTimersOnResume() {
      if (closed) return;
      checkWakeupJump();
      const current = now();
      for (const [platformId, until] of [...platformCooldownUntil.entries()]) {
        if (until <= current) {
          platformCooldownUntil.delete(platformId);
          const timer = cooldownTimers.get(platformId);
          if (timer !== undefined) {
            clearTimeout(timer);
            cooldownTimers.delete(platformId);
          }
        } else {
          armCooldownWake(platformId, until);
        }
      }
      pumpNetwork();
      pumpSerial();
      pumpLightweight();
    },
    abortAll,
    async close() {
      closed = true;
      abortAll();
      await whenSettled();
    },
    getStats() {
      const networkActive = [...runningLanes.values()].filter((lane) => lane === "network-parallel").length;
      const lightweightActive = [...runningLanes.values()].filter((lane) => lane === "lightweight-poll").length;
      return {
        serialActive: serialOccupied,
        networkActive,
        lightweightActive,
        runningIds: [...running.keys()],
      };
    },
    whenSettled,
  };
}
