import { describe, expect, it, vi } from "vitest";
import { createTaskScheduler } from "../src/service/tasks/scheduler.js";
import { createConcurrencyPolicy } from "../src/service/tasks/concurrency-policy.js";

describe("V3 自适应并发", () => {
  it("负荷下降时唤醒排队，负荷升高时不再扩张，跨平台共享本机执行位", async () => {
    vi.useFakeTimers();
    try {
      let cpuRatio = 0.95;
      const policy = createConcurrencyPolicy({ platformLimits: { alpha: 4, beta: 4 }, sampleIntervalMs: 0, readLoad: () => ({ cpuRatio, freeMemoryRatio: 1 }) });
      const scheduler = createTaskScheduler({ policy, resampleIntervalMs: 10 });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let active = 0;
      const runner = async () => { active++; await gate; active--; };
      scheduler.submit("a1", "network-parallel", runner, { platformId: "alpha" });
      scheduler.submit("a2", "network-parallel", runner, { platformId: "alpha" });
      scheduler.submit("b1", "network-parallel", runner, { platformId: "beta" });
      scheduler.submit("b2", "network-parallel", runner, { platformId: "beta" });
      scheduler.submit("b3", "network-parallel", runner, { platformId: "beta" });
      expect(active).toBe(1);
      cpuRatio = 0;
      await vi.advanceTimersByTimeAsync(10);
      expect(active).toBe(5);
      cpuRatio = 0.95;
      await vi.advanceTimersByTimeAsync(10);
      expect(active).toBe(5);
      release();
      await scheduler.whenSettled();
      expect(active).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
  it("平台、本机负荷、用户上限共同约束，排队不截断", async () => {
    let cpuRatio = 0;
    const policy = createConcurrencyPolicy({ platformLimits: { mock: 4 }, sampleIntervalMs: 0, readLoad: () => ({ cpuRatio, freeMemoryRatio: 0.8 }) });
    expect(policy.decide("mock", 3).limit).toBe(3);
    cpuRatio = 0.95;
    expect(policy.decide("mock", 3).limit).toBe(1);
    const scheduler = createTaskScheduler({ policy });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let active = 0;
    let peak = 0;
    let completed = 0;
    for (let index = 0; index < 110; index++) scheduler.submit(`task-${index}`, "network-parallel", async () => {
      active++;
      peak = Math.max(peak, active);
      await gate;
      active--;
      completed++;
    }, { platformId: "mock", userLimit: 3 });
    expect(peak).toBe(1);
    release();
    await scheduler.whenSettled();
    expect(completed).toBe(110);
    expect(peak).toBe(1);
  });
});
