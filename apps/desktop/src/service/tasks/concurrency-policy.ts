// 生成并发策略：新建提交并发 1..6（缺省 2）、轻量查询/补下载通道独立并发 6、休眠跳变基线重设。
import { cpus, freemem, totalmem } from "node:os";
import { CONCURRENCY_DEFAULT, CONCURRENCY_MAX, CONCURRENCY_MIN } from "../settings/types.js";

export const DEFAULT_GENERATION_CONCURRENCY = CONCURRENCY_DEFAULT;
export const MIN_GENERATION_CONCURRENCY = CONCURRENCY_MIN;
export const MAX_GENERATION_CONCURRENCY = CONCURRENCY_MAX;
export const LIGHTWEIGHT_POLL_CONCURRENCY = 6;

export interface MachineLoad { cpuRatio: number; freeMemoryRatio: number }
export interface ConcurrencyDecision { limit: number; platformLimit: number; machineLimit: number; userLimit: number; reason: string }
export interface ConcurrencyPolicy { decide(platformId: string, userLimit?: number): ConcurrencyDecision }

export interface ConcurrencyPolicyOptions {
  platformLimits?: Record<string, number>;
  readLoad?: () => MachineLoad;
  sampleIntervalMs?: number;
  now?: () => number;
  /** 设置页保存的生成并发上限（1..6；undefined 保持原有不加限制）。 */
  globalLimit?: () => number | undefined;
  /** 休眠唤醒时间跳变阈值（ms，默认 60_000），跨越则重置 CPU 基线防止误判满载。 */
  sleepJumpThresholdMs?: number;
}

export function clampGenerationConcurrency(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_GENERATION_CONCURRENCY;
  return Math.max(MIN_GENERATION_CONCURRENCY, Math.min(MAX_GENERATION_CONCURRENCY, Math.floor(value)));
}

function normalizeGlobalLimit(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  return Math.max(1, Math.min(MAX_GENERATION_CONCURRENCY, Math.floor(value)));
}

export function createConcurrencyPolicy(options: ConcurrencyPolicyOptions = {}): ConcurrencyPolicy {
  let previous = cpus();
  const now = options.now ?? Date.now;
  const sampleIntervalMs = Math.max(0, options.sampleIntervalMs ?? 250);
  const sleepJumpThresholdMs = options.sleepJumpThresholdMs ?? 60_000;
  let lastCpuTimestamp = now();

  const readLoad = options.readLoad ?? (() => {
    const currentTime = now();
    const current = cpus();
    if (currentTime - lastCpuTimestamp > sleepJumpThresholdMs) {
      // 系统休眠跨越：重置采样基线，避免唤醒后第一帧误判 CPU 过载。
      previous = current;
      lastCpuTimestamp = currentTime;
      return { cpuRatio: 0, freeMemoryRatio: freemem() / totalmem() };
    }
    lastCpuTimestamp = currentTime;
    let idle = 0;
    let total = 0;
    current.forEach((cpu, index) => {
      const before = previous[index];
      if (before === undefined) return;
      idle += cpu.times.idle - before.times.idle;
      total += Object.values(cpu.times).reduce((sum, value) => sum + value, 0) - Object.values(before.times).reduce((sum, value) => sum + value, 0);
    });
    previous = current;
    return { cpuRatio: total > 0 ? 1 - idle / total : 0, freeMemoryRatio: freemem() / totalmem() };
  });

  let sampledAt = Number.NEGATIVE_INFINITY;
  let sampledLoad: MachineLoad = { cpuRatio: 0, freeMemoryRatio: 1 };

  return {
    decide(platformId, upperLimit) {
      const current = now();
      if (current - sampledAt >= sampleIntervalMs) {
        sampledLoad = readLoad();
        sampledAt = current;
      }
      const load = sampledLoad;
      const valid = Number.isFinite(load.cpuRatio) && Number.isFinite(load.freeMemoryRatio);
      const machineLimit = !valid || load.cpuRatio >= 0.85 || load.freeMemoryRatio < 0.15
        ? 1
        : load.cpuRatio >= 0.6 || load.freeMemoryRatio < 0.3
          ? 2
          : MAX_GENERATION_CONCURRENCY;
      const configured =
        options.platformLimits?.[platformId]
        ?? (platformId === "mock" || platformId === "libtv" || platformId === "dreamina" ? MAX_GENERATION_CONCURRENCY : 1);
      const platformLimit = Number.isFinite(configured) ? Math.max(1, Math.floor(configured)) : 1;
      const userLimit = upperLimit === undefined ? platformLimit : Number.isFinite(upperLimit) ? Math.max(1, Math.floor(upperLimit)) : 1;
      const settingsLimit = normalizeGlobalLimit(options.globalLimit?.());
      const limit = settingsLimit === undefined
        ? Math.min(platformLimit, machineLimit, userLimit)
        : Math.min(platformLimit, machineLimit, userLimit, settingsLimit);
      const mockSuffix = platformId === "mock" ? "（仅本地模拟能力）" : "";
      const reason = settingsLimit === undefined
        ? `平台 ${platformLimit} / 本机 ${machineLimit} / 用户 ${userLimit}，实际 ${limit}${mockSuffix}`
        : `平台 ${platformLimit} / 本机 ${machineLimit} / 用户 ${userLimit} / 设置上限 ${settingsLimit}，实际 ${limit}${mockSuffix}`;
      return { limit, platformLimit, machineLimit, userLimit, reason };
    },
  };
}
