// V4′ 生成并发上限接线测试 —— 设置页上限如何进入调度策略与批次快照：
// 1. 未注入设置上限时，决定式与 reason 与旧行为逐字一致（既有并发测试不受影响）；
// 2. 设置上限参与 min(平台, 本机, 用户, 设置)，并在 reason 里写明「设置上限 X」；
// 3. 上限动态变化立即生效（保存设置后下一个批次就按新值）；
// 4. prepareSnapshot 在算指纹前把并发夹到 cap，指纹与夹后值一致；
// 5. TaskManager 的 prepare 快照用同一 getter 夹取（未注入时保持原值）。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { prepareSnapshot, snapshotFingerprint } from "../src/service/tasks/batch-authorization.js";
import { createConcurrencyPolicy } from "../src/service/tasks/concurrency-policy.js";
import { createTaskManager } from "../src/service/tasks/manager.js";
import { createTaskScheduler } from "../src/service/tasks/scheduler.js";

const projectRoots: string[] = [];
afterAll(() => {
  for (const root of projectRoots.reverse()) rmSync(root, { recursive: true, force: true });
});

function temporaryProjectRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "avw-settings-concurrency-"));
  projectRoots.push(root);
  return root;
}

const ITEM = { objectId: "镜头-001", category: "keyframe", purpose: "关键帧-01", prompt: "固定镜头，主角落座" };

describe("并发策略：设置上限（globalLimit）", () => {
  it("未配置设置上限：结果与 reason 与旧行为完全一致", () => {
    const policy = createConcurrencyPolicy({ platformLimits: { mock: 4 }, sampleIntervalMs: 0, readLoad: () => ({ cpuRatio: 0, freeMemoryRatio: 0.8 }) });
    expect(policy.decide("mock", 3)).toEqual({
      limit: 3,
      platformLimit: 4,
      machineLimit: 6,
      userLimit: 3,
      reason: "平台 4 / 本机 6 / 用户 3，实际 3（仅本地模拟能力）",
    });
    // 未传用户上限时沿用平台上限（旧语义）。
    expect(policy.decide("mock")).toMatchObject({ userLimit: 4, limit: 4 });
    // 高负荷仍是 1，且 reason 不含设置上限段。
    const busy = createConcurrencyPolicy({ platformLimits: { mock: 4 }, sampleIntervalMs: 0, readLoad: () => ({ cpuRatio: 0.95, freeMemoryRatio: 0.8 }) });
    expect(busy.decide("mock", 3)).toMatchObject({ limit: 1 });
    expect(busy.decide("mock", 3).reason).not.toContain("设置上限");
  });

  it("设置上限=2：limit ≤ 2，reason 写明设置上限", () => {
    let settingsLimit: number | undefined = 2;
    const policy = createConcurrencyPolicy({
      platformLimits: { mock: 4 },
      sampleIntervalMs: 0,
      readLoad: () => ({ cpuRatio: 0, freeMemoryRatio: 0.8 }),
      globalLimit: () => settingsLimit,
    });
    const decision = policy.decide("mock", 4);
    expect(decision.limit).toBe(2);
    expect(decision.reason).toContain("设置上限 2");
    expect(decision.reason).toContain("实际 2");
    // 用户上限更小仍以用户为准；平台上限更小仍以平台为准。
    expect(policy.decide("mock", 1)).toMatchObject({ limit: 1, userLimit: 1 });
    const narrow = createConcurrencyPolicy({
      platformLimits: { alpha: 1 },
      sampleIntervalMs: 0,
      readLoad: () => ({ cpuRatio: 0, freeMemoryRatio: 0.8 }),
      globalLimit: () => 8,
    });
    expect(narrow.decide("alpha", 4).limit).toBe(1);
  });

  it("上限动态变化立即生效（模拟设置页保存）", () => {
    let settingsLimit: number | undefined = 4;
    const policy = createConcurrencyPolicy({
      platformLimits: { mock: 4 },
      sampleIntervalMs: 0,
      readLoad: () => ({ cpuRatio: 0, freeMemoryRatio: 0.8 }),
      globalLimit: () => settingsLimit,
    });
    expect(policy.decide("mock", 4).limit).toBe(4);
    settingsLimit = 2;
    expect(policy.decide("mock", 4).limit).toBe(2);
    settingsLimit = 3;
    expect(policy.decide("mock", 4).limit).toBe(3);
    // 清除设置（undefined）→ 回到只由平台/本机/用户决定。
    settingsLimit = undefined;
    expect(policy.decide("mock", 4).limit).toBe(4);
    expect(policy.decide("mock", 4).reason).not.toContain("设置上限");
  });

  it("非法上限（NaN / 非数）视为未配置，不改变结果", () => {
    const policy = createConcurrencyPolicy({
      platformLimits: { mock: 4 },
      sampleIntervalMs: 0,
      readLoad: () => ({ cpuRatio: 0, freeMemoryRatio: 0.8 }),
      globalLimit: () => Number.NaN,
    });
    expect(policy.decide("mock", 4)).toMatchObject({ limit: 4 });
    expect(policy.decide("mock", 4).reason).not.toContain("设置上限");
  });
});

