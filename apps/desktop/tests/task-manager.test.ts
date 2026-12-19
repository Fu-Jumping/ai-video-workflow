// E2 任务管理器测试 —— 任务从触发到落盘全链可断言：状态流转、jsonl 落盘、取消生效、重启重放恢复。
// 体检执行体经注入点换成受控假执行体（真实执行体的一致性已在 health-check.test.ts 验证），
// 使「执行中取消」「重启时仍在跑」成为确定性场景；调度器双队列语义另起单元组直测。
// 夹具：系统临时目录经 CLI init 生成（与 health-check.test.ts 同款），不写 examples 与仓库路径。
import { readFileSync } from "node:fs";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createTaskManager, type HealthCheckRunner } from "../src/service/tasks/manager.js";
import { TaskCancelledError } from "../src/service/tasks/health-check.js";
import { createTaskScheduler } from "../src/service/tasks/scheduler.js";
import { createConcurrencyPolicy } from "../src/service/tasks/concurrency-policy.js";
import { readTaskRecords } from "../src/service/tasks/jsonl.js";
import { createHealthCheckFixture, type HealthCheckFixture } from "./helpers/project-fixture.js";

let fixture: HealthCheckFixture;
let projectRoot = "";

beforeAll(async () => {
  fixture = await createHealthCheckFixture("task-manager");
  projectRoot = fixture.projectRoot;
}, 60000);

afterAll(() => {
  fixture?.cleanup();
});

async function waitFor(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error("等待超时");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** 受控假体检执行体：启动后挂起等放行；放行时若已被取消则以 TaskCancelledError 收场。 */
function createGateRunner(): { runner: HealthCheckRunner; release(): void } {
  let release: (() => void) | null = null;
  const runner: HealthCheckRunner = async (ctx) => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    if (ctx.signal.aborted) {
      throw new TaskCancelledError();
    }
    return { ok: true, data: { fake: true } };
  };
  return { runner, release: () => release?.() };
}

describe("TaskManager：触发 → 执行 → 落盘全链", () => {
  it("真实体检：queued → running（阶段逐步点亮）→ finished(result)，jsonl 首行 queued、末行 finished", async () => {
    const manager = await createTaskManager({ projectRoot });
    const submitted = await manager.triggerHealthCheck();
    expect(submitted.ok).toBe(true);
    if (!submitted.ok) return;
    expect(submitted.data.state).toBe("queued");
    expect(submitted.data.stages.map((stage) => stage.name)).toEqual([
      "scan-project",
      "layer-alignment",
      "impact-recalc",
      "summary",
    ]);
    expect(submitted.data.stages.every((stage) => stage.status === "pending")).toBe(true);

    await manager.whenSettled();
    const finished = manager.getTask(submitted.data.id);
    expect(finished?.state).toBe("finished");
    expect(finished?.stages.every((stage) => stage.status === "done")).toBe(true);
    expect(finished?.result?.ok).toBe(true);
    expect(finished?.flags).toEqual([]);

    const { lines } = await readTaskRecords(projectRoot);
    const ownLines = lines.filter((line) => line.id === submitted.data.id);
    expect(ownLines.length).toBeGreaterThanOrEqual(3);
    expect(ownLines[0]?.state).toBe("queued");
    expect(ownLines.at(-1)?.state).toBe("finished");
    expect(ownLines.at(-1)?.result?.ok).toBe(true);
    // 阶段逐步点亮：存在中间 running 行，且最后一行的 stages 全部 done。
    expect(ownLines.filter((line) => line.state === "running").length).toBeGreaterThanOrEqual(2);
    const lastStages = ownLines.at(-1)?.stages ?? [];
    expect(lastStages.map((stage) => stage.status)).toEqual(["done", "done", "done", "done"]);
    expect(manager.listTasks().map((task) => task.id)).toContain(submitted.data.id);
  });
});

describe("TaskManager：取消", () => {
  it("执行中取消：假执行体在放行时感知 abort → 终态 finished + flags [cancelled] + result task-cancelled", async () => {
    const { runner, release } = createGateRunner();
    const manager = await createTaskManager({ projectRoot, runHealthCheckImpl: runner });
    const submitted = await manager.triggerHealthCheck();
    expect(submitted.ok).toBe(true);
    if (!submitted.ok) return;
    const taskId = submitted.data.id;

    await waitFor(() => manager.getTask(taskId)?.state === "running");
    const accepted = await manager.cancelTask(taskId);
    expect(accepted.ok).toBe(true);
    release();
    await manager.whenSettled();

    const task = manager.getTask(taskId);
    expect(task?.state).toBe("finished");
    expect(task?.flags).toEqual(["cancelled"]);
    expect(task?.result).toMatchObject({ ok: false, error: { code: "task-cancelled" } });

    const { lines } = await readTaskRecords(projectRoot);
    const ownLines = lines.filter((line) => line.id === taskId);
    expect(ownLines.at(-1)?.state).toBe("finished");
    expect(ownLines.at(-1)?.flags).toEqual(["cancelled"]);

    // 完结后再取消 → not-cancellable；未知 id → task-not-found。
    expect(await manager.cancelTask(taskId)).toMatchObject({ ok: false, error: { code: "not-cancellable" } });
    expect(await manager.cancelTask("no-such-task")).toMatchObject({ ok: false, error: { code: "task-not-found" } });
  });

  it("排队中取消（调度器单元）：串行队第二项被摘除，从不启动", async () => {
    const scheduler = createTaskScheduler();
    const started: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    scheduler.submit("first", "serial-local", async () => {
      started.push("first");
      await firstGate;
    });
    scheduler.submit("second", "serial-local", async () => {
      started.push("second");
    });
    await waitFor(() => started.includes("first"));
    expect(scheduler.requestCancel("second")).toBe("queued");
    releaseFirst();
    await scheduler.whenSettled();
    expect(started).toEqual(["first"]);
    expect(scheduler.isPending("second")).toBe(false);
  });

  it("network-parallel 并行不占串行位：并行任务挂起时串行任务照常推进", async () => {
    const scheduler = createTaskScheduler({
      policy: createConcurrencyPolicy({
        platformLimits: { mock: 4 },
        sampleIntervalMs: 0,
        readLoad: () => ({ cpuRatio: 0, freeMemoryRatio: 0.8 }),
      }),
    });
    const started: string[] = [];
    let releaseNetwork!: () => void;
    const networkGate = new Promise<void>((resolve) => {
      releaseNetwork = resolve;
    });
    scheduler.submit("net-1", "network-parallel", async () => {
      started.push("net-1");
      await networkGate;
    });
    scheduler.submit("net-2", "network-parallel", async () => {
      started.push("net-2");
      await networkGate;
    });
    scheduler.submit("serial-1", "serial-local", async () => {
      started.push("serial-1");
    });
    await waitFor(() => started.includes("serial-1"));
    expect(started).toContain("net-1");
    expect(started).toContain("net-2");
    releaseNetwork();
    await scheduler.whenSettled();
  });
});