describe("批次快照：并发夹取发生在算指纹之前", () => {
  it("cap=2 时 concurrencyLimit 夹到 2，指纹按夹后值", () => {
    const snapshot = prepareSnapshot({ items: [ITEM], concurrencyLimit: 5 }, 2);
    expect(snapshot.concurrencyLimit).toBe(2);
    expect(snapshot.fingerprint).toBe(snapshotFingerprint(snapshot));
    // 不同 cap 得到不同快照（指纹随之变化），说明夹取在指纹之前。
    const looser = prepareSnapshot({ items: [ITEM], concurrencyLimit: 5 }, 4);
    expect(looser.concurrencyLimit).toBe(4);
    expect(looser.fingerprint).not.toBe(snapshot.fingerprint);
  });

  it("未给 cap 或 cap 非法时保持用户填写的并发", () => {
    expect(prepareSnapshot({ items: [ITEM], concurrencyLimit: 5 }).concurrencyLimit).toBe(5);
    expect(prepareSnapshot({ items: [ITEM], concurrencyLimit: 5 }, undefined).concurrencyLimit).toBe(5);
    expect(prepareSnapshot({ items: [ITEM], concurrencyLimit: 5 }, 0).concurrencyLimit).toBe(5);
    expect(prepareSnapshot({ items: [ITEM], concurrencyLimit: 5 }, Number.NaN).concurrencyLimit).toBe(5);
    // 缺省默认 2（B2-B 调优默认提交并发为 2）。
    expect(prepareSnapshot({ items: [ITEM] }).concurrencyLimit).toBe(2);
  });

  it("TaskManager 的 prepare 快照用设置上限夹取（默认不夹）", async () => {
    const capped = await createTaskManager({ projectRoot: temporaryProjectRoot(), globalConcurrencyLimit: () => 2 });
    const prepared = await capped.prepareGenerationBatch({ items: [ITEM], concurrencyLimit: 6 });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.data.concurrencyLimit).toBe(2);
    expect(prepared.data.fingerprint).toBe(snapshotFingerprint(prepared.data));

    const uncapped = await createTaskManager({ projectRoot: temporaryProjectRoot() });
    const loose = await uncapped.prepareGenerationBatch({ items: [ITEM], concurrencyLimit: 6 });
    expect(loose.ok).toBe(true);
    if (!loose.ok) return;
    expect(loose.data.concurrencyLimit).toBe(6);
    expect(loose.data.fingerprint).toBe(snapshotFingerprint(loose.data));
  });
});

describe("调度器：设置上限是网络任务的执行位硬上限", () => {
  it("上限=2 时最多同时执行 2 个；放开后按序推进", async () => {
    const releases: Array<() => void> = [];
    const scheduler = createTaskScheduler({
      policy: createConcurrencyPolicy({
        platformLimits: { mock: 8 },
        sampleIntervalMs: 0,
        readLoad: () => ({ cpuRatio: 0, freeMemoryRatio: 0.8 }),
        globalLimit: () => 2,
      }),
      resampleIntervalMs: 10,
    });
    for (let index = 0; index < 4; index++) {
      scheduler.submit(
        `task-${index}`,
        "network-parallel",
        () => new Promise<void>((resolve) => { releases.push(resolve); }),
        { platformId: "mock", userLimit: 4 },
      );
    }
    await waitFor(() => releases.length === 2);
    // 停一会儿，确认第 3、4 个真的没被放进来（而不是恰好还没轮到）。
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(releases).toHaveLength(2);
    for (const release of releases.splice(0)) release();
    await waitFor(() => releases.length === 2);
    for (const release of releases.splice(0)) release();
    await scheduler.whenSettled();
    expect(releases).toHaveLength(0);
  });

  it("上限从 4 降到 1 后，新任务不再进入（在跑的允许收尾）", async () => {
    let settingsLimit: number | undefined = 4;
    const releases: Array<() => void> = [];
    const scheduler = createTaskScheduler({
      policy: createConcurrencyPolicy({
        platformLimits: { mock: 8 },
        sampleIntervalMs: 0,
        readLoad: () => ({ cpuRatio: 0, freeMemoryRatio: 0.8 }),
        globalLimit: () => settingsLimit,
      }),
      resampleIntervalMs: 10,
    });
    for (let index = 0; index < 2; index++) {
      scheduler.submit(
        `run-${index}`,
        "network-parallel",
        () => new Promise<void>((resolve) => { releases.push(resolve); }),
        { platformId: "mock", userLimit: 4 },
      );
    }
    await waitFor(() => releases.length === 2);
    settingsLimit = 1;
    for (let index = 0; index < 2; index++) {
      scheduler.submit(
        `queued-${index}`,
        "network-parallel",
        () => new Promise<void>((resolve) => { releases.push(resolve); }),
        { platformId: "mock", userLimit: 4 },
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 80));
    // 上限 1：现有 2 个允许跑完，但后面排队的不会再进来。
    expect(releases).toHaveLength(2);
    for (const release of releases.splice(0)) release();
    // 排队的两个逐个放行（上限 1）。
    await waitFor(() => releases.length === 1);
    releases.shift()!();
    await waitFor(() => releases.length === 1);
    releases.shift()!();
    await scheduler.whenSettled();
  });
});

/** 轮询等待条件成立（调度推进是异步的，测试不能靠固定 sleep 断言）。 */
async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error("等待调度推进超时");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