describe("TaskManager：重启重放恢复（interrupted）", () => {
  it("旧管理器还有执行中任务时，新管理器重放把该任务标 interrupted（finished + flags）", async () => {
    const { runner, release } = createGateRunner();
    const managerA = await createTaskManager({ projectRoot, runHealthCheckImpl: runner });
    const submitted = await managerA.triggerHealthCheck();
    expect(submitted.ok).toBe(true);
    if (!submitted.ok) return;
    const taskId = submitted.data.id;
    await waitFor(() => managerA.getTask(taskId)?.state === "running");

    // 模拟应用重启：同一项目新建管理器（重放任务记录尾部重建索引）。
    const managerB = await createTaskManager({ projectRoot });
    const replayed = managerB.getTask(taskId);
    expect(replayed?.state).toBe("finished");
    expect(replayed?.flags).toContain("interrupted");
    expect(replayed?.result).toBeUndefined();

    const { lines } = await readTaskRecords(projectRoot);
    const ownLines = lines.filter((line) => line.id === taskId);
    expect(ownLines.at(-1)?.flags).toContain("interrupted");
    expect(ownLines.at(-1)?.state).toBe("finished");

    // 收尾：放行旧管理器挂起的执行体，让 whenSettled 能返回（其追加行不影响 B 的索引）。
    release();
    await managerA.whenSettled();
    expect(managerB.listTasks().length).toBeGreaterThan(0);
  });
});

describe("TaskManager：并发去重", () => {
  it("已有排队/执行中的体检时再次触发 → health-check-in-progress", async () => {
    const { runner, release } = createGateRunner();
    const manager = await createTaskManager({ projectRoot, runHealthCheckImpl: runner });
    const first = await manager.triggerHealthCheck();
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    // 等执行体真正启动（running 行落盘后才调用执行体），避免对尚未启动的闸门放行的竞态。
    await waitFor(() => manager.getTask(first.data.id)?.state === "running");
    const second = await manager.triggerHealthCheck();
    expect(second).toMatchObject({ ok: false, error: { code: "health-check-in-progress" } });
    release();
    await manager.whenSettled();
    // 完结后可再次触发；触发的第二次执行仍走闸门，同样等启动后再放行。
    const third = await manager.triggerHealthCheck();
    expect(third.ok).toBe(true);
    if (!third.ok) return;
    await waitFor(() => manager.getTask(third.data.id)?.state === "running");
    release();
    await manager.whenSettled();
  });
});

describe("TaskManager：close() 中止在途与排队任务并等待收尾", () => {
  it("close() 向在途任务发送 AbortSignal、摘除排队任务并等待全部完成", async () => {
    let secondStarted = false;
    let firstAborted = false;
    const manager = await createTaskManager({
      projectRoot,
      runHealthCheckImpl: async (ctx) => {
        if (ctx.signal.aborted) {
          throw new TaskCancelledError();
        }
        await new Promise<void>((resolve) => {
          ctx.signal.addEventListener(
            "abort",
            () => {
              firstAborted = true;
              resolve();
            },
            { once: true },
          );
        });
        throw new TaskCancelledError();
      },
    });
    const first = await manager.triggerHealthCheck();
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    await waitFor(() => manager.getTask(first.data.id)?.state === "running");

    // 独立调度器验证 close() 对排队与运行中任务同时生效
    const scheduler = createTaskScheduler();
    let releaseFirst!: () => void;
    scheduler.submit("s-1", "serial-local", async (signal) => {
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    });
    scheduler.submit("s-2", "serial-local", async () => {
      secondStarted = true;
    });
    await scheduler.close();
    releaseFirst?.();
    expect(secondStarted).toBe(false);
    expect(scheduler.getStats().runningIds).toEqual([]);

    await manager.close();
    expect(firstAborted).toBe(true);
    expect(manager.getTask(first.data.id)?.state).toBe("finished");
    expect(manager.getTask(first.data.id)?.flags).toEqual(["cancelled"]);
    expect(manager.getDiagnostics().scheduler.runningIds).toEqual([]);
  });
});
